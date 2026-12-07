// generate.mjs — Astral Age pilot video generator.
// Builds everything procedurally with Node stdlib only: renders 8 original
// 80s New Age space-magic fantasy scenes as PNGs, synthesizes an original
// ambient WAV score, and assembles a vertical 1080x1920 MP4 with ffmpeg.
// No borrowed assets: no stock footage, no sample packs, no external images
// or audio. Run: `node generate.mjs` (writes scenes/, audio.wav, video.mp4
// next to this file).
import { writeFileSync, mkdirSync } from "node:fs";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const W = 1200; // overscan canvas (cropped to 1080x1920 with a slow drift)
const H = 2100;
const OUT_W = 1080;
const OUT_H = 1920;
const FPS = 24;
const SHOT = 7.5; // seconds per shot
const XFADE = 1.0; // seconds of crossfade between shots
const N_SHOTS = 8;
export const DURATION = N_SHOTS * SHOT - (N_SHOTS - 1) * XFADE; // 53 s

// ---- deterministic RNG (mulberry32) ----
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- CRC32 (IEEE) for the PNG writer ----
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePNG(w, h, px) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    px.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---- tiny software canvas (RGB, additive + opaque ops) ----
class Canvas {
  constructor(w, h) {
    this.w = w; this.h = h;
    this.px = Buffer.alloc(w * h * 3); // starts black
  }
  i(x, y) { return (y * this.w + x) * 3; }
  set(x, y, r, g, b) {
    x |= 0; y |= 0;
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const k = this.i(x, y);
    this.px[k] = r; this.px[k + 1] = g; this.px[k + 2] = b;
  }
  add(x, y, r, g, b, a = 1) {
    x |= 0; y |= 0;
    if (x < 0 || y < 0 || x >= this.w || y >= this.h || a <= 0) return;
    const k = this.i(x, y);
    this.px[k] = Math.min(255, this.px[k] + r * a);
    this.px[k + 1] = Math.min(255, this.px[k + 1] + g * a);
    this.px[k + 2] = Math.min(255, this.px[k + 2] + b * a);
  }
  // Opaque blend of a colour over the pixel.
  mix(x, y, r, g, b, a) {
    x |= 0; y |= 0;
    if (x < 0 || y < 0 || x >= this.w || y >= this.h || a <= 0) return;
    const k = this.i(x, y);
    this.px[k] = this.px[k] * (1 - a) + r * a;
    this.px[k + 1] = this.px[k + 1] * (1 - a) + g * a;
    this.px[k + 2] = this.px[k + 2] * (1 - a) + b * a;
  }
  // Vertical gradient: stops = [[t, [r,g,b]], ...] with t in 0..1.
  vgrad(stops) {
    for (let y = 0; y < this.h; y++) {
      const t = y / (this.h - 1);
      let a = stops[0], b = stops[stops.length - 1];
      for (let s = 0; s < stops.length - 1; s++) {
        if (t >= stops[s][0] && t <= stops[s + 1][0]) { a = stops[s]; b = stops[s + 1]; break; }
      }
      const f = (t - a[0]) / Math.max(1e-6, b[0] - a[0]);
      const r = a[1][0] + (b[1][0] - a[1][0]) * f;
      const g = a[1][1] + (b[1][1] - a[1][1]) * f;
      const bl = a[1][2] + (b[1][2] - a[1][2]) * f;
      for (let x = 0; x < this.w; x++) this.set(x, y, r, g, bl);
    }
  }
  // Soft radial nebula blobs, rendered small then upscaled (cheap glow sky).
  nebula(blobs) {
    const sw = 150, sh = 262;
    const small = new Float32Array(sw * sh * 3);
    for (const bl of blobs) {
      const bx = bl.x * sw, by = bl.y * sh, br = bl.r * sw;
      const x0 = Math.max(0, (bx - br) | 0), x1 = Math.min(sw - 1, (bx + br) | 0);
      const y0 = Math.max(0, (by - br) | 0), y1 = Math.min(sh - 1, (by + br) | 0);
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - bx, y - by) / br;
        if (d >= 1) continue;
        const fall = Math.pow(1 - d * d, 1.6) * bl.a;
        const k = (y * sw + x) * 3;
        small[k] += bl.c[0] * fall; small[k + 1] += bl.c[1] * fall; small[k + 2] += bl.c[2] * fall;
      }
    }
    // Bilinear upscale, additive.
    for (let y = 0; y < this.h; y++) {
      const sy = (y / this.h) * (sh - 1);
      const y0 = Math.min(sh - 2, sy | 0), fy = sy - y0;
      for (let x = 0; x < this.w; x++) {
        const sx = (x / this.w) * (sw - 1);
        const x0 = Math.min(sw - 2, sx | 0), fx = sx - x0;
        let r = 0, g = 0, b = 0;
        for (let ch = 0; ch < 3; ch++) {
          const v = small[(y0 * sw + x0) * 3 + ch] * (1 - fx) * (1 - fy)
            + small[(y0 * sw + x0 + 1) * 3 + ch] * fx * (1 - fy)
            + small[((y0 + 1) * sw + x0) * 3 + ch] * (1 - fx) * fy
            + small[((y0 + 1) * sw + x0 + 1) * 3 + ch] * fx * fy;
          if (ch === 0) r = v; else if (ch === 1) g = v; else b = v;
        }
        if (r > 0.4 || g > 0.4 || b > 0.4) this.add(x, y, r, g, b, 1);
      }
    }
  }
  // Filled circle with a soft edge (feather px).
  disc(cx, cy, r, c, a = 1, feather = 0) {
    const x0 = Math.max(0, (cx - r - feather) | 0), x1 = Math.min(this.w - 1, (cx + r + feather) | 0);
    const y0 = Math.max(0, (cy - r - feather) | 0), y1 = Math.min(this.h - 1, (cy + r + feather) | 0);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - cx, y - cy);
      let al = a;
      if (d > r) {
        if (feather <= 0 || d > r + feather) continue;
        al = a * (1 - (d - r) / feather);
      }
      this.mix(x, y, c[0], c[1], c[2], al);
    }
  }
  // Additive glow disc (light only, no opaque fill).
  glow(cx, cy, r, c, strength = 1) {
    const x0 = Math.max(0, (cx - r) | 0), x1 = Math.min(this.w - 1, (cx + r) | 0);
    const y0 = Math.max(0, (cy - r) | 0), y1 = Math.min(this.h - 1, (cy + r) | 0);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - cx, y - cy) / r;
      if (d >= 1) continue;
      const f = Math.pow(1 - d, 2) * strength;
      this.add(x, y, c[0] * f, c[1] * f, c[2] * f, 1);
    }
  }
  // Ring stroke (circle outline) with soft edge.
  ring(cx, cy, r, thick, c, a = 1) {
    const x0 = Math.max(0, (cx - r - thick) | 0), x1 = Math.min(this.w - 1, (cx + r + thick) | 0);
    const y0 = Math.max(0, (cy - r - thick) | 0), y1 = Math.min(this.h - 1, (cy + r + thick) | 0);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const d = Math.abs(Math.hypot(x - cx, y - cy) - r);
      if (d > thick / 2) continue;
      this.mix(x, y, c[0], c[1], c[2], a * (1 - d / (thick / 2)) * 0.9);
    }
  }
  // Thick line drawn as a chain of discs.
  line(x0, y0, x1, y1, c, thick = 2, a = 1) {
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(dist / Math.max(1, thick / 2)));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      this.disc(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, thick / 2, c, a, 1);
    }
  }
  // Scanline polygon fill (works for convex and simple concave shapes).
  poly(points, c, a = 1) {
    let ymin = this.h, ymax = 0;
    for (const p of points) { ymin = Math.min(ymin, p[1]); ymax = Math.max(ymax, p[1]); }
    ymin = Math.max(0, Math.floor(ymin)); ymax = Math.min(this.h - 1, Math.ceil(ymax));
    for (let y = ymin; y <= ymax; y++) {
      const xs = [];
      for (let i = 0; i < points.length; i++) {
        const p = points[i], q = points[(i + 1) % points.length];
        if ((p[1] <= y && q[1] > y) || (q[1] <= y && p[1] > y)) {
          xs.push(p[0] + ((y - p[1]) * (q[0] - p[0])) / (q[1] - p[1]));
        }
      }
      xs.sort((m, n) => m - n);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        for (let x = Math.max(0, Math.ceil(xs[k])); x <= Math.min(this.w - 1, xs[k + 1]); x++) {
          this.mix(x, y, c[0], c[1], c[2], a);
        }
      }
    }
  }
  // Starfield: n stars, sizes 1-3 px, some with a cross sparkle.
  stars(n, seed, tint = [255, 255, 255]) {
    const r = rng(seed);
    for (let k = 0; k < n; k++) {
      const x = r() * this.w, y = r() * this.h;
      const b = 140 + r() * 115;
      const warm = r();
      const col = warm < 0.2 ? [255, 220, 170] : warm < 0.35 ? [170, 220, 255] : tint;
      const s = r();
      if (s < 0.06) { // bright sparkle with cross
        this.glow(x, y, 14, col, 0.5);
        this.line(x - 12, y, x + 12, y, col, 1.5, 0.8);
        this.line(x, y - 12, x, y + 12, col, 1.5, 0.8);
        this.disc(x, y, 2.5, [255, 255, 255], 1);
      } else if (s < 0.3) {
        this.disc(x, y, 2, [b * col[0] / 255, b * col[1] / 255, b * col[2] / 255], 1);
      } else {
        this.set(x | 0, y | 0, b * col[0] / 255, b * col[1] / 255, b * col[2] / 255);
      }
    }
  }
}

// ---- 5x7 pixel font (only the letters this video needs) ----
const FONT = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  G: ["01111", "10000", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};
function drawText(cv, str, cx, y, scale, color, glowColor) {
  const glyphW = 5 * scale, glyphH = 7 * scale, gap = 2 * scale;
  const totalW = str.length * glyphW + (str.length - 1) * gap;
  let x = cx - totalW / 2;
  for (const ch of str) {
    const g = FONT[ch];
    if (g) {
      for (let row = 0; row < 7; row++) for (let col = 0; col < 5; col++) {
        if (g[row][col] !== "1") continue;
        const px = x + col * scale, py = y + row * scale;
        if (glowColor) cv.glow(px + scale / 2, py + scale / 2, scale * 2.2, glowColor, 0.55);
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
          cv.mix(px + dx, py + dy, color[0], color[1], color[2], 1);
        }
      }
    }
    x += glyphW + gap;
  }
}

// ---- the hooded traveller (original character, drawn in code) ----
function drawTraveller(cv, cx, baseY, s, o = {}) {
  const cloak = o.cloak || [16, 12, 44];
  const rim = o.rim || [150, 110, 255];
  const eye = o.eye || [140, 240, 255];
  // Cloak: shoulders flaring to a wide hem.
  cv.poly([
    [cx - 34 * s, baseY - 185 * s], [cx + 34 * s, baseY - 185 * s],
    [cx + 58 * s, baseY - 90 * s], [cx + 96 * s, baseY],
    [cx - 96 * s, baseY], [cx - 58 * s, baseY - 90 * s],
  ], cloak, 1);
  // Hood + shadowed face.
  cv.disc(cx, baseY - 212 * s, 44 * s, cloak, 1, 2);
  cv.disc(cx, baseY - 204 * s, 27 * s, [4, 3, 12], 1, 2);
  // Glowing eyes.
  cv.glow(cx - 10 * s, baseY - 208 * s, 10 * s, eye, 0.9);
  cv.glow(cx + 10 * s, baseY - 208 * s, 10 * s, eye, 0.9);
  cv.disc(cx - 10 * s, baseY - 208 * s, 2.6 * s, [230, 250, 255], 1);
  cv.disc(cx + 10 * s, baseY - 208 * s, 2.6 * s, [230, 250, 255], 1);
  // Violet rim light on the cloak's lit side.
  cv.line(cx - 34 * s, baseY - 185 * s, cx - 58 * s, baseY - 90 * s, rim, 3, 0.75);
  cv.line(cx - 58 * s, baseY - 90 * s, cx - 96 * s, baseY, rim, 3, 0.6);
  // Hem glow.
  cv.line(cx - 96 * s, baseY - 2, cx + 96 * s, baseY - 2, [90, 60, 180], 3, 0.5);
  if (o.staff !== false) {
    // Staff with a glowing orb, held to the traveller's right.
    const sx0 = cx + 62 * s, sy0 = baseY - 6;
    const sx1 = cx + 82 * s, sy1 = baseY - 285 * s;
    cv.line(sx0, sy0, sx1, sy1, [120, 90, 60], 7, 1);
    cv.glow(sx1, sy1, 46 * s, o.orb || [120, 220, 255], 0.9);
    cv.disc(sx1, sy1, 15 * s, [220, 245, 255], 1, 3);
    cv.disc(sx1, sy1, 7 * s, [255, 255, 255], 1);
  }
}

// ---- chrome helper: a polygon with a bright top edge + dark facet ----
function chromePoly(cv, points, base) {
  cv.poly(points, base, 1);
  // Bright top edge.
  let top = points[0];
  for (const p of points) if (p[1] < top[1]) top = p;
  cv.line(points[0][0], points[0][1], points[1][0], points[1][1], [235, 245, 255], 4, 0.85);
}

// ---- the 8 shots ----
function sceneArrival() {
  const cv = new Canvas(W, H);
  cv.vgrad([[0, [8, 4, 32]], [0.45, [48, 16, 96]], [0.75, [110, 30, 90]], [1, [16, 6, 40]]]);
  cv.nebula([
    { x: 0.78, y: 0.22, r: 0.42, c: [255, 90, 190], a: 0.85 },
    { x: 0.2, y: 0.3, r: 0.36, c: [90, 140, 255], a: 0.7 },
    { x: 0.55, y: 0.62, r: 0.5, c: [150, 60, 220], a: 0.6 },
    { x: 0.12, y: 0.75, r: 0.3, c: [40, 220, 210], a: 0.5 },
  ]);
  cv.stars(650, 11);
  // Ringed chrome planet, lower right — clear of the title text.
  cv.glow(920, 660, 260, [200, 120, 255], 0.5);
  cv.disc(920, 660, 150, [210, 200, 235], 1, 4);
  cv.disc(890, 630, 120, [240, 235, 250], 1, 4);
  cv.line(680, 760, 1160, 570, [255, 180, 220], 10, 0.9);
  cv.line(700, 785, 1140, 600, [180, 120, 255], 5, 0.7);
  // Distant ground glow.
  cv.glow(600, 1980, 700, [120, 60, 200], 0.55);
  drawTraveller(cv, 600, 1870, 1.15, { orb: [255, 170, 220] });
  drawText(cv, "ASTRAL AGE", 600, 300, 13, [255, 240, 250], [255, 90, 190]);
  drawText(cv, "EPISODE ONE", 600, 470, 6, [200, 220, 255], [120, 140, 255]);
  return cv;
}
function sceneCrystals() {
  const cv = new Canvas(W, H);
  cv.vgrad([[0, [4, 10, 40]], [0.5, [16, 60, 110]], [0.8, [60, 30, 110]], [1, [10, 8, 30]]]);
  cv.nebula([
    { x: 0.3, y: 0.2, r: 0.4, c: [60, 200, 220], a: 0.7 },
    { x: 0.85, y: 0.45, r: 0.38, c: [200, 80, 220], a: 0.65 },
    { x: 0.5, y: 0.7, r: 0.45, c: [90, 60, 200], a: 0.5 },
  ]);
  cv.stars(700, 23);
  // Low moon.
  cv.glow(950, 480, 180, [190, 230, 255], 0.6);
  cv.disc(950, 480, 85, [235, 242, 255], 1, 3);
  // Horizon glow.
  cv.glow(600, 1420, 800, [80, 220, 220], 0.5);
  // Crystal cluster: tall faceted shards.
  const shards = [
    { x: 300, y: 1500, w: 150, h: 620, c: [90, 220, 230] },
    { x: 520, y: 1560, w: 190, h: 820, c: [140, 120, 255] },
    { x: 780, y: 1520, w: 170, h: 700, c: [60, 200, 200] },
    { x: 980, y: 1600, w: 130, h: 480, c: [220, 120, 230] },
    { x: 130, y: 1620, w: 110, h: 380, c: [120, 160, 255] },
  ];
  for (const s of shards) {
    cv.poly([[s.x - s.w / 2, s.y], [s.x, s.y - s.h], [s.x + s.w / 2, s.y]], [18, 20, 52], 1);
    cv.poly([[s.x - s.w / 2, s.y], [s.x, s.y - s.h], [s.x, s.y]], s.c, 0.85);
    cv.line(s.x, s.y - s.h, s.x, s.y, [255, 255, 255], 3, 0.8);
    cv.glow(s.x, s.y - s.h, 60, s.c, 0.5);
  }
  // Ground.
  cv.poly([[0, 1750], [1200, 1750], [1200, 2100], [0, 2100]], [10, 10, 34], 1);
  cv.glow(600, 1760, 500, [70, 160, 220], 0.4);
  return cv;
}
function scenePyramid() {
  const cv = new Canvas(W, H);
  cv.vgrad([[0, [10, 6, 44]], [0.5, [70, 30, 120]], [0.8, [150, 60, 90]], [1, [20, 8, 40]]]);
  cv.nebula([
    { x: 0.7, y: 0.25, r: 0.4, c: [255, 120, 120], a: 0.6 },
    { x: 0.2, y: 0.55, r: 0.42, c: [120, 80, 255], a: 0.6 },
  ]);
  cv.stars(600, 37);
  // Chrome pyramid.
  chromePoly(cv, [[600, 520], [180, 1420], [1020, 1420]], [150, 160, 200]);
  cv.poly([[600, 520], [1020, 1420], [600, 1420]], [90, 100, 140], 1);
  cv.poly([[600, 520], [180, 1420], [600, 1420]], [200, 210, 240], 0.9);
  cv.line(600, 520, 180, 1420, [255, 255, 255], 4, 0.9);
  cv.line(600, 520, 1020, 1420, [200, 210, 255], 4, 0.8);
  // Floating chrome rings.
  cv.ring(300, 700, 130, 14, [220, 230, 255], 0.9);
  cv.ring(920, 620, 100, 12, [255, 190, 220], 0.9);
  cv.ring(980, 1000, 70, 10, [170, 230, 255], 0.85);
  cv.glow(600, 520, 120, [255, 220, 240], 0.7);
  // Light bridge with the traveller walking it.
  cv.glow(600, 1640, 500, [150, 110, 255], 0.5);
  cv.line(80, 1660, 1120, 1620, [200, 170, 255], 6, 0.9);
  drawTraveller(cv, 480, 1655, 0.62, { orb: [140, 230, 255] });
  return cv;
}
function sceneSigil() {
  const cv = new Canvas(W, H);
  cv.vgrad([[0, [6, 4, 28]], [0.55, [40, 18, 90]], [1, [12, 6, 34]]]);
  cv.nebula([
    { x: 0.5, y: 0.3, r: 0.5, c: [180, 90, 255], a: 0.55 },
    { x: 0.15, y: 0.8, r: 0.35, c: [60, 200, 220], a: 0.5 },
  ]);
  cv.stars(550, 51);
  const cx = 600, cy = 980, R = 430;
  cv.glow(cx, cy, 560, [255, 200, 90], 0.55);
  cv.glow(cx, cy, 300, [120, 220, 255], 0.5);
  cv.ring(cx, cy, R, 10, [255, 215, 130], 1);
  cv.ring(cx, cy, R - 55, 6, [140, 220, 255], 0.95);
  cv.ring(cx, cy, R - 130, 5, [255, 170, 220], 0.9);
  // Rune ticks around the outer ring.
  const r = rng(77);
  for (let k = 0; k < 24; k++) {
    const a = (k / 24) * Math.PI * 2;
    const x0 = cx + Math.cos(a) * (R + 18), y0 = cy + Math.sin(a) * (R + 18);
    const x1 = cx + Math.cos(a) * (R + 52 + r() * 30), y1 = cy + Math.sin(a) * (R + 52 + r() * 30);
    cv.line(x0, y0, x1, y1, [255, 220, 150], 5, 0.9);
  }
  // Inner hexagram.
  for (let k = 0; k < 3; k++) {
    const a0 = (k * 2 * Math.PI) / 3 + Math.PI / 6;
    const a1 = a0 + Math.PI;
    cv.line(cx + Math.cos(a0) * (R - 130), cy + Math.sin(a0) * (R - 130),
      cx + Math.cos(a1) * (R - 130), cy + Math.sin(a1) * (R - 130), [160, 230, 255], 5, 0.85);
  }
  cv.poly([[cx, cy - 170], [cx + 150, cy + 90], [cx - 150, cy + 90]], [255, 210, 120], 0.25);
  cv.glow(cx, cy, 130, [255, 240, 180], 0.8);
  cv.disc(cx, cy, 46, [255, 246, 220], 1, 4);
  // Traveller below, staff raised toward the sigil.
  drawTraveller(cv, 600, 1960, 0.85, { orb: [255, 210, 130] });
  return cv;
}
function scenePortal() {
  const cv = new Canvas(W, H);
  cv.vgrad([[0, [8, 8, 36]], [0.5, [30, 40, 110]], [1, [10, 8, 30]]]);
  cv.nebula([
    { x: 0.25, y: 0.25, r: 0.38, c: [120, 140, 255], a: 0.6 },
    { x: 0.8, y: 0.6, r: 0.4, c: [220, 90, 200], a: 0.5 },
  ]);
  cv.stars(600, 65);
  // Portal arch: two pillars + glowing doorway.
  cv.poly([[240, 700], [330, 700], [330, 1750], [240, 1750]], [40, 36, 80], 1);
  cv.poly([[870, 700], [960, 700], [960, 1750], [870, 1750]], [40, 36, 80], 1);
  cv.poly([[200, 640], [1000, 640], [960, 760], [240, 760]], [52, 46, 96], 1);
  cv.glow(600, 1150, 520, [90, 230, 230], 0.8);
  cv.poly([[350, 760], [850, 760], [850, 1750], [350, 1750]], [30, 120, 140], 1);
  // Swirling doorway: concentric bright ellipses.
  for (let k = 0; k < 6; k++) {
    const rr = 300 - k * 42;
    cv.ring(600, 1250, rr, 8, k % 2 ? [180, 255, 250] : [120, 200, 255], 0.9);
  }
  cv.glow(600, 1250, 200, [200, 255, 255], 0.9);
  cv.disc(600, 1250, 90, [230, 255, 255], 1, 6);
  // Path of light to the portal.
  cv.line(600, 1980, 600, 1760, [140, 240, 240], 10, 0.7);
  drawTraveller(cv, 600, 1960, 0.72, { orb: [150, 240, 240] });
  return cv;
}
function sceneAscension() {
  const cv = new Canvas(W, H);
  cv.vgrad([[0, [20, 30, 90]], [0.45, [60, 120, 180]], [0.75, [200, 140, 90]], [1, [40, 20, 60]]]);
  cv.nebula([
    { x: 0.5, y: 0.35, r: 0.5, c: [255, 200, 110], a: 0.65 },
    { x: 0.85, y: 0.15, r: 0.3, c: [140, 200, 255], a: 0.6 },
  ]);
  cv.stars(650, 91);
  // Burst of rays from the raised staff.
  const cx = 682, cy = 1180;
  const r = rng(101);
  for (let k = 0; k < 18; k++) {
    const a = (k / 18) * Math.PI * 2 + r() * 0.12;
    const len = 320 + r() * 320;
    cv.line(cx, cy, cx + Math.cos(a) * len, cy + Math.sin(a) * len, [255, 230, 160], 5, 0.55);
  }
  cv.glow(cx, cy, 420, [255, 215, 130], 0.85);
  // Floating shards.
  for (let k = 0; k < 7; k++) {
    const sx = 180 + r() * 840, sy = 500 + r() * 900, sz = 26 + r() * 40;
    cv.poly([[sx, sy - sz], [sx + sz * 0.7, sy], [sx, sy + sz], [sx - sz * 0.7, sy]], [190, 200, 255], 0.9);
  }
  drawTraveller(cv, 600, 1900, 1.05, { orb: [255, 220, 140] });
  return cv;
}
function sceneIslands() {
  const cv = new Canvas(W, H);
  cv.vgrad([[0, [6, 8, 44]], [0.5, [50, 40, 120]], [0.8, [140, 70, 110]], [1, [14, 8, 36]]]);
  cv.nebula([
    { x: 0.75, y: 0.2, r: 0.42, c: [255, 140, 160], a: 0.6 },
    { x: 0.2, y: 0.4, r: 0.4, c: [90, 160, 255], a: 0.6 },
  ]);
  cv.stars(700, 113);
  // Huge pale planet.
  cv.glow(900, 380, 300, [255, 200, 220], 0.5);
  cv.disc(900, 380, 190, [225, 205, 235], 1, 4);
  cv.disc(860, 340, 150, [245, 240, 250], 1, 4);
  // Floating islands with glowing undersides.
  const islands = [
    { x: 250, y: 900, w: 340, h: 130, spire: 260 },
    { x: 850, y: 1150, w: 420, h: 150, spire: 320 },
    { x: 420, y: 1420, w: 300, h: 110, spire: 200 },
  ];
  for (const isl of islands) {
    cv.poly([[isl.x - isl.w / 2, isl.y], [isl.x + isl.w / 2, isl.y], [isl.x + isl.w * 0.2, isl.y + isl.h], [isl.x - isl.w * 0.2, isl.y + isl.h]], [24, 20, 56], 1);
    cv.poly([[isl.x - isl.w / 2, isl.y], [isl.x + isl.w / 2, isl.y], [isl.x, isl.y - isl.spire]], [60, 56, 120], 1);
    cv.line(isl.x - isl.w / 2, isl.y, isl.x + isl.w / 2, isl.y, [120, 220, 255], 5, 0.8);
    cv.glow(isl.x, isl.y + isl.h / 2, 130, [90, 160, 255], 0.5);
  }
  // Cliff edge with the traveller looking out.
  cv.poly([[0, 1780], [520, 1780], [560, 2100], [0, 2100]], [16, 14, 44], 1);
  cv.line(0, 1780, 520, 1780, [150, 130, 255], 4, 0.8);
  drawTraveller(cv, 330, 1800, 0.8, { orb: [170, 220, 255] });
  return cv;
}
function sceneReturn() {
  const cv = new Canvas(W, H);
  cv.vgrad([[0, [10, 6, 40]], [0.5, [80, 30, 120]], [0.8, [160, 60, 100]], [1, [18, 8, 42]]]);
  cv.nebula([
    { x: 0.5, y: 0.3, r: 0.5, c: [255, 120, 200], a: 0.7 },
    { x: 0.15, y: 0.7, r: 0.35, c: [90, 180, 255], a: 0.55 },
    { x: 0.85, y: 0.75, r: 0.3, c: [60, 220, 210], a: 0.5 },
  ]);
  cv.stars(650, 131);
  // Sigil halo behind the traveller's head.
  cv.glow(600, 880, 480, [255, 190, 120], 0.6);
  cv.ring(600, 880, 380, 9, [255, 215, 140], 0.95);
  cv.ring(600, 880, 320, 5, [150, 225, 255], 0.9);
  const r = rng(151);
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * Math.PI * 2;
    cv.line(600 + Math.cos(a) * 400, 880 + Math.sin(a) * 400,
      600 + Math.cos(a) * (430 + r() * 26), 880 + Math.sin(a) * (430 + r() * 26), [255, 220, 150], 5, 0.85);
  }
  // Close-up traveller (bookend: same figure as the first shot).
  drawTraveller(cv, 600, 1830, 1.7, { orb: [255, 190, 220] });
  drawText(cv, "THE JOURNEY BEGINS", 600, 300, 7, [255, 244, 230], [255, 150, 200]);
  return cv;
}
const SCENES = [sceneArrival, sceneCrystals, scenePyramid, sceneSigil, scenePortal, sceneAscension, sceneIslands, sceneReturn];
// Drift direction per shot (crop window travel in the overscan canvas).
const DRIFTS = [
  { dx: 120, dy: 180 }, { dx: -120, dy: 120 }, { dx: 120, dy: -60 }, { dx: -120, dy: 180 },
  { dx: 60, dy: 180 }, { dx: -120, dy: -120 }, { dx: 120, dy: 60 }, { dx: 0, dy: 180 },
];

// ---- original ambient score: synthesized WAV (no samples) ----
function synthAudio(path, seconds) {
  const SR = 44100;
  const n = Math.floor(SR * seconds);
  const out = new Float32Array(n * 2);
  // Pad chords: Am - F - C - G, one per quarter of the video.
  const chords = [
    [110.0, 164.81, 220.0, 261.63, 329.63],
    [87.31, 130.81, 174.61, 220.0, 261.63],
    [130.81, 196.0, 261.63, 329.63, 392.0],
    [98.0, 146.83, 196.0, 246.94, 293.66],
  ];
  const amps = [0.16, 0.11, 0.09, 0.07, 0.05];
  const chordLen = seconds / chords.length;
  const cross = 2.0; // seconds of crossfade between chords
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const ci = Math.min(chords.length - 1, Math.floor(t / chordLen));
    const local = t - ci * chordLen;
    let gain = 1;
    if (local < cross && ci > 0) gain = local / cross;
    if (local > chordLen - cross && ci < chords.length - 1) gain = (chordLen - local) / cross;
    // Gentle overall swell in/out.
    gain *= Math.min(1, t / 2) * Math.min(1, (seconds - t) / 3);
    // Slow tremolo.
    gain *= 0.85 + 0.15 * Math.sin(2 * Math.PI * 0.07 * t);
    let s = 0;
    const ch = chords[ci];
    for (let v = 0; v < ch.length; v++) {
      s += amps[v] * Math.sin(2 * Math.PI * ch[v] * t)
        + amps[v] * 0.35 * Math.sin(2 * Math.PI * ch[v] * 2 * t + 0.4);
    }
    out[i * 2] = s * gain;
    out[i * 2 + 1] = s * gain;
  }
  // Sparse pentatonic plucks, one every 0.6 s.
  const penta = [440.0, 523.25, 587.33, 659.25, 783.99, 880.0];
  const pr = rng(4242);
  for (let k = 0; k < Math.floor(seconds / 0.6); k++) {
    const start = Math.floor((k * 0.6 + 0.15) * SR);
    const f = penta[Math.floor(pr() * penta.length)];
    const len = Math.floor(1.4 * SR);
    const pan = pr() < 0.5 ? 0.7 : 1.3; // slight stereo wander
    for (let i = 0; i < len && start + i < n; i++) {
      const env = Math.exp(-i / (SR * 0.35)) * 0.11;
      const v = Math.sin(2 * Math.PI * f * (i / SR)) * env;
      out[(start + i) * 2] += v * pan;
      out[(start + i) * 2 + 1] += v * (2 - pan);
    }
  }
  // Soft "wind": low-passed noise, very quiet.
  let lp = 0;
  const wr = rng(777);
  for (let i = 0; i < n; i++) {
    lp += 0.02 * ((wr() * 2 - 1) - lp);
    const g = 0.028 * (0.7 + 0.3 * Math.sin(2 * Math.PI * 0.05 * (i / SR)));
    out[i * 2] += lp * g;
    out[i * 2 + 1] += lp * g;
  }
  // Normalize to peak 0.75 and write 16-bit PCM WAV.
  let peak = 0;
  for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
  const scale = peak > 0 ? 0.75 / peak : 1;
  const data = Buffer.alloc(n * 4);
  for (let i = 0; i < out.length; i++) {
    const v = Math.max(-1, Math.min(1, out[i] * scale));
    data.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + data.length, 4); header.write("WAVE", 8);
  header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22); header.writeUInt32LE(SR, 24); header.writeUInt32LE(SR * 4, 28);
  header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([header, data]));
}

// ---- main build ----
function main() {
  const outDir = join(ROOT, "build");
  mkdirSync(outDir, { recursive: true });
  const sceneFiles = [];
  for (let i = 0; i < N_SHOTS; i++) {
    const t0 = Date.now();
    const cv = SCENES[i]();
    const file = join(outDir, `scene-${i}.png`);
    writeFileSync(file, encodePNG(W, H, cv.px));
    sceneFiles.push(file);
    console.log(`scene ${i} rendered in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
  const audioFile = join(outDir, "audio.wav");
  synthAudio(audioFile, DURATION);
  console.log(`audio synthesized (${DURATION}s)`);

  // Assemble: each scene loops 7.5 s with a slow crop drift, crossfaded 1 s.
  const args = [];
  for (const f of sceneFiles) args.push("-framerate", String(FPS), "-loop", "1", "-t", String(SHOT), "-i", f);
  args.push("-i", audioFile);
  const filters = [];
  for (let i = 0; i < N_SHOTS; i++) {
    const d = DRIFTS[i];
    const xExpr = d.dx >= 0 ? `${d.dx}*n/179` : `${d.dx}*(1-n/179)`;
    const yExpr = d.dy >= 0 ? `${d.dy}*n/179` : `${d.dy}*(1-n/179)`;
    filters.push(`[${i}:v]fps=${FPS},crop=${OUT_W}:${OUT_H}:'${xExpr}':'${yExpr}',format=yuv420p,settb=AVTB[v${i}]`);
  }
  let cur = "v0";
  for (let k = 1; k < N_SHOTS; k++) {
    const offset = (k * (SHOT - XFADE)).toFixed(2).replace(/\.?0+$/, "") || "0";
    const next = k === N_SHOTS - 1 ? "vout" : `x${k}`;
    filters.push(`[${cur}][v${k}]xfade=transition=fade:duration=${XFADE}:offset=${offset}[${next}]`);
    cur = next;
  }
  args.push("-filter_complex", filters.join(";"));
  args.push("-map", "[vout]", "-map", `${N_SHOTS}:a`);
  args.push("-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p");
  args.push("-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart");
  args.push("-y", join(ROOT, "video.mp4"));
  console.log("running ffmpeg...");
  execFileSync("ffmpeg", args, { stdio: "inherit" });
  console.log(`done: video.mp4 (${DURATION}s, ${OUT_W}x${OUT_H})`);
}
main();

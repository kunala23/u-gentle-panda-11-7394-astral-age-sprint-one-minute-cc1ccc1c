// main.ts — Astral Age Sprint entrypoint (Node 22, standard library only).
//
// The graded program for this competition hands in the still sheet of the
// video: it copies the pre-made `keyframes.jpg` (built from `video.mp4` with
// the exact ffmpeg commands in the kit RULES) to the output directory as
// `entry.png` and prints that path.
//
// The video itself is made ahead of time, on the entrant's own machine, by
// `generate.mjs` in this repository: it renders eight original 80s New Age
// space-magic fantasy scenes procedurally, synthesizes an original ambient
// score, and assembles the vertical MP4 with ffmpeg. The sandbox this
// entrypoint runs in has no video tools and no network, so the video cannot
// be (re)generated here — and this file does not try.
import { copyFileSync, existsSync, mkdirSync, statSync, chmodSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_ENTRY_BYTES = 1048576; // gate cap: 1 MiB

const here = dirname(fileURLToPath(import.meta.url));
const sheet = join(here, "keyframes.jpg");
if (!existsSync(sheet)) {
  throw new Error(`keyframes.jpg not found next to main.ts (${sheet})`);
}
const size = statSync(sheet).size;
if (size > MAX_ENTRY_BYTES) {
  throw new Error(`keyframes.jpg is ${size} bytes, over the 1 MiB gate cap`);
}
const head = readFileSync(sheet, { encoding: null }).subarray(0, 3);
if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) {
  throw new Error("keyframes.jpg is not a JPEG (bad magic bytes)");
}

const outDir = resolve(process.env.MAKEFUN_OUTPUT_DIR || "/output");
mkdirSync(outDir, { recursive: true });
const out = join(outDir, "entry.png");
copyFileSync(sheet, out);
chmodSync(out, 0o644); // the file only — never the output directory
console.log(out);

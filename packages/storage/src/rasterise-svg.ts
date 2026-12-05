// Draws one SVG in a process of its own (§10, §13). `images.ts` runs this file with the SVG on stdin, and SIGKILLs it at
// the time limit. sharp's own `timeout` is checked only between tiles, and one tile of a crafted SVG (heavy filters, a
// fan-out of `<use>`) can take minutes. That would hold one of the worker's 2 image slots while every other workspace's
// uploads wait. A killed process holds nothing. Reading the SVG's size happens here too, because measuring an SVG that
// states no size walks the whole drawing.
//
// It has the PDF reader's walls (#473): no environment, and under Node's permission model (`images.ts` sets the flags)
// it may read only this package's files and sharp's, load only sharp's addon, write no file, start no process and
// compile no string to code. Its memory is capped too: ./pdf/memory-cap.ts, a thread of this process, ends it once its
// resident memory passes the cap. That counts the layers librsvg draws into, outside V8's heap: each see-through group
// or filter of a 4096 px drawing is a surface of its own, about 67 MB, so a small SVG can ask for gigabytes. The cap is
// checked once before anything is read, and its thread is running before the SVG is taken in.
//
// Arguments: the longest side to draw it at, the most pixels it may decode, and the memory cap in megabytes. Output: a
// PNG on stdout. Anything else exits with an error, and `images.ts` refuses the upload without reading why.
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';

function limit(argument: string | undefined): number {
  const value = Number(argument);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error('usage: <max side> <max pixels> <memory cap in MB>');
  }
  return value;
}
const maxSide = limit(process.argv[2]);
const maxPixels = limit(process.argv[3]);
const capBytes = limit(process.argv[4]) * 1024 * 1024;

if (process.memoryUsage.rss() > capBytes) process.kill(process.pid, 'SIGKILL');
const cap = new Worker(new URL('./pdf/memory-cap.ts', import.meta.url), { workerData: capBytes });
await once(cap, 'online');
// Running; it doesn't keep the process alive once the PNG is out.
cap.unref();

// sharp loads only once the cap is watching.
const { default: sharp } = await import('sharp');

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) {
  if (!Buffer.isBuffer(chunk)) throw new Error('stdin sent something other than bytes');
  chunks.push(chunk);
}
const svg = Buffer.concat(chunks);

const header = await sharp(svg, { limitInputPixels: false }).metadata();
const longest = Math.max(header.width, header.height);
if (header.format !== 'svg' || !(longest > 0)) throw new Error('not an SVG with a size');
// sharp reads an SVG at 72 dpi by default, and takes 1 to 100000. This density makes its longest side `maxSide`.
const density = Math.min(100_000, Math.max(1, (72 * maxSide) / longest));
const png = await sharp(svg, { density, limitInputPixels: maxPixels, failOn: 'warning' })
  .png()
  .toBuffer();
process.stdout.write(png);

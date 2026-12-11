/**
 * Draws the extension icon: a comment with a tick in it, "this is what the
 * comments recommend". Run with: node scripts/generate-icons.js
 *
 * The shape is described as geometry rather than kept as an image, so each
 * size is drawn at its own resolution and no image library is needed.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iconsDir = path.join(__dirname, '..', 'public', 'assets', 'icons');

// Ensure directory exists
if (!fs.existsSync(iconsDir)) {
  fs.mkdirSync(iconsDir, { recursive: true });
}

// CRC32 implementation for PNG
function makeCRCTable() {
  const table = new Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
}

const crcTable = makeCRCTable();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ buffer[i]) & 0xff];
  }
  return crc ^ 0xffffffff;
}

function createChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);

  const typeBuffer = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuffer, data]);
  const crc = crc32(crcInput);

  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc >>> 0, 0);

  return Buffer.concat([length, typeBuffer, data, crcBuffer]);
}

// Same green as a "recommended" underline (assets/theme.css --pos)
const GREEN = [26, 143, 90];
const WHITE = [255, 255, 255];
const SAMPLES = 8; // per axis, per pixel, for smooth edges

// Coordinates below are fractions of the icon, 0..1 from the top left

function inRoundedRect(x, y, left, top, right, bottom, radius) {
  if (x < left || x > right || y < top || y > bottom) return false;
  const dx = Math.max(left + radius - x, 0, x - (right - radius));
  const dy = Math.max(top + radius - y, 0, y - (bottom - radius));
  return dx * dx + dy * dy <= radius * radius;
}

function inTriangle(x, y, [a, b, c]) {
  const side = (p, q) => (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]);
  const s = [side(a, b), side(b, c), side(c, a)];
  return s.every((v) => v >= 0) || s.every((v) => v <= 0);
}

function nearLine(x, y, [x1, y1], [x2, y2], halfWidth) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - x1 - t * dx, y - y1 - t * dy) <= halfWidth;
}

/** Colour at a point, or null where the icon is transparent */
function colorAt(x, y, tick) {
  if (!inRoundedRect(x, y, 0, 0, 1, 1, 0.22)) return null;
  const [start, corner, end] = [[0.345, 0.43], [0.46, 0.545], [0.665, 0.315]];
  if (nearLine(x, y, start, corner, tick) || nearLine(x, y, corner, end, tick)) return GREEN;
  const inBubble =
    inRoundedRect(x, y, 0.17, 0.17, 0.83, 0.69, 0.12) ||
    inTriangle(x, y, [[0.27, 0.6], [0.27, 0.88], [0.55, 0.68]]);
  return inBubble ? WHITE : GREEN;
}

function createPNG(size) {
  // The Chrome Web Store wants a clear margin around the 128px icon
  const margin = size === 128 ? 16 : 0;
  const art = size - margin * 2;
  // A slightly bolder tick where there are few pixels to show it
  const tick = size <= 32 ? 0.056 : 0.045;

  const rows = [];
  for (let py = 0; py < size; py++) {
    const row = Buffer.alloc(1 + size * 4); // leading 0 = no PNG filter
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0];
      let hits = 0;
      for (let i = 0; i < SAMPLES * SAMPLES; i++) {
        const x = (px + ((i % SAMPLES) + 0.5) / SAMPLES - margin) / art;
        const y = (py + (Math.floor(i / SAMPLES) + 0.5) / SAMPLES - margin) / art;
        const color = colorAt(x, y, tick);
        if (!color) continue;
        hits++;
        color.forEach((v, c) => (sum[c] += v));
      }
      if (hits === 0) continue;
      sum.forEach((v, c) => (row[1 + px * 4 + c] = Math.round(v / hits)));
      row[1 + px * 4 + 3] = Math.round((hits / (SAMPLES * SAMPLES)) * 255);
    }
    rows.push(row);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bits per channel
  header[9] = 6; // RGBA

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    createChunk('IHDR', header),
    createChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    createChunk('IEND', Buffer.alloc(0)),
  ]);
}

for (const size of [16, 32, 48, 128]) {
  const file = path.join(iconsDir, `icon-${size}.png`);
  fs.writeFileSync(file, createPNG(size));
  console.log(`Wrote ${path.relative(process.cwd(), file)}`);
}

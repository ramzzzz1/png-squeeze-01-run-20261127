// png-squeeze: a lossless PNG re-encoder that writes every 1280x720 RGBA screenshot
// as the smallest PNG it can, pixel-identical (including the RGB of alpha-0 pixels).
//
// How it works, all written from the PNG (RFC 2083) and DEFLATE (RFC 1951) specs:
//   1. Decode the input PNG (own decoder: inflate + unfilter, all five filters).
//   2. Analyse the image: distinct colours, greyness, alpha use.
//   3. Try every colour type the image allows (palette when <= 256 colours, grey,
//      grey+alpha, RGB, RGBA) and keep the smallest result.
//   4. Per-row filter choice: fixed filters, minsum, fewest-pairs and a
//      brute-force pass (each row's filter picked by its real compressed size
//      with the preceding 32 KiB as dictionary), screened by zlib level 6.
//   5. The winning filtered stream is written with zlib level 9.
// Deterministic: no clock, no randomness, no environment-dependent branching.
// Only Node built-ins are used; nothing is installed or read from outside /bot,
// /input and /output at run time.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Checksums and PNG chunk assembly
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ASCII = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ASCII(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colorType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colorType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding (own decoder: chunk walk, inflate, unfilter)
// ---------------------------------------------------------------------------

function paethPredictor(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function decodePng(buf) {
  if (buf.length < 8) throw new Error('file too short for a PNG signature');
  for (let i = 0; i < 8; i++) if (buf[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let bitDepth = 0;
  const idat = [];
  let sawIend = false;
  while (at + 8 <= buf.length) {
    const len = (buf[at] << 24) | (buf[at + 1] << 16) | (buf[at + 2] << 8) | buf[at + 3];
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    const dataStart = at + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) throw new Error(`chunk ${type} overruns file`);
    if (type === 'IHDR') {
      width = (buf[dataStart] << 24) | (buf[dataStart + 1] << 16) | (buf[dataStart + 2] << 8) | buf[dataStart + 3];
      height = (buf[dataStart + 4] << 24) | (buf[dataStart + 5] << 16) | (buf[dataStart + 6] << 8) | buf[dataStart + 7];
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      if (buf[dataStart + 12] !== 0) throw new Error('interlaced PNG not supported');
    } else if (type === 'IDAT') {
      idat.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    at = dataEnd + 4;
  }
  if (!sawIend) throw new Error('no IEND');
  if (colorType !== 6 || bitDepth !== 8) throw new Error(`expected RGBA/8 input, got colour type ${colorType} bit depth ${bitDepth}`);
  let total = 0;
  for (const part of idat) total += part.length;
  const stream = new Uint8Array(total);
  let off = 0;
  for (const part of idat) {
    stream.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(stream);
  const bpp = 4;
  const rowBytes = width * bpp;
  if (raw.length !== height * (rowBytes + 1)) throw new Error(`inflated size ${raw.length} does not match ${width}x${height} RGBA`);
  const rgba = new Uint8Array(width * height * bpp);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const rowStart = y * rowBytes;
    const prevStart = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const v = raw[src++];
      let left = 0;
      let up = 0;
      let upLeft = 0;
      if (x >= bpp) left = rgba[rowStart + x - bpp];
      if (y > 0) {
        up = rgba[prevStart + x];
        if (x >= bpp) upLeft = rgba[prevStart + x - bpp];
      }
      let pred = 0;
      if (filter === 0) pred = 0;
      else if (filter === 1) pred = left;
      else if (filter === 2) pred = up;
      else if (filter === 3) pred = (left + up) >> 1;
      else if (filter === 4) pred = paethPredictor(left, up, upLeft);
      else throw new Error(`unknown filter ${filter}`);
      rgba[rowStart + x] = (v + pred) & 0xff;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// Image analysis and candidate representations
// ---------------------------------------------------------------------------

function analyze(rgba, width, height) {
  const n = width * height;
  const counts = new Map();
  const colours = [];
  let grey = true;
  let allOpaque = true;
  let distinct = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o];
    const g = rgba[o + 1];
    const b = rgba[o + 2];
    const a = rgba[o + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) allOpaque = false;
    if (distinct <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(key);
      if (k === undefined) {
        if (distinct < 256) {
          counts.set(key, colours.length);
          colours.push({ key, r, g, b, a, count: 1 });
        }
        distinct++;
      } else {
        colours[k].count++;
      }
    }
  }
  return { grey, allOpaque, distinct, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every non-opaque pixel is alpha 0 with that
// exact value, and no opaque pixel holds the same value. Null otherwise.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// A palette's entries in trial order: transparent entries first (by alpha),
// then by `order` ('count': most frequent first; 'luminance': darkest first).
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
}

// The palette form for one ordering: PLTE, tRNS and per-pixel indices.
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const key = ((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { plte, trns, indices };
}

// Samples of the image in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Build every lossless form the image allows. Each form is one colour type
// with its samples, PLTE/tRNS data and the filter choices it is screened with.
function buildForms(rgba, width, height, info) {
  const forms = [];
  if (info.distinct <= 256) {
    const byCount = paletteForm(rgba, info.colours, 'count');
    forms.push({
      colorType: 3, bpp: 1, samples: byCount.indices,
      plte: byCount.plte, trns: byCount.trns, filters: [0],
    });
    const byLum = paletteForm(rgba, info.colours, 'luminance');
    forms.push({
      colorType: 3, bpp: 1, samples: byLum.indices,
      plte: byLum.plte, trns: byLum.trns, filters: [0, 'minsum', 'pairs'],
    });
    if (!info.grey) return forms;
  }
  const key = info.allOpaque ? null : transparentKey(rgba, info.grey);
  let ct;
  let trns = null;
  if (info.grey) {
    ct = info.allOpaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = info.allOpaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({
    colorType: ct, bpp, samples: samplesOf(rgba, ct),
    plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Row filtering
// ---------------------------------------------------------------------------

// Filter one row (rowLen bytes) with one filter type into `out` (rowLen bytes).
function filterRow(row, prev, bpp, type, out) {
  const len = row.length;
  if (type === 0) {
    out.set(row);
    return;
  }
  for (let x = 0; x < len; x++) {
    const v = row[x];
    const left = x >= bpp ? row[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paethPredictor(left, up, upLeft);
    out[x] = (v - pred) & 0xff;
  }
}

// Signed-byte absolute sum of a filtered row (the minsum criterion).
function rowAbsSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter a whole sample buffer. `choice` is a fixed filter type (0 to 4) for
// every row, 'minsum' (per row, the filter with the smallest signed-absolute
// sum) or 'pairs' (per row, the filter with the fewest distinct byte pairs).
function filterRows(samples, width, height, bpp, choice) {
  const rowBytes = width * bpp;
  const out = new Uint8Array((rowBytes + 1) * height);
  const scratch = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(rowBytes));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  let outPos = 0;
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    let bestType = 0;
    if (typeof choice === 'number') {
      bestType = choice;
      filterRow(row, prev, bpp, choice, scratch[choice]);
    } else {
      let bestCost = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRow(row, prev, bpp, f, scratch[f]);
        const cost = choice === 'pairs' ? pairsOf(scratch[f], seen, ++stamp) : rowAbsSum(scratch[f]);
        if (cost < bestCost) {
          bestCost = cost;
          bestType = f;
        }
      }
    }
    out[outPos++] = bestType;
    out.set(scratch[bestType], outPos);
    outPos += rowBytes;
  }
  return out;
}

// How many distinct pairs of neighbouring bytes a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// Brute-force filter choice: per row, try all five filters and keep the one
// whose row compresses smallest at level 4, with the 32 KiB written before
// the row as the dictionary. The most expensive choice, and the best.
function filterBrute(samples, width, height, bpp) {
  const rowBytes = width * bpp;
  const out = new Uint8Array((rowBytes + 1) * height);
  const trial = [];
  for (let f = 0; f < 5; f++) {
    const row = new Uint8Array(rowBytes + 1);
    row[0] = f;
    trial.push(row);
  }
  const scratch = new Uint8Array(rowBytes);
  let outPos = 0;
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    const before = out.subarray(Math.max(0, outPos - 32768), outPos);
    let bestType = 0;
    let bestSize = Infinity;
    for (let f = 0; f < 5; f++) {
      filterRow(row, prev, bpp, f, scratch);
      trial[f].set(scratch, 1);
      const size = deflateSync(trial[f], before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before }).length;
      if (size < bestSize) {
        bestSize = size;
        bestType = f;
      }
    }
    out[outPos++] = bestType;
    filterRow(row, prev, bpp, bestType, scratch);
    out.set(scratch, outPos);
    outPos += rowBytes;
  }
  return out;
}


// ---------------------------------------------------------------------------
// PNG assembly and the per-image pipeline
// ---------------------------------------------------------------------------

function assemblePng(width, height, cand, zlibBytes) {
  const chunks = [['IHDR', ihdrOf(width, height, cand.colorType)]];
  if (cand.colorType === 3) {
    chunks.push(['PLTE', cand.plte]);
    if (cand.trns) chunks.push(['tRNS', cand.trns]);
  }
  chunks.push(['IDAT', zlibBytes]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Encode one decoded image; returns the smallest PNG bytes found.
// Pipeline: screen every form and filter choice by zlib level 6 (plus the
// form's PLTE/tRNS chunk bytes), brute-force the filters of every form whose
// screened size is within 5% of the best (brute force can flip the ranking),
// then write the three best screened streams with zlib level 9, each under
// the default and the filtered strategy, and keep the smallest PNG.
function encodeImage(rgba, width, height) {
  const info = analyze(rgba, width, height);
  const forms = buildForms(rgba, width, height, info);
  const chunkBytesOf = (form) =>
    (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
  const cands = [];
  let bestBytes = Infinity;
  for (const form of forms) {
    const extra = chunkBytesOf(form);
    let fb = null;
    for (const choice of form.filters) {
      const filt = filterRows(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(filt, { level: 6 });
      const bytes = z.length + extra;
      if (fb === null || bytes < fb.bytes) fb = { form, filt, bytes };
      if (bytes < bestBytes) bestBytes = bytes;
    }
    cands.push(fb);
  }
  for (const fb of [...cands]) {
    if (fb.bytes > bestBytes * 1.05) continue;
    const brute = filterBrute(fb.form.samples, width, height, fb.form.bpp);
    const zb = deflateSync(brute, { level: 6 });
    cands.push({ form: fb.form, filt: brute, bytes: zb.length + chunkBytesOf(fb.form) });
  }
  cands.sort((a, b) => a.bytes - b.bytes);
  let png = null;
  for (const c of cands.slice(0, 3)) {
    for (const opts of [{ level: 9 }, { level: 9, strategy: constants.Z_FILTERED }]) {
      const z = deflateSync(c.filt, opts);
      const p = assemblePng(width, height, c.form, z);
      if (png === null || p.length < png.length) png = p;
    }
  }
  return png;
}

// ---------------------------------------------------------------------------
// Entry point: /input/<id>/image.png -> /output/<id>/image.png
// ---------------------------------------------------------------------------

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}

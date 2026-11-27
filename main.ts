// png-squeeze: rewrite each screenshot (/input/<id>/image.png) as the smallest lossless PNG we can
// build with Node's built-in zlib inside a fixed, deterministic work budget (no clock, no randomness:
// the same input always produces the same bytes).
//
// Method: decode to RGBA, then screen every lossless form of the image — palette (colour type 3, when
// the image holds at most 256 colours; entries ordered by count, by luminance, or by a greedy
// similarity walk, transparent entries first so tRNS stays a short prefix), grey / grey+alpha / RGB /
// RGBA (types 0/4/2/6, with a tRNS key instead of an alpha channel when every non-opaque pixel is one
// exact transparent value) — under several row-filterings (fixed filters, the minimum-sum and
// fewest-pairs heuristics, and a per-row brute force that weighs each filter by deflating the row
// after the 32 KiB before it). Candidates are weighed with zlib at level 6; the best few are then
// deflated for real at level 9 under several level/memLevel/strategy settings and the smallest
// finished PNG wins. Filtering heuristics and the form screen follow the contest kit's own scale
// compressor (make.fun, MIT); the extra palette orderings and the level-9 final trials are ours.
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* ---------------------------------- PNG writing ---------------------------------- */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const b = new Uint8Array(13);
  const v = new DataView(b.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  b[8] = 8;
  b[9] = colourType;
  return b;
}

/* ---------------------------------- PNG decoding --------------------------------- */

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode a contest-format PNG (8-bit, non-interlaced, types 0/2/3/4/6) to {rgba, width, height}. */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colourType = -1;
  let plte = null;
  let trns = null;
  const idat = [];
  let idatLen = 0;
  for (let at = 8; at + 8 <= bytes.length; ) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') break;
    at += 12 + len;
  }
  const joined = new Uint8Array(idatLen);
  let off = 0;
  for (const part of idat) {
    joined.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(joined);
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ro = y * (stride + 1);
    const so = y * stride;
    const filter = raw[ro];
    for (let x = 0; x < stride; x++) {
      const v = raw[ro + 1 + x];
      const left = x >= ch ? samples[so + x - ch] : 0;
      const up = y > 0 ? samples[so + x - stride] : 0;
      const upLeft = y > 0 && x >= ch ? samples[so + x - stride - ch] : 0;
      let out;
      if (filter === 0) out = v;
      else if (filter === 1) out = v + left;
      else if (filter === 2) out = v + up;
      else if (filter === 3) out = v + ((left + up) >> 1);
      else out = v + paeth(left, up, upLeft);
      samples[so + x] = out & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0, d = 0; i < width * height; i++, s += ch, d += 4) {
    if (colourType === 6) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = samples[s + 3];
    } else if (colourType === 2) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        trns !== null &&
        samples[s] === ((trns[0] << 8) | trns[1]) &&
        samples[s + 1] === ((trns[2] << 8) | trns[3]) &&
        samples[s + 2] === ((trns[4] << 8) | trns[5])
          ? 0
          : 255;
    } else if (colourType === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = trns !== null && samples[s] === ((trns[0] << 8) | trns[1]) ? 0 : 255;
    } else if (colourType === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    } else {
      const idx = samples[s];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

/* ------------------------------- Image analysis ---------------------------------- */

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, rgba.length >>> 2);
}

/** Whether every pixel is opaque, whether every pixel is grey, and its colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

/** The one fully transparent value the image may key by tRNS, or null. */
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

/* --------------------------------- Palette forms --------------------------------- */

const lumOf = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

/** Order one group of colours (all sharing the same transparency class) by `order`. */
function orderGroup(group, order) {
  const g = [...group];
  if (order === 'luminance') {
    g.sort((x, y) => lumOf(x) - lumOf(y) || x.word - y.word);
    return g;
  }
  if (order === 'similarity') {
    // Greedy nearest-neighbour walk from the most frequent colour: neighbouring palette entries end
    // up close in colour, so filtered index rows stay small in magnitude.
    g.sort((x, y) => y.count - x.count || x.word - y.word);
    const used = new Array(g.length).fill(false);
    const out = [];
    let cur = 0;
    for (let placed = 0; placed < g.length; placed++) {
      out.push(g[cur]);
      used[cur] = true;
      let best = -1;
      let bestDist = Infinity;
      for (let i = 0; i < g.length; i++) {
        if (used[i]) continue;
        const dr = g[i].rgba[0] - g[cur].rgba[0];
        const dg = g[i].rgba[1] - g[cur].rgba[1];
        const db = g[i].rgba[2] - g[cur].rgba[2];
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestDist || (dist === bestDist && best !== -1 && g[i].count > g[best].count)) {
          bestDist = dist;
          best = i;
        }
      }
      if (best === -1) break;
      cur = best;
    }
    return out;
  }
  g.sort((x, y) => y.count - x.count || x.word - y.word);
  return g;
}

/** The palette form of an image in `order`: transparent entries first (by alpha), then the order. */
function paletteForm(rgba, colours, order) {
  const transparent = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || y.count - x.count || x.word - y.word);
  const opaque = colours.filter((c) => c.rgba[3] === 255);
  const entries = [...orderGroup(transparent, order), ...orderGroup(opaque, order)];
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
  });
  const trns =
    transparent.length === 0 ? null : Uint8Array.from(entries.slice(0, transparent.length), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** Every lossless form of the image worth screening: {colourType, bpp, samples, plte, trns, bruteOk}. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), bruteOk: false });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), bruteOk: true });
    forms.push({ ...paletteForm(rgba, colours, 'similarity'), bruteOk: true });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, bruteOk: true });
  return forms;
}

/* ---------------------------------- Filtering ------------------------------------ */

function filterRow(type, cur, prev, bpp, out) {
  for (let x = 0; x < cur.length; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev !== null ? prev[x] : 0;
    const upLeft = prev !== null && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else if (type === 4) pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += row[i] < 128 ? row[i] : 256 - row[i];
  return s;
}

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

const BRUTE_CONTEXT = 32768;

/** The image's filtered raw data under `choice`: a fixed filter 0..4, 'minsum', 'pairs' or 'brute'. */
function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else
        cost = deflateSync(
          trial[t],
          before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before },
        ).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/* ---------------------------------- The squeeze ---------------------------------- */

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = [
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
];
const FILTER_CHOICES = [0, 1, 2, 4, 'minsum', 'pairs'];

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The smallest PNG of the image our fixed screen finds. */
function squeeze(rgba, width, height) {
  const candidates = [];
  for (const form of formsOf(rgba)) {
    const choices = form.bruteOk ? [...FILTER_CHOICES, 'brute'] : FILTER_CHOICES;
    for (const choice of choices) {
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, SCREEN_OPTS);
      candidates.push({
        form,
        choice,
        data,
        stream: new Uint8Array(stream.buffer, stream.byteOffset, stream.length),
        size: stream.length + chunkBytes(form),
      });
    }
  }
  candidates.sort((a, b) => a.size - b.size);
  const finalists = candidates.slice(0, 3);
  for (const c of candidates) {
    if (c.choice === 'brute' && !finalists.includes(c)) finalists.push(c);
  }
  let best = null;
  const consider = (form, stream) => {
    const size = stream.length + chunkBytes(form);
    if (best === null || size < best.size) best = { form, stream, size };
  };
  for (const c of finalists) {
    consider(c.form, c.stream);
    for (const opts of FINAL_OPTS) {
      const stream = deflateSync(c.data, opts);
      consider(c.form, new Uint8Array(stream.buffer, stream.byteOffset, stream.length));
    }
  }
  return pngOfForm(width, height, best.form, best.stream);
}

/* ------------------------------------- Main -------------------------------------- */

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}

// png-squeeze: a lossless PNG re-encoder for make.fun's "Squeeze screenshots into the smallest PNG".
//
// Reads every instance under the input directory (each <id>/image.png, a 1280x720 RGBA screenshot stored
// uncompressed) and writes the same pixels to the output directory as the smallest PNG it can build:
//   - the pixels are decoded once to RGBA (every channel kept exactly, a fully transparent pixel's colour too);
//   - every lossless form that can hold the image is built: a palette (colour type 3, three entry orders) when
//     the image has at most 256 colours, grey (0), grey+alpha (4), RGB (2) or RGBA (6), with a tRNS key when
//     the only transparency is one exact value no opaque pixel uses;
//   - each form's rows are filtered several ways in one shared screening pass (every fixed filter and three
//     per-row heuristics over the same five filtered variants of each row); the screened datasets are pooled
//     across forms, ranked by a level-6 deflate, and the best few are really deflated at level 9;
//   - the smallest whole PNG wins. All choices are functions of the pixels alone -- no clock, no randomness
//     -- so two runs of this program on the same set write byte-identical answers.
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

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

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

/** The whole PNG file holding `idat` (one zlib stream) for an image of the given form. */
function pngFile(width, height, colourType, plte, trns, idat) {
  const chunks = [];
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  chunks.push(['IHDR', ihdr]);
  if (plte !== null) chunks.push(['PLTE', plte]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** Bytes the PLTE and tRNS chunks of a form take in the file (12 bytes of framing around each). */
const formOverhead = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/* ---------------------------------- PNG reading ---------------------------------- */

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Decode a PNG of bit depth 8, not interlaced, colour type 0, 2, 3, 4 or 6 to RGBA bytes, expanding palette,
 * grey and tRNS exactly as PNG means them. Throws on anything else; the caller falls back to copying the
 * input file, which is always itself an answer in the stated format.
 */
function decodeToRgba(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (header === null) throw new Error('no IHDR');
  if (header.depth !== 8 || header.interlace !== 0 || !(header.colourType in CHANNELS)) {
    throw new Error(`unsupported PNG: depth ${header.depth}, colour type ${header.colourType}, interlace ${header.interlace}`);
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflated size mismatch');

  // Unfilter into a fresh samples buffer.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error(`bad filter type ${ft}`);
  }

  // Expand the samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

/* ---------------------------------- Image forms ---------------------------------- */

/** What an image holds: all-opaque?, all-grey?, and its colour list when it has at most 256 colours. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const e = counts.get(word);
      if (e === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, { word, r: rgba[d], g: rgba[d + 1], b: rgba[d + 2], a: rgba[d + 3], count: 1, first: i });
      } else e.count++;
    }
  }
  return { opaque, grey, colours: many ? null : [...counts.values()] };
}

/**
 * The one fully transparent value an image may key by tRNS instead of carrying an alpha channel: every pixel
 * is opaque or that exact value at alpha 0, and no opaque pixel shares the value. Null when there is none.
 */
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

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA bytes. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = CHANNELS[ct];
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

const ORDER_KEYS = {
  count: (c) => -c.count,
  luminance: (c) => 299 * c.r + 587 * c.g + 114 * c.b,
  first: (c) => c.first,
};

/**
 * A palette form: entries with an alpha below 255 first (so tRNS stays short), each group ordered by `order`;
 * ties break on the colour word, so the palette is a pure function of the image.
 */
function paletteForm(rgba, colours, order) {
  const keyOf = ORDER_KEYS[order];
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    const kx = keyOf(x);
    const ky = keyOf(y);
    if (kx !== ky) return kx - ky;
    return x.word < y.word ? -1 : 1;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = -1;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = i;
  });
  const trns = lastTransparent < 0 ? null : Uint8Array.from(entries.slice(0, lastTransparent + 1), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, palette: true };
}

/**
 * Every lossless form worth trying for an image. A palette image that is not grey is held in a byte a pixel,
 * so its channel form is not tried (the same call the contest's own scale compressor makes); a grey palette
 * image races its palette against its grey form.
 */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) forms.push(paletteForm(rgba, colours, order));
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
  forms.push({ colourType: ct, bpp: CHANNELS[ct], samples: samplesOf(rgba, ct), plte: null, trns, palette: false });
  return forms;
}

/* ---------------------------------- Filtering ---------------------------------- */

/** c * log2(c) for c in [0, 8192], the entropy costs' building block (0 at 0). */
const CLOGC = (() => {
  const t = new Float64Array(8193);
  for (let c = 1; c < t.length; c++) t[c] = c * Math.log2(c);
  return t;
})();
const clogc = (c) => (c < CLOGC.length ? CLOGC[c] : c * Math.log2(c));

/** The three heuristics' costs of bytes[start, end) in one pass: the minimum-sum (the bytes read as signed,
 * absolute, summed), an entropy estimate (the more repeated the byte values, the cheaper the row should
 * deflate; returned negated, as -sum c*log2(c)) and, when `seen` is given, the count of distinct pairs of
 * neighbouring bytes (fewer: more structure for the deflater to exploit). */
function rowCosts(bytes, start, end, hist, seen, stamp) {
  hist.fill(0);
  let minsum = 0;
  let pairs = 0;
  let prev = -1;
  for (let i = start; i < end; i++) {
    const v = bytes[i];
    minsum += v < 128 ? v : 256 - v;
    hist[v]++;
    if (seen !== null && prev >= 0) {
      const pair = (prev << 8) | v;
      if (seen[pair] !== stamp) {
        seen[pair] = stamp;
        pairs++;
      }
    }
    prev = v;
  }
  let s = 0;
  for (let b = 0; b < 256; b++) if (hist[b] > 0) s += clogc(hist[b]);
  return [minsum, -s, pairs];
}

/**
 * One pass over an image of `samples` that builds every screened filtered dataset at once: the five fixed
 * filters (a dataset per filter type, every row behind that type) and the per-row heuristic choices 'minsum',
 * 'entropy' and -- for channel forms, whose samples carry farther than a byte -- 'pairs' (each row the filter
 * whose filtered bytes score least by that heuristic, the lower type on a tie). The five filtered variants of
 * a row are computed once, with the filter arithmetic inlined, and shared by every dataset and every cost, so
 * screening costs little more than the five fixed filters alone. Datasets come back in a fixed order.
 */
function screenDatasets(samples, width, height, bpp, palette) {
  const stride = width * bpp;
  const rowBytes = stride + 1;
  const fixed = [0, 1, 2, 3, 4].map(() => new Uint8Array(height * rowBytes));
  const minsumData = new Uint8Array(height * rowBytes);
  const entropyData = new Uint8Array(height * rowBytes);
  const pairsData = palette ? null : new Uint8Array(height * rowBytes);
  const hist = new Int32Array(256);
  const seen = new Int32Array(65536);
  let stamp = 0;
  const costM = new Float64Array(5);
  const costE = new Float64Array(5);
  const costP = new Float64Array(5);
  for (let y = 0; y < height; y++) {
    const at = y * rowBytes;
    const cur = y * stride;
    const prev = cur - stride;
    const hasPrev = y > 0;
    // The five filtered variants of this row, written straight into the fixed datasets.
    for (let t = 0; t < 5; t++) {
      const out = fixed[t];
      out[at] = t;
      const o = at + 1;
      if (t === 0) {
        for (let i = 0; i < stride; i++) out[o + i] = samples[cur + i];
      } else if (t === 1) {
        for (let i = 0; i < stride; i++) out[o + i] = samples[cur + i] - (i >= bpp ? samples[cur + i - bpp] : 0);
      } else if (t === 2) {
        for (let i = 0; i < stride; i++) out[o + i] = samples[cur + i] - (hasPrev ? samples[prev + i] : 0);
      } else if (t === 3) {
        for (let i = 0; i < stride; i++) {
          out[o + i] = samples[cur + i] - (((i >= bpp ? samples[cur + i - bpp] : 0) + (hasPrev ? samples[prev + i] : 0)) >> 1);
        }
      } else {
        for (let i = 0; i < stride; i++) {
          const a = i >= bpp ? samples[cur + i - bpp] : 0;
          const b = hasPrev ? samples[prev + i] : 0;
          const c = hasPrev && i >= bpp ? samples[prev + i - bpp] : 0;
          const p = a + b - c;
          const pa = p > a ? p - a : a - p;
          const pb = p > b ? p - b : b - p;
          const pc = p > c ? p - c : c - p;
          out[o + i] = samples[cur + i] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
        }
      }
    }
    // Each heuristic's winning variant of this row, copied into that heuristic's dataset.
    let bestM = 0;
    let bestE = 0;
    let bestP = 0;
    for (let t = 0; t < 5; t++) {
      const costs = rowCosts(fixed[t], at + 1, at + 1 + stride, hist, pairsData !== null ? seen : null, ++stamp);
      costM[t] = costs[0];
      costE[t] = costs[1];
      costP[t] = costs[2];
      if (costM[t] < costM[bestM]) bestM = t;
      if (costE[t] < costE[bestE]) bestE = t;
      if (pairsData !== null && costP[t] < costP[bestP]) bestP = t;
    }
    minsumData[at] = bestM;
    minsumData.set(fixed[bestM].subarray(at + 1, at + 1 + stride), at + 1);
    entropyData[at] = bestE;
    entropyData.set(fixed[bestE].subarray(at + 1, at + 1 + stride), at + 1);
    if (pairsData !== null) {
      pairsData[at] = bestP;
      pairsData.set(fixed[bestP].subarray(at + 1, at + 1 + stride), at + 1);
    }
  }
  const sets = [
    { choice: 0, data: fixed[0] },
    { choice: 1, data: fixed[1] },
    { choice: 2, data: fixed[2] },
    { choice: 3, data: fixed[3] },
    { choice: 4, data: fixed[4] },
    { choice: 'minsum', data: minsumData },
    { choice: 'entropy', data: entropyData },
  ];
  if (pairsData !== null) sets.push({ choice: 'pairs', data: pairsData });
  return sets;
}

/* ---------------------------------- Encoding ---------------------------------- */

/**
 * The smallest PNG of an image: every form is screened into its filtered datasets, and all of them are
 * pooled and ranked by a level-6 deflate (the level the contest's own scale compressor screens at; its
 * winner matched the level-9 winner on every form of every practice screenshot), each form's chunk
 * overhead counted in. The best four, plus every form's unfiltered dataset (whose long matches a quick
 * deflate undervalues, and which won outright on several practice screenshots), are deflated at zlib
 * level 9; the winner's data is retried under another strategy (and, for a channel form, a deeper memory
 * level), and the smallest whole file is kept. First wins a tie, in a fixed order, so the answer depends
 * on the pixels alone.
 */
function encodeImage(rgba, width, height) {
  let best = null;
  const consider = (form, stream, data) => {
    const total = stream.length + formOverhead(form) + 57; // signature + IHDR + IDAT framing + IEND
    if (best === null || total < best.total) best = { form, stream, total, data };
  };
  const pooled = [];
  for (const form of formsOf(rgba)) {
    for (const set of screenDatasets(form.samples, width, height, form.bpp, form.palette)) {
      const probe = deflateSync(set.data, { level: 6, strategy: constants.Z_DEFAULT_STRATEGY });
      pooled.push({ form, data: set.data, choice: set.choice, rank: probe.length + formOverhead(form) });
    }
  }
  pooled.sort((a, b) => a.rank - b.rank);
  const shortlist = pooled.slice(0, 4);
  for (const cand of pooled) {
    if (cand.choice === 0 && !shortlist.includes(cand)) shortlist.push(cand);
  }
  for (const cand of shortlist) {
    consider(cand.form, deflateSync(cand.data, { level: 9, strategy: constants.Z_DEFAULT_STRATEGY }), cand.data);
  }
  // The winning data under another deflate strategy, and a deeper memory level or (for a palette) RLE.
  for (const extra of [
    { level: 9, strategy: constants.Z_FILTERED },
    best.form.palette
      ? { level: 9, strategy: constants.Z_RLE }
      : { level: 9, strategy: constants.Z_DEFAULT_STRATEGY, memLevel: 9 },
  ]) {
    consider(best.form, deflateSync(best.data, extra), best.data);
  }
  return pngFile(width, height, best.form.colourType, best.form.plte, best.form.trns, best.stream);
}

/* ---------------------------------- The run ---------------------------------- */

for (const id of readdirSync(INPUT_DIR).sort()) {
  const from = join(INPUT_DIR, id, 'image.png');
  const toDir = join(OUTPUT_DIR, id);
  mkdirSync(toDir, { recursive: true });
  const input = new Uint8Array(readFileSync(from));
  let answer = input;
  try {
    const { width, height, rgba } = decodeToRgba(input);
    const encoded = encodeImage(rgba, width, height);
    if (encoded.length < input.length) answer = encoded;
  } catch {
    // Anything the encoder does not handle keeps the input's own bytes: a valid, exact, if unshrunk, answer.
  }
  writeFileSync(join(toDir, 'image.png'), answer);
}

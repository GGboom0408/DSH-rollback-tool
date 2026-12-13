/**
 * lzma.js — pure-JS LZMA1 / LZMA2 raw decoder, x86 BCJ filter, Delta filter.
 * Zero native deps, zero npm deps: only plain JS on typed arrays.
 *
 * Range decoder state is kept in module-scope variables (fastest in V8 and
 * safe because decoding is strictly sequential per thread).
 */

// ---------------------------------------------------------------- constants
const kTopValue = 0x1000000;
const kBitModelTotal = 2048;
const kNumMoveBits = 5;

/* probability model layout — mirrors LZMA SDK's LZMA_BASE_SIZE = 1846 */
const O_IS_MATCH = 0;        // 12 * 16
const O_IS_REP = 192;        // 12
const O_IS_REP_G0 = 204;     // 12
const O_IS_REP_G1 = 216;     // 12
const O_IS_REP_G2 = 228;     // 12
const O_IS_REP0_LONG = 240;  // 12 * 16
const O_POS_SLOT = 432;      // 4 * 64
const O_SPEC_POS = 688;      // 114
const O_ALIGN = 802;         // 16
const O_LEN = 818;           // 2 + 128 + 128 + 256
const O_REP_LEN = 1332;      // 2 + 128 + 128 + 256
const LIT_SIZE = 0x300;
const BASE_PROBS = 1846;     // 818 + 514 + 514

// ------------------------------------------------------------ range decoder
let RC_BUF = null;
let RC_POS = 0;
let RC_END = 0;
let RC_RANGE = 0;
let RC_CODE = 0;

function rcInit(buf, pos, end) {
  RC_BUF = buf;
  RC_POS = pos;
  RC_END = end;
  RC_RANGE = 0xFFFFFFFF;
  // 5 bytes: the first is always 0 and falls out of the 32-bit window.
  const stop = Math.min(pos + 5, end);
  let code = 0;
  for (let i = pos; i < stop; i++) code = ((code << 8) | buf[i]) >>> 0;
  RC_CODE = code;
  RC_POS = stop;
}

function rcBit(probs, i) {
  const range = RC_RANGE;
  const bound = (range >>> 11) * probs[i]; // < 2^32, exact as a double
  if (RC_CODE < bound) {
    RC_RANGE = bound;
    if (bound < kTopValue) rcNormalize();
    probs[i] = probs[i] + ((kBitModelTotal - probs[i]) >> kNumMoveBits);
    return 0;
  }
  RC_CODE = (RC_CODE - bound) >>> 0;
  RC_RANGE = (range - bound) >>> 0;
  if (RC_RANGE < kTopValue) rcNormalize();
  probs[i] = probs[i] - (probs[i] >> kNumMoveBits);
  return 1;
}

function rcNormalize() {
  RC_RANGE = (RC_RANGE << 8) >>> 0;
  RC_CODE = ((RC_CODE << 8) | (RC_POS < RC_END ? RC_BUF[RC_POS++] : 0)) >>> 0;
}

function rcDirect(nbits) {
  let res = 0;
  while (nbits-- > 0) {
    RC_RANGE = RC_RANGE >>> 1;
    let bit = 0;
    if (RC_CODE >= RC_RANGE) {
      RC_CODE = (RC_CODE - RC_RANGE) >>> 0;
      bit = 1;
    }
    if (RC_RANGE < kTopValue) rcNormalize();
    res = res * 2 + bit;
  }
  return res >>> 0;
}

/** MSB-first bit tree of `nbits` levels. */
function btDec(probs, off, nbits) {
  let m = 1;
  for (let i = 0; i < nbits; i++) m = (m << 1) | rcBit(probs, off + m);
  return m - (1 << nbits);
}

/** LSB-first (reverse) bit tree of `nbits` levels. */
function btRev(probs, off, nbits) {
  let m = 1;
  let sym = 0;
  for (let i = 0; i < nbits; i++) {
    const b = rcBit(probs, off + m);
    m = (m << 1) | b;
    sym |= b << i;
  }
  return sym;
}

function lenDec(probs, base, posState) {
  if (rcBit(probs, base) === 0) return btDec(probs, base + 2 + (posState << 3), 3);
  if (rcBit(probs, base + 1) === 0) return 8 + btDec(probs, base + 2 + 128 + (posState << 3), 3);
  return 16 + btDec(probs, base + 2 + 256, 8);
}

function distDec(probs, len) {
  const lenState = len < 6 ? len - 2 : 3;
  const posSlot = btDec(probs, O_POS_SLOT + (lenState << 6), 6);
  if (posSlot < 4) return posSlot;
  const numDirectBits = (posSlot >> 1) - 1;
  let dist = (2 | (posSlot & 1)) << numDirectBits;
  if (posSlot < 14) {
    dist += btRev(probs, O_SPEC_POS + dist - posSlot - 1, numDirectBits);
  } else {
    dist = dist + rcDirect(numDirectBits - 4) * 16;
    dist += btRev(probs, O_ALIGN, 4);
  }
  return dist >>> 0;
}

/**
 * Core LZMA match/literal loop (LzmaDec_DecodeToBuf).
 * Decodes from the current range-coder state into out[op..outEnd).
 * `st` = Int32Array(5): [state, rep0, rep1, rep2, rep3] — persists between
 * LZMA2 chunks that do not reset state.
 */
function decodeCore(probs, out, op, outEnd, lc, lp, pb, dictStart, dictSize, st) {
  const posMask = (1 << pb) - 1;
  const lpMask = (1 << lp) - 1;
  const dictLimit = dictSize === 0xFFFFFFFF ? dictStart : dictStart;
  const litSpan = LIT_SIZE << lc; // per lp bucket
  let state = st[0];
  let rep0 = st[1];
  let rep1 = st[2];
  let rep2 = st[3];
  let rep3 = st[4];

  while (op < outEnd) {
    const posState = op & posMask;
    if (rcBit(probs, O_IS_MATCH + (state << 4) + posState) === 0) {
      // ---- literal ----
      const prevByte = op > dictStart ? out[op - 1] : 0;
      const litOff = O_LITERAL_OFF + litSpan * (op & lpMask) + (LIT_SIZE * (prevByte >>> (8 - lc)));
      let symbol = 1;
      if (state >= 7) {
        let matchByte = out[op - rep0 - 1];
        while (symbol < 0x100) {
          const matchBit = (matchByte >>> 7) & 1;
          matchByte = (matchByte << 1) & 0xFF;
          const bit = rcBit(probs, litOff + ((1 + matchBit) << 8) + symbol);
          symbol = (symbol << 1) | bit;
          if (matchBit !== bit) {
            while (symbol < 0x100) symbol = (symbol << 1) | rcBit(probs, litOff + symbol);
            break;
          }
        }
      } else {
        while (symbol < 0x100) symbol = (symbol << 1) | rcBit(probs, litOff + symbol);
      }
      out[op++] = symbol & 0xFF;
      state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
      continue;
    }

    // ---- match ----
    let len;
    if (rcBit(probs, O_IS_REP + state) !== 0) {
      if (op === dictStart) throw new Error('LZMA: rep match at stream start');
      if (rcBit(probs, O_IS_REP_G0 + state) === 0) {
        if (rcBit(probs, O_IS_REP0_LONG + (state << 4) + posState) === 0) {
          // short rep: single byte
          state = state < 7 ? 9 : 11;
          out[op] = out[op - rep0 - 1];
          op++;
          continue;
        }
      } else {
        let dist;
        if (rcBit(probs, O_IS_REP_G1 + state) === 0) {
          dist = rep1;
        } else {
          if (rcBit(probs, O_IS_REP_G2 + state) === 0) {
            dist = rep2;
          } else {
            dist = rep3;
            rep3 = rep2;
          }
          rep2 = rep1;
        }
        rep1 = rep0;
        rep0 = dist;
      }
      len = lenDec(probs, O_REP_LEN, posState) + 2;
      state = state < 7 ? 8 : 11;
    } else {
      rep3 = rep2;
      rep2 = rep1;
      rep1 = rep0;
      len = lenDec(probs, O_LEN, posState) + 2;
      state = state < 7 ? 7 : 10;
      rep0 = distDec(probs, len);
      if (rep0 === 0xFFFFFFFF) {
        // end-of-stream marker
        st[0] = state;
        st[1] = rep0;
        st[2] = rep1;
        st[3] = rep2;
        st[4] = rep3;
        return -op - 1; // signal "end marker"
      }
    }

    const lowLimit = dictSize === 0xFFFFFFFF ? dictStart : Math.max(dictStart, op - dictSize);
    if (op - rep0 - 1 < lowLimit) throw new Error(`LZMA: bad distance ${rep0} at ${op} (limit ${lowLimit})`);
    let src = op - rep0 - 1;
    const stop = Math.min(op + len, outEnd);
    while (op < stop) out[op++] = out[src++];
  }

  st[0] = state;
  st[1] = rep0;
  st[2] = rep1;
  st[3] = rep2;
  st[4] = rep3;
  return op;
}

/* literal probs live after the 1846 base entries; set per stream */
let O_LITERAL_OFF = BASE_PROBS;

function allocProbs(lc, lp) {
  const probs = new Uint16Array(BASE_PROBS + (LIT_SIZE << (lc + lp)));
  probs.fill(kBitModelTotal >> 1);
  O_LITERAL_OFF = BASE_PROBS;
  return probs;
}

// ------------------------------------------------------------------- LZMA1
function decodeLzma1Into(src, srcOff, srcEnd, out, outOff, outLen, opt) {
  const lc = opt.lc | 0;
  const lp = opt.lp | 0;
  const pb = opt.pb | 0;
  const probs = allocProbs(lc, lp);
  const st = new Int32Array(5);
  rcInit(src, srcOff, srcEnd);
  const dictSize = opt.dictSize >>> 0;
  const r = decodeCore(probs, out, outOff, outOff + outLen, lc, lp, pb, outOff, dictSize, st);
  if (r < 0) {
    if (outOff + outLen !== outOff) return; // end marker accepted, caller checks length
  }
}

// ------------------------------------------------------------------- LZMA2
function decodeLzma2Into(src, srcOff, srcLen, out, outOff, outLen, dictSize) {
  const srcEnd = srcOff + srcLen;
  const outEnd = outOff + outLen;
  let sp = srcOff;
  let op = outOff;
  let dictStart = op;

  let lc = 3, lp = 0, pb = 2;
  let probs = allocProbs(lc, lp);
  const st = new Int32Array(5);
  let haveProps = false;

  while (sp < srcEnd && op < outEnd) {
    const control = src[sp++];
    if (control === 0) break;

    if (control < 0x80) {
      // uncompressed chunk: control 1 = dict reset, 2 = continue
      const uSize = ((src[sp] << 8) | src[sp + 1]) + 1;
      sp += 2;
      if (control === 1) dictStart = op;
      if (sp + uSize > srcEnd || op + uSize > outEnd) throw new Error('LZMA2: truncated stored chunk');
      out.set(src.subarray(sp, sp + uSize), op);
      sp += uSize;
      op += uSize;
      // NOTE: an uncompressed chunk does NOT reset the LZMA coder state.
      // liblzma/xz keeps state+rep distances across it, and a following 0x80
      // ("continue") chunk inherits them. Zeroing here corrupts rep matches.
      continue;
    }

    const uSize = (((control & 0x1F) << 16) | (src[sp] << 8) | src[sp + 1]) + 1;
    sp += 2;
    const cSize = ((src[sp] << 8) | src[sp + 1]) + 1;
    sp += 2;
    const reset = (control >> 5) & 3;

    if (reset >= 2) {
      const p = src[sp++];
      lc = p % 9;
      const d = (p - lc) / 9;
      lp = d % 5;
      pb = (d - lp) / 5;
      probs = allocProbs(lc, lp);
      haveProps = true;
    } else if (!haveProps) {
      throw new Error('LZMA2: first LZMA chunk carries no properties');
    }
    if (reset >= 1) {
      probs.fill(kBitModelTotal >> 1);
      st[0] = 0; st[1] = 0; st[2] = 0; st[3] = 0; st[4] = 0;
    }
    if (reset === 3) dictStart = op;

    if (sp + cSize > srcEnd) throw new Error('LZMA2: truncated compressed chunk');
    rcInit(src, sp, sp + cSize);
    const chunkEnd = op + uSize;
    const r = decodeCore(probs, out, op, chunkEnd, lc, lp, pb, dictStart, dictSize, st);
    if (r !== chunkEnd) throw new Error(`LZMA2: chunk underflow (${r - op} of ${uSize})`);
    op = chunkEnd;
    sp += cSize;
  }

  if (op !== outEnd) throw new Error(`LZMA2: output short by ${outEnd - op} bytes`);
}

// ------------------------------------------------------------- x86 BCJ filter
const MASK_TO_ALLOWED_STATUS = [1, 1, 1, 0, 1, 0, 0, 0];
const MASK_TO_BIT_NUMBER = [0, 1, 2, 2, 3, 3, 3, 3];

function test86MSByte(b) {
  return b === 0 || b === 0xFF;
}

/**
 * x86 BCJ transformation, in place — decode direction (abs -> rel).
 * Port of 7-Zip Bra86.c x86_Convert(); `ip` is the block start offset.
 */
export function bcjX86Decode(buf, ip = 0) {
  return bcjX86(buf, 0, buf.length, ip);
}

export function bcjX86(data, start, end, ip = 0) {
  const size = end - start;
  if (size < 5) return data;
  let prevMask = 0; // state & 7, always 0 for a fresh block
  let prevPosT = -1;
  let bufPos = 0;
  const limit = size - 4;
  ip = (ip + 5) >>> 0;

  for (;;) {
    let p = bufPos;
    while (p < limit && (data[start + p] & 0xFE) !== 0xE8) p++;
    bufPos = p;
    if (p >= limit) break;

    const delta = bufPos - prevPosT;
    if (delta > 3) {
      prevMask = 0;
    } else {
      prevMask = (prevMask << (delta - 1)) & 7;
      if (prevMask !== 0) {
        const b = data[start + bufPos + 4 - MASK_TO_BIT_NUMBER[prevMask]];
        if (!MASK_TO_ALLOWED_STATUS[prevMask] || test86MSByte(b)) {
          prevPosT = bufPos;
          prevMask = ((prevMask << 1) & 7) | 1;
          bufPos++;
          continue;
        }
      }
    }
    prevPosT = bufPos;

    const o = start + bufPos;
    if (test86MSByte(data[o + 4])) {
      // uint32 big-endian operand
      let src = (((data[o + 4] << 24) | (data[o + 3] << 16) | (data[o + 2] << 8) | data[o + 1]) >>> 0);
      let dest = 0;
      for (;;) {
        dest = (src - (ip + bufPos)) >>> 0;
        if (prevMask === 0) break;
        const index = MASK_TO_BIT_NUMBER[prevMask] * 8;
        if (!test86MSByte((dest >>> (24 - index)) & 0xFF)) break;
        src = (dest ^ ((((1 << (32 - index)) >>> 0) - 1) >>> 0)) >>> 0;
      }
      data[o + 1] = dest & 0xFF;
      data[o + 2] = (dest >>> 8) & 0xFF;
      data[o + 3] = (dest >>> 16) & 0xFF;
      data[o + 4] = (~(((dest >>> 24) & 1) - 1)) & 0xFF;
      bufPos += 5;
    } else {
      // Not a valid operand: mark this as a candidate for mask chaining.
      prevMask = ((prevMask << 1) & 7) | 1;
      bufPos++;
    }
  }
  return data;
}

// -------------------------------------------------------------- Delta filter
function deltaDecode(data, start, end, dist) {
  for (let i = start + dist; i < end; i++) data[i] = (data[i] + data[i - dist]) & 0xFF;
}

// -------------------------------------------------------------- public API

/** filters are in DECODE order: filters[0] is undone first. */
export function decodeLzmaRaw(input, filters, outSize) {
  const src = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (typeof outSize !== 'number' || outSize < 0) throw new Error('decodeLzmaRaw: outSize required');
  const out = new Uint8Array(outSize);
  let i = 0;

  const f0 = filters[0];
  if (f0 && f0.kind === 'lzma1') {
    decodeLzma1Into(src, 0, src.length, out, 0, outSize, f0);
    i = 1;
  } else if (f0 && f0.kind === 'lzma2') {
    decodeLzma2Into(src, 0, src.length, out, 0, outSize, f0.dictSize >>> 0);
    i = 1;
  } else {
    if (src.length < outSize) throw new Error(`stored stream too short (${src.length} < ${outSize})`);
    out.set(src.subarray(0, outSize));
  }

  for (; i < filters.length; i++) {
    const f = filters[i];
    if (f.kind === 'bcj') {
      if (f.variant && f.variant !== 'x86') throw new Error(`unsupported BCJ variant ${f.variant}`);
      bcjX86(out, 0, outSize, f.ip || 0);
    } else if (f.kind === 'delta') {
      deltaDecode(out, 0, outSize, Math.max(1, f.dist | 0));
    } else {
      throw new Error(`unsupported filter ${f.kind}`);
    }
  }
  return Buffer.from(out.buffer, out.byteOffset, outSize);
}

export function decodeLzma1(input, { lc = 3, lp = 0, pb = 2, dictSize = 1 << 24, outSize } = {}) {
  return decodeLzmaRaw(input, [{ kind: 'lzma1', lc, lp, pb, dictSize }], outSize);
}

export function decodeLzma2(input, { dictSize = 1 << 24, outSize } = {}) {
  return decodeLzmaRaw(input, [{ kind: 'lzma2', dictSize }], outSize);
}

// ------------------------------------------------------- diagnostic tracing
export function __lzma2Trace(src, out, dictSize) {
  const srcEnd = src.length;
  const outEnd = out.length;
  let sp = 0, op = 0, dictStart = 0;
  let lc = 3, lp = 0, pb = 2, probs = allocProbs(lc, lp), haveProps = false;
  const st = new Int32Array(5);
  const recs = [];
  while (sp < srcEnd && op < outEnd) {
    const control = src[sp++];
    if (control === 0) break;
    const hdrAt = sp - 1;
    if (control < 0x80) {
      const uSize = ((src[sp] << 8) | src[sp + 1]) + 1; sp += 2;
      if (control === 1) dictStart = op;
      out.set(src.subarray(sp, sp + uSize), op);
      sp += uSize;
      recs.push({ hdrAt, ctrl: control, reset: -1, uSize, outStart: op, opAfter: op + uSize, st: [...st], rep0: st[1] });
      op += uSize;
      st.fill(0);
      continue;
    }
    const uSize = (((control & 0x1F) << 16) | (src[sp] << 8) | src[sp + 1]) + 1; sp += 2;
    const cSize = ((src[sp] << 8) | src[sp + 1]) + 1; sp += 2;
    const reset = (control >> 5) & 3;
    if (reset >= 2) { const p = src[sp++]; lc = p % 9; const d = (p - lc) / 9; lp = d % 5; pb = (d - lp) / 5; probs = allocProbs(lc, lp); haveProps = true; }
    else if (!haveProps) throw new Error('no props');
    if (reset >= 1) { probs.fill(kBitModelTotal >> 1); st.fill(0); }
    if (reset === 3) dictStart = op;
    const rec = { hdrAt, ctrl: control, reset, uSize, cSize, outStart: op, lc, lp, pb, dictStart, stBefore: [...st] };
    rcInit(src, sp, sp + cSize);
    const chunkEnd = op + uSize;
    let r;
    try {
      r = decodeCore(probs, out, op, chunkEnd, lc, lp, pb, dictStart, dictSize, st);
    } catch (e) {
      rec.opAfter = op;
      rec.error = e.message;
      recs.push(rec);
      return { recs, sp, op, fatal: e.message };
    }
    rec.opAfter = r; rec.stAfter = [...st]; rec.rep0 = st[1];
    recs.push(rec);
    if (r !== chunkEnd) { rec.underflow = true; break; }
    op = chunkEnd; sp += cSize;
  }
  return { recs, sp, op };
}

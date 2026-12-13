/**
 * sevenzip.js — 7z archive reader / extractor in pure JS (Node ESM, no deps).
 *
 * Header logic is a faithful port of the reference Python implementation
 * (rollback_tool.pyw `_R`, `_sz_folder`, `_sz_streams`, `_sz_files`,
 *  `_sz_filters`, `_sz_decode`, `_sz_open`, `_sz_plan`).
 *
 * Public API (as specified):
 *   readArchive(path)            -> { names, sizes, folders, totalFiles, ... }
 *   extractArchive(path, destDir, { onProgress, signal, threads })
 *   listEntries(path)            -> [{ name, size, isDir }]
 */

import fs from '../fs.js';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { decodeLzmaRaw } from './lzma.js';

// ------------------------------------------------------------------ constants
const SZ_SIG = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);

const BCJ_METHODS = {
  '03030103': 'x86',
  '03030205': 'ppc',
  '03030401': 'ia64',
  '03030501': 'arm',
  '03030701': 'armthumb',
  '03030805': 'sparc',
};

// --------------------------------------------------------------- byte reader
class Reader {
  constructor(buf, pos = 0) {
    this.b = buf;
    this.p = pos;
  }
  byte() {
    return this.b[this.p++];
  }
  /** 7z variable-length number */
  num() {
    const first = this.byte();
    let mask = 0x80;
    let value = 0;
    for (let i = 0; i < 8; i++) {
      if ((first & mask) === 0) {
        value += (first & (mask - 1)) * 2 ** (8 * i);
        return value;
      }
      value += this.byte() * 2 ** (8 * i);
      mask >>= 1;
    }
    return value;
  }
  take(n) {
    const d = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return d;
  }
  skip(n) {
    this.p += n;
  }
  bits(count) {
    const out = new Array(count);
    let byte = 0;
    let mask = 0;
    for (let i = 0; i < count; i++) {
      if (mask === 0) {
        byte = this.byte();
        mask = 0x80;
      }
      out[i] = byte & mask ? 1 : 0;
      mask >>= 1;
    }
    return out;
  }
  digests(count) {
    const allDefined = this.byte();
    const defined = allDefined ? new Array(count).fill(1) : this.bits(count);
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = defined[i] ? this.take(4).readUInt32LE(0) : null;
    return out;
  }
}

// ------------------------------------------------------------- header parsing
function readFolder(r) {
  const ncoders = r.num();
  const coders = [];
  let totalOut = 0;
  let totalIn = 0;
  for (let i = 0; i < ncoders; i++) {
    const flag = r.byte();
    const method = Buffer.from(r.take(flag & 0x0f));
    let nin = 1;
    let nout = 1;
    if (flag & 0x10) {
      nin = r.num();
      nout = r.num();
    }
    const props = flag & 0x20 ? Buffer.from(r.take(r.num())) : Buffer.alloc(0);
    totalIn += nin;
    totalOut += nout;
    coders.push({ method, props });
  }
  for (let i = 0; i < totalOut - 1; i++) {
    r.num();
    r.num();
  }
  const packed = totalIn - (totalOut - 1);
  if (packed > 1) for (let i = 0; i < packed; i++) r.num();
  return { coders, num_out: totalOut, packed, unpack_sizes: [], crc: null };
}

function readStreams(r) {
  const info = { pack_pos: 0, pack_sizes: [], folders: [], num_unpack: null, subsizes: null };
  for (;;) {
    const pid = r.num();
    if (pid === 0x00) break;

    if (pid === 0x06) {
      // PackInfo
      info.pack_pos = r.num();
      const npack = r.num();
      for (;;) {
        const t = r.num();
        if (t === 0x00) break;
        if (t === 0x09) {
          info.pack_sizes = [];
          for (let i = 0; i < npack; i++) info.pack_sizes.push(r.num());
        } else if (t === 0x0a) {
          r.digests(npack);
        } else {
          throw new Error(`7z: unexpected PackInfo id 0x${t.toString(16)}`);
        }
      }
    } else if (pid === 0x07) {
      // UnpackInfo
      if (r.num() !== 0x0b) throw new Error('7z: expected kFolder in UnpackInfo');
      const nf = r.num();
      if (r.num() !== 0) throw new Error('7z: external folder definitions are unsupported');
      const folders = [];
      for (let i = 0; i < nf; i++) folders.push(readFolder(r));
      if (r.num() !== 0x0c) throw new Error('7z: expected kCodersUnpackSize');
      for (const f of folders) {
        f.unpack_sizes = [];
        for (let i = 0; i < f.num_out; i++) f.unpack_sizes.push(r.num());
      }
      for (;;) {
        const t = r.num();
        if (t === 0x00) break;
        if (t === 0x0a) {
          const d = r.digests(nf);
          folders.forEach((f, i) => {
            f.crc = d[i];
          });
        } else {
          throw new Error(`7z: unexpected UnpackInfo id 0x${t.toString(16)}`);
        }
      }
      info.folders = folders;
    } else if (pid === 0x08) {
      // SubStreamsInfo
      const folders = info.folders;
      let numUnpack = new Array(folders.length).fill(1);
      let subsizes = null;
      for (;;) {
        const t = r.num();
        if (t === 0x00) break;
        if (t === 0x0d) {
          numUnpack = folders.map(() => r.num());
        } else if (t === 0x09) {
          subsizes = [];
          for (let fi = 0; fi < folders.length; fi++) {
            let acc = 0;
            for (let k = 0; k < numUnpack[fi] - 1; k++) {
              const v = r.num();
              subsizes.push(v);
              acc += v;
            }
            if (numUnpack[fi]) subsizes.push(folders[fi].unpack_sizes[folders[fi].unpack_sizes.length - 1] - acc);
          }
        } else if (t === 0x0a) {
          let single = 0;
          for (let fi = 0; fi < folders.length; fi++) {
            if (numUnpack[fi] === 1 && folders[fi].crc !== null) single++;
          }
          r.digests(numUnpack.reduce((a, b) => a + b, 0) - single);
        } else {
          throw new Error(`7z: unexpected SubStreamsInfo id 0x${t.toString(16)}`);
        }
      }
      info.num_unpack = numUnpack;
      info.subsizes = subsizes;
    } else {
      throw new Error(`7z: unexpected StreamsInfo id 0x${pid.toString(16)}`);
    }
  }

  if (info.num_unpack === null) info.num_unpack = new Array(info.folders.length).fill(1);
  if (info.subsizes === null) {
    info.subsizes = info.folders.map((f) => f.unpack_sizes[f.unpack_sizes.length - 1]);
  }
  return info;
}

function readFiles(r, numFiles) {
  let names = [];
  let empty = new Array(numFiles).fill(0);
  let emptyFile = null;
  for (;;) {
    const t = r.num();
    if (t === 0x00) break;
    const size = r.num();
    const end = r.p + size;
    if (t === 0x0e) {
      empty = r.bits(numFiles);
    } else if (t === 0x0f) {
      // One bit per *streamless* entry (not per entry): 1 = empty file, 0 = directory.
      emptyFile = r.bits(empty.reduce((a, b) => a + b, 0));
    } else if (t === 0x11) {
      if (r.num() !== 0) throw new Error('7z: external file names are unsupported');
      const raw = r.take(size - 1);
      const s = raw.toString('utf16le');
      names = s.split('\u0000');
      while (names.length && names[names.length - 1] === '') names.pop();
    }
    r.p = end;
  }
  return { names, empty, emptyFile };
}

/** Map a folder's coder chain to decoder filters, in DECODE order. */
function folderFilters(folder) {
  const out = [];
  for (const c of folder.coders) {
    const mid = c.method.toString('hex');
    const p = c.props;
    if (mid === '030101') {
      // LZMA1: props = lc/lp/pb byte + 4-byte dict size
      if (p.length < 5) throw new Error('7z: LZMA1 coder without properties');
      const d0 = p[0];
      const lc = d0 % 9;
      const d1 = (d0 - lc) / 9;
      const lp = d1 % 5;
      const pb = (d1 - lp) / 5;
      out.push({ kind: 'lzma1', lc, lp, pb, dictSize: p.readUInt32LE(1) });
    } else if (mid === '21') {
      // LZMA2: one byte dict-size code
      const code = p.length ? p[0] : 24;
      const dictSize = code === 40 ? 0xffffffff : (2 | (code & 1)) * 2 ** (Math.floor(code / 2) + 11);
      out.push({ kind: 'lzma2', dictSize });
    } else if (mid === '03') {
      out.push({ kind: 'delta', dist: (p.length ? p[0] : 0) + 1 });
    } else if (BCJ_METHODS[mid]) {
      out.push({ kind: 'bcj', variant: BCJ_METHODS[mid] });
    } else {
      throw new Error(`7z: unsupported coder id ${mid}`);
    }
  }
  // 7z lists a folder's coders in DECODING order: coder 0 is the one applied
  // first to the packed bytes (e.g. LZMA2), and the last coder produces the
  // final output (e.g. x86 BCJ re-expansion). That is already the order
  // decodeLzmaRaw wants, so the list is returned as-is.
  return out;
}

function parseArchive(fd) {
  const sig = Buffer.alloc(32);
  fs.readSync(fd, sig, 0, 32, 0);
  if (!sig.subarray(0, 6).equals(SZ_SIG)) throw new Error('not a 7z archive (bad signature)');

  const nhOff = Number(sig.readBigUInt64LE(12));
  const nhSize = Number(sig.readBigUInt64LE(20));
  const nhBuf = Buffer.alloc(nhSize);
  fs.readSync(fd, nhBuf, 0, nhSize, 32 + nhOff);

  let r = new Reader(nhBuf);
  let pid = r.num();
  let headerBuf = nhBuf;
  let headerFrom = 32 + nhOff;

  if (pid === 0x17) {
    // EncodedHeader — the header itself is compressed.
    const si = readStreams(r);
    const f = si.folders[0];
    const packedLen = si.pack_sizes.reduce((a, b) => a + b, 0);
    const start = 32 + si.pack_pos;
    const packed = Buffer.alloc(packedLen);
    fs.readSync(fd, packed, 0, packedLen, start);
    const outSize = f.unpack_sizes[f.unpack_sizes.length - 1];
    headerBuf = decodeLzmaRaw(packed, folderFilters(f), outSize);
    headerFrom = -1;
    r = new Reader(headerBuf);
    pid = r.num();
  }

  if (pid !== 0x01) throw new Error(`7z: invalid header id 0x${pid.toString(16)}`);

  let streams = null;
  let names = [];
  let empty = [];
  let emptyFile = null;
  for (;;) {
    const t = r.num();
    if (t === 0x00) break;
    if (t === 0x04) {
      streams = readStreams(r);
    } else if (t === 0x05) {
      const nf = r.num();
      const f = readFiles(r, nf);
      names = f.names;
      empty = f.empty;
      emptyFile = f.emptyFile;
    } else {
      throw new Error(`7z: unexpected header field 0x${t.toString(16)}`);
    }
  }

  if (!streams) streams = { pack_pos: 0, pack_sizes: [], folders: [], num_unpack: [], subsizes: [] };

  // Assign a byte range in the archive to every folder.
  let acc = streams.pack_pos;
  let pi = 0;
  const sizes = streams.pack_sizes;
  for (const f of streams.folders) {
    const n = f.packed;
    let len = 0;
    for (let i = pi; i < pi + n; i++) len += sizes[i] || 0;
    f.offset = 32 + acc;
    f.packedLen = len;
    f.unpackSize = f.unpack_sizes[f.unpack_sizes.length - 1];
    f.filters = folderFilters(f);
    f.files = [];
    for (let i = pi; i < pi + n; i++) acc += sizes[i] || 0;
    pi += n;
  }

  // Distribute entries over folders, in stream order.
  // `empty[i]` marks entries carrying no stream; `emptyFile[k]` then tells,
  // for the k-th such entry, whether it is an empty *file* (1) or a *dir* (0).
  const entryIsDir = new Array(names.length).fill(false);
  const entryIsEmpty = new Array(names.length).fill(false);
  const emptyFileNames = [];
  let ef = 0;
  for (let i = 0; i < names.length; i++) {
    if (empty[i]) {
      const isEmptyFile = emptyFile ? !!emptyFile[ef] : false;
      ef++;
      entryIsDir[i] = !isEmptyFile;
      entryIsEmpty[i] = isEmptyFile;
      if (isEmptyFile) emptyFileNames.push(names[i].replace(/\\/g, '/'));
    }
  }
  const isDir = (i) => entryIsDir[i];

  // Bucket sentinel sizes:
  //   >= 0  real file, `size` bytes taken from the decoded folder blob
  //   -1    directory (create it)
  //   -2    streamless entry that is NOT a directory: a zero-length entry with
  //         no data and no trailing slash. The trusted reference never writes
  //         these, so we skip them too (they stay visible in `entries`).
  let sub = 0;
  let ni = 0;
  for (let fi = 0; fi < streams.folders.length; fi++) {
    const bucket = streams.folders[fi].files;
    for (let k = 0; k < streams.num_unpack[fi]; k++) {
      const size = streams.subsizes[sub++];
      while (ni < names.length && empty[ni]) {
        const nm = names[ni];
        const dir = isDir(ni);
        ni++;
        bucket.push([nm, dir ? -1 : -2]);
      }
      if (ni >= names.length) break;
      bucket.push([names[ni], size]);
      ni++;
    }
  }
  while (ni < names.length) {
    const nm = names[ni];
    const dir = isDir(ni);
    ni++;
    const last = streams.folders.length ? streams.folders[streams.folders.length - 1] : null;
    if (last) last.files.push([nm, dir ? -1 : -2]);
  }

  // Flatten entries for listing.
  // Entry kinds, per the 7z spec:
  //   streamed entry                 -> real file, size >= 0
  //   streamless, kEmptyFile bit 0   -> directory
  //   streamless, kEmptyFile bit 1   -> zero-length file that owns no stream
  const entries = [];
  let totalFiles = 0;    // streamed files only — the trusted reference's 7938
  let totalBytes = 0;
  let totalDirs = 0;
  let totalEmptyFiles = 0;
  const emptyFileSet = new Set(emptyFileNames);
  for (const f of streams.folders) {
    for (const [nm, size] of f.files) {
      const dir = size < 0;
      const name = nm.replace(/\\/g, '/');
      if (dir) {
        totalDirs++;
        entries.push({ name, size: 0, isDir: true, isEmptyFile: false });
        continue;
      }
      const isEmptyFile = size === 0 && emptyFileSet.has(name);
      if (isEmptyFile) totalEmptyFiles++;
      else {
        totalFiles++;
        totalBytes += size;
      }
      entries.push({ name, size, isDir: false, isEmptyFile });
    }
  }

  return {
    names: names.map((n) => n.replace(/\\/g, '/')),
    sizes: entries.map((e) => (e.isDir ? -1 : e.size)),
    folders: streams.folders,
    entries,
    totalFiles,
    totalBytes,
    totalFolders: streams.folders.length,
    totalDirs,
    totalEmptyFiles,
    emptyFileNames,
    encoderFlags: {
      encodedHeader: headerFrom === -1,
      emptyEntries: empty.filter(Boolean).length,
      dirs: totalDirs,
    },
  };
}

// --------------------------------------------------------------- path safety
function safeParts(name) {
  return name
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p !== '' && p !== '.' && p !== '..');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// -------------------------------------------------------------- folder decode
function decodeFolder(fd, folder) {
  const packed = Buffer.alloc(folder.packedLen);
  if (folder.packedLen > 0) fs.readSync(fd, packed, 0, folder.packedLen, folder.offset);
  return decodeLzmaRaw(packed, folder.filters, folder.unpackSize);
}

/** Decode one folder and write its files; returns number of files written. */
function emitFolder(fd, folder, destDir, opts = {}) {
  let written = 0;
  let blob = null;
  let pos = 0;
  const hasData = folder.files.some(([, s]) => s >= 0);
  if (hasData) blob = decodeFolder(fd, folder);

  for (const [rawName, size] of folder.files) {
    if (size === -2) continue; // streamless non-directory entry: nothing to write
    const parts = safeParts(rawName);
    if (!parts.length) continue;
    const target = path.join(destDir, ...parts);
    if (!target.startsWith(path.resolve(destDir))) continue;

    if (size === -1) {
      ensureDir(target);
      continue;
    }
    const parent = path.dirname(target);
    ensureDir(parent);
    const chunk = blob.subarray(pos, pos + size);
    pos += size;
    fs.writeFileSync(target, chunk);
    written++;
  }
  return written;
}

// ------------------------------------------------------------- worker plumbing
async function runWorker() {
  const { archivePath, destDir, folders } = workerData;
  const fd = fs.openSync(archivePath, 'r');
  let files = 0;
  let done = 0;
  try {
    for (const folder of folders) {
      files += emitFolder(fd, folder, destDir);
      done++;
      parentPort.postMessage({ type: 'progress', files, folders: done });
    }
    parentPort.postMessage({ type: 'done', files, folders: done });
  } catch (err) {
    parentPort.postMessage({ type: 'error', message: err.message, stack: err.stack });
  } finally {
    fs.closeSync(fd);
  }
}

if (!isMainThread && workerData && workerData.__sevenzipWorker) {
  await runWorker();
}

// ------------------------------------------------------------------ public API

/** Parse the archive header only — no file data is decoded. */
export function readArchive(archivePath) {
  const fd = fs.openSync(archivePath, 'r');
  try {
    return parseArchive(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function listEntries(archivePath) {
  const info = readArchive(archivePath);
  return info.entries.map((e) => ({ name: e.name, size: e.size, isDir: e.isDir }));
}

/**
 * Extract every entry into destDir.
 * Resolves with { files, bytes, folders, dirs, skipped }.
 */
export async function extractArchive(archivePath, destDir, opts = {}) {
  const { onProgress, signal, threads } = opts;
  const info = readArchive(archivePath);
  const dest = path.resolve(destDir);
  ensureDir(dest);

  const folders = info.folders;
  const totalFolders = folders.length;
  const totalFiles = info.totalFiles;

  let doneFiles = 0;
  let doneFolders = 0;
  let lastReport = 0;
  const report = (force) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastReport < 120) return;
    lastReport = now;
    onProgress({ doneFiles, doneFolders, totalFiles, totalFolders });
  };
  report(true);

  let nThreads = threads;
  if (nThreads == null) {
    const cpus = (await import('node:os')).cpus().length;
    nThreads = Math.max(1, Math.min(8, cpus - 1));
  }
  nThreads = Math.max(1, Math.min(32, nThreads | 0));
  if (nThreads > totalFolders) nThreads = Math.max(1, totalFolders);

  const checkAbort = () => {
    if (signal && signal.aborted) {
      const err = new Error('extraction aborted');
      err.name = 'AbortError';
      throw err;
    }
  };

  if (nThreads <= 1) {
    const fd = fs.openSync(archivePath, 'r');
    try {
      // Largest folders first keeps progress smooth; order does not affect output.
      const order = folders.map((_, i) => i).sort((a, b) => folders[b].unpackSize - folders[a].unpackSize);
      for (const i of order) {
        checkAbort();
        doneFiles += emitFolder(fd, folders[i], dest);
        doneFolders++;
        report(false);
      }
    } finally {
      fs.closeSync(fd);
    }
  } else {
    // Contiguous chunks of the (size-descending) order: good load balance.
    const order = folders.slice().sort((a, b) => b.unpackSize - a.unpackSize);
    const shards = [];
    for (let i = 0; i < nThreads; i++) shards.push([]);
    // Greedy: assign next largest folder to the lightest shard.
    const load = new Array(nThreads).fill(0);
    for (const f of order) {
      let best = 0;
      for (let i = 1; i < nThreads; i++) if (load[i] < load[best]) best = i;
      shards[best].push(f);
      load[best] += f.unpackSize;
    }

    const workerURL = new URL(import.meta.url);
    let aborted = false;
    await new Promise((resolve, reject) => {
      let running = nThreads;
      let failed = null;
      const workers = [];
      const onAbort = () => {
        aborted = true;
        for (const w of workers) w.terminate();
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      for (const shard of shards) {
        if (!shard.length) {
          running--;
          continue;
        }
        const w = new Worker(workerURL, {
          workerData: { __sevenzipWorker: true, archivePath, destDir: dest, folders: shard },
        });
        workers.push(w);
        w.on('message', (m) => {
          if (m.type === 'progress') {
            doneFiles += m.files - (w._files || 0);
            w._files = m.files;
            doneFolders += m.folders - (w._folders || 0);
            w._folders = m.folders;
            report(false);
          } else if (m.type === 'done') {
            doneFiles += m.files - (w._files || 0);
            w._files = m.files;
            doneFolders += m.folders - (w._folders || 0);
            w._folders = m.folders;
          } else if (m.type === 'error') {
            failed = failed || new Error(m.message + '\n' + (m.stack || ''));
          }
        });
        w.on('error', (e) => {
          failed = failed || e;
        });
        w.on('exit', () => {
          running--;
          if (running === 0) {
            if (signal) signal.removeEventListener('abort', onAbort);
            if (aborted) {
              const err = new Error('extraction aborted');
              err.name = 'AbortError';
              return reject(err);
            }
            if (failed) return reject(failed);
            resolve();
          }
        });
      }
      if (running === 0) {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }
    });
  }

  report(true);
  const dirs = info.entries.filter((e) => e.isDir).length;
  return {
    files: doneFiles,
    bytes: info.totalBytes,
    folders: totalFolders,
    dirs,
    skipped: 0,
  };
}

// Test hook: exposes the path sanitizer so containment can be asserted directly.
export function __safeParts(name) { return safeParts(name); }
export default { readArchive, extractArchive, listEntries };

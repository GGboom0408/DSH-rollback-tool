/**
 * installer.js — fetch a version's NSIS exe, carve the embedded 7z payload, and
 * unpack it into a staged install tree. No external binaries: the 7z container is
 * read here and handed to the in-tree pure-JS decoder (`lib/engine/*`).
 */
import fs from './fs.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { downloadTo, probeUrl } from './http.js';
import { BIN_URL, BIN_URL_ALT } from './feed.js';
import { extractArchive } from './engine/sevenzip.js';

const SEVEN_ZIP_SIG = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]); // "7z\xbc\xaf'\x1c"
const MIN_EXE_BYTES = 50 * 1024 * 1024;

export function installerCacheName(version) {
  return `deepseek-harness-${version}-win-x64.exe`;
}

export function payloadCacheName(version) {
  return `deepseek-harness-${version}-win-x64.7z`;
}

function isCached(file, minBytes) {
  try {
    return fs.statSync(file).size > minBytes;
  } catch {
    return false;
  }
}

/**
 * HEAD-probe the two known installer URL shapes and return the first that exists.
 * Returns `{ url, size }` or null.
 */
export async function resolveInstallerUrl(version) {
  const candidates = [
    BIN_URL.replace('{version}', version),
    BIN_URL_ALT.replace('{version}', version),
  ];
  for (const url of candidates) {
    const probe = await probeUrl(url);
    if (probe.ok) return { url, size: probe.size };
  }
  return null;
}

export { MIN_EXE_BYTES };

/** Download the installer exe into `cacheDir`, resuming a partial file. */
export async function downloadInstaller(version, cacheDir, { onProgress, signal } = {}) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const dest = path.join(cacheDir, installerCacheName(version));
  if (isCached(dest, MIN_EXE_BYTES)) {
    return { path: dest, cached: true, bytes: fs.statSync(dest).size };
  }

  const resolved = await resolveInstallerUrl(version);
  if (!resolved) throw new Error(`找不到 ${version} 的官方安装包（已尝试两个官方地址）`);

  const res = await downloadTo(resolved.url, dest, {
    expectedSize: resolved.size,
    onProgress,
    signal,
  });
  return { path: dest, cached: false, bytes: res.bytes, url: resolved.url };
}

/**
 * Carve the embedded 7z archive out of an NSIS exe into `outPath`.
 * Returns `{ path, bytes }`, or throws when no payload signature is found.
 */
export function carvePayload(exePath, outPath) {
  const data = fs.readFileSync(exePath);
  if (data.length >= 6 && data.subarray(0, 2).toString('latin1') !== 'MZ') {
    // Already a bare 7z archive.
    if (data.subarray(0, 6).equals(SEVEN_ZIP_SIG)) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, data);
      return { path: outPath, bytes: data.length, alreadyPlain: true };
    }
  }

  const idx = data.indexOf(SEVEN_ZIP_SIG);
  if (idx < 0) throw new Error('安装包中未找到 7z 载荷签名');

  // Next-header descriptor sits 12 bytes after the signature: offset(u64) size(u64) crc(u32)
  const descOff = idx + 12;
  if (descOff + 20 > data.length) throw new Error('7z 载荷头越界');
  const nextHeaderOffset = data.readBigUInt64LE(descOff);
  const nextHeaderSize = data.readBigUInt64LE(descOff + 8);
  const total = 32n + nextHeaderOffset + nextHeaderSize;
  if (total > BigInt(data.length - idx)) throw new Error('7z 载荷长度超出文件范围');

  const payload = data.subarray(idx, idx + Number(total));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, payload);
  return { path: outPath, bytes: payload.length, alreadyPlain: false };
}

/**
 * Unpack a carved 7z payload into `destDir`. The decoder is pure JS, so this works
 * with no 7z/tar/py on PATH.
 */
export async function extractPayload(sevenZipPath, destDir, { onProgress, signal, threads } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  const result = await extractArchive(sevenZipPath, destDir, {
    signal,
    threads,
    onProgress: (p) =>
      onProgress?.({
        done: p.doneFiles,
        total: p.totalFiles,
        doneFolders: p.doneFolders,
        totalFolders: p.totalFolders,
      }),
  });
  return result;
}

/**
 * Full pipeline: download -> carve -> extract into `stageDir`.
 * `stageDir` must be empty (or absent); on failure it is cleaned up.
 */
export async function stageVersion(version, { cacheDir, stageDir, onProgress, signal } = {}) {
  const report = (stage, extra = {}) => onProgress?.({ stage, ...extra });
  fs.mkdirSync(cacheDir, { recursive: true });

  report('download', { version });
  const exe = await downloadInstaller(version, cacheDir, {
    signal,
    onProgress: ({ done, total }) => report('download', { version, done, total }),
  });
  report('downloaded', { version, bytes: exe.bytes, cached: exe.cached });

  const payloadPath = path.join(cacheDir, payloadCacheName(version));
  let payload;
  try {
    payload = carvePayload(exe.path, payloadPath);
  } catch (error) {
    throw new Error(`解包安装包失败: ${error.message}`);
  }
  report('carved', { version, bytes: payload.bytes });

  if (fs.existsSync(stageDir)) {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
  fs.mkdirSync(stageDir, { recursive: true });

  try {
    report('extract', { version });
    const extracted = await extractPayload(payloadPath, stageDir, {
      signal,
      onProgress: ({ done, total }) => report('extract', { version, done, total }),
    });
    report('extracted', { version, files: extracted?.files ?? null });
  } catch (error) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw new Error(`解压 7z 载荷失败: ${error.message}`);
  }

  return {
    version,
    stageDir,
    exePath: exe.path,
    exeBytes: exe.bytes,
    payloadBytes: payload.bytes,
    cached: exe.cached,
    url: exe.url ?? '',
  };
}

/** sha512 of a file, hex or base64 — used to verify feed-declared hashes. */
export function hashFile(file, encoding = 'base64', { signal } = {}) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    const stream = fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 });
    stream.on('data', (chunk) => {
      if (signal?.aborted) {
        stream.destroy(new Error('aborted'));
        return;
      }
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest(encoding)));
  });
}

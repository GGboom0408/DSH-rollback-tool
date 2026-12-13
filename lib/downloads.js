/**
 * downloads.js — the shelf of version trees that were downloaded but not installed.
 *
 * A download lives in the cache directory as `stage-<version>`; a small manifest
 * beside it records the file count and byte totals, so listing the shelf never has
 * to walk ~8,000 files on every status poll. A directory without a manifest is a
 * half-finished download and is reported as such rather than silently as complete.
 */
import fs from './fs.js';
import path from 'node:path';
import { cacheDir, ensureDir } from './config.js';
import { isValidInstall, dirStats } from './version.js';
import { installerCacheName, payloadCacheName } from './installer.js';

const STAGE_PREFIX = 'stage-';
const MANIFEST_PREFIX = 'downloaded-';

/**
 * Version strings arrive from the browser and become path segments, so anything
 * that could climb out of the cache directory is refused here rather than later.
 */
export function safeVersion(raw) {
  const version = String(raw || '').trim();
  if (!version) throw new Error('缺少版本号');
  if (version.length > 64) throw new Error(`版本号过长: ${version}`);
  if (!/^[0-9A-Za-z][0-9A-Za-z._+-]*$/.test(version)) {
    throw new Error(`版本号不合法: ${version}`);
  }
  if (version.includes('..')) throw new Error(`版本号不合法: ${version}`);
  return version;
}

export function stageDirFor(version) {
  return path.join(cacheDir(), `${STAGE_PREFIX}${safeVersion(version)}`);
}

export function manifestPathFor(version) {
  return path.join(cacheDir(), `${MANIFEST_PREFIX}${safeVersion(version)}.json`);
}

export function readManifest(version) {
  try {
    return JSON.parse(fs.readFileSync(manifestPathFor(version), 'utf8'));
  } catch {
    return null;
  }
}

/** Record a finished extraction; the byte total is measured once, here. */
export function markDownloaded(version, { stageDir, files = 0, exeBytes = 0, payloadBytes = 0 } = {}) {
  ensureDir(cacheDir());
  let bytes = 0;
  let counted = Number(files) || 0;
  try {
    const stats = dirStats(stageDir || stageDirFor(version));
    bytes = stats.bytes;
    counted = counted || stats.files;
  } catch {
    /* totals stay at zero: better than a wrong number */
  }
  const manifest = {
    version: safeVersion(version),
    stageDir: stageDir || stageDirFor(version),
    files: counted,
    bytes,
    exeBytes: Number(exeBytes) || 0,
    payloadBytes: Number(payloadBytes) || 0,
    at: new Date().toISOString(),
  };
  fs.writeFileSync(manifestPathFor(version), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/** Everything on the shelf, newest first. `complete` means the tree is usable. */
export function listDownloaded() {
  let versions = [];
  try {
    versions = fs
      .readdirSync(cacheDir(), { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(STAGE_PREFIX))
      .map((e) => e.name.slice(STAGE_PREFIX.length));
  } catch {
    versions = [];
  }

  const items = versions.map((version) => {
    const stageDir = stageDirFor(version);
    const manifest = readManifest(version);
    const usable = isValidInstall(stageDir);
    return {
      version,
      path: stageDir,
      files: manifest?.files || 0,
      bytes: manifest?.bytes || 0,
      exeBytes: manifest?.exeBytes || 0,
      at: manifest?.at || '',
      usable,
      complete: Boolean(manifest) && usable,
    };
  });

  return items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

export function findDownloaded(version) {
  const wanted = safeVersion(version);
  return listDownloaded().find((item) => item.version === wanted) || null;
}

/**
 * Drop a downloaded version: the extracted tree, the cached installer, the carved
 * payload, and the manifest. Every path is re-checked to sit inside the cache so a
 * stray manifest can never point the deletion somewhere else.
 */
export function removeDownloaded(version) {
  const safe = safeVersion(version);
  const root = path.resolve(cacheDir()) + path.sep;
  const removed = [];

  const targets = [
    stageDirFor(safe),
    manifestPathFor(safe),
    path.join(cacheDir(), installerCacheName(safe)),
    path.join(cacheDir(), payloadCacheName(safe)),
    `${path.join(cacheDir(), installerCacheName(safe))}.part`,
    `${path.join(cacheDir(), payloadCacheName(safe))}.part`,
  ];

  for (const target of targets) {
    const resolved = path.resolve(target);
    if (!resolved.startsWith(root)) throw new Error(`拒绝删除缓存之外的路径: ${target}`);
    try {
      if (!fs.existsSync(resolved)) continue;
      fs.rmSync(resolved, { recursive: true, force: true });
      removed.push(resolved);
    } catch (error) {
      throw new Error(`删除失败（${path.basename(resolved)}）: ${error.message}`);
    }
  }

  return { version: safe, removed, count: removed.length };
}

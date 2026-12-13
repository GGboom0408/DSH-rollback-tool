/**
 * snapshot.js — copy an installed DSH tree into the version library and verify it.
 *
 * A snapshot is only usable for rollback when its file-count and byte-total match
 * the source at copy time; anything else is treated as a corrupt snapshot.
 */
import fs from './fs.js';
import path from 'node:path';
import { dirStats, sameStats, readVersionLabel, isValidInstall } from './version.js';
import { libraryDir, ensureDir, addVersionEntry, loadConfig } from './config.js';

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function safeLabel(label) {
  return String(label || 'unknown').replace(/[^0-9A-Za-z._-]+/g, '_').slice(0, 48);
}

function uniquePath(base) {
  if (!fs.existsSync(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}_${i}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`无法生成唯一目录名: ${base}`);
}

/** Recursive copy with symlink preservation; returns the copied dir. */
function copyTree(src, dest) {
  fs.cpSync(src, dest, {
    recursive: true,
    dereference: false,
    preserveTimestamps: true,
    errorOnExist: true,
    force: false,
  });
  return dest;
}

/**
 * Snapshot `installDir` into the library.
 * Resolves with `{ path, label, version, files, bytes, verified }`.
 */
export async function snapshotCurrent(installDir, { note = '', signal, onProgress } = {}) {
  if (!isValidInstall(installDir)) {
    throw new Error(`不是一个有效的 DSH 安装目录（缺少 resources/app.asar 或主程序）: ${installDir}`);
  }
  const { version } = readVersionLabel(installDir);
  const label = safeLabel(version);
  const dir = ensureDir(libraryDir());
  const base = path.join(dir, `v_${label}_${stamp()}`);
  const dest = uniquePath(base);

  onProgress?.({ stage: 'fingerprint' });
  const before = dirStats(installDir, { signal });
  if (before.files === 0) throw new Error('安装目录为空，拒绝创建快照');

  onProgress?.({ stage: 'copy', files: before.files, bytes: before.bytes });
  copyTree(installDir, dest);

  onProgress?.({ stage: 'verify' });
  const after = dirStats(dest, { signal });
  if (!sameStats(before, after)) {
    try {
      fs.rmSync(dest, { recursive: true, force: true });
    } catch {
      /* leave the bad copy for manual inspection */
    }
    throw new Error(
      `快照校验失败：源 ${before.files} 个文件 / ${before.bytes} 字节，副本 ${after.files} 个文件 / ${after.bytes} 字节`
    );
  }

  const entry = {
    id: path.basename(dest),
    path: dest,
    version,
    label,
    files: after.files,
    bytes: after.bytes,
    note: note || '',
    installedFrom: installDir,
  };
  addVersionEntry(entry);
  return { ...entry, verified: true };
}

/** Every snapshot on disk, newest first, with a liveness check on each path. */
export function listSnapshots() {
  const config = loadConfig();
  const known = new Map((config.versions || []).map((v) => [v.path, v]));
  let onDisk = [];
  try {
    onDisk = fs
      .readdirSync(libraryDir(), { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => path.join(libraryDir(), e.name));
  } catch {
    onDisk = [];
  }

  const items = onDisk.map((dir) => {
    const meta = known.get(dir) || {};
    const exists = fs.existsSync(path.join(dir, 'resources', 'app.asar'));
    let files = meta.files ?? 0;
    let bytes = meta.bytes ?? 0;
    if (!files || !bytes) {
      try {
        const stats = dirStats(dir);
        files = stats.files;
        bytes = stats.bytes;
      } catch {
        /* unreadable */
      }
    }
    return {
      id: path.basename(dir),
      path: dir,
      version: meta.version || readVersionLabel(dir).version,
      files,
      bytes,
      note: meta.note || '',
      createdAt: meta.createdAt || '',
      usable: exists,
    };
  });

  return items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

/** Delete one snapshot from disk and config. Refuses paths outside the library. */
export function deleteSnapshot(target) {
  const resolved = path.resolve(target);
  const root = path.resolve(libraryDir()) + path.sep;
  if (!resolved.startsWith(root)) {
    throw new Error(`拒绝删除版本库之外的路径: ${target}`);
  }
  if (!fs.existsSync(resolved)) throw new Error(`快照不存在: ${target}`);
  fs.rmSync(resolved, { recursive: true, force: true });
  const config = loadConfig();
  config.versions = (config.versions || []).filter((v) => v.path !== resolved);
  return { deleted: resolved };
}

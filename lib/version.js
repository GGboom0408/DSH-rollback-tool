/**
 * version.js — read the real DSH version out of an installed tree.
 *
 * `version` in the install root is Electron's version (e.g. 44.0.0), not DSH's.
 * The real one lives in `resources/app.asar` -> package.json
 * (name=@deepseek-ai/dsh-desktop). ASAR layout:
 *   0..4   u32 = 4
 *   4..8   u32 = headerSize
 *   8..12  u32 = headerStringSize
 *   8+headerSize .. = data area; entry offsets are relative to that base.
 */
import fs from './fs.js';
import path from 'node:path';

export const SENTINEL_REL = path.join('resources', 'app.asar');
/** Preferred exe name kept for backwards compatibility. Not every release
 * uses it (e.g. "DSH NEXT.exe"), so discovery falls back to any root exe. */
export const EXE_NAME = 'DeepSeek Harness.exe';
export const VERSION_FILE = 'version';

const PACKAGE_JSON = 'package.json';
const MAX_HEADER = 32 * 1024 * 1024;

/** Read the ASAR header table and the raw bytes of one entry. */
function readAsarEntry(asarPath, entryName) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const head = Buffer.alloc(16);
    if (fs.readSync(fd, head, 0, 16, 0) < 16) return null;
    const headerSize = head.readUInt32LE(4);
    const headerStringSize = head.readUInt32LE(12);
    if (!(headerSize > 0 && headerSize < MAX_HEADER)) return null;
    if (!(headerStringSize > 0 && headerStringSize <= headerSize)) return null;

    const headerBuf = Buffer.alloc(headerStringSize);
    fs.readSync(fd, headerBuf, 0, headerStringSize, 16);
    const header = JSON.parse(headerBuf.toString('utf8'));

    const node = header?.files?.[entryName];
    if (!node || node.offset === undefined) return null;
    const size = Number(node.size);
    if (!(size >= 0)) return null;

    // Data area starts right after the 8-byte prefix + whole header block.
    const base = 8 + headerSize;
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, base + Number(node.offset));
    return buf;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Find the main executable in an install root. Prefers the classic name, then
 * accepts any top-level .exe that is not obviously a helper/uninstaller.
 * Returns an absolute path, or '' when none is found.
 */
export function findExe(dir) {
  if (!dir) return '';
  const preferred = path.join(dir, EXE_NAME);
  try {
    if (fs.statSync(preferred).isFile()) return preferred;
  } catch {
    /* fall through to discovery */
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return '';
  }
  const ignore = /uninst|updater|helper|crash|elevate|chromedriver|swiftshader/i;
  const exes = entries
    .filter((e) => e.isFile() && /\.exe$/i.test(e.name) && !ignore.test(e.name))
    .map((e) => e.name);
  if (exes.length === 0) return '';
  // Prefer names that look like the product over generic ones.
  exes.sort((a, b) => {
    const score = (n) => (/harness|dsh|deepseek/i.test(n) ? 0 : 1);
    return score(a) - score(b) || a.length - b.length;
  });
  return path.join(dir, exes[0]);
}

/** The exe path used for diagnostics / locking probes. */
export function mainExePath(dir) {
  return findExe(dir) || path.join(dir, EXE_NAME);
}

/**
 * DSH 版本号。返回 `{ version, source }`：
 * source = 'asar' | 'version-file' | 'unknown'
 */
export function readVersionLabel(installDir) {
  const asar = path.join(installDir, SENTINEL_REL);
  const buf = readAsarEntry(asar, PACKAGE_JSON);
  if (buf) {
    try {
      const pkg = JSON.parse(buf.toString('utf8'));
      if (pkg && typeof pkg.version === 'string' && pkg.version) {
        return { version: pkg.version, source: 'asar', name: pkg.name ?? '' };
      }
    } catch {
      /* fall through */
    }
  }

  const vfile = path.join(installDir, VERSION_FILE);
  try {
    const txt = fs.readFileSync(vfile, 'utf8').trim();
    if (txt) return { version: `${txt} (Electron)`, source: 'version-file', name: '' };
  } catch {
    /* no version file */
  }

  if (findExe(installDir)) {
    return { version: '未知版本', source: 'unknown', name: '' };
  }
  return { version: '未知版本', source: 'unknown', name: '' };
}

export function isValidInstall(dir) {
  if (!dir || typeof dir !== 'string') return false;
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    if (!fs.statSync(path.join(dir, SENTINEL_REL)).isFile()) return false;
    if (!findExe(dir)) return false;
    return true;
  } catch {
    return false;
  }
}

/** `{ files, bytes }` for an install tree — used as the integrity fingerprint. */
export function dirStats(dir, { signal } = {}) {
  let files = 0;
  let bytes = 0;
  const walk = (current) => {
    if (signal?.aborted) throw new Error('aborted');
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      files++;
      try {
        bytes += fs.statSync(full).size;
      } catch {
        /* vanished mid-walk */
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

export function sameStats(a, b) {
  return a.files === b.files && a.bytes === b.bytes;
}

/** True when the install dir looks like it belongs to a DSH we can roll back. */
export function describeInstall(dir) {
  if (!dir) return { path: '', valid: false, version: '', source: 'missing' };
  const valid = isValidInstall(dir);
  if (!valid) return { path: dir, valid: false, version: '', source: 'invalid' };
  const label = readVersionLabel(dir);
  return { path: dir, valid: true, version: label.version, source: label.source, name: label.name };
}

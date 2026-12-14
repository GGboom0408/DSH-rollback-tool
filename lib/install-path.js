/**
 * install-path.js — discover where DeepSeek Harness is actually installed.
 *
 * The plugin runs from the user's DSH profile (e.g. ~/.dsh/profiles/desktop),
 * NOT from inside the install tree, so there is no reliable relative path to
 * walk. Discovery therefore uses, in order:
 *
 *   1. process.execPath of the running Electron host — on the desktop app this
 *      IS the installed "DeepSeek Harness.exe", so its directory is the answer.
 *      If a shim/launcher is reported instead, walk up a few parent levels.
 *   2. DSH_INSTALL_DIR / DSH_INSTALL_PATH environment hints.
 *   3. a previously auto-detected path saved in the plugin config.
 *   4. a curated list of common Windows/macOS/Linux install locations, with a
 *      bounded search around the most likely roots (Desktop, Program Files).
 *
 * Any directory returned is validated with isValidInstall() (checks for the
 * resources/app.asar sentinel and the main exe). Successful auto-detection is
 * persisted back to config so subsequent calls are instant.
 */
import fs from './fs.js';
import path from 'node:path';
import { isValidInstall } from './version.js';
import { loadConfig, updateConfig, DEFAULT_INSTALL } from './config.js';

/** Remember a successful discovery for the lifetime of this host process. */
let cachedDiscovery = null;

/** Candidate directories around a running executable, nearest first. */
export function candidatesAround(execPath) {
  if (!execPath) return [];
  const out = [];
  let current;
  try {
    current = path.dirname(fs.realpathSync(execPath));
  } catch {
    current = path.dirname(execPath);
  }
  for (let i = 0; i < 6 && current; i++) {
    out.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  // macOS app bundle: .../Contents/MacOS/exe -> Contents -> Foo.app
  const macos = out.find((d) => path.basename(d).toLowerCase() === 'macos');
  if (macos) {
    const contents = path.dirname(macos);
    out.push(contents);
    if (path.basename(contents).toLowerCase() === 'contents') {
      out.push(path.dirname(contents));
    }
  }
  return [...new Set(out)];
}

/** Common install locations across platforms. */
export function commonLocations() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const local = process.env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const desktop = home ? path.join(home, 'Desktop') : '';
  const out = [
    DEFAULT_INSTALL,
    path.join(programFiles, 'DeepSeek Harness'),
    path.join(programFilesX86, 'DeepSeek Harness'),
  ];
  if (local) out.push(path.join(local, 'Programs', 'DeepSeek Harness'));
  if (desktop) {
    out.push(path.join(desktop, 'Installation package', 'DSH', 'DSH NEXT'));
    out.push(path.join(desktop, 'DeepSeek Harness'));
    out.push(path.join(desktop, 'DSH'));
  }
  if (process.platform === 'darwin') {
    if (home) out.push(path.join(home, 'Applications', 'DeepSeek Harness.app'));
    out.push('/Applications/DeepSeek Harness.app');
  }
  if (process.platform === 'linux') {
    if (home) out.push(path.join(home, 'deepseek-harness'));
    out.push('/opt/DeepSeek Harness');
  }
  return [...new Set(out.filter(Boolean))];
}

/**
 * Bounded breadth-first search of immediate subdirectories looking for a valid
 * install. Kept small on purpose: this is a fallback, not a full disk crawl.
 */
export function findInstallUnder(root, { maxDepth = 2, maxEntries = 1200 } = {}) {
  if (!root) return null;
  let visited = 0;
  const queue = [{ dir: root, depth: 0 }];
  while (queue.length) {
    const { dir, depth } = queue.shift();
    if (depth > maxDepth || visited > maxEntries) return null;
    let list;
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of list) {
      if (++visited > maxEntries) return null;
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (isValidInstall(full)) return full;
      if (depth < maxDepth) queue.push({ dir: full, depth: depth + 1 });
    }
  }
  return null;
}

function persist(dir) {
  cachedDiscovery = dir;
  try {
    updateConfig({ installDir: dir });
  } catch {
    /* persistence is best-effort; detection itself already succeeded */
  }
  return dir;
}

/** Run discovery and return a validated dir or null. */
export function discoverInstallDir() {
  if (cachedDiscovery && isValidInstall(cachedDiscovery)) return cachedDiscovery;

  const tryList = (dirs) => {
    for (const dir of dirs) {
      if (dir && isValidInstall(dir)) return dir;
    }
    return null;
  };

  // 1) Running executable.
  if (process.execPath) {
    const around = candidatesAround(process.execPath);
    let found = tryList(around);
    // If the exe itself is a launcher/shim, look one level into its ancestors.
    if (!found) {
      for (const base of around.slice(0, 3)) {
        found = findInstallUnder(base, { maxDepth: 2, maxEntries: 800 });
        if (found) break;
      }
    }
    if (found) return persist(found);
  }

  // 2) Environment hints.
  const envDirs = [
    process.env.DSH_INSTALL_DIR,
    process.env.DSH_INSTALL_PATH,
  ].filter(Boolean);
  const fromEnv = tryList(envDirs);
  if (fromEnv) return persist(fromEnv);

  // 3) Saved config from an earlier successful detection.
  const saved = loadConfig().installDir;
  if (saved && isValidInstall(saved)) {
    cachedDiscovery = saved;
    return saved;
  }

  // 4) Known locations, then a bounded search around the likely roots.
  const common = commonLocations();
  let found = tryList(common);
  if (!found) {
    for (const base of common) {
      found = findInstallUnder(base, { maxDepth: 2, maxEntries: 1200 });
      if (found) break;
    }
  }
  return found ? persist(found) : null;
}

/**
 * Resolve an install dir from an explicit argument plus auto-detection.
 * Returns { dir, source, checks? } — `checks` carries per-probe diagnostics
 * when nothing valid could be found, so callers can explain the failure.
 */
export function resolveInstallDir(input) {
  if (input && isValidInstall(String(input))) return { dir: String(input), source: 'arg' };

  const auto = discoverInstallDir();
  if (auto && isValidInstall(auto)) return { dir: auto, source: 'auto' };

  const saved = loadConfig().installDir;
  if (saved && isValidInstall(saved)) return { dir: saved, source: 'config' };

  const envInstall = process.env.DSH_INSTALL_DIR;
  if (envInstall && isValidInstall(envInstall)) return { dir: envInstall, source: 'env' };

  // Legacy default: only used when literally nothing else resolves.
  if (isValidInstall(DEFAULT_INSTALL)) return { dir: DEFAULT_INSTALL, source: 'default' };

  return { dir: saved || DEFAULT_INSTALL, source: 'unresolved' };
}

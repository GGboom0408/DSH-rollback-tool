/**
 * config.js — where this plugin keeps its state, and the persisted settings.
 *
 * Data lives under $DSH_HOME/dsh-rollback-tool (not inside the install being
 * modified, so a failed swap can never take the snapshots with it).
 *
 * Install-path auto-detection lives in ./install-path.js; the DEFAULT_INSTALL
 * constant here is kept only as a legacy fallback for old configs.
 */
import fs from './fs.js';
import os from 'node:os';
import path from 'node:path';

export const CONFIG_NAME = 'dsh_rollback_config.json';
export const LIB_DIR_NAME = 'version-library';
export const STAGE_DIR_NAME = 'download-cache';
export const OLD_BACKUP_NAME = '.old_backup';
export const STAGING_SUFFIX = '.rollback_staging';
export const DEFAULT_INSTALL = 'D:\\Installation Package\\deepseek harness';

export function dataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'dsh-rollback-tool');
}

export function configPath() {
  return path.join(dataDir(), CONFIG_NAME);
}

export function libraryDir() {
  return path.join(dataDir(), LIB_DIR_NAME);
}

export function cacheDir() {
  return path.join(dataDir(), STAGE_DIR_NAME);
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The user's answers about where this plugin appears. They are stored here rather
 * than in the browser because the browser half has no settings store of its own:
 * the only durable place a client bundle can reach is the Host route it already
 * owns.
 *
 * `sidebar` defaults to false — showing a second permanent door into the plugin is
 * an opt-in the user makes, so an absent answer means "not yet".
 */
const DEFAULT_PREFS = {
  sidebar: false,
};

/** Tolerate anything on disk: only an explicit `true` turns a preference on. */
export function normalizePrefs(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    sidebar: source.sidebar === true,
  };
}

const EMPTY_CONFIG = {
  installDir: '',
  versions: [],
  lastCheckedAt: '',
  lastError: '',
  prefs: { ...DEFAULT_PREFS },
};

export function loadConfig() {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...EMPTY_CONFIG,
      ...parsed,
      versions: Array.isArray(parsed?.versions) ? parsed.versions : [],
      prefs: normalizePrefs(parsed?.prefs),
    };
  } catch {
    return { ...EMPTY_CONFIG, prefs: { ...DEFAULT_PREFS } };
  }
}

/** Atomic write: temp file in the same dir, then rename over the target. */
export function saveConfig(config) {
  ensureDir(dataDir());
  const target = configPath();
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
  return target;
}

export function updateConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  saveConfig(next);
  return next;
}

/** Register (or refresh) a snapshot in the config's version list. */
export function addVersionEntry(entry) {
  const config = loadConfig();
  const list = config.versions.filter((v) => v.path !== entry.path);
  list.push({ createdAt: new Date().toISOString(), ...entry });
  config.versions = list;
  saveConfig(config);
  return config;
}

export function removeVersionEntry(target) {
  const config = loadConfig();
  config.versions = config.versions.filter((v) => v.path !== target && v.id !== target);
  saveConfig(config);
  return config;
}

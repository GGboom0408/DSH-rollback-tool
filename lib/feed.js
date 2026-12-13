/**
 * feed.js — discover downloadable official DSH desktop versions.
 *
 * Two sources, mirroring the original tool:
 *   1. the official YAML feed (download.deepseek.com/dsh-desk/feeds/win-x64/<channel>.yml)
 *   2. the GitHub releases API, filtered to DSH desktop version tags
 */
import { getText } from './http.js';

export const FEED_ORIGIN = 'https://download.deepseek.com';
export const FEED_PATH = '/dsh-desk/feeds/win-x64/{channel}.yml';
export const BIN_URL = 'https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-{version}-win-x64.exe';
export const BIN_URL_ALT =
  'https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-{version}-win-x64.exe';
export const GITHUB_TAGS = 'https://api.github.com/repos/deepseek-ai/deepseek-harness/releases?per_page=100';

/**
 * Minimal YAML reader for the feed shape. The real document looks like:
 *
 *   version: 0.3.0-rc.1
 *   files:
 *     - url: >-
 *         https://.../deepseek-harness-0.3.0-rc.1-win-x64.exe
 *       size: 311474648
 *       sha512: >-
 *         uHDw...
 *   path: >-
 *     https://.../deepseek-harness-0.3.0-rc.1-win-x64.exe
 *   sha512: >-
 *     uHDw...
 *   releaseDate: '2026-12-12T11:11:47.537Z'
 *
 * so a key may be a list item (`- url:`) and its value may sit in a folded block
 * on the following line. Both shapes are accepted.
 */
export function parseFeed(text) {
  const key = (name) =>
    new RegExp(`^\\s*(?:-\\s*)?${name}:\\s*(?:[>|][-+]?\\s*\\n\\s*)?(\\S+)\\s*$`, 'm').exec(text);

  const version = key('version');
  const size = key('size');
  // `url` only appears under `files:`; `path` is the top-level equivalent.
  const url = key('url') || key('path');
  const sha = key('sha512');
  const releaseDate = key('releaseDate');
  const staging = key('stagingPercentage');

  return {
    version: version ? version[1].trim() : '',
    url: url ? url[1].trim().replace(/^['"]|['"]$/g, '') : '',
    size: size ? Number(size[1]) : 0,
    sha512: sha ? sha[1].trim() : '',
    releaseDate: releaseDate ? releaseDate[1].replace(/^['"]|['"]$/g, '') : '',
    stagingPercentage: staging ? Number(staging[1]) : 100,
  };
}

function normalizeVersion(tag) {
  return String(tag || '')
    .replace(/^dsh-v/, '')
    .replace(/^v/, '')
    .trim();
}

/** Sortable key: numeric segments, releases after their prereleases. */
export function versionKey(version) {
  const nums = String(version).match(/\d+/g) || [];
  const main = [0, 1, 2].map((i) => String(nums[i] ?? '0').padStart(9, '0'));
  const pre = /-(rc|alpha|beta|pre)/i.test(version) ? '0' : '1';
  const rest = nums.slice(3).map((n) => n.padStart(9, '0')).join('');
  return `${main.join('.')}.${pre}${rest}`;
}

export function sortVersions(list) {
  return [...list].sort((a, b) => versionKey(b.version ?? b).localeCompare(versionKey(a.version ?? a)));
}

/** Read the official feed for one channel. */
export async function fetchFeed(channel = 'stable') {
  const url = FEED_ORIGIN + FEED_PATH.replace('{channel}', encodeURIComponent(channel));
  const res = await getText(url, { timeoutMs: 20000 });
  if (!res.ok) throw new Error(`官方 feed 不可用 (HTTP ${res.status}): ${url}`);
  const parsed = parseFeed(res.text);
  if (!parsed.version) throw new Error(`官方 feed 解析失败: ${url}`);
  return { channel, ...parsed, sourceUrl: url };
}

/** GitHub release tags, newest first. Requires network access to api.github.com. */
export async function fetchGithubVersions({ timeoutMs = 20000 } = {}) {
  const res = await getText(GITHUB_TAGS, {
    timeoutMs,
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`GitHub releases 不可用 (HTTP ${res.status})`);
  let data;
  try {
    data = JSON.parse(res.text);
  } catch {
    throw new Error('GitHub releases 返回不是合法 JSON');
  }
  if (!Array.isArray(data)) throw new Error('GitHub releases 返回格式异常');
  const seen = new Set();
  const out = [];
  for (const rel of data) {
    const v = normalizeVersion(rel?.tag_name);
    if (!/^\d+\.\d+\.\d+/.test(v) || seen.has(v)) continue;
    seen.add(v);
    out.push({ version: v, tag: rel.tag_name, publishedAt: rel.published_at ?? '' });
  }
  return sortVersions(out);
}

/**
 * Known-good versions: the GitHub list merged with whatever the feed advertises,
 * so a version that exists only on one channel is still discoverable.
 */
export async function listOfficialVersions({ channel = 'stable' } = {}) {
  const result = { versions: [], errors: [], feed: null };
  try {
    const feed = await fetchFeed(channel);
    result.feed = feed;
    if (feed.version) result.versions.push({ version: feed.version, feedSize: feed.size });
  } catch (error) {
    result.errors.push(String(error.message || error));
  }
  try {
    const gh = await fetchGithubVersions();
    for (const item of gh) {
      if (!result.versions.some((v) => v.version === item.version)) {
        result.versions.push({ version: item.version, publishedAt: item.publishedAt });
      }
    }
  } catch (error) {
    result.errors.push(String(error.message || error));
  }
  result.versions = sortVersions(result.versions);
  return result;
}

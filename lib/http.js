/**
 * http.js — minimal HTTPS client with system CA trust, redirects, resume-friendly
 * streaming. The DSH desktop runtime ships Node 24, so `tls.getCACertificates`
 * is available; falling back to the default bundle keeps this usable on older
 * Node without a hard dependency.
 */
import https from 'node:https';
import http from 'node:http';
import tls from 'node:tls';
import { URL } from 'node:url';

const UA = 'DSH-Rollback-Tool/2.0 (+dsh-plugin)';

function caList() {
  try {
    const list = tls.getCACertificates('system');
    if (Array.isArray(list) && list.length > 0) return list;
  } catch {
    /* older Node: no system CA API */
  }
  return undefined;
}

function pick(url, opts) {
  const u = new URL(url);
  const mod = u.protocol === 'http:' ? http : https;
  return { u, mod };
}

/**
 * Perform one request, no redirect handling.
 * Resolves with the raw IncomingMessage so callers can stream it.
 */
function once(url, { method = 'GET', headers = {}, timeoutMs = 30000, ca } = {}) {
  const { u, mod } = pick(url);
  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: `${u.pathname}${u.search}`,
        method,
        headers: { 'User-Agent': UA, ...headers },
        ca,
      },
      (res) => resolve(res)
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timeout after ${timeoutMs}ms: ${url}`)));
    req.on('error', reject);
    req.end();
  });
}

/** Perform a request and follow up to `maxRedirects` redirects. */
export async function request(url, opts = {}) {
  const ca = opts.ca ?? caList();
  const maxRedirects = opts.maxRedirects ?? 5;
  let current = url;
  for (let i = 0; i <= maxRedirects; i++) {
    const res = await once(current, { ...opts, ca });
    const status = res.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = res.headers.location;
      res.resume();
      if (!location) throw new Error(`redirect without location: ${current}`);
      current = new URL(location, current).toString();
      if (status === 303 && opts.method && opts.method !== 'HEAD') {
        opts = { ...opts, method: 'GET' };
      }
      continue;
    }
    res.finalUrl = current;
    return res;
  }
  throw new Error(`too many redirects: ${url}`);
}

async function readAll(res) {
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** GET text body; non-2xx resolves with `{ ok:false, status }` instead of throwing. */
export async function getText(url, { timeoutMs = 30000, headers = {} } = {}) {
  const res = await request(url, { method: 'GET', headers, timeoutMs });
  const status = res.statusCode ?? 0;
  const body = await readAll(res);
  if (status < 200 || status > 299) {
    return { ok: false, status, text: '', bytes: body.length };
  }
  return { ok: true, status, text: body.toString('utf8'), bytes: body.length };
}

/**
 * HEAD a URL for existence + size. Falls back to a ranged GET when the server
 * rejects HEAD (403/405/501), matching the behaviour the original tool needed.
 */
export async function probeUrl(url, { timeoutMs = 20000, headers = {} } = {}) {
  try {
    const res = await request(url, { method: 'HEAD', headers, timeoutMs });
    const status = res.statusCode ?? 0;
    res.resume();
    if (status >= 200 && status <= 299) {
      return { ok: true, status, size: Number(res.headers['content-length'] || 0) };
    }
    if (![403, 405, 501].includes(status)) return { ok: false, status, size: 0 };
  } catch {
    return { ok: false, status: 0, size: 0 };
  }
  try {
    const res = await request(url, {
      method: 'GET',
      headers: { ...headers, Range: 'bytes=0-0' },
      timeoutMs,
    });
    const status = res.statusCode ?? 0;
    res.resume();
    if (status === 206 || (status >= 200 && status <= 299)) {
      const range = res.headers['content-range'];
      const size = range ? Number(String(range).split('/').pop()) || 0 : Number(res.headers['content-length'] || 0);
      return { ok: true, status, size };
    }
    return { ok: false, status, size: 0 };
  } catch {
    return { ok: false, status: 0, size: 0 };
  }
}

/**
 * Stream a URL to `dest`, resuming from `dest.part` when present, and verify the
 * final byte count against the expected size.
 */
export async function downloadTo(url, dest, { expectedSize = 0, onProgress, signal, timeoutMs = 120000 } = {}) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const part = `${dest}.part`;
  let have = 0;
  try {
    have = fs.statSync(part).size;
  } catch {
    have = 0;
  }
  const headers = have > 0 ? { Range: `bytes=${have}-` } : {};
  const res = await request(url, { method: 'GET', headers, timeoutMs });
  const status = res.statusCode ?? 0;

  if (status === 416) {
    res.resume();
    fs.renameSync(part, dest);
    return { bytes: fs.statSync(dest).size, resumed: false };
  }
  if (status < 200 || status > 299) {
    res.resume();
    throw new Error(`download failed: HTTP ${status} ${url}`);
  }

  const append = have > 0 && status === 206;
  if (!append) have = 0;
  const total = expectedSize || Number(res.headers['content-length'] || 0) + have;

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const out = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
  let done = have;
  let last = 0;

  try {
    for await (const chunk of res) {
      if (signal?.aborted) throw new Error('download aborted');
      out.write(chunk);
      done += chunk.length;
      const now = Date.now();
      if (onProgress && now - last > 200) {
        last = now;
        onProgress({ done, total });
      }
    }
  } finally {
    await new Promise((resolve) => out.end(resolve));
  }

  if (total && Math.abs(done - total) > 1024) {
    throw new Error(`download size mismatch: got ${done}, expected ${total}`);
  }
  if (fs.existsSync(dest)) fs.rmSync(dest);
  fs.renameSync(part, dest);
  return { bytes: done, resumed: append, total };
}

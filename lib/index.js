/**
 * index.js — Host entry for dsh-rollback-tool.
 *
 * Registers agent tools plus an HTTP bridge the settings panel calls. Every tool
 * returns plain JSON-shaped data; nothing here touches the live install except
 * through lib/rollback.js, which refuses to swap while DSH is running.
 */
import { defineTool } from './tool.js';
import path from 'node:path';
import fs from './fs.js';
import { EXE_NAME, describeInstall, isValidInstall, readVersionLabel } from './version.js';
import { listOfficialVersions, fetchFeed } from './feed.js';
import { stageVersion } from './installer.js';
import {
  listDownloaded,
  findDownloaded,
  removeDownloaded,
  markDownloaded,
  safeVersion,
  stageDirFor,
} from './downloads.js';
import { snapshotCurrent, listSnapshots, deleteSnapshot } from './snapshot.js';
import {
  prepareRollback,
  applyRollback,
  scheduleRollback,
  readPlan,
  clearPlan,
  isInstallLocked,
} from './rollback.js';
import { loadConfig, saveConfig, normalizePrefs, cacheDir, dataDir, libraryDir, DEFAULT_INSTALL } from './config.js';

const ROUTE = '/plugins/dsh-rollback-tool/api';
const TOOL_TIMEOUT_MS = 5 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000;

/** One job at a time — concurrent installs would fight over the same cache. */
let busy = null;
let lastProgress = null;

function busyError() {
  return new Error(`已有任务在运行（${busy}），请等它完成再执行下一个操作。`);
}

function begin(label) {
  if (busy) throw busyError();
  busy = label;
  lastProgress = { label, stage: 'start', at: Date.now() };
  return () => {
    busy = null;
  };
}

function trackProgress(patch) {
  lastProgress = { ...(lastProgress || {}), ...patch, at: Date.now() };
}

/**
 * A download runs for minutes and the panel polls while it does, so the request
 * that starts it must return at once. This is the one job the panel can watch;
 * everything else stays synchronous under `busy`.
 */
let downloadJob = null;

function downloadState() {
  return downloadJob ? { ...downloadJob } : null;
}

/**
 * The panel keeps showing the last job so a finished download still reads
 * "done" (and a failed one still shows why). Only a job that is still moving
 * counts as running: gating new work on the mere existence of a record would
 * lock the shelf forever after the first download.
 */
function jobRunning(job) {
  return !!job && job.stage !== 'done' && job.stage !== 'failed';
}

function startDownloadJob(version) {
  if (jobRunning(downloadJob)) {
    throw new Error(`正在下载 ${downloadJob.version}，请等它完成。`);
  }
  const safe = safeVersion(version);

  // Take the mutex before the job record exists. Acquiring it inside the async
  // body would turn a busy refusal into an unhandled rejection that leaves the
  // record stuck on `starting` — which every gate reads as "still running".
  const done = begin(`download ${safe}`);

  downloadJob = {
    version: safe,
    stage: 'starting',
    done: 0,
    total: 0,
    startedAt: new Date().toISOString(),
    finishedAt: '',
    error: '',
  };

  // Deliberately not awaited: the caller gets `started` and polls `status`.
  (async () => {
    try {
      const result = await stageVersion(safe, {
        cacheDir: cacheDir(),
        stageDir: stageDirFor(safe),
        onProgress: ({ stage, done: d, total: t }) => {
          downloadJob = { ...downloadJob, stage, done: d ?? 0, total: t ?? 0 };
          trackProgress({ stage, done: d ?? 0, total: t ?? 0 });
        },
      });
      markDownloaded(safe, {
        stageDir: result.stageDir,
        files: result.files ?? 0,
        exeBytes: result.exeBytes,
        payloadBytes: result.payloadBytes,
      });
      downloadJob = {
        ...downloadJob,
        stage: 'done',
        done: 1,
        total: 1,
        finishedAt: new Date().toISOString(),
        error: '',
      };
    } catch (error) {
      downloadJob = {
        ...downloadJob,
        stage: 'failed',
        finishedAt: new Date().toISOString(),
        error: String(error?.message || error),
      };
      // A half-unpacked tree must not be listed as a usable download.
      try {
        removeDownloaded(safe);
      } catch {
        /* the cleanup is best-effort; the manifest was never written */
      }
    } finally {
      done();
    }
  })();

  return { started: true, version: safe };
}

/** Resolve the install dir: explicit arg > saved config > the running desktop app. */
function resolveInstallDir(input) {
  if (input && isValidInstall(String(input))) return { dir: String(input), source: 'arg' };
  const saved = loadConfig().installDir;
  if (saved && isValidInstall(saved)) return { dir: saved, source: 'config' };

  // The current desktop install is discoverable from this very file's location:
  // <install>/resources/app.asar.unpacked/dsh/... — walk up until we see the exe.
  // Plugin code lives under the profile, so instead use the runtime hint below.
  const envInstall = process.env.DSH_INSTALL_DIR;
  if (envInstall && isValidInstall(envInstall)) return { dir: envInstall, source: 'env' };

  const guesses = [DEFAULT_INSTALL];
  for (const guess of guesses) {
    if (isValidInstall(guess)) return { dir: guess, source: 'default' };
  }
  return { dir: saved || DEFAULT_INSTALL, source: 'unresolved' };
}

function json(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

function block(value) {
  return [{ type: 'text', text: value }];
}

function bytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Per-check diagnostics so a failing validation explains itself. */
function probeInstall(dir) {
  const checks = [];
  const probe = (label, target, kind) => {
    try {
      const st = fs.statSync(target);
      const ok = kind === 'dir' ? st.isDirectory() : st.isFile();
      checks.push({ label, target, ok, detail: ok ? '' : '类型不符' });
    } catch (error) {
      checks.push({ label, target, ok: false, detail: `${error.code || ''} ${error.message}`.trim() });
    }
  };
  probe('安装目录本身', dir, 'dir');
  probe('resources/app.asar', path.join(dir, 'resources', 'app.asar'), 'file');
  probe('主程序', path.join(dir, EXE_NAME), 'file');
  return checks;
}

/** Shared state snapshot used by both the status tool and the UI bridge. */
function statusSnapshot(input) {
  const resolved = resolveInstallDir(input);
  const install = describeInstall(resolved.dir);
  const lock = install.valid ? isInstallLocked(resolved.dir) : { locked: false, file: '', code: '' };
  const config = loadConfig();
  const snapshots = listSnapshots();
  return {
    install: { ...install, resolveSource: resolved.source },
    checks: install.valid ? [] : probeInstall(resolved.dir),
    cwd: process.cwd(),
    running: lock.locked,
    lockedFile: lock.file ? path.basename(lock.file) : '',
    snapshots,
    downloads: listDownloaded(),
    download: downloadState(),
    plan: readPlan(),
    busy: busy ? String(busy) : '',
    progress: lastProgress,
    paths: { data: dataDir(), library: libraryDir(), cache: cacheDir() },
    prefs: config.prefs,
    lastCheckedAt: config.lastCheckedAt || '',
    lastError: config.lastError || '',
  };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

const MAX_BODY_BYTES = 1024 * 1024;

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new Error('body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Only the loopback page may reach these routes: a route here can replace the
 * installed application, and any website in a normal browser tab can also open
 * 127.0.0.1 (DNS rebinding defeats the same-origin policy). Checking the socket
 * peer plus the Host header costs the real page nothing, since DSH serves it on
 * loopback.
 */
function localRequest(req) {
  const remote = String(req.socket?.remoteAddress || '');
  const peerOk = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const host = String(req.headers.host || '').toLowerCase();
  const hostOk =
    host === '127.0.0.1' ||
    host.startsWith('127.0.0.1:') ||
    host === 'localhost' ||
    host.startsWith('localhost:') ||
    host === '[::1]' ||
    host.startsWith('[::1]:');
  return peerOk && hostOk;
}

/**
 * UI bridge. One route, `?action=...`, so the settings panel has a single URL.
 * Long operations (download) are refused here and left to the agent tools, which
 * can stream progress; this endpoint only does fast, inspectable operations.
 */
async function apiHandler(req, res) {
  if (!localRequest(req)) return sendJson(res, 403, { error: 'forbidden' });

  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const action = url.searchParams.get('action') || 'status';

  try {
    if (action === 'status' && req.method === 'GET') {
      return sendJson(res, 200, statusSnapshot());
    }

    if (action === 'versions' && req.method === 'GET') {
      const channel = url.searchParams.get('channel') || 'stable';
      return sendJson(res, 200, await listOfficialVersions({ channel }));
    }

    // ---- the download shelf ------------------------------------------------
    // Starting a download returns at once; the panel polls `status` for progress.
    if (action === 'download' && req.method === 'POST') {
      const body = await readBody(req).then((t) => (t ? JSON.parse(t) : {}));
      return sendJson(res, 200, startDownloadJob(body?.version));
    }

    if (action === 'delete-download' && req.method === 'POST') {
      const body = await readBody(req).then((t) => (t ? JSON.parse(t) : {}));
      if (jobRunning(downloadJob) && downloadJob.version === String(body?.version || '')) {
        return sendJson(res, 409, { error: `正在下载 ${downloadJob.version}，不能删除。` });
      }
      return sendJson(res, 200, removeDownloaded(body?.version));
    }

    // Installing a downloaded version is the same swap as a snapshot rollback,
    // only the tree comes from the download shelf instead of the version library.
    if (action === 'install-download' && req.method === 'POST') {
      const body = await readBody(req).then((t) => (t ? JSON.parse(t) : {}));
      const item = findDownloaded(body?.version);
      if (!item) return sendJson(res, 404, { error: `没有已下载的版本: ${body?.version}` });
      if (!item.usable) return sendJson(res, 409, { error: `下载目录不完整，请重新下载: ${item.path}` });

      const done = begin('install');
      try {
        const resolved = resolveInstallDir(body?.installDir);
        const plan = await prepareRollback(item.path, resolved.dir);
        // The panel has one button, and DSH is by definition running while it is
        // clicked, so installing means staging now and swapping after exit.
        const lock = isInstallLocked(resolved.dir);
        if (!lock.locked) {
          return sendJson(res, 200, { ...plan, autoApplied: await applyRollback(plan) });
        }
        return sendJson(res, 200, { ...plan, scheduled: scheduleRollback(plan) });
      } finally {
        done();
      }
    }

    if (action === 'snapshot' && req.method === 'POST') {
      const body = await readBody(req).then((t) => (t ? JSON.parse(t) : {}));
      const done = begin('snapshot');
      try {
        const resolved = resolveInstallDir(body?.installDir);
        const result = await snapshotCurrent(resolved.dir, { note: body?.note || '' });
        saveConfig({ ...loadConfig(), installDir: resolved.dir });
        return sendJson(res, 200, result);
      } finally {
        done();
      }
    }

    if (action === 'delete-snapshot' && req.method === 'POST') {
      const body = await readBody(req).then((t) => (t ? JSON.parse(t) : {}));
      const snap = resolveSnapshot(body?.target);
      return sendJson(res, 200, deleteSnapshot(snap.path));
    }

    if (action === 'prepare' && req.method === 'POST') {
      const body = await readBody(req).then((t) => (t ? JSON.parse(t) : {}));
      const done = begin('prepare');
      try {
        const resolved = resolveInstallDir(body?.installDir);
        const snap = resolveSnapshot(body?.target);
        return sendJson(res, 200, await prepareRollback(snap.path, resolved.dir));
      } finally {
        done();
      }
    }

    if (action === 'schedule' && req.method === 'POST') {
      const plan = readPlan();
      if (!plan) return sendJson(res, 409, { error: '没有待执行的回退计划' });
      return sendJson(res, 200, scheduleRollback(plan));
    }

    if (action === 'cancel' && req.method === 'POST') {
      const plan = readPlan();
      if (!plan) return sendJson(res, 200, { removed: false });
      if (plan.staging && fs.existsSync(plan.staging)) {
        fs.rmSync(plan.staging, { recursive: true, force: true });
      }
      clearPlan();
      return sendJson(res, 200, { removed: true, staging: plan.staging });
    }

    // The browser half has no settings store of its own, so the switches the
    // settings page offers land here and are persisted next to the install config.
    if (action === 'prefs' && req.method === 'POST') {
      const body = await readBody(req).then((t) => (t ? JSON.parse(t) : {}));
      const current = loadConfig();
      const prefs = normalizePrefs({ ...current.prefs, ...(body?.prefs || {}) });
      saveConfig({ ...current, prefs });
      return sendJson(res, 200, { prefs });
    }

    return sendJson(res, 404, { error: `未知操作: ${action}` });
  } catch (error) {
    return sendJson(res, 400, { error: String(error?.message || error) });
  }
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger?.('dsh-rollback-tool') ?? console;
  const route = config.route || ROUTE;

  // ---------------------------------------------------------------- HTTP bridge
  ctx.inject(['webServer'], (host) => {
    const server = host.webServer || (host.get && host.get('webServer'));
    if (!server || typeof server.register !== 'function') {
      logger.warn?.('webServer 不可用，跳过 API 路由注册');
      return;
    }

    host.effect(() => {
      const off = server.register({ kind: 'exact', path: route, handler: apiHandler });
      return () => off();
    }, 'dsh-rollback-tool: api route');
  });

  // ------------------------------------------------------------------ agent tools
  ctx.inject(['tools'], (sctx) => {
    const tools = sctx.tools;

    tools.register(
      defineTool({
        name: 'dsh_rollback_status',
        description:
          '查看当前已安装的 DeepSeek Harness 版本、安装目录、是否正在运行、已保存的版本快照列表，以及是否有待执行的回退计划。',
        parameters: {
          installDir: { type: 'string', description: '可选，DSH 安装目录；留空则用已保存的或默认目录' },
        },
        output: {
          schema: { type: 'object' },
          render(_args, value) {
            const lines = [
              `安装目录: ${value.install.path || '(未设置)'}`,
              `状态: ${value.install.valid ? '有效安装' : '无效路径'}`,
              `当前版本: ${value.install.version || '未知'}（来源 ${value.install.resolveSource}${value.install.source ? ` / ${value.install.source}` : ''}）`,
              `快照数量: ${value.snapshots.length}`,
            ];
            if (!value.install.valid && value.checks?.length) {
              lines.push('校验明细:');
              for (const c of value.checks) lines.push(`  ${c.ok ? '✓' : '✗'} ${c.label}: ${c.target}${c.detail ? ` — ${c.detail}` : ''}`);
            }
            for (const snap of value.snapshots.slice(0, 10)) {
              lines.push(`  · ${snap.version} — ${snap.files} 文件 / ${bytes(snap.bytes)}${snap.usable ? '' : '（不可用）'}`);
            }
            if (value.plan) lines.push(`待执行回退: ${value.plan.fromVersion} → ${value.plan.toVersion}`);
            if (value.busy) lines.push(`进行中: ${value.busy}`);
            return block(lines.join('\n'));
          },
        },
        execute: async (args) => statusSnapshot(args?.installDir),
      }),
      'dsh-rollback-tool: status'
    );

    tools.register(
      defineTool({
        name: 'dsh_rollback_list_versions',
        description:
          '列出可下载回退的 DeepSeek Harness 官方桌面版版本（来自官方 feed 与 GitHub releases），按新到旧排序。',
        parameters: {
          channel: { type: 'string', description: '官方渠道，默认 stable' },
        },
        output: {
          schema: { type: 'object' },
          render(_args, value) {
            if (!value.versions.length) return block('没有取到任何可用版本。');
            const lines = [`共 ${value.versions.length} 个版本（新到旧）：`];
            for (const v of value.versions.slice(0, 30)) lines.push(`  · ${v.version}`);
            if (value.errors?.length) lines.push(`部分来源失败: ${value.errors.join('; ')}`);
            return block(lines.join('\n'));
          },
        },
        execute: async (args) => {
          const result = await listOfficialVersions({ channel: args?.channel || 'stable' });
          if (result.versions.length && !result.errors.length) {
            saveConfig({ ...loadConfig(), lastCheckedAt: new Date().toISOString() });
          } else if (result.errors.length) {
            saveConfig({ ...loadConfig(), lastError: result.errors.join('; ') });
          }
          return result;
        },
      }),
      'dsh-rollback-tool: list versions'
    );

    tools.register(
      defineTool({
        name: 'dsh_rollback_download_version',
        description:
          '下载指定版本的官方 DSH 桌面版安装包、切出内嵌 7z 载荷，并解压到下载缓存里（不改动当前安装）。解压完成后可再用 dsh_rollback_snapshot 或回退工具安装。',
        parameters: {
          version: { type: 'string', required: true, description: '要下载的版本号，例如 0.2.2-rc.5' },
          keepStaged: { type: 'string', description: '是否保留解压出来的目录（true/false，默认 true）' },
        },
        output: {
          schema: { type: 'object' },
          render(_args, value) {
            return block(
              [
                `版本: ${value.version}`,
                `安装包: ${value.exeBytes ? bytes(value.exeBytes) : '来自缓存'}${value.cached ? '（缓存命中）' : ''}`,
                `7z 载荷: ${bytes(value.payloadBytes)}`,
                `解压结果: ${value.files ?? '?'} 个文件`,
                `暂存目录: ${value.stageDir}`,
              ].join('\n')
            );
          },
        },
        execute: async (args, exec) => {
          const done = begin(`download ${args.version}`);
          try {
            const result = await stageVersion(args.version, {
              cacheDir: cacheDir(),
              stageDir: path.join(cacheDir(), `stage-${args.version}`),
              signal: exec?.signal,
              onProgress: ({ stage, done: d, total }) => trackProgress({ stage, done: d, total }),
            });
            if (String(args.keepStaged ?? 'true') === 'false') {
              fs.rmSync(result.stageDir, { recursive: true, force: true });
            }
            return { ...result, files: result.files ?? null };
          } finally {
            done();
          }
        },
      }),
      'dsh-rollback-tool: download version'
    );

    tools.register(
      defineTool({
        name: 'dsh_rollback_snapshot',
        description:
          '把当前已安装的 DSH 完整复制一份到版本库（快照），并校验文件数与字节数一致，之后可回退到这个版本。',
        parameters: {
          installDir: { type: 'string', description: '可选，DSH 安装目录' },
          note: { type: 'string', description: '可选，给这份快照加个备注' },
        },
        output: {
          schema: { type: 'object' },
          render(_args, value) {
            return block(
              [
                `快照完成: ${value.version}`,
                `位置: ${value.path}`,
                `校验: ${value.verified ? '通过' : '未通过'}（${value.files} 文件 / ${bytes(value.bytes)}）`,
              ].join('\n')
            );
          },
        },
        execute: async (args, exec) => {
          const done = begin('snapshot');
          try {
            const resolved = resolveInstallDir(args?.installDir);
            const result = await snapshotCurrent(resolved.dir, {
              note: args?.note || '',
              signal: exec?.signal,
              onProgress: (p) => trackProgress(p),
            });
            saveConfig({ ...loadConfig(), installDir: resolved.dir });
            return result;
          } finally {
            done();
          }
        },
      }),
      'dsh-rollback-tool: snapshot'
    );

    tools.register(
      defineTool({
        name: 'dsh_rollback_prepare',
        description:
          '准备一次回退：校验目标快照并把内容复制到安装目录旁的暂存目录，此时还不会改动正在使用的安装。回退需要用 dsh_rollback_apply 或 dsh_rollback_schedule 完成。',
        parameters: {
          target: { type: 'string', required: true, description: '目标快照的 id 或绝对路径' },
          installDir: { type: 'string', description: '可选，DSH 安装目录' },
        },
        output: {
          schema: { type: 'object' },
          render(_args, value) {
            return block(
              [
                `已准备回退: ${value.fromVersion} → ${value.toVersion}`,
                `暂存目录: ${value.staging}`,
                `校验通过: ${value.files} 文件 / ${bytes(value.bytes)}`,
                '下一步：关闭 DSH 后执行 apply，或用 schedule 让它在退出后自动完成。',
              ].join('\n')
            );
          },
        },
        execute: async (args, exec) => {
          const done = begin('prepare');
          try {
            const resolved = resolveInstallDir(args?.installDir);
            const snap = resolveSnapshot(args.target);
            return await prepareRollback(snap.path, resolved.dir, {
              signal: exec?.signal,
              onProgress: (p) => trackProgress(p),
            });
          } finally {
            done();
          }
        },
      }),
      'dsh-rollback-tool: prepare rollback'
    );

    tools.register(
      defineTool({
        name: 'dsh_rollback_apply',
        description:
          '执行已准备好的回退：先完整备份当前安装，再用暂存目录替换。若 DSH 正在运行会拒绝执行（避免自我损坏），失败会自动恢复原版本。',
        parameters: {
          force: { type: 'string', description: 'true 表示不检查占用（危险，通常只在确认已退出时用）' },
        },
        output: {
          schema: { type: 'object' },
          render(_args, value) {
            return block(
              [
                `回退完成: ${value.fromVersion} → ${value.nowVersion}`,
                `回退前备份: ${value.backupPath}`,
                '请重新启动 DSH 生效。',
              ].join('\n')
            );
          },
        },
        execute: async (args) => {
          const done = begin('apply');
          try {
            const plan = readPlan();
            if (!plan) throw new Error('没有待执行的回退计划，请先运行 dsh_rollback_prepare');
            const result = await applyRollback(plan, {
              force: String(args?.force ?? 'false') === 'true',
              onProgress: (p) => trackProgress(p),
            });
            saveConfig({ ...loadConfig(), installDir: result.installDir, lastError: '' });
            return result;
          } finally {
            done();
          }
        },
      }),
      'dsh-rollback-tool: apply rollback'
    );

    tools.register(
      defineTool({
        name: 'dsh_rollback_schedule',
        description:
          '把已准备的回退交给一个独立进程：它会在 DSH 完全退出后自动完成替换，不需要在运行中改文件。',
        parameters: {
          timeoutMinutes: { type: 'string', description: '最长等待分钟数，默认 30' },
        },
        output: {
          schema: { type: 'object' },
          render(_args, value) {
            return block(
              [`已排定回退，等待 DSH 退出后执行。`, `独立进程 PID: ${value.pid}`, `日志: ${value.logPath}`, '现在可以退出 DSH。'].join('\n')
            );
          },
        },
        execute: async (args) => {
          const plan = readPlan();
          if (!plan) throw new Error('没有待执行的回退计划，请先运行 dsh_rollback_prepare');
          const minutes = Number(args?.timeoutMinutes || 30);
          return scheduleRollback(plan, { timeoutMs: (Number.isFinite(minutes) ? minutes : 30) * 60 * 1000 });
        },
      }),
      'dsh-rollback-tool: schedule rollback'
    );

    tools.register(
      defineTool({
        name: 'dsh_rollback_cancel',
        description: '取消已准备好的回退计划并清理暂存目录（不影响当前安装和已有快照）。',
        parameters: {},
        output: {
          schema: { type: 'object' },
          render(_args, value) {
            return block(value.removed ? `已取消并清理暂存: ${value.staging}` : '没有待取消的回退计划。');
          },
        },
        execute: async () => {
          const plan = readPlan();
          if (!plan) return { removed: false, staging: '' };
          if (plan.staging && fs.existsSync(plan.staging)) {
            fs.rmSync(plan.staging, { recursive: true, force: true });
          }
          clearPlan();
          return { removed: true, staging: plan.staging };
        },
      }),
      'dsh-rollback-tool: cancel'
    );

    tools.register(
      defineTool({
        name: 'dsh_rollback_delete_snapshot',
        description: '删除版本库中的某个快照以释放磁盘空间。只允许删除版本库内的目录。',
        parameters: {
          target: { type: 'string', required: true, description: '快照 id 或绝对路径' },
        },
        output: {
          schema: { type: 'object' },
          render(_args, value) {
            return block(`已删除快照: ${value.deleted}`);
          },
        },
        execute: async (args) => {
          const snap = resolveSnapshot(args.target);
          return deleteSnapshot(snap.path);
        },
      }),
      'dsh-rollback-tool: delete snapshot'
    );
  });

  logger.info?.('dsh-rollback-tool 已加载');
}

function resolveSnapshot(target) {
  if (!target) throw new Error('必须指定快照 id 或路径');
  const raw = String(target).trim();
  if (path.isAbsolute(raw)) {
    if (!fs.existsSync(raw)) throw new Error(`快照路径不存在: ${raw}`);
    return { path: raw, version: readVersionLabel(raw).version };
  }
  const snapshots = listSnapshots();
  const hit =
    snapshots.find((s) => s.id === raw) ||
    snapshots.find((s) => s.path === raw) ||
    snapshots.find((s) => s.version === raw);
  if (!hit) throw new Error(`找不到快照: ${raw}（可用 dsh_rollback_status 查看列表）`);
  return hit;
}

export default { apply, name: 'dsh-rollback-tool', inject: ['tools', 'webServer'] };

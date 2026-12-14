/**
 * rollback.js — prepare and apply a version swap.
 *
 * The swap itself must never run inside the app being replaced, so it is split in
 * two: `prepareRollback` stages the target next to the install and verifies it,
 * and `applyRollback` performs the swap only once the install is provably idle.
 * When the app is still running, `scheduleRollback` hands the same plan to a
 * detached applier that waits for the process to exit.
 */
import fs from './fs.js';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirStats, sameStats, isValidInstall, readVersionLabel, mainExePath } from './version.js';
import {
  STAGING_SUFFIX,
  libraryDir,
  dataDir,
  ensureDir,
  addVersionEntry,
} from './config.js';

export const PLAN_NAME = 'rollback-plan.json';

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Is the install currently in use? Windows locks a running exe and the ASAR that
 * Electron has mapped, so a failed write-open is a reliable "yes" with no external
 * process-listing tool. Anything else is treated as idle.
 */
export function isInstallLocked(installDir) {
  const probes = [mainExePath(installDir), path.join(installDir, 'resources', 'app.asar')];
  for (const file of probes) {
    if (!fs.existsSync(file)) continue;
    try {
      const fd = fs.openSync(file, 'r+');
      fs.closeSync(fd);
    } catch (error) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
        return { locked: true, file, code: error.code };
      }
    }
  }
  return { locked: false, file: '', code: '' };
}

function uniquePath(base) {
  if (!fs.existsSync(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}_${i}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`无法生成唯一目录名: ${base}`);
}

/**
 * Stage `targetSnap` beside `installDir` and verify it byte-for-byte against the
 * snapshot's fingerprint. Nothing on the live install changes yet.
 */
export async function prepareRollback(targetSnap, installDir, { signal, onProgress } = {}) {
  if (!isValidInstall(installDir)) {
    throw new Error(`当前安装目录无效: ${installDir}`);
  }
  // A snapshot must itself be a complete install; an asar alone cannot boot.
  if (!isValidInstall(targetSnap)) {
    throw new Error(`目标快照不是完整的 DSH 安装（需要 resources/app.asar 与主程序）: ${targetSnap}`);
  }

  const staging = installDir + STAGING_SUFFIX;
  onProgress?.({ stage: 'clean-staging' });
  if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });

  onProgress?.({ stage: 'fingerprint-target' });
  const expect = dirStats(targetSnap, { signal });
  if (expect.files === 0) throw new Error('目标快照为空，拒绝回退');

  onProgress?.({ stage: 'stage', files: expect.files, bytes: expect.bytes });
  try {
    fs.cpSync(targetSnap, staging, {
      recursive: true,
      dereference: false,
      preserveTimestamps: true,
      errorOnExist: true,
      force: false,
    });
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw new Error(`复制快照到暂存目录失败: ${error.message}`);
  }

  onProgress?.({ stage: 'verify-stage' });
  const got = dirStats(staging, { signal });
  if (!sameStats(expect, got)) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw new Error(
      `暂存校验失败：快照 ${expect.files} 个文件 / ${expect.bytes} 字节，暂存 ${got.files} 个文件 / ${got.bytes} 字节`
    );
  }

  const fromVersion = readVersionLabel(installDir).version;
  const toVersion = readVersionLabel(targetSnap).version;
  const plan = {
    id: `plan_${stamp()}`,
    createdAt: new Date().toISOString(),
    installDir,
    staging,
    targetSnap,
    // The backup must live BESIDE the install: it is copied before the old tree is
    // deleted, and a path inside it would be both impossible to copy into and
    // destroyed by that deletion.
    backupDir: path.join(path.dirname(installDir), `.${path.basename(installDir)}.rollback_backup`),
    fromVersion,
    toVersion,
    files: got.files,
    bytes: got.bytes,
    state: 'prepared',
  };

  const planPath = path.join(dataDir(), PLAN_NAME);
  ensureDir(dataDir());
  fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  return { ...plan, planPath };
}

export function readPlan() {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir(), PLAN_NAME), 'utf8'));
  } catch {
    return null;
  }
}

export function clearPlan() {
  try {
    fs.rmSync(path.join(dataDir(), PLAN_NAME), { force: true });
  } catch {
    /* nothing to clear */
  }
}

/**
 * Execute a prepared swap. Refuses while the install is locked, and restores the
 * original tree if any step fails.
 */
export async function applyRollback(plan, { force = false, onProgress } = {}) {
  if (!plan || plan.state !== 'prepared') throw new Error('没有待执行的回退计划（先运行 prepare）');
  const { installDir, staging, backupDir } = plan;

  if (!force) {
    const lock = isInstallLocked(installDir);
    if (lock.locked) {
      throw new Error(
        `DSH 正在运行（${path.basename(lock.file)} 被占用），不能在运行中替换安装目录。请先完全退出 DSH，或用 schedule 让计划在退出后自动执行。`
      );
    }
  }
  if (!fs.existsSync(staging)) throw new Error(`暂存目录已不存在，请重新 prepare: ${staging}`);

  onProgress?.({ stage: 'backup' });
  if (fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
  const before = dirStats(installDir);
  fs.cpSync(installDir, backupDir, {
    recursive: true,
    dereference: false,
    preserveTimestamps: true,
    errorOnExist: true,
    force: false,
  });
  const backupStats = dirStats(backupDir);
  if (!sameStats(before, backupStats)) {
    throw new Error(
      `备份校验失败：原安装 ${before.files}/${before.bytes}，备份 ${backupStats.files}/${backupStats.bytes}；未做任何替换。`
    );
  }

  onProgress?.({ stage: 'swap' });
  let removed = false;
  try {
    fs.rmSync(installDir, { recursive: true, force: true });
    removed = true;
    fs.renameSync(staging, installDir);
  } catch (error) {
    // Roll the untouched backup back into place.
    try {
      if (removed && fs.existsSync(backupDir)) {
        if (fs.existsSync(installDir)) fs.rmSync(installDir, { recursive: true, force: true });
        fs.renameSync(backupDir, installDir);
        throw new Error(`替换失败（${error.message}），已恢复原版本。`);
      }
    } catch (restoreError) {
      throw new Error(
        `替换失败且自动恢复失败：${restoreError.message}。原版本完整备份在 ${backupDir}，请手工改回。`
      );
    }
    throw new Error(`替换失败：${error.message}；原安装未被改动。`);
  }

  onProgress?.({ stage: 'register-backup' });
  const archived = uniquePath(path.join(libraryDir(), `v_回退前备份_${stamp()}`));
  ensureDir(libraryDir());
  let archivedPath = '';
  try {
    fs.renameSync(backupDir, archived);
    archivedPath = archived;
    const stats = dirStats(archived);
    addVersionEntry({
      id: path.basename(archived),
      path: archived,
      version: plan.fromVersion,
      label: `回退前备份_${plan.fromVersion}`,
      files: stats.files,
      bytes: stats.bytes,
      note: `回退到 ${plan.toVersion} 前的自动备份`,
      installedFrom: installDir,
    });
  } catch {
    // Keeping the backup in place is acceptable; it is not lost.
    archivedPath = backupDir;
  }

  const applied = {
    ...plan,
    state: 'applied',
    appliedAt: new Date().toISOString(),
    backupPath: archivedPath,
    nowVersion: readVersionLabel(installDir).version,
  };
  clearPlan();
  return applied;
}

/**
 * 独立 helper 的存放目录（在 DSH 数据目录里，绝不在被替换的安装树内）。
 * helper.mjs 与 node.exe 都复制到这里，所以 swap 删掉安装目录后它们仍然存在。
 */
function helperDir() {
  return path.join(dataDir(), 'helper');
}

/** 找到可独立运行的 node.exe。优先用 DSH 内置的那一份，其次 PATH。 */
function findStandaloneNode(install) {
  const candidates = [];
  if (install) {
    // DSH NEXT 内置 runtime：resources/runtime/x64/primary-runtime/dependencies/node/bin/node.exe
    const base = path.join(install, 'resources', 'runtime');
    try {
      const walk = (dir, depth) => {
        if (depth > 6) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) walk(p, depth + 1);
          else if (/^node\.exe$/i.test(e.name)) candidates.push(p);
        }
      };
      if (fs.existsSync(base)) walk(base, 0);
    } catch {
      /* ignore */
    }
  }
  return candidates[0] || '';
}

/** 请求 DSH 优雅退出；helper 会在宽限期后结束残留进程。 */
function requestDshQuit() {
  // 延迟一点，让 HTTP 响应先发出去，也给用户一点保存工作的时间。
  setTimeout(() => {
    try {
      // 在 Electron 主进程里，createRequire 能解析内置的 'electron' 模块。
      const require = createRequire(import.meta.url);
      const electron = require('electron');
      electron?.app?.quit?.();
    } catch {
      /* 非主进程或无权限时忽略；helper 会强制结束残留进程 */
    }
  }, 1200);
}

/**
 * 把回退交给一个完全独立的程序：
 *   1) 把 helper.mjs 与 node.exe 复制到数据目录（安装树之外）；
 *   2) 拉起独立进程，并请求 DSH 自动退出；
 *   3) helper 等安装目录解锁 → 备份 → 替换 → 重新拉起 DSH。
 */
export function scheduleRollback(plan, { timeoutMs = 30 * 60 * 1000 } = {}) {
  const planPath = path.join(dataDir(), PLAN_NAME);
  if (plan?.scheduled?.pid) {
    return { pid: plan.scheduled.pid, already: true, planPath };
  }

  const dir = helperDir();
  ensureDir(dir);

  // helper.mjs：用 .mjs 扩展名确保独立 node 以 ESM 运行，无需 package.json。
  const source = new URL('./helper.js', import.meta.url).pathname;
  const helperScript = decodeURIComponent(source.replace(/^\/([A-Za-z]:)/, '$1'));
  if (!fs.existsSync(helperScript)) throw new Error(`找不到 helper 脚本: ${helperScript}`);
  const stagedHelper = path.join(dir, 'dsh-rollback-helper.mjs');
  fs.copyFileSync(helperScript, stagedHelper);

  const nodeSrc = findStandaloneNode(plan.installDir);
  if (!nodeSrc) throw new Error('找不到可独立运行的 node.exe，无法启动 helper');
  const stagedNode = path.join(dir, 'node.exe');
  if (!fs.existsSync(stagedNode)) fs.copyFileSync(nodeSrc, stagedNode);

  // 把主程序路径写进计划，helper 替换后按这个名字重新拉起。
  const updated = {
    ...plan,
    exePath: mainExePath(plan.installDir),
    scheduled: { at: new Date().toISOString(), timeoutMs },
  };
  fs.writeFileSync(planPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');

  const logPath = path.join(dataDir(), 'rollback-helper.log');
  const out = fs.openSync(logPath, 'a');
  const child = spawn(stagedNode, [stagedHelper, planPath, String(timeoutMs)], {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
    cwd: dir,
    env: { ...process.env, DSH_ROLLBACK_HELPER: '1' },
  });
  child.unref();

  requestDshQuit();
  return { pid: child.pid ?? 0, script: stagedHelper, node: stagedNode, logPath, planPath };
}

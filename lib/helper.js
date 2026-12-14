/**
 * helper.js — 独立的回退执行程序（用独立 node.exe 运行，不依赖 DSH 进程）。
 *
 * 由 scheduleRollback() 把它连同 node.exe 一起复制到 DSH 数据目录后拉起。
 * 流程：等待当前 DSH 退出 → 结束所有仍占用安装的 DSH 进程 → 备份 → 替换 → 重新拉起 DSH。
 * 本文件故意自包含：运行期不 import 插件里的其它模块，避免插件被替换后依赖断裂。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const planPath = args[0];
const timeoutMs = Number(args[1] || 30 * 60 * 1000);
const logFile = path.join(path.dirname(path.resolve(planPath || 'plan.json')), 'rollback-helper.log');

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.appendFileSync(logFile, line, 'utf8');
  } catch {
    /* best effort */
  }
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 主程序路径：优先计划里记录的 exePath，否则探测安装根目录的 exe。 */
function findExe(dir) {
  if (!dir) return '';
  const ignore = /uninst|updater|helper|crash|elevate|chromedriver|swiftshader/i;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const exes = entries
      .filter((e) => e.isFile() && /\.exe$/i.test(e.name) && !ignore.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => {
        const score = (n) => (/harness|dsh|deepseek/i.test(n) ? 0 : 1);
        return score(a) - score(b) || a.length - b.length;
      });
    return exes.length ? path.join(dir, exes[0]) : '';
  } catch {
    return '';
  }
}

/** 安装目录是否被占用（exe 或 app.asar 无法以写方式打开）。 */
function isLocked(installDir) {
  for (const file of [findExe(installDir), path.join(installDir, 'resources', 'app.asar')]) {
    if (!file || !fs.existsSync(file)) continue;
    try {
      const fd = fs.openSync(file, 'r+');
      fs.closeSync(fd);
    } catch (error) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) return { locked: true, file, code: error.code };
    }
  }
  return { locked: false };
}

/** 列出当前正在运行的、exe 位于 installDir 下的进程 PID（排除自身）。 */
function runningDshPids(installDir) {
  const out = { pids: [] };
  const root = path.resolve(installDir).toLowerCase();
  try {
    const raw = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | ForEach-Object { '{0}|{1}' -f $_.ProcessId, $_.ExecutablePath }",
      ],
      { encoding: 'utf8', timeout: 15000, windowsHide: true }
    );
    for (const line of raw.split(/\r?\n/)) {
      const [pidStr, exe] = line.split('|');
      const pid = Number(pidStr);
      if (!pid || !exe) continue;
      // 只排除自己：父进程可能正是需要被结束的 DSH 主进程。
      if (pid === process.pid) continue;
      if (path.resolve(exe).toLowerCase().startsWith(root + path.sep)) out.pids.push(pid);
    }
  } catch (error) {
    out.error = error.message;
  }
  return out;
}

function terminatePids(pids) {
  if (!pids.length) return;
  const list = pids.join(',');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', `Stop-Process -Id ${list} -Force -ErrorAction SilentlyContinue`], {
      timeout: 15000,
      windowsHide: true,
    });
  } catch {
    /* best effort */
  }
}

function dirStats(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (p) => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const child = path.join(p, e.name);
      if (e.isDirectory()) walk(child);
      else if (e.isFile()) {
        files++;
        try {
          bytes += fs.statSync(child).size;
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(dir);
  return { files, bytes };
}
function sameStats(a, b) {
  return a.files === b.files && a.bytes === b.bytes;
}
function uniquePath(base) {
  if (!fs.existsSync(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const c = `${base}_${i}`;
    if (!fs.existsSync(c)) return c;
  }
  throw new Error(`无法生成唯一目录名: ${base}`);
}

/** 把回退前备份登记进版本库配置（复刻 config.addVersionEntry，standalone 下不 import 插件）。 */
function registerBackup(plan, archivedDir, stats) {
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    const configPath = path.join(home, 'dsh-rollback-tool', 'dsh_rollback_config.json');
    let config = {};
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      /* new config */
    }
    const list = Array.isArray(config.versions) ? config.versions : [];
    const entryPath = archivedDir;
    const filtered = list.filter((v) => v.path !== entryPath);
    filtered.push({
      createdAt: new Date().toISOString(),
      id: path.basename(archivedDir),
      path: entryPath,
      version: plan.fromVersion,
      label: `回退前备份_${plan.fromVersion}`,
      files: stats.files,
      bytes: stats.bytes,
      note: `回退到 ${plan.toVersion} 前的自动备份`,
      installedFrom: plan.installDir,
    });
    config.versions = filtered;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    log('已把回退前备份登记进版本库');
  } catch (error) {
    log(`登记备份失败（备份文件仍在）: ${error.message}`);
  }
}

function versionOf(installDir) {
  const asar = path.join(installDir, 'resources', 'app.asar');
  try {
    const fd = fs.openSync(asar, 'r');
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    const headerSize = head.readUInt32LE(4);
    const headerStringSize = head.readUInt32LE(12);
    const headerBuf = Buffer.alloc(headerStringSize);
    fs.readSync(fd, headerBuf, 0, headerStringSize, 16);
    const header = JSON.parse(headerBuf.toString('utf8'));
    const node = header?.files?.['package.json'];
    if (node && node.offset !== undefined) {
      const size = Number(node.size);
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, 8 + headerSize + Number(node.offset));
      fs.closeSync(fd);
      const pkg = JSON.parse(buf.toString('utf8'));
      if (pkg?.version) return pkg.version;
    } else {
      fs.closeSync(fd);
    }
  } catch {
    /* fall through */
  }
  try {
    return fs.readFileSync(path.join(installDir, 'version'), 'utf8').trim() || '未知版本';
  } catch {
    return '未知版本';
  }
}

const statePath = path.join(path.dirname(path.resolve(planPath || 'plan.json')), 'rollback-helper-state.json');
function writeState(patch) {
  try {
    let state = {};
    try {
      state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch {
      /* new */
    }
    fs.writeFileSync(statePath, `${JSON.stringify({ ...state, ...patch, at: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  } catch {
    /* best effort */
  }
}

async function main() {
  if (!planPath || !fs.existsSync(planPath)) {
    log('缺少 plan 文件或路径无效，退出');
    writeState({ phase: 'error', error: '缺少计划文件' });
    process.exitCode = 2;
    return;
  }
  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  } catch (error) {
    log(`读取计划失败: ${error.message}`);
    writeState({ phase: 'error', error: error.message });
    process.exitCode = 2;
    return;
  }

  const { installDir, staging, backupDir, targetSnap } = plan;
  const exePath = plan.exePath || findExe(installDir);
  writeState({ phase: 'waiting', fromVersion: plan.fromVersion, toVersion: plan.toVersion, installDir });
  log(`独立 helper 启动：${installDir} → ${plan.toVersion}，等待 DSH 退出（超时 ${Math.round(timeoutMs / 1000)}s）`);

  const deadline = Date.now() + timeoutMs;
  let terminated = false;
  while (Date.now() < deadline) {
    if (!isLocked(installDir).locked) break;
    // 等待一小段时间再决定是否强制结束：给正常退出留出时间。
    await sleep(3000);
    if (!isLocked(installDir).locked) break;
    const running = runningDshPids(installDir);
    if (running.error) log(`枚举进程失败: ${running.error}`);
    if (running.pids.length) {
      log(`仍在运行（PID ${running.pids.join(',')}），结束这些进程以继续回退`);
      terminatePids(running.pids);
      terminated = true;
    }
    await sleep(2000);
  }

  const lock = isLocked(installDir);
  if (lock.locked) {
    log(`等待超时（${path.basename(lock.file)} ${lock.code}），未做任何改动`);
    writeState({ phase: 'timeout', error: '等待 DSH 退出超时' });
    process.exitCode = 3;
    return;
  }
  log(`安装目录已空闲${terminated ? '（已结束残留 DSH 进程）' : ''}，开始替换`);

  if (!fs.existsSync(staging)) {
    log(`暂存目录不存在: ${staging}`);
    writeState({ phase: 'error', error: '暂存目录不存在' });
    process.exitCode = 1;
    return;
  }

  writeState({ phase: 'backing-up' });
  log('阶段: backup');
  try {
    if (fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
    const before = dirStats(installDir);
    fs.cpSync(installDir, backupDir, { recursive: true, dereference: false, preserveTimestamps: true, force: true });
    const backupStats = dirStats(backupDir);
    if (!sameStats(before, backupStats)) {
      throw new Error(`备份校验失败：原 ${before.files}/${before.bytes}，备份 ${backupStats.files}/${backupStats.bytes}`);
    }
  } catch (error) {
    log(`备份失败: ${error.message}，未替换`);
    writeState({ phase: 'error', error: error.message });
    process.exitCode = 1;
    return;
  }

  writeState({ phase: 'swapping' });
  log('阶段: swap');
  let removed = false;
  try {
    fs.rmSync(installDir, { recursive: true, force: true });
    removed = true;
    fs.renameSync(staging, installDir);
  } catch (error) {
    try {
      if (removed && fs.existsSync(backupDir)) {
        if (fs.existsSync(installDir)) fs.rmSync(installDir, { recursive: true, force: true });
        fs.renameSync(backupDir, installDir);
        writeState({ phase: 'error', error: error.message, restored: true });
        log(`替换失败（${error.message}），已恢复原版本`);
        process.exitCode = 1;
        return;
      }
    } catch (restoreError) {
      writeState({ phase: 'error', error: `恢复失败: ${restoreError.message}`, backupDir });
      log(`替换失败且恢复失败: ${restoreError.message}`);
      process.exitCode = 1;
      return;
    }
    writeState({ phase: 'error', error: error.message });
    log(`替换失败: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  // 归档备份到版本库目录（失败不影响回退结果）
  let archivedPath = backupDir;
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    const libDir = path.join(home, 'dsh-rollback-tool', 'version-library');
    ensureDir(libDir);
    const archived = uniquePath(path.join(libDir, `v_回退前备份_${stamp()}`));
    fs.renameSync(backupDir, archived);
    archivedPath = archived;
    log(`已归档回退前备份到版本库: ${archived}`);
  } catch (error) {
    log(`归档备份失败（备份仍在原位）: ${error.message}`);
  }
  registerBackup(plan, archivedPath, dirStats(archivedPath));

  try {
    fs.rmSync(planPath, { force: true });
  } catch {
    /* ignore */
  }

  const nowVersion = versionOf(installDir);
  log(`回退完成：${plan.fromVersion} → ${nowVersion}`);
  writeState({ phase: 'done', fromVersion: plan.fromVersion, nowVersion, targetSnap });

  // 重新拉起 DSH。exePath 指向被替换后的新目录，名字未变。
  const launchExe = path.join(installDir, path.basename(exePath || targetSnap || ''));
  const candidates = [exePath, launchExe, findExe(installDir)].filter(Boolean);
  let launched = '';
  for (const exe of candidates) {
    if (!fs.existsSync(exe)) continue;
    try {
      spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false, cwd: installDir }).unref();
      launched = exe;
      log(`已重新拉起 DSH: ${exe}`);
      break;
    } catch (error) {
      log(`拉起失败（${exe}）: ${error.message}`);
    }
  }
  if (!launched) log('未能自动拉起 DSH，请手动启动');
  writeState({ phase: 'done', fromVersion: plan.fromVersion, nowVersion, relaunched: !!launched, launchedExe: launched });
}

main().catch((error) => {
  log(`未捕获错误: ${error?.message || error}`);
  writeState({ phase: 'error', error: String(error?.message || error) });
  process.exitCode = 1;
});

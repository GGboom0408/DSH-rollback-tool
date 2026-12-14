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
import { pathToFileURL } from 'node:url';

/** 供测试导入：这些纯函数只依赖参数，不触碰真实安装。 */
export { findShortcuts, refreshShortcuts };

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

/**
 * 找出指向某个安装目录的 Windows 快捷方式（.lnk）。
 * 默认扫描桌面（当前用户 + 公共）与开始菜单，读取每个 lnk 的 TargetPath，
 * 只保留目标位于 installDir 之内的那些。rootsOverride 仅供测试注入临时目录。
 * 失败一律忽略——快捷方式维护是尽力而为，绝不能因为一个坏 lnk 影响回退结果。
 */
function findShortcuts(installDir, rootsOverride) {
  const found = [];
  const root = path.resolve(installDir).toLowerCase();
  const roots = rootsOverride || [
    path.join(os.homedir(), 'Desktop'),
    path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'),
    path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  ];
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$sh = New-Object -ComObject WScript.Shell',
    '$files = @(',
    ...roots.map((r) => `'${String(r).replace(/'/g, "''")}'`),
    ')',
    'foreach ($dir in $files) {',
    '  if (-not (Test-Path $dir)) { continue }',
    '  Get-ChildItem -LiteralPath $dir -Recurse -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {',
    '    try {',
    '      $lnk = $sh.CreateShortcut($_.FullName)',
    "      '{0}|{1}|{2}' -f $_.FullName, $lnk.TargetPath, $lnk.IconLocation",
    '    } catch {}',
    '  }',
    '}',
  ].join('\n');
  try {
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    });
    for (const line of raw.split(/\r?\n/)) {
      const parts = line.split('|');
      if (parts.length < 2) continue;
      const lnkPath = parts[0];
      const target = parts[1] || '';
      const iconLocation = parts.slice(2).join('|'); // 图标参数里可能再含逗号
      if (!target || !lnkPath) continue;
      try {
        if (path.resolve(target).toLowerCase().startsWith(root + path.sep)) {
          found.push({ path: lnkPath, target, icon: iconLocation });
        }
      } catch {
        /* ignore malformed path */
      }
    }
  } catch (error) {
    log(`枚举快捷方式失败: ${error.message}`);
  }
  return found;
}

/** 把指向旧安装的快捷方式改指到新安装（exe 名可能变了）。返回 {updated, failed}。 */
function refreshShortcuts(installDir, found) {
  const result = { updated: [], failed: [] };
  if (!found.length) return result;
  const exe = findExe(installDir);
  const lines = ['[Console]::OutputEncoding = [System.Text.Encoding]::UTF8', '$sh = New-Object -ComObject WScript.Shell'];
  // 每个 lnk 单独处理：用相对旧目标目录的推论定位新 exe 与图标，避免写死版本名。
  found.forEach((entry, i) => {
    const newExe = exe || entry.target;
    lines.push(`try {`);
    lines.push(`  $lnk = $sh.CreateShortcut('${entry.path.replace(/'/g, "''")}')`);
    lines.push(`  $lnk.TargetPath = '${newExe.replace(/'/g, "''")}'`);
    lines.push(`  $lnk.WorkingDirectory = '${installDir.replace(/'/g, "''")}'`);
    // 图标路径：如果旧图标在旧安装内，改指到新安装内同相对位置；否则保持原样。
    const iconPath = (entry.icon || '').split(',')[0].trim();
    let newIcon = '';
    if (iconPath) {
      try {
        const oldDir = path.dirname(path.resolve(entry.target));
        const rel = path.relative(oldDir, iconPath);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          const candidate = path.join(installDir, rel);
          if (fs.existsSync(candidate)) newIcon = candidate;
        }
      } catch {
        /* ignore */
      }
    }
    if (newIcon) lines.push(`  $lnk.IconLocation = '${newIcon.replace(/'/g, "''")},0'`);
    lines.push(`  $lnk.Save()`);
    lines.push(`  Write-Output 'ok:${i}'`);
    lines.push(`} catch { Write-Output ('err:${i}:' + \$_.Exception.Message) }`);
  });
  try {
    const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', lines.join('\n')], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    });
    const ok = new Set();
    for (const line of raw.split(/\r?\n/)) {
      const m = line.trim().match(/^ok:(\d+)$/);
      if (m) ok.add(Number(m[1]));
      const e = line.trim().match(/^err:(\d+):(.*)$/);
      if (e) result.failed.push({ path: found[Number(e[1])]?.path, error: e[2] });
    }
    found.forEach((entry, i) => {
      if (ok.has(i)) result.updated.push(entry.path);
    });
  } catch (error) {
    result.failed.push({ error: error.message });
  }
  return result;
}

/** 回退完成后弹出一个原生 Windows 提示框（无需 DSH 在运行）。 */
function notifyCompletion(version, relaunched, shortcutResult) {
  const lines = [
    '回滚已完成。',
    `当前版本：${version}`,
    `DSH 已${relaunched ? '自动重新打开' : '退出，请手动启动'}。`,
  ];
  if (shortcutResult?.updated?.length) lines.push(`已更新 ${shortcutResult.updated.length} 个快捷方式。`);
  if (shortcutResult?.failed?.length) lines.push(`有 ${shortcutResult.failed.length} 个快捷方式未能更新，详见日志。`);
  const text = lines.join('\n').replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    `[System.Windows.Forms.MessageBox]::Show('${text}', 'DSH 版本回退', 'OK', 'Information')`,
  ].join('\n');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
      timeout: 30000,
      windowsHide: false,
      stdio: 'ignore',
    });
    log('已显示回退完成提示');
  } catch (error) {
    log(`显示完成提示失败: ${error.message}`);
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

  // 替换快捷方式：安装路径不变，但 exe 名可能随版本变化（如 DSH NEXT.exe → DeepSeek Harness.exe）。
  let shortcutResult = { updated: [], failed: [] };
  try {
    const links = findShortcuts(installDir);
    if (links.length) {
      shortcutResult = refreshShortcuts(installDir, links);
      log(`快捷方式更新：${shortcutResult.updated.length} 成功，${shortcutResult.failed.length} 失败`);
      for (const f of shortcutResult.failed) log(`  快捷方式失败: ${f.path || '?'} ${f.error || ''}`);
    } else {
      log('未找到指向该安装的快捷方式');
    }
  } catch (error) {
    log(`快捷方式处理异常: ${error.message}`);
  }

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
  writeState({
    phase: 'done',
    fromVersion: plan.fromVersion,
    nowVersion,
    relaunched: !!launched,
    launchedExe: launched,
    shortcuts: shortcutResult,
  });

  // 回退完成后弹出原生提示（helper 独立于 DSH，不依赖插件 UI）。
  notifyCompletion(nowVersion, !!launched, shortcutResult);
  log('helper 流程结束');
}

// 直接运行时执行回退；被 import 时只导出辅助函数，便于测试。
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    log(`未捕获错误: ${error?.message || error}`);
    writeState({ phase: 'error', error: String(error?.message || error) });
    process.exitCode = 1;
  });
}

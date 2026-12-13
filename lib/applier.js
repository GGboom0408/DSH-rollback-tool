/**
 * applier.js — standalone process that performs a prepared swap after DSH exits.
 *
 * Run detached by scheduleRollback(); also runnable by hand:
 *   node lib/applier.js <plan.json> [timeoutMs]
 */
import fs from './fs.js';
import path from 'node:path';
import { isInstallLocked, applyRollback } from './rollback.js';

const args = process.argv.slice(2);
const planPath = args[0];
const timeoutMs = Number(args[1] || 30 * 60 * 1000);

const logFile = path.join(path.dirname(path.resolve(planPath)), 'applier.log');

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.appendFileSync(logFile, line, 'utf8');
  } catch {
    /* logging is best-effort */
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (!planPath) {
    log('缺少 plan 路径参数，退出');
    process.exitCode = 2;
    return;
  }

  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  } catch (error) {
    log(`读取计划失败: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  log(`开始等待：${plan.installDir} → ${plan.toVersion}（超时 ${Math.round(timeoutMs / 1000)}s）`);
  const deadline = Date.now() + timeoutMs;
  let waited = 0;

  while (Date.now() < deadline) {
    const lock = isInstallLocked(plan.installDir);
    if (!lock.locked) break;
    log(`仍在运行（${path.basename(lock.file)} ${lock.code}），继续等待`);
    await sleep(2000);
    waited += 2000;
  }

  const lock = isInstallLocked(plan.installDir);
  if (lock.locked) {
    log('等待超时，DSH 仍未退出；保留计划，未做任何改动');
    process.exitCode = 3;
    return;
  }

  log(`DSH 已退出（等待 ${Math.round(waited / 1000)}s），开始替换`);
  try {
    const result = await applyRollback(plan, { force: true, onProgress: (p) => log(`阶段: ${p.stage}`) });
    log(`回退完成：${result.fromVersion} → ${result.nowVersion}；备份 ${result.backupPath}`);
  } catch (error) {
    log(`回退失败: ${error.message}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  log(`未捕获错误: ${error?.message || error}`);
  process.exitCode = 1;
});

/**
 * test-shortcuts.mjs — 验证 helper 的快捷方式查找与替换逻辑。
 * 在临时目录里用 WScript.Shell 造真实的 .lnk，不触碰桌面/开始菜单上的快捷方式。
 *   node test-shortcuts.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const HELPER = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'lib', 'helper.js');

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
  console.log(`  ok: ${msg}`);
}

function ps(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true });
}

function makeLnk(dir, name, target, icon) {
  const lnk = path.join(dir, `${name}.lnk`);
  const iconArg = icon ? `$l.IconLocation = '${icon}'` : '';
  ps([
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$s = New-Object -ComObject WScript.Shell',
    `$l = $s.CreateShortcut('${lnk.replace(/'/g, "''")}')`,
    `$l.TargetPath = '${target.replace(/'/g, "''")}'`,
    `$l.WorkingDirectory = '${path.dirname(target).replace(/'/g, "''")}'`,
    iconArg,
    '$l.Save()',
  ].join('\n'));
  return lnk;
}

function readLnk(lnk) {
  const out = ps([
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$s = New-Object -ComObject WScript.Shell',
    `$l = $s.CreateShortcut('${lnk.replace(/'/g, "''")}')`,
    "'{0}|{1}|{2}' -f $l.TargetPath, $l.WorkingDirectory, $l.IconLocation",
  ].join('\n'));
  const [target, workdir, icon] = out.trim().split('|');
  return { target, workdir, icon };
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shortcut-test-'));
const install = path.join(root, 'DSH NEXT');
const resources = path.join(install, 'resources', 'app.asar.unpacked', 'build', 'classic');
fs.mkdirSync(resources, { recursive: true });
// 新安装里 exe 改名了，图标还在同一个相对位置
fs.writeFileSync(path.join(install, 'DeepSeek Harness.exe'), 'new exe');
fs.writeFileSync(path.join(resources, 'app-icon.ico'), 'icon');

const linksDir = path.join(root, 'links');
fs.mkdirSync(linksDir, { recursive: true });
const oldExe = path.join(install, 'DSH NEXT.exe');
const newExe = path.join(install, 'DeepSeek Harness.exe');
const iconPath = path.join(resources, 'app-icon.ico');

// 两条指向旧 exe 的快捷方式 + 一条无关快捷方式
const lnk1 = makeLnk(linksDir, 'DSH NEXT', oldExe, `${iconPath},0`);
const lnk2 = makeLnk(linksDir, 'DSH NEXT 快捷', oldExe, '');
const outside = path.join(root, 'Other App.exe');
fs.writeFileSync(outside, 'x');
const lnk3 = makeLnk(linksDir, 'Other', outside, '');

console.log('=== 快捷方式查找/替换测试 ===');
console.log(`临时目录: ${root}`);

const { findShortcuts, refreshShortcuts } = await import(pathToFileURL(HELPER).href);

const found = findShortcuts(install, [linksDir]);
assert(found.length === 2, `只找到 2 条指向旧安装的快捷方式（找到 ${found.length} 条）`);
assert(found.some((f) => f.path === lnk1) && found.some((f) => f.path === lnk2), '找到的两条是正确的 lnk');

const result = refreshShortcuts(install, found);
assert(result.updated.length === 2, `2 条快捷方式更新成功（成功 ${result.updated.length}，失败 ${result.failed.length}）`);
assert(result.failed.length === 0, '没有更新失败的快捷方式');

const after1 = readLnk(lnk1);
assert(path.resolve(after1.target) === path.resolve(newExe), '快捷方式 1 的 TargetPath 指向新 exe 名');
assert(path.resolve(after1.workdir) === path.resolve(install), '快捷方式 1 的 WorkingDirectory 指向安装目录');
assert(after1.icon && path.resolve(after1.icon.split(',')[0]) === path.resolve(iconPath), '快捷方式 1 的图标映射到新安装内同相对位置');

const after2 = readLnk(lnk2);
assert(path.resolve(after2.target) === path.resolve(newExe), '快捷方式 2 的 TargetPath 指向新 exe 名');

const after3 = readLnk(lnk3);
assert(path.resolve(after3.target) === path.resolve(outside), '无关快捷方式未被改动');

console.log('\n=== 测试通过 ===');
fs.rmSync(root, { recursive: true, force: true });

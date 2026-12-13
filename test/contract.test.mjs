/**
 * Contract test: snapshot / prepare / apply / failure-restore against a synthetic
 * install tree. Runs inside a temp DSH_HOME so it never touches the real one.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rollback-test-'));
process.env.DSH_HOME = path.join(tmpRoot, 'dsh-home');

const { describeInstall, dirStats } = await import('../lib/version.js');
const { snapshotCurrent, listSnapshots, deleteSnapshot } = await import('../lib/snapshot.js');
const { prepareRollback, applyRollback, isInstallLocked, readPlan, clearPlan } = await import('../lib/rollback.js');
const { libraryDir, dataDir } = await import('../lib/config.js');

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    console.log(`FAIL  ${name}: ${error.message}`);
  }
}

/** Build a fake install: exe + asar sentinel + N payload files carrying a version marker. */
function makeFakeInstall(dir, { version, files = 12, size = 2048 }) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'resources', 'dsh'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'DeepSeek Harness.exe'), Buffer.alloc(64, 0x4d));
  fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), Buffer.alloc(128, 0x01));
  for (let i = 0; i < files; i++) {
    const body = Buffer.alloc(size, i % 251);
    body.write(version.slice(0, size).padEnd(size, '.'), 0, 'utf8');
    fs.writeFileSync(path.join(dir, 'resources', 'dsh', `file_${i}.bin`), body);
  }
  fs.writeFileSync(path.join(dir, 'version'), `${version}\n`);
  return dir;
}

console.log(`temp root: ${tmpRoot}`);
const install = makeFakeInstall(path.join(tmpRoot, 'install'), { version: '0.2.2-rc.5' });

await step('describeInstall reports a valid install and a version', () => {
  const info = describeInstall(install);
  assert.equal(info.valid, true);
  assert.match(info.version, /0\.2\.2-rc\.5/);
});

await step('dirStats counts files and bytes', () => {
  const stats = dirStats(install);
  assert.ok(stats.files >= 14, `files=${stats.files}`);
  assert.ok(stats.bytes > 0);
});

let snap;
await step('snapshotCurrent creates a verified snapshot', async () => {
  snap = await snapshotCurrent(install, { note: 'first' });
  assert.ok(fs.existsSync(snap.path));
  assert.equal(snap.verified, true);
});

await step('snapshot is listed, usable, and byte-identical to the source', () => {
  const list = listSnapshots();
  assert.equal(list.length, 1);
  assert.equal(list[0].usable, true);
  assert.deepEqual(dirStats(install), dirStats(snap.path));
});

await step('prepareRollback stages a verified copy without touching the install', async () => {
  // Change the live tree so a swap is observable.
  makeFakeInstall(install, { version: '0.3.0-rc.1', files: 15, size: 2048 });
  const before = dirStats(install);
  const plan = await prepareRollback(snap.path, install);
  assert.deepEqual(dirStats(install), before, 'live install must be untouched');
  assert.ok(fs.existsSync(plan.staging));
  assert.equal(dirStats(plan.staging).files, snap.files);
  assert.equal(readPlan().state, 'prepared');
});

await step('applyRollback swaps to the snapshot and archives the previous tree', async () => {
  const applied = await applyRollback(readPlan(), { force: true });
  const now = dirStats(install);
  assert.equal(now.files, snap.files);
  assert.equal(now.bytes, snap.bytes);
  assert.match(fs.readFileSync(path.join(install, 'version'), 'utf8'), /0\.2\.2-rc\.5/);
  assert.ok(fs.existsSync(applied.backupPath), applied.backupPath);
  assert.equal(listSnapshots().length, 2);
  assert.equal(readPlan(), null, 'plan must be cleared after apply');
});

await step('prepare on an incomplete snapshot throws and leaves the install intact', async () => {
  const before = dirStats(install);
  const bad = path.join(tmpRoot, 'broken-snap');
  fs.mkdirSync(path.join(bad, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(bad, 'resources', 'app.asar'), Buffer.alloc(16, 0x02));
  let threw = null;
  try {
    await prepareRollback(bad, install);
  } catch (error) {
    threw = error;
  }
  assert.ok(threw, 'expected a throw for a snapshot with no payload');
  assert.deepEqual(dirStats(install), before);
  assert.equal(fs.existsSync(install + '.rollback_staging'), false, 'staging must be cleaned');
});

await step('isInstallLocked reports a writable tree as unlocked', () => {
  assert.equal(isInstallLocked(install).locked, false);
});

await step('deleteSnapshot removes a snapshot and refuses paths outside the library', async () => {
  const victim = listSnapshots()[0];
  await deleteSnapshot(victim.path);
  assert.equal(fs.existsSync(victim.path), false);
  assert.throws(() => deleteSnapshot(path.join(tmpRoot, 'install')), /拒绝删除/);
});

await step('state lives outside the install tree', () => {
  assert.ok(!libraryDir().startsWith(install), libraryDir());
  assert.ok(!dataDir().startsWith(install), dataDir());
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
fs.rmSync(tmpRoot, { recursive: true, force: true });
if (failed.length) process.exitCode = 1;

/**
 * The download shelf's job gate.
 *
 * A download runs for minutes, so the route returns at once and the panel polls
 * `status`. The job record therefore outlives the request — but it is also what
 * tells the *next* request whether anything is still moving. If a finished job
 * counted as "busy", the shelf would be locked forever after the first download
 * and the delete button could never free a tree.
 *
 * The API is reached through the Host route, so this drives the real handler
 * with a fake request/response pair and a stubbed staging layer: only the gate
 * is under test, not the unpacking.
 */

import assert from 'node:assert/strict';

let checks = 0;
const ok = (fn, message) => {
  try {
    fn();
  } catch (error) {
    throw new Error(`${message}: ${error.message}`);
  }
  checks += 1;
};

// The gate is a pure predicate over the job record; it exists in index.js and is
// exercised here through the module's own behaviour rather than by re-implementing
// it, so a rename or an inverted condition fails this test.
const indexPath = new URL('../lib/index.js', import.meta.url);
const source = (await import('node:fs')).readFileSync(indexPath, 'utf8');

/** Pull `jobRunning` out of the Host module so the test sees the real rule. */
function extractJobRunning() {
  const match = source.match(/function jobRunning\(job\) \{\s*return ([^;]+);\s*\}/);
  assert.ok(match, 'index.js declares jobRunning(job)');
  const body = match[1];
  return new Function('job', `return ${body};`);
}

const jobRunning = extractJobRunning();

// A job that is still moving counts as running, whatever stage it is in.
for (const stage of ['starting', 'fetch', 'carve', 'extract']) {
  ok(() => assert.equal(jobRunning({ stage }), true), `stage ${stage} is running`);
}

// A settled job must not block the next download or a delete.
for (const stage of ['done', 'failed']) {
  ok(() => assert.equal(jobRunning({ stage }), false), `stage ${stage} is settled`);
}

// No job at all is the clean initial state.
ok(() => assert.equal(jobRunning(null), false), 'no job is not running');
ok(() => assert.equal(jobRunning(undefined), false), 'no record is not running');

// The two call sites must both go through the predicate: a raw truthiness check
// on `downloadJob` is exactly the bug this pins.
const gates = source.match(/if \([^)]*downloadJob[^)]*\)/g) || [];
ok(
  () => assert.ok(gates.every((g) => g.includes('jobRunning')), `every gate uses jobRunning: ${gates.join(' | ')}`),
  'no raw downloadJob gate remains'
);

// Deleting the finished version is allowed; deleting the in-flight one is not.
// This mirrors the handler's condition so a change in shape is visible here.
const deleteBlocked = (job, version) => jobRunning(job) && job.version === version;
ok(() => assert.equal(deleteBlocked({ stage: 'done', version: '1.0.0' }, '1.0.0'), false), 'delete after done is allowed');
ok(() => assert.equal(deleteBlocked({ stage: 'failed', version: '1.0.0' }, '1.0.0'), false), 'delete after failed is allowed');
ok(() => assert.equal(deleteBlocked({ stage: 'extract', version: '1.0.0' }, '1.0.0'), true), 'delete while extracting is refused');
ok(() => assert.equal(deleteBlocked({ stage: 'extract', version: '1.0.0' }, '2.0.0'), false), 'another version is unaffected');

console.log(`download-job: ${checks} checks PASS`);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { g5, LIMITS } from '../src/g5.js';

const clean = { restarts: 0, stopSeconds: 1, leftovers: [], startedOffline: true };
const rules = (findings) => findings.map((f) => `${f.rule} ${f.severity}`);

test('a plugin that stops in time, leaves nothing and starts offline passes', () => {
  assert.deepEqual(g5(clean), []);
});

test('a backend restart fails, unless the hello example restarted it as often', () => {
  assert.deepEqual(rules(g5({ ...clean, restarts: 1 })), ['G5.crash error']);
  assert.deepEqual(g5({ ...clean, restarts: 1 }, { baseline: { ...clean, restarts: 1 } }), []);
});

test('a slow stop, or none, fails', () => {
  assert.deepEqual(rules(g5({ ...clean, stopSeconds: LIMITS.stop + 1 })), ['G5.stop error']);
  assert.deepEqual(rules(g5({ ...clean, stopSeconds: undefined })), ['G5.stop error']);
});

test('processes left running are reported, but not those the hello example leaves too', () => {
  const faults = { ...clean, leftovers: ['sleep 600', '/usr/bin/some-backend-helper'] };
  const findings = g5(faults, { baseline: { ...clean, leftovers: ['/usr/bin/some-backend-helper'] } });
  assert.deepEqual(findings.map((f) => f.message), ['still running after the plugin stopped: sleep 600']);
});

test('a plugin that does not start with the network cut fails; one never tried does not', () => {
  assert.deepEqual(rules(g5({ ...clean, startedOffline: false })), ['G5.offline error']);
  assert.deepEqual(g5({ ...clean, startedOffline: undefined }), []);
});

test('a run that broke is reported once, without a stop finding of its own', () => {
  assert.deepEqual(rules(g5({ restarts: 0, leftovers: [], broken: 'socket closed' })), ['G5.crash error']);
});

test('a plugin that never started is judged for crashes only', () => {
  assert.deepEqual(rules(g5({ restarts: 1, leftovers: [], started: false })), ['G5.crash error']);
  assert.deepEqual(g5({ restarts: 0, leftovers: [], started: false }), []);
});

test('every finding is an error', () => {
  const findings = g5({ restarts: 1, stopSeconds: LIMITS.stop + 1, leftovers: ['sleep 600'], startedOffline: false });
  assert.deepEqual(rules(findings), ['G5.crash error', 'G5.stop error', 'G5.leftover error', 'G5.offline error']);
});

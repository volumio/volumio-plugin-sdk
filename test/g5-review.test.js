// The G5 case of the review of pull request 59, as a regression test for its fix. It fails at 5bbc630.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { g5 } from '../src/g5.js';

test('a plugin that never started is still judged for a backend restart', () => {
  assert.deepEqual(g5({ restarts: 1, leftovers: [], started: false }).map((f) => f.rule), ['G5.crash']);
  assert.deepEqual(g5({ restarts: 0, leftovers: [], started: false }), []);
});

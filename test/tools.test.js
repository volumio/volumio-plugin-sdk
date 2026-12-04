import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolGaps } from '../src/tools.js';

test('a tool that is missing, or not the version the Volumio build pins, is a gap', () => {
  assert.deepEqual(toolGaps({ ShellCheck: '0.9.0', gitleaks: '8.30.1' }), []);
  assert.deepEqual(toolGaps({ ShellCheck: undefined, gitleaks: '8.30.1' }), ['ShellCheck is not installed']);
  assert.deepEqual(toolGaps({ ShellCheck: '0.10.0', gitleaks: 'v8.30.1' }), ['ShellCheck 0.10.0 runs here, the Volumio build runs 0.9.0']);
});

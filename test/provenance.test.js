import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkSums, fileSums, sandboxFindings, withSandbox } from '../src/provenance.js';

const provenance = {
  id: 'hello',
  arch: 'armhf',
  sha256: 'abc',
  gates: { errors: 0, warnings: 1, findings: [{ rule: 'G1.function', severity: 'warning', message: 'm' }] },
};
const g4 = { rule: 'G4.write', severity: 'error', message: 'wrote /etc/x', fix: 'declare it', path: '/etc/x' };

test('the sandbox findings join the gates and are counted', () => {
  const merged = withSandbox(provenance, { id: 'hello', findings: [g4] }, '4.245');
  assert.equal(merged.gates.errors, 1);
  assert.equal(merged.gates.warnings, 1);
  assert.deepEqual(merged.gates.findings.at(-1), g4);
  assert.deepEqual(merged.gates.sandbox, { volumio: '4.245' });
  assert.equal(provenance.gates.findings.length, 1, 'the input is not changed');
});

test('an architecture without a sandbox says so', () => {
  const merged = withSandbox(provenance, null, '4.245');
  assert.equal(merged.gates.sandbox, null);
  assert.deepEqual(merged.gates.findings, provenance.gates.findings);
});

test('a sandbox result cannot add other rules, other plugins or other fields', () => {
  assert.throws(() => sandboxFindings({ id: 'other', findings: [] }, 'hello'), /for other/);
  assert.throws(() => sandboxFindings({ id: 'hello' }, 'hello'), /no findings/);
  assert.throws(() => sandboxFindings({ id: 'hello', findings: [{ ...g4, rule: 'G1.main' }] }, 'hello'), /not a G4 or G5/);
  assert.throws(() => sandboxFindings({ id: 'hello', findings: [{ ...g4, severity: 'info' }] }, 'hello'), /not a G4 or G5/);
  assert.deepEqual(sandboxFindings({ id: 'hello', findings: [{ ...g4, sha256: 'forged', fix: 1 }] }, 'hello'),
    [{ rule: 'G4.write', severity: 'error', message: 'wrote /etc/x', path: '/etc/x' }]);
});

test('the build files must be the ones the build job recorded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'provenance-'));
  writeFileSync(join(dir, 'a.zip'), 'zip');
  const sums = fileSums(dir);
  assert.doesNotThrow(() => checkSums(dir, sums));
  writeFileSync(join(dir, 'a.zip'), 'swapped');
  assert.throws(() => checkSums(dir, sums), /a\.zip/);
  assert.throws(() => checkSums(mkdtempSync(join(tmpdir(), 'provenance-')), {}), /changed/);
});

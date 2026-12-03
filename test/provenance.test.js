import assert from 'node:assert/strict';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkBuild, checkSums, fileSums, sandboxFindings, withSandbox } from '../src/provenance.js';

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

test('the build hands over one package for its own architecture, and nothing else', () => {
  const build = (arch, extra = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'provenance-'));
    writeFileSync(join(dir, `hello-1.0.0-${arch}.zip`), 'zip');
    const sha256 = fileSums(dir)[`hello-1.0.0-${arch}.zip`];
    writeFileSync(join(dir, `hello-1.0.0-${arch}.zip.sha256`), sha256);
    writeFileSync(join(dir, `hello-1.0.0-${arch}.provenance.json`), JSON.stringify({ id: 'hello', arch, sha256, gates: { findings: [] }, ...extra }));
    return dir;
  };
  const ok = build('amd64');
  assert.equal(checkBuild(ok, fileSums(ok), 'amd64').provenance.id, 'hello');
  const lying = build('amd64', { arch: 'arm64' });
  assert.throws(() => checkBuild(lying, fileSums(lying), 'amd64'), /for arm64, not amd64/);
  const otherZip = build('amd64', { sha256: 'other' });
  assert.throws(() => checkBuild(otherZip, fileSums(otherZip), 'amd64'), /another zip/);
  const extra = build('amd64');
  writeFileSync(join(extra, 'second.zip'), 'zip');
  assert.throws(() => checkBuild(extra, fileSums(extra), 'amd64'), /not one amd64 package/);
  const linked = build('amd64');
  symlinkSync('/dev/zero', join(linked, 'z'));
  assert.throws(() => checkBuild(linked, {}, 'amd64'), /not a file/);
});

test('a finding stays on one line and within bounds', () => {
  const [f] = sandboxFindings({ id: 'hello', findings: [{ ...g4, message: `a\n::stop-commands::x${'y'.repeat(5000)}` }] }, 'hello');
  assert.ok(!f.message.includes('\n'));
  assert.equal(f.message.length, 2000);
  assert.throws(() => sandboxFindings({ id: 'hello', findings: Array(501).fill(g4) }, 'hello'), /more than 500/);
});

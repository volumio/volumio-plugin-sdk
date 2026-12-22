import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initPlugin } from '../src/init.js';

const CLI = fileURLToPath(new URL('../bin/volumio-plugin.js', import.meta.url));
const FUNCTION = JSON.parse(readFileSync(new URL('../registry/functions.json', import.meta.url), 'utf8'))[0].id;
const cli = (args, env = process.env) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });

test('--help, -h and help print the usage and succeed', () => {
  for (const args of [['--help'], ['-h'], ['help'], ['check', '--help'], ['deploy', '-h']]) {
    const run = cli(args);
    assert.equal(run.status, 0, args.join(' '));
    assert.match(run.stdout, /^Usage:/, args.join(' '));
  }
  assert.equal(cli(['nonsense']).status, 2);
});

test('init --template picks the template over the one --type gives, and refuses one that does not exist', () => {
  const base = mkdtempSync(join(tmpdir(), 'cli-test-'));
  const init = (dir, extra) => cli(['init', join(base, dir), '--id', 'my_radio', '--type', 'music_service', '--function', FUNCTION,
    '--title', 'My radio', '--description', 'Plays my radio', '--skip-install', ...extra]);
  assert.equal(init('typed', []).status, 0);
  assert.ok(existsSync(join(base, 'typed', 'catalog.json')));
  assert.equal(init('generic', ['--template', 'generic']).status, 0);
  assert.ok(!existsSync(join(base, 'generic', 'catalog.json')));
  const unknown = init('unknown', ['--template', 'nope']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown template "nope"/);
  assert.ok(!existsSync(join(base, 'unknown')));
});

test('check says how many errors and warnings it found, and which tools did not run here', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'cli-test-')), 'plugin');
  initPlugin(dir, { id: 'my_radio', type: 'music_service', function: FUNCTION, title: 'My radio', description: 'Plays my radio', author: 'Ann' });
  // Only node on the PATH: neither ShellCheck nor gitleaks.
  const run = cli(['check', dir], { PATH: dirname(process.execPath) });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.split('\n')[0], '✔ my_radio: no errors, no warnings');
  assert.match(run.stdout, /Not checked here as the Volumio build does: ShellCheck is not installed; gitleaks is not installed\n/);
  assert.match(run.stdout, /Not run by check: G1\.main, G1\.file\.i18n, G2\.audit, G2\.licence, G2\.binary, G3\.lockfile, G3\.native-arch/);
});

test('check says when a tool here is not the version the Volumio build runs, in text and in --json', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'cli-test-')), 'plugin');
  initPlugin(dir, { id: 'my_radio', type: 'music_service', function: FUNCTION, title: 'My radio', description: 'Plays my radio' });
  const bin = mkdtempSync(join(tmpdir(), 'cli-bin-'));
  // A ShellCheck 0.8.0 that finds nothing.
  writeFileSync(join(bin, 'shellcheck'), `#!/bin/sh\nif [ "$1" = --version ]; then echo 'version: 0.8.0'; else echo '{"comments":[]}'; fi\n`);
  chmodSync(join(bin, 'shellcheck'), 0o755);
  const env = { PATH: `${bin}:${dirname(process.execPath)}` };
  assert.match(cli(['check', dir], env).stdout, /ShellCheck 0\.8\.0 runs here, the Volumio build runs 0\.9\.0/);
  const [result] = JSON.parse(cli(['check', dir, '--json'], env).stdout);
  assert.deepEqual(result.toolGaps, ['ShellCheck 0.8.0 runs here, the Volumio build runs 0.9.0', 'gitleaks is not installed']);
  assert.deepEqual(result.notRun, ['G1.main', 'G1.file.i18n', 'G2.audit', 'G2.licence', 'G2.binary', 'G3.lockfile', 'G3.native-arch']);
});

test('arch --sandbox prints only the declared architectures that have a sandbox', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'cli-test-')), 'plugin');
  initPlugin(dir, { id: 'my_radio', type: 'music_service', function: FUNCTION, title: 'My radio', description: 'Plays my radio' });
  const file = join(dir, 'volumio-plugin.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), arch: ['armhf', 'amd64'] }));
  assert.deepEqual(JSON.parse(cli(['arch', dir, '--sandbox']).stdout), ['armhf', 'amd64']);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), arch: ['armhf', 'arm64'] }));
  const arm64 = cli(['arch', dir]);
  assert.notEqual(arm64.status, 0);
  assert.match(arm64.stderr, /Unsupported architecture: arm64/);
});

test('check prints that it updated package.json, and --json carries packageJsonWritten', () => {
  const base = mkdtempSync(join(tmpdir(), 'cli-test-'));
  const dir = join(base, 'plugin');
  initPlugin(dir, { id: 'my_radio', type: 'music_service', function: FUNCTION, title: 'My radio', description: 'Plays my radio' });
  const stale = () => {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ ...pkg, version: '0.0.9' }, null, 2)}\n`);
  };
  stale();
  assert.ok(cli(['check', dir]).stdout.includes(`${join(dir, 'package.json')} updated from volumio-plugin.json`));
  stale();
  assert.equal(JSON.parse(cli(['check', dir, '--json']).stdout)[0].packageJsonWritten, true);
});

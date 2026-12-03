import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

test('check says how many errors and warnings it found, and which tools did not run here', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'cli-test-')), 'plugin');
  initPlugin(dir, { id: 'my_radio', type: 'music_service', function: FUNCTION, title: 'My radio', description: 'Plays my radio' });
  // Only node on the PATH: neither ShellCheck nor gitleaks.
  const run = cli(['check', dir], { PATH: dirname(process.execPath) });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.split('\n')[0], '✔ my_radio: no errors, no warnings');
  assert.match(run.stdout, /Not checked here: ShellCheck and gitleaks are not installed/);
});

test('arch --sandbox prints only the declared architectures that have a sandbox', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'cli-test-')), 'plugin');
  initPlugin(dir, { id: 'my_radio', type: 'music_service', function: FUNCTION, title: 'My radio', description: 'Plays my radio' });
  const file = join(dir, 'volumio-plugin.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), arch: ['armhf', 'arm64'] }));
  assert.deepEqual(JSON.parse(cli(['arch', dir]).stdout), ['armhf', 'arm64']);
  assert.deepEqual(JSON.parse(cli(['arch', dir, '--sandbox']).stdout), ['armhf']);
});

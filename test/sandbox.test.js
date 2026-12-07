import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packagePlugin } from '../src/package.js';
import { confirmed, sandbox, sandboxBaseline, sandboxImage } from '../src/sandbox.js';

const HELLO = new URL('../examples/hello', import.meta.url);

// The hello example packaged, with install.sh replaced when given, or removed when null, and index.js replaced when given.
const pkg = (t, install, index) => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(HELLO, join(dir, 'src'), { recursive: true });
  if (install === null) rmSync(join(dir, 'src', 'install.sh'));
  else if (install) writeFileSync(join(dir, 'src', 'install.sh'), `#!/bin/sh\n${install}\n`);
  if (index) writeFileSync(join(dir, 'src', 'index.js'), index);
  return packagePlugin(join(dir, 'src'), { out: join(dir, 'out'), epoch: 1700000000 }).zip;
};
const rules = ({ findings }) => findings.map((f) => `${f.rule} ${f.path ?? f.message.split('\n')[0]}`);

test('a finding counts only when a second run shows it too; warnings stay', () => {
  const first = [
    { rule: 'G5.leftover', severity: 'error', message: 'still running after the plugin stopped: sleep 600' },
    { rule: 'G5.stop', severity: 'error', message: 'it took 12 s to stop, more than 10' },
    { rule: 'G5.offline', severity: 'error', message: 'with the network cut it did not start within 30 s' },
    { rule: 'G4.start', severity: 'warning', message: 'it did not start\nlog' },
  ];
  const second = [
    { rule: 'G5.leftover', severity: 'error', message: 'still running after the plugin stopped: sleep 600' },
    { rule: 'G5.stop', severity: 'error', message: 'it took 15 s to stop, more than 10' },
  ];
  assert.deepEqual(confirmed(first, second).map((f) => f.rule), ['G5.leftover', 'G5.stop', 'G4.start']);
});

test('an error whose name changes from run to run stands when the second run has one like it in the same folder', () => {
  const write = (path) => ({ rule: 'G4.write', severity: 'error', message: `adds ${path}`, path });
  const first = [write('/etc/cron.d/job-4f2a'), write('/etc/x'), write('/opt/once-1')];
  const second = [write('/etc/cron.d/job-91c7'), write('/etc/x'), write('/var/other-2')];
  assert.deepEqual(confirmed(first, second).map((f) => f.path), ['/etc/cron.d/job-4f2a', '/etc/x']);
});

test('a package without install.sh is refused before any container starts', async (t) => {
  assert.deepEqual(rules(await sandbox(pkg(t, null))), ['G4.install install.sh is missing: Volumio refuses the install']);
});

// The rest boots the published sandbox image. SANDBOX_PULL=1 pulls it when missing, as CI on an
// ARM runner does; otherwise these tests run only where it was pulled already.
// A Docker that does not answer counts as no image, rather than hanging the whole suite.
const docker = (args, timeout) => spawnSync('docker', args, { stdio: 'ignore', timeout }).status === 0;
const hasImage = docker(['image', 'inspect', sandboxImage()], 15000)
  || (process.env.SANDBOX_PULL === '1' && docker(['pull', '--platform', 'linux/arm/v7', sandboxImage()], 600000));
const skip = !hasImage && `${sandboxImage()} not pulled (SANDBOX_PULL=1 pulls it)`;
let baseline;
before(async () => {
  if (hasImage) baseline = await sandboxBaseline();
});

test('the hello example installs and starts with nothing to report', { skip }, async (t) => {
  const result = await sandbox(pkg(t), { baseline });
  assert.equal(result.started, true);
  assert.deepEqual(rules(result), []);
});

test('what the install changes and the uninstall leaves is listed, not reported', { skip }, async (t) => {
  const result = await sandbox(pkg(t, [
    'echo "volumio ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/x',
    'touch /etc/systemd/system/x.service',
    'curl -s -o /dev/null http://example.com || true',
  ].join('\n')), { baseline });
  assert.deepEqual(rules(result), []);
  for (const list of [result.changed, result.leftAfterUninstall]) {
    assert.ok(list.includes('A /etc/sudoers.d/x') && list.includes('A /etc/systemd/system/x.service'), JSON.stringify(list));
  }
});

test('a plugin whose onStart waits on the network does not start with the network gone', { skip }, async (t) => {
  const index = readFileSync(new URL('index.js', `${HELLO}/`), 'utf8').replace(
    "  this.logger.info('Hello from hello_volumio');\n  return libQ.resolve();",
    [
      '  var defer = libQ.defer();',
      "  var socket = require('net').connect(443, '1.1.1.1', function () { socket.end(); defer.resolve(); });",
      '  socket.on(\'error\', function () { defer.resolve(); });',
      '  return defer.promise;',
    ].join('\n'),
  );
  const result = await sandbox(pkg(t, undefined, index), { baseline });
  // On failure, say what the run saw: the faults, to tell a cut that did not hold from a plugin that got through.
  assert.ok(rules(result).includes('G5.offline with the network cut it did not start within 30 s'),
    JSON.stringify({ findings: rules(result), faults: result.faults, runs: result.runs }));
});

test('a failing install.sh fails the install', { skip }, async (t) => {
  const [first] = rules(await sandbox(pkg(t, 'echo broken >&2; exit 3'), { baseline }));
  assert.equal(first, 'G4.install Volumio could not install it');
});

test('a process the plugin leaves running after its stop is reported', { skip }, async (t) => {
  const index = readFileSync(new URL('index.js', `${HELLO}/`), 'utf8').replace(
    "this.logger.info('Hello from hello_volumio');",
    "require('child_process').spawn('sleep', ['600'], { detached: true, stdio: 'ignore' }).unref();",
  );
  assert.deepEqual(rules(await sandbox(pkg(t, undefined, index), { baseline })), ['G5.leftover still running after the plugin stopped: sleep 600']);
});

test('two baseline runs merge into one: the most restarts, every process left running', async () => {
  const { mergeBaselines } = await import('../src/sandbox.js');
  const merged = mergeBaselines({ faults: { restarts: 0, leftovers: ['p'] } }, { faults: { restarts: 1, leftovers: [] } });
  assert.deepEqual(merged, { faults: { restarts: 1, leftovers: ['p'] } });
});

test('a package runs in the sandbox of the architecture it was built for', async () => {
  const { sandboxArchOf } = await import('../src/sandbox.js');
  assert.equal(sandboxArchOf('/out/hello-1.0.0-amd64.zip'), 'amd64');
  assert.equal(sandboxArchOf('/out/hello-1.0.0-armhf.zip'), 'armhf');
  assert.equal(sandboxArchOf('/out/hello.zip'), 'armhf');
  assert.throws(() => sandboxArchOf('/out/hello-1.0.0-arm64.zip'), /No sandbox for arm64/);
});

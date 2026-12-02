import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packagePlugin } from '../src/package.js';
import { parseDns, sandbox, sandboxBaseline, sandboxImage } from '../src/sandbox.js';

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

test('parseDns lists each name looked up once, from queries only', () => {
  const capture = [
    '10:00:00.1 eth0 Out IP 172.17.0.2.40000 > 8.8.8.8.53: 1+ A? API.Example.com. (33)',
    '10:00:00.2 eth0 In  IP 8.8.8.8.53 > 172.17.0.2.40000: 1 1/0/0 A 93.184.216.34 (49)',
    '10:00:00.3 eth0 Out IP 172.17.0.2.40001 > 8.8.8.8.53: 2+ AAAA? api.example.com. (33)',
    '10:00:00.4 lo   In  IP 127.0.0.1.40002 > 127.0.0.53.53: 3+ [1au] A? radio.example.org. (46)',
    'listening on any, link-type LINUX_SLL2',
  ].join('\n');
  assert.deepEqual(parseDns(capture), ['api.example.com', 'radio.example.org']);
});

test('a package without install.sh is refused before any container starts', async (t) => {
  assert.deepEqual(rules(await sandbox(pkg(t, null))), ['G4.install install.sh is missing: Volumio refuses the install']);
});

// The rest boots the image scripts/sandbox-image.sh builds.
// A Docker that does not answer counts as no image, rather than hanging the whole suite.
const hasImage = spawnSync('docker', ['image', 'inspect', sandboxImage()], { stdio: 'ignore', timeout: 15000 }).status === 0;
const skip = !hasImage && `${sandboxImage()} not built`;
let baseline;
before(async () => {
  if (hasImage) baseline = await sandboxBaseline();
});

test('the hello example installs and starts with nothing to report', { skip }, async (t) => {
  const result = await sandbox(pkg(t), { baseline });
  assert.equal(result.started, true);
  assert.deepEqual(rules(result), []);
});

test('undeclared writes, units and hosts are reported', { skip }, async (t) => {
  const result = await sandbox(pkg(t, [
    'echo "volumio ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/x',
    'touch /etc/systemd/system/x.service',
    'curl -s -o /dev/null http://example.com || true',
  ].join('\n')), { baseline });
  assert.deepEqual(rules(result), [
    'G4.service adds or changes the systemd unit x.service',
    'G4.write /etc/sudoers.d/x',
    'G4.network contacts example.com',
  ]);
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

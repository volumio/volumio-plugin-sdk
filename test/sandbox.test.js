import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packagePlugin } from '../src/package.js';
import { confirmed, parseTraffic, sandbox, sandboxBaseline, sandboxImage } from '../src/sandbox.js';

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

test('parseTraffic lists the names looked up and the addresses contacted, by name where a lookup gave one', () => {
  const capture = [
    '10:00:00.0 eth0  Out IP 172.17.0.2.39999 > 8.8.8.8.53: 9+ A? early.example.com. (35)',
    '10:00:00.0 eth0  In  IP 8.8.8.8.53 > 172.17.0.2.39999: 9 1/0/0 A 192.0.2.9 (51)',
    '10:00:00.1 eth0  Out IP 172.17.0.2.40000 > 8.8.8.8.53: 1+ A? API.Example.com. (33)',
    '10:00:00.2 eth0  In  IP 8.8.8.8.53 > 172.17.0.2.40000: 1 2/0/0 CNAME api.cdn.net., A 93.184.216.34 (60)',
    '10:00:00.3 eth0  Out IP 172.17.0.2.41000 > 93.184.216.34.443: Flags [S], seq 1, win 64240, options [mss 1460], length 0',
    '10:00:00.4 eth0  Out IP 172.17.0.2.41001 > 203.0.113.7.8443: Flags [S], seq 1, win 64240, length 0',
    '10:00:00.5 eth0  Out IP 172.17.0.2.5000 > 198.51.100.2.9999: UDP, length 10',
    '10:00:00.6 eth0  In  IP 172.17.0.1.50000 > 172.17.0.2.3000: Flags [S], seq 1, length 0',
    '10:00:00.7 lo    Out IP 127.0.0.1.40002 > 127.0.0.1.3000: Flags [S], seq 1, length 0',
    '10:00:00.8 eth0  Out IP 172.17.0.2.5353 > 224.0.0.251.5353: 0 [1q] PTR (QM)? _x._tcp.local. (40)',
    '10:00:00.9 eth0  Out IP 172.17.0.2.40003 > 8.8.8.8.53: Flags [S], seq 1, length 0',
    '10:00:01.0 eth0  Out IP 172.17.0.2.40003 > 8.8.8.8.53: Flags [P.], seq 1:32, ack 1, win 502, length 31 4+ A? tcp.example.net. (29)',
    '10:00:01.1 eth0  Out IP 172.17.0.2.41002 > 192.0.2.9.443: Flags [S], seq 1, length 0',
    '10:00:01.2 eth0  Out IP 172.17.0.2.40005 > 8.8.8.8.53: 7+ A? deb.debian.org. (32)',
    '10:00:01.3 eth0  In  IP 8.8.8.8.53 > 172.17.0.2.40005: 7 2/0/0 CNAME debian.map.fastlydns.net., A 151.101.2.132 (90)',
    '10:00:01.4 eth0  Out IP 172.17.0.2.40006 > 8.8.8.8.53: 8+ A? debian.map.fastlydns.net. (42)',
    '10:00:01.5 eth0  Out IP 172.17.0.2.68 > 172.17.255.255.67: BOOTP/DHCP, Request, length 300',
    '10:00:01.6 eth0  Out IP 172.17.0.2.41003 > 172.17.0.1.8080: Flags [S], seq 1, length 0',
    '10:00:01.7 eth0  Out IP 172.17.0.2.41004 > 192.168.1.20.9000: Flags [S], seq 1, length 0',
    'listening on any, link-type LINUX_SLL2',
  ].join('\n');
  assert.deepEqual(parseTraffic(capture, 2),
    ['api.example.com', '203.0.113.7', '198.51.100.2', 'tcp.example.net', 'early.example.com', 'deb.debian.org']);
});

test('parseTraffic names an SRV target, and the host it serves, by the host the SRV question asked for', () => {
  // apt asks deb.debian.org for its _http._tcp service, then looks up and contacts the target.
  const capture = [
    '10:00:00.0 eth0  Out IP 172.17.0.2.40000 > 8.8.8.8.53: 3+ [1au] SRV? _http._tcp.deb.debian.org. (55)',
    '10:00:00.1 eth0  In  IP 8.8.8.8.53 > 172.17.0.2.40000: 3 1/0/1 SRV debian.map.fastlydns.net.:80 10 1 (99)',
    '10:00:00.2 eth0  Out IP 172.17.0.2.40001 > 8.8.8.8.53: 4+ A? debian.map.fastlydns.net. (42)',
    '10:00:00.3 eth0  In  IP 8.8.8.8.53 > 172.17.0.2.40001: 4 1/0/0 A 151.101.2.132 (58)',
    '10:00:00.4 eth0  Out IP 172.17.0.2.41000 > 151.101.2.132.80: Flags [S], seq 1, length 0',
  ].join('\n');
  assert.deepEqual(parseTraffic(capture), ['deb.debian.org']);
});

test('a finding counts only when a second run shows it too; warnings stay', () => {
  const first = [
    { rule: 'G4.write', severity: 'error', message: 'adds /x', path: '/x' },
    { rule: 'G5.stop', severity: 'error', message: 'it took 12 s to stop, more than 10' },
    { rule: 'G4.network', severity: 'error', message: 'contacts a.example' },
    { rule: 'G4.start', severity: 'warning', message: 'it did not start\nlog' },
  ];
  const second = [
    { rule: 'G4.write', severity: 'error', message: 'adds /x', path: '/x' },
    { rule: 'G5.stop', severity: 'error', message: 'it took 15 s to stop, more than 10' },
  ];
  assert.deepEqual(confirmed(first, second).map((f) => f.rule), ['G4.write', 'G5.stop', 'G4.start']);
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
    'G4.uninstall /etc/sudoers.d/x',
    'G4.uninstall /etc/systemd/system/x.service',
  ]);
});

test('a change to a file each boot writes anew is reported', { skip }, async (t) => {
  // A host key or a config Volumio writes at boot: the baseline has no reference content for it.
  const untouched = baseline.untouchedByInstall ?? [];
  const path = untouched.find((p) => p.endsWith('.pub')) ?? untouched[0];
  assert.ok(path, 'the baseline lists no file each boot writes anew that its installs leave alone');
  const result = await sandbox(pkg(t, `echo changed >> ${path}`), { baseline });
  assert.ok(rules(result).includes(`G4.write ${path}`), JSON.stringify(rules(result)));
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
  // On failure, say what the run saw: the faults and the hosts, to tell a cut that did not hold from a plugin that got through.
  assert.ok(rules(result).includes('G5.offline with the network cut it did not start within 30 s'),
    JSON.stringify({ findings: rules(result), faults: result.faults, hosts: result.observation?.hosts, runs: result.runs }));
});

test('what dpkg writes is the package\'s; what the plugin writes the moment dpkg ends is the plugin\'s', { skip }, async (t) => {
  const result = await sandbox(pkg(t, [
    'set -eu',
    'mkdir -p /tmp/hookproof/DEBIAN',
    "printf 'Package: hookproof\\nVersion: 1\\nArchitecture: all\\nMaintainer: t <t@t>\\nDescription: t\\n' > /tmp/hookproof/DEBIAN/control",
    "printf '#!/bin/sh\\necho x > /etc/hookproof.conf\\n' > /tmp/hookproof/DEBIAN/postinst",
    'chmod 755 /tmp/hookproof/DEBIAN/postinst',
    'dpkg-deb -b /tmp/hookproof /tmp/hookproof.deb > /dev/null',
    'dpkg -i /tmp/hookproof.deb > /dev/null',
    'touch /etc/written-after-dpkg',
  ].join('\n')), { baseline });
  assert.deepEqual(rules(result), [
    'G4.apt installs the package hookproof',
    'G4.write /etc/written-after-dpkg',
    'G4.uninstall /etc/written-after-dpkg',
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

test('two baseline runs merge into one, with a hash only where both wrote the same', async () => {
  const { mergeBaselines } = await import('../src/sandbox.js');
  const a = { changes: [{ kind: 'A', path: '/a' }], packages: [], packageFiles: [], hosts: ['x'], hashes: { '/a': '1', '/b': '2' }, faults: { restarts: 0, leftovers: ['p'] } };
  const b = { changes: [{ kind: 'A', path: '/a' }, { kind: 'C', path: '/c' }], packages: [], packageFiles: [], hosts: ['y'], hashes: { '/a': '1', '/b': '3' }, faults: { restarts: 1, leftovers: [] } };
  const merged = mergeBaselines(a, b);
  assert.deepEqual(merged.changes.map((c) => c.path), ['/a', '/c']);
  assert.deepEqual(merged.hashes, { '/a': '1', '/b': null });
  assert.deepEqual(merged.hosts, ['x', 'y']);
  assert.deepEqual(merged.faults, { restarts: 1, leftovers: ['p'] });
});

test('a file the two baseline runs wrote differently, that neither install changed, is compared before and after the install', async () => {
  const { mergeBaselines } = await import('../src/sandbox.js');
  const run = (hashesBefore, hashes) => ({ changes: [], packages: [], packageFiles: [], hosts: [], hashesBefore, hashes });
  const a = run({ '/key': 'k1', '/conf': 'c1', '/same': 's' }, { '/key': 'k1', '/conf': 'c1', '/same': 's', '/new': 'n1' });
  const b = run({ '/key': 'k2', '/conf': 'c2', '/same': 's' }, { '/key': 'k2', '/conf': 'c3', '/same': 's', '/new': 'n2' });
  const merged = mergeBaselines(a, b);
  assert.deepEqual(merged.untouchedByInstall, ['/key']);
  assert.equal(merged.hashesBefore, undefined);
});

test('the files the baseline compares by path only are listed, sorted, less those G4 ignores', async () => {
  const { comparedByPath } = await import('../src/sandbox.js');
  const hashes = { '/z': null, '/a': '1', '/b': null, '/key': null, '/data/volumiokiosk/Default/Cookies': null, '/data/telemetry/spool': null };
  assert.deepEqual(comparedByPath({ hashes, untouchedByInstall: ['/key'] }), ['/b', '/z']);
  assert.deepEqual(comparedByPath({}), []);
});

test('a package runs in the sandbox of the architecture it was built for', async () => {
  const { sandboxArchOf } = await import('../src/sandbox.js');
  assert.equal(sandboxArchOf('/out/hello-1.0.0-amd64.zip'), 'amd64');
  assert.equal(sandboxArchOf('/out/hello-1.0.0-armhf.zip'), 'armhf');
  assert.equal(sandboxArchOf('/out/hello.zip'), 'armhf');
  assert.throws(() => sandboxArchOf('/out/hello-1.0.0-arm64.zip'), /No sandbox for arm64/);
});

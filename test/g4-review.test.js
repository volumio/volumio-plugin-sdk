// The G4 cases of the review of pull request 59, as regression tests for its fixes.
// All but one fail at 5bbc630. The one that passes at both heads, the folder created on the way
// to an allowed path, keeps the fix for a deleted folder from reaching too far.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { g4, parseDiff } from '../src/g4.js';

const manifest = {
  id: 'hello', type: 'user_interface',
  network: ['api.example.com'],
  system: { apt: ['jq'], services: ['hello.service'], writes: ['/etc/hello'] },
};
const bare = { id: 'hello', type: 'user_interface' };
const empty = { changes: [], packages: [], packageFiles: [], hosts: [] };
const withJq = { packages: ['jq'], packageFiles: ['/usr/bin/jq'] };
const rules = (findings) => findings.map((f) => `${f.rule} ${f.message}`);
const writes = (m, entries) => ({ ...m, system: { ...m.system, writes: entries } });
const run = (diff, more = {}) => ({ ...empty, changes: parseDiff(diff), ...more });

const FOUR = 'C /etc\nC /etc/sudoers.d\nA /etc/sudoers.d/x\nC /etc/hosts\nD /boot/config.txt\nC /opt\nA /opt/x';
const FOUR_FINDINGS = ['G4.write adds /etc/sudoers.d/x', 'G4.write changes /etc/hosts', 'G4.write deletes /boot/config.txt', 'G4.write adds /opt/x'];

test('writes: ["/"] is refused and clears nothing', () => {
  assert.deepEqual(rules(g4(writes(manifest, ['/']), run(FOUR, { imageFolders: ['/'] }))),
    ['G4.write declares /, a folder that ships in the image', ...FOUR_FINDINGS]);
});

test('writes: ["/etc"] is refused and clears nothing', () => {
  assert.deepEqual(rules(g4(writes(manifest, ['/etc']), run(FOUR, { imageFolders: ['/etc'] }))),
    ['G4.write declares /etc, a folder that ships in the image', ...FOUR_FINDINGS]);
});

test('a deletion is named as one, and declaring the path does not clear it', () => {
  assert.deepEqual(rules(g4(manifest, run('D /boot/config.txt'))), ['G4.write deletes /boot/config.txt']);
  assert.deepEqual(rules(g4(writes(manifest, ['/boot/config.txt']), run('D /boot/config.txt'))), ['G4.write deletes /boot/config.txt']);
});

test('the deletion of a folder above an allowed path is reported', () => {
  for (const path of ['/var/cache', '/var/lib', '/var', '/etc', '/etc/systemd', '/data', '/data/configuration', '/root', '/home/volumio']) {
    assert.deepEqual(rules(g4(bare, run(`D ${path}`))), [`G4.write deletes ${path}`], path);
  }
});

test('a folder created on the way to an allowed path is still part of it', () => {
  assert.deepEqual(g4(bare, run('C /data\nC /data/plugins\nA /data/plugins/user_interface\nA /data/plugins/user_interface/hello\nA /data/plugins/user_interface/hello/index.js')), []);
});

test('a change of mode or owner of a folder that ships is reported', () => {
  assert.deepEqual(rules(g4(bare, run('C /etc'))), ['G4.write changes /etc']);
});

test('the baseline clears a file only when the content is the same', () => {
  const baseline = run('C /etc\nC /etc/mpd.conf', { hashes: { '/etc/mpd.conf': 'aa' } });
  assert.deepEqual(g4(bare, run('C /etc\nC /etc/mpd.conf', { hashes: { '/etc/mpd.conf': 'aa' } }), { baseline }), []);
  assert.deepEqual(rules(g4(bare, run('C /etc\nC /etc/mpd.conf', { hashes: { '/etc/mpd.conf': 'bb' } }), { baseline })),
    ['G4.write changes /etc/mpd.conf']);
});

test('a declared package does not clear a changed or removed account', () => {
  const accounts = [{ file: '/etc/passwd', added: [], changed: ['root'], removed: ['volumio'] }];
  assert.deepEqual(rules(g4(manifest, run('C /etc\nC /etc/passwd', { ...withJq, accounts }))),
    ['G4.write changes root in /etc/passwd', 'G4.write removes volumio from /etc/passwd']);
});

test('a link into /etc/alternatives is not a package file by itself', () => {
  const observed = run('C /usr\nC /usr/bin\nA /usr/bin/jq\nC /usr/bin/sudo', {
    ...withJq,
    alternatives: [{ name: 'x', target: '/var/tmp/mine', manual: true }],
    alternativeLinks: [{ link: '/usr/bin/sudo', name: 'x' }],
  });
  assert.deepEqual(rules(g4(manifest, observed)), ['G4.write changes the alternative x to /var/tmp/mine', 'G4.write changes /usr/bin/sudo']);
});

test('a .mount, a .path and a .target are units, and are reported', () => {
  const observed = run(['C /etc', 'C /etc/systemd', 'C /etc/systemd/system', 'A /etc/systemd/system/data.mount', 'A /etc/systemd/system/x.path',
    'A /etc/systemd/system/default.target', 'C /usr/lib/systemd/system', 'A /usr/lib/systemd/system/y.target'].join('\n'));
  assert.deepEqual(rules(g4(bare, observed)), ['data.mount', 'x.path', 'default.target', 'y.target'].map((u) => `G4.service adds or changes the systemd unit ${u}`));
});

test('the deletion of a .wants folder is reported', () => {
  assert.deepEqual(rules(g4(bare, run('C /etc/systemd/system\nD /etc/systemd/system/multi-user.target.wants'))),
    ['G4.write deletes /etc/systemd/system/multi-user.target.wants']);
});

test('a drop-in on a unit that ships is not cleared by listing the unit, only by its path', () => {
  const dropIn = 'C /etc/systemd/system\nA /etc/systemd/system/cron.service.d\nA /etc/systemd/system/cron.service.d/override.conf';
  const shipped = { shippedUnits: ['cron.service'] };
  const listed = { ...manifest, system: { ...manifest.system, services: ['hello.service', 'cron.service'] } };
  assert.deepEqual(rules(g4(listed, run(dropIn, shipped))),
    ['G4.write adds /etc/systemd/system/cron.service.d, which belongs to cron.service, a unit that ships in the image']);
  assert.deepEqual(g4(writes(manifest, ['/etc/systemd/system/cron.service.d/override.conf']), run(dropIn, shipped)), []);
});

test('/var/tmp is on disk and is not free; another plugin\'s entry in plugins.json is not either', () => {
  assert.deepEqual(rules(g4(bare, run('A /var/tmp/keep'))), ['G4.write adds /var/tmp/keep']);
  assert.deepEqual(rules(g4(bare, run('C /data/configuration/plugins.json', { pluginsJson: ['user_interface.hello', 'music_service.other'] }))),
    ['G4.write changes the entry of music_service.other in /data/configuration/plugins.json']);
});

test('a dependency apt pulled in is not listed by hand', () => {
  const observed = { ...empty, packages: ['jq', 'libjq1', 'libonig5'], autoPackages: ['libjq1', 'libonig5'], packageFiles: ['/usr/bin/jq'] };
  assert.deepEqual(g4(manifest, observed), []);
  assert.deepEqual(rules(g4(manifest, { ...observed, autoPackages: [] })), ['G4.apt installs the package libjq1', 'G4.apt installs the package libonig5']);
});

test('what a package writes outside dpkg -L is the package\'s, a deletion excepted', () => {
  const diff = 'C /etc\nC /etc/nsswitch.conf\nC /etc/rc2.d\nA /etc/rc2.d/S01dbus\nC /etc/pam.d\nC /etc/pam.d/common-auth\nD /etc/pam.d/other';
  const dpkgWritten = ['/etc/nsswitch.conf', '/etc/rc2.d/S01dbus', '/etc/pam.d/common-auth', '/etc/pam.d/other'];
  assert.deepEqual(rules(g4(manifest, run(diff, { ...withJq, dpkgWritten }))), ['G4.write deletes /etc/pam.d/other']);
  assert.equal(g4(manifest, run(diff, withJq)).length, 4, 'without the times, four findings');
});

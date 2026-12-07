import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeList, g4Uninstall, parseDiff } from '../src/g4.js';

test('parseDiff reads docker diff lines', () => {
  assert.deepEqual(parseDiff('C /etc\nA /etc/hello\nD /opt/x\n'),
    [{ kind: 'C', path: '/etc' }, { kind: 'A', path: '/etc/hello' }, { kind: 'D', path: '/opt/x' }]);
});

test('changeList lists the leaf changes since before the install, a new folder once, sorted, without the noise', () => {
  const before = parseDiff('C /etc\nC /etc/hostname\nC /var\nC /var/log\nA /var/log/boot.log');
  const now = parseDiff([
    'C /etc', 'C /etc/hostname', 'A /etc/sudoers.d', 'A /etc/sudoers.d/x', 'C /etc/systemd/system', 'A /etc/systemd/system/x.service',
    'C /var', 'C /var/log', 'A /var/log/boot.log', 'A /var/log/x.log', 'C /tmp', 'A /tmp/installog',
    'C /lib', 'A /lib/x.so', 'D /boot/config.txt',
  ].join('\n'));
  assert.deepEqual(changeList(now, before),
    ['A /etc/sudoers.d', 'A /etc/systemd/system/x.service', 'A /usr/lib/x.so', 'D /boot/config.txt']);
  assert.deepEqual(changeList([]), []);
});

test('G4.uninstall reports only that Volumio could not uninstall the plugin', () => {
  assert.deepEqual(g4Uninstall({ left: ['A /etc/x'] }), []);
  assert.deepEqual(g4Uninstall({ error: 'uninstall.sh failed' }).map((f) => `${f.rule} ${f.severity} ${f.message}`),
    ['G4.uninstall error Volumio could not uninstall it: uninstall.sh failed']);
});

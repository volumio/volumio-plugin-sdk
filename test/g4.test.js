import { test } from 'node:test';
import assert from 'node:assert/strict';
import { g4, g4Uninstall, parseDiff, pluginsJsonChanges, accountChanges, DPKG_HOOK } from '../src/g4.js';

const manifest = {
  id: 'hello', type: 'user_interface',
  network: ['api.example.com', '*.cdn.example.com'],
  system: { apt: ['jq'], services: ['hello.service'], writes: ['/etc/hello'] },
};
const empty = { changes: [], packages: [], packageFiles: [], hosts: [] };
const rules = (findings) => findings.map((f) => `${f.rule} ${f.message}`);

test('parseDiff reads docker diff lines', () => {
  assert.deepEqual(parseDiff('C /etc\nA /etc/hello\nD /opt/x\n'),
    [{ kind: 'C', path: '/etc' }, { kind: 'A', path: '/etc/hello' }, { kind: 'D', path: '/opt/x' }]);
});

test('a plugin that does only what it declares passes', () => {
  const run = {
    changes: parseDiff([
      'C /data', 'C /data/plugins', 'A /data/plugins/user_interface', 'A /data/plugins/user_interface/hello', 'A /data/plugins/user_interface/hello/index.js',
      'C /etc', 'A /etc/hello', 'A /etc/hello/conf', 'C /usr', 'C /usr/bin', 'A /usr/bin/jq',
      'C /etc/systemd/system', 'A /etc/systemd/system/hello.service', 'C /etc/systemd/system/multi-user.target.wants',
      'A /etc/systemd/system/multi-user.target.wants/hello.service', 'C /var/lib/dpkg', 'C /var/lib/dpkg/status', 'C /tmp', 'A /tmp/installog',
    ].join('\n')),
    packages: ['jq'], packageFiles: ['/usr/bin/jq'], hosts: ['api.example.com', 'img.cdn.example.com'],
    shippedUnits: ['multi-user.target'],
  };
  assert.deepEqual(g4(manifest, run), []);
});

test('undeclared packages, units, writes and hosts are errors', () => {
  const run = {
    changes: parseDiff('C /opt\nA /opt/hello\nA /opt/hello/a\nA /opt/hello/b\nC /etc\nC /etc/sudoers.d\nA /etc/sudoers.d/hello\n' +
      'C /etc/systemd/system\nA /etc/systemd/system/x.service'),
    packages: ['curl'], packageFiles: [], hosts: ['cdn.example.com', 'evil.test', '203.0.113.7'],
  };
  const findings = g4(manifest, run);
  assert.deepEqual(rules(findings), [
    'G4.apt installs the package curl',
    'G4.service adds or changes the systemd unit x.service',
    'G4.write adds /opt/hello',
    'G4.write adds /etc/sudoers.d/hello',
    'G4.network contacts cdn.example.com',
    'G4.network contacts evil.test',
    'G4.network contacts 203.0.113.7',
  ]);
  assert.ok(findings.every((f) => f.severity === 'error' && f.fix));
  assert.match(findings.at(-1).fix, /by name/);
});

test('a manifest that declares nothing makes everything outside the plugin folder an error', () => {
  const run = { ...empty, changes: parseDiff('C /etc\nA /etc/hello'), packages: ['jq'] };
  const findings = g4({ id: 'hello', type: 'user_interface' }, run);
  assert.deepEqual(rules(findings), ['G4.apt installs the package jq', 'G4.write adds /etc/hello']);
  assert.ok(findings.every((f) => f.severity === 'error'));
});

test('a declared write that is a folder of the image is refused, and clears nothing', () => {
  const changes = parseDiff('C /etc\nA /etc/x\nC /boot\nC /boot/config.txt\nC /opt\nA /opt/x');
  const root = g4({ ...manifest, system: { writes: ['/'] } }, { ...empty, changes, imageFolders: ['/'] });
  assert.deepEqual(rules(root), [
    'G4.write declares /, a folder that ships in the image', 'G4.write adds /etc/x', 'G4.write changes /boot/config.txt', 'G4.write adds /opt/x',
  ]);
  const etc = g4({ ...manifest, system: { writes: ['/etc', '/boot/config.txt', '/opt/x'] } }, { ...empty, changes, imageFolders: ['/etc'] });
  assert.deepEqual(rules(etc), ['G4.write declares /etc, a folder that ships in the image', 'G4.write adds /etc/x']);
});

test('the finding names the kind of change, and a deletion is never cleared', () => {
  const run = { ...empty, changes: parseDiff('D /var/lib\nD /etc\nD /data/configuration\nD /root\nD /opt\nC /boot\nD /boot/config.txt') };
  assert.deepEqual(rules(g4({ ...manifest, system: { writes: ['/boot/config.txt'] } }, run)), [
    'G4.write deletes /var/lib', 'G4.write deletes /etc', 'G4.write deletes /data/configuration', 'G4.write deletes /root',
    'G4.write deletes /opt', 'G4.write deletes /boot/config.txt',
  ]);
});

test('removing a package that ships is an error; an upgrade is not judged', () => {
  const run = { ...empty, removed: ['libpam-modules'], packageFiles: ['/usr/lib/security/pam_x.so'],
    changes: parseDiff('C /usr\nC /usr/lib/security\nD /usr/lib/security/pam_x.so') };
  assert.deepEqual(rules(g4(manifest, run)), ['G4.apt removes the package libpam-modules, which ships in the image']);
});

test('what the sandbox does without the plugin is not the plugin, when the content is the same', () => {
  const baseline = {
    ...empty, changes: parseDiff('C /etc\nC /etc/mpd.conf\nA /etc/asound.conf\nC /var\nC /var/lib\nA /var/lib/volumio-state'),
    hashes: { '/etc/mpd.conf': 'm1', '/etc/asound.conf': 'a1', '/var/lib/volumio-state': null }, hosts: ['updates2.volumio.org'],
  };
  const run = {
    ...baseline, changes: parseDiff('C /etc\nC /etc/mpd.conf\nA /etc/asound.conf\nC /var\nC /var/lib\nA /var/lib/volumio-state\nA /var/lib/hello'),
    hashes: { '/etc/mpd.conf': 'm1', '/etc/asound.conf': 'a2', '/var/lib/volumio-state': 'whatever' },
  };
  assert.deepEqual(rules(g4(manifest, run, { baseline })), ['G4.write adds /etc/asound.conf', 'G4.write adds /var/lib/hello']);
});

test('a file each boot writes anew is the plugin\'s when it changes during the install, unless Volumio\'s installs change it too', () => {
  const baseline = {
    ...empty, changes: parseDiff('C /etc\nC /etc/ssh\nA /etc/ssh/ssh_host_rsa_key\nC /data\nA /data/state.json'),
    hashes: { '/etc/ssh/ssh_host_rsa_key': null, '/data/state.json': null }, untouchedByInstall: ['/etc/ssh/ssh_host_rsa_key'],
  };
  const run = (key, state) => ({
    ...empty, changes: baseline.changes,
    hashesBefore: { '/etc/ssh/ssh_host_rsa_key': 'k1', '/data/state.json': 's1' },
    hashes: { '/etc/ssh/ssh_host_rsa_key': key, '/data/state.json': state },
  });
  assert.deepEqual(rules(g4(manifest, run('k2', 's2'), { baseline })), ['G4.write adds /etc/ssh/ssh_host_rsa_key']);
  assert.deepEqual(rules(g4(manifest, run('k1', 's2'), { baseline })), []);
  assert.deepEqual(rules(g4(manifest, run(undefined, 's1'), { baseline })), ['G4.write adds /etc/ssh/ssh_host_rsa_key']);
  const lateBoot = { ...run('k2', 's2'), hashesBefore: { '/data/state.json': 's1' } };
  assert.deepEqual(rules(g4(manifest, lateBoot, { baseline })), []);
});

test('account files are judged by their entries, not by the file', () => {
  const changes = parseDiff('C /etc\nC /etc/passwd\nC /etc/passwd-\nC /etc/shadow\nC /etc/group\nA /etc/.pwd.lock');
  const accounts = [
    { file: '/etc/passwd', added: [{ name: 'mpd2', id: 999, shell: '/usr/sbin/nologin' }], changed: ['root'], removed: [] },
    { file: '/etc/shadow', added: [{ name: 'mpd2' }], changed: [], removed: [] },
    { file: '/etc/group', added: [], changed: ['gpio'], removed: ['games'] },
  ];
  assert.deepEqual(rules(g4(manifest, { ...empty, changes, accounts, packages: ['jq'], packageFiles: ['/usr/bin/jq'] })), [
    'G4.write changes root in /etc/passwd', 'G4.write changes gpio in /etc/group', 'G4.write removes games from /etc/group',
  ]);
  assert.deepEqual(rules(g4(manifest, { ...empty, changes, accounts })), [
    'G4.write adds mpd2 (uid 999, shell /usr/sbin/nologin) to /etc/passwd', 'G4.write changes root in /etc/passwd', 'G4.write adds mpd2 to /etc/shadow',
    'G4.write changes gpio in /etc/group', 'G4.write removes games from /etc/group',
  ]);
  const declared = { ...manifest, system: { writes: ['/etc/passwd', '/etc/group'] } };
  assert.deepEqual(rules(g4(declared, { ...empty, changes, accounts, packageFiles: ['/usr/bin/jq'] })), []);
});

test('while dpkg runs, only an account in the system range (100 to 999) is the package\'s', () => {
  const changes = parseDiff('C /etc\nC /etc/passwd\nC /etc/shadow\nC /etc/group\nC /etc/gshadow');
  const accounts = [
    { file: '/etc/passwd', changed: [], removed: [], added: [
      { name: 'messagebus', id: 100, shell: '/usr/sbin/nologin' }, { name: 'avahi', id: 999, shell: '/usr/sbin/nologin' },
      { name: 'toor', id: 0, shell: '/bin/bash' }, { name: 'guest', id: 1000, shell: '/bin/bash' },
    ] },
    { file: '/etc/shadow', changed: [], removed: [], added: ['messagebus', 'avahi', 'toor', 'guest'].map((name) => ({ name })) },
    { file: '/etc/group', changed: [], removed: [], added: [{ name: 'avahi', id: 999 }, { name: 'wheel2', id: 1001 }] },
    { file: '/etc/gshadow', changed: [], removed: [], added: [{ name: 'avahi' }, { name: 'wheel2' }] },
  ];
  assert.deepEqual(rules(g4(manifest, { ...empty, changes, accounts, packages: ['jq'], packageFiles: ['/usr/bin/jq'] })), [
    'G4.write adds toor (uid 0, shell /bin/bash) to /etc/passwd', 'G4.write adds guest (uid 1000, shell /bin/bash) to /etc/passwd',
    'G4.write adds toor to /etc/shadow', 'G4.write adds guest to /etc/shadow',
    'G4.write adds wheel2 (gid 1001) to /etc/group', 'G4.write adds wheel2 to /etc/gshadow',
  ]);
});

test('an alternative is the package\'s only in auto mode and pointing into a package of the run', () => {
  const run = {
    ...empty, packages: ['vim'], packageFiles: ['/usr/bin/vim.basic'],
    changes: parseDiff('C /etc/alternatives\nA /etc/alternatives/vi\nC /etc/alternatives/editor\nC /usr/bin\nA /usr/bin/vi\nC /usr/bin/sudo'),
    alternatives: [{ name: 'vi', target: '/usr/bin/vim.basic', manual: false }, { name: 'editor', target: '/usr/bin/vim.basic', manual: true }],
    alternativeLinks: [{ link: '/usr/bin/vi', name: 'vi' }, { link: '/usr/bin/sudo', name: 'editor' }],
  };
  assert.deepEqual(rules(g4({ ...manifest, system: { apt: ['vim'] } }, run)), [
    'G4.write changes the alternative editor to /usr/bin/vim.basic', 'G4.write changes /usr/bin/sudo',
  ]);
});

test('every systemd unit type counts, and a unit that ships is changed only by a declared path', () => {
  const run = {
    ...empty, shippedUnits: ['default.target', 'multi-user.target', 'cron.service', 'getty@.service'],
    changes: parseDiff(['C /etc/systemd/system', 'A /etc/systemd/system/data.mount', 'A /etc/systemd/system/watch.path',
      'C /etc/systemd/system/default.target', 'D /etc/systemd/system/multi-user.target.wants', 'A /etc/systemd/system/cron.service.d',
      'A /etc/systemd/system/cron.service.d/override.conf', 'A /etc/systemd/system/getty@tty2.service', 'A /etc/systemd/system/notes.txt'].join('\n')),
  };
  const services = { ...manifest, system: { services: ['cron.service', 'watch.path'] } };
  assert.deepEqual(rules(g4(services, run)), [
    'G4.service adds or changes the systemd unit data.mount',
    'G4.write changes /etc/systemd/system/default.target, which belongs to default.target, a unit that ships in the image',
    'G4.write deletes /etc/systemd/system/multi-user.target.wants',
    'G4.write adds /etc/systemd/system/cron.service.d, which belongs to cron.service, a unit that ships in the image',
    'G4.write adds /etc/systemd/system/getty@tty2.service, which belongs to getty@tty2.service, a unit that ships in the image',
    'G4.write adds /etc/systemd/system/notes.txt',
  ]);
  const writes = { ...services, system: { ...services.system, writes: ['/etc/systemd/system/cron.service.d/override.conf'] } };
  assert.ok(!rules(g4(writes, run)).some((r) => r.includes('cron.service')));
});

test('dependencies apt marks automatic belong to the package that pulled them in', () => {
  const run = { ...empty, packages: ['jq', 'libjq1', 'libonig5'], autoPackages: ['libjq1', 'libonig5'] };
  assert.deepEqual(g4(manifest, run), []);
  assert.deepEqual(rules(g4({ ...manifest, system: {} }, run)), ['G4.apt installs the package jq']);
});

test('what a package\'s scripts write while dpkg runs is the package\'s', () => {
  const changes = parseDiff('C /etc\nC /etc/nsswitch.conf\nC /etc/rc2.d\nA /etc/rc2.d/S01dbus\nC /etc/pam.d\nC /etc/pam.d/common-auth\nA /etc/later');
  const dpkgWritten = ['/etc/nsswitch.conf', '/etc/rc2.d/S01dbus', '/etc/pam.d/common-auth'];
  assert.deepEqual(rules(g4(manifest, { ...empty, changes, dpkgWritten, packages: ['jq'], packageFiles: ['/usr/bin/jq'] })), ['G4.write adds /etc/later']);
  assert.deepEqual(rules(g4(manifest, { ...empty, changes, dpkgWritten })).length, 4);
});

test('package files count under /usr whichever path dpkg lists them by, and their units are the package\'s', () => {
  const run = {
    changes: parseDiff(['C /usr', 'C /usr/bin', 'A /usr/bin/bzip2', 'C /usr/lib/systemd/system', 'A /usr/lib/systemd/system/lircd.service',
      'C /etc/systemd/system/multi-user.target.wants', 'A /etc/systemd/system/multi-user.target.wants/lircd.service'].join('\n')),
    packages: ['jq'], packageFiles: ['/bin/bzip2', '/lib/systemd/system/lircd.service'], hosts: [], shippedUnits: ['multi-user.target'],
  };
  assert.deepEqual(g4(manifest, run), []);
});

test('/etc/asound.conf is Volumio\'s write for a plugin with the aampp permission', () => {
  const run = { ...empty, changes: parseDiff('C /etc\nC /etc/asound.conf') };
  assert.deepEqual(g4({ ...manifest, permissions: ['aampp'] }, run), []);
  assert.deepEqual(rules(g4(manifest, run)), ['G4.write changes /etc/asound.conf']);
});

test('plugins.json may change only in the plugin\'s own entry', () => {
  const run = { ...empty, changes: parseDiff('C /data/configuration/plugins.json'), pluginsJson: ['user_interface.hello', 'music_service.mpd', 'audio_interface.x'] };
  const baseline = { ...empty, pluginsJson: ['system_controller.hello_volumio', 'audio_interface.x'] };
  assert.deepEqual(rules(g4(manifest, run, { baseline })), ['G4.write changes the entry of music_service.mpd in /data/configuration/plugins.json']);
});

test('the updater, tool caches, Volumio\'s own hosts and apt\'s archives are not the plugin; /var/tmp is', () => {
  const run = {
    ...empty,
    changes: parseDiff('A /data/updatesHistoryFile\nC /var/lib/mpd/tag_cache\nA /root/.npm\nA /root/.npm/_cacache\nA /root/.config\nA /root/.config/configstore\nA /root/.config/configstore/x.json\nA /var/tmp/x'),
    hosts: ['updater2.volumio.org', 'prod.vlmapi.io', 'archive.raspbian.org', 'registry.npmjs.org'],
  };
  assert.deepEqual(rules(g4(manifest, run)), ['G4.write adds /var/tmp/x', 'G4.network contacts registry.npmjs.org']);
});

test('the private /var/tmp folders systemd makes for a unit are not the plugin\'s', () => {
  const folder = '/var/tmp/systemd-private-9a3e6e8dfb214921a7f3c54e57fd76df-bluealsa.service-uMzmDf';
  const run = { ...empty, changes: parseDiff(`C /var/tmp\nA ${folder}\nA ${folder}/tmp\nA /var/tmp/systemd-private-x`) };
  assert.deepEqual(rules(g4(manifest, run)), ['G4.write adds /var/tmp/systemd-private-x']);
});

test('pluginsJsonChanges lists the entries added, changed or removed', () => {
  const before = { music_service: { mpd: { enabled: { value: true } }, gone: {} }, user_interface: {} };
  const after = { music_service: { mpd: { enabled: { value: false } } }, user_interface: { hello: { enabled: { value: true } } } };
  assert.deepEqual(pluginsJsonChanges(before, after).sort(), ['music_service.gone', 'music_service.mpd', 'user_interface.hello']);
});

test('accountChanges compares entries by their first field', () => {
  const before = 'root:x:0:0::/root:/bin/bash\ngames:x:5:60::/usr/games:/usr/sbin/nologin\nvolumio:x:1000:1000::/home/volumio:/bin/bash\n';
  const after = 'root:x:0:0::/root:/bin/sh\nvolumio:x:1000:1000::/home/volumio:/bin/bash\nmpd2:x:999:999::/nonexistent:/usr/sbin/nologin\n';
  assert.deepEqual(accountChanges('/etc/passwd', before, after),
    { file: '/etc/passwd', added: [{ name: 'mpd2', id: 999, shell: '/usr/sbin/nologin' }], changed: ['root'], removed: ['games'] });
  assert.deepEqual(accountChanges('/etc/group', 'gpio:x:997:\n', 'gpio:x:997:\nmpd2:x:999:\n').added, [{ name: 'mpd2', id: 999 }]);
  assert.deepEqual(accountChanges('/etc/shadow', '', 'mpd2:!:20000::::::\n').added, [{ name: 'mpd2' }]);
});

test('the sandbox\'s dpkg hook is not the plugin\'s', () => {
  assert.deepEqual(g4(manifest, { ...empty, changes: parseDiff(`C /etc\nC /etc/dpkg\nC /etc/dpkg/dpkg.cfg.d\nA ${DPKG_HOOK}`) }), []);
});

test('uninstall must take away the files and units the install added; packages stay', () => {
  const run = {
    ...empty, packages: ['jq', 'libjq1'], autoPackages: ['libjq1'], packageFiles: ['/usr/bin/jq'],
    changes: parseDiff(['C /opt', 'A /opt/x', 'A /opt/x/a', 'C /boot', 'C /boot/config.txt', 'C /usr/bin', 'A /usr/bin/jq',
      'C /etc/systemd/system', 'A /etc/systemd/system/x.service', 'A /data/plugins/user_interface/hello/index.js', 'C /etc/passwd'].join('\n')),
  };
  const after = {
    changes: parseDiff('C /opt\nA /opt/x\nA /opt/x/a\nC /etc/systemd/system\nA /etc/systemd/system/x.service\nC /usr/bin\nA /usr/bin/jq\nC /etc/passwd'),
  };
  assert.deepEqual(rules(g4Uninstall(manifest, run, after)), [
    'G4.uninstall leaves /etc/systemd/system/x.service', 'G4.uninstall leaves /opt/x',
  ]);
  assert.deepEqual(rules(g4Uninstall(manifest, run, { ...after, error: 'timed out' })), ['G4.uninstall Volumio could not uninstall it: timed out']);
  assert.deepEqual(g4Uninstall(manifest, run, { changes: [] }), []);
});

test('uninstall findings come in path order, whatever order docker diff lists the changes in', () => {
  const lines = ['A /etc/sudoers.d/x', 'A /etc/systemd/system/x.service'];
  const judge = (order) => {
    const changes = parseDiff(order.join('\n'));
    return rules(g4Uninstall(manifest, { ...empty, changes }, { changes }));
  };
  assert.deepEqual(judge([...lines].reverse()), judge(lines));
});

test('an uninstall may leave what the plugin added to the user\'s storage, /data/INTERNAL', () => {
  const changes = parseDiff('C /data\nC /data/INTERNAL\nA /data/INTERNAL/NowPlayingPlugin\nA /data/INTERNAL/NowPlayingPlugin/Fonts\nA /data/now_playing_cache');
  const declared = { ...manifest, system: { ...manifest.system, writes: ['/data/INTERNAL/NowPlayingPlugin', '/data/now_playing_cache'] } };
  assert.deepEqual(g4(declared, { ...empty, changes }), []);
  assert.deepEqual(rules(g4Uninstall(declared, { ...empty, changes }, { changes })), ['G4.uninstall leaves /data/now_playing_cache']);
});

test('the category folders Volumio keeps after an uninstall are not the plugin\'s', () => {
  const run = { ...empty, changes: parseDiff('C /data\nA /data/plugins/user_interface\nA /data/plugins/user_interface/hello\nA /data/configuration/user_interface\nA /data/configuration/user_interface/hello') };
  const after = { changes: parseDiff('C /data\nA /data/plugins/user_interface\nA /data/configuration/user_interface') };
  assert.deepEqual(g4Uninstall(manifest, run, after), []);
});

test('the system clock, the x86 kiosk and its web UI are Volumio\'s, not the plugin\'s', () => {
  const run = {
    ...empty, changes: parseDiff('A /data/volumiokiosk\nA /data/volumiokiosk/Default\nA /data/volumiokiosk/Default/Cookies'),
    hosts: ['0.debian.pool.ntp.org', '3.debian.pool.ntp.org', 'vbstats.vercel.app', 'public.profitwell.com', 'mix.volumio.org', 'evil.pool.ntp.org.example'],
  };
  assert.deepEqual(rules(g4(manifest, run)), ['G4.network contacts evil.pool.ntp.org.example']);
});

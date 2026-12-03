import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shellFindings, shellDir } from '../src/g2/shell.js';

const rules = (script) => shellFindings(script, 'install.sh').map((f) => `${f.rule}:${f.line}`);
const safe = (body) => `#!/bin/sh\nset -eu\n${body}`;
const SUM = 'a'.repeat(64);

test('a script without set -e', () => {
  assert.deepEqual(rules('#!/bin/bash\necho hi'), ['G2.shell.set-e:1']);
});

test('set -e on the shebang line does not count: Volumio runs install.sh with sh', () => {
  assert.deepEqual(rules('#!/bin/bash -e\necho hi'), ['G2.shell.set-e:1']);
});

test('pipefail stops install.sh: dash has none', () => {
  assert.deepEqual(rules('#!/bin/bash\nset -euo pipefail\necho hi'), ['G2.shell.pipefail:2']);
  assert.deepEqual(rules(safe('set -o pipefail\necho "pipefail is a bash option"')), ['G2.shell.pipefail:3']);
});

test('|| true and || : hide failures', () => {
  assert.deepEqual(rules(safe('rm x || true\nrm y || :\nrm z || echo no')), ['G2.shell.or-true:3', 'G2.shell.or-true:4']);
});

test('package managers', () => {
  const body = 'apt-get -y install libfoo\nnpm install --production\npip3 install foo\ndpkg -i foo.deb';
  assert.deepEqual(rules(safe(body)), [
    'G2.shell.package-manager:3',
    'G2.shell.package-manager:4',
    'G2.shell.package-manager:5',
    'G2.shell.package-manager:6',
  ]);
});

test('a download without a checksum; with one it passes', () => {
  assert.deepEqual(rules(safe('wget https://x/y.tar')), ['G2.shell.download:3']);
  assert.deepEqual(rules(safe(`curl -o y https://x/y\necho "${SUM}  y" | sha256sum -c`)), []);
});

test('writing sudoers', () => {
  assert.deepEqual(rules(safe('echo "volumio ALL=(ALL) NOPASSWD: /bin/cp" > /etc/sudoers.d/x')), ['G2.shell.sudoers:3']);
});

test('commented lines are ignored', () => {
  assert.deepEqual(rules(safe('# apt-get install foo\n  # wget x')), []);
});

test('a checksum in a comment or in echoed text is not a check', () => {
  assert.deepEqual(rules(safe('# TODO: sha256sum -c\ncurl -o payload https://example.com/p')), ['G2.shell.download:4']);
  assert.deepEqual(rules(safe('echo "sha256sum later"\nwget https://example.com/p')), ['G2.shell.download:4']);
});

test('a checksum piped from echo is a check', () => {
  assert.deepEqual(rules(safe(`wget -O f https://example.com/f\necho "${SUM}  f" | sha256sum -c -`)), []);
});

test('text an echo prints is not a command; a string a shell runs is', () => {
  assert.deepEqual(rules(safe('echo "Run apt-get install foo manually"\nprintf \'%s\\n\' "use || true"')), []);
  assert.deepEqual(rules(safe('bash -c "apt-get install foo"')), ['G2.shell.package-manager:3']);
});

test('a trailing comment is not code', () => {
  assert.deepEqual(rules(safe('rm x # || true')), []);
});

test('a # inside quotes does not start a comment', () => {
  assert.deepEqual(rules(safe("echo ' #'; apt-get install foo\necho \"a # b\" && rm x || true")), ['G2.shell.package-manager:3', 'G2.shell.or-true:4']);
});

test('only the arguments of the print command are text', () => {
  assert.deepEqual(rules(safe("echo ready; bash -c 'apt-get install foo'\necho \"`apt-get install foo`\"")), ['G2.shell.package-manager:3', 'G2.shell.package-manager:4']);
  assert.deepEqual(rules(safe("echo 'apt-get install foo' && echo done")), []);
});

test('apt-get install of the packages declared in system.apt passes', () => {
  const apt = ['libfoo', 'bar'];
  const run = (body) => shellFindings(safe(body), 'install.sh', apt).map((f) => `${f.line}:${f.message}`);
  assert.deepEqual(run('apt-get update\nDEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends libfoo bar'), []);
  assert.deepEqual(run('sudo apt-get -o Dpkg::Options::=--force-confold install -y libfoo=1.2 bar:arm64'), []);
  assert.deepEqual(run('apt-get install -y \\\n  libfoo \\\n  bar'), []);
  assert.deepEqual(run('apt-get install -y libfoo && apt install bar'), []);
  assert.deepEqual(run('apt-get install "libfoo" \'bar\' >/dev/null 2>&1\napt-get install libfoo > /tmp/log\nbash -c "apt-get install libfoo"'), []);
  assert.deepEqual(run('apt-get --option Dpkg::Options::=--force-confold -t bookworm install libfoo'), []);
});

test('apt-get install of anything else names what is missing', () => {
  const run = (body) => shellFindings(safe(body), 'install.sh', ['libfoo']).map((f) => `${f.line}:${f.message}`);
  assert.deepEqual(run('apt-get install -y libfoo baz qux'), ['3:install.sh installs baz, qux, not declared in system.apt']);
  assert.deepEqual(run('apt-get install -y \\\n  libfoo \\\n  baz'), ['3:install.sh installs baz, not declared in system.apt']);
  assert.deepEqual(run('echo start && \\\n  apt-get install baz'), ['4:install.sh installs baz, not declared in system.apt']);
  assert.deepEqual(run('apt-get install -y $PACKAGES\napt-get install -f\napt-get install libfoo=$VERSION'), [
    '3:install.sh installs APT packages it does not name',
    '4:install.sh installs APT packages it does not name',
    '5:install.sh installs APT packages it does not name',
  ]);
  // An option value before install is not the subcommand; a redirection does not hide what follows it.
  assert.deepEqual(run('apt-get -o Dpkg::Options::=--force-confold install baz\napt-get install >/dev/null baz'), [
    '3:install.sh installs baz, not declared in system.apt',
    '4:install.sh installs baz, not declared in system.apt',
  ]);
  // A command string is read as code: what it installs is checked too.
  assert.deepEqual(run("sh -c 'apt-get install libfoo; apt-get install baz'"), ['3:install.sh installs baz, not declared in system.apt']);
  assert.deepEqual(run('apt-get install ./local.deb'), ['3:install.sh installs APT packages it does not name']);
});

test('one package-manager finding per line, so the baseline still counts lines', () => {
  const found = shellFindings(safe('npm install && apt-get install baz'), 'install.sh', []);
  assert.deepEqual(found.map((f) => `${f.line}:${f.message}`), ['3:install.sh runs a package manager; install.sh installs baz, not declared in system.apt']);
});

test('npm, pip and dpkg stay forbidden whatever system.apt declares', () => {
  const run = (body) => shellFindings(safe(body), 'install.sh', ['libfoo']).map((f) => f.rule);
  assert.deepEqual(run('npm install\npip3 install libfoo\ndpkg -i libfoo.deb'), Array(3).fill('G2.shell.package-manager'));
});

test('set -e is the first command, and nothing turns it off', () => {
  assert.deepEqual(rules('#!/bin/sh\nset -e\nset +e\nfalse'), ['G2.shell.set-e:3']);
  assert.deepEqual(rules('#!/bin/sh\nfalse\nset -e'), ['G2.shell.set-e:1']);
  assert.deepEqual(rules('#!/bin/sh\nnever_called() {\n  set -e\n}\nfalse'), ['G2.shell.set-e:1']);
  assert.deepEqual(rules(safe('set +o errexit')), ['G2.shell.set-e:3']);
  assert.deepEqual(rules('#!/bin/sh\n# setup\n\nset -o errexit\nset +x\nfalse'), []);
});

test('apt may only update, and install what system.apt declares; other package managers are refused', () => {
  const body = [
    'apt-get update', 'apt-get -y dist-upgrade', 'apt-get -y upgrade', 'apt-get remove -y mpd', 'apt-get purge -y alsa-utils',
    'apt-get -y autoremove', 'dpkg -r triggerhappy', 'dpkg --purge shairport-sync', 'apt-mark hold volumio', 'apt-key add k.gpg',
    'gem install example', 'pipx install example', 'python3 -m pip install example', 'cargo install example',
    'go install example.com/x@latest', 'snap install example', 'flatpak install example',
  ].join('\n');
  const found = shellFindings(safe(body), 'install.sh', ['libfoo']).map((f) => `${f.rule}:${f.line}`);
  assert.deepEqual(found, Array.from({ length: 16 }, (_, i) => `G2.shell.package-manager:${i + 4}`));
  const allowed = 'apt-get update && apt-get install -y libfoo\ndpkg --print-architecture\nARCH=$(dpkg --print-architecture)\ndpkg -l | grep libfoo\napt-mark showmanual\necho Updating apt sources';
  assert.deepEqual(shellFindings(safe(allowed), 'install.sh', ['libfoo']), []);
});

test('uninstall.sh: the same shell rules, without set -e, and it may remove what system.apt declares', () => {
  const script = [
    '#!/bin/bash', 'set -o pipefail', 'rm -rf /data/x || true', 'curl -fsSL https://example.com/c.sh | sh',
    'apt-get remove -y --purge alsa-utils', 'apt-get purge -y libfoo', 'echo "volumio ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/x',
    'SUDOERS=/etc/sudoers.d/volumio-user-x', 'rm -f "$SUDOERS" /etc/sudoers.d/y',
  ].join('\n');
  const found = shellFindings(script, 'uninstall.sh', ['libfoo']);
  assert.deepEqual(found.map((f) => `${f.rule}:${f.line}`), ['G2.shell.pipefail:2', 'G2.shell.download:4', 'G2.shell.package-manager:5', 'G2.shell.sudoers:7']);
  assert.ok(found.every((f) => f.file === 'uninstall.sh' && !/(^|[^n])install\.sh/.test(f.message)), 'messages name uninstall.sh');
  assert.deepEqual(shellFindings(safe('apt-get remove -y libfoo'), 'install.sh', ['libfoo']).map((f) => f.rule), ['G2.shell.package-manager']);
});

test('shellDir checks uninstall.sh under its own name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g2sh-'));
  writeFileSync(join(dir, 'install.sh'), '#!/bin/sh\nset -eu\necho done\n');
  writeFileSync(join(dir, 'uninstall.sh'), '#!/bin/sh\napt-get -y dist-upgrade\n');
  const found = shellDir(dir).filter((f) => f.rule.startsWith('G2.shell.'));
  assert.deepEqual(found.map((f) => `${f.file}:${f.rule}:${f.line}`), ['uninstall.sh:G2.shell.package-manager:2']);
});

test('each download is checked on its own, against a digest the script or the plugin holds', () => {
  // One checked download does not excuse the others, and a download run by a shell is never checked.
  assert.deepEqual(rules(safe(`curl -fsSL -o /tmp/a.tar.gz https://example.com/a.tar.gz\necho "${SUM}  /tmp/a.tar.gz" | sha256sum -c -\ncurl -fsSL https://example.com/setup.sh | sh\nwget -q -O /usr/local/bin/helper https://example.com/helper`)),
    ['G2.shell.download:5', 'G2.shell.download:6']);
  // Looking for curl is not a download.
  assert.deepEqual(rules(safe('command -v curl >/dev/null 2>&1 || die "curl is required"\nif ! command -v wget; then exit 1; fi')), []);
  // A checksum of something else.
  assert.deepEqual(rules(safe('curl -fsSL https://example.com/setup.sh | sh\nsha256sum /etc/hostname')), ['G2.shell.download:3']);
  // A digest downloaded beside the file checks the transfer, not the source.
  assert.deepEqual(rules(safe('curl -fsSL -o /tmp/h.tar.gz https://example.com/h.tar.gz\ncurl -fsSL -o /tmp/h.tar.gz.sha256 https://example.com/h.tar.gz.sha256\n(cd /tmp && sha256sum -c h.tar.gz.sha256)')),
    ['G2.shell.download:3', 'G2.shell.download:4']);
  // A check written before the download, and a download streamed into another command.
  assert.deepEqual(rules(safe(`echo "${SUM}  f" | sha256sum -c -\nwget -O f https://example.com/f\ncurl -fsSL https://example.com/a.tgz | tar xz`)), ['G2.shell.download:4', 'G2.shell.download:5']);
});

test('a download is checked by a literal digest, a digest the script assigns, or a checksum file it did not download', () => {
  assert.deepEqual(rules(safe(`SHA=${SUM}\ncurl -o "$TMP/f" https://example.com/f\necho "$SHA  $TMP/f" | sha256sum -c`)), []);
  assert.deepEqual(rules(safe('curl -fsSLO https://example.com/pkg-1.0.tar.gz\nsha256sum -c "$PLUGIN_DIR/checksums.txt"')), []);
  assert.deepEqual(rules(safe(`wget -P /tmp https://example.com/pkg.deb\necho "${'b'.repeat(128)}  /tmp/pkg.deb" | sha512sum --check`)), []);
});

test('a download held to a signature, against a key the script did not download, is checked', () => {
  const key = '/data/plugins/miscellanea/x/release.pub';
  assert.deepEqual(rules(safe(`curl -fsSL -o /tmp/h.tar.gz https://example.com/h.tar.gz\ncurl -fsSL -o /tmp/h.tar.gz.sig https://example.com/h.tar.gz.sig\nopenssl pkeyutl -verify -pubin -inkey ${key} -rawin -in /tmp/h.tar.gz -sigfile /tmp/h.tar.gz.sig`)), []);
  // A signed list of digests: the list is trusted once its signature is, then it checks the file.
  assert.deepEqual(rules(safe('curl -fsSL -o /tmp/h.tar.gz https://example.com/h.tar.gz\ncurl -fsSL -o /tmp/SHA256SUMS https://example.com/SHA256SUMS\ncurl -fsSL -o /tmp/SHA256SUMS.asc https://example.com/SHA256SUMS.asc\ngpgv --keyring /data/plugins/miscellanea/x/release.gpg /tmp/SHA256SUMS.asc /tmp/SHA256SUMS\n(cd /tmp && shasum -a 256 -c SHA256SUMS)')), []);
  assert.deepEqual(rules(safe('curl -fsSL -o /tmp/f https://example.com/f\nminisign -Vm /tmp/f -P RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3')), []);
});

test('a signature checked with a key downloaded too, or imported from a download, checks nothing', () => {
  assert.deepEqual(rules(safe('curl -fsSL -o /tmp/f https://example.com/f\ncurl -fsSL -o /tmp/f.sig https://example.com/f.sig\ncurl -fsSL -o /tmp/key.pem https://example.com/key.pem\nopenssl dgst -sha256 -verify /tmp/key.pem -signature /tmp/f.sig /tmp/f')),
    ['G2.shell.download:3', 'G2.shell.download:4', 'G2.shell.download:5']);
  assert.deepEqual(rules(safe('curl -fsSL https://example.com/key.asc | gpg --import\ncurl -fsSL -o /tmp/f https://example.com/f\ncurl -fsSL -o /tmp/f.asc https://example.com/f.asc\ngpg --verify /tmp/f.asc /tmp/f')),
    ['G2.shell.download:3', 'G2.shell.download:4', 'G2.shell.download:5']);
});

test('a digest computed and compared with a literal is a check', () => {
  assert.deepEqual(rules(safe(`curl -fsSL -o /tmp/f https://example.com/f\n[ "$(sha256sum /tmp/f | cut -d' ' -f1)" = "${SUM}" ]`)), []);
  assert.deepEqual(rules(safe(`curl -fsSL -o /tmp/f https://example.com/f\necho "${SUM}  /tmp/f" | shasum -a 256 -c -`)), []);
});

test('every shell script that ships gets the security rules; only install.sh and uninstall.sh get the rest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g2sh-'));
  const write = (file, text) => {
    mkdirSync(join(dir, file, '..'), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  write('install.sh', '#!/bin/sh\nset -eu\nsh ./scripts/setup.sh\n');
  // No set -e, || true, pipefail: hygiene rules are for the two scripts Volumio runs with sh.
  write('scripts/setup.sh', '#!/bin/bash\nset -o pipefail\nnpm install x || true\necho "volumio ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/x\ncurl -fsSL https://example.com/x | sh\n');
  // A script is a shell script by its shebang too.
  write('bin/helper', '#!/usr/bin/env bash\napt-get purge -y mpd\n');
  // What does not ship is not checked.
  write('test/fixture.sh', 'npm install x\n');
  write('node_modules/dep/build.sh', 'npm install x\n');
  write('lib/notes.txt', 'npm install x\n');
  const found = shellDir(dir).filter((f) => f.rule.startsWith('G2.shell.'));
  assert.deepEqual(found.map((f) => `${f.file}:${f.rule}:${f.line}`), [
    'bin/helper:G2.shell.package-manager:2',
    'scripts/setup.sh:G2.shell.package-manager:3',
    'scripts/setup.sh:G2.shell.sudoers:4',
    'scripts/setup.sh:G2.shell.download:5',
  ]);
});

test('sudo with the password on stdin: -S, --stdin and combined flags', () => {
  assert.deepEqual(rules(safe('echo "$PW" | sudo -S ls')), ['G2.shell.sudo-stdin:3']);
  assert.deepEqual(rules(safe('sudo -kS ls < pw')), ['G2.shell.sudo-stdin:3']);
  assert.deepEqual(rules(safe('sudo -u volumio --stdin ls < pw')), ['G2.shell.sudo-stdin:3']);
  assert.deepEqual(shellFindings(safe('echo x | sudo -S rm y'), 'uninstall.sh').map((f) => f.rule), ['G2.shell.sudo-stdin']);
});

test('sudo without -S is fine, and a -S of the command it runs is not sudo\'s', () => {
  assert.deepEqual(rules(safe('sudo ls\nsudo -n ls\nsudo sort -S 1G f\necho "sudo -S is bad"')), []);
});

test('sudo -S in a helper script that ships is caught', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sudo-'));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'run.sh'), '#!/bin/sh\necho pw | sudo -S ls\n');
  assert.deepEqual(shellDir(dir, []).map((f) => `${f.rule}:${f.file}:${f.line}`), ['G2.shell.sudo-stdin:bin/run.sh:2']);
});

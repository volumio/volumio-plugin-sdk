import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { archOf, declaredArches, elfArch, nativeFindings, packagePlugin, preparePackage, sealPackage } from '../src/package.js';
import { check } from '../src/check.js';

const elf = (machine) => {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(0x7f454c46, 0);
  b.writeUInt16LE(machine, 18);
  return b;
};

const tree = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'vpk-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), Buffer.isBuffer(content) || typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
};

const manifest = {
  id: 'example_plugin',
  version: '1.2.3',
  type: 'music_service',
  function: 'radio-paradise',
  title: 'Example',
  description: 'Example plugin',
  engines: { volumio: '>=4.0.0 <5.0.0', api: '1' },
  arch: ['armhf', 'amd64'],
  permissions: [],
  license: 'MIT',
  changelog: 'Adds a setting',
};
const plugin = (extra = {}) => tree({
  'volumio-plugin.json': manifest,
  'package.json': { name: 'example_plugin', version: '1.2.3', main: 'index.js', author: 'Ann' },
  'index.js': 'module.exports = function () {};',
  'README.md': '# Example',
  LICENSE: 'MIT',
  'i18n/strings_en.json': '{}',
  'test/index.test.js': 'nothing',
  '.git/HEAD': 'ref',
  ...extra,
});
const options = (out) => ({ out, arch: 'amd64', epoch: 1700000000, meta: { commit: 'abc' } });

test('maps Node architectures to Volumio ones', () => {
  assert.deepEqual(['arm', 'x64', 'arm64'].map(archOf), ['armhf', 'amd64', 'arm64']);
  assert.throws(() => archOf('ia32'), /ia32/);
});

test('lists the architectures a plugin declares, with or without volumio-plugin.json', () => {
  assert.deepEqual(declaredArches(tree({ 'volumio-plugin.json': manifest })), manifest.arch);
  assert.deepEqual(declaredArches(tree({ 'package.json': { name: 'p', volumio_info: { architectures: ['armhf', 'amd64'] } } })), ['armhf', 'amd64']);
});

test('an unknown or missing architecture stops the build before it starts', () => {
  assert.throws(() => declaredArches(tree({ 'package.json': { name: 'p', volumio_info: { architectures: ['armhf', 'i386'] } } })), /i386/);
  assert.throws(() => declaredArches(tree({ 'package.json': { name: 'p', volumio_info: {} } })), /no architecture/);
  assert.throws(() => declaredArches(tree({ 'README.md': '' })), /package\.json/);
});

test('reads the architecture of an ELF binary', () => {
  assert.deepEqual([elf(40), elf(62), elf(183)].map(elfArch), ['armhf', 'amd64', 'arm64']);
  assert.equal(elfArch(Buffer.from('not elf at all, really')), undefined);
});

test('a native module built for another architecture fails G3', () => {
  const dir = tree({ 'node_modules/foo/build/Release/foo.node': elf(62) });
  assert.deepEqual(nativeFindings(dir, 'amd64'), []);
  assert.deepEqual(nativeFindings(dir, 'armhf').map((f) => `${f.severity} ${f.rule} ${f.file}`), [
    'error G3.native-arch node_modules/foo/build/Release/foo.node',
  ]);
});

test('G3 passes a package that ships a binary per platform when one is for the target', () => {
  const mz = Buffer.from('MZ windows binary, not ELF');
  const dir = tree({
    'node_modules/@iiot2k/gpiox/gpiox_arm32.node': elf(40),
    'node_modules/@iiot2k/gpiox/gpiox_arm64.node': elf(183),
    'node_modules/@serialport/bindings-cpp/prebuilds/linux-arm/node.napi.armv7.node': elf(40),
    'node_modules/@serialport/bindings-cpp/prebuilds/linux-x64/node.napi.glibc.node': elf(62),
    'node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/node.napi.node': mz,
  });
  assert.deepEqual(nativeFindings(dir, 'armhf'), []);
  assert.deepEqual(nativeFindings(dir, 'arm64').map((f) => f.file), [
    'node_modules/@serialport/bindings-cpp/prebuilds/linux-arm/node.napi.armv7.node',
    'node_modules/@serialport/bindings-cpp/prebuilds/linux-x64/node.napi.glibc.node',
    'node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/node.napi.node',
  ]);
});

test('G3 checks each package on its own, and build/ even when a prebuild matches', () => {
  const dir = tree({
    'node_modules/foo/build/Release/foo.node': elf(62),
    'node_modules/foo/prebuilds/linux-arm/foo.node': elf(40),
    'node_modules/foo/node_modules/bar/bar.node': elf(62),
    'node_modules/foo-node_modules/build/Release/baz.node': elf(62),
    'node_modules/foo-node_modules/build/Debug/baz.node': elf(40),
  });
  assert.deepEqual(nativeFindings(dir, 'armhf').map((f) => f.file), [
    'node_modules/foo/build/Release/foo.node',
    'node_modules/foo/node_modules/bar/bar.node',
    'node_modules/foo-node_modules/build/Release/baz.node',
  ]);
});

test('packages a plugin: zip at root, no tests or git, sha256 and provenance next to it', () => {
  const out = mkdtempSync(join(tmpdir(), 'vpk-out-'));
  const result = packagePlugin(plugin(), options(out));
  assert.equal(result.ok, true);
  assert.equal(result.zip, join(out, 'example_plugin-1.2.3-amd64.zip'));
  const list = spawnSync('unzip', ['-Z1', result.zip], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.deepEqual(list, ['LICENSE', 'README.md', 'i18n/strings_en.json', 'index.js', 'package.json', 'volumio-plugin.json']);
  assert.equal(readFileSync(`${result.zip}.sha256`, 'utf8'), `${result.sha256}  example_plugin-1.2.3-amd64.zip\n`);
  const provenance = JSON.parse(readFileSync(join(out, 'example_plugin-1.2.3-amd64.provenance.json'), 'utf8'));
  assert.equal(provenance.sha256, result.sha256);
  assert.equal(provenance.source.commit, 'abc');
  assert.deepEqual(provenance.gates, { errors: 0, warnings: 0, findings: [] });
  assert.deepEqual(provenance.binaries, []);
});

test('the provenance lists every binary that ships outside node_modules, with its sha256 and ELF architecture', () => {
  const wasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const src = plugin({
    'bin/decoder': elf(62),
    'lib/filter.wasm': wasm,
    'lib/node_modules/x/x.node': elf(62),
    'assets/notes.txt': 'plain text',
  });
  const { provenance } = packagePlugin(src, options(mkdtempSync(join(tmpdir(), 'vpk-out-'))));
  const digest = (b) => createHash('sha256').update(b).digest('hex');
  assert.deepEqual(provenance.binaries, [
    { file: 'bin/decoder', sha256: digest(elf(62)), arch: 'amd64' },
    { file: 'lib/filter.wasm', sha256: digest(wasm) },
  ]);
});

test('a zip leaves out the plugin\'s ELF files built for another architecture, and the provenance names them', () => {
  const src = plugin({
    'bin/armhf/tool': elf(40),
    'bin/amd64/tool': elf(62),
    'bin/arm64/tool': elf(183),
    'lib/i386.so': elf(3),
    'lib/node_modules/x/x.node': elf(40),
  });
  const result = packagePlugin(src, options(mkdtempSync(join(tmpdir(), 'vpk-out-'))));
  const list = spawnSync('unzip', ['-Z1', result.zip], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.deepEqual(list.filter((f) => f.startsWith('bin/') || f.startsWith('lib/')), ['bin/amd64/tool', 'lib/i386.so', 'lib/node_modules/x/x.node']);
  assert.deepEqual(result.provenance.dropped, [{ file: 'bin/arm64/tool', arch: 'arm64' }, { file: 'bin/armhf/tool', arch: 'armhf' }]);
  assert.ok(existsSync(join(src, 'bin/armhf/tool')), 'the source folder is left as it is');
});

test('without an architecture, the build targets this machine when the plugin declares it, else the first it declares', () => {
  const host = archOf(process.arch);
  const other = ['armhf', 'amd64'].find((a) => a !== host);
  const { arch, ...rest } = options(mkdtempSync(join(tmpdir(), 'vpk-out-')));
  const built = (arches) => packagePlugin(plugin({ 'volumio-plugin.json': { ...manifest, arch: arches } }), rest).provenance.arch;
  // An arm64 Mac is a host, never a target: it builds for the first architecture declared.
  if (host !== 'arm64') assert.equal(built([other, host]), host);
  assert.equal(built([other]), other);
});

test('what only the developer reads does not ship, nor an earlier package in the plugin folder', () => {
  const src = plugin({ 'AGENTS.md': '#', 'CLAUDE.md': '@AGENTS.md', 'VOLUMIO_API.md': '#', '.gitignore': 'node_modules/' });
  const out = join(src, 'dist-plugin');
  packagePlugin(src, options(out));
  const result = packagePlugin(src, options(out));
  const list = spawnSync('unzip', ['-Z1', result.zip], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.deepEqual(list, ['LICENSE', 'README.md', 'i18n/strings_en.json', 'index.js', 'package.json', 'volumio-plugin.json']);
});

test('the paths the manifest excludes do not ship, and neither check nor package reads them', () => {
  const src = plugin({
    'volumio-plugin.json': { ...manifest, exclude: ['docs', 'shots/main.png', 'design/'] },
    'docs/guide.md': '#', 'docs/deep/x.sh': 'curl https://example.com/x | sh', 'shots/main.png': 'png', 'shots/keep.png': 'png',
    'design/logo.svg': '<svg/>', 'docsx/kept.md': '#',
  });
  const result = packagePlugin(src, options(mkdtempSync(join(tmpdir(), 'vpk-out-'))));
  const list = spawnSync('unzip', ['-Z1', result.zip], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.deepEqual(list.filter((f) => /^(docs|shots|design)/.test(f)), ['docsx/kept.md', 'shots/keep.png']);
  assert.deepEqual(result.provenance.gates.findings.filter((f) => f.rule.startsWith('G2')), []);
  assert.deepEqual(check(src).findings.filter((f) => f.rule.startsWith('G2')), []);
});

test('package outside a git checkout dates the zip now and says it is not reproducible', () => {
  const out = mkdtempSync(join(tmpdir(), 'vpk-out-'));
  const { SOURCE_DATE_EPOCH, ...env } = process.env;
  const cli = fileURLToPath(new URL('../bin/volumio-plugin.js', import.meta.url));
  const run = spawnSync(process.execPath, [cli, 'package', plugin(), '--out', out], { encoding: 'utf8', env });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /not reproducible/);
});

test('an out folder relative to the working directory, as the CLI default dist-plugin', () => {
  const cwd = process.cwd();
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vpk-cwd-')));
  process.chdir(base);
  try {
    const result = packagePlugin(plugin(), options('dist-plugin'));
    assert.equal(result.zip, join(base, 'dist-plugin', 'example_plugin-1.2.3-amd64.zip'));
    assert.ok(existsSync(result.zip));
    assert.ok(existsSync(join(base, 'dist-plugin', 'example_plugin-1.2.3-amd64.provenance.json')));
  } finally {
    process.chdir(cwd);
  }
});

test('the same source and epoch give the same bytes', () => {
  const src = plugin();
  const a = packagePlugin(src, options(mkdtempSync(join(tmpdir(), 'vpk-a-'))));
  const b = packagePlugin(src, options(mkdtempSync(join(tmpdir(), 'vpk-b-'))));
  assert.equal(a.sha256, b.sha256);
});

test('a gate error in the built package makes the build fail, findings in the provenance', () => {
  const out = mkdtempSync(join(tmpdir(), 'vpk-out-'));
  const result = packagePlugin(plugin({ 'index.js': "process.on('uncaughtException', () => {});" }), options(out));
  assert.equal(result.ok, false);
  assert.deepEqual(result.provenance.gates.findings.map((f) => f.rule), ['G2.js.global-handler']);
});

test('the gates see the files the build writes', () => {
  const out = mkdtempSync(join(tmpdir(), 'vpk-out-'));
  const src = plugin({
    'package.json': { name: 'example_plugin', version: '1.2.3', main: 'index.js', scripts: { build: 'node gen.js' } },
    'gen.js': "require('fs').writeFileSync('client.pem', '-----BEGIN' + ' PRIVATE KEY-----\\n');",
  });
  const result = packagePlugin(src, options(out));
  assert.ok(result.provenance.gates.findings.some((f) => f.rule === 'G2.secret' && f.file === 'client.pem'));
});

test('a generated package.json carries the version the build leaves in the manifest', () => {
  const out = mkdtempSync(join(tmpdir(), 'vpk-out-'));
  const src = plugin({
    'package.json': { main: 'index.js', scripts: { build: 'node bump.js' } },
    'bump.js': "const f = 'volumio-plugin.json'; const m = JSON.parse(require('fs').readFileSync(f)); m.version = '1.2.4'; require('fs').writeFileSync(f, JSON.stringify(m));",
  });
  const result = packagePlugin(src, options(out));
  const shipped = JSON.parse(spawnSync('unzip', ['-p', result.zip, 'package.json'], { encoding: 'utf8' }).stdout);
  assert.equal(shipped.version, '1.2.4');
  assert.equal(result.provenance.version, '1.2.4');
});

test('a manifest without engines is a finding, not a crash', () => {
  const out = mkdtempSync(join(tmpdir(), 'vpk-out-'));
  const { engines, ...rest } = manifest;
  const result = packagePlugin(plugin({ 'volumio-plugin.json': rest, 'package.json': { main: 'index.js' } }), options(out));
  assert.equal(result.ok, false);
  assert.ok(result.provenance.gates.findings.some((f) => f.rule === 'G1.schema' && /engines/.test(f.message)));
});

test('package --report-only reports gate errors without failing, but a build that cannot run still fails', () => {
  const cli = (dir, ...flags) => spawnSync(process.execPath, [new URL('../bin/volumio-plugin.js', import.meta.url).pathname, 'package', dir, '--out', mkdtempSync(join(tmpdir(), 'vpk-out-')), ...flags],
    { encoding: 'utf8', env: { ...process.env, SOURCE_DATE_EPOCH: '1700000000' } });
  const badRange = plugin({ 'volumio-plugin.json': { ...manifest, id: 'new_plugin', engines: { ...manifest.engines, volumio: 'four' } } });

  const strict = cli(badRange);
  assert.equal(strict.status, 1);
  assert.match(strict.stdout, /G1\.engines/);
  const report = cli(badRange, '--report-only');
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /^✖ new_plugin: 1 error, no warnings\n[\s\S]*G1\.engines[\s\S]*\.zip\nsha256 [0-9a-f]{64}\n$/);

  const broken = plugin({ 'package.json': { name: 'example_plugin', version: '1.2.3', main: 'index.js', scripts: { build: 'exit 3' } } });
  const failed = cli(broken, '--report-only');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /npm run build failed/);
});

test('package --arch builds for a declared architecture other than this machine, and refuses one the plugin does not declare', () => {
  const out = mkdtempSync(join(tmpdir(), 'vpk-out-'));
  const cli = (dir, arch) => spawnSync(process.execPath, [new URL('../bin/volumio-plugin.js', import.meta.url).pathname, 'package', dir, '--out', out, '--arch', arch],
    { encoding: 'utf8', env: { ...process.env, SOURCE_DATE_EPOCH: '1700000000' } });
  const src = plugin({ 'bin/armhf/tool': elf(40), 'bin/amd64/tool': elf(62) });

  for (const arch of ['armhf', 'amd64']) {
    const built = cli(src, arch);
    assert.equal(built.status, 0, built.stderr);
    const zip = join(out, `example_plugin-1.2.3-${arch}.zip`);
    assert.match(built.stdout, new RegExp(`${zip}\\n`));
    const list = spawnSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).stdout.trim().split('\n');
    assert.deepEqual(list.filter((f) => f.startsWith('bin/')), [`bin/${arch}/tool`]);
  }

  const undeclared = cli(plugin({ 'volumio-plugin.json': { ...manifest, arch: ['armhf'] } }), 'amd64');
  assert.equal(undeclared.status, 1);
  assert.match(undeclared.stderr, /^The plugin declares armhf, not amd64\n/);
});

test('seal runs no code of the plugin and writes nothing outside the stage', () => {
  const src = plugin({ 'package.json': { name: 'example_plugin', version: '1.2.3', main: 'index.js', scripts: { build: 'touch built-by-plugin' } } });
  // A stage as a hostile build could leave it: package.json a link to a file outside.
  const stage = tree({ 'volumio-plugin.json': manifest, 'index.js': 'module.exports = function () {};', 'README.md': '# Example', LICENSE: 'MIT', 'i18n/strings_en.json': '{}' });
  const outside = join(tree({ 'victim.json': '{}' }), 'victim.json');
  symlinkSync(outside, join(stage, 'package.json'));
  sealPackage(src, stage, options(mkdtempSync(join(tmpdir(), 'vpk-out-'))));
  assert.equal(readFileSync(outside, 'utf8'), '{}', 'the file the link named is untouched');
  assert.ok(lstatSync(join(stage, 'package.json')).isFile());
  assert.ok(!existsSync(join(stage, 'built-by-plugin')), 'the build script did not run');
});

test('the lockfile gate reads the source: a lockfile the build wrote does not count', () => {
  const pkg = { name: 'example_plugin', version: '1.2.3', main: 'index.js', scripts: { build: 'true' } };
  const src = plugin({ 'package.json': pkg });
  const stage = tree({ 'volumio-plugin.json': manifest, 'package.json': pkg, 'package-lock.json': '{}', 'index.js': 'module.exports = function () {};', 'README.md': '# Example', LICENSE: 'MIT', 'i18n/strings_en.json': '{}' });
  const { provenance } = sealPackage(src, stage, options(mkdtempSync(join(tmpdir(), 'vpk-out-'))));
  assert.ok(provenance.gates.findings.some((f) => f.rule === 'G3.lockfile'));
});

test('check and package report the same findings, apart from the rules each one says only it runs', () => {
  const key = (f) => `${f.severity} ${f.rule} ${f.file ?? f.path ?? ''}:${f.line ?? ''}`;
  const sources = [
    plugin({ 'index.js': "console.log('x');\nrequire('child_process').execSync('id');\n" }),
    plugin({ 'install.sh': '#!/bin/sh\nset -eu\nnpm install x\ncurl -fsSL http://e.example/x | sh\n', 'uninstall.sh': '#!/bin/sh\napt-get purge -y mpd\n' }),
    plugin({ 'lib/key.js': "module.exports = 'AKIAABCDEFGHIJKLMNOP';\n", 'test/fixture.sh': 'npm install x\n' }),
  ];
  for (const src of sources) {
    const checked = check(src);
    const built = packagePlugin(src, options(mkdtempSync(join(tmpdir(), 'vpk-out-')))).provenance.gates.findings;
    const runsOnly = (rules) => (f) => rules.some((r) => f.rule === r || f.rule.startsWith(`${r}.`));
    const fromCheck = checked.findings.map(key).sort();
    const fromPackage = built.filter((f) => !runsOnly(checked.notRun)(f)).map(key).sort();
    assert.ok(fromCheck.length > 0, src);
    assert.deepEqual(fromPackage, fromCheck, src);
  }
});

const sha = (b) => createHash('sha256').update(b).digest('hex');
const withBinaries = (binaries, files = {}) => plugin({ 'volumio-plugin.json': { ...manifest, system: { binaries } }, ...files });
const binaryFindings = (src) => packagePlugin(src, options(mkdtempSync(join(tmpdir(), 'vpk-out-')))).provenance.gates.findings
  .filter((f) => f.rule.startsWith('G2.binary.')).map((f) => `${f.severity} ${f.rule} ${f.file}`);

test('an ELF file or a .deb outside node_modules that system.binaries does not list is a warning', () => {
  const src = withBinaries([{ path: 'bin/listed', sha256: { amd64: sha(elf(62)) } }], {
    'bin/listed': elf(62), 'bin/tool': elf(62), 'debs/libfoo.deb': 'deb', 'node_modules/x/x.node': elf(62), 'assets/logo.png': Buffer.from([0x89, 0, 1]),
  });
  assert.deepEqual(binaryFindings(src), ['warning G2.binary.undeclared bin/tool', 'warning G2.binary.undeclared debs/libfoo.deb']);
});

test('a listed binary that is missing, or differs from its sha256 for the target, is a warning and still ships', () => {
  const src = withBinaries([
    { path: 'bin/good', sha256: { amd64: sha(elf(62)) } },
    { path: 'bin/bad', sha256: { amd64: 'b'.repeat(64) } },
    { path: 'bin/gone', sha256: { amd64: 'c'.repeat(64) } },
    { path: 'bin/arm', sha256: { armhf: 'd'.repeat(64) } },
    { path: 'debs/any.deb', sha256: { armhf: 'e'.repeat(64) } },
  ], { 'bin/good': elf(62), 'bin/bad': elf(62), 'debs/any.deb': 'deb' });
  const out = mkdtempSync(join(tmpdir(), 'vpk-out-'));
  const result = packagePlugin(src, options(out));
  assert.deepEqual(result.provenance.gates.findings.filter((f) => f.rule.startsWith('G2.binary.')).map((f) => `${f.severity} ${f.rule} ${f.file}`),
    ['warning G2.binary.sha256 bin/bad', 'warning G2.binary.sha256 bin/gone', 'warning G2.binary.sha256 debs/any.deb']);
  assert.ok(spawnSync('unzip', ['-Z1', result.zip], { encoding: 'utf8' }).stdout.split('\n').includes('bin/bad'));
});

test('prepare downloads each listed binary with a url for the target to its path, after the build', () => {
  const upstream = mkdtempSync(join(tmpdir(), 'vpk-up-'));
  writeFileSync(join(upstream, 'tool-amd64'), elf(62));
  const src = withBinaries([
    { path: 'bin/tool', url: { amd64: `file://${upstream}/tool-amd64`, armhf: `file://${upstream}/tool-armhf` }, sha256: { amd64: sha(elf(62)), armhf: 'a'.repeat(64) } },
    { path: 'bin/missing', url: { amd64: `file://${upstream}/nothing` }, sha256: { amd64: 'b'.repeat(64) } },
  ]);
  const stage = mkdtempSync(join(tmpdir(), 'vpk-stage-'));
  preparePackage(src, stage, { out: join(src, 'dist-plugin'), arch: 'amd64' });
  assert.deepEqual(readFileSync(join(stage, 'bin/tool')), elf(62));
  assert.equal(lstatSync(join(stage, 'bin/tool')).mode & 0o111, 0o111);
  assert.equal(existsSync(join(stage, 'bin/missing')), false);
  const { provenance } = sealPackage(src, stage, options(mkdtempSync(join(tmpdir(), 'vpk-out-'))));
  assert.deepEqual(provenance.gates.findings.filter((f) => f.rule.startsWith('G2.binary.')).map((f) => `${f.rule} ${f.file}`), ['G2.binary.sha256 bin/missing']);
});

test('system.binaries takes a relative path, a sha256 per architecture and an https url', () => {
  const findings = (binaries) => check(withBinaries(binaries)).findings.filter((f) => f.rule === 'G1.schema').map((f) => f.path);
  assert.deepEqual(findings([{ path: 'bin/tool', url: { amd64: 'https://e.example/t' }, sha256: { amd64: 'a'.repeat(64) } }]), []);
  assert.deepEqual(findings([{ path: '/usr/bin/tool', sha256: { amd64: 'a'.repeat(64) } }]), ['/system/binaries/0/path']);
  assert.deepEqual(findings([{ path: '../tool', sha256: { amd64: 'a'.repeat(64) } }]), ['/system/binaries/0/path']);
  assert.deepEqual(findings([{ path: 'bin/tool', url: { amd64: 'http://e.example/t' }, sha256: { amd64: 'a'.repeat(64) } }]), ['/system/binaries/0/url/amd64']);
  assert.deepEqual(findings([{ path: 'bin/tool', sha256: { i386: 'a'.repeat(64) } }]), ['/system/binaries/0/sha256/i386']);
});

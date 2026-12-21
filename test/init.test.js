import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initPlugin } from '../src/init.js';
import { check } from '../src/check.js';
import { packagePlugin } from '../src/package.js';
import { toPackageJson } from '../src/packageJson.js';

const FUNCTION = JSON.parse(readFileSync(new URL('../registry/functions.json', import.meta.url), 'utf8'))[0].id;
const options = { id: 'my_radio', type: 'music_service', function: FUNCTION, title: 'My "best" radio', description: 'Plays my radio', author: 'Ann Example' };
const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'init-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'plugin');
};
const json = (dir, file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));

// music_service has its own template over generic; the other types get generic.
for (const [type, own] of [['music_service', true], ['system_controller', false]]) {
  test(`a new ${type} plugin passes every check with nothing to report`, (t) => {
    const dir = tmp(t);
    initPlugin(dir, { ...options, type });
    assert.deepEqual(check(dir).findings, []);
    assert.equal(json(dir, 'volumio-plugin.json').title, 'My "best" radio');
    assert.equal(json(dir, 'i18n/strings_en.json').PLUGIN_NAME, 'My "best" radio');
    assert.equal(json(dir, 'UIConfig.json').sections[0].onSave.endpoint, `${type}/my_radio`);
    assert.match(readFileSync(join(dir, 'index.js'), 'utf8'), /class MyRadio \{/);
    assert.ok(existsSync(join(dir, '.gitignore')));
    assert.equal(existsSync(join(dir, 'catalog.json')), own);
    for (const file of ['AGENTS.md', 'CLAUDE.md', 'VOLUMIO_API.md']) assert.ok(existsSync(join(dir, file)), file);
  });

  test(`a new ${type} plugin's own tests pass against the fake Volumio`, (t) => {
    const dir = tmp(t);
    initPlugin(dir, { ...options, type });
    assert.equal(spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: dir }).status, 0);
    // Without NODE_TEST_CONTEXT, which would make the plugin's runner report to this one and exit 0.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const result = spawnSync('npm', ['test'], { cwd: dir, encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    // The fake Volumio is a helper, not a test file.
    assert.doesNotMatch(result.stdout, /volumio\.js/);
  });
}

test('a new plugin from the service template passes every check, and installs, starts and settles its own unit', (t) => {
  const dir = tmp(t);
  initPlugin(dir, { ...options, type: 'system_controller', template: 'service' });
  assert.deepEqual(check(dir).findings, []);
  assert.deepEqual(json(dir, 'volumio-plugin.json').system, { services: ['my_radio.service'], writes: ['/etc/systemd/system/my_radio.service'] });
  assert.equal(json(dir, 'UIConfig.json').sections[0].onSave.endpoint, 'system_controller/my_radio');
  const unit = readFileSync(join(dir, 'service/plugin.service'), 'utf8');
  assert.match(unit, /^ExecStart=\/bin\/sh \/data\/plugins\/system_controller\/my_radio\/service\/run\.sh \/data\/configuration\/system_controller\/my_radio\/message$/m);
  assert.match(unit, /^User=volumio$/m);
  assert.doesNotMatch(unit, /^(Before|After|Wants|Requires)=/m);
  assert.match(readFileSync(join(dir, 'install.sh'), 'utf8'), /cp \/data\/plugins\/system_controller\/my_radio\/service\/plugin\.service \/etc\/systemd\/system\/my_radio\.service\nsystemctl daemon-reload\n/);
  assert.match(readFileSync(join(dir, 'uninstall.sh'), 'utf8'), /rm -f \/etc\/systemd\/system\/my_radio\.service\nsystemctl daemon-reload\n/);
  assert.match(readFileSync(join(dir, 'index.js'), 'utf8'), /execFile\('sudo', \['-n', 'systemctl', verb, UNIT\]/);
});

test("a new plugin from the service template passes its own tests, and package builds it with nothing to report", (t) => {
  const dir = tmp(t);
  initPlugin(dir, { ...options, type: 'system_controller', template: 'service' });
  assert.equal(spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: dir }).status, 0);
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const result = spawnSync('npm', ['test'], { cwd: dir, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const built = packagePlugin(dir, { out: join(dir, '..', 'out'), arch: 'armhf', epoch: 1700000000 });
  assert.deepEqual(built.provenance.gates, { errors: 0, warnings: 0, findings: [] });
  const list = spawnSync('unzip', ['-Z1', built.zip], { encoding: 'utf8' }).stdout.trim().split('\n');
  for (const file of ['service/plugin.service', 'service/run.sh', 'install.sh', 'uninstall.sh']) assert.ok(list.includes(file), file);
});

test('the service template is for any type: --type alone still gives generic or music_service', (t) => {
  const generic = tmp(t);
  initPlugin(generic, { ...options, type: 'system_controller' });
  assert.ok(!existsSync(join(generic, 'service')));
  const music = tmp(t);
  initPlugin(music, options);
  assert.ok(existsSync(join(music, 'catalog.json')));
  assert.ok(!existsSync(join(music, 'service')));
});

// The template's own manifest may differ from generic's only in what the plugin does.
test("music_service's manifest is generic's with more permissions", () => {
  const manifest = (template) => JSON.parse(readFileSync(new URL(`../templates/${template}/volumio-plugin.json`, import.meta.url), 'utf8'));
  const { permissions, ...rest } = manifest('music_service');
  const { permissions: base, ...generic } = manifest('generic');
  assert.deepEqual(rest, generic);
  assert.deepEqual(permissions, [...base, 'browse-source', 'playback']);
});

test("service's manifest is generic's with the unit it installs", () => {
  const manifest = (template) => JSON.parse(readFileSync(new URL(`../templates/${template}/volumio-plugin.json`, import.meta.url), 'utf8'));
  const { system, ...rest } = manifest('service');
  assert.deepEqual(rest, manifest('generic'));
  assert.deepEqual(system, { services: ['{{id}}.service'], writes: ['/etc/systemd/system/{{id}}.service'] });
});

test('init leaves no placeholder unfilled', (t) => {
  for (const template of ['music_service', 'service']) {
    const dir = tmp(t);
    for (const file of initPlugin(dir, { ...options, template })) assert.doesNotMatch(readFileSync(join(dir, file), 'utf8'), /\{\{\w+\}\}/, `${template} ${file}`);
  }
});

// VOLUMIO_API.md is the one file that changes with the plugin API: a new api in the schema needs a new one.
test('VOLUMIO_API.md describes the plugin API the schema accepts', () => {
  const api = JSON.parse(readFileSync(new URL('../schema/manifest.schema.json', import.meta.url), 'utf8')).properties.engines.properties.api.const;
  assert.match(readFileSync(new URL('../templates/generic/VOLUMIO_API.md', import.meta.url), 'utf8'), new RegExp(`^# Volumio plugin API ${api}\n`));
});

test('bad values and a folder in use write nothing', (t) => {
  const dir = tmp(t);
  assert.throws(() => initPlugin(dir, { ...options, id: 'my-radio' }), /id must match/);
  assert.throws(() => initPlugin(dir, { ...options, function: 'Not_A_Function' }), /function must match/);
  assert.ok(!existsSync(dir));
  initPlugin(dir, options);
  assert.throws(() => initPlugin(dir, options), /not empty/);
});

test('a function outside the registry is written, and check has nothing to say about it', (t) => {
  const dir = tmp(t);
  initPlugin(dir, { ...options, function: 'm2o-radio' });
  assert.equal(json(dir, 'volumio-plugin.json').function, 'm2o-radio');
  assert.deepEqual(check(dir).findings, []);
});

test('an id starting with a digit still gives a valid class name', (t) => {
  const dir = tmp(t);
  initPlugin(dir, { ...options, id: '80s_radio' });
  assert.match(readFileSync(join(dir, 'index.js'), 'utf8'), /class Plugin80sRadio \{/);
});

test('the package.json Volumio reads comes from the manifest', () => {
  const manifest = { id: 'my_radio', version: '1.2.0', type: 'music_service', title: 'My radio', description: 'Plays', icon: 'fa-music',
    engines: { volumio: '>=4.0.0 <5.0.0', api: '1' }, arch: ['armhf', 'amd64'], license: 'MIT' };
  assert.deepEqual(toPackageJson(manifest, { private: true, main: 'index.js', engines: { node: '>=20' }, dependencies: { kew: '^0.7.0' } }), {
    private: true, main: 'index.js', dependencies: { kew: '^0.7.0' },
    name: 'my_radio', version: '1.2.0', description: 'Plays', license: 'MIT',
    engines: { node: '>=20', volumio: '>=4.0.0 <5.0.0' },
    volumio_info: { plugin_type: 'music_service', prettyName: 'My radio', details: 'Plays', icon: 'fa-music', architectures: ['armhf', 'amd64'], os: ['bookworm'] },
  });
});

const edit = (dir, file, change) => writeFileSync(join(dir, file), `${JSON.stringify(change(json(dir, file)), null, 2)}\n`);

test('check writes the generated fields into a stale package.json', (t) => {
  const dir = tmp(t);
  initPlugin(dir, options);
  edit(dir, 'package.json', (p) => ({ ...p, version: '0.0.9' }));
  edit(dir, 'volumio-plugin.json', (m) => ({ ...m, version: '0.2.0' }));
  const checked = check(dir);
  const pkg = json(dir, 'package.json');
  assert.equal(checked.packageJsonWritten, true);
  assert.equal(pkg.version, '0.2.0');
  assert.ok(pkg.dependencies.kew);
  assert.ok(pkg.author);
  assert.deepEqual(Object.keys(pkg).slice(0, 2), ['name', 'version']);
  assert.deepEqual(checked.findings.filter((f) => f.rule === 'G1.package-json'), []);
});

test('check writes nothing when package.json is current', (t) => {
  const dir = tmp(t);
  initPlugin(dir, options);
  check(dir);
  const before = readFileSync(join(dir, 'package.json'), 'utf8');
  const second = check(dir);
  assert.equal('packageJsonWritten' in second, false);
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), before);
});

test('check creates package.json from the manifest when it is missing', (t) => {
  const dir = tmp(t);
  initPlugin(dir, options);
  rmSync(join(dir, 'package.json'));
  assert.equal(check(dir).packageJsonWritten, true);
  assert.equal(json(dir, 'package.json').name, 'my_radio');
});

test('check writes nothing and reports G1.schema when the manifest lacks description', (t) => {
  const dir = tmp(t);
  initPlugin(dir, options);
  edit(dir, 'volumio-plugin.json', ({ description, ...m }) => m);
  const before = readFileSync(join(dir, 'package.json'), 'utf8');
  let result;
  assert.doesNotThrow(() => { result = check(dir); });
  assert.equal('packageJsonWritten' in result, false);
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), before);
  assert.ok(result.findings.some((f) => f.rule === 'G1.schema'));
});

test('check writes nothing and reports G1.schema when permissions is an object', (t) => {
  const dir = tmp(t);
  initPlugin(dir, options);
  edit(dir, 'volumio-plugin.json', (m) => ({ ...m, permissions: {} }));
  const before = readFileSync(join(dir, 'package.json'), 'utf8');
  let result;
  assert.doesNotThrow(() => { result = check(dir); });
  assert.equal('packageJsonWritten' in result, false);
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), before);
  assert.ok(result.findings.some((f) => f.rule === 'G1.schema'));
});

test('check does not write through a package.json symlink', (t) => {
  const dir = tmp(t);
  initPlugin(dir, options);
  const target = join(dirname(dir), 'outside.json');
  writeFileSync(target, `${JSON.stringify({ ...json(dir, 'package.json'), version: '0.0.9' }, null, 2)}\n`);
  rmSync(join(dir, 'package.json'));
  symlinkSync(target, join(dir, 'package.json'));
  const before = readFileSync(target, 'utf8');
  const result = check(dir);
  assert.equal('packageJsonWritten' in result, false);
  assert.equal(readFileSync(target, 'utf8'), before);
});

test('check writes nothing when package.json has current content in other formatting', (t) => {
  const dir = tmp(t);
  initPlugin(dir, options);
  check(dir);
  const text = JSON.stringify(json(dir, 'package.json'), null, '\t').replace(/\n/g, '\r\n');
  writeFileSync(join(dir, 'package.json'), text);
  const result = check(dir);
  assert.equal('packageJsonWritten' in result, false);
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), text);
});

test('check leaves a built package and a package.json-only plugin untouched', (t) => {
  const dir = tmp(t);
  initPlugin(dir, options);
  edit(dir, 'package.json', (p) => ({ ...p, version: '0.0.9' }));
  const stale = readFileSync(join(dir, 'package.json'), 'utf8');
  check(dir, { built: true });
  assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), stale);
  const hello = join(dirname(dir), 'hello');
  cpSync(fileURLToPath(new URL('../examples/hello', import.meta.url)), hello, { recursive: true });
  const helloBefore = readFileSync(join(hello, 'package.json'), 'utf8');
  check(hello);
  assert.equal(readFileSync(join(hello, 'package.json'), 'utf8'), helloBefore);
});

test("a new plugin takes only v-conf from Volumio, by its literal path, and ships no copy of it (GPL-3.0)", (t) => {
  for (const [type, template] of [['music_service'], ['system_controller'], ['system_controller', 'service']]) {
    const dir = tmp(t);
    initPlugin(dir, { ...options, type, template });
    const paths = readFileSync(join(dir, 'index.js'), 'utf8').match(/['"`]\/volumio\/[^'"`]*['"`]/g);
    assert.deepEqual(paths, ["'/volumio/node_modules/v-conf'"], type);
    assert.equal(json(dir, 'package.json').dependencies['v-conf'], undefined, type);
  }
});

test('init writes the author into package.json and a changelog into the manifest', (t) => {
  const dir = tmp(t);
  initPlugin(dir, options);
  assert.equal(json(dir, 'package.json').author, 'Ann Example');
  assert.equal(json(dir, 'volumio-plugin.json').changelog, 'First release');
  const other = tmp(t);
  initPlugin(other, { ...options, author: undefined, template: 'music_service', type: 'music_service' });
  assert.equal(json(other, 'package.json').author, `The ${options.title} authors`);
  assert.equal(json(other, 'volumio-plugin.json').changelog, 'First release');
});

test('a new plugin made without --author gets the G1.author warning on its first check', (t) => {
  const dir = tmp(t);
  initPlugin(dir, { ...options, author: undefined });
  assert.deepEqual(check(dir).findings.map((f) => `${f.severity} ${f.rule}`), ['warning G1.author']);
});

for (const type of ['music_service', 'system_controller']) {
  test(`init writes what volumio plugin submit reads into package.json for a ${type} plugin`, (t) => {
    const dir = tmp(t);
    initPlugin(dir, { ...options, type });
    const pkg = json(dir, 'package.json');
    assert.equal(pkg.name, 'my_radio');
    assert.equal(pkg.version, '0.1.0');
    assert.equal(pkg.description, 'Plays my radio');
    assert.equal(pkg.license, 'MIT');
    assert.equal(pkg.engines.volumio, '>=4.0.0 <5.0.0');
    assert.equal(pkg.volumio_info.plugin_type, type);
    assert.equal(pkg.volumio_info.prettyName, 'My "best" radio');
    assert.deepEqual(pkg.volumio_info.os, ['bookworm']);
    assert.deepEqual(pkg.volumio_info.architectures, json(dir, 'volumio-plugin.json').arch);
    assert.equal('packageJsonWritten' in check(dir), false);
  });
}

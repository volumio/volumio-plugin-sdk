import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initPlugin } from '../src/init.js';
import { check } from '../src/check.js';
import { toPackageJson } from '../src/packageJson.js';

const FUNCTION = JSON.parse(readFileSync(new URL('../registry/functions.json', import.meta.url), 'utf8'))[0].id;
const options = { id: 'my_radio', type: 'music_service', function: FUNCTION, title: 'My "best" radio', description: 'Plays my radio' };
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

// The template's own manifest may differ from generic's only in what the plugin does.
test("music_service's manifest is generic's with more permissions", () => {
  const manifest = (template) => JSON.parse(readFileSync(new URL(`../templates/${template}/volumio-plugin.json`, import.meta.url), 'utf8'));
  const { permissions, ...rest } = manifest('music_service');
  const { permissions: base, ...generic } = manifest('generic');
  assert.deepEqual(rest, generic);
  assert.deepEqual(permissions, [...base, 'browse-source', 'playback']);
});

test('init leaves no placeholder unfilled', (t) => {
  const dir = tmp(t);
  for (const file of initPlugin(dir, options)) assert.doesNotMatch(readFileSync(join(dir, file), 'utf8'), /\{\{\w+\}\}/, file);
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

test('a function outside the registry is written, and check warns about it', (t) => {
  const dir = tmp(t);
  initPlugin(dir, { ...options, function: 'm2o-radio' });
  assert.equal(json(dir, 'volumio-plugin.json').function, 'm2o-radio');
  assert.deepEqual(check(dir).findings.map((f) => `${f.severity} ${f.rule}`), ['warning G1.function']);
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

test('a source with volumio-plugin.json may not set what package generates', (t) => {
  const dir = tmp(t);
  initPlugin(dir, options);
  const pkg = json(dir, 'package.json');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, name: 'x', version: '1.0.0', description: 'x', license: 'MIT', engines: { ...pkg.engines, volumio: '>=4' }, volumio_info: {} }));
  assert.deepEqual(check(dir).findings.map((f) => f.message), ['name', 'version', 'description', 'license', 'engines.volumio', 'volumio_info']
    .map((k) => `package.json sets ${k}, which is generated from volumio-plugin.json`));
  assert.deepEqual(check(dir, { built: true }).findings.filter((f) => f.rule === 'G1.package-json'), []);
});

test("a new plugin takes only v-conf from Volumio, by its literal path, and ships no copy of it (GPL-3.0)", (t) => {
  for (const type of ['music_service', 'system_controller']) {
    const dir = tmp(t);
    initPlugin(dir, { ...options, type });
    const paths = readFileSync(join(dir, 'index.js'), 'utf8').match(/['"`]\/volumio\/[^'"`]*['"`]/g);
    assert.deepEqual(paths, ["'/volumio/node_modules/v-conf'"], type);
    assert.equal(json(dir, 'package.json').dependencies['v-conf'], undefined, type);
  }
});

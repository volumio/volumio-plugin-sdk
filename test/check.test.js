import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check } from '../src/check.js';

const baseManifest = {
  id: 'radio_paradise',
  version: '2.1.0',
  type: 'music_service',
  function: 'radio-paradise',
  title: 'Radio Paradise',
  description: 'Listen to Radio Paradise',
  engines: { volumio: '>=4.0.0 <5.0.0', api: '1' },
  arch: ['armhf', 'amd64'],
  permissions: ['playback'],
  license: 'MIT',
};

const legacyPackage = {
  name: 'radio_paradise',
  version: '1.4.0',
  main: 'index.js',
  license: 'ISC',
  engines: { node: '>=20', volumio: '>=4' },
  volumio_info: { plugin_type: 'music_service', architectures: ['armhf'], prettyName: 'Radio Paradise', details: 'Listen', os: ['bookworm'] },
};

const plugin = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'vp-'));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
};

const required = { 'README.md': '# x', LICENSE: 'MIT', 'i18n/strings_en.json': '{}' };
const opts = { functions: ['radio-paradise'] };
const rules = (result) => result.findings.map((f) => `${f.severity} ${f.rule}`);

test('a complete plugin passes', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' } });
  const result = check(dir, opts);
  assert.equal(result.source, 'manifest');
  assert.deepEqual(result.findings, []);
});

test('reports each missing required file of the source', () => {
  const dir = plugin({ 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' } });
  assert.deepEqual(rules(check(dir, opts)), ['error G1.file.readme', 'error G1.file.license']);
});

test('a built package must also carry the English strings', () => {
  const dir = plugin({ 'README.md': '# x', LICENSE: 'MIT', 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' } });
  assert.deepEqual(rules(check(dir, { ...opts, built: true })), ['error G1.file.i18n']);
});

test('a plugin without volumio-plugin.json and without a LICENSE file only gets a warning', () => {
  const { LICENSE: _omit, ...noLicense } = required;
  const dir = plugin({ ...noLicense, 'package.json': legacyPackage });
  assert.deepEqual(rules(check(dir, opts)), ['warning G1.file.license', 'todo G1.manifest-fields']);
});

test('a function outside the registry is a warning', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' } });
  assert.deepEqual(rules(check(dir, { functions: [] })), ['warning G1.function']);
});

test('an invalid volumio range is an error', () => {
  const manifest = { ...baseManifest, engines: { volumio: 'four', api: '1' } };
  const dir = plugin({ ...required, 'volumio-plugin.json': manifest, 'package.json': { main: 'index.js' } });
  assert.deepEqual(rules(check(dir, opts)), ['error G1.engines']);
});

test('main must be index.js in the built package, for the crypter', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: './dist/index.js' } });
  assert.deepEqual(rules(check(dir, { ...opts, built: true })), ['error G1.main']);
});

test('the source may point main at a build folder', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: './dist/index.js' } });
  assert.deepEqual(rules(check(dir, opts)), []);
});

test('a plugin without volumio-plugin.json is read from package.json; the fields only the manifest has are todo, not errors', () => {
  const dir = plugin({ ...required, 'package.json': legacyPackage });
  const result = check(dir, opts);
  assert.equal(result.source, 'package.json');
  assert.deepEqual(rules(result), ['todo G1.manifest-fields']);
  assert.deepEqual(result.dropped, ['os']);
});

test('miscellanea is not a plugin type', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': { ...baseManifest, type: 'miscellanea' }, 'package.json': { main: 'index.js' } });
  const schemaErrors = check(dir, opts).findings.filter((f) => f.rule === 'G1.schema');
  assert.deepEqual(schemaErrors.map((f) => `${f.severity} ${f.path}`), ['error /type']);
});

test('a package.json name with a hyphen is a schema error on id', () => {
  const dir = plugin({ ...required, 'package.json': { ...legacyPackage, name: 'gpio-buttons2' } });
  const schemaErrors = check(dir, opts).findings.filter((f) => f.rule === 'G1.schema');
  assert.deepEqual(schemaErrors.map((f) => `${f.severity} ${f.path}`), ['error /id']);
});

test('a G1 error a published plugin had in the baseline is a warning for that plugin only', () => {
  const pkg = { ...legacyPackage, volumio_info: { ...legacyPackage.volumio_info, changelog: ['1.0.0'] } };
  const files = { LICENSE: 'MIT', 'i18n/strings_en.json': '{}', 'package.json': pkg };
  const g1Baseline = { radio_paradise: ['G1.file.readme', 'G1.schema|/changelog'] };
  assert.deepEqual(rules(check(plugin(files), { ...opts, g1Baseline, folder: 'radio_paradise' })), ['warning G1.schema', 'warning G1.file.readme', 'todo G1.manifest-fields']);
  const other = plugin({ ...files, 'package.json': { ...pkg, name: 'other_plugin' } });
  assert.deepEqual(rules(check(other, { ...opts, g1Baseline, folder: 'other_plugin' })), ['error G1.schema', 'error G1.file.readme', 'todo G1.manifest-fields']);
});

test('a plugin whose id is an Object property name has no G1 baseline', () => {
  const dir = plugin({ LICENSE: 'MIT', 'i18n/strings_en.json': '{}', 'package.json': { ...legacyPackage, name: 'constructor' } });
  assert.deepEqual(rules(check(dir, { ...opts, g1Baseline: {} })), ['error G1.file.readme', 'todo G1.manifest-fields']);
});

test('a plugin published with a hyphen in its id keeps it, with a warning', () => {
  const dir = plugin({ ...required, 'package.json': { ...legacyPackage, name: 'gpio-buttons' } });
  const schemaFindings = check(dir, { ...opts, folder: 'gpio-buttons' }).findings.filter((f) => f.rule === 'G1.schema');
  assert.deepEqual(schemaFindings.map((f) => `${f.severity} ${f.path}`), ['warning /id']);
});

test('unreadable JSON is a finding, not a crash', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': '{ nope', 'package.json': { main: 'index.js' } });
  assert.deepEqual(rules(check(dir, opts)), ['error G1.json']);
});

test('a folder with neither manifest is a finding', () => {
  const dir = plugin(required);
  assert.deepEqual(rules(check(dir, opts)), ['error G1.manifest']);
});

test('the bundled registry is used when none is given', () => {
  const manifest = { ...baseManifest, function: 'spotify-connect' };
  const dir = plugin({ ...required, 'volumio-plugin.json': manifest, 'package.json': { main: 'index.js' } });
  assert.deepEqual(rules(check(dir)), []);
});

test('G2 runs with G1: a plugin with console.log fails', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' }, 'index.js': "console.log('x');" });
  assert.deepEqual(rules(check(dir, { ...opts, baseline: {} })), ['error G2.js.console-log']);
});

test('G2 on a published plugin in its baseline: one warning per known rule and file', () => {
  const dir = plugin({ ...required, 'package.json': legacyPackage, 'index.js': "console.log('x');\nconsole.log('y');" });
  const baseline = { radio_paradise: { 'G2.js.console-log|index.js': 2 } };
  assert.deepEqual(rules(check(dir, { ...opts, baseline, folder: 'radio_paradise' })), ['warning G2.js.console-log', 'todo G1.manifest-fields']);
});

test('a built package without volumio-plugin.json, with main in a build folder, only gets a warning', () => {
  const dir = plugin({ ...required, 'package.json': { ...legacyPackage, main: './dist/index.js' } });
  assert.deepEqual(rules(check(dir, { ...opts, built: true, baseline: {} })), ['warning G1.main', 'todo G1.manifest-fields']);
});

test('the result carries the version', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' } });
  assert.equal(check(dir, opts).version, '2.1.0');
});

test('install.sh may apt-get install what system.apt declares, nothing else', () => {
  const script = '#!/bin/sh\nset -eu\napt-get install -y libfoo\n';
  const rules = (manifest) => check(plugin({ ...required, 'volumio-plugin.json': manifest, 'install.sh': script }), opts).findings.map((f) => f.rule);
  assert.deepEqual(rules({ ...baseManifest, system: { apt: ['libfoo'] } }), []);
  assert.deepEqual(rules(baseManifest), ['G2.shell.package-manager']);
  // An invalid system.apt is a schema finding, not a crash.
  assert.deepEqual(rules({ ...baseManifest, system: { apt: null } }), ['G1.schema', 'G2.shell.package-manager']);
});

test('a licence file under any standard name: COPYING, LICENSE-MIT, UNLICENSE, a LICENSES folder', () => {
  const base = { 'README.md': '# x', 'i18n/strings_en.json': '{}', 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' } };
  for (const file of ['COPYING', 'COPYING.LESSER', 'LICENSE-MIT', 'LICENCE.md', 'UNLICENSE', 'LICENSES/MIT.txt']) {
    assert.deepEqual(rules(check(plugin({ ...base, [file]: 'text' }), opts)), [], file);
  }
  assert.deepEqual(rules(check(plugin({ ...base, 'LICENSE_NOTES.txt': 'text' }), opts)), ['error G1.file.license']);
});

test('G2 has no grace without a baseline: a plugin without volumio-plugin.json that is not published fails', () => {
  const dir = plugin({ ...required, 'package.json': legacyPackage, 'index.js': "console.log('x');" });
  assert.deepEqual(rules(check(dir, { ...opts, baseline: {} })), ['error G2.js.console-log', 'todo G1.manifest-fields']);
});

test("the baselines belong to the published plugin's folder: a new plugin that takes its id gets errors", () => {
  const files = { 'package.json': legacyPackage, 'index.js': "console.log('x');" };
  const baseline = { radio_paradise: { 'G2.js.console-log|index.js': 1 } };
  const g1Baseline = { radio_paradise: ['G1.file.readme'] };
  const options = { ...opts, baseline, g1Baseline };
  assert.deepEqual(rules(check(plugin(files), { ...options, folder: 'radio_paradise' })), ['warning G1.file.readme', 'warning G1.file.license', 'warning G2.js.console-log', 'todo G1.manifest-fields']);
  assert.deepEqual(rules(check(plugin(files), { ...options, folder: 'radio_paradise_2' })), ['error G1.file.readme', 'warning G1.file.license', 'error G2.js.console-log', 'todo G1.manifest-fields']);
});

test('by default the folder is the name of the plugin directory', () => {
  const parent = mkdtempSync(join(tmpdir(), 'vp-'));
  const dir = join(parent, 'radio_paradise');
  mkdirSync(dir);
  for (const [name, content] of Object.entries({ ...required, 'package.json': JSON.stringify(legacyPackage), 'index.js': "console.log('x');" })) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  const baseline = { radio_paradise: { 'G2.js.console-log|index.js': 1 } };
  assert.deepEqual(rules(check(dir, { ...opts, baseline })), ['warning G2.js.console-log', 'todo G1.manifest-fields']);
});

test('a published plugin whose folder is not named after its id keeps its baseline in that folder only', () => {
  const files = { ...required, 'package.json': { ...legacyPackage, name: 'fusiondsp' }, 'index.js': "console.log('x');" };
  const baseline = { fusiondsp: { 'G2.js.console-log|index.js': 1 } };
  assert.deepEqual(rules(check(plugin(files), { ...opts, baseline, folder: 'fusion' })), ['warning G2.js.console-log', 'todo G1.manifest-fields']);
  assert.deepEqual(rules(check(plugin(files), { ...opts, baseline, folder: 'fusiondsp' })), ['error G2.js.console-log', 'todo G1.manifest-fields']);
});

test('the result lists the rules check does not run: package runs them on the built package', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' } });
  assert.deepEqual(check(dir, opts).notRun, ['G1.main', 'G1.file.i18n', 'G2.audit', 'G2.licence', 'G3.lockfile', 'G3.native-arch']);
  assert.deepEqual(check(dir, { ...opts, built: true }).notRun, ['G2.audit', 'G2.licence', 'G3.lockfile', 'G3.native-arch']);
});

test("G2 treats package.json main as a module the backend loads, shebang or not", () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'lib/main.js' }, 'lib/main.js': '#!/usr/bin/env node\nprocess.exit(1);\n' });
  assert.deepEqual(rules(check(dir, { ...opts, baseline: {} })).filter((r) => r.includes('G2')), ['error G2.js.process-exit']);
});

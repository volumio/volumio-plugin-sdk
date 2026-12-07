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
  assert.deepEqual(rules(check(dir, opts)), ['warning G1.file.readme', 'warning G1.file.license']);
});

test('a built package must also carry the English strings', () => {
  const dir = plugin({ 'README.md': '# x', LICENSE: 'MIT', 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' } });
  assert.deepEqual(rules(check(dir, { ...opts, built: true })), ['warning G1.file.i18n']);
});

test('a plugin without volumio-plugin.json and without a LICENSE file gets warnings', () => {
  const { LICENSE: _omit, ...noLicense } = required;
  const dir = plugin({ ...noLicense, 'package.json': legacyPackage });
  assert.deepEqual(rules(check(dir, opts)), ['warning G1.file.license', 'warning G1.manifest-fields']);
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
  assert.deepEqual(rules(check(dir, { ...opts, built: true })), ['warning G1.main']);
});

test('the source may point main at a build folder', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: './dist/index.js' } });
  assert.deepEqual(rules(check(dir, opts)), []);
});

test('a plugin without volumio-plugin.json is read from package.json, and told to write one', () => {
  const dir = plugin({ ...required, 'package.json': legacyPackage });
  const result = check(dir, opts);
  assert.equal(result.source, 'package.json');
  assert.deepEqual(rules(result), ['warning G1.manifest-fields']);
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

test('an id published with a hyphen before the pattern stays valid; the rest of its manifest is still checked', () => {
  for (const name of ['gpio-buttons', 'volumio-stream-watchdog']) {
    const pkg = { ...legacyPackage, name, volumio_info: { ...legacyPackage.volumio_info, changelog: ['1.0.0'] } };
    const schemaErrors = check(plugin({ ...required, 'package.json': pkg }), opts).findings.filter((f) => f.rule === 'G1.schema');
    assert.deepEqual(schemaErrors.map((f) => `${f.severity} ${f.path}`), ['error /changelog'], name);
  }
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

test('G2 runs with G1: a plugin with a process-wide error handler fails', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' }, 'index.js': "process.on('uncaughtException', () => {});" });
  assert.deepEqual(rules(check(dir, opts)), ['error G2.js.global-handler']);
});

test('a built package without volumio-plugin.json, with main in a build folder, gets warnings', () => {
  const dir = plugin({ ...required, 'package.json': { ...legacyPackage, main: './dist/index.js' } });
  assert.deepEqual(rules(check(dir, { ...opts, built: true })), ['warning G1.main', 'warning G1.manifest-fields']);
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
  assert.deepEqual(rules(check(plugin({ ...base, 'LICENSE_NOTES.txt': 'text' }), opts)), ['warning G1.file.license']);
});

test('the result lists the rules check does not run: package runs them on the built package', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js' } });
  assert.deepEqual(check(dir, opts).notRun, ['G1.main', 'G1.file.i18n', 'G2.audit', 'G2.licence', 'G3.lockfile', 'G3.native-arch']);
  assert.deepEqual(check(dir, { ...opts, built: true }).notRun, ['G2.audit', 'G2.licence', 'G3.lockfile', 'G3.native-arch']);
});

test("G2 treats package.json main as a module the backend loads, shebang or not", () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'lib/main.js' }, 'lib/main.js': '#!/usr/bin/env node\nprocess.exit(1);\n' });
  assert.deepEqual(rules(check(dir, opts)).filter((r) => r.includes('G2')), ['warning G2.js.process-exit']);
});

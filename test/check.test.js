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
  changelog: 'Adds the night stream',
};

const legacyPackage = {
  name: 'radio_paradise',
  version: '1.4.0',
  main: 'index.js',
  license: 'ISC',
  author: 'Ann',
  engines: { node: '>=20', volumio: '>=4' },
  volumio_info: { plugin_type: 'music_service', architectures: ['armhf'], prettyName: 'Radio Paradise', details: 'Listen', os: ['bookworm'], changelog: 'First release' },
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
const rules = (result) => result.findings.map((f) => `${f.severity} ${f.rule}`);

test('a complete plugin passes', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js', author: 'Ann' } });
  const result = check(dir);
  assert.equal(result.source, 'manifest');
  assert.deepEqual(result.findings, []);
});

test('reports each missing required file of the source', () => {
  const dir = plugin({ 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js', author: 'Ann' } });
  assert.deepEqual(rules(check(dir)), ['warning G1.file.readme', 'warning G1.file.license']);
});

test('a built package must also carry the English strings', () => {
  const dir = plugin({ 'README.md': '# x', LICENSE: 'MIT', 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js', author: 'Ann' } });
  assert.deepEqual(rules(check(dir, { built: true })), ['warning G1.file.i18n']);
});

test('a plugin without volumio-plugin.json and without a LICENSE file gets warnings', () => {
  const { LICENSE: _omit, ...noLicense } = required;
  const dir = plugin({ ...noLicense, 'package.json': legacyPackage });
  assert.deepEqual(rules(check(dir)), ['warning G1.file.license', 'warning G1.manifest-fields']);
});

test('an invalid volumio range is an error', () => {
  const manifest = { ...baseManifest, engines: { volumio: 'four', api: '1' } };
  const dir = plugin({ ...required, 'volumio-plugin.json': manifest, 'package.json': { main: 'index.js', author: 'Ann' } });
  assert.deepEqual(rules(check(dir)), ['error G1.engines']);
});

test('main must be index.js in the built package, for the crypter', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: './dist/index.js', author: 'Ann' } });
  assert.deepEqual(rules(check(dir, { built: true })), ['warning G1.main']);
});

test('the source may point main at a build folder', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: './dist/index.js', author: 'Ann' } });
  assert.deepEqual(rules(check(dir)), []);
});

test('a plugin without volumio-plugin.json is read from package.json, and told to write one', () => {
  const dir = plugin({ ...required, 'package.json': legacyPackage });
  const result = check(dir);
  assert.equal(result.source, 'package.json');
  assert.deepEqual(rules(result), ['warning G1.manifest-fields']);
  assert.deepEqual(result.dropped, ['os']);
});

test('miscellanea is not a plugin type', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': { ...baseManifest, type: 'miscellanea' }, 'package.json': { main: 'index.js', author: 'Ann' } });
  const schemaErrors = check(dir).findings.filter((f) => f.rule === 'G1.schema');
  assert.deepEqual(schemaErrors.map((f) => `${f.severity} ${f.path}`), ['error /type']);
});

test('a package.json name with a hyphen is a schema error on id', () => {
  const dir = plugin({ ...required, 'package.json': { ...legacyPackage, name: 'gpio-buttons2' } });
  const schemaErrors = check(dir).findings.filter((f) => f.rule === 'G1.schema');
  assert.deepEqual(schemaErrors.map((f) => `${f.severity} ${f.path}`), ['error /id']);
});

test('an id published with a hyphen before the pattern stays valid; the rest of its manifest is still checked', () => {
  for (const name of ['gpio-buttons', 'volumio-stream-watchdog']) {
    const pkg = { ...legacyPackage, name, volumio_info: { ...legacyPackage.volumio_info, changelog: ['1.0.0'] } };
    const schemaErrors = check(plugin({ ...required, 'package.json': pkg })).findings.filter((f) => f.rule === 'G1.schema');
    assert.deepEqual(schemaErrors.map((f) => `${f.severity} ${f.path}`), ['error /changelog'], name);
  }
});

test('unreadable JSON is a finding, not a crash', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': '{ nope', 'package.json': { main: 'index.js', author: 'Ann' } });
  assert.deepEqual(rules(check(dir)), ['error G1.json']);
});

test('a folder with neither manifest is a finding', () => {
  const dir = plugin(required);
  assert.deepEqual(rules(check(dir)), ['error G1.manifest']);
});

test('the bundled registry is used when none is given', () => {
  const manifest = { ...baseManifest, function: 'spotify-connect' };
  const dir = plugin({ ...required, 'volumio-plugin.json': manifest, 'package.json': { main: 'index.js', author: 'Ann' } });
  assert.deepEqual(rules(check(dir)), []);
});

test('G2 runs with G1: a plugin with a process-wide error handler fails', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js', author: 'Ann' }, 'index.js': "process.on('uncaughtException', () => {});" });
  assert.deepEqual(rules(check(dir)), ['error G2.js.global-handler']);
});

test('a built package without volumio-plugin.json, with main in a build folder, gets warnings', () => {
  const dir = plugin({ ...required, 'package.json': { ...legacyPackage, main: './dist/index.js' } });
  assert.deepEqual(rules(check(dir, { built: true })), ['warning G1.main', 'warning G1.manifest-fields']);
});

test('the result carries the version', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js', author: 'Ann' } });
  assert.equal(check(dir).version, '2.1.0');
});

test('install.sh may apt-get install what system.apt declares, nothing else', () => {
  const script = '#!/bin/sh\nset -eu\napt-get install -y libfoo\n';
  const rules = (manifest) => check(plugin({ ...required, 'volumio-plugin.json': manifest, 'package.json': { author: 'Ann' }, 'install.sh': script })).findings.map((f) => f.rule);
  assert.deepEqual(rules({ ...baseManifest, system: { apt: ['libfoo'] } }), []);
  assert.deepEqual(rules(baseManifest), ['G2.shell.package-manager']);
  // An invalid system.apt is a schema finding, not a crash.
  assert.deepEqual(rules({ ...baseManifest, system: { apt: null } }), ['G1.schema', 'G2.shell.package-manager']);
});

test('a licence file under any standard name: COPYING, LICENSE-MIT, UNLICENSE, a LICENSES folder', () => {
  const base = { 'README.md': '# x', 'i18n/strings_en.json': '{}', 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js', author: 'Ann' } };
  for (const file of ['COPYING', 'COPYING.LESSER', 'LICENSE-MIT', 'LICENCE.md', 'UNLICENSE', 'LICENSES/MIT.txt']) {
    assert.deepEqual(rules(check(plugin({ ...base, [file]: 'text' }))), [], file);
  }
  assert.deepEqual(rules(check(plugin({ ...base, 'LICENSE_NOTES.txt': 'text' }))), ['warning G1.file.license']);
});

test('the result lists the rules check does not run: package runs them on the built package', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js', author: 'Ann' } });
  assert.deepEqual(check(dir).notRun, ['G1.main', 'G1.file.i18n', 'G2.audit', 'G2.licence', 'G2.binary', 'G3.lockfile', 'G3.native-arch']);
  assert.deepEqual(check(dir, { built: true }).notRun, ['G2.audit', 'G2.licence', 'G2.binary', 'G3.lockfile', 'G3.native-arch']);
});

test("G2 treats package.json main as a module the backend loads, shebang or not", () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'lib/main.js' }, 'lib/main.js': '#!/usr/bin/env node\nprocess.exit(1);\n' });
  assert.deepEqual(rules(check(dir)).filter((r) => r.includes('G2')), ['warning G2.js.process-exit']);
});

test('a plugin with no author or no changelog gets a warning for each: the store would show none', () => {
  const { changelog: _omit, ...noChangelog } = baseManifest;
  const dir = plugin({ ...required, 'volumio-plugin.json': noChangelog, 'package.json': { main: 'index.js' } });
  assert.deepEqual(rules(check(dir)), ['warning G1.author', 'warning G1.changelog']);
  const blank = plugin({ ...required, 'volumio-plugin.json': { ...baseManifest, changelog: ' ' }, 'package.json': { main: 'index.js', author: { name: 'Ann' } } });
  assert.deepEqual(rules(check(blank)), ['warning G1.changelog']);
});

test("the changelog init writes is reported once the version moves on: the store would show it for the new version", () => {
  const pkg = { main: 'index.js', author: 'Ann' };
  const first = plugin({ ...required, 'volumio-plugin.json': { ...baseManifest, version: '0.1.0', changelog: 'First release' }, 'package.json': pkg });
  assert.deepEqual(rules(check(first)), []);
  const later = plugin({ ...required, 'volumio-plugin.json': { ...baseManifest, version: '0.2.0', changelog: 'First release' }, 'package.json': pkg });
  assert.deepEqual(check(later).findings.map((f) => `${f.severity} ${f.rule} ${f.message}`),
    ['warning G1.changelog the changelog is "First release", the text init writes for 0.1.0, at version 0.2.0: the store shows it for this version']);
  const legacy = plugin({ ...required, 'package.json': legacyPackage });
  assert.ok(!rules(check(legacy)).includes('warning G1.changelog'));
});

test('the author init writes without --author is reported: the store would show it as the author', () => {
  const dir = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js', author: 'The Radio Paradise authors' } });
  assert.deepEqual(check(dir).findings.map((f) => `${f.severity} ${f.rule} ${f.message}`),
    ['warning G1.author package.json author is "The Radio Paradise authors", the text init writes without --author: the store shows it']);
  const named = plugin({ ...required, 'volumio-plugin.json': baseManifest, 'package.json': { main: 'index.js', author: 'The Paradise team' } });
  assert.deepEqual(rules(check(named)), []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromPackageJson, toPackageJson } from '../src/packageJson.js';

const legacy = () => ({
  name: 'radio_paradise',
  version: '1.4.0',
  main: 'index.js',
  license: 'ISC',
  engines: { node: '>=20', volumio: '>=4' },
  volumio_info: {
    prettyName: 'Radio Paradise',
    icon: 'fa-music',
    plugin_type: 'music_service',
    os: ['bookworm'],
    architectures: ['armhf', 'amd64'],
    details: 'Listen to Radio Paradise',
    changelog: '',
    boot_priority: 10,
  },
});

test('maps the package.json fields the manifest has', () => {
  const { manifest } = fromPackageJson(legacy());
  assert.deepEqual(manifest, {
    id: 'radio_paradise',
    version: '1.4.0',
    type: 'music_service',
    title: 'Radio Paradise',
    description: 'Listen to Radio Paradise',
    icon: 'fa-music',
    changelog: '',
    bootPriority: 10,
    engines: { volumio: '>=4', api: '1' },
    arch: ['armhf', 'amd64'],
    license: 'ISC',
  });
});

test('lists what the author must add in volumio-plugin.json', () => {
  assert.deepEqual(fromPackageJson(legacy()).todo, ['function', 'permissions']);
});

test('lists the package.json fields the manifest does not have', () => {
  assert.deepEqual(fromPackageJson(legacy()).dropped, ['os']);
});

test('leaves missing fields out instead of inventing them', () => {
  const { manifest } = fromPackageJson({ name: 'x_y', version: '1.0.0', volumio_info: {} });
  assert.deepEqual(manifest, { id: 'x_y', version: '1.0.0', engines: { api: '1' } });
});

test('does not mutate its input', () => {
  const pkg = legacy();
  const before = JSON.stringify(pkg);
  fromPackageJson(pkg);
  assert.equal(JSON.stringify(pkg), before);
});

test('has_alsa_contribution maps to the aampp permission, not to dropped', () => {
  const pkg = legacy();
  const { manifest, dropped } = fromPackageJson({ ...pkg, volumio_info: { ...pkg.volumio_info, has_alsa_contribution: true } });
  assert.deepEqual(manifest.permissions, ['aampp']);
  assert.deepEqual(dropped, ['os']);
});

test('toPackageJson opts the plugin in to ALSA contributions from the aampp permission', () => {
  const { manifest } = fromPackageJson(legacy());
  assert.equal(toPackageJson({ ...manifest, permissions: ['playback', 'aampp'] }).volumio_info.has_alsa_contribution, true);
  assert.equal('has_alsa_contribution' in toPackageJson({ ...manifest, permissions: ['playback'] }).volumio_info, false);
});

test('a package.json keeps through the round trip every volumio_info field the manifest maps', () => {
  const pkg = legacy();
  const withAlsa = { ...pkg, volumio_info: { ...pkg.volumio_info, has_alsa_contribution: true } };
  for (const source of [pkg, withAlsa]) {
    assert.deepEqual(toPackageJson(fromPackageJson(source).manifest, source).volumio_info, source.volumio_info);
  }
});

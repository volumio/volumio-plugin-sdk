import { test } from 'node:test';
import assert from 'node:assert/strict';
import { severityFor } from '../src/severity.js';

test('every rule is an error unless the table says otherwise, with or without volumio-plugin.json', () => {
  for (const source of ['manifest', 'package.json']) {
    for (const rule of ['G1.file.readme', 'G1.schema', 'G2.js.sync-exec', 'G2.shell.download', 'G2.secret', 'G3.native-arch']) {
      assert.equal(severityFor(rule, source), 'error', `${rule} ${source}`);
    }
  }
});

test('a rule that can be wrong, or only informs, is a warning for every plugin', () => {
  for (const rule of ['G1.function', 'G2.secret.generic-api-key', 'G2.audit.unavailable', 'G2.licence.copyleft', 'G2.licence.unknown', 'G2.licence.no-field']) {
    assert.equal(severityFor(rule, 'manifest'), 'warning', rule);
  }
});

test('a plugin without volumio-plugin.json gets a warning for the rules it was published without', () => {
  for (const rule of ['G1.file.license', 'G1.main', 'G1.file.i18n', 'G2.audit', 'G2.licence.missing', 'G3.lockfile']) {
    assert.equal(severityFor(rule, 'package.json'), 'warning', rule);
    assert.equal(severityFor(rule, 'manifest'), 'error', rule);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { severityFor } from '../src/severity.js';

test('every rule is an error unless the table says otherwise', () => {
  for (const rule of ['G1.schema', 'G1.json', 'G1.engines', 'G2.secret', 'G2.secret.jwt', 'G2.js.global-handler', 'G3.native-arch', 'G4.install']) {
    assert.equal(severityFor(rule), 'error', rule);
  }
});

test('a rule that can be wrong, or only informs, is a warning for every plugin', () => {
  for (const rule of ['G2.secret.generic-api-key', 'G2.audit.unavailable', 'G2.licence.copyleft', 'G2.licence.unknown', 'G2.licence.no-field', 'G2.js.system-name']) {
    assert.equal(severityFor(rule), 'warning', rule);
  }
});

test('a rule the published plugins break is a warning for every plugin until the gate opens', () => {
  for (const rule of ['G1.manifest-fields', 'G1.file.readme', 'G1.file.license', 'G1.browse-icon', 'G1.name-setting', 'G2.js.shell', 'G2.shell.sudoers', 'G2.shellcheck.SC2164', 'G2.licence.missing', 'G3.lockfile']) {
    assert.equal(severityFor(rule), 'warning', rule);
  }
});

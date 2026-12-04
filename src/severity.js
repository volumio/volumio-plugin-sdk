// How strict each rule is: the one place to read it. A rule not listed here is an error.
// The G1 and G2 baselines then turn what a published plugin already had into warnings.

// Rules that can be wrong, or only inform.
const WARNING = new Set([
  'G1.function',
  'G2.secret.generic-api-key',
  'G2.audit.unavailable',
  'G2.licence.copyleft',
  'G2.licence.unknown',
  'G2.licence.no-field',
]);

// Rules a plugin without volumio-plugin.json was published without: its licence is in package.json,
// it runs unencrypted from the store, and its dependencies were never audited.
const WARNING_WITHOUT_MANIFEST = new Set(['G1.file.license', 'G1.main', 'G1.file.i18n', 'G2.audit', 'G2.licence.missing', 'G3.lockfile']);

/**
 * @param {string} rule
 * @param {'manifest' | 'package.json'} [source] where the manifest was read from
 * @returns {'error' | 'warning'}
 */
export const severityFor = (rule, source) =>
  WARNING.has(rule) || (source === 'package.json' && WARNING_WITHOUT_MANIFEST.has(rule)) ? 'warning' : 'error';

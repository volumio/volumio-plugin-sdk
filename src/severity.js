// How strict each rule is: the one place to read it. A rule not listed here is an error.

// Rules that can be wrong, or only inform.
const WARNING = new Set([
  'G1.author',
  'G1.changelog',
  'G2.secret.generic-api-key',
  'G2.audit.unavailable',
  'G2.licence.copyleft',
  'G2.licence.unknown',
  'G2.licence.no-field',
  'G2.js.system-name',
]);

// Rules the published plugins break today: warnings for every plugin until Volumio opens the gate.
// To open the gate on a rule, remove it from here. A secret and a manifest that breaks the schema never get grace.
const GRACE = new Set([
  'G1.manifest-fields',
  'G1.file.readme',
  'G1.file.license',
  'G1.file.i18n',
  'G1.main',
  'G1.browse-icon',
  'G1.name-setting',
  'G2.js.shell',
  'G2.js.sync-exec',
  'G2.js.console-log',
  'G2.js.process-exit',
  'G2.js.command-router-override',
  'G2.js.volumio-require',
  'G2.js.async-method',
  'G2.shell.set-e',
  'G2.shell.or-true',
  'G2.shell.package-manager',
  'G2.shell.sudoers',
  'G2.shell.download',
  'G2.binary.undeclared',
  'G2.binary.sha256',
  'G2.shell.sudo-stdin',
  'G2.audit',
  'G2.licence.missing',
  'G3.lockfile',
]);
const GRACE_PREFIXES = ['G2.shellcheck.'];

/**
 * @param {string} rule
 * @returns {'error' | 'warning'}
 */
export const severityFor = (rule) =>
  WARNING.has(rule) || GRACE.has(rule) || GRACE_PREFIXES.some((p) => rule.startsWith(p)) ? 'warning' : 'error';

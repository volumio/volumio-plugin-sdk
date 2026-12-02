import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';
import { validateManifest } from './manifest.js';
import { fromPackageJson } from './packageJson.js';
import { g2, BASELINE } from './g2/index.js';

export const REGISTRY = JSON.parse(readFileSync(new URL('../registry/functions.json', import.meta.url), 'utf8')).map((f) => f.id);
export const G1_BASELINE = JSON.parse(readFileSync(new URL('../registry/g1-baseline.json', import.meta.url), 'utf8'));

/** @typedef {{ rule: string, severity: 'error' | 'warning' | 'todo', message: string, fix?: string, path?: string }} Finding */

const finding = (severity) => (rule, message, fix, path) => ({ rule, severity, message, ...(fix && { fix }), ...(path && { path }) });
const error = finding('error');
const warning = finding('warning');

const readJson = (file) => {
  try {
    return { value: JSON.parse(readFileSync(file, 'utf8')) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

/** Reads the manifest: volumio-plugin.json, else package.json read as a manifest. */
export const load = (dir) => {
  const manifestFile = join(dir, 'volumio-plugin.json');
  const pkgFile = join(dir, 'package.json');
  const pkg = existsSync(pkgFile) ? readJson(pkgFile) : { value: {} };
  if (pkg.error) return { failure: error('G1.json', `package.json is not valid JSON: ${pkg.error}`) };
  if (existsSync(manifestFile)) {
    const manifest = readJson(manifestFile);
    if (manifest.error) return { failure: error('G1.json', `volumio-plugin.json is not valid JSON: ${manifest.error}`) };
    return { source: 'manifest', manifest: manifest.value, pkg: pkg.value, todo: [], dropped: [] };
  }
  if (!existsSync(pkgFile)) {
    return { failure: error('G1.manifest', 'No volumio-plugin.json or package.json in this folder', 'Run the command from the plugin root') };
  }
  return { source: 'package.json', pkg: pkg.value, ...fromPackageJson(pkg.value) };
};

const SCHEMA_FIXES = {
  '/id': 'Use 2-64 letters, digits and underscores; no hyphens, the crypter rejects them',
};

const schemaFindings = (manifest, todo) =>
  validateManifest(manifest)
    .filter((e) => !todo.includes(e.path.slice(1)))
    .map((e) => error('G1.schema', `${e.path.slice(1) || 'manifest'} ${e.message}`, SCHEMA_FIXES[e.path], e.path));

const ruleFindings = ({ manifest }, functions) => {
  const findings = [];
  if (manifest.function !== undefined && !functions.includes(manifest.function)) {
    // A warning while the registry is open; one plugin per function is enforced later.
    findings.push(warning('G1.function', `function "${manifest.function}" is not in the registry`, "Use a registry function when one fits; otherwise keep yours, add it to registry/functions.json with a pull request to volumio/volumio-plugin-sdk, and name it in your plugin's pull request"));
  }
  const range = manifest.engines?.volumio;
  if (typeof range === 'string' && semver.validRange(range) === null) {
    findings.push(error('G1.engines', `engines.volumio "${range}" is not a semver range`, 'Use a range such as ">=4.0.0 <5.0.0"'));
  }
  return findings;
};

// The source may keep main and i18n in a build folder (TypeScript); the built package may not.
// Plugins without volumio-plugin.json run unencrypted from the store, so for them it is only a warning.
const builtFindings = (dir, { pkg, source }) => {
  const report = source === 'package.json' ? warning : error;
  return [
    pkg.main !== undefined && !['index.js', './index.js'].includes(pkg.main) &&
      report('G1.main', `package.json main is "${pkg.main}"`, 'The crypter needs main = index.js at the package root'),
    !existsSync(join(dir, 'i18n', 'strings_en.json')) && report('G1.file.i18n', 'i18n/strings_en.json is missing', 'Add the English strings file'),
  ].filter(Boolean);
};

// With volumio-plugin.json, package generates what Volumio reads from package.json, so the source must not set it.
const GENERATED = ['name', 'version', 'volumio_info'];
const generatedFindings = ({ source, pkg }) =>
  source !== 'manifest' ? [] : GENERATED.filter((k) => pkg[k] !== undefined).map((k) =>
    error('G1.package-json', `package.json sets ${k}, which is generated from volumio-plugin.json`, `Remove ${k} from package.json`));

const fileFindings = (dir, { source }) => {
  const names = readdirSync(dir);
  const has = (re) => names.some((n) => re.test(n));
  // A plugin without volumio-plugin.json states its licence in package.json; with one, the file is required.
  const missingLicense = source === 'package.json' ? warning : error;
  return [
    !has(/^readme/i) && error('G1.file.readme', 'README is missing', 'Add a README.md that says what the plugin does and how to set it up'),
    // LICENSE, LICENSE-MIT, COPYING (GNU), UNLICENSE, or a LICENSES folder (REUSE).
    !has(/^(licen[sc]e|copying|unlicense)([-.].*)?$|^licenses$/i) && missingLicense('G1.file.license', 'LICENSE is missing', 'Add a LICENSE file matching the license field'),
  ].filter(Boolean);
};

export const g1Key = (f) => (f.path ? `${f.rule}|${f.path}` : f.rule);

// An error a published plugin already had when the rules arrived is a warning for it; any other still blocks.
const applyG1Baseline = (findings, known = []) =>
  findings.map((f) => (f.severity === 'error' && known.includes(g1Key(f)) ? { ...f, severity: 'warning', message: `${f.message} (known, baseline)` } : f));

/**
 * Gate G1 on one plugin folder.
 * @param {string} dir
 * @param {{ functions?: string[], built?: boolean, baseline?: Record<string, Record<string, number>>, g1Baseline?: Record<string, string[]> }} [options]
 *   built: dir is the package CI built, not the source; baseline: G2 known violations per plugin id; g1Baseline: G1 known errors per plugin id
 * @returns {{ dir: string, source?: 'manifest' | 'package.json', id?: string, version?: string, findings: Finding[], dropped?: string[] }}
 */
export function check(dir, { functions = REGISTRY, built = false, baseline = BASELINE, g1Baseline = G1_BASELINE } = {}) {
  const loaded = load(dir);
  if (loaded.failure) return { dir, findings: [loaded.failure] };
  const { id } = loaded.manifest;
  const findings = [
    ...applyG1Baseline([
      ...schemaFindings(loaded.manifest, loaded.todo),
      ...ruleFindings(loaded, functions),
      ...(built ? builtFindings(dir, loaded) : generatedFindings(loaded)),
      ...fileFindings(dir, loaded),
    ], typeof id === 'string' && Object.hasOwn(g1Baseline, id) ? g1Baseline[id] : undefined),
    ...g2(dir, { id: loaded.manifest.id, source: loaded.source, apt: Array.isArray(loaded.manifest.system?.apt) ? loaded.manifest.system.apt : [] }, baseline),
    ...(loaded.todo.length
      ? [{ rule: 'G1.manifest-fields', severity: 'todo', message: `no volumio-plugin.json: write one, with ${loaded.todo.join(' and ')}` }]
      : []),
  ];
  return { dir, source: loaded.source, id: loaded.manifest.id, version: loaded.manifest.version, findings, ...(loaded.source === 'package.json' && { dropped: loaded.dropped }) };
}

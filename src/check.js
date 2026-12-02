import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import semver from 'semver';
import { validateManifest } from './manifest.js';
import { fromPackageJson, GENERATED } from './packageJson.js';
import { g2, BASELINE } from './g2/index.js';
import { severityFor } from './severity.js';

export const REGISTRY = JSON.parse(readFileSync(new URL('../registry/functions.json', import.meta.url), 'utf8')).map((f) => f.id);
export const G1_BASELINE = JSON.parse(readFileSync(new URL('../registry/g1-baseline.json', import.meta.url), 'utf8'));
// The folder of volumio-plugins-sources-bookworm each published plugin lives in, where it is not named after its id.
export const BASELINE_FOLDERS = JSON.parse(readFileSync(new URL('../registry/baseline-folders.json', import.meta.url), 'utf8'));

/** @typedef {{ rule: string, severity: 'error' | 'warning' | 'todo', message: string, fix?: string, path?: string }} Finding */

/** A finding at the severity its rule has for this plugin: src/severity.js decides. */
const finding = (source) => (rule, message, fix, path) => ({ rule, severity: severityFor(rule, source), message, ...(fix && { fix }), ...(path && { path }) });
const error = finding();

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

const schemaFindings = (manifest, todo, source) =>
  validateManifest(manifest)
    .filter((e) => !todo.includes(e.path.slice(1)))
    .map((e) => finding(source)('G1.schema', `${e.path.slice(1) || 'manifest'} ${e.message}`, SCHEMA_FIXES[e.path], e.path));

const ruleFindings = ({ manifest, source }, functions) => {
  const report = finding(source);
  const findings = [];
  if (manifest.function !== undefined && !functions.includes(manifest.function)) {
    // A warning while the registry is open; one plugin per function is enforced later.
    findings.push(report('G1.function', `function "${manifest.function}" is not in the registry`, "Use a registry function when one fits; otherwise keep yours, add it to registry/functions.json with a pull request to volumio/volumio-plugin-sdk, and name it in your plugin's pull request"));
  }
  const range = manifest.engines?.volumio;
  if (typeof range === 'string' && semver.validRange(range) === null) {
    findings.push(report('G1.engines', `engines.volumio "${range}" is not a semver range`, 'Use a range such as ">=4.0.0 <5.0.0"'));
  }
  return findings;
};

// The source may keep main and i18n in a build folder (TypeScript); the built package may not.
const builtFindings = (dir, { pkg, source }) => {
  const report = finding(source);
  return [
    pkg.main !== undefined && !['index.js', './index.js'].includes(pkg.main) &&
      report('G1.main', `package.json main is "${pkg.main}"`, 'The crypter needs main = index.js at the package root'),
    !existsSync(join(dir, 'i18n', 'strings_en.json')) && report('G1.file.i18n', 'i18n/strings_en.json is missing', 'Add the English strings file'),
  ].filter(Boolean);
};

// With volumio-plugin.json, package generates what Volumio reads from package.json, so the source must not set it.
const at = (obj, path) => path.split('.').reduce((o, k) => o?.[k], obj);
const generatedFindings = ({ source, pkg }) =>
  source !== 'manifest' ? [] : GENERATED.filter((k) => at(pkg, k) !== undefined).map((k) =>
    error('G1.package-json', `package.json sets ${k}, which is generated from volumio-plugin.json`, `Remove ${k} from package.json`));

const fileFindings = (dir, { source }) => {
  const names = readdirSync(dir);
  const has = (re) => names.some((n) => re.test(n));
  const report = finding(source);
  return [
    !has(/^readme/i) && report('G1.file.readme', 'README is missing', 'Add a README.md that says what the plugin does and how to set it up'),
    // LICENSE, LICENSE-MIT, COPYING (GNU), UNLICENSE, or a LICENSES folder (REUSE).
    !has(/^(licen[sc]e|copying|unlicense)([-.].*)?$|^licenses$/i) && report('G1.file.license', 'LICENSE is missing', 'Add a LICENSE file matching the license field'),
  ].filter(Boolean);
};

// Rules only check runs: package builds package.json from the manifest itself.
export const SOURCE_ONLY = ['G1.package-json'];
// Rules only package runs: they read the built package, after the build installed the dependencies.
const PACKAGE_ONLY = ['G2.audit', 'G2.licence', 'G3.lockfile', 'G3.native-arch'];
const BUILT_ONLY = ['G1.main', 'G1.file.i18n'];

export const g1Key = (f) => (f.path ? `${f.rule}|${f.path}` : f.rule);

// An error a published plugin already had when the rules arrived is a warning for it; any other still blocks.
const applyG1Baseline = (findings, known = []) =>
  findings.map((f) => (f.severity === 'error' && known.includes(g1Key(f)) ? { ...f, severity: 'warning', message: `${f.message} (known, baseline)` } : f));

/**
 * Gate G1 on one plugin folder.
 * @param {string} dir
 * @param {{ functions?: string[], built?: boolean, baseline?: Record<string, Record<string, number>>, g1Baseline?: Record<string, string[]>, folder?: string }} [options]
 *   built: dir is the package CI built, not the source; baseline: G2 known violations per plugin id; g1Baseline: G1 known errors per plugin id;
 *   folder: the plugin's folder (default: the name of dir). The baselines belong to the folder a plugin was published from:
 *   a new plugin that takes a published id does not inherit them.
 * @returns {{ dir: string, source?: 'manifest' | 'package.json', id?: string, version?: string, findings: Finding[], notRun?: string[], dropped?: string[] }}
 *   notRun: the rules check does not run here and package does
 */
export function check(dir, { functions = REGISTRY, built = false, baseline = BASELINE, g1Baseline = G1_BASELINE, folder = basename(resolve(dir)) } = {}) {
  const loaded = load(dir);
  if (loaded.failure) return { dir, findings: [loaded.failure] };
  const { id } = loaded.manifest;
  const published = typeof id === 'string' && folder === (Object.hasOwn(BASELINE_FOLDERS, id) ? BASELINE_FOLDERS[id] : id);
  const known = (table) => (published && Object.hasOwn(table, id) ? table[id] : undefined);
  const findings = [
    ...applyG1Baseline([
      ...schemaFindings(loaded.manifest, loaded.todo, loaded.source),
      ...ruleFindings(loaded, functions),
      ...(built ? builtFindings(dir, loaded) : generatedFindings(loaded)),
      ...fileFindings(dir, loaded),
    ], known(g1Baseline)),
    ...g2(dir, { id: published ? id : undefined, main: loaded.pkg.main, apt: Array.isArray(loaded.manifest.system?.apt) ? loaded.manifest.system.apt : [] }, baseline),
    ...(loaded.todo.length
      ? [{ rule: 'G1.manifest-fields', severity: 'todo', message: `no volumio-plugin.json: write one, with ${loaded.todo.join(' and ')}` }]
      : []),
  ];
  const notRun = [...(built ? [] : BUILT_ONLY), ...PACKAGE_ONLY];
  return { dir, source: loaded.source, id: loaded.manifest.id, version: loaded.manifest.version, findings, notRun, ...(loaded.source === 'package.json' && { dropped: loaded.dropped }) };
}

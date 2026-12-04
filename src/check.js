import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';
import { validateManifest } from './manifest.js';
import { fromPackageJson, GENERATED } from './packageJson.js';
import { g2 } from './g2/index.js';
import { severityFor } from './severity.js';

export const REGISTRY = JSON.parse(readFileSync(new URL('../registry/functions.json', import.meta.url), 'utf8')).map((f) => f.id);

/** @typedef {{ rule: string, severity: 'error' | 'warning', message: string, fix?: string, path?: string }} Finding */

/** A finding at the severity its rule has: src/severity.js decides. */
const finding = (rule, message, fix, path) => ({ rule, severity: severityFor(rule), message, ...(fix && { fix }), ...(path && { path }) });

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
  if (pkg.error) return { failure: finding('G1.json', `package.json is not valid JSON: ${pkg.error}`) };
  if (existsSync(manifestFile)) {
    const manifest = readJson(manifestFile);
    if (manifest.error) return { failure: finding('G1.json', `volumio-plugin.json is not valid JSON: ${manifest.error}`) };
    return { source: 'manifest', manifest: manifest.value, pkg: pkg.value, todo: [], dropped: [] };
  }
  if (!existsSync(pkgFile)) {
    return { failure: finding('G1.manifest', 'No volumio-plugin.json or package.json in this folder', 'Run the command from the plugin root') };
  }
  return { source: 'package.json', pkg: pkg.value, ...fromPackageJson(pkg.value) };
};

const SCHEMA_FIXES = {
  '/id': 'Use 2-64 letters, digits and underscores; no hyphens, the crypter rejects them',
};

// Ids published with a hyphen before the id pattern existed. The id is the plugin's folder, its settings
// and its key on every player: a new one would be a new plugin, so these stay valid as they are.
const PUBLISHED_IDS = new Set(['gpio-buttons', 'volumio-stream-watchdog']);

const schemaFindings = (manifest, todo) =>
  validateManifest(manifest)
    .filter((e) => !todo.includes(e.path.slice(1)))
    .filter((e) => !(e.path === '/id' && PUBLISHED_IDS.has(manifest.id)))
    .map((e) => finding('G1.schema', `${e.path.slice(1) || 'manifest'} ${e.message}`, SCHEMA_FIXES[e.path], e.path));

const ruleFindings = ({ manifest }, functions) => {
  const findings = [];
  if (manifest.function !== undefined && !functions.includes(manifest.function)) {
    // A warning while the registry is open; one plugin per function is enforced later.
    findings.push(finding('G1.function', `function "${manifest.function}" is not in the registry`, "Use a registry function when one fits; otherwise keep yours, add it to registry/functions.json with a pull request to volumio/volumio-plugin-sdk, and name it in your plugin's pull request"));
  }
  const range = manifest.engines?.volumio;
  if (typeof range === 'string' && semver.validRange(range) === null) {
    findings.push(finding('G1.engines', `engines.volumio "${range}" is not a semver range`, 'Use a range such as ">=4.0.0 <5.0.0"'));
  }
  return findings;
};

// The source may keep main and i18n in a build folder (TypeScript); the built package may not.
const builtFindings = (dir, { pkg }) =>
  [
    pkg.main !== undefined && !['index.js', './index.js'].includes(pkg.main) &&
      finding('G1.main', `package.json main is "${pkg.main}"`, 'The crypter needs main = index.js at the package root'),
    !existsSync(join(dir, 'i18n', 'strings_en.json')) && finding('G1.file.i18n', 'i18n/strings_en.json is missing', 'Add the English strings file'),
  ].filter(Boolean);

// With volumio-plugin.json, package generates what Volumio reads from package.json, so the source must not set it.
const at = (obj, path) => path.split('.').reduce((o, k) => o?.[k], obj);
const generatedFindings = ({ source, pkg }) =>
  source !== 'manifest' ? [] : GENERATED.filter((k) => at(pkg, k) !== undefined).map((k) =>
    finding('G1.package-json', `package.json sets ${k}, which is generated from volumio-plugin.json`, `Remove ${k} from package.json`));

const fileFindings = (dir) => {
  const names = readdirSync(dir);
  const has = (re) => names.some((n) => re.test(n));
  return [
    !has(/^readme/i) && finding('G1.file.readme', 'README is missing', 'Add a README.md that says what the plugin does and how to set it up'),
    // LICENSE, LICENSE-MIT, COPYING (GNU), UNLICENSE, or a LICENSES folder (REUSE).
    !has(/^(licen[sc]e|copying|unlicense)([-.].*)?$|^licenses$/i) && finding('G1.file.license', 'LICENSE is missing', 'Add a LICENSE file matching the license field'),
  ].filter(Boolean);
};

// Rules only check runs: package builds package.json from the manifest itself.
export const SOURCE_ONLY = ['G1.package-json'];
// Rules only package runs: they read the built package, after the build installed the dependencies.
const PACKAGE_ONLY = ['G2.audit', 'G2.licence', 'G3.lockfile', 'G3.native-arch'];
const BUILT_ONLY = ['G1.main', 'G1.file.i18n'];

/**
 * Gate G1 on one plugin folder.
 * @param {string} dir
 * @param {{ functions?: string[], built?: boolean }} [options]  built: dir is the package CI built, not the source
 * @returns {{ dir: string, source?: 'manifest' | 'package.json', id?: string, version?: string, findings: Finding[], notRun?: string[], dropped?: string[] }}
 *   notRun: the rules check does not run here and package does
 */
export function check(dir, { functions = REGISTRY, built = false } = {}) {
  const loaded = load(dir);
  if (loaded.failure) return { dir, findings: [loaded.failure] };
  const findings = [
    ...schemaFindings(loaded.manifest, loaded.todo),
    ...ruleFindings(loaded, functions),
    ...(built ? builtFindings(dir, loaded) : generatedFindings(loaded)),
    ...fileFindings(dir),
    ...g2(dir, { main: loaded.pkg.main, apt: Array.isArray(loaded.manifest.system?.apt) ? loaded.manifest.system.apt : [] }),
    ...(loaded.source === 'package.json'
      ? [finding('G1.manifest-fields', `no volumio-plugin.json: write one, with ${loaded.todo.join(' and ')}`)]
      : []),
  ];
  const notRun = [...(built ? [] : BUILT_ONLY), ...PACKAGE_ONLY];
  return { dir, source: loaded.source, id: loaded.manifest.id, version: loaded.manifest.version, findings, notRun, ...(loaded.source === 'package.json' && { dropped: loaded.dropped }) };
}

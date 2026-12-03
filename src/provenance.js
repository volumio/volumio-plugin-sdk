// What the jobs after the build add to the provenance package wrote. The sandbox job ran the plugin
// as root on its runner, so what it hands over is checked: the build's files against the sha256 the
// build job recorded, and its result field by field. The sandbox job cannot change the build's files;
// a dishonest plugin can still fake its own G4/G5 result (the sandbox measures honest plugins).
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SANDBOX_RULE = /^G[45]\.[\w.-]+$/;
const SEVERITIES = new Set(['error', 'warning']);
const OPTIONAL_TEXT = ['fix', 'path'];
// A result is the plugin's words: bounded, and on one line, so it cannot start a workflow command.
const MAX_FINDINGS = 500;
const MAX_TEXT = 2000;
const oneLine = (text) => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, MAX_TEXT);

/** sha256 of each file in dir, by name. */
export const fileSums = (dir) =>
  Object.fromEntries(readdirSync(dir).sort().map((name) => [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')]));

/** Throws unless dir holds exactly the files of expected, with the same sha256. */
export function checkSums(dir, expected) {
  const actual = fileSums(dir);
  const names = [...new Set([...Object.keys(actual), ...Object.keys(expected)])];
  const changed = names.filter((name) => actual[name] !== expected[name]);
  if (!names.length || changed.length) throw new Error(`the build's files changed after the build: ${changed.join(', ') || 'none recorded'}`);
}

/**
 * Checks what the build job handed over for arch: the files it recorded, and only <name>.zip, its
 * .sha256 and <name>.provenance.json, regular files, for arch, with the zip the provenance names.
 * @returns {{ file: string, provenance: object }} the provenance file and its content
 */
export function checkBuild(dir, expected, arch) {
  const names = readdirSync(dir).sort();
  // Before reading anything: a link could point at a device that never ends.
  if (names.some((n) => !lstatSync(join(dir, n)).isFile())) throw new Error('the build left something that is not a file');
  checkSums(dir, expected);
  const zip = names.find((name) => name.endsWith(`-${arch}.zip`));
  const name = zip?.slice(0, -'.zip'.length);
  const wanted = [`${name}.provenance.json`, `${name}.zip`, `${name}.zip.sha256`];
  if (!zip || names.join('\n') !== wanted.join('\n')) throw new Error(`the build's files are not one ${arch} package: ${names.join(', ')}`);
  const file = join(dir, `${name}.provenance.json`);
  const provenance = JSON.parse(readFileSync(file, 'utf8'));
  if (provenance.arch !== arch) throw new Error(`the provenance is for ${provenance.arch}, not ${arch}`);
  if (provenance.sha256 !== expected[zip]) throw new Error('the provenance names another zip');
  return { file, provenance };
}

/** The G4/G5 findings of a sandbox result for plugin id, with only the fields a finding has. */
export function sandboxFindings(result, id) {
  if (result?.id !== id) throw new Error(`the sandbox result is for ${result?.id}, not ${id}`);
  if (!Array.isArray(result.findings)) throw new Error('the sandbox result has no findings');
  if (result.findings.length > MAX_FINDINGS) throw new Error(`the sandbox result has more than ${MAX_FINDINGS} findings`);
  return result.findings.map((f, i) => {
    if (!SANDBOX_RULE.test(f?.rule) || !SEVERITIES.has(f.severity) || typeof f.message !== 'string') {
      throw new Error(`sandbox finding ${i} is not a G4 or G5 finding`);
    }
    const optional = Object.fromEntries(OPTIONAL_TEXT.filter((key) => typeof f[key] === 'string').map((key) => [key, oneLine(f[key])]));
    return { rule: f.rule, severity: f.severity, message: oneLine(f.message), ...optional };
  });
}

/**
 * A copy of provenance whose gates hold the sandbox's findings too.
 * @param {object} provenance what package wrote
 * @param {object | null} result the sandbox's result; null when the architecture has no sandbox
 * @param {string} volumio the Volumio release the sandbox runs
 */
export function withSandbox(provenance, result, volumio) {
  const findings = [...provenance.gates.findings, ...(result ? sandboxFindings(result, provenance.id) : [])];
  const count = (severity) => findings.filter((f) => f.severity === severity).length;
  return {
    ...provenance,
    gates: { ...provenance.gates, errors: count('error'), warnings: count('warning'), findings, sandbox: result ? { volumio } : null },
  };
}

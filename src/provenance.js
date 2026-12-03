// What the jobs after the build add to the provenance package wrote. The sandbox job ran the plugin
// as root on its runner, so what it hands over is checked: the build's files against the sha256 the
// build job recorded, and its result field by field. A dishonest plugin can still fake its own G4/G5
// result (the sandbox measures honest plugins), but not the zip, its sha256 or G1–G3.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SANDBOX_RULE = /^G[45]\.[\w.-]+$/;
const SEVERITIES = new Set(['error', 'warning']);
const OPTIONAL_TEXT = ['fix', 'path'];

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

/** The G4/G5 findings of a sandbox result for plugin id, with only the fields a finding has. */
export function sandboxFindings(result, id) {
  if (result?.id !== id) throw new Error(`the sandbox result is for ${result?.id}, not ${id}`);
  if (!Array.isArray(result.findings)) throw new Error('the sandbox result has no findings');
  return result.findings.map((f, i) => {
    if (!SANDBOX_RULE.test(f?.rule) || !SEVERITIES.has(f.severity) || typeof f.message !== 'string') {
      throw new Error(`sandbox finding ${i} is not a G4 or G5 finding`);
    }
    const optional = Object.fromEntries(OPTIONAL_TEXT.filter((key) => typeof f[key] === 'string').map((key) => [key, f[key]]));
    return { rule: f.rule, severity: f.severity, message: f.message, ...optional };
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

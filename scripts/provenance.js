#!/usr/bin/env node
// The steps of the reusable workflow that read or complete the provenance (src/provenance.js).
//   sums <dir> <artifact> <arches-json>          sha256 of each file of each <dir>/<artifact>-<arch>-build, by arch, as one line of JSON
//   sandbox <dir> <arch> <sums-json> [result]    checks the build's files, adds the sandbox's result, rewrites the provenance
//   verdict <dir>                         prints the sandbox findings; exits 1 on a gate error unless REPORT_ONLY=true
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBuild, fileSums, withSandbox } from '../src/provenance.js';
import { SANDBOX_ARCHES, SANDBOX_VERSION } from '../src/sandbox.js';

const provenanceFile = (dir) => {
  const files = readdirSync(dir).filter((name) => name.endsWith('.provenance.json'));
  if (files.length !== 1) throw new Error(`expected one provenance file in ${dir}, found ${files.length}`);
  return join(dir, files[0]);
};

const MAX_RESULT_BYTES = 1024 * 1024;

// A result the sandbox job could not write (it failed before printing JSON) is an error, not a pass.
const readResult = (file) => {
  if (!file || !existsSync(file)) throw new Error('the sandbox left no result: its job log says why');
  if (statSync(file).size > MAX_RESULT_BYTES) throw new Error('the sandbox result is larger than 1 MB');
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('the sandbox result is not JSON: the sandbox job log says why');
  }
};

const commands = {
  sums: (dir, artifact, arches) => {
    const sums = Object.fromEntries(JSON.parse(arches).map((arch) => [arch, fileSums(join(dir, `${artifact}-${arch}-build`))]));
    process.stdout.write(`${JSON.stringify(sums)}\n`);
  },
  // arch is the job's own, not what the provenance says: a result is required wherever a sandbox exists.
  sandbox: (dir, arch, sums, resultFile) => {
    const { file, provenance } = checkBuild(dir, JSON.parse(sums)[arch] ?? {}, arch);
    const result = SANDBOX_ARCHES.includes(arch) ? readResult(resultFile) : null;
    writeFileSync(file, `${JSON.stringify(withSandbox(provenance, result, SANDBOX_VERSION), null, 2)}\n`);
  },
  verdict: (dir) => {
    const { id, arch, gates } = JSON.parse(readFileSync(provenanceFile(dir), 'utf8'));
    const sandboxed = gates.findings.filter((f) => /^G[45]\./.test(f.rule));
    const ran = gates.sandbox ? `sandbox ${gates.sandbox.volumio}` : 'no sandbox for this architecture';
    const lines = sandboxed.map((f) => `  ${f.severity.padEnd(7)} ${f.rule}  ${f.path ? `${f.path}  ` : ''}${f.message}`);
    process.stdout.write(`${[`${id} (${arch}), ${ran}: ${gates.errors} errors, ${gates.warnings} warnings`, ...lines].join('\n')}\n`);
    if (gates.errors && process.env.REPORT_ONLY !== 'true') process.exitCode = 1;
  },
};

const [command, ...args] = process.argv.slice(2);
if (!commands[command] || !args[0]) {
  process.stderr.write('Usage: provenance.js sums <dir> <artifact> <arches-json> | sandbox <dir> <arch> <sums-json> [result] | verdict <dir>\n');
  process.exitCode = 2;
} else {
  try {
    commands[command](...args);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}

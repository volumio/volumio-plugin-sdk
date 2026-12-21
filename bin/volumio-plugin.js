#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { check, findingLines, load } from '../src/check.js';
import { deploy, followLog, pluginLog } from '../src/deploy.js';
import { initPlugin } from '../src/init.js';
import { declaredArches, packagePlugin, preparePackage, sealPackage } from '../src/package.js';
import { publish } from '../src/publish.js';
import { SANDBOX_ARCHES, sandbox, sandboxArchOf, sandboxBaseline } from '../src/sandbox.js';
import { storeClient, storeLogin, STORE_URL } from '../src/store.js';
import { submit } from '../src/submit.js';
import { notRunHere, toolGaps } from '../src/tools.js';

const USAGE = `Usage:
  volumio-plugin init <dir> --id <id> --type <type> --function <function> --title <title> --description <text> [--author <name>] [--template <name>] [--skip-install]
  volumio-plugin check [plugin-dir ...] [--built] [--json]
  volumio-plugin package [plugin-dir] [--out <dir>] [--arch <arch>] [--report-only] [--prepare <stage> | --from <stage>]
  volumio-plugin arch [plugin-dir] [--sandbox]
  volumio-plugin deploy <device> [plugin-dir] [--arch <arch> | --zip <zip>]
  volumio-plugin logs <device> [--seconds <n>]
  volumio-plugin sandbox <zip> [--json]
  volumio-plugin publish <gated-dir>... [--version <v>]
  volumio-plugin submit [plugin-dir]
`;

const plural = (n, word) => `${n || 'no'} ${word}${n === 1 ? '' : 's'}`;

const print = (result) => {
  const count = (severity) => result.findings.filter((f) => f.severity === severity).length;
  const errors = count('error');
  const head = `${errors ? '✖' : '✔'} ${result.id ?? result.dir}: ${plural(errors, 'error')}, ${plural(count('warning'), 'warning')}`;
  return [head, ...findingLines(result.findings)].join('\n') + '\n';
};

// The rules package runs on the built package: a pass of check alone is not a pass of the build.
const notRunByCheck = (results) => {
  const rules = [...new Set(results.flatMap((r) => r.notRun ?? []))];
  return rules.length ? `Not run by check: ${rules.join(', ')}. volumio-plugin package runs them on the built package\n` : '';
};

// Strict: an unknown option, or an option whose value looks like another option, is a usage error.
const parse = (args, options = {}) => parseArgs({ args, options, allowPositionals: true });
const targetOf = (dir, arch) => {
  if (!arch) return undefined;
  const declared = declaredArches(dir);
  if (!declared.includes(arch)) throw new Error(`The plugin declares ${declared.join(', ')}, not ${arch}`);
  return arch;
};
const usage = () => {
  process.stderr.write(USAGE);
  return 2;
};

// The commit time keeps the zip reproducible; CI may set SOURCE_DATE_EPOCH instead.
const epochOf = (dir) => {
  if (process.env.SOURCE_DATE_EPOCH) return Number(process.env.SOURCE_DATE_EPOCH);
  const git = spawnSync('git', ['-C', dir, 'log', '-1', '--format=%ct'], { encoding: 'utf8' });
  const epoch = Number(git.stdout?.trim());
  if (epoch) return epoch;
  process.stderr.write('No commit time: the zip is dated now, so it is not reproducible. Run inside a git checkout or set SOURCE_DATE_EPOCH\n');
  return Math.floor(Date.now() / 1000);
};

const env = process.env;
const meta = {
  repository: env.GITHUB_REPOSITORY,
  commit: env.GITHUB_SHA,
  ref: env.GITHUB_REF,
  runId: env.GITHUB_RUN_ID,
  runAttempt: env.GITHUB_RUN_ATTEMPT,
  workflowRef: env.GITHUB_WORKFLOW_REF,
};

// A reader that stops early (volumio-plugin logs | head) closes stdout: not a failure.
const stdoutClosed = new Promise((resolve) => {
  process.stdout.on('error', (e) => {
    if (e.code !== 'EPIPE' && e.code !== 'ERR_STREAM_DESTROYED') throw e;
    resolve();
  });
});

const STORE_ENV = ['VOLUMIO_STORE_API_KEY', 'VOLUMIO_STORE_EMAIL', 'VOLUMIO_STORE_PASSWORD'];

const INIT_REQUIRED = ['id', 'type', 'function', 'title', 'description'];

const commands = {
  init(args) {
    const options = Object.fromEntries([...INIT_REQUIRED, 'author', 'template'].map((k) => [k, { type: 'string' }]));
    const { values, positionals: [dir] } = parse(args, { ...options, 'skip-install': { type: 'boolean' } });
    const missing = INIT_REQUIRED.filter((k) => !values[k]);
    if (!dir || missing.length) {
      if (missing.length) process.stderr.write(`Missing ${missing.map((k) => `--${k}`).join(', ')}. --function is an id from registry/functions.json, or a new one in lowercase with hyphens\n`);
      return usage();
    }
    const written = initPlugin(dir, values);
    process.stdout.write(written.map((f) => `  ${f}\n`).join(''));
    if (!values['skip-install']) {
      // Writes package-lock.json, which the build needs.
      // npm is a .cmd shim on Windows, which only a shell runs.
      const npm = spawnSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
      if (npm.status !== 0) return 1;
    }
    process.stdout.write(`✔ ${values.id} in ${dir}: edit volumio-plugin.json and index.js, then npm test and volumio-plugin check\n`);
    return 0;
  },
  check(args) {
    const { values, positionals: dirs } = parse(args, { built: { type: 'boolean' }, json: { type: 'boolean' } });
    const gaps = toolGaps();
    const results = (dirs.length ? dirs : ['.']).map((dir) => ({ ...check(dir, { built: values.built }), toolGaps: gaps }));
    process.stdout.write(values.json ? `${JSON.stringify(results, null, 2)}\n` : results.map((r) => (r.packageJsonWritten ? `${join(r.dir, 'package.json')} updated from volumio-plugin.json\n` : '') + print(r)).join('') + notRunByCheck(results) + notRunHere(gaps));
    return results.some((r) => r.findings.some((f) => f.severity === 'error')) ? 1 : 0;
  },
  // --prepare <stage> only builds the plugin into stage; --from <stage> only gates and zips it. The
  // Volumio build runs them in two containers, so no code of the plugin runs where the gates do.
  package(args) {
    const { values, positionals } = parse(args, {
      out: { type: 'string', default: 'dist-plugin' }, arch: { type: 'string' }, 'report-only': { type: 'boolean' },
      prepare: { type: 'string' }, from: { type: 'string' },
    });
    const dir = positionals[0] ?? '.';
    if (values.prepare && values.from) return usage();
    if (values.prepare) {
      preparePackage(dir, values.prepare, { out: values.out });
      return 0;
    }
    const options = { out: values.out, arch: targetOf(dir, values.arch), epoch: epochOf(dir), meta };
    const result = values.from ? sealPackage(dir, values.from, options) : packagePlugin(dir, options);
    process.stdout.write(print({ id: result.provenance.id, findings: result.provenance.gates.findings }));
    process.stdout.write(`${result.zip}\nsha256 ${result.sha256}\n`);
    // stdout carries only the findings, the zip and its sha256.
    process.stderr.write(notRunHere(toolGaps()));
    // --report-only: gate errors are reported, not fatal; a build that cannot run still exits 1.
    return result.ok || values['report-only'] ? 0 : 1;
  },
  // Installs on a device of the local network, starts the plugin, prints what it logged.
  async deploy(args) {
    const { values, positionals: [host, dir = '.'] } = parse(args, { zip: { type: 'string' }, arch: { type: 'string' } });
    if (!host || (values.zip && values.arch)) return usage();
    const loaded = load(dir);
    if (loaded.failure) throw new Error(loaded.failure.message);
    const plugin = { id: loaded.manifest.id, type: loaded.manifest.type };
    // Built here, unless --zip: a plugin with native modules is built for the device by scripts/build.sh.
    const out = values.zip ? undefined : mkdtempSync(join(tmpdir(), 'volumio-deploy-'));
    let result;
    try {
      let zip = values.zip;
      if (out) {
        const built = packagePlugin(dir, { out, arch: targetOf(dir, values.arch), epoch: Math.floor(Date.now() / 1000) });
        process.stdout.write(print({ id: plugin.id, findings: built.provenance.gates.findings }));
        if (!built.ok) return 1;
        zip = built.zip;
      }
      result = await deploy(host, plugin, zip, { progress: (line) => process.stdout.write(`${line}\n`) });
    } finally {
      if (out) rmSync(out, { recursive: true, force: true });
    }
    // A plugin that did not start may fail for a reason anywhere in the log: then all of it.
    const log = result.started ? pluginLog(result.log, plugin.id) : { text: result.log, hidden: 0 };
    process.stdout.write(log.text);
    if (log.hidden) process.stdout.write(`(${log.hidden} more lines about the rest of the device left out)\n`);
    process.stdout.write(result.started
      ? `✔ ${plugin.id} is running on ${host}\n`
      : `✖ ${plugin.id} did not start on ${host}: the log above says why\n`);
    return result.started ? 0 : 1;
  },
  // The device's log as it is written, until Ctrl-C or --seconds.
  async logs(args) {
    const { values, positionals: [host] } = parse(args, { seconds: { type: 'string' } });
    const seconds = values.seconds === undefined ? undefined : Number(values.seconds);
    if (!host || (seconds !== undefined && !(seconds > 0))) return usage();
    // Ctrl-C ends it in both modes, so the device's live log is switched off again.
    const interrupted = new Promise((resolve) => process.once('SIGINT', resolve));
    const until = Promise.race([...(seconds ? [sleep(seconds * 1000)] : []), interrupted, stdoutClosed]);
    await followLog(host, (text) => process.stdout.write(text), until);
    return 0;
  },
  // G4 and G5: boots a Volumio release in Docker (scripts/sandbox-image.sh), installs, starts, faults
  // and uninstalls the package there. What it changed is listed, not judged.
  async sandbox(args) {
    const { values, positionals: [zip] } = parse(args, { json: { type: 'boolean' } });
    if (!zip) return usage();
    const arch = sandboxArchOf(zip);
    process.stderr.write(`Recording what Volumio itself does on ${arch}, with the hello example\n`);
    const baseline = await sandboxBaseline({ arch });
    process.stderr.write(`Installing and starting ${zip}\n`);
    const result = await sandbox(zip, { arch, baseline });
    // The author does not choose these: the archive of the day does.
    const upgraded = result.upgraded?.length ? `  info    packages upgraded by the install: ${result.upgraded.join(', ')}\n` : '';
    // Information for the author, not findings: what the install changed, what the uninstall left.
    const listed = (title, list) => (list?.length ? `  info    ${title}:\n          ${list.join('\n          ')}\n` : '');
    const info = upgraded + listed('the install changed', result.changed) + listed('the uninstall left', result.leftAfterUninstall);
    process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : print(result) + info);
    return result.findings.some((f) => f.severity === 'error') ? 1 : 0;
  },
  async publish(args) {
    const { values, positionals: dirs } = parse(args, { version: { type: 'string' } });
    const missing = STORE_ENV.filter((k) => !env[k]);
    if (!dirs.length || missing.length) {
      if (missing.length) process.stderr.write(`Missing ${missing.join(', ')}\n`);
      return usage();
    }
    let client;
    const connect = () => {
      client ??= storeLogin({ apiKey: env.VOLUMIO_STORE_API_KEY, email: env.VOLUMIO_STORE_EMAIL, password: env.VOLUMIO_STORE_PASSWORD })
        .then((token) => storeClient({ token, url: env.VOLUMIO_STORE_URL || STORE_URL }));
      return client;
    };
    const store = {
      getPlugin: async (id) => (await connect()).getPlugin(id),
      upload: async (zip, fileName) => (await connect()).upload(zip, fileName),
      post: async (record) => (await connect()).post(record),
    };
    let result;
    try {
      result = await publish({ dirs, store, expectVersion: values.version, sleep, uuid: randomUUID, today: new Date() });
    } catch (e) {
      if (!e?.superseded) throw e;
      process.stdout.write(`Superseded: built ${e.superseded.built}, expected ${e.superseded.expected}. Nothing published.\n`);
      return 0;
    }
    if (result.skipped) {
      process.stdout.write(`Not published: ${result.skipped}.\n`);
      return 0;
    }
    process.stdout.write(`✔ ${result.id} ${result.version} published to beta: ${result.published.join(', ')}\n`);
    if (result.hidden) process.stdout.write(`Hidden until a Volumio moderator verifies ${result.id}.\n`);
    return 0;
  },
  async submit(args) {
    const { positionals: [dir = '.'] } = parse(args);
    try {
      const result = await submit({ dir });
      process.stdout.write(`✔ ${result.id} ${result.version} submitted\n${result.pr ? `  ${result.pr}\n` : ''}`);
      return 0;
    } catch (e) {
      process.stderr.write(`✖ ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  },
  // --sandbox: only the architectures that have a G4/G5 sandbox.
  arch(args) {
    const { values, positionals: [dir = '.'] } = parse(args, { sandbox: { type: 'boolean' } });
    const arches = declaredArches(dir).filter((arch) => !values.sandbox || SANDBOX_ARCHES.includes(arch));
    process.stdout.write(`${JSON.stringify(arches)}\n`);
    return 0;
  },
};

const [command, ...args] = process.argv.slice(2);
if (['help', '--help', '-h'].includes(command) || args.some((a) => a === '--help' || a === '-h')) {
  process.stdout.write(USAGE);
} else if (!commands[command]) {
  process.exitCode = usage();
} else {
  try {
    process.exitCode = await commands[command](args);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = String(e?.code).startsWith('ERR_PARSE_ARGS') ? usage() : 1;
  }
}

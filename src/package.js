import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { check, load } from './check.js';
import { runAudit } from './audit.js';
import { licenceFindings } from './licence.js';
import { toPackageJson } from './packageJson.js';
import { NOT_SHIPPED } from './ships.js';
import { severityFor } from './severity.js';

// The machine the SDK runs on. An arm64 Mac is a host, never a target: no Volumio image runs arm64.
const ARCH = { arm: 'armhf', x64: 'amd64', arm64: 'arm64' };
const TARGETS = ['armhf', 'amd64'];
const ELF_MACHINE = { 40: 'armhf', 62: 'amd64', 183: 'arm64' };
const SDK_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

/** @param {string} nodeArch process.arch */
export function archOf(nodeArch) {
  const arch = ARCH[nodeArch];
  if (!arch) throw new Error(`Unsupported architecture: ${nodeArch}`);
  return arch;
}

/** The architectures a plugin declares: the build runs once for each. @returns {string[]} */
export function declaredArches(dir) {
  const loaded = load(dir);
  if (loaded.failure) throw new Error(loaded.failure.message);
  const arches = loaded.manifest.arch ?? [];
  if (!arches.length) throw new Error('The manifest declares no architecture');
  const unknown = arches.filter((a) => !TARGETS.includes(a));
  if (unknown.length) throw new Error(`Unsupported architecture: ${unknown.join(', ')}`);
  return arches;
}

/** @param {Buffer} header the first bytes of a file @returns {string | undefined} */
export const elfArch = (header) =>
  header.length >= 20 && header.readUInt32BE(0) === 0x7f454c46 ? ELF_MACHINE[header.readUInt16LE(18)] : undefined;

// Regular files only, like the device-side submit: no symlinks, which miniunzip does not restore.
export const files = (root, rel = '') =>
  readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) return files(root, path);
    return e.isFile() ? [path] : [];
  });

const header = (path, size = 20) => {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(size);
    return buf.subarray(0, readSync(fd, buf, 0, size, 0));
  } finally {
    closeSync(fd);
  }
};

// git's test: a NUL byte in the first 8000 bytes makes a file binary.
const TEXT_PROBE_BYTES = 8000;

/**
 * Every file that ships outside node_modules and is not text, with its sha256 and, for an ELF file, its architecture.
 * npm dependencies are pinned by package-lock.json; G3 checks their native modules.
 */
const listBinaries = (dir) =>
  files(dir)
    .filter((file) => !file.split('/').includes('node_modules'))
    .sort()
    .flatMap((file) => {
      const path = join(dir, file);
      const start = header(path, TEXT_PROBE_BYTES);
      if (!start.includes(0)) return [];
      const arch = elfArch(start);
      return [{ file, sha256: createHash('sha256').update(readFileSync(path)).digest('hex'), ...(arch && { arch }) }];
    });

/**
 * Removes from the stage the plugin's own ELF files built for another architecture: each belongs to that
 * architecture's zip. node_modules stays as built: G3 judges its native modules.
 */
const dropOtherArches = (stage, target) =>
  files(stage)
    .filter((file) => !file.split('/').includes('node_modules'))
    .sort()
    .flatMap((file) => {
      const arch = elfArch(header(join(stage, file)));
      if (!arch || arch === target) return [];
      rmSync(join(stage, file));
      return [{ file, arch }];
    });

// The npm package a file belongs to: the last node_modules/<name> or node_modules/@scope/<name> in its path.
const owner = (file) => /^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1] ?? '';
// node-gyp-build loads build/ before prebuilds/: a binary there must match even when a prebuild does.
const loadedFirst = (file) => /^\/?build\//.test(file.slice(owner(file).length));

/**
 * G3: every package with native modules must have one built for the target architecture. A package may ship
 * a binary per platform and pick one at runtime (prebuilds/, gpiox_arm64.node next to gpiox_arm32.node).
 */
export function nativeFindings(dir, arch) {
  const binaries = files(dir)
    .filter((f) => f.endsWith('.node'))
    .map((file) => ({ file, found: elfArch(header(join(dir, file))) }));
  const covered = new Set(binaries.filter(({ found }) => found === arch).map(({ file }) => owner(file)));
  return binaries
    .filter(({ file, found }) => found !== arch && (loadedFirst(file) || !covered.has(owner(file))))
    .map(({ file, found }) => ({
      rule: 'G3.native-arch',
      severity: severityFor('G3.native-arch'),
      file,
      message: `native module built for ${found ?? 'an unknown architecture'}, not ${arch}`,
      fix: 'Build inside the target architecture container, as the Volumio workflow does',
    }));
}

// npm's output goes to stderr: stdout carries only what package reports (findings, zip, sha256).
const run = (cmd, args, cwd) => {
  const result = spawnSync(cmd, args, { cwd, stdio: ['ignore', 2, 'inherit'] });
  if (result.error || result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed in ${cwd}`);
};

const hasProdDeps = (pkg) => Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }).length > 0;
const needsInstall = (pkg) => hasProdDeps(pkg) || Boolean(pkg.scripts?.build);

/** Installs the production dependencies inside the package, building the plugin first if it has a build script. */
const installDependencies = (stage, pkg) => {
  if (!needsInstall(pkg)) return;
  const build = pkg.scripts?.build;
  const locked = existsSync(join(stage, 'package-lock.json'));
  const install = (prodOnly) => run('npm', [locked ? 'ci' : 'install', '--no-audit', '--no-fund', ...(prodOnly ? ['--omit=dev'] : [])], stage);
  if (build) {
    install(false);
    run('npm', ['run', 'build'], stage);
    run('npm', ['prune', '--omit=dev'], stage);
  } else {
    install(true);
  }
};

// Read from the source: npm install writes a lockfile into the stage.
const lockfileFindings = (src, pkg) => (!needsInstall(pkg) || existsSync(join(src, 'package-lock.json')) ? [] : [{
  rule: 'G3.lockfile',
  severity: severityFor('G3.lockfile'),
  file: 'package-lock.json',
  message: 'no package-lock.json: the dependencies are not reproducible',
  fix: 'Commit package-lock.json',
}]);

/** Deterministic zip: sorted entries, one fixed mtime, no extra attributes, UTC. */
const zip = (stage, target, epoch) => {
  const entries = files(stage).sort();
  for (const f of entries) utimesSync(join(stage, f), epoch, epoch);
  const result = spawnSync('zip', ['-X', '-D', '-q', '-9', target, '-@'], {
    cwd: stage,
    input: entries.join('\n'),
    env: { ...process.env, TZ: 'UTC' },
  });
  if (result.error || result.status !== 0) throw new Error(`zip failed: ${result.error?.message ?? result.stderr}`);
};

/**
 * Copies the plugin into the empty folder stage and builds it there: this runs the plugin's npm
 * scripts. The Volumio build runs it in a container of its own, so no code of the plugin runs where
 * the gates do (sealPackage).
 * @param {string} src plugin source folder
 * @param {string} stage empty folder
 * @param {{ out: string }} options the out folder, left out of the copy
 */
export function preparePackage(src, stage, { out }) {
  // An out folder inside the plugin would ship the packages built before.
  const ships = (p) => !NOT_SHIPPED.has(relative(src, p).split('/')[0]) && resolve(p) !== resolve(out);
  cpSync(src, stage, { recursive: true, filter: ships });
  installDependencies(stage, load(stage).pkg ?? {});
}

/**
 * Runs the gates on a stage preparePackage built, and writes <id>-<version>-<arch>.zip, its .sha256
 * and the provenance next to it. Runs no code of the plugin.
 * @param {string} src plugin source folder, as committed
 * @param {string} stage the built plugin
 * @param {{ out: string, arch?: string, epoch: number, meta?: Record<string, unknown>,
 *   functions?: string[] }} options
 */
export function sealPackage(src, stage, { out, arch, epoch, meta = {}, functions }) {
  const pkgFile = join(stage, 'package.json');
  const source = load(src);
  // On a machine the plugin does not declare, such as an arm64 Mac, build for one it does:
  // G3 still stops a native module built for this machine.
  const host = archOf(process.arch);
  const declared = source.manifest?.arch ?? [];
  const target = arch ?? (declared.length && !declared.includes(host) ? declared[0] : host);
  // Volumio reads package.json: with volumio-plugin.json, it is generated from volumio-plugin.json as the build left it.
  // Removed first: a link left by the build would carry the write outside the stage.
  const built = load(stage);
  if (built.source === 'manifest') {
    rmSync(pkgFile, { force: true });
    writeFileSync(pkgFile, `${JSON.stringify(toPackageJson(built.manifest, built.pkg), null, 2)}\n`);
  }
  const dropped = dropOtherArches(stage, target);
  const gates = check(stage, { built: true, functions });
  // The build can add dependencies: decide on the manifest that ships.
  const shipped = existsSync(pkgFile) ? JSON.parse(readFileSync(pkgFile, 'utf8')) : {};
  const dependencies = hasProdDeps(shipped) ? [...runAudit(stage), ...licenceFindings(stage)] : [];
  const findings = [...gates.findings, ...lockfileFindings(src, source.pkg ?? {}), ...dependencies, ...nativeFindings(stage, target)];

  const name = `${gates.id}-${gates.version}-${target}`;
  mkdirSync(out, { recursive: true });
  // zip runs in the stage folder: a relative out would resolve there.
  const zipPath = resolve(out, `${name}.zip`);
  zip(stage, zipPath, epoch);
  const sha256 = createHash('sha256').update(readFileSync(zipPath)).digest('hex');
  writeFileSync(`${zipPath}.sha256`, `${sha256}  ${name}.zip\n`);

  const count = (severity) => findings.filter((f) => f.severity === severity).length;
  const provenance = {
    id: gates.id,
    version: gates.version,
    arch: target,
    sha256,
    sdk: SDK_VERSION,
    epoch,
    source: { repository: meta.repository, commit: meta.commit, ref: meta.ref },
    build: { runId: meta.runId, runAttempt: meta.runAttempt, workflowRef: meta.workflowRef },
    binaries: listBinaries(stage),
    dropped,
    gates: { errors: count('error'), warnings: count('warning'), findings },
  };
  writeFileSync(join(out, `${name}.provenance.json`), `${JSON.stringify(provenance, null, 2)}\n`);
  return { ok: provenance.gates.errors === 0, zip: zipPath, sha256, provenance };
}

/** preparePackage then sealPackage, in one process: for a developer's own plugin. */
export function packagePlugin(src, options) {
  const stage = mkdtempSync(join(tmpdir(), 'volumio-plugin-'));
  preparePackage(src, stage, options);
  return sealPackage(src, stage, options);
}

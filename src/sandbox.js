// The G4 and G5 sandbox: boots a Volumio release in a container (the image scripts/sandbox-image.sh
// builds, published on GHCR), installs a plugin package through the backend as the web UI's upload does,
// and starts it. Then cuts the network while it runs, stops it and starts it again with the network
// still cut, for g5(); then uninstalls it, for g4Uninstall(). It checks that the plugin works; what
// the install changed and what the uninstall left are listed, not judged (#86).
// Needs Docker, and Node 22 for the socket to the backend.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { load } from './check.js';
import { install, installedPlugin, pluginLog, startWithLog, stopPlugin, uninstallPlugin } from './deploy.js';
import { changeList, g4Uninstall, parseDiff } from './g4.js';
import { g5 } from './g5.js';
import { packagePlugin } from './package.js';
import { connect } from './socketio.js';

export const SANDBOX_VERSION = '4.245';
// armhf runs natively on 64-bit ARM Linux (GitHub's ubuntu-24.04-arm runners), amd64 on x86-64;
// other hosts emulate them, slowly.
const PLATFORMS = { armhf: 'linux/arm/v7', amd64: 'linux/amd64' };
export const SANDBOX_ARCHES = Object.keys(PLATFORMS);
const ARCH = 'armhf';
/** The architecture a package was built for: package names it <id>-<version>-<arch>.zip. */
export const sandboxArchOf = (zip) => {
  const arch = basename(zip).match(/-(armhf|arm64|amd64)\.zip$/)?.[1] ?? ARCH;
  if (!PLATFORMS[arch]) throw new Error(`No sandbox for ${arch}: there is one for ${SANDBOX_ARCHES.join(' and ')}`);
  return arch;
};
// scripts/sandbox-image.sh builds them and .github/workflows/sandbox-image.yml publishes them from
// main. Pin only a digest a run on main printed. Docker pulls the image on first use.
const IMAGES = {
  armhf: 'ghcr.io/volumio/volumio-sandbox:4.245-armhf@sha256:0ec240e9169fa67478a69be3dff8d1ea189826e440effa925a5053bc4299395a',
  amd64: 'ghcr.io/volumio/volumio-sandbox:4.245-amd64@sha256:ed0093b43e384e82451ec383aa6afce79b5c2f4cad0a5faf357ccea540c14aee',
};
/** The published sandbox image for arch, pinned by digest. */
export const sandboxImage = (arch = ARCH) => IMAGES[arch];

// Cuts the sandbox's network for G5, sharing its network. Multi-arch and pinned: it runs on the
// host's own architecture, whatever the sandbox's.
const WATCHER_IMAGE = 'alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc';
const PLUGIN_ZIP = 'sandbox.zip';
const HELLO = { id: 'hello_volumio', type: 'system_controller' };
const HOSTNAME = 'volumio';
const POLL_MS = 1000;
// Services start late in a boot: the plugin starts only once the process list holds still this long.
const SETTLE_MS = 5000;
const SETTLE_MAX_MS = 2 * 60000;
const LOG_LINES = 15;

export const TIMEOUTS = {
  // systemd up and the backend answering: seconds natively, minutes under emulation.
  boot: 5 * 60000,
  watcher: 60000,
  // install.sh may apt-get install packages.
  install: 10 * 60000,
  // At boot Volumio stops waiting for a plugin's onStart after 30 seconds.
  start: 35000,
  // A fixed window after the start for what the plugin does on its own, before G5 cuts the network.
  settle: 15000,
  // G5: how long the plugin runs with the network cut before it is stopped.
  offline: 15000,
  // G5: the longest wait for a stop, then the moment given to processes a plugin stops in the background.
  stop: 60000,
  leftover: 5000,
  // uninstall.sh may apt-get remove packages.
  uninstall: 5 * 60000,
};

const lines = (text) => text.split('\n').filter(Boolean);
const run = (args, options = {}) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
const docker = (...args) => {
  const r = run(args);
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`docker ${args.slice(0, 2).join(' ')} failed: ${r.stderr.trim()}`);
  return r.stdout;
};

/** Waits for systemd to finish starting up and the process list to hold still for SETTLE_MS, at most SETTLE_MAX_MS. */
async function settle(name) {
  run(['exec', name, 'systemctl', 'is-system-running', '--wait'], { timeout: SETTLE_MAX_MS });
  const deadline = Date.now() + SETTLE_MAX_MS;
  let previous = processesOf(name).map((p) => p.args).sort().join('\n');
  while (Date.now() < deadline) {
    await sleep(SETTLE_MS);
    const current = processesOf(name).map((p) => p.args).sort().join('\n');
    if (current === previous) return;
    previous = current;
  }
}

/** Resolves with the first truthy value of check(), asked once a second; rejects after timeout. */
const until = async (check, timeout, what) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`${what} within ${timeout / 1000} s`);
    await sleep(POLL_MS);
  }
};

// Installed packages, name to version.
const packagesOf = (name) => new Map(lines(docker('exec', name, 'dpkg-query', '-W', '-f', '${Package} ${Version}\\n')).map((l) => l.split(' ')));
// The running processes: the systemd unit each runs in (from its cgroup) and its command line.
const processesOf = (name) => lines(docker('exec', name, 'ps', '-eo', 'cgroup:512=,args='))
  .map((l) => l.trim().match(/^(\S+)\s+(.*)$/))
  .filter((m) => m && !m[2].startsWith('[') && !m[2].startsWith('ps -eo'))
  .map(([, cgroup, args]) => ({ unit: cgroup.split('/').pop(), args }));
// Unit files on the system, instances folded into their template (getty@tty1.service is getty@.service).
const unitFilesOf = (name) => new Set(lines(docker('exec', name, 'systemctl', 'list-unit-files', '--no-legend', '--no-pager')).map((l) => l.split(/\s+/)[0]));
const template = (unit) => unit.replace(/@[^.]*\./, '@.');
// The plugin's processes: the backend runs the plugin's code, so what it spawns lives in
// volumio.service; and the units its install added. ponytail: a system service the plugin starts
// with systemctl and never stops is not counted. Upgrade path: compare unit states too.
const pluginProcess = (unitsBefore) => ({ unit }) => unit === 'volumio.service' || (unit.endsWith('.service') && !unitsBefore.has(template(unit)));
const systemdValue = (name, property) => run(['exec', name, 'systemctl', 'show', 'volumio', '-p', property, '--value']).stdout.trim();
// How many times the backend restarted, plus one when it is down now.
const restartsOf = (name) => Number(systemdValue(name, 'NRestarts') || 0) + (systemdValue(name, 'ActiveState') === 'active' ? 0 : 1);

// The network cut, set from the watcher, which shares the sandbox's network: new connections out,
// DNS included, are dropped, as on a network that is gone; the socket to the backend, already
// open, keeps working.
const CUT = 'iptables -A OUTPUT -o lo -j ACCEPT && iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT && iptables -A OUTPUT -j DROP';

/**
 * Boots the image with systemd and its network watcher; resolves once the backend answers.
 * @returns {Promise<{ address: string, cut: () => void, restore: () => void, remove: () => void }>}
 */
async function boot(image, platform, name, timeouts) {
  const watcher = `${name}-net`;
  const remove = () => run(['rm', '-f', watcher, name]);
  try {
    // ponytail: privileged, as systemd in Docker needs; the plugin gets root on Docker's host.
    // Fine in CI, where the VM is thrown away, and for your own plugin on your computer.
    docker('run', '-d', '-t', '--name', name, '--hostname', HOSTNAME, '--platform', platform, '--privileged', '--cgroupns=host',
      '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw', '--tmpfs', '/run', '--tmpfs', '/run/lock',
      '-p', '127.0.0.1::3000', image, '/sbin/init');
    docker('run', '-d', '--name', watcher, '--net', `container:${name}`, '--cap-add', 'NET_ADMIN',
      WATCHER_IMAGE, 'sh', '-c', 'apk add -q --no-cache iptables && exec sleep infinity');
    await until(() => run(['exec', watcher, 'iptables', '-S', 'OUTPUT']).status === 0, timeouts.watcher, 'The network watcher did not start');
    await until(() => run(['exec', name, 'curl', '-fsS', 'localhost:3000/api/v1/getState']).status === 0,
      timeouts.boot, `Volumio did not answer in ${image}`);
    await settle(name);
    return {
      address: lines(docker('port', name, '3000/tcp'))[0],
      cut: () => docker('exec', watcher, 'sh', '-c', CUT),
      restore: () => docker('exec', watcher, 'iptables', '-F', 'OUTPUT'),
      remove,
    };
  } catch (e) {
    remove();
    throw e;
  }
}

/** The sandbox before the install: its docker diff, packages and unit files. */
const snapshot = (name) => ({ diff: parseDiff(docker('diff', name)), packages: packagesOf(name), units: unitFilesOf(name) });

/** What changed since the snapshot, listed for the author: the files, and the packages the install upgraded. */
function observation(name, before) {
  const after = packagesOf(name);
  const upgraded = [...after.keys()].filter((p) => before.packages.has(p) && before.packages.get(p) !== after.get(p));
  return {
    changed: changeList(parseDiff(docker('diff', name)), before.diff),
    upgraded: upgraded.map((p) => `${p} ${before.packages.get(p)} → ${after.get(p)}`),
  };
}

/**
 * G5's run, on a plugin that started: cuts the network while it runs, stops it, looks for what it
 * left running, then starts it again with the network still cut.
 * @returns {Promise<import('./g5.js').Faults>}
 */
async function faultRun(socket, name, box, plugin, { running, unitsBefore }, restartsAtStart, timeouts) {
  const restarts = () => restartsOf(name) - restartsAtStart;
  try {
    box.cut();
    try {
      await sleep(timeouts.offline);
      const began = Date.now();
      const stopSeconds = await stopPlugin(socket, plugin, timeouts.stop).then(() => Math.round((Date.now() - began) / 1000), () => undefined);
      await sleep(timeouts.leftover);
      const before = running.map((p) => p.args);
      const leftovers = processesOf(name).filter(pluginProcess(unitsBefore)).map((p) => p.args).filter((args) => !before.includes(args));
      const startedOffline = await startWithLog(socket, plugin, { restart: false, timeouts }).then((r) => r.started);
      return { restarts: restarts(), stopSeconds, leftovers, startedOffline };
    } finally {
      box.restore();
    }
  } catch (e) {
    return { restarts: restarts(), leftovers: [], broken: e instanceof Error ? e.message : String(e) };
  }
}

/** Uninstalls the plugin and lists what is still changed since before the install. */
async function uninstallRun(socket, name, plugin, before, timeouts) {
  const error = await uninstallPlugin(socket, plugin, timeouts.uninstall).then(() => undefined, (e) => e.message);
  return error ? { error } : { left: changeList(parseDiff(docker('diff', name)), before.diff) };
}

/**
 * Installs, starts, faults and uninstalls the package in a fresh sandbox, recording what changed meanwhile.
 * @param {string} zip
 * @param {{ id: string, type: string }} plugin
 */
async function observe(zip, plugin, { arch, image = sandboxImage(arch), timeouts }) {
  const name = `volumio-sandbox-${process.pid}-${Date.now()}`;
  const platform = PLATFORMS[arch];
  const box = await boot(image, platform, name, timeouts);
  try {
    const before = snapshot(name);
    const restartsAtStart = restartsOf(name);
    // Where the web UI's upload leaves a zip. Written from inside: /tmp is a tmpfs that docker cp does not see.
    const copy = run(['exec', '-i', name, 'sh', '-c', `mkdir -p /tmp/plugins && cat > /tmp/plugins/${PLUGIN_ZIP} && chown -R volumio:volumio /tmp/plugins`],
      { input: readFileSync(zip) });
    if (copy.status !== 0) throw new Error(`Cannot copy the package into the sandbox: ${copy.stderr.trim()}`);

    const socket = await connect(box.address);
    try {
      const installError = await install(socket, plugin, `http://127.0.0.1:3000/plugin-serve/${PLUGIN_ZIP}`, timeouts)
        .then(() => undefined, (e) => e.message);
      if (installError) return { ...observation(name, before), installError, started: false, log: '' };
      const running = processesOf(name);
      const { started, seconds: startSeconds, log } = await startWithLog(socket, plugin, { restart: Boolean((await installedPlugin(socket, plugin))?.active), timeouts });
      if (started) await sleep(timeouts.settle);
      // What the install changed, before G5's faults.
      const observed = observation(name, before);
      const faults = started
        ? { ...await faultRun(socket, name, box, plugin, { running, unitsBefore: before.units }, restartsAtStart, timeouts), startSeconds }
        : { restarts: restartsOf(name) - restartsAtStart, leftovers: [], started: false };
      const uninstalled = await uninstallRun(socket, name, plugin, before, timeouts);
      return { ...observed, faults, started, log, uninstalled };
    } finally {
      socket.close();
    }
  } finally {
    box.remove();
  }
}

const unzipped = (zip) => {
  const dir = mkdtempSync(join(tmpdir(), 'volumio-sandbox-'));
  const r = spawnSync('unzip', ['-q', zip, '-d', dir], { encoding: 'utf8' });
  if (r.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`Cannot unzip ${zip}: ${r.error?.message ?? r.stderr.trim()}`);
  }
  return dir;
};

// A finding is the same in two runs when its rule and path, or its first line with numbers left out, are.
const key = (f) => `${f.rule} ${f.path ?? f.message.split('\n')[0].replace(/\d+/g, '#')}`;
const folderOf = (f) => `${f.rule} ${dirname(f.path)}`;
/**
 * The errors of the first run that the second shows too; warnings stay. A name made at run time
 * (mktemp, a timestamp, a pid) differs between the runs: an error with no match stands when the
 * second run has an error with no match of the same rule in the same folder.
 */
export const confirmed = (first, second) => {
  const seen = new Set(second.map(key));
  const firstKeys = new Set(first.map(key));
  const unmatched = new Set(second.filter((f) => f.severity === 'error' && f.path && !firstKeys.has(key(f))).map(folderOf));
  return first.filter((f) => f.severity !== 'error' || seen.has(key(f)) || (f.path && unmatched.has(folderOf(f))));
};

/** @typedef {{ faults?: import('./g5.js').Faults }} Baseline */

/** Two baseline runs as one: the most restarts either had, and every process either left running. @returns {Baseline} */
export function mergeBaselines(a, b) {
  const union = (x = [], y = []) => [...new Set([...x, ...y])];
  return {
    faults: a.faults && b.faults && { ...a.faults, restarts: Math.max(a.faults.restarts, b.faults.restarts), leftovers: union(a.faults.leftovers, b.faults.leftovers) },
  };
}

/** Every G4 and G5 finding of one run. */
function findingsOf(manifest, { faults, installError, started, log, uninstalled }, baseline, timeouts) {
  const tail = (text) => lines(text).slice(-LOG_LINES).join('\n');
  // A plugin that declares the hardware it needs gets a warning: the sandbox has none, G7 decides on real devices.
  const hardware = manifest.hardware ?? [];
  return [
    ...(installError ? [{ rule: 'G4.install', severity: 'error', message: `Volumio could not install it\n${tail(installError)}`, fix: 'Run install.sh on a device and read its output' }] : []),
    ...(!installError && !started ? [{
      rule: 'G4.start', severity: hardware.length ? 'warning' : 'error',
      message: `it did not start in the sandbox within ${timeouts.start / 1000} s\n${tail(pluginLog(log, manifest.id).text)}`,
      fix: hardware.length
        ? `The sandbox has none of the hardware it declares (${hardware.join(', ')}): G7 decides on real devices`
        : 'Run volumio-plugin deploy on a device and read the log; if the plugin needs hardware, declare it in hardware',
    }] : []),
    ...(faults ? g5(faults, { baseline: baseline?.faults }) : []),
    ...(uninstalled ? g4Uninstall(uninstalled) : []),
  ];
}

/**
 * G4 and G5 in the sandbox: installs and starts the package, judges how it runs, stops and starts
 * with the network cut, then uninstalls it. What the install changed (changed) and what the
 * uninstall left (leftAfterUninstall) are listed, not judged. An error stands only when a second
 * run in a fresh sandbox shows it too: one sample can catch the sandbox's own noise.
 * @param {string} zip  a package built by `volumio-plugin package` for arch
 * @param {{ arch?: string, image?: string, baseline?: Baseline, timeouts?: typeof TIMEOUTS }} [options]
 *   baseline: what sandboxBaseline() recorded, so that what Volumio itself leaves running or restarts is left out
 */
export async function sandbox(zip, { arch = sandboxArchOf(zip), image, baseline, timeouts = TIMEOUTS } = {}) {
  const dir = unzipped(zip);
  let loaded;
  try {
    loaded = load(dir);
    if (loaded.failure) return { findings: [loaded.failure] };
    // The backend refuses a plugin without install.sh (executeInstallationScript).
    if (!existsSync(join(dir, 'install.sh'))) {
      return { id: loaded.manifest.id, source: loaded.source, findings: [{ rule: 'G4.install', severity: 'error', message: 'install.sh is missing: Volumio refuses the install', fix: 'Add an install.sh, even an empty one' }] };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const { manifest, source } = loaded;
  const plugin = { id: manifest.id, type: manifest.type };
  const options = { arch, image, timeouts };
  const first = await observe(zip, plugin, options);
  let findings = findingsOf(manifest, first, baseline, timeouts);
  let runs = 1;
  if (findings.some((f) => f.severity === 'error')) {
    findings = confirmed(findings, findingsOf(manifest, await observe(zip, plugin, options), baseline, timeouts));
    runs = 2;
  }
  const { changed, uninstalled, faults, started, log, upgraded } = first;
  return { id: manifest.id, source, findings, changed, leftAfterUninstall: uninstalled?.left, faults, started, log, upgraded, runs };
}

/**
 * What Volumio itself leaves running and how often its backend restarts while it installs, starts,
 * stops and uninstalls a plugin that does nothing on its own: the hello example through the same
 * steps, twice. Pass it to sandbox().
 * @returns {Promise<Baseline>}
 */
export async function sandboxBaseline({ arch = ARCH, image, timeouts = TIMEOUTS } = {}) {
  const out = mkdtempSync(join(tmpdir(), 'volumio-baseline-'));
  try {
    // Packaged like any plugin: the zip carries its node_modules (kew).
    const { zip } = packagePlugin(fileURLToPath(new URL('../examples/hello', import.meta.url)), { out, epoch: Math.floor(Date.now() / 1000) });
    if (!zip || !existsSync(zip)) throw new Error('Cannot package the hello example');
    const once = async () => {
      const { faults, installError, started } = await observe(zip, HELLO, { arch, image, timeouts });
      if (installError || !started) throw new Error(`The hello example did not ${installError ? 'install' : 'start'} in the sandbox: ${installError ?? 'see the log'}`);
      return { faults };
    };
    return mergeBaselines(await once(), await once());
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

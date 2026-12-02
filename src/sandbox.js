// The G4 and G5 sandbox: boots a Volumio release in a container (the image scripts/sandbox-image.sh
// builds), installs a plugin package through the backend as the web UI's upload does, starts it,
// and hands what changed to g4(). Then stops it and starts it with the network cut, for g5().
// Needs Docker, and Node 22 for the socket to the backend.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { load } from './check.js';
import { install, installedPlugin, pluginLog, startWithLog, stopPlugin } from './deploy.js';
import { g4, parseDiff } from './g4.js';
import { g5 } from './g5.js';
import { packagePlugin } from './package.js';
import { connect } from './socketio.js';

export const SANDBOX_VERSION = '4.245';
// ponytail: armhf only, the architecture most devices run. 64-bit ARM Linux hosts (GitHub's
// ubuntu-24.04-arm runners) run it natively; others emulate it, slowly.
const PLATFORMS = { armhf: 'linux/arm/v7' };
export const SANDBOX_ARCHES = Object.keys(PLATFORMS);
const ARCH = 'armhf';
/** The image scripts/sandbox-image.sh builds for arch. */
export const sandboxImage = (arch = ARCH) => `volumio-sandbox:${SANDBOX_VERSION}-${arch}`;

// Watches the DNS queries of the sandbox, sharing its network. Multi-arch and pinned: it runs on
// the host's own architecture, whatever the sandbox's.
const WATCHER_IMAGE = 'alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc';
const PLUGIN_ZIP = 'sandbox.zip';
// The sandbox's own name: the backend looks itself up, which is no host the plugin contacts.
const HOSTNAME = 'volumio';
const own = (host) => host === HOSTNAME || host === `${HOSTNAME}.local`;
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
  // ponytail: a fixed window after the start for what the plugin does on its own; a plugin that
  // calls home later is missed. Upgrade path: keep watching through G5's run.
  settle: 15000,
  // G5: the longest wait for a stop, then the moment given to processes a plugin stops in the background.
  stop: 60000,
  leftover: 5000,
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

const QUERY = / (?:A|AAAA)\? (\S+?)\.? \(/;
/** The names a tcpdump capture of DNS traffic looked up, once each, in the order seen. */
export const parseDns = (text) => [...new Set(lines(text).map((l) => l.match(QUERY)?.[1]?.toLowerCase()).filter(Boolean))];

// Installed packages, name to version.
const packagesOf = (name) => new Map(lines(docker('exec', name, 'dpkg-query', '-W', '-f', '${Package} ${Version}\\n')).map((l) => l.split(' ')));
// Links update-alternatives keeps (/usr/bin/open -> /etc/alternatives/open): package scripts make them.
const alternativeLinks = (name) => lines(run(['exec', name, 'find', '/usr', '/etc', '-xdev', '-lname', '/etc/alternatives/*']).stdout);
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
// DNS included, are refused; the socket to the backend, already open, keeps working.
const CUT = 'iptables -A OUTPUT -o lo -j ACCEPT && iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT && iptables -A OUTPUT -j REJECT';

/**
 * Boots the image with systemd and its DNS watcher; resolves once the backend answers.
 * @returns {Promise<{ address: string, dnsLines: () => string[], cut: () => void, restore: () => void, remove: () => void }>}
 */
async function boot(image, platform, name, timeouts) {
  const watcher = `${name}-dns`;
  const remove = () => run(['rm', '-f', watcher, name]);
  try {
    // ponytail: privileged, as systemd in Docker needs; the plugin gets root on Docker's host.
    // Fine in CI, where the VM is thrown away, and for your own plugin on your computer.
    docker('run', '-d', '-t', '--name', name, '--hostname', HOSTNAME, '--platform', platform, '--privileged', '--cgroupns=host',
      '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw', '--tmpfs', '/run', '--tmpfs', '/run/lock',
      '-p', '127.0.0.1::3000', image, '/sbin/init');
    docker('run', '-d', '--name', watcher, '--net', `container:${name}`, '--cap-add', 'NET_RAW', '--cap-add', 'NET_ADMIN',
      WATCHER_IMAGE, 'sh', '-c', 'apk add -q --no-cache tcpdump iptables && exec tcpdump -l -n -i any udp port 53');
    // tcpdump tells on stderr when it listens; the packets go to stdout.
    await until(() => run(['logs', watcher]).stderr.includes('listening on'), timeouts.watcher, 'The DNS watcher did not start');
    await until(() => run(['exec', name, 'curl', '-fsS', 'localhost:3000/api/v1/getState']).status === 0,
      timeouts.boot, `Volumio did not answer in ${image}`);
    await settle(name);
    return {
      address: lines(docker('port', name, '3000/tcp'))[0],
      dnsLines: () => lines(run(['logs', watcher]).stdout),
      cut: () => docker('exec', watcher, 'sh', '-c', CUT),
      restore: () => docker('exec', watcher, 'iptables', '-F', 'OUTPUT'),
      remove,
    };
  } catch (e) {
    remove();
    throw e;
  }
}

/**
 * G5's run, on a plugin that started: stops it, looks for what it left running, then starts it
 * again with the network cut.
 * @returns {Promise<import('./g5.js').Faults>}
 */
async function faultRun(socket, name, box, plugin, { running, unitsBefore }, restartsAtStart, timeouts) {
  try {
    const began = Date.now();
    const stopSeconds = await stopPlugin(socket, plugin, timeouts.stop).then(() => Math.round((Date.now() - began) / 1000), () => undefined);
    await sleep(timeouts.leftover);
    const before = running.map((p) => p.args);
    const leftovers = processesOf(name).filter(pluginProcess(unitsBefore)).map((p) => p.args).filter((args) => !before.includes(args));
    box.cut();
    const startedOffline = await startWithLog(socket, plugin, { restart: false, timeouts }).then((r) => r.started).finally(box.restore);
    return { restarts: restartsOf(name) - restartsAtStart, stopSeconds, leftovers, startedOffline };
  } catch (e) {
    return { restarts: restartsOf(name) - restartsAtStart, leftovers: [], broken: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Installs and starts the package in a fresh sandbox, records what changed meanwhile, then runs G5's faults.
 * @param {string} zip
 * @param {{ id: string, type: string }} plugin
 * @returns {Promise<{ observation: import('./g4.js').Observation, faults?: import('./g5.js').Faults, installError?: string, started: boolean, log: string }>}
 */
async function observe(zip, plugin, { arch, image = sandboxImage(arch), timeouts }) {
  const name = `volumio-sandbox-${process.pid}-${Date.now()}`;
  const box = await boot(image, PLATFORMS[arch], name, timeouts);
  try {
    const before = packagesOf(name);
    const unitsBefore = unitFilesOf(name);
    const since = box.dnsLines().length;
    const restartsAtStart = restartsOf(name);
    // Where the web UI's upload leaves a zip. Written from inside: /tmp is a tmpfs that docker cp does not see.
    const copy = run(['exec', '-i', name, 'sh', '-c', `mkdir -p /tmp/plugins && cat > /tmp/plugins/${PLUGIN_ZIP} && chown -R volumio:volumio /tmp/plugins`],
      { input: readFileSync(zip) });
    if (copy.status !== 0) throw new Error(`Cannot copy the package into the sandbox: ${copy.stderr.trim()}`);

    const socket = await connect(box.address);
    try {
      const installError = await install(socket, plugin, `http://127.0.0.1:3000/plugin-serve/${PLUGIN_ZIP}`, timeouts)
        .then(() => undefined, (e) => e.message);
      const running = installError ? [] : processesOf(name);
      const { started, log } = installError
        ? { started: false, log: '' }
        : await startWithLog(socket, plugin, { restart: Boolean((await installedPlugin(socket, plugin))?.active), timeouts });
      if (started) await sleep(timeouts.settle);

      // G4's facts first: G5's faults must not show up in them.
      const after = packagesOf(name);
      const packages = [...after.keys()].filter((p) => !before.has(p));
      // An upgraded package's files are the package's too; G4.apt judges only the new ones.
      const upgraded = [...after.keys()].filter((p) => before.has(p) && before.get(p) !== after.get(p));
      const dpkgRan = packages.length + upgraded.length > 0;
      const observation = {
        changes: parseDiff(docker('diff', name)),
        packages,
        packageFiles: dpkgRan ? [...lines(docker('exec', name, 'dpkg', '-L', ...packages, ...upgraded)), ...alternativeLinks(name)] : [],
        hosts: parseDns(box.dnsLines().slice(since).join('\n')).filter((h) => !own(h)),
      };
      const faults = started ? await faultRun(socket, name, box, plugin, { running, unitsBefore }, restartsAtStart, timeouts) : undefined;
      return { observation, faults, installError, started, log };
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

/** @typedef {import('./g4.js').Observation & { faults?: import('./g5.js').Faults }} Baseline */

/**
 * G4 and G5 in the sandbox: installs and starts the package, judges what changed against its
 * manifest, then judges how it stops and how it starts with the network cut.
 * @param {string} zip  a package built by `volumio-plugin package` for arch
 * @param {{ arch?: string, image?: string, baseline?: Baseline, timeouts?: typeof TIMEOUTS }} [options]
 *   baseline: what sandboxBaseline() recorded, so that what Volumio itself does is left out
 * @returns {Promise<{ id?: string, source?: string, findings: object[], observation?: object, started?: boolean, log?: string }>}
 */
export async function sandbox(zip, { arch = ARCH, image, baseline, timeouts = TIMEOUTS } = {}) {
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
  const { observation, faults, installError, started, log } = await observe(zip, plugin, { arch, image, timeouts });

  const severity = source === 'v1' ? 'warning' : 'error';
  const tail = (text) => lines(text).slice(-LOG_LINES).join('\n');
  const findings = [
    ...(installError ? [{ rule: 'G4.install', severity: 'error', message: `Volumio could not install it\n${tail(installError)}`, fix: 'Run install.sh on a device and read its output' }] : []),
    // A warning whatever the source: the sandbox has no audio, GPIO or display hardware, and G7 decides on real devices.
    ...(!installError && !started ? [{ rule: 'G4.start', severity: 'warning', message: `it did not start in the sandbox within ${timeouts.start / 1000} s\n${tail(pluginLog(log, plugin.id).text)}`, fix: 'If it needs hardware the sandbox lacks, nothing to do; otherwise run volumio-plugin deploy on a device and read the log' }] : []),
    ...g4(manifest, observation, { source, baseline }),
    ...(faults ? g5(faults, { source, baseline: baseline?.faults }) : []),
  ];
  return { id: manifest.id, source, findings, observation, faults, started, log };
}

/**
 * What Volumio itself changes and looks up while it installs and starts a plugin that does
 * nothing on its own: the hello example, through the same steps. Pass it to sandbox() as baseline.
 * @returns {Promise<Baseline>}
 */
export async function sandboxBaseline({ arch = ARCH, image, timeouts = TIMEOUTS } = {}) {
  const out = mkdtempSync(join(tmpdir(), 'volumio-baseline-'));
  try {
    // Packaged like any plugin: the zip carries its node_modules (kew).
    const { zip } = packagePlugin(fileURLToPath(new URL('../examples/hello', import.meta.url)), { out, epoch: Math.floor(Date.now() / 1000) });
    if (!zip || !existsSync(zip)) throw new Error('Cannot package the hello example');
    const { observation, faults, installError, started } = await observe(zip, { id: 'hello_volumio', type: 'system_controller' }, { arch, image, timeouts });
    if (installError || !started) throw new Error(`The hello example did not ${installError ? 'install' : 'start'} in the sandbox: ${installError ?? 'see the log'}`);
    return { ...observation, faults };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

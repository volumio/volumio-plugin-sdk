// The G4 sandbox: boots a Volumio release in a container (the image scripts/sandbox-image.sh
// builds), installs a plugin package through the backend as the web UI's upload does, starts it,
// and hands what changed to g4(). Needs Docker, and Node 22 for the socket to the backend.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { load } from './check.js';
import { install, installedPlugin, pluginLog, startWithLog } from './deploy.js';
import { g4, parseDiff } from './g4.js';
import { packagePlugin } from './package.js';
import { connect } from './socketio.js';

export const SANDBOX_VERSION = '4.245';
const PLATFORMS = { amd64: 'linux/amd64', armhf: 'linux/arm/v7' };
export const SANDBOX_ARCHES = Object.keys(PLATFORMS);
/** The image scripts/sandbox-image.sh builds for arch. */
export const sandboxImage = (arch) => `volumio-sandbox:${SANDBOX_VERSION}-${arch}`;
/** The faster one here: 64-bit ARM Linux hosts run armhf natively, the others amd64. */
export const defaultArch = () => (process.arch === 'arm64' ? 'armhf' : 'amd64');

// Watches the DNS queries of the sandbox, sharing its network. Multi-arch and pinned: it runs on
// the host's own architecture, whatever the sandbox's.
const WATCHER_IMAGE = 'alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc';
const PLUGIN_ZIP = 'sandbox.zip';
const POLL_MS = 1000;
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
};

const lines = (text) => text.split('\n').filter(Boolean);
const run = (args, options = {}) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
const docker = (...args) => {
  const r = run(args);
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`docker ${args.slice(0, 2).join(' ')} failed: ${r.stderr.trim()}`);
  return r.stdout;
};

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

const packagesOf = (name) => lines(docker('exec', name, 'dpkg-query', '-W', '-f', '${Package}\\n'));

/**
 * Boots the image with systemd and its DNS watcher; resolves once the backend answers.
 * @returns {Promise<{ address: string, dnsLines: () => string[], remove: () => void }>}
 */
async function boot(image, platform, name, timeouts) {
  const watcher = `${name}-dns`;
  const remove = () => run(['rm', '-f', watcher, name]);
  try {
    // ponytail: privileged, as systemd in Docker needs; the plugin gets root on Docker's host.
    // Fine in CI, where the VM is thrown away, and for your own plugin on your computer.
    docker('run', '-d', '-t', '--name', name, '--platform', platform, '--privileged', '--cgroupns=host',
      '-v', '/sys/fs/cgroup:/sys/fs/cgroup:rw', '--tmpfs', '/run', '--tmpfs', '/run/lock',
      '-p', '127.0.0.1::3000', image, '/sbin/init');
    docker('run', '-d', '--name', watcher, '--net', `container:${name}`, '--cap-add', 'NET_RAW', '--cap-add', 'NET_ADMIN',
      WATCHER_IMAGE, 'sh', '-c', 'apk add -q --no-cache tcpdump && exec tcpdump -l -n -i any udp port 53');
    // tcpdump tells on stderr when it listens; the packets go to stdout.
    await until(() => run(['logs', watcher]).stderr.includes('listening on'), timeouts.watcher, 'The DNS watcher did not start');
    await until(() => run(['exec', name, 'curl', '-fsS', 'localhost:3000/api/v1/getState']).status === 0,
      timeouts.boot, `Volumio did not answer in ${image}`);
    return { address: lines(docker('port', name, '3000/tcp'))[0], dnsLines: () => lines(run(['logs', watcher]).stdout), remove };
  } catch (e) {
    remove();
    throw e;
  }
}

/**
 * Installs and starts the package in a fresh sandbox, and records what changed meanwhile.
 * @param {string} zip
 * @param {{ id: string, type: string }} plugin
 * @returns {Promise<{ observation: import('./g4.js').Observation, installError?: string, started: boolean, log: string }>}
 */
async function observe(zip, plugin, { arch, image = sandboxImage(arch), timeouts }) {
  const name = `volumio-sandbox-${process.pid}-${Date.now()}`;
  const box = await boot(image, PLATFORMS[arch], name, timeouts);
  try {
    const before = packagesOf(name);
    const since = box.dnsLines().length;
    // Where the web UI's upload leaves a zip. Written from inside: /tmp is a tmpfs that docker cp does not see.
    const copy = run(['exec', '-i', name, 'sh', '-c', `mkdir -p /tmp/plugins && cat > /tmp/plugins/${PLUGIN_ZIP} && chown -R volumio:volumio /tmp/plugins`],
      { input: readFileSync(zip) });
    if (copy.status !== 0) throw new Error(`Cannot copy the package into the sandbox: ${copy.stderr.trim()}`);

    const socket = await connect(box.address);
    let installError;
    let started = false;
    let log = '';
    try {
      await install(socket, plugin, `http://127.0.0.1:3000/plugin-serve/${PLUGIN_ZIP}`, timeouts)
        .catch((e) => { installError = e.message; });
      if (!installError) {
        const running = Boolean((await installedPlugin(socket, plugin))?.active);
        ({ started, log } = await startWithLog(socket, plugin, { restart: running, timeouts }));
        await sleep(timeouts.settle);
      }
    } finally {
      socket.close();
    }

    const packages = packagesOf(name).filter((p) => !before.includes(p));
    const observation = {
      changes: parseDiff(docker('diff', name)),
      packages,
      packageFiles: packages.length ? lines(docker('exec', name, 'dpkg', '-L', ...packages)) : [],
      hosts: parseDns(box.dnsLines().slice(since).join('\n')),
    };
    return { observation, installError, started, log };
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

/**
 * G4 in the sandbox: installs and starts the package, then judges what changed against its manifest.
 * @param {string} zip  a package built by `volumio-plugin package` for arch
 * @param {{ arch?: string, image?: string, baseline?: import('./g4.js').Observation, timeouts?: typeof TIMEOUTS }} [options]
 *   baseline: what sandboxBaseline() recorded, so that what Volumio itself does is left out
 * @returns {Promise<{ id?: string, source?: string, findings: object[], observation?: object, started?: boolean, log?: string }>}
 */
export async function sandbox(zip, { arch = defaultArch(), image, baseline, timeouts = TIMEOUTS } = {}) {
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
  const { observation, installError, started, log } = await observe(zip, plugin, { arch, image, timeouts });

  const severity = source === 'v1' ? 'warning' : 'error';
  const tail = (text) => lines(text).slice(-LOG_LINES).join('\n');
  const findings = [
    ...(installError ? [{ rule: 'G4.install', severity: 'error', message: `Volumio could not install it\n${tail(installError)}`, fix: 'Run install.sh on a device and read its output' }] : []),
    ...(!installError && !started ? [{ rule: 'G4.start', severity, message: `it did not start within ${timeouts.start / 1000} s\n${tail(pluginLog(log, plugin.id).text)}`, fix: 'Run volumio-plugin deploy on a device and read the log' }] : []),
    ...g4(manifest, observation, { source, baseline }),
  ];
  return { id: manifest.id, source, findings, observation, started, log };
}

/**
 * What Volumio itself changes and looks up while it installs and starts a plugin that does
 * nothing on its own: the hello example, through the same steps. Pass it to sandbox() as baseline.
 * @returns {Promise<import('./g4.js').Observation>}
 */
export async function sandboxBaseline({ arch = defaultArch(), image, timeouts = TIMEOUTS } = {}) {
  const out = mkdtempSync(join(tmpdir(), 'volumio-baseline-'));
  try {
    // Packaged like any plugin: the zip carries its node_modules (kew).
    const { zip } = packagePlugin(fileURLToPath(new URL('../examples/hello', import.meta.url)), { out, epoch: Math.floor(Date.now() / 1000) });
    if (!zip || !existsSync(zip)) throw new Error('Cannot package the hello example');
    const { observation, installError, started } = await observe(zip, { id: 'hello_volumio', type: 'system_controller' }, { arch, image, timeouts });
    if (installError || !started) throw new Error(`The hello example did not ${installError ? 'install' : 'start'} in the sandbox: ${installError ?? 'see the log'}`);
    return observation;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

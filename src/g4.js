// G4: compares what a plugin did in the sandbox with what its manifest declares.
// Pure: the sandbox run collects the observations, this only judges them.

/**
 * @typedef {{ kind: 'A' | 'C' | 'D', path: string }} Change   one line of `docker diff`
 * @typedef {{ changes: Change[], packages: string[], packageFiles: string[], hosts: string[] }} Observation
 */

const UNIT_DIRS = ['/etc/systemd/system', '/lib/systemd/system', '/usr/lib/systemd/system'];
// A unit file, its enable symlink in *.wants, or a drop-in folder (mpd.service.d) that changes it.
const UNIT = /^(.+\.(service|timer|socket))(\.d)?$/;
// Paths that change on every install whatever the plugin is; apt's own state is judged by G4.apt.
// ponytail: fixed list, grown from the calibration runs; the baseline run removes the rest of the
// backend's own noise, except what it writes at random times (the updater, telemetry).
const ALWAYS = ['/tmp', '/var/tmp', '/run', '/var/log', '/data/temp', '/data/configuration/plugins.json', '/data/telemetry',
  '/data/updatesHistoryFile', '/data/volumio-update.tmp', '/var/lib/mpd/tag_cache',
  '/var/lib/apt', '/var/cache/apt', '/var/lib/dpkg', '/var/cache/debconf', '/var/cache/ldconfig', '/etc/ld.so.cache',
  // Caches of the tools install.sh runs as root.
  '/root/.npm', '/root/.cache', '/root/.wget-hsts', '/root/.config/configstore', '/home/volumio/.cache',
  // PulseAudio's client state, written by whatever uses libpulse as root.
  '/root/.config/pulse'];
// What dpkg's triggers and maintainer scripts rewrite whenever a package is installed or upgraded.
const PACKAGE_SIDE_EFFECTS = ['/etc/alternatives', '/var/cache/fontconfig', '/usr/share/icons', '/usr/share/mime',
  '/usr/share/glib-2.0/schemas/gschemas.compiled', '/usr/share/applications/mimeinfo.cache', '/usr/share/info/dir',
  '/usr/lib/udev/hwdb.bin', '/var/lib/systemd/deb-systemd-helper-enabled', '/var/lib/systemd/deb-systemd-user-helper-enabled',
  // Users and groups a package's postinst adds.
  ...['passwd', 'shadow', 'group', 'gshadow'].flatMap((f) => [`/etc/${f}`, `/etc/${f}-`])];
const PACKAGE_CACHES = [
  /^\/usr\/lib\/[^/]+\/(gio\/modules\/giomodule\.cache|gtk-[23]\.0\/[^/]+\/immodules\.cache|gdk-pixbuf-2\.0\/[^/]+\/loaders\.cache|vlc\/plugins\/plugins\.dat)$/,
  // Python byte code py3compile writes for a Debian package.
  /^\/usr\/lib\/python3\/dist-packages\/(.+\/)?__pycache__(\/|$)/,
];
// Hosts the backend calls at random times (updates, telemetry, Volumio's cloud API, TuneIn's
// directory for its own radio source), and apt's archives: what apt installs is judged by G4.apt.
const ALWAYS_HOSTS = ['pushupdates.volumio.org', 'updater2.volumio.org', 'api.mixpanel.com', 'time.is', 'prod.vlmapi.io', 'opml.radiotime.com',
  'archive.raspberrypi.com', 'archive.raspbian.org', 'raspbian.raspberrypi.org', 'deb.debian.org', 'security.debian.org'];
// Bookworm merges /bin, /sbin and /lib into /usr: dpkg lists /bin/bzip2 where docker diff shows /usr/bin/bzip2.
const MERGED = /^\/(bin|sbin|lib|lib32|lib64|libx32)(\/|$)/;
const canonical = (path) => path.replace(MERGED, '/usr/$1$2');

/** Parses `docker diff` output. */
export const parseDiff = (text) =>
  text.split('\n').filter(Boolean).map((line) => ({ kind: /** @type {Change['kind']} */ (line[0]), path: line.slice(2) }));

const under = (path, root) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
const underAny = (path, roots) => roots.some((root) => under(path, root));
// *.example.com covers every subdomain, not example.com itself.
const hostMatches = (host, pattern) => (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern);
const minus = (list, baseline = []) => list.filter((x) => !baseline.includes(x));

// docker diff marks every parent of a change as changed (C): keep only real changes.
const leaves = (changes) =>
  changes.filter((c) => c.kind !== 'C' || !changes.some((o) => o !== c && under(o.path, c.path)));
// One finding for a new folder, not one per file inside it.
const topmost = (paths) => paths.filter((p) => !paths.some((o) => o !== p && under(p, o)));

const unitsOf = (paths) =>
  [...new Set(paths.filter((p) => underAny(p, UNIT_DIRS)).flatMap((p) => p.split('/').map((s) => s.match(UNIT)?.[1]).filter(Boolean)))];

/**
 * Every finding is an error, whatever file the plugin's manifest comes from: a plugin with only a
 * package.json declares nothing, so what it does outside its folder fails until it declares it.
 * @param {Record<string, any>} manifest  the plugin's manifest, as check.js loads it
 * @param {Observation} run               the sandbox with the plugin installed and started
 * @param {{ baseline?: Observation }} [options]  baseline: the same sandbox without the plugin
 */
export function g4(manifest, run, { baseline } = {}) {
  const finding = (rule, message, fix, path) => ({ rule, severity: 'error', message, fix, ...(path && { path }) });
  const declared = { network: [], ...manifest, system: { apt: [], services: [], writes: [], ...manifest.system } };
  const own = [`/data/plugins/${manifest.type}/${manifest.id}`, `/data/configuration/${manifest.type}/${manifest.id}`];

  const paths = (changes) => leaves(changes).map((c) => canonical(c.path));
  const changed = minus(paths(run.changes), baseline && paths(baseline.changes));
  const packageFiles = run.packageFiles.map(canonical);
  // A unit a package ships, and its enable links, are the package's: G4.apt judges it.
  const packageUnits = unitsOf(packageFiles);
  const units = unitsOf(changed).filter((u) => !packageUnits.includes(u));
  const packages = minus(run.packages, baseline?.packages);
  const hosts = minus(run.hosts, [...(baseline?.hosts ?? []), ...ALWAYS_HOSTS]);

  // Units are judged by G4.service, so the systemd folders are left out of G4.write.
  const dpkgRan = packageFiles.length > 0;
  const allowed = [...own, ...ALWAYS, ...UNIT_DIRS, ...declared.system.writes, ...(dpkgRan ? PACKAGE_SIDE_EFFECTS : [])];
  // A folder created on the way to an allowed path (/data/plugins/<type>) is part of it.
  const writes = topmost(changed.filter((p) =>
    !underAny(p, allowed) && !allowed.some((root) => under(root, p)) && !packageFiles.includes(p) && !(dpkgRan && PACKAGE_CACHES.some((cache) => cache.test(p)))));

  return [
    ...packages.filter((p) => !declared.system.apt.includes(p)).map((p) =>
      finding('G4.apt', `installs the package ${p}`, 'Add it to system.apt')),
    ...units.filter((u) => !declared.system.services.includes(u)).map((u) =>
      finding('G4.service', `adds or changes the systemd unit ${u}`, 'Add it to system.services')),
    ...writes.map((p) =>
      finding('G4.write', `writes ${p}`, 'Add the path to system.writes, or keep the files in the plugin folder', p)),
    ...hosts.filter((h) => !declared.network.some((pattern) => hostMatches(h, pattern))).map((h) =>
      finding('G4.network', `contacts ${h}`, 'Add the host to network')),
  ];
}

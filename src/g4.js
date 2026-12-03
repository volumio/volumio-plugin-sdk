// G4: compares what a plugin did in the sandbox with what its manifest declares.
// Pure: the sandbox run collects the observations, this only judges them.

/**
 * @typedef {{ kind: 'A' | 'C' | 'D', path: string }} Change   one line of `docker diff`
 * @typedef {{ file: string, added: string[], changed: string[], removed: string[] }} AccountChanges   entries of an account file, by name
 * @typedef {{ name: string, target: string, manual: boolean }} Alternative   an update-alternatives selection new or changed since before the install
 * @typedef {{
 *   changes: Change[],
 *   packages: string[],                    packages new since before the install
 *   autoPackages?: string[],               of those, the ones apt marks automatic: dependencies
 *   removed?: string[],                    packages that shipped and are gone
 *   packageFiles: string[],                files of the new and upgraded packages, and the old files of the upgraded and removed ones
 *   dpkgWritten?: string[],                changed paths whose ctime falls inside a run of dpkg
 *   imageFolders?: string[],               declared writes that were folders of the image before the install
 *   shippedUnits?: string[],               unit files on the system before the install
 *   hashes?: Record<string, string|null>,  sha256 of each file the baseline changed; null where its two runs differ
 *   accounts?: AccountChanges[],
 *   alternatives?: Alternative[],
 *   alternativeLinks?: { link: string, name: string }[],
 *   pluginsJson?: string[],                plugins.json entries (type.id) added, changed or removed
 *   hosts: string[],                       names looked up, and addresses connected to, by name where a lookup gave one
 * }} Observation
 */

const UNIT_DIRS = ['/etc/systemd/system', '/usr/lib/systemd/system'];
// A unit file, its link in *.wants or *.requires, or a drop-in folder (mpd.service.d) that changes it.
const UNIT = /^(.+\.(service|socket|timer|mount|automount|swap|path|target|slice|scope|device))(\.d)?$/;
const PLUGINS_JSON = '/data/configuration/plugins.json';
// Paths that change on every install whatever the plugin is; apt's own state is judged by G4.apt.
// ponytail: fixed list, grown from the calibration runs; the baseline run removes the rest of the
// backend's own noise, except what it writes at random times (the updater, telemetry).
const ALWAYS = ['/tmp', '/run', '/var/log', '/data/temp', '/data/telemetry',
  '/data/updatesHistoryFile', '/data/volumio-update.tmp', '/var/lib/mpd/tag_cache',
  '/var/lib/apt', '/var/cache/apt', '/var/lib/dpkg', '/var/cache/debconf', '/var/cache/ldconfig', '/etc/ld.so.cache',
  // Caches of the tools install.sh runs: npm and pip downloads, which G2 reads install.sh for.
  '/root/.npm', '/root/.cache', '/root/.wget-hsts', '/root/.config/configstore', '/home/volumio/.npm', '/home/volumio/.cache',
  // PulseAudio's client state, written by whatever uses libpulse as root.
  '/root/.config/pulse'];
const ACCOUNT_FILES = ['passwd', 'shadow', 'group', 'gshadow'].map((f) => `/etc/${f}`);
// Judged by their entries, not as files: the account files with their backups and lock, the
// alternatives, and plugins.json.
const BY_ENTRY = [...ACCOUNT_FILES, ...ACCOUNT_FILES.map((f) => `${f}-`), '/etc/.pwd.lock', '/etc/alternatives', PLUGINS_JSON];
// Hosts the backend calls at random times (updates, telemetry, Volumio's cloud API, TuneIn's
// directory for its own radio source), and apt's archives: what apt installs is judged by G4.apt.
const ALWAYS_HOSTS = ['pushupdates.volumio.org', 'updater2.volumio.org', 'api.mixpanel.com', 'time.is', 'prod.vlmapi.io', 'opml.radiotime.com',
  'archive.raspberrypi.com', 'archive.raspbian.org', 'raspbian.raspberrypi.org', 'deb.debian.org', 'security.debian.org'];
// Bookworm merges /bin, /sbin and /lib into /usr: dpkg lists /bin/bzip2 where docker diff shows /usr/bin/bzip2.
const MERGED = /^\/(bin|sbin|lib|lib32|lib64|libx32)(\/|$)/;
export const canonical = (path) => path.replace(MERGED, '/usr/$1$2');

/** Parses `docker diff` output. */
export const parseDiff = (text) =>
  text.split('\n').filter(Boolean).map((line) => ({ kind: /** @type {Change['kind']} */ (line[0]), path: line.slice(2) }));

const under = (path, root) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
const underAny = (path, roots) => roots.some((root) => under(path, root));
// *.example.com covers every subdomain, not example.com itself.
const hostMatches = (host, pattern) => (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern);
const isAddress = (host) => /^[\d.]+$/.test(host) || host.includes(':');
const minus = (list, baseline = []) => list.filter((x) => !baseline.includes(x));
const VERB = { A: 'adds', C: 'changes', D: 'deletes' };

// docker diff marks every parent of a change as changed (C): keep only real changes.
const leaves = (changes) =>
  changes.filter((c) => c.kind !== 'C' || !changes.some((o) => o !== c && under(o.path, c.path)))
    .map((c) => ({ kind: c.kind, path: canonical(c.path) }));
// One finding for a new folder, not one per file inside it.
const topmost = (changes) => changes.filter((c) => c.kind !== 'A' || !changes.some((o) => o !== c && o.kind === 'A' && under(c.path, o.path)));

/** The unit a path in a unit folder belongs to: the file itself, its link in *.wants, or its drop-in. */
const unitOf = (path) => {
  const dir = UNIT_DIRS.find((d) => path !== d && under(path, d));
  return dir && path.slice(dir.length + 1).split('/').map((s) => s.match(UNIT)?.[1]).find(Boolean);
};
// Instances fold into their template: getty@tty2.service is getty@.service.
const template = (unit) => unit.replace(/@[^.]*\./, '@.');

/** The entries of an account file (passwd, group...) added, changed or removed, by name. @returns {AccountChanges} */
export function accountChanges(file, before, after) {
  const entries = (text) => new Map(text.split('\n').filter(Boolean).map((l) => [l.split(':')[0], l]));
  const [b, a] = [entries(before), entries(after)];
  return {
    file,
    added: [...a.keys()].filter((n) => !b.has(n)),
    changed: [...a.keys()].filter((n) => b.has(n) && b.get(n) !== a.get(n)),
    removed: [...b.keys()].filter((n) => !a.has(n)),
  };
}

/** The plugins.json entries (type.id) added, changed or removed. */
export function pluginsJsonChanges(before, after) {
  const keys = (o) => Object.entries(o ?? {}).flatMap(([type, plugins]) => Object.keys(plugins ?? {}).map((id) => `${type}.${id}`));
  const entry = (o, key) => JSON.stringify(o?.[key.split('.')[0]]?.[key.slice(key.indexOf('.') + 1)]);
  return [...new Set([...keys(before), ...keys(after)])].filter((k) => entry(before, k) !== entry(after, k));
}

/**
 * The runs of dpkg in its log: from each "startup" line to the last line before the next one.
 * @param {string} log     /var/log/dpkg.log, local time
 * @param {string} offset  the sandbox's UTC offset, as `date +%z` prints it (+0100)
 * @returns {[number, number][]} [start, end] in seconds since the epoch
 */
export function dpkgWindows(log, offset) {
  const iso = `${offset.slice(0, 3)}:${offset.slice(3)}`;
  const windows = [];
  for (const line of log.split('\n')) {
    const m = line.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) (\S+)/);
    if (!m) continue;
    const at = Date.parse(`${m[1]}T${m[2]}${iso}`) / 1000;
    if (m[3] === 'startup') windows.push([at, at]);
    else if (windows.length) windows.at(-1)[1] = at;
  }
  return windows;
}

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
  // A folder of the image would open everything beneath it: only files and new folders count.
  const folders = declared.system.writes.filter((w) => (run.imageFolders ?? []).includes(w));
  const writes = minus(declared.system.writes, folders);
  const dpkgRan = run.packageFiles.length > 0;
  const packageFiles = run.packageFiles.map(canonical);
  const packageUnits = packageFiles.map(unitOf).filter(Boolean);
  const shippedUnits = (run.shippedUnits ?? []).map(template);
  const aampp = (declared.permissions ?? []).includes('aampp');

  // What the baseline changed the same way is Volumio's: same path and kind, and the same content
  // unless its own two runs disagreed on it.
  const fromBaseline = baseline ? leaves(baseline.changes) : [];
  const sameAsBaseline = (c) => fromBaseline.some((b) => b.path === c.path && b.kind === c.kind) &&
    (baseline.hashes?.[c.path] == null || baseline.hashes[c.path] === run.hashes?.[c.path]);

  // An alternative is the package's when apt chose it (auto) and it points into a package of the run.
  const alternatives = run.alternatives ?? [];
  const packageAlternative = (a) => !a.manual && packageFiles.includes(canonical(a.target));
  const okAlternatives = alternatives.filter(packageAlternative).map((a) => a.name);
  const okLinks = (run.alternativeLinks ?? []).filter((l) => okAlternatives.includes(l.name)).map((l) => canonical(l.link));

  const excused = (c) => {
    if (underAny(c.path, [...own, ...ALWAYS, ...BY_ENTRY]) || okLinks.includes(c.path) || packageFiles.includes(c.path)) return true;
    if (c.kind === 'D') return false;
    if (dpkgRan && (run.dpkgWritten ?? []).map(canonical).includes(c.path)) return true;
    if (aampp && c.path === '/etc/asound.conf') return true;
    if (underAny(c.path, writes)) return true;
    // A folder created on the way to an allowed path (/data/plugins/<type>) is part of it.
    return c.kind === 'A' && [...own, ...ALWAYS, ...writes].some((root) => under(root, c.path));
  };
  const shippedUnit = (c) => {
    const unit = unitOf(c.path);
    return unit && shippedUnits.includes(template(unit)) ? unit : undefined;
  };
  const leafChanges = leaves(run.changes).filter((c) => !sameAsBaseline(c));
  const packageUnit = (c) => packageUnits.includes(unitOf(c.path));
  // A unit of the plugin's own is judged by G4.service; a path that changes a unit that ships is a write.
  const newUnit = (c) => (c.kind !== 'D' && !packageUnit(c) && !shippedUnit(c) ? unitOf(c.path) : undefined);
  const units = [...new Set(leafChanges.map(newUnit).filter(Boolean))];
  const changed = leafChanges.filter((c) => !packageUnit(c) && !newUnit(c) && !excused(c));

  const accountFindings = (run.accounts ?? []).filter((a) => !writes.includes(a.file)).flatMap((a) => [
    ...(dpkgRan ? [] : a.added.map((n) => finding('G4.write', `adds ${n} to ${a.file}`, 'Add the file to system.writes, or let a declared package add the user', a.file))),
    ...a.changed.map((n) => finding('G4.write', `changes ${n} in ${a.file}`, 'Leave the accounts that ship as they are, or add the file to system.writes', a.file)),
    ...a.removed.map((n) => finding('G4.write', `removes ${n} from ${a.file}`, 'Leave the accounts that ship as they are, or add the file to system.writes', a.file)),
  ]);
  const ownEntry = `${manifest.type}.${manifest.id}`;
  const pluginsJson = minus(run.pluginsJson ?? [], baseline?.pluginsJson).filter((k) => k !== ownEntry);

  const packages = minus(run.packages, [...(baseline?.packages ?? []), ...(run.autoPackages ?? [])]);
  const hosts = minus(run.hosts, [...(baseline?.hosts ?? []), ...ALWAYS_HOSTS]);
  return [
    ...packages.filter((p) => !declared.system.apt.includes(p)).map((p) =>
      finding('G4.apt', `installs the package ${p}`, 'Add it to system.apt')),
    ...minus(run.removed ?? [], baseline?.removed).map((p) =>
      finding('G4.apt', `removes the package ${p}, which ships in the image`, 'Leave the packages that ship installed')),
    ...units.filter((u) => !declared.system.services.includes(u)).map((u) =>
      finding('G4.service', `adds or changes the systemd unit ${u}`, 'Add it to system.services')),
    ...folders.map((w) =>
      finding('G4.write', `declares ${w}, a folder that ships in the image`, 'Name each file the plugin writes there by its full path', w)),
    ...alternatives.filter((a) => !packageAlternative(a) && !writes.includes(`/etc/alternatives/${a.name}`)).map((a) =>
      finding('G4.write', `changes the alternative ${a.name} to ${a.target}`, 'Leave the alternatives that ship as they are, or add /etc/alternatives/<name> to system.writes', `/etc/alternatives/${a.name}`)),
    ...topmost(changed).map((c) => {
      const unit = shippedUnit(c);
      const what = unit ? `, which belongs to ${unit}, a unit that ships in the image` : '';
      return finding('G4.write', `${VERB[c.kind]} ${c.path}${what}`, c.kind === 'D'
        ? 'Leave what ships in the image in place: a deletion cannot be declared'
        : 'Add the path to system.writes, or keep the files in the plugin folder', c.path);
    }),
    ...accountFindings,
    ...pluginsJson.map((k) =>
      finding('G4.write', `changes the entry of ${k} in ${PLUGINS_JSON}`, 'Leave other plugins\' entries alone', PLUGINS_JSON)),
    ...hosts.filter((h) => !declared.network.some((pattern) => hostMatches(h, pattern))).map((h) =>
      finding('G4.network', `contacts ${h}`, isAddress(h) ? 'Connect to it by name, and add the name to network' : 'Add the host to network')),
  ];
}

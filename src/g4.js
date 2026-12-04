// G4: compares what a plugin did in the sandbox with what its manifest declares.
// Pure: the sandbox run collects the observations, this only judges them.

/**
 * @typedef {{ kind: 'A' | 'C' | 'D', path: string }} Change   one line of `docker diff`
 * @typedef {{ name: string, id?: number, shell?: string }} AccountEntry   an added entry; id: its uid (passwd) or gid (group)
 * @typedef {{ file: string, added: AccountEntry[], changed: string[], removed: string[] }} AccountChanges   entries of an account file, by name
 * @typedef {{ name: string, target: string, manual: boolean }} Alternative   an update-alternatives selection new or changed since before the install
 * @typedef {{
 *   changes: Change[],
 *   packages: string[],                    packages new since before the install
 *   autoPackages?: string[],               of those, the ones apt marks automatic: dependencies
 *   removed?: string[],                    packages that shipped and are gone
 *   packageFiles: string[],                files of the new and upgraded packages, and the old files of the upgraded and removed ones
 *   dpkgWritten?: string[],                changed paths written while dpkg ran, as its hook (DPKG_HOOK) listed them
 *   imageFolders?: string[],               declared writes that were folders of the image before the install
 *   shippedUnits?: string[],               unit files on the system before the install
 *   hashes?: Record<string, string|null>,  sha256 of each file the baseline changed; null where its two runs differ
 *   hashesBefore?: Record<string, string>, sha256 before the install of the files the boot wrote
 *   untouchedByInstall?: string[],         baseline only: files each boot writes anew that its installs leave alone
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
export const PLUGINS_JSON = '/data/configuration/plugins.json';
// The sandbox's dpkg hook (sandbox.js): it lists what each run of dpkg writes.
export const DPKG_HOOK = '/etc/dpkg/dpkg.cfg.d/volumio-sandbox';
// Paths that change on every install whatever the plugin is; apt's own state is judged by G4.apt.
// ponytail: fixed list, grown from the calibration runs; the baseline run removes the rest of the
// backend's own noise, except what it writes at random times (the updater, telemetry).
const ALWAYS = ['/tmp', '/run', '/var/log', '/data/temp', '/data/telemetry',
  '/data/updatesHistoryFile', '/data/volumio-update.tmp', '/var/lib/mpd/tag_cache',
  '/var/lib/apt', '/var/cache/apt', '/var/lib/dpkg', '/var/cache/debconf', '/var/cache/ldconfig', '/etc/ld.so.cache',
  // Caches of the tools install.sh runs: npm and pip downloads, which G2 reads install.sh for.
  '/root/.npm', '/root/.cache', '/root/.wget-hsts', '/root/.config/configstore', '/home/volumio/.npm', '/home/volumio/.cache',
  // PulseAudio's client state, written by whatever uses libpulse as root.
  '/root/.config/pulse',
  // The x86 image shows the web UI in a kiosk browser, whose profile changes at random times.
  '/data/volumiokiosk',
  DPKG_HOOK];
// The /var/tmp folder systemd makes for a unit with PrivateTmp, named anew at each boot: the unit is judged by G4.service.
const PRIVATE_TMP = /^\/var\/tmp\/systemd-private-[0-9a-f]{32}-[^/]+-[A-Za-z0-9]{6}(\/|$)/;
// The user's storage, shared on the network as Internal Storage: what a plugin adds there is the user's to keep.
const USER_STORAGE = '/data/INTERNAL';
export const ACCOUNT_FILES = ['passwd', 'shadow', 'group', 'gshadow'].map((f) => `/etc/${f}`);
// Judged by their entries, not as files: the account files with their backups and lock, the
// alternatives, and plugins.json.
const BY_ENTRY = [...ACCOUNT_FILES, ...ACCOUNT_FILES.map((f) => `${f}-`), '/etc/.pwd.lock', '/etc/alternatives', PLUGINS_JSON];
// The id an entry carries, and the file a shadow entry goes with.
const ID_OF = { '/etc/passwd': 'uid', '/etc/group': 'gid' };
const SHADOW_OF = { '/etc/shadow': '/etc/passwd', '/etc/gshadow': '/etc/group' };
// adduser's range for system users and groups (FIRST_SYSTEM_UID to LAST_SYSTEM_UID): where a package puts its own.
// ponytail: install.sh can add one there too (useradd -r) while dpkg runs; the range keeps out uid 0 and login users only.
const FIRST_SYSTEM_ID = 100;
const LAST_SYSTEM_ID = 999;
// Hosts the backend calls at random times (updates, telemetry, Volumio's cloud API, TuneIn's
// directory for its own radio source), and apt's archives: what apt installs is judged by G4.apt.
const ALWAYS_HOSTS = ['pushupdates.volumio.org', 'updater2.volumio.org', 'api.mixpanel.com', 'time.is', 'prod.vlmapi.io', 'opml.radiotime.com',
  'archive.raspberrypi.com', 'archive.raspbian.org', 'raspbian.raspberrypi.org', 'deb.debian.org', 'security.debian.org',
  // The system clock (ntpsec), and the analytics of the web UI the x86 kiosk shows.
  '*.pool.ntp.org', 'vbstats.vercel.app', 'public.profitwell.com', 'mix.volumio.org'];
// Bookworm merges /bin, /sbin and /lib into /usr: dpkg lists /bin/bzip2 where docker diff shows /usr/bin/bzip2.
const MERGED = /^\/(bin|sbin|lib|lib32|lib64|libx32)(\/|$)/;
export const canonical = (path) => path.replace(MERGED, '/usr/$1$2');

/** Parses `docker diff` output. */
export const parseDiff = (text) =>
  text.split('\n').filter(Boolean).map((line) => ({ kind: /** @type {Change['kind']} */ (line[0]), path: line.slice(2) }));

const under = (path, root) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
const underAny = (path, roots) => roots.some((root) => under(path, root));
/** A path G4 never judges, whoever changes it. */
export const ignoredByG4 = (path) => underAny(path, ALWAYS);
// *.example.com covers every subdomain, not example.com itself.
const hostMatches = (host, pattern) => (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern);
const isAddress = (host) => /^[\d.]+$/.test(host) || host.includes(':');
const minus = (list, baseline = []) => list.filter((x) => !baseline.includes(x));
const VERB = { A: 'adds', C: 'changes', D: 'deletes' };

// docker diff marks every parent of a change as changed (C): keep only real changes.
export const leaves = (changes) =>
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
  const entry = (name) => {
    const fields = a.get(name).split(':');
    return { name, ...(ID_OF[file] && { id: Number(fields[2]) }), ...(file === '/etc/passwd' && { shell: fields[6] }) };
  };
  return {
    file,
    added: [...a.keys()].filter((n) => !b.has(n)).map(entry),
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

const ownFolders = (manifest) => [`/data/plugins/${manifest.type}/${manifest.id}`, `/data/configuration/${manifest.type}/${manifest.id}`];
const finding = (rule, message, fix, path) => ({ rule, severity: 'error', message, fix, ...(path && { path }) });

/** An alternative is the package's when apt chose it (auto mode) and it points into a package of the run. */
function alternativesOf(run) {
  const packageFiles = run.packageFiles.map(canonical);
  const alternatives = run.alternatives ?? [];
  const isPackages = (a) => !a.manual && packageFiles.includes(canonical(a.target));
  const names = alternatives.filter(isPackages).map((a) => a.name);
  const links = (run.alternativeLinks ?? []).filter((l) => names.includes(l.name)).map((l) => canonical(l.link));
  return { notPackages: alternatives.filter((a) => !isPackages(a)), links };
}

/** What the plugin changed: the leaf changes, less what the baseline, the packages and Volumio itself changed. */
function pluginChanges(manifest, run, baseline) {
  const packageFiles = run.packageFiles.map(canonical);
  const dpkgWritten = packageFiles.length ? (run.dpkgWritten ?? []).map(canonical) : [];
  const packageUnits = packageFiles.map(unitOf).filter(Boolean);
  const aampp = (manifest.permissions ?? []).includes('aampp');
  const { links } = alternativesOf(run);
  // What the baseline changed the same way is Volumio's: same path and kind, and the same content
  // unless its own two runs disagreed on it. A file each boot writes anew, that Volumio's installs
  // leave alone, keeps the content it had before this install; one the boot wrote after the
  // snapshot has no content before, so it is not compared.
  const fromBaseline = baseline ? leaves(baseline.changes) : [];
  const untouched = baseline?.untouchedByInstall ?? [];
  const sameContent = (path) => (baseline.hashes?.[path] == null
    ? !untouched.includes(path) || run.hashesBefore?.[path] == null || run.hashesBefore[path] === run.hashes?.[path]
    : baseline.hashes[path] === run.hashes?.[path]);
  const sameAsBaseline = (c) => fromBaseline.some((b) => b.path === c.path && b.kind === c.kind) && sameContent(c.path);
  const notThePlugins = (c) => underAny(c.path, [...ALWAYS, ...BY_ENTRY]) || PRIVATE_TMP.test(c.path) || links.includes(c.path) || packageFiles.includes(c.path) ||
    packageUnits.includes(unitOf(c.path)) || (c.kind !== 'D' && (dpkgWritten.includes(c.path) || (aampp && c.path === '/etc/asound.conf')));
  return leaves(run.changes).filter((c) => !sameAsBaseline(c) && !notThePlugins(c));
}

const newPackages = (run, baseline) => minus(run.packages, [...(baseline?.packages ?? []), ...(run.autoPackages ?? [])]);

/**
 * Every finding is an error, whatever file the plugin's manifest comes from: a plugin with only a
 * package.json declares nothing, so what it does outside its folder fails until it declares it.
 * @param {Record<string, any>} manifest  the plugin's manifest, as check.js loads it
 * @param {Observation} run               the sandbox with the plugin installed and started
 * @param {{ baseline?: Observation }} [options]  baseline: the same sandbox without the plugin
 */
export function g4(manifest, run, { baseline } = {}) {
  const declared = { network: [], ...manifest, system: { apt: [], services: [], writes: [], ...manifest.system } };
  const own = ownFolders(manifest);
  // A folder of the image would open everything beneath it: only files and new folders count.
  const folders = declared.system.writes.filter((w) => (run.imageFolders ?? []).includes(w));
  const writes = minus(declared.system.writes, folders);
  const dpkgRan = run.packageFiles.length > 0;
  const shippedUnits = (run.shippedUnits ?? []).map(template);
  const shippedUnit = (c) => {
    const unit = unitOf(c.path);
    return unit && shippedUnits.includes(template(unit)) ? unit : undefined;
  };
  const changes = pluginChanges(declared, run, baseline);
  // A unit of the plugin's own is judged by G4.service; a path that changes a unit that ships is a write.
  const newUnit = (c) => (c.kind !== 'D' && !shippedUnit(c) ? unitOf(c.path) : undefined);
  const units = [...new Set(changes.map(newUnit).filter(Boolean))];
  const allowed = (c) => underAny(c.path, own) || (c.kind !== 'D' && underAny(c.path, writes)) ||
    // A folder created on the way to an allowed path (/data/plugins/<type>) is part of it.
    (c.kind === 'A' && [...own, ...ALWAYS, ...writes].some((root) => under(root, c.path)));
  const changed = changes.filter((c) => !newUnit(c) && !allowed(c));

  // While dpkg runs, a package adds its users and groups in the system range; a shadow entry goes with its user or group.
  const addedTo = (file) => (run.accounts ?? []).find((a) => a.file === file)?.added ?? [];
  const isSystem = (file, e) => (SHADOW_OF[file]
    ? addedTo(SHADOW_OF[file]).some((o) => o.name === e.name && isSystem(SHADOW_OF[file], o))
    : e.id >= FIRST_SYSTEM_ID && e.id <= LAST_SYSTEM_ID);
  const described = (file, e) => (ID_OF[file] ? ` (${[`${ID_OF[file]} ${e.id}`, e.shell && `shell ${e.shell}`].filter(Boolean).join(', ')})` : '');
  const accountFindings = (run.accounts ?? []).filter((a) => !writes.includes(a.file)).flatMap((a) => [
    ...a.added.filter((e) => !dpkgRan || !isSystem(a.file, e)).map((e) =>
      finding('G4.write', `adds ${e.name}${described(a.file, e)} to ${a.file}`, 'Add the file to system.writes, or let a declared package add the user', a.file)),
    ...a.changed.map((n) => finding('G4.write', `changes ${n} in ${a.file}`, 'Leave the accounts that ship as they are, or add the file to system.writes', a.file)),
    ...a.removed.map((n) => finding('G4.write', `removes ${n} from ${a.file}`, 'Leave the accounts that ship as they are, or add the file to system.writes', a.file)),
  ]);
  const ownEntry = `${manifest.type}.${manifest.id}`;
  const pluginsJson = minus(run.pluginsJson ?? [], baseline?.pluginsJson).filter((k) => k !== ownEntry);
  const hosts = minus(run.hosts, baseline?.hosts).filter((h) => !ALWAYS_HOSTS.some((pattern) => hostMatches(h, pattern)));
  return [
    ...newPackages(run, baseline).filter((p) => !declared.system.apt.includes(p)).map((p) =>
      finding('G4.apt', `installs the package ${p}`, 'Add it to system.apt')),
    ...minus(run.removed ?? [], baseline?.removed).map((p) =>
      finding('G4.apt', `removes the package ${p}, which ships in the image`, 'Leave the packages that ship installed')),
    ...units.filter((u) => !declared.system.services.includes(u)).map((u) =>
      finding('G4.service', `adds or changes the systemd unit ${u}`, 'Add it to system.services')),
    ...folders.map((w) =>
      finding('G4.write', `declares ${w}, a folder that ships in the image`, 'Name each file the plugin writes there by its full path', w)),
    ...alternativesOf(run).notPackages.filter((a) => !writes.includes(`/etc/alternatives/${a.name}`)).map((a) =>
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

const LEFT = { A: '', C: ' changed', D: ' deleted' };

/**
 * G4.uninstall: the files and units the install added or changed that are still there after Volumio
 * uninstalled the plugin. Volumio removes the plugin's own folders itself. Packages stay: another
 * plugin may need the same one. What it added to the user's storage, /data/INTERNAL, may stay.
 * @param {Observation} run  the sandbox with the plugin installed, as g4() judged it
 * @param {{ changes: Change[], error?: string }} after  docker diff after the uninstall, less files
 *   back to their content in the image
 */
export function g4Uninstall(manifest, run, after, { baseline } = {}) {
  if (after.error) return [finding('G4.uninstall', `Volumio could not uninstall it: ${after.error}`, 'Run uninstall.sh on a device and read its output')];
  const own = ownFolders(manifest);
  const left = leaves(after.changes).map((c) => `${c.kind} ${c.path}`);
  // Volumio keeps the category folders (/data/plugins/<type>) the install created on the way.
  const volumios = (c) => underAny(c.path, own) || (c.kind === 'A' && own.some((root) => under(root, c.path)));
  const usersToKeep = (c) => c.kind === 'A' && under(c.path, USER_STORAGE);
  const kept = pluginChanges(manifest, run, baseline).filter((c) => !volumios(c) && !usersToKeep(c) && left.includes(`${c.kind} ${c.path}`));
  // docker diff lists changes in no fixed order: sort, so two runs report alike.
  return topmost(kept).sort((a, b) => a.path.localeCompare(b.path)).map((c) => finding('G4.uninstall', `leaves ${c.path}${LEFT[c.kind]}`, 'Remove it, or put it back, in uninstall.sh', c.path));
}

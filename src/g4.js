// G4: whether Volumio installs and uninstalls the plugin. What the plugin changes on the way is
// listed for the author to read, not judged: the manifest's network and system fields are
// declarations the review reads (#86).

/** @typedef {{ kind: 'A' | 'C' | 'D', path: string }} Change   one line of `docker diff` */

// Paths that change on every install whatever the plugin is: left out of the lists, so they stay readable.
const NOISE = ['/tmp', '/run', '/var/log', '/data/temp', '/data/telemetry',
  '/data/updatesHistoryFile', '/data/volumio-update.tmp', '/var/lib/mpd/tag_cache',
  '/var/lib/apt', '/var/cache/apt', '/var/lib/dpkg', '/var/cache/debconf', '/var/cache/ldconfig', '/etc/ld.so.cache',
  '/root/.npm', '/root/.cache', '/root/.wget-hsts', '/root/.config/configstore', '/home/volumio/.npm', '/home/volumio/.cache',
  '/root/.config/pulse', '/data/volumiokiosk'];
// Bookworm merges /bin, /sbin and /lib into /usr.
const MERGED = /^\/(bin|sbin|lib|lib32|lib64|libx32)(\/|$)/;
export const canonical = (path) => path.replace(MERGED, '/usr/$1$2');

/** Parses `docker diff` output. */
export const parseDiff = (text) =>
  text.split('\n').filter(Boolean).map((line) => ({ kind: /** @type {Change['kind']} */ (line[0]), path: line.slice(2) }));

const under = (path, root) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
const line = (c) => `${c.kind} ${c.path}`;

// docker diff marks every parent of a change as changed (C): keep only real changes.
export const leaves = (changes) =>
  changes.filter((c) => c.kind !== 'C' || !changes.some((o) => o !== c && under(o.path, c.path)))
    .map((c) => ({ kind: c.kind, path: canonical(c.path) }));
// One line for a new folder, not one per file inside it.
const topmost = (changes) => changes.filter((c) => c.kind !== 'A' || !changes.some((o) => o !== c && o.kind === 'A' && under(c.path, o.path)));

/**
 * What changed since `before`, as `docker diff` lines (`A /etc/x`), sorted: information, never a finding.
 * ponytail: a file the boot had already changed, and the plugin changes again, is not listed;
 * nor is a file put back as it ships told from one still changed. Upgrade path: hash them.
 * @param {Change[]} changes  docker diff now
 * @param {Change[]} [before] docker diff before the install
 */
export function changeList(changes, before = []) {
  const was = new Set(leaves(before).map(line));
  return topmost(leaves(changes).filter((c) => !was.has(line(c)) && !NOISE.some((root) => under(c.path, root))))
    .map(line).sort();
}

/**
 * G4.uninstall: only whether Volumio could uninstall the plugin. What it left is listed, not judged.
 * @param {{ error?: string }} after
 */
export function g4Uninstall(after) {
  return after.error
    ? [{ rule: 'G4.uninstall', severity: 'error', message: `Volumio could not uninstall it: ${after.error}`, fix: 'Run uninstall.sh on a device and read its output' }]
    : [];
}

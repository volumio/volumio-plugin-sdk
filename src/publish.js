import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';

export const REQUIRED = ['name', 'version', 'description', 'volumio_info.prettyName', 'volumio_info.plugin_type'];

const POLL_ATTEMPTS = 30;
const POLL_INTERVAL_MS = 2000;

const field = (object, path) => path.split('.').reduce((value, key) => value?.[key], object);

const readDir = (dir) => {
  const found = readdirSync(dir).filter((f) => f.endsWith('.provenance.json'));
  if (found.length !== 1) throw new Error(`${dir}: expected one .provenance.json, found ${found.length}`);
  const provenance = JSON.parse(readFileSync(join(dir, found[0]), 'utf8'));
  const zip = join(dir, found[0].replace(/\.provenance\.json$/, '.zip'));
  let bytes;
  try {
    bytes = readFileSync(zip);
  } catch {
    throw new Error(`${dir}: ${zip} is missing`);
  }
  if (provenance.gates?.errors > 0) throw new Error(`${provenance.id} ${provenance.arch}: ${provenance.gates.errors} gate error(s)`);
  if (createHash('sha256').update(bytes).digest('hex') !== provenance.sha256) throw new Error(`${zip}: sha256 differs from the provenance`);
  return { arch: provenance.arch, zip, provenance };
};

export function readGated(dirs) {
  const arches = dirs.map(readDir);
  const { id, version } = arches[0].provenance;
  for (const { arch, provenance } of arches) {
    if (provenance.id !== id) throw new Error(`id differs: ${provenance.id} and ${id}`);
    if (provenance.version !== version) throw new Error(`version differs: ${provenance.version} and ${version}`);
    if (arches.filter((a) => a.arch === arch).length > 1) throw new Error(`architecture ${arch} appears twice`);
  }
  const unzip = spawnSync('unzip', ['-p', arches[0].zip, 'package.json'], { encoding: 'utf8' });
  if (unzip.status !== 0) throw new Error(`${arches[0].zip}: no package.json`);
  const pkg = JSON.parse(unzip.stdout);
  const missing = REQUIRED.filter((path) => !field(pkg, path));
  if (missing.length) throw new Error(`package.json lacks ${missing.join(', ')}`);
  return { id, version, arches, pkg };
}

export function storeRecord(pkg, { arch, fileName, repository, today }) {
  const info = pkg.volumio_info;
  return {
    category: info.plugin_type,
    name: pkg.name,
    prettyName: info.prettyName,
    icon: info.icon || 'fa-headphones',
    description: pkg.description,
    license: pkg.license ?? 'ISC',
    author: pkg.author ?? '',
    repository,
    volumioVersion: pkg.engines?.volumio ?? '',
    updated: `${today.getDate()}-${today.getMonth() + 1}-${today.getFullYear()}`,
    details: info.details ?? pkg.description,
    changelog: info.changelog ?? '',
    screenshots: [{ image: '', thumb: '' }],
    os: ['bookworm'],
    variants: ['volumio'],
    architectures: [arch],
    version: pkg.version,
    fileName,
    channel: 'beta',
  };
}

export function missingArches(plugin, version, arches) {
  const present = new Set((plugin?.versions ?? []).filter((v) => v.version === version).flatMap((v) => (v.variants ?? []).map((x) => x.variant)));
  return arches.filter((arch) => !present.has(`volumio/bookworm/${arch}`));
}

const isSubmissionDone = (plugin, version) => plugin.versions?.find((v) => v.version === version)?.channel === 'beta' && plugin.submission?.version !== version;

export async function publish({ dirs, store, expectVersion, sleep, uuid, today }) {
  const { id, version, arches, pkg } = readGated(dirs);
  if (expectVersion && expectVersion !== version) throw Object.assign(new Error(`superseded: built ${version}, expected ${expectVersion}`), { superseded: { built: version, expected: expectVersion } });
  let plugin = await store.getPlugin(id);
  const listed = (plugin?.versions ?? []).filter((v) => v.channel !== 'pending').map((v) => v.version);
  const newest = listed.reduce((top, v) => (top === undefined || semver.gt(v, top) ? v : top), undefined);
  const skip = (reason) => ({ id, version, published: [], skipped: reason });
  if (newest && !listed.includes(version) && semver.gt(newest, version)) return skip(`${id} ${version} is older than ${newest} in the store`);
  const listedVersion = plugin?.versions?.find((v) => v.version === version);
  const isPending = listedVersion?.channel === 'pending';
  const isSubmitted = isPending || plugin?.submission?.version === version;
  if (listedVersion && !isPending && listedVersion.channel !== 'beta') return skip(`${id} ${version} is on the ${listedVersion.channel} channel in the store`);
  const missing = isSubmitted ? arches.map((a) => a.arch) : missingArches(plugin, version, arches.map((a) => a.arch));
  if (!missing.length) return skip(`${id} ${version} is already in the store`);
  for (const arch of missing) {
    const { zip, provenance } = arches.find((a) => a.arch === arch);
    const fileName = `${uuid()}.zip`;
    await store.upload(zip, fileName);
    await store.post(storeRecord(pkg, { arch, fileName, repository: `https://github.com/${provenance.source.repository}`, today }));
    for (let attempt = 0; ; attempt += 1) {
      if (attempt === POLL_ATTEMPTS) throw new Error(`${arch} did not appear in the store`);
      if (attempt) await sleep(POLL_INTERVAL_MS);
      plugin = await store.getPlugin(id);
      if (!missingArches(plugin, version, [arch]).length && (plugin.variants ?? []).includes(`volumio/bookworm/${arch}`) && (!isSubmitted || isSubmissionDone(plugin, version))) break;
    }
  }
  return { id, version, published: missing, hidden: plugin?.verified !== true };
}

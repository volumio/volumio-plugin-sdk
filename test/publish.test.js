import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { missingArches, publish, readGated, REQUIRED, storeRecord } from '../src/publish.js';

const CLI = fileURLToPath(new URL('../bin/volumio-plugin.js', import.meta.url));
const PKG = {
  name: 'my_radio',
  version: '1.0.0',
  description: 'Plays my radio',
  volumio_info: { prettyName: 'My radio', plugin_type: 'music_service' },
};

const gated = ({ arch = 'armhf', version = '1.0.0', pkg = PKG, errors = 0, sha256, id = 'my_radio' } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'publish-test-'));
  const stage = join(root, 'stage');
  const out = join(root, 'out');
  mkdirSync(stage);
  mkdirSync(out);
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ ...pkg, version }));
  const name = `${id}-${version}-${arch}`;
  const zip = join(out, `${name}.zip`);
  spawnSync('zip', ['-qr', zip, '.'], { cwd: stage });
  const real = createHash('sha256').update(readFileSync(zip)).digest('hex');
  writeFileSync(`${zip}.sha256`, `${real}  ${name}.zip\n`);
  const provenance = { id, version, arch, sha256: sha256 ?? real, source: { repository: 'volumio/sources' }, gates: { errors } };
  writeFileSync(join(out, `${name}.provenance.json`), JSON.stringify(provenance));
  return out;
};

const stored = (versions, verified = true) => ({
  name: 'my_radio',
  verified,
  versions: versions.map(([version, arches]) => ({ version, channel: 'beta', variants: arches.map((a) => ({ variant: `volumio/bookworm/${a}`, fileName: 'x.zip' })) })),
  variants: [...new Set(versions.flatMap(([, arches]) => arches.map((a) => `volumio/bookworm/${a}`)))],
});

const fakeStore = (responses) => {
  const calls = [];
  const records = [];
  let gets = 0;
  return {
    calls,
    records,
    getPlugin: async () => {
      calls.push('get');
      const next = responses[Math.min(gets, responses.length - 1)];
      gets += 1;
      return typeof next === 'function' ? next(calls) : next;
    },
    upload: async (zip, fileName) => { calls.push(`upload ${/-(\w+)\.zip$/.exec(zip)[1]} ${fileName}`); },
    post: async (record) => { records.push(record); calls.push(`post ${record.architectures[0]}`); },
  };
};

const deps = (store) => ({ store, sleep: async () => {}, uuid: () => 'uuid', today: new Date(2027, 0, 5) });

test('readGated refuses a gate error', () => {
  assert.throws(() => readGated([gated({ errors: 1 })]), /gate/i);
});

test('readGated refuses a sha256 that is not the zip\'s', () => {
  assert.throws(() => readGated([gated({ sha256: 'a'.repeat(64) })]), /sha256/);
});

test('readGated refuses two dirs with different versions', () => {
  assert.throws(() => readGated([gated({ arch: 'armhf' }), gated({ arch: 'amd64', version: '1.0.1' })]), /version/);
});

test('readGated refuses the same arch twice', () => {
  assert.throws(() => readGated([gated(), gated()]), /armhf/);
});

test('readGated refuses a package.json without volumio_info.prettyName', () => {
  const pkg = { ...PKG, volumio_info: { plugin_type: 'music_service' } };
  assert.throws(() => readGated([gated({ pkg })]), /volumio_info\.prettyName/);
});

test('readGated reads every arch and the package.json of the first zip', () => {
  const result = readGated([gated({ arch: 'armhf' }), gated({ arch: 'amd64' })]);
  assert.equal(result.id, 'my_radio');
  assert.equal(result.version, '1.0.0');
  assert.deepEqual(result.arches.map((a) => a.arch), ['armhf', 'amd64']);
  assert.equal(result.pkg.volumio_info.prettyName, 'My radio');
  assert.ok(REQUIRED.includes('volumio_info.plugin_type'));
});

test('storeRecord has the submit fields and no undefined value', () => {
  const record = storeRecord(PKG, { arch: 'armhf', fileName: 'u.zip', repository: 'https://github.com/volumio/sources', today: new Date(2027, 0, 5) });
  assert.equal(Object.values(record).includes(undefined), false);
  assert.equal(record.channel, 'beta');
  assert.deepEqual(record.os, ['bookworm']);
  assert.deepEqual(record.architectures, ['armhf']);
  assert.deepEqual(record.variants, ['volumio']);
  assert.equal(record.updated, '5-1-2027');
  assert.equal(record.category, 'music_service');
  assert.equal(record.prettyName, 'My radio');
  assert.equal(record.icon, 'fa-headphones');
  assert.equal(record.details, 'Plays my radio');
  assert.equal(record.license, 'ISC');
  assert.deepEqual(record.screenshots, [{ image: '', thumb: '' }]);
});

test('missingArches lists the arches the store has no variant for', () => {
  const plugin = stored([['1.0.0', ['armhf']], ['0.9.0', ['amd64']]]);
  assert.deepEqual(missingArches(plugin, '1.0.0', ['armhf', 'amd64']), ['amd64']);
  assert.deepEqual(missingArches(null, '1.0.0', ['armhf']), ['armhf']);
});

test('publish uploads before it posts, one arch at a time, and waits for each', async () => {
  const dirs = [gated({ arch: 'armhf' }), gated({ arch: 'amd64' })];
  const store = fakeStore([null, null, stored([['1.0.0', ['armhf']]]), stored([['1.0.0', ['armhf']]]), stored([['1.0.0', ['armhf', 'amd64']]])]);
  const result = await publish({ dirs, ...deps(store) });
  assert.deepEqual(store.calls, ['get', 'upload armhf uuid.zip', 'post armhf', 'get', 'get', 'upload amd64 uuid.zip', 'post amd64', 'get', 'get']);
  assert.deepEqual(result.published, ['armhf', 'amd64']);
});

test('publish only sends the arches the store lacks', async () => {
  const dirs = [gated({ arch: 'armhf' }), gated({ arch: 'amd64' })];
  const store = fakeStore([stored([['1.0.0', ['armhf']]]), stored([['1.0.0', ['armhf', 'amd64']]])]);
  const result = await publish({ dirs, ...deps(store) });
  assert.deepEqual(result.published, ['amd64']);
  assert.equal(store.calls.filter((c) => c.startsWith('upload')).length, 1);
});

test('publish publishes nothing for a version the store has for every arch, and says so', async () => {
  const store = fakeStore([stored([['1.0.0', ['armhf']]])]);
  const result = await publish({ dirs: [gated()], ...deps(store) });
  assert.deepEqual(result, { id: 'my_radio', version: '1.0.0', published: [], skipped: 'my_radio 1.0.0 is already in the store' });
  assert.deepEqual(store.calls, ['get']);
});

test('publish refuses a superseded build', async () => {
  const store = fakeStore([null]);
  await assert.rejects(publish({ dirs: [gated({ version: '1.0.2' })], expectVersion: '1.0.1', ...deps(store) }), /superseded: built 1\.0\.2, expected 1\.0\.1/);
  assert.deepEqual(store.calls, []);
});

test('publish reports a plugin the store has not verified', async () => {
  const store = fakeStore([null, stored([['1.0.0', ['armhf']]], false)]);
  assert.equal((await publish({ dirs: [gated()], ...deps(store) })).hidden, true);
});

test('publish gives up when an arch never appears', async () => {
  const store = fakeStore([null]);
  await assert.rejects(publish({ dirs: [gated()], ...deps(store) }), /armhf did not appear in the store/);
  assert.equal(store.calls.filter((c) => c === 'get').length, 31);
});

test('publish without the store variables is a usage error', () => {
  const run = spawnSync(process.execPath, [CLI, 'publish', gated()], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /VOLUMIO_STORE_EMAIL/);
});

test('publish publishes nothing for a version older than the newest the store returns, before any upload', async () => {
  const store = fakeStore([stored([['1.2.0', ['armhf']], ['1.0.0', ['armhf']]])]);
  const result = await publish({ dirs: [gated({ version: '1.1.0' })], ...deps(store) });
  assert.equal(result.skipped, 'my_radio 1.1.0 is older than 1.2.0 in the store');
  assert.deepEqual(result.published, []);
  assert.deepEqual(store.calls, ['get']);
});

test('publish still fills a missing arch of a version the store lists, even when a newer one exists', async () => {
  const dirs = [gated({ arch: 'armhf', version: '1.1.0' }), gated({ arch: 'amd64', version: '1.1.0' })];
  const store = fakeStore([stored([['1.2.0', ['armhf']], ['1.1.0', ['armhf']]]), stored([['1.2.0', ['armhf']], ['1.1.0', ['armhf', 'amd64']]])]);
  assert.deepEqual((await publish({ dirs, ...deps(store) })).published, ['amd64']);
});

const STORE_ENV = { PATH: process.env.PATH, VOLUMIO_STORE_API_KEY: 'k', VOLUMIO_STORE_EMAIL: 'e', VOLUMIO_STORE_PASSWORD: 'p', VOLUMIO_STORE_URL: 'http://127.0.0.1:1' };

test('publish through the CLI refuses a bad artifact before signing in', () => {
  const bad = spawnSync(process.execPath, [CLI, 'publish', gated({ errors: 1 })], { encoding: 'utf8', env: STORE_ENV });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /gate error/);
});

test('a superseded build through the CLI is not a failure: it says so on stdout, exits 0 and does not sign in', () => {
  const superseded = spawnSync(process.execPath, [CLI, 'publish', gated(), '--version', '9.9.9'], { encoding: 'utf8', env: STORE_ENV });
  assert.equal(superseded.status, 0);
  assert.equal(superseded.stdout, 'Superseded: built 1.0.0, expected 9.9.9. Nothing published.\n');
  assert.equal(superseded.stderr, '');
});

test('publish publishes nothing for a version the store has on another channel, before any upload', async () => {
  const plugin = { ...stored([['1.0.0', ['armhf']]]), versions: [{ version: '1.0.0', channel: 'stable', variants: [] }] };
  const store = fakeStore([plugin]);
  assert.equal((await publish({ dirs: [gated()], ...deps(store) })).skipped, 'my_radio 1.0.0 is on the stable channel in the store');
  assert.deepEqual(store.calls, ['get']);
});

test('publish counts an arch only when the plugin lists it too, and gives up when it never does', async () => {
  const store = fakeStore([null, { ...stored([['1.0.0', ['armhf']]]), variants: [] }]);
  await assert.rejects(publish({ dirs: [gated()], ...deps(store) }), /armhf did not appear in the store/);
  assert.equal(store.calls.filter((c) => c === 'get').length, 31);
});

const submitted = (plugin, version, channel = 'pending') => ({
  ...plugin,
  versions: plugin.versions.map((v) => (v.version === version ? { ...v, channel } : v)),
  submission: { version, pr: 7, createdPlugin: false, needsMaintainer: false },
});

test('storeRecord and publish carry no githubOwner', async () => {
  const args = { arch: 'armhf', fileName: 'u.zip', repository: 'https://github.com/volumio/sources', today: new Date(2027, 0, 5) };
  assert.equal(Object.hasOwn(storeRecord(PKG, { ...args, githubOwner: 'github:ann' }), 'githubOwner'), false);
  const store = fakeStore([null, stored([['1.0.0', ['armhf']]])]);
  await publish({ dirs: [gated()], githubOwner: 'github:ann', ...deps(store) });
  assert.equal(Object.hasOwn(store.records[0], 'githubOwner'), false);
});

test('publish over a pending version uploads every arch and waits until the store moves it to beta', async () => {
  const dirs = [gated({ arch: 'armhf' }), gated({ arch: 'amd64' })];
  const device = submitted(stored([['1.0.0', ['armhf', 'amd64']]]), '1.0.0');
  const stillPending = { ...device, submission: undefined };
  const store = fakeStore([device, stillPending, stored([['1.0.0', ['armhf']]]), stored([['1.0.0', ['armhf', 'amd64']]])]);
  const result = await publish({ dirs, ...deps(store) });
  assert.deepEqual(store.calls, ['get', 'upload armhf uuid.zip', 'post armhf', 'get', 'get', 'upload amd64 uuid.zip', 'post amd64', 'get']);
  assert.deepEqual(result.published, ['armhf', 'amd64']);
});

test('publish gives up when a pending version never leaves the pending channel', async () => {
  const store = fakeStore([submitted(stored([['1.0.0', ['armhf']]]), '1.0.0')]);
  await assert.rejects(publish({ dirs: [gated()], ...deps(store) }), /armhf did not appear in the store/);
  assert.equal(store.calls.filter((c) => c === 'get').length, 31);
});

test('publish resumes an interrupted submission: it re-sends every arch and waits until the store drops the submission', async () => {
  const dirs = [gated({ arch: 'armhf' }), gated({ arch: 'amd64' })];
  const interrupted = submitted(stored([['1.0.0', ['armhf', 'amd64']]]), '1.0.0', 'beta');
  const store = fakeStore([interrupted, interrupted, stored([['1.0.0', ['armhf', 'amd64']]])]);
  const result = await publish({ dirs, ...deps(store) });
  assert.deepEqual(store.calls, ['get', 'upload armhf uuid.zip', 'post armhf', 'get', 'get', 'upload amd64 uuid.zip', 'post amd64', 'get']);
  assert.deepEqual(result.published, ['armhf', 'amd64']);
});

test('publish does not count a pending version as the newest', async () => {
  const pendingNewer = submitted(stored([['1.2.0', ['armhf']], ['1.0.0', ['armhf']]]), '1.2.0');
  const after = submitted(stored([['1.2.0', ['armhf']], ['1.1.0', ['armhf']], ['1.0.0', ['armhf']]]), '1.2.0');
  const store = fakeStore([pendingNewer, after]);
  assert.deepEqual((await publish({ dirs: [gated({ version: '1.1.0' })], ...deps(store) })).published, ['armhf']);
});

test('publish publishes nothing for a stable version that a submission names, before any upload', async () => {
  const store = fakeStore([submitted(stored([['1.0.0', ['armhf']]]), '1.0.0', 'stable')]);
  assert.equal((await publish({ dirs: [gated()], ...deps(store) })).skipped, 'my_radio 1.0.0 is on the stable channel in the store');
  assert.deepEqual(store.calls, ['get']);
});

test('publish through the CLI treats --owner as an unknown option', () => {
  const run = spawnSync(process.execPath, [CLI, 'publish', gated(), '--owner', 'github:ann'], { encoding: 'utf8', env: STORE_ENV });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Unknown option '--owner'/);
});

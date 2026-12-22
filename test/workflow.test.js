import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SANDBOX_ARCHES, SANDBOX_VERSION, sandboxImage } from '../src/sandbox.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the reusable workflow builds with the SDK of its own commit, which no caller can choose', () => {
  const workflow = read('.github/workflows/build.yml');
  assert.doesNotMatch(workflow, /sdk-ref/);
  const refs = [...workflow.matchAll(/repository: volumio\/volumio-plugin-sdk\n(?:\s+#.*\n)*\s+ref: (.+)/g)].map((m) => m[1]);
  assert.equal(refs.length, 10);
  assert.ok(refs.every((ref) => ref.startsWith('${{ job.workflow_sha ||')), refs.join(', '));
});

// Every remote `uses:` value, quoted or not, that is not pinned to a commit; local ./ workflows are exempt.
const unpinned = (yaml) =>
  [...yaml.matchAll(/\buses['"]?\s*:\s*['"]?([^'"\s#]+)/g)].map(([, ref]) => ref).filter((ref) => !ref.startsWith('./') && !/@[0-9a-f]{40}$/.test(ref));

test('the pin check sees quoted references and keys', () => {
  assert.deepEqual(unpinned("- uses: 'actions/checkout@v4'\n- uses: \"actions/setup-node@v4\"\n- uses : actions/cache@v4\n- 'uses': actions/upload-artifact@v4\n- uses: ./.github/workflows/build.yml"),
    ['actions/checkout@v4', 'actions/setup-node@v4', 'actions/cache@v4', 'actions/upload-artifact@v4']);
});

test('actions are pinned by commit and the build image by digest', () => {
  for (const file of ['.github/workflows/build.yml', '.github/workflows/ci.yml', '.github/workflows/publish.yml']) assert.deepEqual(unpinned(read(file)), [], file);
  assert.match(read('scripts/build.sh'), /node:20-bookworm@sha256:[0-9a-f]{64}/);
});

test('the sandbox image pins the Volumio release of each architecture and the tools image', () => {
  const script = read('scripts/sandbox-image.sh');
  assert.match(script, /debian:bookworm-slim@sha256:[0-9a-f]{64}/);
  const version = script.match(/^VOLUMIO_VERSION=(\S+)$/m)?.[1];
  assert.equal(version, SANDBOX_VERSION, 'the script builds the image sandbox.js runs');
  for (const arch of SANDBOX_ARCHES) {
    const block = script.match(new RegExp(`^  ${arch}\\)\\n([\\s\\S]*?);;`, 'm'))?.[1] ?? '';
    assert.ok(block.match(/url=(\S+)/)?.[1].includes(`/${version}/`), `${arch}: URL matches VOLUMIO_VERSION`);
    assert.match(block, /sha256=[0-9a-f]{64}/, `${arch}: sha256 pinned`);
  }
});

test('the sandbox runs the published image of its release, pinned by digest', () => {
  for (const arch of SANDBOX_ARCHES) {
    assert.match(sandboxImage(arch), new RegExp(`^ghcr\\.io/volumio/volumio-sandbox:${SANDBOX_VERSION.replace('.', '\\.')}-${arch}@sha256:[0-9a-f]{64}$`));
  }
});

test('the sandbox image is published only from main', () => {
  const workflow = read('.github/workflows/sandbox-image.yml');
  assert.match(workflow, /push:\n\s+branches: \[main\]/);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/, 'workflow_dispatch from a branch publishes nothing');
});

test('no step hides a failing command inside echo', () => {
  for (const file of ['build.yml', 'sandbox-image.yml', 'ci.yml']) {
    assert.doesNotMatch(read(`.github/workflows/${file}`), /echo "[^"\n]*\$\(/, file);
  }
});

test('every job that runs armhf containers checks the host first, with images pinned by digest', () => {
  const script = read('scripts/arm32.sh');
  assert.match(script, /^CHECK_IMAGE=\S+@sha256:[0-9a-f]{64}$/m);
  assert.match(script, /^BINFMT_IMAGE=tonistiigi\/binfmt:\S+@sha256:[0-9a-f]{64}$/m);
  assert.match(script, /--platform linux\/arm\/v7/);
  assert.match(script, /--install arm/);
  const jobs = [
    ['sandbox-image.yml', 'scripts/arm32.sh', 'run: scripts/sandbox-image.sh'],
  ];
  for (const [file, check, first] of jobs) {
    const workflow = read(`.github/workflows/${file}`);
    const at = workflow.indexOf(`- if: matrix.arch == 'armhf'\n        run: ${check}`);
    assert.ok(at > 0, `${file} calls ${check} on armhf`);
    assert.ok(at < workflow.indexOf(first), `${file} checks the host before ${first}`);
  }
});

// The text of one top-level job of build.yml.
const job = (name) => read('.github/workflows/build.yml').match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  \\S|(?![\\s\\S]))`, 'm'))?.[1];

test('the armhf sandbox attempts check the host before the sandbox runs', () => {
  const action = read('.github/actions/sandbox-attempt/action.yml');
  const check = action.indexOf('run: sdk/scripts/arm32.sh --check');
  assert.ok(check > 0, 'the action runs the check');
  assert.ok(check < action.indexOf('run: node sdk/bin/volumio-plugin.js sandbox'), 'the check comes before the sandbox');
  assert.match(read('scripts/arm32.sh'), /--check/);
  assert.doesNotMatch(action.slice(0, action.indexOf('run: node sdk/bin/volumio-plugin.js sandbox')), /--install/, 'the check never registers QEMU');
});

const RETRIES = [1, 2, 3, 4, 5].map((n) => `sandbox-armhf-retry-${n}`);
const ATTEMPTS = ['sandbox', ...RETRIES];

test('armhf has a chain of five retry attempts after the sandbox job, and amd64 has none', () => {
  const retries = RETRIES.map(job);
  assert.ok(retries.every(Boolean), 'every retry job exists');
  assert.equal(job('sandbox-armhf-retry-6'), undefined, 'six attempts in all');
  retries.forEach((attempt, i) => {
    assert.ok(attempt.includes(`needs.${ATTEMPTS[i]}.outputs.retry_armhf == 'true'`), RETRIES[i]);
    assert.match(attempt, /runs-on: ubuntu-24\.04-arm\n/, 'on the ARM runner');
    assert.doesNotMatch(attempt, /amd64|matrix/, 'armhf only');
    assert.match(attempt, /arch: armhf/);
    assert.match(attempt, /attempts: 6\n/);
  });
  assert.match(retries.at(-1), /final: true/, 'the last attempt fails on a host without 32-bit ARM');
  for (const attempt of retries.slice(0, -1)) assert.doesNotMatch(attempt, /final: true/);
  assert.match(retries.at(-1), /cpus-seen: \$\{\{ needs\.sandbox\.outputs\.cpu_armhf \}\}(, \$\{\{ needs\.sandbox-armhf-retry-[1-4]\.outputs\.cpu_armhf \}\}){4}\n/);
  assert.match(job('sandbox'), /retry_armhf: \$\{\{ steps\.attempt\.outputs\.retry \}\}/);
  assert.match(job('sandbox'), /attempts: 6\n/);
});

test('every sandbox attempt has no permissions, so no token and no id-token', () => {
  for (const name of ATTEMPTS) assert.match(job(name), /^    permissions: \{\}$/m, name);
});

test('only the last attempt fails on a host without 32-bit ARM, and the artifact is uploaded once per attempt that runs', () => {
  const action = read('.github/actions/sandbox-attempt/action.yml');
  assert.match(action, /inputs\.final == 'true' && steps\.check\.outputs\.native == 'false'/);
  assert.equal([...action.matchAll(/uses: actions\/upload-artifact@/g)].length, 1);
  assert.match(action, /if: steps\.check\.outputs\.native != 'false'\n\s+uses: actions\/upload-artifact/, 'a host that cannot run it uploads nothing');
  assert.match(read('scripts/no-arm32-host.sh'), /no 32-bit ARM host after \$attempts attempts/);
});

test('gates waits for every sandbox attempt and fails when one failed', () => {
  const gates = job('gates');
  assert.ok(gates.includes(`needs: [plan, sums, ${ATTEMPTS.join(', ')}]`));
  for (const name of ATTEMPTS) assert.ok(gates.includes(`needs.${name}.result != 'failure'`), name);
  assert.ok(gates.includes('-sandbox\n'), 'the armhf sandbox artifact is still downloaded, so a missing one fails the job');
});

test('no job of build.yml holds id-token, and the sandbox attempts hold no token at all', () => {
  assert.doesNotMatch(read('.github/workflows/build.yml'), /^\s+id-token:/m);
  assert.doesNotMatch(read('.github/workflows/build.yml'), /secrets\./);
});

# @volumio/plugin-sdk

The Volumio plugin manifest (`volumio-plugin.json`), its JSON Schema, and the `volumio-plugin` CLI.

## A new plugin

```bash
npx --package=@volumio/plugin-sdk volumio-plugin init <dir> --id <id> --type <type> --function <function> --title <title> --description <text> --author <name>
```

`init` writes a plugin that runs on today's Volumio and passes every check: `volumio-plugin.json`, `index.js` (the lifecycle methods Volumio calls, each returning a kew promise), a settings page (`UIConfig.json`, `config.json`, `i18n/`), `install.sh`, tests against a fake Volumio (`npm test`), README and LICENSE (MIT). A `music_service` plugin also gets Browse, play and search: `catalog.json` holds placeholder tracks for the developer to replace with their service, `explodeUri` hands each stream URL to MPD, which then handles pause, stop and seek. Its settings page sets the name shown in Browse, and it declares the `browse-source` and `playback` permissions. `--template <name>` picks another template than the one the type gives: `generic`, `music_service`, or `service`, for a plugin of any type whose long-running program is a systemd unit. `service` ships the unit and the script it runs, which `install.sh` copies into systemd and `uninstall.sh` removes; the plugin starts and stops the unit with `sudo -n systemctl` and restarts it when its settings are saved, and the program reads the setting from a file the plugin writes. Then `init` runs `npm install`, which writes the `package-lock.json` the build needs (`--skip-install` to leave it out).

### Coding agents

Every new plugin carries instructions for coding agents, so that someone who does not write code can build a plugin by asking one:

- `AGENTS.md`: the files, the commands to run after each change (`npm test`, `check`), the rules the gates enforce, what to ask the person before doing. Codex, Cursor and Copilot read it; `CLAUDE.md` loads it for Claude Code.
- `VOLUMIO_API.md`: the plugin API Volumio runs today (`engines.api` `"1"`): the lifecycle, kew promises, settings, the calls into Volumio, and Browse, play and search for a `music_service`.

`AGENTS.md` stays the same across plugin APIs. `VOLUMIO_API.md` is the one file that changes with the API: a test fails when the schema's `engines.api` and the file's title disagree.

The developer edits only `volumio-plugin.json`: `package` writes `name`, `version`, `description`, `license`, `engines.volumio` and `volumio_info` into the `package.json` that ships, which is what Volumio reads today. `check` writes the same fields from `volumio-plugin.json` into the source `package.json` when they differ and the manifest is valid. The `aampp` permission sets `volumio_info.has_alsa_contribution`, without which Volumio leaves the plugin's ALSA snippet out of the chain. `function` is written to `volumio_info.function`, for Volumio to start one plugin per function. `engines.api` is `"1"`, the plugin API Volumio runs. Here a v1 plugin has only a `package.json` and a v2 plugin has a `volumio-plugin.json`: both run on that same API.

## Checks

```bash
npx --package=@volumio/plugin-sdk volumio-plugin check [plugin-dir ...] [--built] [--json]
```

`check` runs gate G1 and exits 1 when any error is found. When the manifest is valid and the source `package.json` differs from it, `check` also updates that file, and `--json` carries `packageJsonWritten: true`. Each plugin's line counts its errors and warnings. ShellCheck and gitleaks are optional on a laptop and required in the Volumio build: when one is not installed, or is not the version the build pins, `check` says so (`package` on stderr; `--json` in `toolGaps`). `check` also names the rules only `package` runs, on the built package (`notRun` in `--json`): `G2.audit`, `G2.licence`, `G2.binary`, `G3.lockfile`, `G3.native-arch`, and `G1.main` and `G1.file.i18n` without `--built`. `--help` prints the usage. `--built` checks the package CI built rather than the source: a TypeScript source may keep `main` and i18n in a build folder, the built package may not. A folder without `volumio-plugin.json` is read from `package.json` (`volumio_info`), with a `G1.manifest-fields` finding that names the fields only the manifest has (`function`, `permissions`).

| Rule | Checks |
| --- | --- |
| `G1.schema` | The manifest against `schema/manifest.schema.json` |
| `G1.engines` | `engines.volumio` is a semver range |
| `G1.author` | `package.json` has an `author`, which the store shows, and not the `The <title> authors` that `init` writes without `--author`. A warning |
| `G1.changelog` | The plugin has a `changelog` (`volumio_info.changelog` with only `package.json`), which the store shows for the version, and not the `First release` that `init` writes once the version is past `0.1.0`. A warning |
| `G1.file.readme` | A README exists |
| `G1.file.license` | A licence file exists: `LICENSE`, `LICENSE-MIT` and the like, `COPYING`, `UNLICENSE` or a `LICENSES/` folder |
| `G1.manifest-fields` | The plugin has a `volumio-plugin.json` |
| `G1.main` (`--built`) | `package.json` `main` is `index.js`, as the crypter needs |
| `G1.file.i18n` (`--built`) | `i18n/strings_en.json` exists |
| `G1.browse-icon` | Each Browse source has `albumart: '/albumart?sourceicon=<type>/<id>/<file>'`, and that file is a 512×512 PNG of the logo in white on a transparent background |
| `G1.name-setting` | `UIConfig.json` has no setting for the player name: the plugin uses the name set in System settings |

`src/severity.js` is the one table of how strict each rule is. A rule the published plugins break today is a warning for every plugin until Volumio opens the gate on it, by removing it from that table. A secret and a manifest that breaks the schema are errors from the start; the hyphen in the id of `gpio-buttons` and `volumio-stream-watchdog`, published before the id pattern, stays valid.

## Deploy to a device

```bash
npx --package=@volumio/plugin-sdk volumio-plugin deploy <device> [plugin-dir] [--arch <arch> | --zip <zip>]
npx --package=@volumio/plugin-sdk volumio-plugin logs <device> [--seconds <n>]
```

`deploy` installs a plugin on a Volumio of the local network and starts it, as the web UI would: no SSH. It builds the package as `package` does, for `--arch` when the device's architecture is not this machine's (a plugin with native modules is built for the device with `scripts/build.sh` and passed with `--zip`), serves it from this machine at an unguessable URL on the interface that reaches the device, and asks the device to install it from there. The device's live log is on while the plugin starts. `deploy` prints the lines that name the plugin and every warning and error with its stack, and says how many other lines it left out; when the plugin did not start, it prints the whole log and exits 1. A device it cannot reach gets a hint: the same network, and the IP address rather than a `.local` name.

A plugin already on the device is updated, keeping its settings. Then the device reboots: Volumio keeps running the code of a plugin it loaded once until its backend restarts, through updates and even an uninstall. `logs` prints the device's log as it is written, until Ctrl-C or `--seconds`.

## Submit to the store

```bash
npx --package=@volumio/plugin-sdk volumio-plugin submit [plugin-dir]
```

`volumio-plugin submit` runs `check`, scans every file it sends for secrets, zips the plugin's source without the files git ignores, `node_modules`, `.git`, `.github`, `.npmrc`, `.env` files, zips, `dist-plugin` and editor files (`.DS_Store`, `.vscode`, `.idea`, `.claude`), and sends it to the store, as `volumio plugin submit` does on a device. It asks for your MyVolumio email and password, or reads them from `VOLUMIO_STORE_EMAIL` and `VOLUMIO_STORE_PASSWORD`. The store opens the pull request, and `submit` prints its address.

## Function registry

`registry/functions.json` lists the functions Volumio knows, so that a plugin that does the same as another uses the same id. A new function needs no entry: write its id in the manifest. Each entry has `id`, `title`, the `plugin` Volumio recommends, and the `duplicates`, the other plugins that cover the same function. `plugin: null` means Volumio has not picked one yet. The recommended plugin can be one that ships in every Volumio image and is not in the store. Duplicates stay in the store.

## G2: static checks

`check` also runs G2 on every JavaScript file the package ships (`node_modules` excluded: `G2.audit` and `G2.licence` read the dependencies) and on every shell script it ships (by a `.sh` or `.bash` name, or an `sh`, `bash`, `dash`, `zsh` or `ksh` shebang). `install.sh` and `uninstall.sh`, which Volumio runs with `sh`, get every shell rule and ShellCheck; any other script gets the rules on what it can do to the device: `G2.shell.package-manager`, `G2.shell.sudoers`, `G2.shell.download` and `G2.shell.sudo-stdin`. G2 reads one list of files for all its checks (`src/ships.js`).

| Rule | Checks |
| --- | --- |
| `G2.js.sync-exec` | No `execSync`, `execFileSync`, `spawnSync`: taking one from `child_process` is the finding, whatever name it then goes by (`util.promisify`, an alias, a property) |
| `G2.js.shell` | No `exec`, taken the same way, and no `shell: true`: commands only as an argument list |
| `G2.js.dynamic-import` | No `import()` of `child_process`: the gate could not see which function runs. The module is followed through `require` (a string or a template literal with nothing in it), copies of its name, and the property of an object it is kept on (`this.cp`) |
| `G2.js.process-exit`, `G2.js.global-handler` | No `process.exit` and no process-wide `uncaughtException`/`unhandledRejection` handlers, except in an executable the backend does not load: a file with a shebang that is not `main` and that `main` does not require, directly or not |
| `G2.js.system-name` | A plugin that reads the player name (`sharedVars.get('system.name')`, `playerName`) registers `sharedVars.registerCallback('system.name', ...)`. A warning: a plugin that reads the name at each use follows a rename without one |
| `G2.js.volumio-require` | No `require`, `import` or `import()` of a path under `/volumio/` (a string or a template literal the gate can read), except exactly `/volumio/node_modules/v-conf` |
| `G2.js.async-method` | No `async` method that Volumio calls (lifecycle, `getUIConfig`, `getConf`, `setConf`, music service methods) on the controller `main` exports: it must return a kew promise. The controller is found through `module.exports = X`, `exports.default = X` or `export default`, one require away at most (`index.js` requiring `./dist/...`); a controller the gate cannot resolve gives no finding |
| `G2.js.command-router-override` | No replacing `commandRouter` methods |
| `G2.js.console-log` | No `console.log` |
| `G2.shell.*` | `install.sh` makes `set -eu` its first command and never `set +e`, and has no `\|\| true`; `uninstall.sh` may go on past what is already gone. No `pipefail`. The package tools only as `apt-get update` and `apt-get install` of the packages `system.apt` declares, named one by one (no variables), `dpkg -i` only of a `.deb` the package ships and `system.binaries` lists, their `remove` and `purge` in `uninstall.sh`, and queries (`dpkg --print-architecture`, `dpkg -l`, `apt-mark show*`): no upgrade, no other removal, no `apt-key`, and no other package manager (npm, pip, gem, cargo, go, snap, flatpak). Each download is saved to a file that a later line checks: a digest check (`sha256sum -c`, `sha512sum -c`, `shasum -a 256 -c`, or a digest computed and compared) against a digest written in the script or a checksum file the script did not download or had signed, or a signature check (`openssl ... -verify`, `gpgv`, `gpg --verify`, `minisign -V`, `signify -V`, `cosign verify-blob`) against a key the script did not download. A download from a host `registry/dynamic-binaries.json` allows the plugin, for a vendor that publishes at an address with no version and no checksum, needs no check. None is piped to a shell. No sudoers. Volumio runs both scripts with `sh` (dash): the shebang is ignored, so a `-e` there does not count, and dash has no `pipefail` |
| `G2.shell.sudo-stdin` | No password piped into `sudo` (`-S`, `--stdin`, `-kS`), in any shell script that ships, `uninstall.sh` included, and in `sudo` run through `child_process` |
| `G2.shellcheck.SC*` | ShellCheck warnings and errors, checked as dash, when `shellcheck` is installed (CI always has it) |
| `G2.secret` | No private key or service token (AWS, GitHub, Slack, Google API, Stripe) in the files the package ships; the finding names the kind, never the secret |
| `G2.secret.*` | gitleaks' default rules on the lines the built-in patterns did not flag, when `gitleaks` is installed (CI always has it). The plugin's `.gitleaks.toml`, `.gitleaksignore` and `gitleaks:allow` comments are ignored. `generic-api-key` guesses from how random a string looks, so it is a warning |
| `G2.binary` (`package`) | Every ELF file and `.deb` outside `node_modules` is listed in `system.binaries` (`G2.binary.undeclared`), and each listed one is in the package with the sha256 its entry gives for the target architecture (`G2.binary.sha256`) |
| `G2.audit` (`package`) | No high or critical `npm audit` advisory on the production dependencies; a warning when the audit cannot run |
| `G2.licence` (`package`) | Every production dependency has a licence: none, `UNLICENSED` or `SEE LICENSE IN` is `G2.licence.missing`, and a package with no `license` field but a licence file or a License section in its README is a `G2.licence.no-field` warning; copyleft (GPL, LGPL, AGPL) and unrecognised licences are warnings |

Inline `eslint-disable` comments, `# shellcheck` directives and `.shellcheckrc` are ignored: a plugin cannot switch a check off. `src/severity.js` says which rules are warnings, for every plugin alike.

## Build

A plugin repository builds its release with the reusable workflow:

```yaml
jobs:
  build:
    uses: volumio/volumio-plugin-sdk/.github/workflows/build.yml@v0.7.1
    with:
      path: .   # plugin folder inside the repository
```

It runs one build per architecture the manifest declares (`volumio-plugin arch`), each through `scripts/build.sh`, in two Volumio build containers: the first runs the plugin's npm scripts and ends, and a fresh one runs the gates, zips and writes the provenance, so no code of the plugin runs where the gates do. The containers are Debian Bookworm, Node 20, ShellCheck from Bookworm, gitleaks pinned by version and sha256, under QEMU for ARM. Then each armhf and amd64 package runs in the G4/G5 sandbox of its architecture (an arm64 one has none). A last job, on a clean runner, adds the sandbox's findings to the provenance. The gate findings also go to the run summary, and the zips are uploaded as `<artifact>-<arch>` (`artifact` defaults to `plugin`). With `report-only: true`, gate errors are reported without failing the build; a build that cannot run still fails.

The sandbox job runs the plugin as root on its runner, so it gets no token and hands over only its result. The last job uses the build's files only when they match the sha256 a job read from them before the sandbox started, and keeps only G4 and G5 findings from the result, each on one line. So the sandbox job cannot change the package or its G1–G3 findings; a dishonest plugin can still fake its own G4/G5 result. npm audit reads only the lockfile, in a folder of its own, so an `.npmrc` the plugin ships cannot point it at another registry. Use `<artifact>-<arch>`: `-build` holds the package before the sandbox, and `-sandbox` holds the sandbox's raw result. A job that uploads to a store runs after the last one and is the only one with `id-token`. Run the same build locally with Docker:

```bash
[REPORT_ONLY=true] scripts/build.sh <plugin-dir> <armhf|amd64> [out-dir]
```

A repository with one plugin per top-level folder, like `volumio-plugins-sources-bookworm`, builds only the plugins a pull request changes: `scripts/changed-plugins.sh <base> <head>` prints them as a JSON array for a job matrix (`all` prints every plugin folder). It fails when a folder the pull request changes is not named after the plugin id, or commits `node_modules`. Each one calls the workflow with its own `path` and `artifact`.

`publish` sends the gated packages of one plugin version, one folder per architecture, to the store's beta channel, with the account in `VOLUMIO_STORE_API_KEY`, `VOLUMIO_STORE_EMAIL` and `VOLUMIO_STORE_PASSWORD`. With `--version`, a build of another version prints `Superseded` and publishes nothing. A version the store already has, on any channel but `pending`, or one older than the newest it has prints `Not published` with the reason, publishes nothing and exits 0: running `publish` again on the same commit is safe. A version the store holds as a submission (on the `pending` channel, or named by the plugin's `submission`) gets every architecture, and `publish` waits until the store has moved it to beta.

```bash
npx --package=@volumio/plugin-sdk volumio-plugin publish <gated-dir>... [--version <v>]
```

Automerge merges only the pull requests the store opens from `volumio plugin submit` or `volumio-plugin submit`.

`volumio-plugin package` copies the plugin without `.git`, `.github`, `.gitignore`, `node_modules`, test folders, the out folder, the files `init` writes for the developer's coding agent (`AGENTS.md`, `CLAUDE.md`, `VOLUMIO_API.md`) and the paths the manifest lists in `exclude` (G2 does not read them either, nor does the build), installs the production dependencies (after `npm run build` when the plugin has one), downloads each `system.binaries` entry that has a `url` for the target architecture to its `path` (after the build, so the build cannot replace it), leaves out the plugin's ELF files built for another architecture than this machine or `--arch`, which must be one the plugin declares (outside `node_modules`, where G3 judges), runs G1 `--built` and G2 on the result, and writes:

- `<id>-<version>-<arch>.zip`: for `--arch`, else for this machine's architecture, or for the first one the manifest declares when it does not declare this one, as on an arm64 Mac (G3 still stops a native module built for this machine); files at the root, sorted, one mtime (the commit time, or `SOURCE_DATE_EPOCH`), so the same commit gives the same bytes. Outside a git checkout the zip is dated now, and `package` warns that it is not reproducible
- `<zip>.sha256`
- `<id>-<version>-<arch>.provenance.json`: source repository and commit, workflow run, SDK version, every file outside `node_modules` that is not text with its sha256 (and its architecture for an ELF file), the ELF files left out with their architecture (`dropped`), every gate finding. The reusable workflow adds the G4/G5 findings to `gates`, counts them in `gates.errors` and `gates.warnings`, and sets `gates.sandbox` to `{ "volumio": "<release>" }`, or to `null` for an architecture without a sandbox

It prints the findings, the zip and its sha256 on stdout (npm's output goes to stderr), and exits 1 when a gate finds an error, unless `--report-only` is given. A build that cannot run (a failing `npm install` or `npm run build`) exits 1 either way.

| Rule | Checks |
| --- | --- |
| `G3.native-arch` | Every package with `.node` modules has one built for the target architecture, and its `build/` ones all are |
| `G3.lockfile` | `package-lock.json` is committed |

## G4 and G5: sandbox

G4 boots a real Volumio release in a container, installs the plugin package through the backend as the web UI's upload does, and starts it. G5 then cuts the network while the plugin runs, stops it, and starts it again with the network still cut. Last, the sandbox uninstalls the plugin. The sandbox checks that the plugin works. Every finding is an error, whatever file the manifest comes from.

| Rule | Checks |
| --- | --- |
| `G4.install` | `install.sh` exists and Volumio installs the package |
| `G4.start` | The plugin starts within 35 seconds. A warning for a plugin that declares the `hardware` it needs, since the sandbox has none and G7 decides on real devices; an error for any other |
| `G4.uninstall` | Volumio uninstalls the plugin |
| `G5.stop` | The plugin stops within 10 seconds, with the network gone |
| `G5.leftover` | No process the plugin started keeps running after it stopped |
| `G5.offline` | With the network gone (new connections out dropped), the plugin still starts within 30 seconds |
| `G5.crash` | Volumio's backend does not restart or die while the plugin starts, runs or loses the network |

The sandbox does not judge which changes are the plugin's. `network`, `system.apt`, `system.services` and `system.writes` stay in the manifest: they are declarations the reviewer reads and the store shows, and the sandbox does not verify them. At run time the plugin's code runs inside the backend, next to Volumio's own code, so a comparison could not tell the two apart without a growing list of exceptions.

The result lists, as information for the author and not as findings:

- `changed`: what the install and the start changed, as `docker diff` lines (`A /etc/x`, `C /etc/y`, `D /etc/z`), less what the boot had changed already and the paths every install changes (`/tmp`, `/var/log`, apt's and dpkg's state, tool caches)
- `leftAfterUninstall`: what is still changed after the uninstall, the same way. A file put back as it ships still shows as changed
- `upgraded`: the packages the install upgraded

`volumio-plugin sandbox` prints them after the findings; `--json` returns them with the findings.

What Volumio itself does meanwhile is left out of G5: the sandbox first runs the hello example through the same steps, twice, and subtracts the processes those runs left running and the backend restarts they had. An error stands only when a second run in a fresh sandbox shows it too. The sandbox has no sound card, so faults during playback are left to the fleet. On GitHub's hosted runners outgoing ICMP is blocked, so a ping never answers: a plugin whose `onStart` waits for a ping fails `G4.start` there, and should not wait for the network at start anyway.

G4 and G5 measure honest plugins: the plugin is root in the sandbox and could behave well there only. G2 and review stand against the others.

The sandbox is the root filesystem of the pinned V4 release (`VOLUMIO_VERSION`, the URL and its sha256 in `scripts/sandbox-image.sh`): the Raspberry Pi release for armhf, the x86 one for amd64, with the disk mounts taken out of `fstab` so systemd boots in a container. Volumio publishes it on GHCR, `ghcr.io/volumio/volumio-sandbox:<version>-<arch>`, and the CLI runs it pinned by digest: Docker pulls it on first use.

```bash
volumio-plugin sandbox <zip> [--json]
```

The image is published only from `main`, by `.github/workflows/sandbox-image.yml`, and a digest is pinned in `src/sandbox.js` only when a run on `main` printed it. A new Volumio release therefore takes two pull requests: one changes the script, the next pins what `main` published. `scripts/sandbox-image.sh armhf|amd64` builds the same image locally, with about 15 GB free on Docker's disk.

The zip runs in the sandbox of the architecture it was built for (`<id>-<version>-<arch>.zip`). armhf runs natively on 64-bit ARM Linux, GitHub's `ubuntu-24.04-arm` runners included, and amd64 on x86-64. Other computers emulate them: slowly, and systemd may not boot. An Apple Silicon Mac never runs 32-bit ARM code natively. The container is privileged, as systemd in Docker needs, so the plugin runs as root on Docker's host: run other people's plugins only on a machine you throw away, as CI does. A job that runs the sandbox on other people's plugins holds no secret and no `id-token`; packaging and attesting belong in another job.

## Releasing

Bump `version` in `package.json`, merge, then tag `v<version>` on `main`. The reusable workflow runs the SDK of its own commit (`job.workflow_sha`), so the tag a plugin repository calls is also the SDK that builds it: no caller can choose another. Release tags cannot be moved or deleted. Plugin repositories call the workflow at a tag, never at `main`; actions are pinned by commit and the build image by digest.

Publishing the GitHub release publishes the same version to npm (`.github/workflows/publish.yml`), after the tests and a check that the tag is `v` plus the package version. It uses npm trusted publishing: no npm token is stored, the package on npmjs.com trusts this repository's `publish.yml`, and every version carries a provenance attestation. The first version was published by hand, because npm sets a trusted publisher only on a package that already exists.

```bash
npm test
```

import { existsSync, openSync, readFileSync, readSync, closeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { severityFor } from '../severity.js';
import { scannedFiles } from '../ships.js';
import { lineSudoStdin, SUDO_STDIN_FIX } from './sudo.js';

// errexit holds from the first command on, and nothing turns it off.
const SET_E = /^set\s+(?:-\S+\s+)*(-[a-zA-Z]*e[a-zA-Z]*|-o\s+errexit)\b/;
const UNSET_E = /\bset\s+(?:\S+\s+)*(\+[a-zA-Z]*e[a-zA-Z]*|\+o\s+errexit)\b/;
// The ShellCheck of Debian Bookworm, as in the build container.
export const SHELLCHECK_VERSION = '0.9.0';

// ponytail: line heuristics, not a shell parser; parse with shfmt's parser if evasions keep showing up.
// The line before its comment: a # that starts a word, outside quotes.
const CODE = /^(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^'"\\#]|(?<=\S)#|['"\\])*/;
// The commands on a line and the separators between them, quotes kept whole.
const PIECES = /(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^;&|'"\\]|['"\\])+|[;&|]+/g;
// Quoted text with no expansion or command substitution in it: echo and printf only print it.
const QUOTED = /'[^']*'|"(?:[^"\\$`]|\\.)*"/g;
const PRINTS = /^\s*(sudo\s+)?(echo|printf|logger)\b/;
const RUNS_TEXT = /\|\s*(sudo\s+)?(ba|da|z)?sh\b|\beval\b/;
/** The code on a line: no comment, and no text that a print command only prints. */
const codeOf = (line) => {
  const code = line.match(CODE)[0];
  if (RUNS_TEXT.test(code)) return code;
  return (code.match(PIECES) ?? []).map((piece) => (PRINTS.test(piece) ? piece.replace(QUOTED, "''") : piece)).join('');
};

// Volumio runs install.sh and uninstall.sh with sh, dash on Debian: the shebang is ignored.
// {file} is the script's name. installOnly: an uninstall goes on past what is already gone.
const LINE_RULES = [
  { rule: 'G2.shell.pipefail', test: /\bpipefail\b/, message: 'pipefail stops {file}: Volumio runs it with sh (dash), which has no pipefail', fix: 'Use set -eu' },
  { rule: 'G2.shell.or-true', installOnly: true, test: /\|\|\s*(true|:)\s*($|[;&|)])/, message: '|| true hides a failure', fix: 'Let the command fail, or handle the failure explicitly' },
  {
    rule: 'G2.shell.package-manager',
    test: /\b(npm|yarn|pnpm)\s+(i|install|add|ci)\b|\bpip[3x]?\s+install\b|\bpython3?\s+-m\s+pip\s+install\b|\b(gem|cargo|snap|flatpak)\s+install\b|\bgo\s+(install|get)\b/,
    message: '{file} runs a package manager',
    fix: 'Ship npm dependencies inside the package; install Debian packages with apt-get, declared in system.apt',
  },
  // On the raw line: a quoted sudoers path is still written. uninstall.sh may remove the rule an older install.sh wrote.
  {
    rule: 'G2.shell.sudoers', raw: true, test: /\/etc\/sudoers/, uninstallTest: /(>|\b(?:tee|cp|mv|install|ln)\b[^;&|]*)\s*["']?\/etc\/sudoers/,
    message: '{file} writes sudoers rules', fix: 'Run the command in install.sh, as a command volumio may already run with sudo, or through a systemd unit: https://developers.volumio.com/plugins/how-to/privileged-commands',
  },
  { rule: 'G2.shell.sudo-stdin', test: { test: lineSudoStdin }, message: '{file} gives sudo a password on stdin', fix: SUDO_STDIN_FIX },
];

// The system's package tools, allow-listed: install.sh may update APT and install the packages system.apt declares,
// uninstall.sh may also remove them; both may query. Every other use changes what ships in Volumio.
// ponytail: words split on spaces with quotes dropped, not a shell parser.
const APT_COMMAND = /\b(?:apt-get|apt|aptitude)\s([^;&|)]*)/g;
const APT_ON = /\b(?:apt-get|apt|aptitude|dpkg|apt-mark|apt-key)\b/;
const APT_QUERY = new Set(['update', 'list', 'show', 'policy', 'search']);
const APT_CHANGES = { install: 'installs', remove: 'removes', purge: 'purges' };
const DPKG = /\bdpkg\s+([^\s;&|)`'"]+)/g;
const DPKG_QUERY = /^(-l|--list|-s|--status|-L|--listfiles|-S|--search|-p|--print-avail|--print-architecture|--print-foreign-architectures|--compare-versions|--get-selections|--version)$/;
const APT_MARK = /\bapt-mark\s+([^\s;&|)`'"]+)/g;
const APT_KEY = /\bapt-key\b/;
// What a print command runs: its command substitutions, not its text.
const SUBSTITUTION = /\$\([^)]*\)|`[^`]*`/g;
const APT_NAME = /^[a-z0-9][a-z0-9+.-]+$/;
// Options that take the next word as their value, and redirections whose target may be the next word.
const WITH_VALUE = /^(-[oct]|--(option|config-file|target-release|default-release)|\d*[<>]+&?)$/;
const REDIRECT = /^\d*[<>]/;

/** The operands of one apt command: its subcommand, then what it acts on. */
const aptOperands = (args) => {
  const words = args.trim().split(/\s+/).filter(Boolean);
  const operands = [];
  for (let i = 0; i < words.length; i++) {
    if (WITH_VALUE.test(words[i])) i++;
    else if (!words[i].startsWith('-') && !REDIRECT.test(words[i])) operands.push(words[i]);
  }
  return operands;
};

/** One apt command that installs or removes packages: each must be named and declared in system.apt. */
const changeFindings = (file, verb, operands, apt) => {
  // A change that names nothing (apt-get install -f) acts on what apt picks: '' never passes.
  const named = operands.length ? operands : [''];
  // An expansion can split into other packages: literal words only, their quotes dropped.
  const literal = named.map((o) => (/[$`]/.test(o) ? '' : o.replace(/["']/g, '')));
  // A version, architecture or release after the name: pkg=1.2, pkg:arm64, pkg/bookworm-backports.
  const names = literal.map((o) => o.split(/[=:/]/)[0]);
  if (!names.every((n) => APT_NAME.test(n))) {
    return [{ message: `${file} ${verb} APT packages it does not name`, fix: 'Name each package in the apt-get line, as declared in system.apt' }];
  }
  const undeclared = [...new Set(names)].filter((n) => !apt.includes(n));
  return undeclared.length
    ? [{ message: `${file} ${verb} ${undeclared.join(', ')}, not declared in system.apt`, fix: `Add ${undeclared.join(', ')} to system.apt in volumio-plugin.json` }]
    : [];
};

const aptFindings = (command, apt, file) => {
  const changes = file === 'uninstall.sh' ? ['install', 'remove', 'purge'] : ['install'];
  const allowed = file === 'uninstall.sh' ? 'apt-get update, and install, remove or purge of the packages in system.apt' : 'apt-get update, and apt-get install of the packages in system.apt';
  const refused = (what) => ({ message: `${file} runs ${what}`, fix: `${file} may run only ${allowed}` });
  const apts = [...command.matchAll(APT_COMMAND)].flatMap(([, args]) => {
    const [sub, ...operands] = aptOperands(args);
    if (APT_QUERY.has(sub)) return [];
    return changes.includes(sub) ? changeFindings(file, APT_CHANGES[sub], operands, apt) : [refused(`apt-get ${sub ?? ''}`.trim())];
  });
  const dpkgs = [...command.matchAll(DPKG)].filter(([, option]) => !DPKG_QUERY.test(option)).map(([, option]) => refused(`dpkg ${option}`));
  const marks = [...command.matchAll(APT_MARK)].filter(([, sub]) => !sub.startsWith('show')).map(([, sub]) => refused(`apt-mark ${sub}`));
  return [...apts, ...dpkgs, ...marks, ...(APT_KEY.test(command) ? [refused('apt-key')] : [])];
};
// One finding per rule and line, messages joined.
const onePerRule = (found) => [...found.reduce((byRule, f) => {
  const seen = byRule.get(f.rule);
  return byRule.set(f.rule, seen ? { ...seen, message: `${seen.message}; ${f.message}`, fix: `${seen.fix}; ${f.fix}` } : f);
}, new Map()).values()];
// The command a line starts, with the lines it continues on (a trailing backslash).
const continued = (code, i) => {
  let text = code[i];
  for (let j = i + 1; /\\\s*$/.test(text) && j < code.length; j++) text = text.replace(/\\\s*$/, ' ') + code[j];
  return text.replace(/\\\s*$/, '');
};

// Each download is checked on its own, on a later line: its file reaches a digest check (sha256sum -c, sha512sum -c,
// shasum -a 256 -c) against a digest written in the script or a checksum file the script did not download or had
// signed, or a signature check against a key the script did not download.
// ponytail: line heuristics; a download read before its check is not seen. Parse with shfmt if that matters.
const DOWNLOADER = /\b(curl|wget)\b/;
// curl or wget as the command a piece runs, not a word in it: `command -v curl` downloads nothing.
const DOWNLOAD_COMMAND = /(?:^|\$\(|`|<\(|\()\s*(?:(?:if|then|else|elif|do|while|until|!|exec|time|command)\s+)*(?:[A-Za-z_]\w*=\S*\s+)*(?:sudo\s+(?:-\S+\s+)*)?(?:\S*\/)?(?:curl|wget)\b/;
const TO_SHELL = /\|\s*(sudo\s+)?(ba|da|z)?sh\b|\b(?:(?:ba|da|z)?sh|eval|source|\.)\s+(?:-c\s+)?["']?(?:\$\(|<\(|`)\s*(?:sudo\s+)?(?:curl|wget)\b/;
const isDigestCheck = (piece) =>
  (/\bsha(256|512)sum\b/.test(piece) || (/\bshasum\b/.test(piece) && /\s-a\s*(256|512)\b/.test(piece))) && /\s(-c|--check)\b/.test(piece);
// A digest computed on a line that holds the expected one: [ "$(sha256sum f | cut -d' ' -f1)" = "<sha256>" ].
const COMPUTES = /\b(?:sha(256|512)sum|shasum|openssl\s+dgst)\b/;
// Signature checks, and the options that name the key they trust.
const SIGNATURE = /\b(?:openssl\s+(?:pkeyutl|dgst)\b[^;&|]*\s-verify\b|gpgv\b|gpg\b[^;&|]*\s--verify\b|minisign\b[^;&|]*\s-V|signify\b[^;&|]*\s-V|cosign\s+verify-blob\b)/;
const KEY_OPTIONS = new Set(['-inkey', '-verify', '--keyring', '-p', '-P', '--key']);
const GPG_IMPORT = /\bgpg\b[^;&|]*\s--import\b/;
const DIGEST = /\b(?:[0-9a-f]{128}|[0-9a-f]{64})\b/i;
const DIGEST_VAR = /^\s*(?:export\s+|readonly\s+|local\s+)?([A-Za-z_]\w*)=["']?(?:[0-9a-f]{128}|[0-9a-f]{64})["']?\s*$/i;
const unquote = (word) => word.replace(/^["']+|["')]+$/g, '');
const base = (path) => path.split('/').pop();

/** The file one curl or wget command writes; undefined when it writes to stdout or cannot be told. */
const outputOf = (piece) => {
  const words = piece.trim().split(/\s+/).map(unquote);
  const at = words.findIndex((w) => /(^|[/(])(curl|wget)$/.test(w));
  if (at < 0) return undefined;
  const tool = words[at].endsWith('wget') ? 'wget' : 'curl';
  const args = words.slice(at + 1);
  let out;
  let dir = '';
  let remote = tool === 'wget';
  let url;
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    const take = (rest) => (rest ? rest : args[++i]);
    let m;
    if ((m = /^1?>(.*)$/.exec(w))) out = take(m[1]);
    else if (tool === 'curl' && (m = /^-[a-zA-Z]*o(.*)$/.exec(w) ?? /^--output(?:=(.*))?$/.exec(w))) out = take(m[1]);
    else if (tool === 'curl' && (/^-[a-zA-Z]*O$/.test(w) || w === '--remote-name')) remote = true;
    else if (tool === 'wget' && (m = /^-[a-zA-Z]*O(.*)$/.exec(w) ?? /^--output-document(?:=(.*))?$/.exec(w))) out = take(m[1]);
    else if (tool === 'wget' && (m = /^-P(.*)$/.exec(w) ?? /^--directory-prefix(?:=(.*))?$/.exec(w))) dir = `${take(m[1])}/`;
    else if (/^(https?|ftp):\/\//i.test(w)) url = w;
  }
  if (out) return out === '-' ? undefined : out;
  const name = remote && url ? base(url.split(/[?#]/)[0]) : '';
  return name ? `${dir}${name}` : undefined;
};

/** The checksum file a digest check reads; undefined when it reads the sums from stdin. */
const sumsFileOf = (piece) => {
  const words = piece.trim().split(/\s+/);
  const args = words.slice(words.findIndex((w) => /(sha(256|512)sum|shasum)$/.test(w)) + 1);
  const operand = args.find((w, i) => (w === '-' || !w.startsWith('-')) && !/^(-a|--algorithm)$/.test(args[i - 1] ?? ''));
  return operand && operand !== '-' ? unquote(operand) : undefined;
};

const downloadFindings = (lines, code) => {
  const raw = lines.map((line) => line.match(CODE)[0]);
  const digestVars = raw.map((r) => r.match(DIGEST_VAR)?.[1]).filter(Boolean);
  const hasDigest = (r) => DIGEST.test(r) || digestVars.some((v) => r.includes(`$${v}`) || r.includes(`\${${v}}`));
  const downloads = code.flatMap((c, i) => {
    if (!DOWNLOADER.test(c)) return [];
    const command = continued(code, i);
    const pieces = command.match(PIECES) ?? [];
    const found = pieces.map((piece, k) => ({ piece, k })).filter(({ piece }) => DOWNLOAD_COMMAND.test(piece) && !PRINTS.test(piece));
    if (!found.length) return [];
    if (TO_SHELL.test(command)) return [{ line: i + 1, shell: true }];
    return found.map(({ piece, k }) => ({ line: i + 1, out: pieces[k + 1]?.trim() === '|' ? undefined : outputOf(piece) }));
  });
  const outputs = downloads.map((d) => d.out).filter(Boolean);
  const same = (a, b) => a === b || base(a) === base(b);
  const downloaded = (file) => outputs.some((o) => same(o, file));
  const names = (r, out) => r.includes(out) || r.includes(base(out));
  // A key imported from a download makes gpg's default keyring untrusted.
  const taintedKeyring = code.some((c, i) => GPG_IMPORT.test(c) && (DOWNLOADER.test(c) || outputs.some((o) => names(raw[i], o))));
  const trustedKey = (piece) => {
    const words = piece.trim().split(/\s+/).map(unquote);
    if (words.some((w, i) => KEY_OPTIONS.has(words[i - 1]) && downloaded(w))) return false;
    return !(/\bgpgv?\b/.test(piece) && !words.includes('--keyring') && taintedKeyring);
  };
  const later = ({ line }) => code.slice(line).map((c, j) => ({ pieces: c.match(PIECES) ?? [], c, r: raw[line + j] }));
  // The signature and the file it covers are both checked by it.
  const signed = downloads.filter((d) => d.out !== undefined && later(d).some(({ pieces, r }) => names(r, d.out) && pieces.some((p) => SIGNATURE.test(p) && trustedKey(p))));
  const trustedSums = (sums) => !downloaded(sums) || signed.some((d) => same(d.out, sums));
  const checked = (d) => d.out !== undefined && (signed.includes(d) || later(d).some(({ pieces, c, r }) => {
    const check = pieces.find(isDigestCheck);
    const sums = check && sumsFileOf(check);
    if (sums) return trustedSums(sums);
    return names(r, d.out) && COMPUTES.test(c) && hasDigest(r);
  }));
  return downloads.filter((d) => !checked(d)).map((d) => ({
    line: d.line,
    message: d.shell ? 'a download run by a shell: nothing checks it before it runs'
      : d.out === undefined ? 'a download that no checksum can check: piped, or written where the script cannot name it' : 'a download with no checksum check',
    fix: 'Save it to a file, then check that file with sha256sum -c against a digest written in the script or shipped in the plugin, or check its signature against a key the plugin ships',
  }));
};

/** set -e is the first command, and no set +e follows. */
const setEFindings = (code, file) => {
  const first = code.find((c) => c.trim())?.trim() ?? '';
  return [
    ...(SET_E.test(first) ? [] : [{ line: 1, message: `${file} does not stop on the first error`, fix: `Make set -eu the first command. A -e on the shebang line does not count: Volumio runs ${file} with sh` }]),
    ...code.flatMap((c, i) => (UNSET_E.test(c) ? [{ line: i + 1, message: `set +e lets ${file} go on after an error`, fix: 'Remove it; run a command that may fail as the condition of an if' }] : [])),
  ];
};

// The commands a line runs: a print command's text is left out, its command substitutions kept.
const commandsOf = (command) => (command.match(PIECES) ?? []).map((p) => (PRINTS.test(p) ? (p.match(SUBSTITUTION) ?? []).join(' ') : p)).join(' ');

// The two scripts Volumio runs with sh at install and uninstall.
const RUN_BY_VOLUMIO = ['install.sh', 'uninstall.sh'];
// What any other shell script that ships is checked for: what it can do to the device, not how it is written.
const SECURITY = new Set(['G2.shell.package-manager', 'G2.shell.sudoers', 'G2.shell.download', 'G2.shell.sudo-stdin']);

/**
 * G2 rules on the text of a shell script: all of them on install.sh and uninstall.sh, the security ones on any other.
 * @param {string} script
 * @param {string} file its path in the plugin
 * @param {string[]} [apt] the packages the manifest declares in system.apt
 */
export function shellFindings(script, file, apt = []) {
  const lines = script.split('\n');
  const code = lines.map(codeOf);
  const install = file !== 'uninstall.sh';
  const helper = !RUN_BY_VOLUMIO.includes(file);
  const rules = LINE_RULES.filter((r) => (install || !r.installOnly) && (!helper || SECURITY.has(r.rule)));
  const finding = (rule, { line, message, fix }) => ({ rule, severity: severityFor(rule), file, line, message: message.replace('{file}', file), fix });
  const byLine = (rule, found) => found.map((f) => finding(rule, f));
  const perLine = lines.map((text, i) => [
    ...rules.filter((r) => ((!install && r.uninstallTest) || r.test).test(r.raw ? text.match(CODE)[0] : code[i])).map((r) => finding(r.rule, { ...r, line: i + 1 })),
    // On the line the tool is on, not on a line it continues from.
    ...(APT_ON.test(code[i]) ? byLine('G2.shell.package-manager', aptFindings(commandsOf(continued(code, i)), apt, file).map((f) => ({ ...f, line: i + 1 }))) : []),
  ]);
  for (const f of byLine('G2.shell.download', downloadFindings(lines, code))) perLine[f.line - 1].push(f);
  const setE = file === 'install.sh' ? byLine('G2.shell.set-e', setEFindings(code, file)) : [];
  return [...setE, ...perLine.flatMap(onePerRule)];
}

/** @returns {string | undefined} the installed ShellCheck version */
export const shellcheckVersion = () => spawnSync('shellcheck', ['--version'], { encoding: 'utf8' }).stdout?.match(/version:\s*(\S+)/)?.[1];

// Line numbers are kept: each directive becomes an empty comment.
const DIRECTIVE = /^([ \t]*)#[ \t]*shellcheck\b.*$/gm;

// ShellCheck is optional on a laptop and required in CI, which installs it. The plugin cannot
// switch checks off: no .shellcheckrc (--norc), no '# shellcheck disable=' directives. Checked as
// dash, the shell Volumio runs install.sh with, whatever the shebang says.
const shellcheck = (script, file) => {
  const run = spawnSync('shellcheck', ['--norc', '--shell=dash', '-f', 'json1', '-S', 'warning', '-'], { input: script.replace(DIRECTIVE, '$1#'), encoding: 'utf8' });
  if (run.error || !run.stdout) return [];
  return JSON.parse(run.stdout).comments.map((c) => ({
    rule: `G2.shellcheck.SC${c.code}`,
    severity: severityFor(`G2.shellcheck.SC${c.code}`),
    file,
    line: c.line,
    message: c.message,
    fix: `https://www.shellcheck.net/wiki/SC${c.code}`,
  }));
};

// A shell script by its name or its shebang.
const SHELL_NAME = /\.(sh|bash)$/;
const SHELL_SHEBANG = /^#!\s*\S*\/(?:env\s+)?(?:ba|da|z|k)?sh\b/;
const firstLine = (path) => {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(128);
    return buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString('utf8').split('\n')[0];
  } finally {
    closeSync(fd);
  }
};
const isShellScript = (dir, file) => SHELL_NAME.test(file) || SHELL_SHEBANG.test(firstLine(join(dir, file)));

/**
 * G2 shell checks on every shell script that ships. Volumio runs install.sh and uninstall.sh as root with sh:
 * they get every rule and ShellCheck. A script they or the plugin start can do as much, so it gets the security rules.
 * @param {string} dir
 * @param {string[]} [apt] the packages the manifest declares in system.apt
 */
export function shellDir(dir, apt) {
  const run = RUN_BY_VOLUMIO.filter((file) => existsSync(join(dir, file)));
  const helpers = scannedFiles(dir).filter((file) => !run.includes(file) && isShellScript(dir, file));
  return [...run, ...helpers].flatMap((file) => {
    const script = readFileSync(join(dir, file), 'utf8');
    return [...shellFindings(script, file, apt), ...(run.includes(file) ? shellcheck(script, file) : [])];
  });
}

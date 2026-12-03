import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { lintSource, lintDir } from '../src/g2/js.js';

const rules = (code, file = 'index.js') => lintSource(code, file).map((f) => `${f.rule}:${f.line}`);

test('execSync blocks the backend', () => {
  assert.deepEqual(rules("var execSync = require('child_process').execSync;\nexecSync('ls');"), ['G2.js.sync-exec:1']);
});

test('exec from a destructured require runs a shell', () => {
  assert.deepEqual(rules("const { exec } = require('child_process');\nexec('ls');"), ['G2.js.shell:1']);
});

test('a call on the module binding is caught', () => {
  assert.deepEqual(rules("const cp = require('node:child_process');\ncp.spawnSync('ls', []);"), ['G2.js.sync-exec:2']);
});

test('spawn with shell: true runs a shell; with an argument list it does not', () => {
  const code = "const { spawn } = require('child_process');\nspawn('ls', ['-l'], { shell: true });\nspawn('ls', ['-l']);";
  assert.deepEqual(rules(code), ['G2.js.shell:2']);
});

test('RegExp exec is not child_process', () => {
  assert.deepEqual(rules("const m = /a/.exec('a');\nconst re = /b/; re.exec('b');"), []);
});

test('ES module imports are tracked', () => {
  assert.deepEqual(rules("import { execSync } from 'node:child_process';\nexecSync('ls');", 'index.mjs'), ['G2.js.sync-exec:1']);
});

test('process.exit and process-wide error handlers', () => {
  const code = "process.on('uncaughtException', () => {});\nprocess.on('SIGTERM', () => {});\nprocess.exit(1);";
  assert.deepEqual(rules(code), ['G2.js.global-handler:1', 'G2.js.process-exit:3']);
});

test('replacing a commandRouter method; assigning commandRouter itself is fine', () => {
  const code = 'self.commandRouter = context.coreCommand;\nself.commandRouter.volumioStop = function () {};';
  assert.deepEqual(rules(code), ['G2.js.command-router-override:2']);
});

test('console.log, not console.error', () => {
  assert.deepEqual(rules("console.log('a');\nconsole.error('b');"), ['G2.js.console-log:1']);
});

test('a file that does not parse is a finding', () => {
  assert.deepEqual(rules('function ('), ['G2.js.parse:1']);
});

test('an inline eslint-disable neither silences a rule nor adds findings', () => {
  const code = "// eslint-disable-next-line no-console\nconsole.log('a');\n/* eslint-disable */\nconst x = 1;";
  assert.deepEqual(rules(code), ['G2.js.console-log:2']);
});

test('an executable script (shebang) runs as its own process: exit and handlers are its own business', () => {
  const code = "#!/usr/bin/env node\nprocess.on('uncaughtException', () => {});\nprocess.exit(2);\nconsole.log('x');";
  assert.deepEqual(rules(code, 'relay/relay.js'), ['G2.js.console-log:4']);
});

test('a shell path runs a shell too; shell: false and an empty path do not', () => {
  const code = "const { spawn, execFile } = require('child_process');\nspawn('echo hi', [], { shell: '/bin/bash' });\nspawn('ls', [], { shell: false });\nexecFile('ls', [], { shell: '' });";
  assert.deepEqual(rules(code), ['G2.js.shell:2']);
});

test('a parameter that shadows the imported exec is not child_process: only taking exec is reported', () => {
  assert.deepEqual(rules("const { exec } = require('child_process');\nfunction run(exec) { exec('x'); }"), ['G2.js.shell:1']);
});

test('a call written before the require is still caught', () => {
  assert.deepEqual(rules("function start() { cp.execSync('ls'); }\nconst cp = require('child_process');\nmodule.exports = start;"), ['G2.js.sync-exec:1']);
});

test('a name declared twice resolves through every declaration', () => {
  assert.deepEqual(rules("var cp;\nvar cp = require('child_process');\ncp.execSync('ls');"), ['G2.js.sync-exec:3']);
});

test('taking exec or a blocking function from child_process is the finding, whatever name it goes on under', () => {
  const code = [
    "const util = require('util');",
    "const cp = require('child_process');",
    "const execP = util.promisify(require('node:child_process').exec);",
    'const run = util.promisify(cp.exec);',
    'const alias = cp.execSync;',
    'this.exec = cp.exec;',
    'const { exec: renamed } = cp;',
    "cp['execFileSync']('ls');",
  ].join('\n');
  assert.deepEqual(rules(code), ['G2.js.shell:3', 'G2.js.shell:4', 'G2.js.sync-exec:5', 'G2.js.shell:6', 'G2.js.shell:7', 'G2.js.sync-exec:8']);
});

test('a function taken once is reported once, not at each call', () => {
  assert.deepEqual(rules("const { execSync } = require('child_process');\nexecSync('a');\nexecSync('b');"), ['G2.js.sync-exec:1']);
});

test('G2 reads every JavaScript file that ships: nested tests, specs and minified files included', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g2js-'));
  const bad = "console.log('x');";
  const files = ['lib/test/run.js', 'lib/run.spec.js', 'lib/run.test.js', 'vendor/run.min.js', 'test/unit.js', 'tests/unit.js', 'node_modules/dep/index.js', 'lib/node_modules/dep/index.js'];
  for (const f of files) {
    mkdirSync(join(dir, dirname(f)), { recursive: true });
    writeFileSync(join(dir, f), bad);
  }
  assert.deepEqual(lintDir(dir).map((f) => f.file).sort(), ['lib/run.spec.js', 'lib/run.test.js', 'lib/test/run.js', 'vendor/run.min.js']);
});

test('a require written as a template literal is a require', () => {
  assert.deepEqual(rules('require(`child_process`).execSync("id");'), ['G2.js.sync-exec:1']);
  assert.deepEqual(rules('const cp = require(`node:child_process`);\ncp.exec("id");'), ['G2.js.shell:2']);
});

test('a name that copies the module or one of its functions is followed', () => {
  assert.deepEqual(rules("const a = require('child_process');\nconst b = a;\nb.execSync('id');"), ['G2.js.sync-exec:3']);
  assert.deepEqual(rules("const { spawn } = require('child_process');\nconst run = spawn;\nrun('ls', [], { shell: true });"), ['G2.js.shell:3']);
});

test('the module kept on an object, as plugins keep it on this or self, is followed', () => {
  const code = "function P() { this.cp = require('child_process'); }\nP.prototype.run = function () { return this.cp.execSync('id'); };\nP.prototype.later = function () { const { exec } = this.cp; return exec; };";
  assert.deepEqual(rules(code), ['G2.js.sync-exec:2', 'G2.js.shell:3']);
  // Before the assignment in the source, too.
  assert.deepEqual(rules("P.prototype.run = function () { this.cp.execSync('id'); };\nfunction P() { this.cp = require('child_process'); }"), ['G2.js.sync-exec:1']);
  // Another property of the same name on something that never held the module is not reported.
  assert.deepEqual(rules("const re = { exec: () => 1 };\nre.exec('x');"), []);
});

test('a dynamic import of child_process is a finding: the gate cannot see which function runs', () => {
  assert.deepEqual(rules("import('child_process').then((cp) => cp.execSync('id'));"), ['G2.js.dynamic-import:1']);
  assert.deepEqual(rules('const cp = await import(`node:child_process`);', 'index.mjs'), ['G2.js.dynamic-import:1']);
  assert.deepEqual(rules("import('./lib/other.js');"), []);
});

test('a shebang exempts a script the backend does not load: main and what it requires are modules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'g2js-'));
  const write = (f, text) => {
    mkdirSync(join(dir, dirname(f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  };
  const exits = '#!/usr/bin/env node\nprocess.exit(1);\n';
  write('index.js', `${exits}require('./lib/helper');\n`);
  write('lib/helper.js', exits);
  // Started by systemd or spawn, never required: its own process.
  write('relay/relay.js', exits);
  assert.deepEqual(lintDir(dir, 'index.js').map((f) => `${f.file}:${f.rule}`), ['index.js:G2.js.process-exit', 'lib/helper.js:G2.js.process-exit']);
  // A main elsewhere: the default is index.js.
  write('dist/main.js', `${exits}`);
  assert.deepEqual(lintDir(dir, './dist/main.js').map((f) => `${f.file}:${f.rule}`), ['dist/main.js:G2.js.process-exit']);
});

test('sudo -S through child_process is caught, in any flag form', () => {
  const spawn = "const { spawn } = require('child_process');\n";
  assert.deepEqual(rules(`${spawn}spawn('sudo', ['-S', 'ls']);`), ['G2.shell.sudo-stdin:2']);
  assert.deepEqual(rules(`${spawn}spawn('sudo', ['-kS', 'ls']);`), ['G2.shell.sudo-stdin:2']);
  assert.deepEqual(rules(`${spawn}spawn('/usr/bin/sudo', ['-u', 'volumio', '--stdin', 'ls']);`), ['G2.shell.sudo-stdin:2']);
  assert.deepEqual(rules("const cp = require('child_process');\ncp.execFile('sudo', ['-S', 'ls']);"), ['G2.shell.sudo-stdin:2']);
});

test('sudo without -S, or a -S that belongs to the command, is fine', () => {
  const spawn = "const { spawn } = require('child_process');\n";
  assert.deepEqual(rules(`${spawn}spawn('sudo', ['-n', 'ls']);`), []);
  assert.deepEqual(rules(`${spawn}spawn('sudo', ['sort', '-S', '1G']);`), []);
  assert.deepEqual(rules(`${spawn}spawn('ls', ['-S']);`), []);
});

test('a password echoed into sudo -S in an exec string is caught', () => {
  const found = rules("const cp = require('child_process');\ncp.execFile('sh', ['-c', 'echo x | sudo -S ls']);\ncp.exec('echo x | sudo -S ls');");
  assert.ok(found.includes('G2.shell.sudo-stdin:2') && found.includes('G2.shell.sudo-stdin:3'));
});

test('requiring Volumio code is caught; v-conf, relative and package modules are not', () => {
  assert.deepEqual(rules("const a = require('/volumio/app/plugins/x');\nconst b = require('/volumio/node_modules/v-conf');"), ['G2.js.volumio-require:1']);
  assert.deepEqual(rules("require('./lib');\nrequire('fs-extra');\nrequire('/volumio/node_modules/v-conf');"), []);
  assert.deepEqual(rules("require(`/volumio/app/x`);"), ['G2.js.volumio-require:1']);
  assert.deepEqual(rules("const base = '/volumio/app';\nrequire(`${base}/y`);"), ['G2.js.volumio-require:2']);
  assert.deepEqual(rules("require(`${process.env.X}/volumio/y`);\nrequire(name);"), []);
});

test('import, import() and export from of Volumio code are caught', () => {
  const code = "import a from '/volumio/app/x.js';\nconst b = await import('/volumio/app/y.js');\nexport * from '/volumio/app/z.js';\nimport c from '/volumio/node_modules/v-conf';";
  assert.deepEqual(rules(code, 'index.mjs'), ['G2.js.volumio-require:1', 'G2.js.volumio-require:2', 'G2.js.volumio-require:3']);
});

// A plugin folder holding these files, with the controller's async methods found from package.json main.
const asyncIn = (files, main = 'index.js') => {
  const dir = mkdtempSync(join(tmpdir(), 'async-'));
  for (const [name, code] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), code);
  }
  return lintDir(dir, main).filter((f) => f.rule === 'G2.js.async-method').map((f) => `${f.file}:${f.line}`);
};

test('an async method Volumio calls on the controller is caught; one on a helper class is not', () => {
  const code = [
    'class Helper { async search() {} async stop() {} }',
    'function Plugin() {}',
    'Plugin.prototype.onStart = async function () {};',
    'Plugin.prototype.getUIConfig = async () => ({});',
    'Plugin.prototype.fetchAll = async function () {};',
    'Plugin.prototype.onStop = function () {};',
    'Helper.prototype.pause = async function () {};',
    'module.exports = Plugin;',
  ].join('\n');
  assert.deepEqual(asyncIn({ 'index.js': code }), ['index.js:3', 'index.js:4']);
});

test('a controller exported as a class', () => {
  const code = 'class Other { async search() {} }\nclass Plugin {\n  async onStop() {}\n  async fetchAll() {}\n  onStart() {}\n}\nmodule.exports = Plugin;';
  assert.deepEqual(asyncIn({ 'index.js': code }), ['index.js:3']);
  assert.deepEqual(asyncIn({ 'index.js': 'module.exports = class {\n  async handleBrowseUri() {}\n};' }), ['index.js:2']);
  assert.deepEqual(asyncIn({ 'index.js': 'export default class Plugin {\n  async search() {}\n}' }, 'index.js'), ['index.js:2']);
});

test('a controller exported through exports.default, as TypeScript compiles it', () => {
  const code = '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\nclass Plugin {\n  async explodeUri() {}\n}\nclass Helper {\n  async search() {}\n}\nexports.default = Plugin;';
  assert.deepEqual(asyncIn({ 'index.js': code }), ['index.js:4']);
});

test('index.js requiring a dist file: the controller is found one file away', () => {
  const dist = 'class Plugin {\n  async onStart() {}\n}\nclass Helper {\n  async stop() {}\n}\nmodule.exports = Plugin;';
  assert.deepEqual(asyncIn({ 'index.js': "module.exports = require('./dist/index');", 'dist/index.js': dist }), ['dist/index.js:2']);
  const ts = "const m = __importDefault(require('./dist/index'));\nmodule.exports = m.default;";
  const distDefault = 'class Plugin {\n  async onStop() {}\n}\nexports.default = Plugin;';
  assert.deepEqual(asyncIn({ 'index.js': ts, 'dist/index.js': distDefault }), ['dist/index.js:2']);
});

test('a controller the gate cannot resolve gives no finding', () => {
  const methods = 'class Plugin {\n  async onStart() {}\n}\n';
  assert.deepEqual(asyncIn({ 'index.js': `${methods}module.exports = makePlugin(Plugin);` }), []);
  assert.deepEqual(asyncIn({ 'index.js': `${methods}module.exports = require(name);` }), []);
  assert.deepEqual(asyncIn({ 'index.js': methods }), []);
});

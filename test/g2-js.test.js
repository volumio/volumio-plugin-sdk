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

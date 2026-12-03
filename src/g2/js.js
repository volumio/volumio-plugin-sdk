import { readFileSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import { Linter } from 'eslint';
import { rule, staticString } from './rule.js';
import { controllerRule } from './controller.js';
import { scannedFiles } from '../ships.js';
import { SUDO_STDIN_FIX } from './sudo.js';
import { severityFor } from '../severity.js';

const FIXES = {
  'G2.js.sync-exec': 'Use execFile or spawn and wait on the result asynchronously',
  'G2.js.shell': 'Pass the command and its arguments as a list to execFile or spawn, without shell: true',
  'G2.js.process-exit': 'Throw or return an error and let Volumio handle it',
  'G2.js.global-handler': 'Handle errors where they happen',
  'G2.js.command-router-override': 'Ask for a capability instead of replacing a core method',
  'G2.js.console-log': 'Log through this.logger',
  'G2.js.parse': 'Fix the syntax error',
  'G2.shell.sudo-stdin': SUDO_STDIN_FIX,
  'G2.js.volumio-require': 'Use what the plugin context gives you (this.commandRouter, this.context) and ship your own modules; v-conf is the one module of Volumio you may load',
  'G2.js.async-method': 'Return a kew promise (libQ.defer()) instead of declaring the method async',
  'G2.js.dynamic-import': 'Use require or a static import, so the gate sees which function runs',
};

const JS = new Set(['.js', '.cjs', '.mjs']);

const linter = new Linter();
// noInlineConfig: a comment in the plugin must not switch a gate rule off.
const config = (sourceType, rules, settings) => ({
  languageOptions: { ecmaVersion: 'latest', sourceType },
  linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'off' },
  plugins: { volumio: { rules } },
  rules: Object.fromEntries(Object.keys(rules).map((name) => [`volumio/${name}`, 'error'])),
  settings,
});

const verify = (code, file, rules = { g2: rule }, settings = {}) => {
  const first = extname(file) === '.mjs' ? 'module' : 'commonjs';
  const messages = linter.verify(code, config(first, rules, settings), { filename: file });
  // A .js file may still be an ES module; try again before calling it broken.
  if (first === 'commonjs' && messages.some((m) => m.fatal)) {
    const asModule = linter.verify(code, config('module', rules, settings), { filename: file });
    if (!asModule.some((m) => m.fatal)) return asModule;
  }
  return messages;
};

/**
 * G2 JavaScript checks on one source text.
 * @param {string} code
 * @param {string} file path relative to the plugin root, used in findings
 * @param {{ module?: boolean }} [options] module: the backend loads the file, so a shebang does not make it its own process
 * @returns {Array<{ rule: string, severity: 'error' | 'warning', file: string, line: number, message: string, fix: string }>}
 */
export function lintSource(code, file, { module = false } = {}) {
  return verify(code, file, { g2: rule }, { volumioModule: module }).filter((m) => m.fatal || m.ruleId === 'volumio/g2').map((m) => {
    const id = m.fatal ? 'G2.js.parse' : m.messageId;
    return { rule: id, severity: severityFor(id), file, line: m.line, message: m.message, fix: FIXES[id] };
  });
}

/** The relative files a source requires or imports, by a string the gate can read. */
const specifiersOf = (code, file) => {
  const found = [];
  const add = (node) => {
    const specifier = staticString(node);
    if (specifier?.startsWith('.')) found.push(specifier);
  };
  const specifiers = {
    create: () => ({
      CallExpression: (n) => n.callee.type === 'Identifier' && n.callee.name === 'require' && add(n.arguments[0]),
      ImportDeclaration: (n) => add(n.source),
      ImportExpression: (n) => add(n.source),
      ExportAllDeclaration: (n) => add(n.source),
      ExportNamedDeclaration: (n) => n.source && add(n.source),
    }),
  };
  verify(code, file, { specifiers });
  return found;
};

// Node's resolution, among the files G2 reads: the path, then with an extension, then its index.js.
const resolveFrom = (files, from, specifier) => {
  const base = posix.normalize(posix.join(posix.dirname(from), specifier));
  return [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}/index.js`].find((f) => files.has(f));
};

// ponytail: a require the gate cannot read (a computed path) is not followed: that file keeps its shebang exemption.
/** main and every file it requires, directly or not: the modules the backend loads. */
const modulesOf = (sources, main) => {
  const seen = new Set();
  const visit = (file) => {
    if (!sources.has(file) || seen.has(file)) return;
    seen.add(file);
    specifiersOf(sources.get(file), file).forEach((specifier) => visit(resolveFrom(sources, file, specifier)));
  };
  visit(posix.normalize(main));
  return seen;
};

// The controller is the class main exports. TypeScript plugins keep it a file away: one require or re-export is followed.
const MAX_HOPS = 1;

const controllerOf = (code, file) => {
  const out = { exports: [], methods: [] };
  verify(code, file, { controller: controllerRule(out) });
  return out;
};

// ponytail: a controller the gate cannot resolve (a computed export, a deeper chain) gives no finding: no matching by method name alone.
/** The async methods Volumio calls that main's exported controller declares. */
const asyncMethods = (sources, main) => {
  const collected = new Map();
  const infoOf = (file) => {
    if (!collected.has(file)) collected.set(file, controllerOf(sources.get(file), file));
    return collected.get(file);
  };
  const visit = (file, hops) => {
    if (!sources.has(file)) return [];
    const info = infoOf(file);
    return info.exports.flatMap((exported) => {
      if (exported.local) return info.methods.filter((m) => m.owner === exported.local).map((m) => ({ ...m, file }));
      const target = hops < MAX_HOPS && exported.spec.startsWith('.') ? resolveFrom(sources, file, exported.spec) : undefined;
      return target ? visit(target, hops + 1) : [];
    });
  };
  return visit(posix.normalize(main), 0);
};

const asyncFinding = (m) => ({
  rule: 'G2.js.async-method', severity: severityFor('G2.js.async-method'), file: m.file, line: m.line,
  message: `${m.name} is async: Volumio waits on a kew promise`, fix: FIXES['G2.js.async-method'],
});

/**
 * G2 JavaScript checks on every JavaScript file of a plugin that ships, dependencies excluded.
 * @param {string} dir
 * @param {string} [main] package.json main: it and what it requires are modules the backend loads
 */
export function lintDir(dir, main = 'index.js') {
  const sources = new Map(scannedFiles(dir).filter((file) => JS.has(extname(file))).map((file) => [file, readFileSync(join(dir, file), 'utf8')]));
  const modules = modulesOf(sources, main);
  const found = [...sources].flatMap(([file, code]) => lintSource(code, file, { module: modules.has(file) }));
  return [...found, ...asyncMethods(sources, main).map(asyncFinding)];
}

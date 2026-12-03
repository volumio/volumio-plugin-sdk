import { lineSudoStdin, sudoReadsStdin } from './sudo.js';

// One ESLint rule for every G2 JavaScript check; each messageId is the G2 rule id.
const CHILD_PROCESS = new Set(['child_process', 'node:child_process']);
const SYNC = new Set(['execSync', 'execFileSync', 'spawnSync']);
// Taking one of these from child_process is the finding: no later name can hide it.
const SINKS = new Set(['exec', ...SYNC]);
const sinkMessage = (name) => (SYNC.has(name) ? 'G2.js.sync-exec' : 'G2.js.shell');
const SHELL_OPTION = new Set(['spawn', 'execFile']);
const GLOBAL_EVENTS = new Set(['uncaughtException', 'unhandledRejection']);
const LISTEN = new Set(['on', 'once', 'addListener', 'prependListener']);
const ROUTER = new Set(['commandRouter', 'coreCommand']);

// Volumio's own code is off limits, except the one module plugins may load.
const ALLOWED_VOLUMIO_MODULE = '/volumio/node_modules/v-conf';
const isVolumioCode = (path) => (path === '/volumio' || path.startsWith('/volumio/')) && path !== ALLOWED_VOLUMIO_MODULE;
// Methods Volumio calls and waits on as a kew promise: an async function returns a native one.
const VOLUMIO_METHODS = new Set([
  'onVolumioStart', 'onStart', 'onStop', 'onVolumioShutdown', 'onVolumioReboot', 'onRestart', 'onInstall', 'onUninstall',
  'getUIConfig', 'getConfigurationFiles', 'setUIConfig', 'getConf', 'setConf',
  'handleBrowseUri', 'explodeUri', 'search', 'clearAddPlayTrack', 'stop', 'pause', 'resume', 'seek', 'next', 'previous', 'goto',
  'getAlbumArt', 'prefetch',
]);
const isAsyncFunction = (node) => (node?.type === 'FunctionExpression' || node?.type === 'ArrowFunctionExpression') && node.async;
const keyOf = (node) => (node.computed ? node.property.value : node.property.name);
const isMember = (node, object, props) =>
  node?.type === 'MemberExpression' && node.object.type === 'Identifier' && node.object.name === object && props.has(keyOf(node));
/** The text of a string literal, or of a template literal with nothing interpolated. */
export const staticString = (node) => {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  return node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined;
};
const isRequireOfChildProcess = (node) =>
  node?.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require' &&
  CHILD_PROCESS.has(staticString(node.arguments[0]));
const keyName = (key) => key.name ?? key.value;
// shell: true or a shell path runs one; only a literal false (or empty path) is known not to.
const hasShellOption = (args) =>
  args.some((a) => a.type === 'ObjectExpression' &&
    a.properties.some((p) => p.type === 'Property' && keyName(p.key) === 'shell' && (p.value.type !== 'Literal' || Boolean(p.value.value))));

export const rule = {
  meta: {
    type: 'problem',
    messages: {
      'G2.js.sync-exec': '{{name}} blocks the backend while the command runs',
      'G2.js.shell': '{{name}} runs the command through a shell',
      'G2.js.process-exit': 'process.{{name}} stops the whole backend',
      'G2.js.global-handler': "process.{{name}}('{{event}}') changes how the whole backend fails",
      'G2.js.command-router-override': 'replacing commandRouter.{{name}} changes Volumio for every plugin',
      'G2.js.console-log': 'console.log bypasses the Volumio logger',
      'G2.shell.sudo-stdin': 'sudo is given a password on stdin',
      'G2.js.volumio-require': "'{{name}}' is Volumio's own code, which a plugin must not load",
      'G2.js.async-method': '{{name}} is async: Volumio waits on a kew promise',
      'G2.js.dynamic-import': "import('{{name}}') hides which of its functions runs",
    },
  },
  create(context) {
    const { sourceCode } = context;
    // Scope analysis runs before traversal: a name resolves to its declaration wherever it is written.
    const variableOf = (identifier) => {
      for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable;
      }
      return undefined;
    };
    // What one declaration binds a name to: the child_process module ({ module }), one of its functions ({ fn }), or neither.
    const bindingOfDef = (def, identifier, seen) => {
      if (def.type === 'ImportBinding') {
        if (!CHILD_PROCESS.has(def.parent.source.value)) return undefined;
        return def.node.type === 'ImportSpecifier' ? { fn: keyName(def.node.imported) } : { module: true };
      }
      if (def.type !== 'Variable') return undefined;
      const { id, init } = def.node;
      const value = valueOf(init, seen);
      if (!value || id.type === 'Identifier') return value;
      const prop = value.module && id.type === 'ObjectPattern' &&
        id.properties.find((p) => p.type === 'Property' && p.value.type === 'Identifier' && p.value.name === identifier.name);
      return prop ? { fn: keyName(prop.key) } : undefined;
    };
    // What an expression is: the module, one of its functions, or neither. A name is followed to what it copies.
    const valueOf = (node, seen) => {
      if (isRequireOfChildProcess(node)) return { module: true };
      if (node?.type === 'Identifier') return bindingOf(node, seen);
      if (node?.type === 'MemberExpression' && valueOf(node.object, seen)?.module) return { fn: keyOf(node) };
      return undefined;
    };
    // A name declared more than once (var) has one definition per declaration; seen stops a = b, b = a.
    const bindingOf = (identifier, seen = new Set()) => {
      const variable = variableOf(identifier);
      if (!variable || seen.has(variable)) return undefined;
      seen.add(variable);
      return variable.defs.map((def) => bindingOfDef(def, identifier, seen)).find(Boolean);
    };
    const childProcessFunction = (callee) => {
      if (callee.type === 'Identifier') return bindingOf(callee)?.fn;
      if (callee.type !== 'MemberExpression') return undefined;
      if (isRequireOfChildProcess(callee.object)) return keyOf(callee);
      return callee.object.type === 'Identifier' && bindingOf(callee.object)?.module ? keyOf(callee) : undefined;
    };
    // A string the gate can read: a literal, a template literal or a sum of readable parts, a const that holds one.
    const resolveString = (node, seen = new Set()) => {
      if (node?.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined;
      if (node?.type === 'TemplateLiteral') {
        const parts = node.expressions.map((e) => resolveString(e, seen));
        return parts.includes(undefined) ? undefined : node.quasis.map((q, i) => q.value.cooked + (parts[i] ?? '')).join('');
      }
      if (node?.type === 'BinaryExpression' && node.operator === '+') {
        const [left, right] = [resolveString(node.left, seen), resolveString(node.right, seen)];
        return left === undefined || right === undefined ? undefined : left + right;
      }
      if (node?.type !== 'Identifier') return undefined;
      const variable = variableOf(node);
      const def = variable?.defs.length === 1 ? variable.defs[0] : undefined;
      if (!def || def.type !== 'Variable' || def.parent.kind !== 'const' || def.node.id.type !== 'Identifier' || seen.has(variable)) return undefined;
      return resolveString(def.node.init, new Set(seen).add(variable));
    };
    const checkVolumioPath = (node, source) => {
      const name = resolveString(source);
      if (name !== undefined && isVolumioCode(name)) report(node, 'G2.js.volumio-require', { name });
    };
    // sudo run through child_process with -S: spawn('sudo', ['-S', ...]) or exec('echo x | sudo -S ...').
    const reportSudoStdin = (node) => {
      const [command, args] = node.arguments;
      const text = resolveString(command);
      if (text === undefined) return;
      const words = args?.type === 'ArrayExpression' ? args.elements.map((e) => resolveString(e)) : [];
      const viaArgs = /(^|\/)sudo$/.test(text) && !words.includes(undefined) && sudoReadsStdin(words);
      if (viaArgs || lineSudoStdin(text) || words.some((w) => w && lineSudoStdin(w))) report(node, 'G2.shell.sudo-stdin');
    };
    const report = (node, messageId, data) => context.report({ node, messageId, data });
    // The child_process module itself: the require call, or a name bound to it.
    const isModule = (node) => isRequireOfChildProcess(node) || (node?.type === 'Identifier' && Boolean(bindingOf(node)?.module));
    const reportSink = (node, name) => (SINKS.has(name) ? report(node, sinkMessage(name), { name }) : undefined);
    const reportPattern = (pattern) => pattern.properties
      .filter((p) => p.type === 'Property' && !p.computed)
      .forEach((p) => reportSink(p, keyName(p.key)));
    // A function read from the module: a sink is the finding; spawn or execFile only with a shell option.
    const reportCall = (member) => {
      const name = keyOf(member);
      const call = member.parent;
      if (SHELL_OPTION.has(name) && call?.type === 'CallExpression' && call.callee === member && hasShellOption(call.arguments)) return report(call, 'G2.js.shell', { name });
      return reportSink(member, name);
    };
    // A file with a shebang is an executable run as its own process, unless the backend loads it: main, and what main requires.
    const ownProcess = context.sourceCode.text.startsWith('#!') && !context.settings.volumioModule;
    // ponytail: the module kept on an object (this.cp = require('child_process')) is followed by the property name, on any object.
    const heldProps = new Set();
    const onHeld = [];
    const held = (node) => node?.type === 'MemberExpression' && heldProps.has(keyOf(node));

    return {
      MemberExpression(node) {
        if (isModule(node.object)) reportSink(node, keyOf(node));
        if (node.object.type === 'MemberExpression') onHeld.push(() => held(node.object) && reportCall(node));
      },
      VariableDeclarator(node) {
        if (node.id.type === 'ObjectPattern' && isModule(node.init)) reportPattern(node.id);
        if (node.id.type === 'ObjectPattern') onHeld.push(() => held(node.init) && reportPattern(node.id));
      },
      ExportAllDeclaration: (node) => checkVolumioPath(node, node.source),
      ExportNamedDeclaration: (node) => node.source && checkVolumioPath(node, node.source),
      MethodDefinition(node) {
        if (!node.computed && node.key.type === 'Identifier' && node.value.async && VOLUMIO_METHODS.has(node.key.name)) report(node, 'G2.js.async-method', { name: node.key.name });
      },
      ImportExpression(node) {
        checkVolumioPath(node, node.source);
        const name = staticString(node.source);
        if (CHILD_PROCESS.has(name)) report(node, 'G2.js.dynamic-import', { name });
      },
      'Program:exit'() {
        onHeld.forEach((check) => check());
      },
      ImportDeclaration(node) {
        checkVolumioPath(node, node.source);
        if (!CHILD_PROCESS.has(node.source.value)) return;
        node.specifiers.filter((s) => s.type === 'ImportSpecifier').forEach((s) => reportSink(s, keyName(s.imported)));
      },
      CallExpression(node) {
        const name = childProcessFunction(node.callee);
        if (name) reportSudoStdin(node);
        if (node.callee.type === 'Identifier' && node.callee.name === 'require' && !variableOf(node.callee)?.defs.length) checkVolumioPath(node, node.arguments[0]);
        if (SHELL_OPTION.has(name) && hasShellOption(node.arguments)) return report(node, 'G2.js.shell', { name });
        if (!ownProcess && isMember(node.callee, 'process', new Set(['exit', 'abort']))) return report(node, 'G2.js.process-exit', { name: keyOf(node.callee) });
        const event = node.arguments[0]?.value;
        if (!ownProcess && isMember(node.callee, 'process', LISTEN) && GLOBAL_EVENTS.has(event)) {
          return report(node, 'G2.js.global-handler', { name: keyOf(node.callee), event });
        }
        if (isMember(node.callee, 'console', new Set(['log']))) return report(node, 'G2.js.console-log');
        return undefined;
      },
      AssignmentExpression(node) {
        if (node.left.type === 'ObjectPattern' && isModule(node.right)) reportPattern(node.left);
        if (node.left.type === 'MemberExpression' && isModule(node.right) && typeof keyOf(node.left) === 'string') heldProps.add(keyOf(node.left));
        const target = node.left;
        const proto = target.type === 'MemberExpression' && target.object.type === 'MemberExpression' && keyOf(target.object) === 'prototype';
        if (proto && isAsyncFunction(node.right) && VOLUMIO_METHODS.has(keyOf(target))) report(node, 'G2.js.async-method', { name: keyOf(target) });
        if (target.type === 'MemberExpression' && target.object.type === 'MemberExpression' && ROUTER.has(keyOf(target.object))) {
          report(node, 'G2.js.command-router-override', { name: keyOf(target) });
        }
      },
    };
  },
};

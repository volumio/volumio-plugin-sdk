import { staticString } from './rule.js';

// Methods Volumio calls and waits on as a kew promise: an async function returns a native one.
const VOLUMIO_METHODS = new Set([
  'onVolumioStart', 'onStart', 'onStop', 'onVolumioShutdown', 'onVolumioReboot', 'onRestart', 'onInstall', 'onUninstall',
  'getUIConfig', 'getConfigurationFiles', 'setUIConfig', 'getConf', 'setConf',
  'handleBrowseUri', 'explodeUri', 'search', 'clearAddPlayTrack', 'stop', 'pause', 'resume', 'seek', 'next', 'previous', 'goto',
  'getAlbumArt', 'prefetch',
]);
// What an exported class or function with no name of its own is called here.
const EXPORTED = '<export>';

const keyOf = (node) => (node.computed ? node.property.value : node.property.name);
const isNamed = (node, name) => node.type === 'Identifier' && node.name === name;
// module.exports, exports.default and module.exports.default: where the backend's controller is exported.
const isExportTarget = (node) => {
  if (node?.type !== 'MemberExpression') return false;
  if (isNamed(node.object, 'module')) return keyOf(node) === 'exports';
  if (isNamed(node.object, 'exports')) return keyOf(node) === 'default';
  return node.object.type === 'MemberExpression' && isNamed(node.object.object, 'module') && keyOf(node.object) === 'exports' && keyOf(node) === 'default';
};
const isAsyncFunction = (node) => (node?.type === 'FunctionExpression' || node?.type === 'ArrowFunctionExpression') && node.async;

/**
 * An ESLint rule that records, into `out`, what a file exports as its controller and the async methods Volumio calls
 * that it defines: exports are { local: name } (defined in the file) or { spec } (required from another file);
 * methods are { owner, name, line }. It reports nothing: js.js decides which belong to the controller.
 * @param {{ exports: object[], methods: object[] }} out
 */
export const controllerRule = (out) => ({
  create(context) {
    const { sourceCode } = context;
    const variableOf = (identifier) => {
      for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
        const variable = scope.set.get(identifier.name);
        if (variable) return variable;
      }
      return undefined;
    };
    const isRequire = (node) => node?.type === 'CallExpression' && isNamed(node.callee, 'require');
    // The file an expression loads: require('./x'), __importDefault(require('./x')), either with .default, or a name bound to one.
    const specOf = (node, seen = new Set()) => {
      if (isRequire(node)) return staticString(node.arguments[0]);
      if (node?.type === 'CallExpression' && node.arguments.length === 1) return specOf(node.arguments[0], seen);
      if (node?.type === 'MemberExpression' && keyOf(node) === 'default') return specOf(node.object, seen);
      if (node?.type !== 'Identifier') return undefined;
      const variable = variableOf(node);
      if (!variable || seen.has(variable)) return undefined;
      seen.add(variable);
      return variable.defs.map((def) => {
        if (def.type === 'ImportBinding') return def.node.type === 'ImportNamespaceSpecifier' ? undefined : def.parent.source.value;
        return def.type === 'Variable' ? specOf(def.node.init, seen) : undefined;
      }).find(Boolean);
    };
    // What an exported expression is: a class or function of this file, or a file it comes from.
    const exportOf = (node) => {
      if (node?.type === 'ClassExpression' || node?.type === 'FunctionExpression') return { local: node.id?.name ?? EXPORTED };
      const spec = specOf(node);
      if (spec !== undefined) return { spec };
      return node?.type === 'Identifier' ? { local: node.name } : undefined;
    };
    const addExport = (node) => {
      const found = exportOf(node);
      if (found) out.exports.push(found);
    };
    // The name a class or prototype goes by: its own, its variable's, or EXPORTED when it is exported unnamed.
    const classOwner = (cls) => {
      if (cls.id) return cls.id.name;
      const { parent } = cls;
      if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
      const exported = parent.type === 'ExportDefaultDeclaration' || (parent.type === 'AssignmentExpression' && isExportTarget(parent.left));
      return exported ? EXPORTED : undefined;
    };
    const addMethod = (owner, name, node) => {
      if (owner && VOLUMIO_METHODS.has(name)) out.methods.push({ owner, name, line: node.loc.start.line });
    };
    const addClassMember = (node) => {
      const cls = node.parent.parent;
      if (!node.static && !node.computed && node.key.type === 'Identifier') addMethod(classOwner(cls), node.key.name, node);
    };
    return {
      AssignmentExpression(node) {
        if (isExportTarget(node.left)) addExport(node.right);
        const { left } = node;
        const onPrototype = left.type === 'MemberExpression' && left.object.type === 'MemberExpression' && keyOf(left.object) === 'prototype' && left.object.object.type === 'Identifier';
        if (onPrototype && isAsyncFunction(node.right)) addMethod(left.object.object.name, keyOf(left), node);
      },
      ExportDefaultDeclaration(node) {
        const { declaration } = node;
        if (declaration.type === 'ClassDeclaration' || declaration.type === 'FunctionDeclaration') out.exports.push({ local: declaration.id?.name ?? EXPORTED });
        else addExport(declaration);
      },
      ExportNamedDeclaration(node) {
        node.specifiers.filter((s) => (s.exported.name ?? s.exported.value) === 'default').forEach((s) => {
          if (node.source) out.exports.push({ spec: node.source.value });
          else out.exports.push({ local: s.local.name });
        });
      },
      MethodDefinition(node) {
        if (node.value.async && node.kind === 'method') addClassMember(node);
      },
      PropertyDefinition(node) {
        if (isAsyncFunction(node.value)) addClassMember(node);
      },
    };
  },
});

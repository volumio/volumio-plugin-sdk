// Top-level entries that never ship: the device installs what is left. G2 reads what ships.
export const NOT_SHIPPED = new Set([
  '.git', '.github', '.gitignore', 'node_modules', 'test', 'tests', '__tests__',
  // What init writes for the developer and their coding agent.
  'AGENTS.md', 'CLAUDE.md', 'VOLUMIO_API.md',
]);

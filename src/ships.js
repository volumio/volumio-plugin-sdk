import { readdirSync } from 'node:fs';
import { join } from 'node:path';

// Top-level entries that never ship: the device installs what is left. G2 reads what ships.
export const NOT_SHIPPED = new Set([
  '.git', '.github', '.gitignore', 'node_modules', 'test', 'tests', '__tests__',
  // What init writes for the developer and their coding agent.
  'AGENTS.md', 'CLAUDE.md', 'VOLUMIO_API.md',
]);

// Folders G2 does not read at any depth: the dependencies (G2.audit and G2.licence read those) and git data.
const UNREAD = new Set(['node_modules', '.git']);

/** Whether G2 reads a path of the plugin, relative to its root. */
export const scanned = (rel) => !NOT_SHIPPED.has(rel.split('/')[0]) && !rel.split('/').some((part) => UNREAD.has(part));

/**
 * Every regular file G2 reads, sorted: the one list the JavaScript, shell and secret checks share,
 * so check and package see the same files.
 * @returns {string[]} paths relative to root
 */
export const scannedFiles = (root, rel = '') =>
  readdirSync(join(root, rel), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (!scanned(path)) return [];
      if (e.isDirectory()) return scannedFiles(root, path);
      return e.isFile() ? [path] : [];
    });

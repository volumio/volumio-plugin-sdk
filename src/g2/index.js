import { lintDir } from './js.js';
import { shellDir } from './shell.js';
import { secretFindings } from './secrets.js';

/**
 * Gate G2: every finding at the severity its rule has.
 * @param {string} dir
 * @param {{ apt?: string[], main?: string }} plugin  apt: the packages in system.apt; main: package.json main
 */
export const g2 = (dir, { apt, main }) => [...lintDir(dir, main), ...shellDir(dir, apt), ...secretFindings(dir)];

import { SHELLCHECK_VERSION, shellcheckVersion } from './g2/shell.js';
import { GITLEAKS_VERSION, gitleaksVersion } from './g2/secrets.js';

const PINNED = [['ShellCheck', SHELLCHECK_VERSION], ['gitleaks', GITLEAKS_VERSION]];

/**
 * What the gates cannot check here as the Volumio build does: a tool that is missing, or another version
 * than the one the build pins. Another version finds other things, so a pass here is not a pass there.
 * @param {Record<string, string | undefined>} [found] the version of each tool on this machine
 * @returns {string[]}
 */
export const toolGaps = (found = { ShellCheck: shellcheckVersion(), gitleaks: gitleaksVersion() }) =>
  PINNED.flatMap(([name, pinned]) => {
    const version = found[name]?.replace(/^v/, '');
    if (!version) return [`${name} is not installed`];
    return version === pinned ? [] : [`${name} ${version} runs here, the Volumio build runs ${pinned}`];
  });

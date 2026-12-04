// A password handed to sudo on stdin: shell scripts and JavaScript share the one reading of sudo's options.
export const SUDO_STDIN_FIX = 'Do not feed sudo a password: ask for the capability you need instead';

// Options of sudo that take the next word as their value.
const WITH_VALUE = /^(-[a-zA-Z]*[uUgGhpCDRTrt]|--(?:user|group|host|prompt|close-from|chdir|chroot|role|type|other-user|command-timeout)|)$/;
const STDIN_FLAG = /^(-[a-zA-Z]*S[a-zA-Z]*|--stdin)$/;

/** Whether the words after `sudo` read the password from stdin: -S, --stdin, or -S among combined short flags, before the command. */
export const sudoReadsStdin = (words) => {
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (!word.startsWith('-')) return false;
    if (STDIN_FLAG.test(word)) return true;
    if (WITH_VALUE.test(word) && word.length > 0) i++;
  }
  return false;
};

/** Whether a command line (a shell script line, or an exec string) runs sudo with the password on stdin. */
export const lineSudoStdin = (line) =>
  [...line.matchAll(/(?:^|[\s;&|(`'"])sudo\s+([^;&|)`]*)/g)].some(([, rest]) =>
    sudoReadsStdin(rest.trim().split(/\s+/).map((w) => w.replace(/^["']+|["']+$/g, ''))));

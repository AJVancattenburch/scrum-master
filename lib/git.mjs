import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CommandError } from './command-error.mjs';

const SCRIPT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export function git(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    throw new CommandError('git', args, err);
  }
}

// Gitignored state (artifacts/, tickets/, .superpowers/, board.json) lives only in the primary
// checkout, so a script running from a linked worktree must read and write it there.
export function primaryCheckoutRoot(dir = SCRIPT_ROOT) {
  try {
    return path.dirname(git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    console.error(`cannot resolve the primary checkout from ${dir} (${error.message}); using ${dir} for gitignored state`);
    return dir;
  }
}

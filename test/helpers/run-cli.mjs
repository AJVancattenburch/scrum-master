import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const childEnv = (env) => (env ? { ...process.env, ...env } : process.env);

// Spawns the real bin so argv parsing and process.exit paths are covered, not just the
// exported functions underneath. Shared across every *-cli.test.mjs instead of each
// redefining this (I-2).
export function runCli(bin, args) {
  try {
    return { stdout: execFileSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: childEnv() }), code: 0 };
  } catch (err) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', code: err.status };
  }
}

// execFileSync (used by runCli above) blocks the parent's event loop for the whole child run,
// which deadlocks a test that also serves the CLI's own requests (eg. an in-process http server
// the child's fetch() must hit), so callers in that situation need the async form instead (M8).
export async function runCliAsync(bin, args, env) {
  try {
    const { stdout } = await execFileAsync(process.execPath, [bin, ...args], { encoding: 'utf8', env: childEnv(env) });
    return { stdout, code: 0 };
  } catch (err) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', code: err.code };
  }
}

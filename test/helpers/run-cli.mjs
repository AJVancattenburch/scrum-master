import { execFileSync } from 'node:child_process';

// Spawns the real bin so argv parsing and process.exit paths are covered, not just the
// exported functions underneath. Shared across every *-cli.test.mjs instead of each
// redefining this (I-2).
export function runCli(bin, args, env) {
  try {
    return { stdout: execFileSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env }), code: 0 };
  } catch (err) {
    return { stdout: err.stdout ?? '', stderr: err.stderr ?? '', code: err.status };
  }
}

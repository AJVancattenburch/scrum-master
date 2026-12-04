import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export const FIRST_APP_PORT = 5190;
// The profile's default dev port and the gateway's: a helper's server must never take either.
const RESERVED_PORTS = new Set([5174, 8080]);
const PORT_SCAN = 100;
const START_TIMEOUT_MS = 120_000;
const STOP_GRACE_MS = 5_000;
const PORT_RELEASE_MS = 5_000;
const POLL_MS = 200;
const PROBE_TIMEOUT_MS = 1_000;
const LOG_TAIL_LINES = 20;
const NOT_LISTENING = new Set(['ECONNREFUSED', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'ENETUNREACH', 'EHOSTUNREACH']);

function listening(port, host) {
  return new Promise((resolve, reject) => {
    const socket = connect({ port, host });
    socket.setTimeout(PROBE_TIMEOUT_MS, () => {
      socket.destroy();
      reject(new Error(`probe of ${host}:${port} timed out`));
    });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error) => (NOT_LISTENING.has(error.code) ? resolve(false) : reject(error)));
  });
}

// Probing by connect, not bind: on macOS a bind to 127.0.0.1 succeeds beside a wildcard listener.
export async function isPortFree(port) {
  return !(await listening(port, '127.0.0.1')) && !(await listening(port, '::1'));
}

export async function findFreePort(from = FIRST_APP_PORT) {
  for (let port = from; port < from + PORT_SCAN; port += 1) {
    if (!RESERVED_PORTS.has(port) && (await isPortFree(port))) return port;
  }
  throw new Error(`no free TCP port in ${from}-${from + PORT_SCAN - 1}`);
}

function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

export function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function until(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(POLL_MS);
  }
  return check();
}

function logTail(logFile) {
  const lines = readFileSync(logFile, 'utf8').trimEnd().split('\n');
  return lines.slice(-LOG_TAIL_LINES).join('\n');
}

// appStart is a plain whitespace-separated command; its trailing `-- --strictPort` hands the
// remaining args through pnpm and turbo to vite, so `--port` appended here reaches vite too.
function spawnApp(profile, worktree, port, logFile) {
  const [cmd, ...args] = profile.appStart.trim().split(/\s+/);
  const out = openSync(logFile, 'w');
  try {
    const child = spawn(cmd, [...args, '--port', String(port)], { cwd: worktree, detached: true, stdio: ['ignore', out, out] });
    child.once('error', (error) => {
      child.spawnError = error;
    });
    return child;
  } finally {
    closeSync(out);
  }
}

async function waitForApp(url, child, logFile, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  const fail = (why) => new Error(`${why}; last server output (${logFile}):\n${logTail(logFile)}`);
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (child.spawnError) throw fail(`app command failed to start: ${child.spawnError.message}`);
    if (child.exitCode !== null || child.signalCode !== null) throw fail(`app exited (${child.exitCode ?? child.signalCode}) before answering ${url}`);
    try {
      await fetch(url, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS * 2)]) });
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
    }
    await sleep(POLL_MS);
  }
  throw fail(`app did not answer ${url} within ${timeoutMs / 1000}s`);
}

async function stopApp(child, port) {
  if (child.pid === undefined) return;
  killGroup(child.pid, 'SIGTERM');
  if (!(await until(() => !groupAlive(child.pid), STOP_GRACE_MS))) {
    killGroup(child.pid, 'SIGKILL');
    if (!(await until(() => !groupAlive(child.pid), STOP_GRACE_MS))) throw new Error(`app process group ${child.pid} survived SIGKILL`);
  }
  if (!(await until(() => isPortFree(port), PORT_RELEASE_MS))) throw new Error(`port ${port} still has a listener after the app was stopped`);
}

// Starts the profile's app in its own process group on a free port, runs `run(url, signal)`,
// and always stops the group and confirms the port is free, also on SIGINT/SIGTERM.
export async function withApp({ profile, worktree, logFile, timeoutMs = START_TIMEOUT_MS }, run) {
  if (!profile.appStart) throw new Error(`profile ${profile.name} has no appStart in config/repos.json`);
  const controller = new AbortController();
  const onSignal = (name) => controller.abort(new Error(`gate interrupted by ${name}`));
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const port = await findFreePort();
  const url = new URL(profile.appUrl);
  url.port = String(port);
  const child = spawnApp(profile, worktree, port, logFile);
  let failure;
  try {
    await waitForApp(url.href, child, logFile, timeoutMs, controller.signal);
    const result = await run(url.href, controller.signal);
    controller.signal.throwIfAborted();
    return result;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await stopApp(child, port);
    } catch (stopError) {
      throw failure ? new AggregateError([failure, stopError], `${failure.message}; then ${stopError.message}`) : stopError;
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
  }
}

#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killGroup, withApp } from '../lib/app-server.mjs';
import { gateSteps, parseGateArgs, runGate } from '../lib/gate.mjs';
import { git, primaryCheckoutRoot } from '../lib/git.mjs';
import { resolveProfile } from '../lib/repo-profile.mjs';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '..');

// The steps run in a child gate (its own process group) so this process's event loop stays free
// to handle SIGINT/SIGTERM and stop the app while a step's spawnSync is blocking.
function runChildGate(worktree, taskFile, appUrl, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [self, worktree, '--task', taskFile, '--app-url', appUrl], { stdio: 'inherit', detached: true });
    const stop = () => killGroup(child.pid, 'SIGTERM');
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', reject);
    child.once('exit', (code, signalName) => {
      signal.removeEventListener('abort', stop);
      if (code !== null) return resolve(code);
      console.error(`gate steps killed by ${signalName}`);
      resolve(2);
    });
  });
}

async function main(argv) {
  let steps;
  let logDir;
  let args;
  let profile;
  try {
    args = parseGateArgs(argv);
    profile = resolveProfile(args.worktree);
    const branch = git(args.worktree, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    logDir = path.join(primaryCheckoutRoot(), '.superpowers', 'gate', `${profile.name}-${branch.replace(/[^\w.-]/g, '_')}`);
    steps = gateSteps({ ...args, profile, designScript: path.join(root, 'bin', 'design.mjs') });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (args.startApp && steps.some((s) => s.needsApp)) {
    try {
      mkdirSync(path.dirname(logDir), { recursive: true });
      return await withApp({ profile, worktree: args.worktree, logFile: `${logDir}.app.log` }, (url, signal) => runChildGate(args.worktree, args.taskFile, url, signal));
    } catch (error) {
      console.error(`gate --start-app error: ${error.message}`);
      return 2;
    }
  }
  let ok;
  let summary;
  try {
    ({ ok, summary } = runGate(steps, logDir));
  } catch (error) {
    console.error(`gate infrastructure error: ${error.message}`);
    return 2;
  }
  console.log(summary);
  return ok ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));

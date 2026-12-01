#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gateSteps, parseGateArgs, runGate } from '../lib/gate.mjs';
import { git } from '../lib/git.mjs';
import { resolveProfile } from '../lib/repo-profile.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function main(argv) {
  let steps;
  let logDir;
  try {
    const { worktree, taskFile, appUrl } = parseGateArgs(argv);
    const profile = resolveProfile(worktree);
    const branch = git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    logDir = path.join(root, '.superpowers', 'gate', `${profile.name}-${branch.replace(/[^\w.-]/g, '_')}`);
    steps = gateSteps({ worktree, profile, taskFile, appUrl, designScript: path.join(root, 'bin', 'design.mjs') });
  } catch (error) {
    console.error(error.message);
    return 2;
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

process.exitCode = main(process.argv.slice(2));

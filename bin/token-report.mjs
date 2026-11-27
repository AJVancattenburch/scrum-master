#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseline, scanProjects, sessionsByDay, taskReport } from '../lib/token-usage.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: token-report.mjs <task-id> [--projects <dir>]\n       token-report.mjs --baseline <yyyy-mm-dd>..<yyyy-mm-dd> [--projects <dir>]';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
// Claude Code names a project's transcript folder after its absolute path, with each non-alphanumeric character turned into "-".
const DEFAULT_PROJECTS = path.join(os.homedir(), '.claude', 'projects', root.replace(/[^A-Za-z0-9]/g, '-'));
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const fmt = (t) => Object.entries(t).map(([k, v]) => `${k}=${v}`).join(' ');

function usage() {
  console.error(USAGE);
  process.exit(2);
}

try {
  const window = flag('--baseline');
  const task = args.find((a, i) => !a.startsWith('--') && !['--baseline', '--projects'].includes(args[i - 1]));
  if (!window && !task) usage();
  const scan = scanProjects(flag('--projects') ?? DEFAULT_PROJECTS);
  console.log(`malformed lines: ${scan.malformed}`);
  if (window) {
    const [from, to] = window.split('..');
    if (!DAY.test(from ?? '') || !DAY.test(to ?? '')) usage();
    const b = baseline(scan, from, to);
    console.log(`baseline ${from}..${to}  units=${b.units}  unattributed subagents=${scan.subagents.filter((s) => !s.unit).length}`);
    console.log(`median per unit  ${fmt(b.median)}`);
    for (const [role, t] of Object.entries(b.turns)) console.log(`turns ${role}  n=${t.n} p95=${t.p95} max=${t.max}`);
    console.log('orchestrator by day');
    for (const [day, t] of Object.entries(sessionsByDay(scan, from, to))) console.log(`  ${day}  ${fmt(t)}`);
  } else {
    const { byRole, byUnit } = taskReport(scan, task);
    if (!Object.keys(byRole).length) {
      console.error(`no subagent transcripts attributed to ${task}`);
      process.exit(1);
    }
    console.log(`${task} by role`);
    for (const [role, t] of Object.entries(byRole)) console.log(`  ${role}  ${fmt(t)}`);
    console.log(`${task} by unit`);
    for (const [unit, t] of Object.entries(byUnit)) console.log(`  ${unit}  ${fmt(t)}`);
  }
} catch (err) {
  console.error(err.cause ? `${err.message}\n  cause: ${err.cause.message}` : err.message);
  process.exit(1);
}

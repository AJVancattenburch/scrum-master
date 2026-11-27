#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseline, inRange, scanProjects, sessionsByDay, taskReport } from '../lib/token-usage.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: token-report.mjs <task-id> [--projects <dir>]\n       token-report.mjs --baseline <yyyy-mm-dd>..<yyyy-mm-dd> [--projects <dir>]';
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
// Claude Code names a project's transcript folder after its absolute path, with each non-alphanumeric character turned into "-".
const DEFAULT_PROJECTS = path.join(os.homedir(), '.claude', 'projects', root.replace(/[^A-Za-z0-9]/g, '-'));
const args = process.argv.slice(2);
const fmt = (t) => Object.entries(t).map(([k, v]) => `${k}=${v}`).join(' ');

function usage() {
  console.error(USAGE);
  process.exit(2);
}

// Date.UTC silently normalizes an out-of-range day (e.g. 2026-13-45 rolls forward), so the
// day count is checked by hand instead of trusting a round trip through the Date constructor.
function validDay(s) {
  const m = DAY.exec(s ?? '');
  if (!m) return false;
  const [, y, mo, d] = m.map(Number);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

// A flag's value must be present and not itself another flag; otherwise it's a usage error,
// never a silent fallback to a different projects directory (globals forbid that fallback).
function flag(name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value === undefined || value.startsWith('--')) usage();
  return value;
}

const windowArg = args.includes('--baseline') ? flag('--baseline') : undefined;
const projectsDir = args.includes('--projects') ? flag('--projects') : DEFAULT_PROJECTS;
const task = args.find((a, i) => !a.startsWith('--') && !['--baseline', '--projects'].includes(args[i - 1]));

if ((windowArg && task) || (!windowArg && !task)) usage();

// Validated before any scanning so a bad window never leaves partial stdout behind it.
let from, to;
if (windowArg) {
  [from, to] = windowArg.split('..');
  if (!validDay(from) || !validDay(to) || from > to) usage();
}

try {
  const scan = scanProjects(projectsDir);
  console.log(`malformed lines: ${scan.malformed}`);
  if (windowArg) {
    const b = baseline(scan, from, to);
    if (!b.units) {
      console.error(`no units attributed in ${from}..${to}`);
      process.exit(1);
    }
    const unattributed = scan.subagents.filter((s) => !s.unit && inRange(s.end?.slice(0, 10), from, to)).length;
    console.log(`baseline ${from}..${to}  units=${b.units}  unattributed subagents=${unattributed}`);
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

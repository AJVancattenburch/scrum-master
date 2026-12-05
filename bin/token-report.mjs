#!/usr/bin/env node
import { readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { baseline, dayReport, inRange, mergeScans, ROLE_RULES, scanProjects, sessionsByDay, taskReport, tokenTotal } from '../lib/token-usage.mjs';
import { dominant, sessionTimeline, sumBreakdowns } from '../lib/token-timeline.mjs';
import { readJson } from '../lib/read-json.mjs';
import { flag, printError, usage } from '../lib/cli.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: token-report.mjs <task-id> [--projects <dir>]\n       token-report.mjs --baseline <yyyy-mm-dd>..<yyyy-mm-dd> [--projects <dir>]\n       token-report.mjs --timeline <session-id> [--projects <dir>]\n       token-report.mjs --day <yyyy-mm-dd> [--projects <dir>]';
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
// Claude Code names a project's transcript folder after its absolute path, with each non-alphanumeric character turned into "-".
const encodeProject = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-');
const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects');
const DEFAULT_PROJECTS = path.join(PROJECTS_ROOT, encodeProject(root));
const args = process.argv.slice(2);
const fmt = (t) => Object.entries(t).map(([k, v]) => `${k}=${v}`).join(' ');
const SLOWEST = 5;
const TIMED = ['wall', 'model', 'tool', 'hook', 'retry', 'gap', 'other'];
const sec = (msValue) => `${(msValue / 1000).toFixed(1)}s`;
const timings = (b) => TIMED.map((k) => `${k}=${sec(b[k])}`).join(' ');

// Date.UTC silently normalizes an out-of-range day (e.g. 2026-13-45 rolls forward), so the
// day count is checked by hand instead of trusting a round trip through the Date constructor.
function validDay(s) {
  const m = DAY.exec(s ?? '');
  if (!m) return false;
  const [, y, mo, d] = m.map(Number);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

// flag() already returns undefined when the name is absent, so no extra args.includes() scan is needed.
const windowArg = flag(args, '--baseline', USAGE);
const sessionId = flag(args, '--timeline', USAGE);
const day = flag(args, '--day', USAGE);
const projectsDir = flag(args, '--projects', USAGE) ?? DEFAULT_PROJECTS;
const task = args.find((a, i) => !a.startsWith('--') && !['--baseline', '--projects', '--timeline', '--day'].includes(args[i - 1]));

if ([windowArg, sessionId, day, task].filter(Boolean).length !== 1) usage(USAGE);
if (day && !validDay(day)) usage(USAGE);

// Validated before any scanning so a bad window never leaves partial stdout behind it.
let from, to;
if (windowArg) {
  [from, to] = windowArg.split('..');
  if (!validDay(from) || !validDay(to) || from > to) usage(USAGE);
}

function printTimeline(turns) {
  console.log(`timeline ${sessionId}  turns=${turns.length}  ${timings(sumBreakdowns(turns))}`);
  console.log('  gap = silence >5s with nothing in flight; retry = requests ending in an API error or superseded with no reply, plus the wait after an error');
  for (const [i, t] of turns.entries()) {
    const slowest = t.slowestTool ? ` slowest-tool=${t.slowestTool.name}:${sec(t.slowestTool.ms)}` : '';
    const errors = t.errors.length ? ` api-errors=${t.errors.join(',')}` : '';
    const queued = t.queuedWait ? ` queued=${sec(t.queuedWait)}` : '';
    console.log(`#${i + 1} ${t.start} ${t.origin}  ${timings(t)}  requests=${t.requests} tools=${t.tools}${errors}${queued}${slowest}`);
    for (const a of t.agents) {
      const split = a.wall === undefined ? '' : `  ${timings(a)} requests=${a.requests}${a.errors.length ? ` api-errors=${a.errors.join(',')}` : ''}`;
      console.log(`    Agent ${a.type} ${a.agentId}${a.background ? ' (background)' : ''}${split}`);
    }
  }
  console.log(`slowest ${SLOWEST} turns`);
  const ranked = [...turns.entries()].sort(([, a], [, b]) => b.wall - a.wall).slice(0, SLOWEST);
  for (const [i, t] of ranked) {
    const cause = dominant(t);
    console.log(`  #${i + 1} wall=${sec(t.wall)} dominant=${cause} ${sec(t[cause])} (${Math.round((100 * t[cause]) / (t.wall || 1))}%)${t.slowestTool ? ` slowest-tool=${t.slowestTool.name}:${sec(t.slowestTool.ms)}` : ''}`);
  }
}

// A day's work spans every configured repo's checkout and worktrees, and Claude Code keeps one transcripts folder per checkout path.
function dayProjectDirs() {
  if (args.includes('--projects')) return [projectsDir];
  const prefixes = Object.keys(readJson(path.join(root, 'config', 'repos.json'))).map((repo) => encodeProject(path.join(path.dirname(root), repo)));
  return readdirSync(PROJECTS_ROOT).filter((name) => prefixes.some((p) => name === p || name.startsWith(`${p}-`))).map((name) => path.join(PROJECTS_ROOT, name));
}

function printDay() {
  const dirs = dayProjectDirs();
  const { byRole, byType, units } = dayReport(mergeScans(dirs.map(scanProjects)), day);
  const total = tokenTotal(byType);
  if (!total) {
    console.error(`no tokens recorded on ${day} in ${dirs.length} project folder(s)`);
    process.exit(1);
  }
  console.log(`day ${day} (UTC)  total=${total}  project folders=${dirs.length}`);
  console.log(`by type  ${fmt(byType)}`);
  console.log(`  excluding cache reads  ${total - byType.cacheRead}`);
  console.log('by role');
  for (const [role, t] of Object.entries(byRole)) console.log(`  ${role}  total=${tokenTotal(t)} ${fmt(t)}`);
  console.log(`accepted units (last subagent transcript ends this day): ${units.length}`);
  for (const { unit, totals } of units) console.log(`  ${unit}  total=${tokenTotal(totals)} ${fmt(totals)}`);
  if (units.length) console.log(`tokens per accepted unit (day total / units)  ${Math.round(total / units.length)}`);
  console.log('role detection');
  for (const rule of ROLE_RULES) console.log(`  ${rule}`);
}

try {
  if (day) {
    printDay();
    process.exit(0);
  }
  if (sessionId) {
    printTimeline(sessionTimeline(projectsDir, sessionId));
    process.exit(0);
  }
  const scan = scanProjects(projectsDir);
  // Most skipped lines are a normal entry kind (usage lines with no requestId), not broken JSON,
  // so naming both counts separately avoids implying corruption that isn't there.
  console.log(`skipped lines: ${scan.malformed} (bad JSON ${scan.badJson}, usage without requestId ${scan.noRequestId})`);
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
  printError(err);
  process.exit(1);
}

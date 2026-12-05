import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { readJson } from './read-json.mjs';

const COUNTS = ['input', 'cacheWrite', 'cacheRead', 'output'];
const ZERO = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, turns: 0 };
const ID = 'T\\d+(?:-[A-Za-z0-9]+)?';
const ROLES = 'developer|tester|reviewer|plan-reviewer|team-lead|lead';
const BOARD_WRITE = /\bbin\/board\.mjs (?:add|set|move)\b/;
const BRIEF_ROLE = /\bYou are the (developer|tester)\b/;
const ORCHESTRATOR_PROJECT = /-scrum-master(?:-|$)/;
const EXPLORE_TYPES = new Set(['Explore', 'Plan', 'codebase-mapper', 'general-purpose']);
export const ROLE_RULES = [
  'board owner: a main session that runs bin/board.mjs add|set|move',
  'orchestrator: any other main session in a scrum-master project folder',
  'developer / tester: a subagent whose first message says "You are the developer|tester", else its meta agentType developer|tester',
  `research/explore: a subagent of type ${[...EXPLORE_TYPES].join(', ')}`,
  'other: main sessions in other project folders and every other subagent type (reviewer, team-lead, ...)',
];
// Most specific first. Every form is anchored to T<n> IDs because chore branch names such as
// brief-repo-rules appear in briefs hundreds of times and would otherwise match brief-<id>.
const PATTERNS = [
  { re: /\.superpowers\/t(\d+)\/([A-Z]+\d+[A-Za-z0-9]*)-[a-z-]+\.brief\.md/, unit: (m) => `T${m[1]}-${m[2]}` },
  { re: new RegExp(`\\b(${ID})-(?:${ROLES})\\.(?:brief\\.)?md`), unit: (m) => m[1] },
  { re: new RegExp(`\\btask (${ID})\\b`), unit: (m) => m[1] },
  { re: new RegExp(`tickets/tasks/(${ID})\\.md`), unit: (m) => m[1] },
  { re: new RegExp(`\\bbrief-(${ID})\\b`), unit: (m) => m[1] },
  // Ad hoc per-task brief files (no role/sub-unit convention to normalize), so each distinct
  // file is its own unit rather than guessing at a shared parent unit from the slug. Lazy match
  // stops at the first ".txt" so later prose (e.g. a second filename) isn't swallowed into the unit.
  { re: /\.superpowers\/(T\d+)\/brief-([\w.-]+?)\.txt\b/, unit: (m) => `${m[1]}/${m[2]}`, task: (m) => m[1] },
];

export function attribute(text) {
  for (const { re, unit, task } of PATTERNS) {
    const match = text.match(re);
    if (match) {
      const id = unit(match);
      return { unit: id, task: task ? task(match) : id.split('-')[0] };
    }
  }
  return null;
}

export const parts = (entry) => (Array.isArray(entry.message?.content) ? entry.message.content : []);

function messageText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter((part) => part.type === 'text').map((part) => part.text).join('\n') : '';
}

export function sumUsage(usages) {
  const totals = { ...ZERO, turns: usages.length };
  for (const u of usages) {
    totals.input += u.input_tokens ?? 0;
    totals.cacheWrite += u.cache_creation_input_tokens ?? 0;
    totals.cacheRead += u.cache_read_input_tokens ?? 0;
    totals.output += u.output_tokens ?? 0;
  }
  return totals;
}

export function parseLines(raw) {
  const entries = [];
  let badJson = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch (err) {
      // A truncated tail of a live transcript is expected input, not a bug; count it and move on.
      badJson++;
    }
  }
  return { entries, badJson };
}

// Data classification: entry.message.content/firstUserText can carry app text (potential PHI).
// It is returned only for attribute() to consume; callers must never log or persist it verbatim.
export function parseTranscript(raw) {
  const byRequest = new Map();
  const { entries, badJson } = parseLines(raw);
  let noRequestId = 0;
  let firstUserText = null;
  let start = null;
  let end = null;
  let writesBoard = false;
  for (const entry of entries) {
    if (entry.timestamp) {
      start ??= entry.timestamp;
      end = entry.timestamp;
    }
    if (firstUserText === null && entry.type === 'user') firstUserText = messageText(entry.message?.content);
    writesBoard ||= parts(entry).some((p) => p.type === 'tool_use' && BOARD_WRITE.test(p.input?.command ?? ''));
    const usage = entry.message?.usage;
    if (!usage) continue;
    if (!entry.requestId) {
      noRequestId++;
      continue;
    }
    // Streamed responses repeat the requestId; the last line carries the final usage.
    byRequest.set(entry.requestId, { usage, day: entry.timestamp?.slice(0, 10) });
  }
  const requests = [...byRequest.values()];
  const days = new Set(requests.map((r) => r.day));
  const byDay = Object.fromEntries([...days].map((day) => [day, sumUsage(requests.filter((r) => r.day === day).map((r) => r.usage))]));
  return { totals: sumUsage(requests.map((r) => r.usage)), byDay, writesBoard, firstUserText: firstUserText ?? '', start, end, malformed: badJson + noRequestId, badJson, noRequestId };
}

const addTotals = (a = ZERO, b) => Object.fromEntries(Object.keys(ZERO).map((k) => [k, a[k] + b[k]]));

function listDir(dir) {
  try {
    return readdirSync(dir).sort();
  } catch (err) {
    throw new Error(`no transcripts folder ${dir}`, { cause: err });
  }
}

export function readMeta(metaPath) {
  try {
    return readJson(metaPath, {});
  } catch (err) {
    throw new Error(`invalid meta file ${metaPath}`, { cause: err });
  }
}

// Only usage and the attributed ID are kept; first-message text can quote customer data and never leaves this function.
export function scanProjects(dir) {
  const subagents = [];
  const sessions = [];
  let malformed = 0;
  let badJson = 0;
  let noRequestId = 0;
  for (const name of listDir(dir)) {
    const full = path.join(dir, name);
    if (name.endsWith('.jsonl')) {
      const { totals, byDay, writesBoard, start, end, malformed: bad, badJson: bj, noRequestId: nr } = parseTranscript(readFileSync(full, 'utf8'));
      malformed += bad;
      badJson += bj;
      noRequestId += nr;
      sessions.push({ file: full, project: path.basename(dir), totals, byDay, writesBoard, start, end });
      continue;
    }
    const subDir = path.join(full, 'subagents');
    if (!existsSync(subDir)) continue;
    for (const file of listDir(subDir).filter((f) => f.endsWith('.jsonl'))) {
      const { totals, byDay, start, end, firstUserText, malformed: bad, badJson: bj, noRequestId: nr } = parseTranscript(readFileSync(path.join(subDir, file), 'utf8'));
      malformed += bad;
      badJson += bj;
      noRequestId += nr;
      const meta = readMeta(path.join(subDir, file.replace(/\.jsonl$/, '.meta.json')));
      const briefRole = firstUserText.match(BRIEF_ROLE)?.[1] ?? null;
      subagents.push({ file: path.join(subDir, file), role: meta.agentType ?? 'unknown', briefRole, ...(attribute(firstUserText) ?? { unit: null, task: null }), totals, byDay, start, end });
    }
  }
  return { subagents, sessions, malformed, badJson, noRequestId };
}

function groupSum(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) groups.set(keyOf(row), addTotals(groups.get(keyOf(row)), row.totals));
  return Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b)));
}

export function taskReport(scan, task) {
  const rows = scan.subagents.filter((s) => s.task === task);
  return { byRole: groupSum(rows, (s) => s.role), byUnit: groupSum(rows, (s) => s.unit) };
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  if (!sorted.length) return 0;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
}

// Exported so bin/token-report.mjs can filter unattributed subagents to the same window
// as baseline()/sessionsByDay() without re-implementing the day-range check.
export const inRange = (day, from, to) => Boolean(day) && (!from || day >= from) && (!to || day <= to);

// Acceptance dates aren't recorded anywhere, so a unit's last transcript end stands in for its acceptance day.
function unitsInWindow(scan, from, to) {
  const units = new Map();
  for (const s of scan.subagents) if (s.unit) units.set(s.unit, [...(units.get(s.unit) ?? []), s]);
  return [...units].filter(([, rows]) => inRange(rows.map((r) => r.end).filter(Boolean).sort().at(-1)?.slice(0, 10), from, to));
}

export function baseline(scan, from, to) {
  const inWindow = unitsInWindow(scan, from, to).map(([, rows]) => rows);
  // maxTurns caps a single subagent process, so its sizing sample is every subagent whose own run
  // ends in the window, attributed to a unit or not, not just the attributed ones the medians use.
  const turns = {};
  for (const s of scan.subagents) if (inRange(s.end?.slice(0, 10), from, to)) (turns[s.role] ??= []).push(s.totals.turns);
  return {
    units: inWindow.length,
    median: Object.fromEntries(COUNTS.map((k) => [k, median(inWindow.map((rows) => rows.reduce((n, r) => n + r.totals[k], 0)))])),
    turns: Object.fromEntries(Object.entries(turns).sort().map(([role, t]) => [role, { n: t.length, p95: percentile(t, 95), max: Math.max(...t) }])),
  };
}

export function sessionsByDay(scan, from, to) {
  return groupSum(scan.sessions.filter((s) => inRange(s.start?.slice(0, 10), from, to)), (s) => s.start.slice(0, 10));
}

export function mergeScans(scans) {
  return {
    subagents: scans.flatMap((s) => s.subagents),
    sessions: scans.flatMap((s) => s.sessions),
    ...Object.fromEntries(['malformed', 'badJson', 'noRequestId'].map((k) => [k, scans.reduce((n, s) => n + s[k], 0)])),
  };
}

function sessionRole(session) {
  if (session.writesBoard) return 'board owner';
  return ORCHESTRATOR_PROJECT.test(session.project) ? 'orchestrator' : 'other';
}

function subagentRole(subagent) {
  const role = subagent.briefRole ?? subagent.role;
  if (role === 'developer' || role === 'tester') return role;
  return EXPLORE_TYPES.has(role) ? 'research/explore' : 'other';
}

export const tokenTotal = (t) => COUNTS.reduce((n, k) => n + t[k], 0);

// Tokens are charged to the UTC day of the response that carried them, so a session spanning midnight splits across days.
export function dayReport(scan, day) {
  const rows = [
    ...scan.sessions.map((s) => ({ role: sessionRole(s), totals: s.byDay[day] })),
    ...scan.subagents.map((s) => ({ role: subagentRole(s), totals: s.byDay[day] })),
  ].filter((r) => r.totals);
  const byRole = groupSum(rows, (r) => r.role);
  const units = unitsInWindow(scan, day, day).sort(([x], [y]) => x.localeCompare(y)).map(([unit, unitRows]) => ({ unit, totals: unitRows.reduce((t, r) => addTotals(t, r.totals), ZERO) }));
  return { byRole, byType: Object.values(byRole).reduce(addTotals, ZERO), units };
}

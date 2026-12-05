import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attribute, baseline, dayReport, median, mergeScans, parseTranscript, percentile, scanProjects, sessionsByDay, taskReport } from '../lib/token-usage.mjs';
import { dominant, sessionTimeline } from '../lib/token-timeline.mjs';
import { runCli as runCliHelper } from './helpers/run-cli.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const usage = (input, cacheWrite, cacheRead, output) => ({ input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: output });
const user = (content, timestamp) => JSON.stringify({ type: 'user', timestamp, message: { role: 'user', content } });
const reply = (requestId, u, timestamp) => JSON.stringify({ type: 'assistant', requestId, timestamp, message: { role: 'assistant', usage: u } });

function projects(t, agents) {
  const dir = tempDir(t, 'token-usage-');
  writeFileSync(path.join(dir, 's1.jsonl'), [user('hi', '2026-11-18T09:00:00Z'), reply('o1', usage(5, 0, 0, 1), '2026-11-18T09:00:01Z')].join('\n'));
  const sub = path.join(dir, 's1', 'subagents');
  mkdirSync(sub, { recursive: true });
  for (const [name, role, lines] of agents) {
    writeFileSync(path.join(sub, `${name}.jsonl`), lines.join('\n'));
    writeFileSync(path.join(sub, `${name}.meta.json`), JSON.stringify({ agentType: role }));
  }
  return dir;
}

const dev = (unitText, output, day) => [user(unitText, `${day}T10:00:00Z`), reply(`r-${unitText}`, usage(1, 2, 3, output), `${day}T10:05:00Z`)];

test('parseTranscript keeps the last line per requestId and counts malformed lines', () => {
  const raw = [user('You are the developer for task T74-FE3 in x', '2026-11-18T10:00:00Z'), reply('r1', usage(1, 0, 0, 1)), reply('r1', usage(1, 10, 100, 5)), reply('r2', usage(2, 0, 0, 3), '2026-11-18T10:09:00Z'), 'not json'].join('\n');
  const t = parseTranscript(raw);
  assert.deepEqual(t.totals, { input: 3, cacheWrite: 10, cacheRead: 100, output: 8, turns: 2 });
  assert.equal(t.malformed, 1);
  assert.equal(t.firstUserText, 'You are the developer for task T74-FE3 in x');
  assert.equal(t.end, '2026-11-18T10:09:00Z');
});

test('parseTranscript splits malformed lines into badJson and noRequestId, summing to malformed', () => {
  const noId = JSON.stringify({ type: 'assistant', timestamp: '2026-11-18T10:10:00Z', message: { role: 'assistant', usage: usage(1, 0, 0, 1) } });
  const raw = [user('hi'), 'not json', 'also not json', noId].join('\n');
  const t = parseTranscript(raw);
  assert.equal(t.badJson, 2);
  assert.equal(t.noRequestId, 1);
  assert.equal(t.malformed, 3);
});

test('parseTranscript reads text parts of an array first message', () => {
  assert.equal(parseTranscript(user([{ type: 'text', text: 'task T40 now' }])).firstUserText, 'task T40 now');
});

test('attribute recognizes each brief form and ignores branch-name lookalikes', () => {
  const cases = [
    ['You are the developer for task T74-FE3 in `monitiv-frontend`', 'T74-FE3', 'T74'],
    ['Read your brief at /r/.superpowers/t55/GW6-developer.brief.md (skip', 'T55-GW6', 'T55'],
    ['write to /r/.superpowers/reports/T45-U2-tester.md', 'T45-U2', 'T45'],
    ['node bin/brief.mjs tickets/tasks/T40.md developer', 'T40', 'T40'],
    ['see brief-T26 for details', 'T26', 'T26'],
  ];
  for (const [text, unit, task] of cases) assert.deepEqual(attribute(text), { unit, task }, text);
  assert.equal(attribute('rules from brief-repo-rules and brief-docs-changelog'), null);
  assert.equal(attribute('Read-only camp digest. Repo: /x'), null);
});

test('attribute treats each .superpowers/T<n>/brief-<slug>.txt file as its own unit', () => {
  assert.deepEqual(
    attribute('Your full brief is in /r/.superpowers/T74/brief-fe3-notes-app.txt. Read it first'),
    { unit: 'T74/fe3-notes-app', task: 'T74' },
  );
  assert.deepEqual(
    attribute('Your full brief is in /r/.superpowers/T74/brief-plan-reviewer-fe3c2.txt. Read it first'),
    { unit: 'T74/plan-reviewer-fe3c2', task: 'T74' },
  );
  assert.equal(attribute('see /r/.superpowers/brief-repo-rules.txt for details'), null);
});

test('attribute stops the brief-file slug at the first .txt, not later prose', () => {
  assert.deepEqual(
    attribute('Your brief is /r/.superpowers/T74/brief-fe3.txt. Put the report in report.txt when done'),
    { unit: 'T74/fe3', task: 'T74' },
  );
  assert.deepEqual(
    attribute('See /r/.superpowers/T74/brief-a.txt and brief-b.txt'),
    { unit: 'T74/a', task: 'T74' },
  );
});

test('taskReport groups a task by role and by unit', (t) => {
  const dir = projects(t, [
    ['agent-a', 'developer', dev('task T74-FE3 x', 4, '2026-11-18')],
    ['agent-b', 'tester', dev('task T74-FE4 x', 6, '2026-11-18')],
    ['agent-c', 'developer', dev('task T75 x', 9, '2026-11-18')],
  ]);
  const report = taskReport(scanProjects(dir), 'T74');
  assert.deepEqual(Object.keys(report.byRole), ['developer', 'tester']);
  assert.deepEqual(Object.keys(report.byUnit), ['T74-FE3', 'T74-FE4']);
  assert.equal(report.byUnit['T74-FE4'].output, 6);
});

test('baseline takes per-unit medians over units whose last transcript ends in the window', (t) => {
  const dir = projects(t, [
    ['agent-a', 'developer', dev('task T1 x', 10, '2026-11-17')],
    ['agent-b', 'developer', dev('task T2 x', 20, '2026-11-20')],
    ['agent-c', 'developer', dev('task T3 x', 40, '2026-11-25')],
    ['agent-d', 'developer', dev('task T4 x', 99, '2026-11-26')],
    ['agent-e', 'developer', dev('Read-only camp digest', 7, '2026-11-20')],
  ]);
  const b = baseline(scanProjects(dir), '2026-11-17', '2026-11-25');
  assert.equal(b.units, 3);
  assert.deepEqual(b.median, { input: 1, cacheWrite: 2, cacheRead: 3, output: 20 });
  // agent-e is unattributed (its firstUserText matches no brief pattern) but its end date
  // (2026-11-20) falls in the window, so it counts toward turns.developer (n=4) even though it's
  // excluded from the per-unit median above (I-4).
  assert.deepEqual(b.turns.developer, { n: 4, p95: 1, max: 1 });
});

test('baseline folds unattributed subagents into turns so an outlier raises the cap (I-4)', (t) => {
  const longRun = (day) => [
    user('Read-only camp digest', `${day}T10:00:00Z`),
    reply('r-a', usage(1, 0, 0, 1), `${day}T10:01:00Z`),
    reply('r-b', usage(1, 0, 0, 1), `${day}T10:02:00Z`),
    reply('r-c', usage(1, 0, 0, 1), `${day}T10:03:00Z`),
    reply('r-d', usage(1, 0, 0, 1), `${day}T10:04:00Z`),
    reply('r-e', usage(1, 0, 0, 1), `${day}T10:05:00Z`),
  ];
  const dir = projects(t, [
    ['agent-a', 'tester', dev('task T1 x', 10, '2026-11-17')],
    ['agent-b', 'tester', longRun('2026-11-20')],
  ]);
  const b = baseline(scanProjects(dir), '2026-11-17', '2026-11-25');
  assert.equal(b.units, 1, 'the unattributed outlier is still excluded from the per-unit median count');
  assert.deepEqual(b.turns.tester, { n: 2, p95: 5, max: 5 });
});

test('sessionsByDay reports orchestrator sessions per day', (t) => {
  const dir = projects(t, []);
  assert.deepEqual(sessionsByDay(scanProjects(dir)), { '2026-11-18': { input: 5, cacheWrite: 0, cacheRead: 0, output: 1, turns: 1 } });
});

test('median and percentile', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), 0);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95), 10);
});

test('scanProjects names a missing folder', () => {
  assert.throws(() => scanProjects('/nonexistent/x'), /^Error: no transcripts folder \/nonexistent\/x$/);
});

test('scanProjects names a malformed meta.json file', (t) => {
  const dir = projects(t, [['agent-a', 'developer', dev('task T1 x', 1, '2026-11-18')]]);
  writeFileSync(path.join(dir, 's1', 'subagents', 'agent-a.meta.json'), 'not json');
  assert.throws(() => scanProjects(dir), /^Error: invalid meta file .*agent-a\.meta\.json$/);
});

const BIN = fileURLToPath(new URL('../bin/token-report.mjs', import.meta.url));
const runCli = (args) => runCliHelper(BIN, args);

test('CLI exits 2 with usage and no arguments', () => {
  const { code, stderr } = runCli([]);
  assert.equal(code, 2);
  assert.match(stderr, /usage: token-report\.mjs/);
});

test('CLI prints a task report by role and unit', (t) => {
  const dir = projects(t, [['agent-a', 'developer', dev('task T74-FE3 x', 4, '2026-11-18')]]);
  const { code, stdout } = runCli(['T74', '--projects', dir]);
  assert.equal(code, 0);
  assert.match(stdout, /^skipped lines: 0 \(bad JSON 0, usage without requestId 0\)$/m);
  assert.match(stdout, /^ {2}developer {2}input=1 cacheWrite=2 cacheRead=3 output=4 turns=1$/m);
  assert.match(stdout, /^ {2}T74-FE3 {2}input=1/m);
});

test('CLI breaks "skipped lines" down into bad JSON and usage-without-requestId counts (Minor 7)', (t) => {
  const dir = projects(t, [['agent-a', 'developer', dev('task T74-FE3 x', 4, '2026-11-18')]]);
  const noId = JSON.stringify({ type: 'assistant', timestamp: '2026-11-18T10:10:00Z', message: { role: 'assistant', usage: usage(1, 0, 0, 1) } });
  writeFileSync(path.join(dir, 's1.jsonl'), `${readFileSync(path.join(dir, 's1.jsonl'), 'utf8')}\nnot json\n${noId}`);
  const { code, stdout } = runCli(['T74', '--projects', dir]);
  assert.equal(code, 0);
  assert.match(stdout, /^skipped lines: 2 \(bad JSON 1, usage without requestId 1\)$/m);
});

test('CLI exits 1 for a task with no transcripts', (t) => {
  const { code, stderr } = runCli(['T99', '--projects', projects(t, [])]);
  assert.equal(code, 1);
  assert.match(stderr, /no subagent transcripts attributed to T99/);
});

test('CLI prints the baseline with turns per role', (t) => {
  const dir = projects(t, [['agent-a', 'developer', dev('task T1 x', 10, '2026-11-17')]]);
  const { code, stdout } = runCli(['--baseline', '2026-11-17..2026-11-25', '--projects', dir]);
  assert.equal(code, 0);
  assert.match(stdout, /^baseline 2026-11-17\.\.2026-11-25 {2}units=1 {2}unattributed subagents=0$/m);
  assert.match(stdout, /^median per unit {2}input=1 cacheWrite=2 cacheRead=3 output=10$/m);
  assert.match(stdout, /^turns developer {2}n=1 p95=1 max=1$/m);
});

test('CLI counts unattributed subagents only within the baseline window', (t) => {
  const dir = projects(t, [
    ['agent-a', 'developer', dev('task T1 x', 10, '2026-11-18')],
    ['agent-b', 'developer', dev('Read-only camp digest', 5, '2026-11-20')],
    ['agent-c', 'developer', dev('Read-only camp digest', 5, '2026-12-01')],
  ]);
  const { code, stdout } = runCli(['--baseline', '2026-11-17..2026-11-25', '--projects', dir]);
  assert.equal(code, 0);
  assert.match(stdout, /unattributed subagents=1$/m);
});

test('CLI exits 2 for a malformed baseline window and prints no partial output', (t) => {
  const { code, stdout, stderr } = runCli(['--baseline', '2026-11-17', '--projects', projects(t, [])]);
  assert.equal(code, 2);
  assert.equal(stdout, '');
  assert.match(stderr, /usage: token-report\.mjs/);
});

test('CLI exits 2 for an invalid calendar date', (t) => {
  const { code, stdout } = runCli(['--baseline', '2026-13-45..2026-11-20', '--projects', projects(t, [])]);
  assert.equal(code, 2);
  assert.equal(stdout, '');
});

test('CLI exits 2 when the window start is after its end', (t) => {
  const { code, stdout } = runCli(['--baseline', '2026-11-25..2026-11-17', '--projects', projects(t, [])]);
  assert.equal(code, 2);
  assert.equal(stdout, '');
});

test('CLI exits 2 for --projects with no value', () => {
  const { code, stderr } = runCli(['T1', '--projects']);
  assert.equal(code, 2);
  assert.match(stderr, /usage: token-report\.mjs/);
});

test('CLI exits 2 for a task id combined with --baseline', (t) => {
  const { code, stderr } = runCli(['T1', '--baseline', '2026-11-17..2026-11-25', '--projects', projects(t, [])]);
  assert.equal(code, 2);
  assert.match(stderr, /usage: token-report\.mjs/);
});

test('CLI exits 1 for a baseline window with no units', (t) => {
  const dir = projects(t, [['agent-a', 'developer', dev('task T1 x', 10, '2026-01-01')]]);
  const { code, stderr } = runCli(['--baseline', '2026-11-17..2026-11-25', '--projects', dir]);
  assert.equal(code, 1);
  assert.match(stderr, /no units/);
});

test('CLI prints the cause when the projects folder is missing', () => {
  const { code, stderr } = runCli(['T1', '--projects', '/nonexistent/token-report-test-dir']);
  assert.equal(code, 1);
  assert.match(stderr, /no transcripts folder/);
  assert.match(stderr, /cause:/);
});

const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const TIMELINE = path.join(FIXTURES, 'token-timeline');
const DAY = path.join(FIXTURES, 'token-day', '-x-scrum-master');
const pick = (t, keys) => Object.fromEntries(keys.map((k) => [k, t[k]]));
const SPLIT = ['wall', 'model', 'tool', 'hook', 'retry', 'gap', 'other'];
const day = (input, cacheWrite, cacheRead, output, turns) => ({ input, cacheWrite, cacheRead, output, turns });

test('sessionTimeline splits a turn into model, tool and hook time, carving recorded hook durations out', () => {
  const [first] = sessionTimeline(TIMELINE, 's-timeline');
  assert.equal(first.origin, 'human');
  assert.deepEqual(pick(first, SPLIT), { wall: 9200, model: 7400, tool: 700, hook: 500, retry: 0, gap: 0, other: 600 });
  assert.deepEqual(first.slowestTool, { name: 'Agent', ms: 1000 });
});

test('sessionTimeline charges a 402, the wait after it and a superseded request to retry', () => {
  const second = sessionTimeline(TIMELINE, 's-timeline')[1];
  assert.equal(second.origin, 'task-notification');
  assert.deepEqual(pick(second, SPLIT), { wall: 19000, model: 6000, tool: 0, hook: 0, retry: 12800, gap: 0, other: 200 });
  assert.deepEqual(second.errors, [402]);
  assert.equal(dominant(second), 'retry');
});

test('sessionTimeline reports each Agent call with its subagent transcript split', () => {
  const [agent] = sessionTimeline(TIMELINE, 's-timeline')[0].agents;
  assert.equal(agent.type, 'Explore');
  assert.equal(agent.background, true);
  assert.deepEqual(pick(agent, SPLIT), { wall: 14000, model: 3400, tool: 10000, hook: 0, retry: 0, gap: 0, other: 600 });
});

test('sessionTimeline names an unknown session', () => {
  assert.throws(() => sessionTimeline(TIMELINE, 'nope'), /no session nope in/);
});

test('dayReport splits one day by role and type and lists units accepted that day', () => {
  const r = dayReport(mergeScans([scanProjects(DAY)]), '2026-12-03');
  assert.deepEqual(r.byRole, {
    'board owner': day(1, 2, 3, 4, 1),
    developer: day(1, 1, 1, 1, 1),
    orchestrator: day(10, 20, 30, 40, 1),
    'research/explore': day(3, 3, 3, 3, 1),
    tester: day(2, 2, 2, 2, 1),
  });
  assert.deepEqual(r.byType, day(17, 28, 39, 50, 5));
  assert.deepEqual(r.units, [{ unit: 'T5-U1', totals: day(3, 3, 3, 3, 2) }]);
});

test('CLI prints a timeline with the slowest turns and their dominant cause', () => {
  const { code, stdout } = runCli(['--timeline', 's-timeline', '--projects', TIMELINE]);
  assert.equal(code, 0);
  assert.match(stdout, /#2 2026-12-03T10:01:01.000Z task-notification {2}wall=19\.0s model=6\.0s .*retry=12\.8s .*api-errors=402/);
  assert.match(stdout, /Agent Explore x1 \(background\) {2}wall=14\.0s/);
  assert.match(stdout, /slowest 5 turns\n {2}#2 wall=19\.0s dominant=retry 12\.8s \(67%\)/);
});

test('CLI exits 1 naming an unknown timeline session', () => {
  const { code, stdout, stderr } = runCli(['--timeline', 'nope', '--projects', TIMELINE]);
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /no session nope in/);
});

test('CLI prints the day split, tokens per accepted unit and the role rules', () => {
  const { code, stdout } = runCli(['--day', '2026-12-03', '--projects', DAY]);
  assert.equal(code, 0);
  assert.match(stdout, /day 2026-12-03 \(UTC\) {2}total=134/);
  assert.match(stdout, /by type {2}input=17 cacheWrite=28 cacheRead=39 output=50/);
  assert.match(stdout, /board owner {2}total=10 /);
  assert.match(stdout, /T5-U1 {2}total=12 /);
  assert.match(stdout, /tokens per accepted unit \(day total \/ units\) {2}134/);
  assert.match(stdout, /role detection\n {2}board owner: /);
});

test('CLI exits 1 for a day with no tokens and 2 for an invalid day', () => {
  const empty = runCli(['--day', '2026-11-01', '--projects', DAY]);
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /no tokens recorded on 2026-11-01/);
  assert.equal(runCli(['--day', '2026-02-30', '--projects', DAY]).code, 2);
});

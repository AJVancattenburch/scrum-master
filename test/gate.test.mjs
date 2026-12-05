import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { withAppDesign } from '../lib/app.mjs';
import { gateSteps, parseGateArgs, runCommand, runGate, summarize } from '../lib/gate.mjs';
import { loadProfiles } from '../lib/repo-profile.mjs';

const logDir = () => mkdtempSync(path.join(tmpdir(), 'gate-'));
const step = (name, ok, output = '') => ({ name, run: () => ({ ok, output }) });
const profiles = loadProfiles();
const USAGE = /usage: gate\.mjs <worktree> \[--task <task-file> \[--app-url <url> \| --start-app\]\]/;

test('parseGateArgs accepts an optional --task and rejects anything else', () => {
  assert.deepEqual(parseGateArgs(['/wt']), { worktree: '/wt', taskFile: null, appUrl: null, startApp: false });
  assert.equal(parseGateArgs(['/wt', '--task', '/t.md']).taskFile, '/t.md');
  assert.equal(parseGateArgs(['/wt', '--task', '/t.md']).appUrl, null);
  for (const bad of [['/wt', '--task'], ['/wt', '--feature', 'a', '--url', 'b'], ['--task', '/t.md']]) assert.throws(() => parseGateArgs(bad), USAGE);
});

test('parseGateArgs accepts --app-url only alongside --task, and only with a parseable URL', () => {
  const parsed = parseGateArgs(['/wt', '--task', '/t.md', '--app-url', 'http://localhost:5199']);
  assert.deepEqual(parsed, { worktree: '/wt', taskFile: '/t.md', appUrl: 'http://localhost:5199', startApp: false });
  for (const bad of [
    ['/wt', '--app-url', 'http://localhost:5199'],
    ['/wt', '--task', '/t.md', '--app-url'],
    ['/wt', '--task', '/t.md', '--app-url', 'not-a-url'],
    ['/wt', '--task', '/t.md', '--app-url', 'http://x', 'extra'],
  ]) assert.throws(() => parseGateArgs(bad), USAGE);
});

test('parseGateArgs accepts --start-app only alongside --task and never with --app-url', () => {
  assert.deepEqual(parseGateArgs(['/wt', '--task', '/t.md', '--start-app']), { worktree: '/wt', taskFile: '/t.md', appUrl: null, startApp: true });
  for (const bad of [
    ['/wt', '--start-app'],
    ['/wt', '--task', '/t.md', '--start-app', '--app-url', 'http://x'],
    ['/wt', '--task', '/t.md', '--app-url', 'http://x', '--start-app'],
    ['/wt', '--task', '/t.md', '--start-app', 'extra'],
  ]) assert.throws(() => parseGateArgs(bad), USAGE, bad.join(' '));
});

test('gateSteps adds one fidelity step per state for a design profile and none for the gateway', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gate-task-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const taskFile = path.join(dir, 't.md');
  writeFileSync(taskFile, '---\nid: T9\nrepo: monitiv-frontend\nworktree: /wt\nlane: S\nstates:\n  - modal.a\n  - drawer.b\n---\nx\n');
  const fe = { ...profiles['monitiv-frontend'], name: 'monitiv-frontend', gates: [] };
  const names = gateSteps({ worktree: '/wt', profile: fe, taskFile, designScript: '/d.mjs' }).map((s) => s.name);
  assert.deepEqual(names, ['diff-audit', 'fidelity:modal.a', 'fidelity:drawer.b']);
  assert.deepEqual(gateSteps({ worktree: '/wt', profile: fe, taskFile, designScript: '/d.mjs' }).map((s) => Boolean(s.needsApp)), [false, true, true]);
  const gw = { ...profiles['monitiv-gateway'], name: 'monitiv-gateway', gates: [] };
  assert.deepEqual(gateSteps({ worktree: '/wt', profile: gw, taskFile, designScript: '/d.mjs' }).map((s) => s.name), ['diff-audit']);
});

test('gateSteps carries --app-url through to the fidelity step command when given one', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gate-task-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const taskFile = path.join(dir, 't.md');
  writeFileSync(taskFile, '---\nid: T9\nrepo: monitiv-frontend\nworktree: /wt\nlane: S\nstates:\n  - modal.a\n---\nx\n');
  const echoArgs = path.join(dir, 'echo-args.mjs');
  writeFileSync(echoArgs, 'console.log(process.argv.slice(2).join(" "));\n');
  const fe = { ...profiles['monitiv-frontend'], name: 'monitiv-frontend', gates: [] };
  const [, fidelity] = gateSteps({ worktree: tmpdir(), profile: fe, taskFile, appUrl: 'http://localhost:5199', designScript: echoArgs });
  assert.match(fidelity.run().output, /--app-url http:\/\/localhost:5199$/m);
  const [, noUrl] = gateSteps({ worktree: tmpdir(), profile: fe, taskFile, designScript: echoArgs });
  assert.doesNotMatch(noUrl.run().output, /--app-url/);
});

test('gateSteps fails a design task that names no states unless it declares noStates', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gate-task-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const taskFile = path.join(dir, 't.md');
  const fe = { ...profiles['monitiv-frontend'], name: 'monitiv-frontend', gates: [] };
  const head = '---\nid: T9\nrepo: monitiv-frontend\nworktree: /wt\nlane: S\n';
  writeFileSync(taskFile, `${head}---\nx\n`);
  const [, missing, ...rest] = gateSteps({ worktree: '/wt', profile: fe, taskFile, designScript: '/d.mjs' });
  assert.equal(missing.name, 'fidelity:states');
  assert.equal(missing.needsApp, undefined);
  assert.deepEqual(rest, []);
  const result = missing.run();
  assert.equal(result.ok, false);
  assert.match(result.output, /names no design states.*stage 1, capture.*noStates: <reason>/);
  writeFileSync(taskFile, `${head}noStates: copy-only change, no new UI\n---\nx\n`);
  assert.deepEqual(gateSteps({ worktree: '/wt', profile: fe, taskFile, designScript: '/d.mjs' }).map((s) => s.name), ['diff-audit']);
});

test('runGate runs every step after a failure, writes logs and fails overall', () => {
  const dir = logDir();
  const thrower = { name: 'boom', run: () => { throw new Error('git missing'); } };
  const { ok, summary } = runGate([step('a', false, 'first error\nmore'), step('b', true, 'fine'), thrower], dir);
  assert.equal(ok, false);
  assert.match(summary, /^FAIL a\nPASS b\nFAIL boom\n {2}a: first error \(log: /);
  assert.match(summary, /boom: git missing/);
  assert.equal(readFileSync(path.join(dir, '1-b.log'), 'utf8'), 'fine');
});

test('runGate passes only when every step passes', () => {
  assert.equal(runGate([step('a', true), step('b', true)], logDir()).ok, true);
});

test('a thrown step error logs the full stack but the summary keeps only the message', () => {
  const dir = logDir();
  const thrower = { name: 'boom', run: () => { throw new Error('git missing'); } };
  const { summary } = runGate([thrower], dir);
  assert.match(summary, /boom: git missing/);
  assert.match(readFileSync(path.join(dir, '0-boom.log'), 'utf8'), /^Error: git missing\n {4}at /);
});

test('runGate clears stale logs from a previous run before writing new ones', () => {
  const dir = logDir();
  writeFileSync(path.join(dir, 'stale.log'), 'old');
  runGate([step('a', true, 'fresh')], dir);
  assert.equal(existsSync(path.join(dir, 'stale.log')), false);
  assert.equal(readFileSync(path.join(dir, '0-a.log'), 'utf8'), 'fresh');
});

test('runGate gives steps with colliding sanitized names distinct log files', () => {
  const dir = logDir();
  const { ok } = runGate([step('pixel:a/b', true, 'first'), step('pixel:a_b', true, 'second')], dir);
  assert.equal(ok, true);
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ['0-pixel_a_b.log', '1-pixel_a_b.log']);
  assert.equal(readFileSync(path.join(dir, '0-pixel_a_b.log'), 'utf8'), 'first');
  assert.equal(readFileSync(path.join(dir, '1-pixel_a_b.log'), 'utf8'), 'second');
});

test('runGate does not swallow a log-directory infrastructure failure', (t) => {
  const blockerFile = path.join(tmpdir(), `gate-blocker-${process.pid}`);
  writeFileSync(blockerFile, 'x');
  t.after(() => rmSync(blockerFile, { force: true }));
  assert.throws(() => runGate([step('a', true)], path.join(blockerFile, 'gate')), /ENOTDIR/);
});

test('summarize keeps the earliest lines and notes what was dropped, never exceeding 15 lines', () => {
  const results = Array.from({ length: 12 }, (_, i) => ({ name: `s${i}`, ok: false, output: 'x', log: `l${i}` }));
  const summary = summarize(results, '/tmp/gate-logdir');
  const lines = summary.split('\n');
  assert.equal(lines.length, 15);
  assert.equal(lines[0], 'FAIL s0');
  assert.equal(lines.at(-1), '… +10 more; logs: /tmp/gate-logdir');
});

test('summarize prefers the first non-empty stderr line over a stdout banner', () => {
  const dir = logDir();
  const result = runCommand(
    [process.execPath, '-e', "process.stdout.write('banner noise\\n'); process.stderr.write('boom: real cause\\n'); process.exit(1);"],
    tmpdir(),
  );
  const { summary } = runGate([{ name: 'check', run: () => result }], dir);
  assert.match(summary, /check: boom: real cause/);
});

test('runCommand reports exit status and spawn errors', () => {
  assert.equal(runCommand([process.execPath, '-e', 'process.exit(0)'], tmpdir()).ok, true);
  assert.equal(runCommand([process.execPath, '-e', 'process.exit(3)'], tmpdir()).ok, false);
  assert.match(runCommand(['definitely-not-a-binary-x'], tmpdir()).output, /ENOENT/);
});

test('runCommand fails a step that exceeds its timeout', () => {
  const { ok, output } = runCommand([process.execPath, '-e', 'setTimeout(() => {}, 5000)'], tmpdir(), 50);
  assert.equal(ok, false);
  assert.match(output, /timed out after/);
});

test('gateSteps follows the profile for a repo with no design key', () => {
  const gw = { name: 'monitiv-gateway', ...profiles['monitiv-gateway'] };
  const names = gateSteps({ worktree: '/w', profile: gw, taskFile: null, designScript: 'p' }).map((s) => s.name);
  assert.deepEqual(names, ['diff-audit', ...gw.gates.map((g) => g.name)]);
});

test('gateSteps fills {{baseRef}} in gate commands from the profile base branch', () => {
  const gates = [{ name: 'echo', cmd: [process.execPath, '-e', 'console.log(process.argv[1])', 'rev={{baseRef}}'] }];
  const [, echo] = gateSteps({ worktree: tmpdir(), profile: { name: 'x', baseBranch: 'dev', gates }, taskFile: null, designScript: 'p' });
  assert.equal(echo.run().output.trim(), 'rev=origin/dev');
});

test('gateSteps still adds fidelity steps for a profile whose design dir comes from an app', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gate-app-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const taskFile = path.join(dir, 't.md');
  writeFileSync(taskFile, '---\nid: T9\nrepo: monitiv-frontend\nworktree: /wt\nlane: S\nstates:\n  - modal.a\n---\nx\n');
  const fe = withAppDesign({ ...profiles['monitiv-frontend'], name: 'monitiv-frontend', gates: [] }, { stateDir: dir, design: 'artifacts/monitiv' });
  assert.equal(fe.design, path.join(dir, 'artifacts', 'monitiv'));
  assert.deepEqual(gateSteps({ worktree: '/wt', profile: fe, taskFile, designScript: '/d.mjs' }).map((s) => s.name), ['diff-audit', 'fidelity:modal.a']);
});

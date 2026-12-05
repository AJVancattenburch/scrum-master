import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveApp, withAppDesign } from '../lib/app.mjs';
import { assertBriefFits, assertShellLiteral, briefVars, MAX_BRIEF_LINES, modelFor, parseTask, renderTemplate, ROLES } from '../lib/brief.mjs';
import { primaryCheckoutRoot } from '../lib/git.mjs';
import { loadProfiles } from '../lib/repo-profile.mjs';
import { runCli as runCliHelper } from './helpers/run-cli.mjs';
import { makeTempRepo } from './helpers/temp-repo.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const profiles = loadProfiles();
const template = (role) => readFileSync(new URL(`../briefs/${role}.md`, import.meta.url), 'utf8');
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const BIN = path.join(ROOT, 'bin', 'brief.mjs');
const ACCEPTED = '## Goal\nDo it.\n## Acceptance\n- it works\n';
const taskText = (repo, extra = '', worktree = '/abs/wt', body = ACCEPTED) => `---\nid: T9\nrepo: ${repo}\nworktree: ${worktree}\nlane: M\n${extra}---\n${body}`;

const rolesFor = (repo) => ROLES.filter((r) => r !== 'tester' || profiles[repo].tester !== false);
const brief = (role, repo, extra, body) => {
  const task = parseTask(taskText(repo, extra, undefined, body));
  const vars = briefVars({ role, task, profile: { name: repo, ...profiles[repo] }, standards: '- KISS', standardsPath: '/abs/STANDARDS.md', root: '/abs/sm', taskFile: '/abs/sm/tickets/tasks/T9.md' });
  return renderTemplate(template(role), vars);
};

const runCli = (args) => runCliHelper(BIN, args);

function writeTaskFile(t, text, prefix = 'brief-task-') {
  const dir = tempDir(t, prefix);
  const file = path.join(dir, 'T9.md');
  writeFileSync(file, text);
  return file;
}

test('parseTask reads fields and body, and rejects bad input as an input error', () => {
  const { fields, body } = parseTask(taskText('monitiv-gateway'));
  assert.equal(fields.lane, 'M');
  assert.match(body, /Do it/);
  // feature/url are no longer command fields (pixelDiff retired), so an un-shell-safe value in
  // either is no longer validated here; only worktree and gatedSha still are.
  assert.equal(parseTask(taskText('monitiv-frontend', 'url: http://x/?a=1&b=2\n')).fields.url, 'http://x/?a=1&b=2');
  assert.equal(parseTask(taskText('monitiv-frontend', 'feature: a b\n')).fields.feature, 'a b');
  const bad = [
    ['## Goal\nno header', /front matter/],
    ['---\nid: T1\n---\n', /missing repo, worktree, lane/],
    [taskText('monitiv-gateway').replace('lane: M', 'lane: X'), /lane must be S, M or L/],
    [taskText('monitiv-gateway').replace('/abs/wt', 'rel/wt'), /absolute/],
    [taskText('monitiv-gateway').replace('id: T9', 'id: ../../x'), /id must be letters, digits, _ or -/],
  ];
  for (const [text, message] of bad) assert.throws(() => parseTask(text), { code: 'EINPUT', message }, text);
});

test('parseTask reads indented list fields and rejects stray items and bad state ids', () => {
  const { fields } = parseTask(taskText('monitiv-frontend', 'states:\n  - modal.notes\n  - drawer.patient\n'));
  assert.deepEqual(fields.states, ['modal.notes', 'drawer.patient']);
  assert.throws(() => parseTask(taskText('monitiv-frontend', '  - modal.notes\n')), /list item outside a list field/);
  assert.throws(() => parseTask(taskText('monitiv-frontend', 'states:\n  - bad id\n')), /state id/);
  assert.equal(parseTask(taskText('monitiv-frontend', 'note: a: b\n')).fields.note, 'a: b');
  assert.throws(() => parseTask(taskText('monitiv-frontend', 'states: modal.notes\n')), /states must be an indented/);
  assert.throws(() => parseTask(taskText('monitiv-frontend', 'deviations: modal.notes | pixel | x | C1 | reason\n')), /deviations must be an indented/);
});

function designFixture(t) {
  const dir = tempDir(t, 'brief-design-');
  writeFileSync(path.join(dir, 'version.json'), JSON.stringify({ version: 'v1' }));
  mkdirSync(path.join(dir, 'states', 'v1'), { recursive: true });
  const dump = { root: { box: { x: 0, y: 0, width: 200, height: 120 } }, elements: [] };
  writeFileSync(path.join(dir, 'states', 'v1', 'modal.notes@1440x900.json'), JSON.stringify({ dump, hovers: [] }));
  return dir;
}

test('designStates points developer, reviewer and plan-reviewer at spec files; gateway gets nothing', (t) => {
  const dir = designFixture(t);
  const profile = { ...profiles['monitiv-frontend'], name: 'monitiv-frontend', design: dir };
  const task = parseTask(taskText('monitiv-frontend', 'states:\n  - modal.notes\n'));
  const vars = briefVars({ role: 'developer', task, profile, standards: '', standardsPath: '/s', root: ROOT, taskFile: '/t.md' });
  assert.match(vars.designStates, /modal\.notes: .*states\/v1\/modal\.notes@1440x900\.json, .*modal\.notes@1440x900\.png/);
  assert.match(vars.designStates, /root 200x120/);
  for (const role of ['developer', 'reviewer', 'plan-reviewer']) assert.match(template(role), /\{\{designStates\}\}/);
  const gw = briefVars({ role: 'developer', task, profile: { ...profiles['monitiv-gateway'], name: 'monitiv-gateway' }, standards: '', standardsPath: '/s', root: ROOT, taskFile: '/t.md' });
  assert.equal(gw.designStates, '');
});

test('designStates lists a deviation line under its state, and gateCommand gains --task only for a design profile and --start-app only with appStart', (t) => {
  const dir = designFixture(t);
  const devLine = 'modal.notes | data-gap | span Go design=rgba(1,1,1,1) app=rgba(2,2,2,1) | C1 | lastSyncedAt not served';
  const profile = { ...profiles['monitiv-frontend'], name: 'monitiv-frontend', design: dir };
  const task = parseTask(taskText('monitiv-frontend', `states:\n  - modal.notes\ndeviations:\n  - ${devLine}\n`));
  const vars = briefVars({ role: 'developer', task, profile, standards: '', standardsPath: '/s', root: ROOT, taskFile: '/t.md' });
  assert.match(vars.designStates, new RegExp(`  deviation: ${devLine.replace(/[.|()]/g, '\\$&')}$`, 'm'));
  assert.match(vars.gateCommand, /--task \/t\.md --start-app$/);
  const { appStart, ...noStart } = profile;
  assert.match(briefVars({ role: 'developer', task, profile: noStart, standards: '', standardsPath: '/s', root: ROOT, taskFile: '/t.md' }).gateCommand, /--task \/t\.md$/);
  const gwTask = parseTask(taskText('monitiv-gateway'));
  const gwVars = briefVars({ role: 'developer', task: gwTask, profile: { ...profiles['monitiv-gateway'], name: 'monitiv-gateway' }, standards: '', standardsPath: '/s', root: ROOT, taskFile: '/t.md' });
  assert.doesNotMatch(gwVars.gateCommand, /--task/);
});

test('designStates for an uncaptured state is an input error naming id and version', (t) => {
  const dir = designFixture(t);
  const profile = { ...profiles['monitiv-frontend'], name: 'monitiv-frontend', design: dir };
  const task = parseTask(taskText('monitiv-frontend', 'states:\n  - modal.nope\n'));
  assert.throws(() => briefVars({ role: 'developer', task, profile, standards: '', standardsPath: '/s', root: ROOT, taskFile: '/t.md' }),
    (err) => err.code === 'EINPUT' && /modal\.nope has no captured spec in version v1/.test(err.message));
});

test('assertShellLiteral rejects a value a shell would split or expand', () => {
  assert.doesNotThrow(() => assertShellLiteral('root', '/abs/scrum-master'));
  assert.throws(() => assertShellLiteral('root', '/abs/my repo'), { code: 'EINPUT', message: /root must not contain whitespace/ });
});

test('modelFor follows the lane table', () => {
  assert.equal(modelFor('developer', 'S'), 'opus');
  assert.equal(modelFor('reviewer', 'S'), 'opus');
  assert.equal(modelFor('developer', 'M'), 'opus');
  assert.equal(modelFor('reviewer', 'M'), 'opus');
  assert.equal(modelFor('tester', 'L'), 'sonnet');
  assert.throws(() => modelFor('team-lead', 'S'), /no team-lead in lane S/);
});

test('the plan reviewer runs on opus in every lane and checks placement against the architecture guide and the lane table', () => {
  for (const lane of ['S', 'M', 'L']) assert.equal(modelFor('plan-reviewer', lane), 'opus', lane);
  for (const repo of ['monitiv-frontend', 'monitiv-gateway']) {
    const text = brief('plan-reviewer', repo);
    assert.ok(text.includes('/abs/wt/docs/DEVELOPER_GUIDE.md'), repo);
    assert.ok(text.includes('git -C /abs/wt ls-tree --name-only origin/dev'), repo);
    assert.match(text, /else M, one repo and one PR however large, with no lead/, repo);
  }
  assert.match(brief('plan-reviewer', 'monitiv-gateway', 'parent: T8\n'), /Skip the lane check: this is a unit of T8/);
  assert.match(brief('reviewer', 'monitiv-frontend'), /FAIL any created or moved file that the docs under Read these first place elsewhere/);
});

test('renderTemplate fails loudly on an unfilled placeholder', () => {
  assert.equal(renderTemplate('a {{x}}', { x: '1' }), 'a 1');
  assert.equal(renderTemplate('a\n{{x}}\nb', { x: '' }), 'a\nb');
  assert.throws(() => renderTemplate('a {{y}}', { x: '1' }), /unfilled placeholder {{y}}/);
});

test('every brief carries the standards, the escalations and the report path, and every role escalates an unlisted contract change', () => {
  for (const role of rolesFor('monitiv-gateway')) {
    const text = brief(role, 'monitiv-gateway');
    assert.match(text, /\/abs\/STANDARDS\.md/, role);
    assert.match(text, /- KISS/, role);
    assert.match(text, /real patient data/, role);
    assert.match(text, /an API contract change that the task's plan items don't list/, role);
    assert.ok(text.includes(`/abs/sm/.superpowers/reports/T9-${role}.md`), role);
    assert.match(text.trimEnd(), new RegExp(`REPORT: /abs/sm/\\.superpowers/reports/T9-${role}\\.md$`), role);
  }
  assert.match(brief('developer', 'monitiv-gateway'), /WORKTREE: \/abs\/wt\nREPORT: /);
});

test('every template writes the full report with the Write tool and caps the returned message at 15 lines', () => {
  for (const role of ROLES) {
    assert.match(template(role), /with the Write tool to `{{reportPath}}`/, role);
    const caps = [...template(role).matchAll(/return at most (\d+) lines/g)].map(([, n]) => Number(n));
    assert.equal(caps.length, 1, role);
    assert.ok(caps[0] <= 15, `${role} returns ${caps[0]} lines`);
  }
});

test('reviewer and tester may not change the worktree but may write their report', () => {
  assert.match(template('reviewer'), /Do not edit anything in `{{worktree}}`\./);
  assert.match(template('tester'), /Do not fix anything in `{{worktree}}`; report it\./);
});

test('developer and team-lead briefs pin the profile base branch', () => {
  for (const role of ['developer', 'team-lead']) {
    assert.match(brief(role, 'monitiv-gateway'), /Branch from, diff against and open PRs into `dev` only\./, role);
  }
});

test('the team-lead brief runs one long-running helper at a time, never parallel developers', () => {
  const text = brief('team-lead', 'monitiv-gateway');
  assert.match(text, /then reviewer, one long-running helper at a time;/);
  assert.doesNotMatch(text, /parallel|does not exist yet/);
});

test('the team-lead brief prints literal brief commands for the real roles and task file', () => {
  const text = brief('team-lead', 'monitiv-frontend');
  for (const role of ['developer', 'tester', 'reviewer']) {
    assert.ok(text.includes(`\`node /abs/sm/bin/brief.mjs ${role} /abs/sm/tickets/tasks/T9.md\``), role);
  }
});

test('every command in a brief is one literal command', () => {
  for (const role of ROLES) {
    assert.match(template(role), /Run each command exactly as written; do not compose shell variables, pipes or loops\./, role);
    const text = brief(role, 'monitiv-frontend', 'feature: f\nurl: http://x\n');
    for (const [, cmd] of text.matchAll(/`([^`]+)`/g)) {
      assert.doesNotMatch(cmd, /\$|\||&&|;|<|>|\bcd\b|\bfor\b|\bwhile\b/, `${role}: ${cmd}`);
    }
  }
});

test('a brief carries only its own repo\'s workflow', () => {
  const tokens = (p) => [...p.readFirst, ...(p.verification ?? []), ...(p.developerRules ?? []), ...p.gates.map((g) => g.cmd.join(' '))];
  const pairs = [['monitiv-gateway', 'monitiv-frontend'], ['monitiv-frontend', 'monitiv-gateway']];
  for (const [own, other] of pairs) {
    for (const role of rolesFor(own)) {
      const text = brief(role, own, own === 'monitiv-frontend' ? 'feature: f\nurl: http://x\n' : '');
      for (const token of tokens(profiles[other]).filter((t) => !tokens(profiles[own]).includes(t))) {
        assert.ok(!text.includes(token), `${role} brief for ${own} leaks "${token}"`);
      }
    }
  }
});

test('templates name no repo and no repo-specific tooling', () => {
  for (const role of ROLES) {
    assert.doesNotMatch(template(role), /monitiv|pnpm|svelte|golang|openapi|pixel|artifact|changelog/i, role);
  }
});

test('assertBriefFits rejects a brief over the line cap, naming the task file and the count', () => {
  assert.doesNotThrow(() => assertBriefFits('x\n'.repeat(MAX_BRIEF_LINES), '/abs/T9.md'));
  assert.throws(() => assertBriefFits('x\n'.repeat(MAX_BRIEF_LINES + 1), '/abs/T9.md'), /\/abs\/T9\.md.*201 lines/);
});

test('CLI prints the model, an absolute report path and worktree', (t) => {
  const repo = makeTempRepo('monitiv-gateway', t);
  const { code, stdout } = runCli(['developer', writeTaskFile(t, taskText('monitiv-gateway', '', repo))]);
  assert.equal(code, 0);
  assert.match(stdout, /^MODEL: opus\n/);
  assert.ok(stdout.includes(`REPORT: ${primaryCheckoutRoot()}/.superpowers/reports/T9-developer.md`));
  assert.ok(stdout.includes(`WORKTREE: ${repo}`));
  const reviewer = runCli(['reviewer', writeTaskFile(t, taskText('monitiv-gateway', '', repo))]);
  assert.equal(reviewer.code, 0);
  assert.match(reviewer.stdout, /^MODEL: opus\n/);
});

test('CLI exits 2 on bad input: usage, role, lane, brief size, task file, id, task path or worktree', (t) => {
  assert.equal(runCli([]).code, 2);
  const repo = makeTempRepo('monitiv-gateway', t);
  const taskFile = writeTaskFile(t, taskText('monitiv-gateway', '', repo));
  for (const role of ['nope', '../README']) {
    const unknown = runCli([role, taskFile]);
    assert.equal(unknown.code, 2, role);
    assert.match(unknown.stderr, /usage: brief\.mjs/, role);
  }
  const lead = runCli(['team-lead', taskFile]);
  assert.equal(lead.code, 2);
  assert.match(lead.stderr, /no team-lead in lane M/);
  const big = writeTaskFile(t, taskText('monitiv-gateway', '', repo) + '- line\n'.repeat(MAX_BRIEF_LINES));
  const oversized = runCli(['developer', path.relative(process.cwd(), big)]);
  assert.equal(oversized.code, 2);
  assert.match(oversized.stderr, new RegExp(`${big.replace(/[.]/g, '\\.')}.* \\d+ lines`));
  const invalid = [
    writeTaskFile(t, '## Goal\nno header\n'),
    writeTaskFile(t, taskText('monitiv-gateway', '', repo).replace('id: T9', 'id: ../x')),
    writeTaskFile(t, taskText('monitiv-gateway', '', repo), 'brief task '),
    writeTaskFile(t, taskText('monitiv-gateway', '', path.join(repo, 'missing'))),
  ];
  for (const file of invalid) assert.equal(runCli(['developer', file]).code, 2, file);
});

test('CLI exits 2 when the task repo does not match the worktree', (t) => {
  const repo = makeTempRepo('monitiv-frontend', t);
  const { code, stderr } = runCli(['developer', writeTaskFile(t, taskText('monitiv-gateway', '', repo))]);
  assert.equal(code, 2);
  assert.match(stderr, /task says repo monitiv-gateway/);
});

test('the developer runs the audit first, then the gate once and last with no pipe, and commits nothing after it passes', () => {
  const text = brief('developer', 'monitiv-gateway');
  const audit = text.indexOf('1. Run `node /abs/sm/bin/diff-audit.mjs /abs/wt`');
  const gate = text.indexOf('2. Run `node /abs/sm/bin/gate.mjs /abs/wt` once, as your last command');
  assert.ok(audit > 0 && gate > audit, 'audit before gate');
  assert.match(text, /with no pipe, so its exit code shows\. After it passes, make no more commits\. If it fails, fix the cause and rerun only the gate\./);
});

test('only the developer brief drops the PR template from Read these first', () => {
  for (const repo of ['monitiv-frontend', 'monitiv-gateway']) {
    for (const role of rolesFor(repo)) {
      const has = brief(role, repo).includes('/abs/wt/.github/pull_request_template.md');
      assert.equal(has, role !== 'developer', `${role} ${repo}`);
    }
    assert.ok(brief('developer', repo).includes('/abs/wt/docs/DEVELOPER_GUIDE.md'), repo);
  }
});

test('the gateway has no tester: briefing one fails and its lead never runs one', () => {
  assert.throws(() => brief('tester', 'monitiv-gateway'), { code: 'EINPUT', message: /has no tester/ });
  const lead = brief('team-lead', 'monitiv-gateway');
  assert.doesNotMatch(lead, /brief\.mjs tester/);
  assert.match(lead, /run plan-reviewer, then developer, then reviewer,/);
  assert.match(lead, /only on a PASS from the reviewer; the orchestrator runs the gate\./);
  assert.match(brief('team-lead', 'monitiv-frontend'), /then tester, then reviewer.*\n.*gate PASS from the tester/s);
});

test('the tester skips the gate when the orchestrator already passed it on HEAD, and runs it at most once', () => {
  const plain = brief('tester', 'monitiv-frontend');
  assert.ok(plain.includes('1. The gate starts and stops the app itself (`--start-app`); don\'t start one for it. Run `node /abs/sm/bin/gate.mjs /abs/wt --task /abs/sm/tickets/tasks/T9.md --start-app`. Paste its summary as-is. Run the gate at most once.'));
  const gated = brief('tester', 'monitiv-frontend', 'gatedSha: 32bc226\n');
  assert.match(gated, /already passed the gate at 32bc226\. Run `git -C \/abs\/wt rev-parse HEAD`: if it starts with 32bc226, skip the gate/);
  assert.match(gated, /Run the gate at most once\./);
  assert.throws(() => parseTask(taskText('monitiv-gateway', 'gatedSha: HEAD;rm\n')), { code: 'EINPUT', message: /gatedSha must not contain|gatedSha must be/ });
  assert.throws(() => parseTask(taskText('monitiv-gateway', 'gatedSha: HEAD\n')), { code: 'EINPUT', message: /gatedSha must be a 7-40 character hex/ });
});

test('developer and tester briefs show the acceptance list once, with the definition of done; other roles keep it in the task', () => {
  const body = '## Goal\nDo it.\n## Acceptance\n- navigate home health → bridging: no status filter applied\n## Notes\nkeep\n';
  for (const role of ['developer', 'tester']) {
    const text = brief(role, 'monitiv-frontend', '', body);
    assert.match(text, /Acceptance \(user-visible behaviors\):\n- navigate home health → bridging: no status filter applied\nDefinition of done: before hand-back, prove every acceptance item against the running app or stack/, role);
    assert.match(text, /one line per item: PASS or FAIL/, role);
    assert.equal(text.split('no status filter applied').length, 2, role);
    assert.match(text, /## Notes\nkeep/, role);
  }
  for (const role of ['reviewer', 'plan-reviewer']) assert.match(brief(role, 'monitiv-frontend', '', body), /## Acceptance\n- navigate home health/, role);
});

test('developer and tester need acceptance or noAcceptance; a unit does not inherit its parent\'s; other roles need neither', () => {
  const bare = '## Goal\nDo it.\n## Acceptance\n\n';
  for (const role of ['developer', 'tester']) {
    assert.throws(() => brief(role, 'monitiv-frontend', '', bare), { code: 'EINPUT', message: /has no acceptance: add a `## Acceptance` checklist .* or declare `noAcceptance: <reason>`/ }, role);
    assert.throws(() => brief(role, 'monitiv-frontend', 'parent: T8\n', bare), { code: 'EINPUT' }, role);
    assert.match(brief(role, 'monitiv-frontend', 'noAcceptance: tooling only\n', bare), /Acceptance: none \(noAcceptance: tooling only\); unit tests and the gate define done\./, role);
  }
  for (const role of ['reviewer', 'plan-reviewer']) assert.doesNotThrow(() => brief(role, 'monitiv-frontend', '', bare), role);
});

test('developer and tester briefs forbid kill commands and never ask for a server on the profile port', () => {
  const rule = 'Never run kill, pkill or similar. If you start a server for the user to watch, give it its own free port, leave it running, and put its pid and URL at the top of your report; the orchestrator stops it.';
  for (const [role, repo] of [['developer', 'monitiv-frontend'], ['tester', 'monitiv-frontend'], ['developer', 'monitiv-gateway']]) {
    const text = brief(role, repo);
    assert.ok(text.includes(rule), `${role} ${repo}`);
    assert.doesNotMatch(text, /it must serve|stop it once the gate finishes/, `${role} ${repo}`);
  }
});

test('only the developer and tester briefs open with the patient-data rules for live checks', () => {
  for (const repo of ['monitiv-frontend', 'monitiv-gateway']) {
    for (const role of ROLES.filter((r) => r !== 'team-lead')) {
      if (role === 'tester' && profiles[repo].tester === false) continue;
      const text = brief(role, repo);
      assert.equal(text.startsWith('Live checks must keep patient data out of your output:'), ['developer', 'tester'].includes(role), `${role} ${repo}`);
    }
  }
  const text = brief('tester', 'monitiv-frontend');
  for (const rule of [/return only counts and booleans, computed in-page/, /Never call `innerText`, `textContent` or `content\(\)` on the body or a row container/, /`page\.on\('request'\)`: path and query only, never response bodies/, /Save screenshots to disk for the user; never open them/, /field presence \(present, null or empty\)/, /Read tokens from env files in-process; never print them/]) assert.match(text, rule);
});

test('CLI exits 2 for a developer task with no acceptance and prints the list or the waiver otherwise', (t) => {
  const repo = makeTempRepo('monitiv-gateway', t);
  const missing = runCli(['developer', writeTaskFile(t, taskText('monitiv-gateway', '', repo, '## Goal\nDo it.\n'))]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /brief: task has no acceptance/);
  const listed = runCli(['developer', writeTaskFile(t, taskText('monitiv-gateway', '', repo))]);
  assert.equal(listed.code, 0);
  assert.match(listed.stdout, /Acceptance \(user-visible behaviors\):\n- it works\n/);
  const waived = runCli(['developer', writeTaskFile(t, taskText('monitiv-gateway', 'noAcceptance: refactor only\n', repo, '## Goal\nDo it.\n'))]);
  assert.equal(waived.code, 0);
  assert.match(waived.stdout, /noAcceptance: refactor only/);
});

test('designStates reads a migrated app\'s design dir when the profile is layered with withAppDesign', (t) => {
  const root = tempDir(t, 'brief-app-');
  const appDir = path.join(root, 'apps', 'web-insight');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(path.join(appDir, 'app.json'), JSON.stringify({ repos: { frontend: 'monitiv-frontend' }, design: 'artifacts/monitiv' }));
  writeFileSync(path.join(appDir, 'board.json'), '{}');
  const design = path.join(appDir, 'artifacts', 'monitiv');
  mkdirSync(path.join(design, 'states', 'v1'), { recursive: true });
  writeFileSync(path.join(design, 'version.json'), JSON.stringify({ version: 'v1' }));
  writeFileSync(path.join(design, 'states', 'v1', 'modal.notes@1440x900.json'), JSON.stringify({ dump: { root: { box: { x: 0, y: 0, width: 200, height: 120 } }, elements: [] }, hovers: [] }));
  const app = resolveApp(undefined, { configRoot: root, stateRoot: root });
  const profile = withAppDesign({ ...profiles['monitiv-frontend'], name: 'monitiv-frontend' }, app);
  const task = parseTask(taskText('monitiv-frontend', 'states:\n  - modal.notes\n'));
  const vars = briefVars({ role: 'developer', task, profile, standards: '', standardsPath: '/s', root: ROOT, stateRoot: root, taskFile: '/t.md' });
  assert.ok(vars.designStates.includes(path.join(design, 'states', 'v1', 'modal.notes@1440x900.json')));
});

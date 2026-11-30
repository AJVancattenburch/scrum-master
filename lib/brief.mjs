import { existsSync } from 'node:fs';
import path from 'node:path';
import { GATE_VIEWPORT, readVersion, specPath, stateDigest } from './design-capture.mjs';
import { deviationsFor } from './deviations.mjs';
import { readJson } from './read-json.mjs';
import { renderTemplate } from './template.mjs';

export const ROLES = ['plan-reviewer', 'developer', 'reviewer', 'tester', 'team-lead'];
const HELPER_ROLES = ['plan-reviewer', 'developer', 'tester', 'reviewer'];
const REQUIRED = ['id', 'repo', 'worktree', 'lane'];
// These fields are pasted into commands a helper must run exactly as written.
const COMMAND_FIELDS = ['worktree', 'gatedSha'];
const SHELL_LITERAL = /^[\w./:@%+=,-]*$/;
// The id names the report file, so it must not climb out of the reports folder.
const TASK_ID = /^[\w-]+$/;
const GIT_SHA = /^[0-9a-f]{7,40}$/;
// Only these keys take indented `- item` lines; a full YAML parser would misread existing
// values that contain ": " (spec 2.7).
const LIST_FIELDS = ['states', 'deviations'];
const LIST_ITEM = /^\s+- (.*)$/;
const STATE_ID = /^[\w.-]+$/;
// Developers never open PRs, so the PR template only costs them context.
const SKIP_READ_FIRST = { developer: ['.github/pull_request_template.md'] };
const MODELS = {
  S: { 'plan-reviewer': 'opus', developer: 'opus', reviewer: 'opus', tester: 'sonnet' },
  M: { 'plan-reviewer': 'opus', developer: 'opus', reviewer: 'opus', tester: 'sonnet' },
  L: { 'plan-reviewer': 'opus', developer: 'opus', reviewer: 'opus', tester: 'sonnet', 'team-lead': 'opus' },
};
// A unit inherits its parent task's lane, so only a top-level task can mismatch the table.
const LANE_CHECK = (lane) => `The plan's lane is not lane ${lane}, or lane ${lane} does not fit the lane table, applied in this order: L if the plan needs more than one PR, both repos, or an API contract change; else S if it is one package, about 150 lines or fewer, with no contract or shared state; else M, one repo and one PR however large, with no lead. The plan must state its lane and the table row it matches.`;
// An oversized brief eats the helper's context before it starts work.
export const MAX_BRIEF_LINES = 200;
const ESCALATIONS = [
  'the work needs an API contract change that the task\'s plan items don\'t list;',
  'the work needs anything beyond the task\'s plan items;',
  'the work needs real patient data (data needs describe shape and source, never values);',
  'another open PR owns a file you need;',
  'a tool call is denied (never retry a variant).',
];
const ACCEPTANCE_ROLES = ['developer', 'tester'];
// A unit carries its own acceptance, as it carries its own states: nothing reads the parent's file.
const NO_ACCEPTANCE = 'task has no acceptance: add a `## Acceptance` checklist of user-visible behaviors or declare `noAcceptance: <reason>`';
const DONE = 'Definition of done: before hand-back, prove every acceptance item against the running app or stack, with command output, a network request, or a boolean from a browser script. Unit tests and the gate are additional checks, never a substitute. In your report, give one line per item: PASS or FAIL, the item, then its evidence.';
// Prepended to the developer and tester briefs, the only roles that run a browser or call live APIs.
const LIVE_DATA_RULES = `Live checks must keep patient data out of your output:
- From patient areas (rows, drawer, patient fields), browser scripts return only counts and booleans, computed in-page.
- Never call \`innerText\`, \`textContent\` or \`content()\` on the body or a row container.
- Print text only from scoped UI chrome: pager, filter chips, buttons, column headers.
- Take network evidence from \`page.on('request')\`: path and query only, never response bodies.
- Compare ids in-script and return booleans.
- Save screenshots to disk for the user; never open them.
- API probes print only status, totals and field presence (present, null or empty).
- Read tokens from env files in-process; never print them.`;

export function inputError(message) {
  const error = new Error(message);
  error.code = 'EINPUT';
  return error;
}

export function assertShellLiteral(name, value) {
  if (!SHELL_LITERAL.test(value)) throw inputError(`${name} must not contain whitespace or shell metacharacters`);
}

export function parseTask(text) {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match) throw inputError('task file must start with a --- front matter block');
  const fields = {};
  let listKey = null;
  for (const line of match[1].split('\n').filter((l) => l.trim())) {
    const item = LIST_ITEM.exec(line);
    if (item) {
      if (!listKey) throw inputError(`list item outside a list field: ${line}`);
      fields[listKey].push(item[1].trim());
      continue;
    }
    const i = line.indexOf(':');
    if (i < 1) throw inputError(`bad task field line: ${line}`);
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    if (LIST_FIELDS.includes(key) && value) throw inputError(`${key} must be an indented "- item" list, one per line`);
    listKey = LIST_FIELDS.includes(key) ? key : null;
    fields[key] = listKey ? [] : value;
  }
  for (const id of fields.states ?? []) if (!STATE_ID.test(id)) throw inputError(`state id must be letters, digits, ., _ or -: ${id}`);
  const missing = REQUIRED.filter((k) => !fields[k]);
  if (missing.length) throw inputError(`task file missing ${missing.join(', ')}`);
  if (!TASK_ID.test(fields.id)) throw inputError('id must be letters, digits, _ or -');
  if (!MODELS[fields.lane]) throw inputError('lane must be S, M or L');
  if (!path.isAbsolute(fields.worktree)) throw inputError('worktree must be an absolute path');
  if (fields.gatedSha && !GIT_SHA.test(fields.gatedSha)) throw inputError('gatedSha must be a 7-40 character hex commit SHA');
  for (const key of COMMAND_FIELDS) assertShellLiteral(key, fields[key] ?? '');
  return { fields, body: match[2].trim() };
}

export function modelFor(role, lane) {
  const model = MODELS[lane]?.[role];
  if (!model) throw inputError(`no ${role} in lane ${lane}`);
  return model;
}

export { renderTemplate };

export function assertBriefFits(brief, taskFile) {
  const lines = brief.trimEnd().split('\n').length;
  if (lines <= MAX_BRIEF_LINES) return;
  throw inputError(`${taskFile} renders a brief of ${lines} lines, over the ${MAX_BRIEF_LINES}-line cap; split the task`);
}

// Splits every `## Acceptance` section out of the task body, so the brief shows the list once, in its own block.
function splitAcceptance(body) {
  const sections = body.split(/^(?=## )/m);
  const isAcceptance = (s) => /^## Acceptance\b/.test(s);
  return {
    rest: sections.filter((s) => !isAcceptance(s)).join('').trim(),
    items: sections.filter(isAcceptance).map((s) => s.replace(/^.*\n?/, '').trim()).filter(Boolean).join('\n'),
  };
}

function acceptanceVars(role, { fields, body }) {
  if (!ACCEPTANCE_ROLES.includes(role)) return { task: body, acceptance: '' };
  const { rest, items } = splitAcceptance(body);
  if (items) return { task: rest, acceptance: `Acceptance (user-visible behaviors):\n${items}\n${DONE}` };
  if (!fields.noAcceptance) throw inputError(NO_ACCEPTANCE);
  return { task: rest, acceptance: `Acceptance: none (noAcceptance: ${fields.noAcceptance}); unit tests and the gate define done.` };
}

const bullets = (items) => items.map((i) => `- ${i}`).join('\n');

// Data classification: design source only (state specs are captured from the design bundle, and masked
// elements carry no text), so the digest is safe to paste into a brief.
function designStates(states, deviations, profile, root) {
  if (!profile.design || !states?.length) return '';
  const dir = path.resolve(root, profile.design);
  const { version } = readVersion(dir);
  const lines = [`Design states (version ${version}). Read these files; they don't count toward the read cap. Match every value:`];
  for (const id of states) {
    const json = specPath(dir, version, id, GATE_VIEWPORT, 'json');
    if (!existsSync(json)) throw inputError(`state ${id} has no captured spec in version ${version}; run design.mjs capture --only ${id}`);
    lines.push(`- ${id}: ${json}, ${specPath(dir, version, id, GATE_VIEWPORT, 'png')}`, ...stateDigest(readJson(json)).map((l) => `  ${l}`));
    for (const d of deviationsFor(deviations, id)) lines.push(`  deviation: ${d.line}`);
  }
  return lines.join('\n');
}

function gateStep(gateCommand, worktree, gatedSha) {
  if (!gatedSha) return `Run \`${gateCommand}\`. Paste its summary as-is.`;
  return `The orchestrator already passed the gate at ${gatedSha}. Run \`git -C ${worktree} rev-parse HEAD\`: if it starts with ${gatedSha}, skip the gate and report "gate: passed by orchestrator at ${gatedSha}"; otherwise run \`${gateCommand}\` and paste its summary as-is.`;
}

// A server left over from another checkout can answer appUrl without failing (vite's own
// strictPort default is false), so the documented command must pin the port itself.
function appStartStep(profile, worktree) {
  if (!profile.design || !profile.appStart) return '';
  return `Start \`${profile.appStart}\` in the background from \`${worktree}\` before the gate; it must serve ${profile.appUrl}; stop it once the gate finishes. `;
}

export function briefVars({ role, task, profile, standards, standardsPath, root, taskFile }) {
  const { fields } = task;
  // The gate and CI already run every test; a tester there only repeats them.
  if (profile.tester === false && role === 'tester') throw inputError(`${profile.name} has no tester: the gate runs every test and the reviewer judges the tests`);
  const helpers = HELPER_ROLES.filter((r) => r !== 'tester' || profile.tester !== false);
  const taskFlag = profile.design ? ` --task ${taskFile}` : '';
  const gateCommand = `node ${path.join(root, 'bin', 'gate.mjs')} ${fields.worktree}${taskFlag}`;
  const skip = SKIP_READ_FIRST[role] ?? [];
  return {
    id: fields.id,
    repo: profile.name,
    worktree: fields.worktree,
    lane: fields.lane,
    laneCheck: fields.parent ? `Skip the lane check: this is a unit of ${fields.parent}, which owns the lane.` : LANE_CHECK(fields.lane),
    baseBranch: profile.baseBranch,
    baseRef: `origin/${profile.baseBranch}`,
    readFirst: bullets(profile.readFirst.filter((f) => !skip.includes(f)).map((f) => path.join(fields.worktree, f))),
    standards,
    standardsPath,
    ...acceptanceVars(role, task),
    liveDataRules: LIVE_DATA_RULES,
    designStates: designStates(fields.states, fields.deviations, profile, root),
    reportPath: path.join(root, '.superpowers', 'reports', `${fields.id}-${role}.md`),
    auditCommand: `node ${path.join(root, 'bin', 'diff-audit.mjs')} ${fields.worktree}`,
    gateCommand,
    gateStep: gateStep(gateCommand, fields.worktree, fields.gatedSha),
    appStartStep: appStartStep(profile, fields.worktree),
    taskFile,
    briefCommands: bullets(helpers.map((r) => `\`node ${path.join(root, 'bin', 'brief.mjs')} ${r} ${taskFile}\``)),
    verification: bullets(profile.verification ?? []),
    repoRules: (profile.developerRules ?? []).join('\n'),
    unitOrder: helpers.join(', then '),
    acceptRule: helpers.includes('tester') ? 'a gate PASS from the tester and a PASS from the reviewer' : 'a PASS from the reviewer; the orchestrator runs the gate',
    escalations: bullets(ESCALATIONS),
  };
}

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseTask } from './brief.mjs';
import { renderTemplate } from './template.mjs';
import { auditReport } from './diff-audit.mjs';

export const GATE_USAGE = 'usage: gate.mjs <worktree> [--task <task-file> [--app-url <url>]]';
const MAX_SUMMARY_LINES = 15;
const STEP_TIMEOUT_MS = 15 * 60 * 1000;

// --app-url only makes sense alongside --task (it overrides the profile's appUrl for the
// fidelity steps --task turns on), and a value new URL() can't parse would otherwise reach
// the fidelity step and fail there with a confusing fetch error instead of a usage error here.
export function parseGateArgs(argv) {
  const [worktree, taskFlag, taskFile, appUrlFlag, appUrl, ...rest] = argv;
  if (!worktree || worktree.startsWith('--')) throw new Error(GATE_USAGE);
  if (taskFlag === undefined) return { worktree: path.resolve(worktree), taskFile: null, appUrl: null };
  if (taskFlag !== '--task' || !taskFile) throw new Error(GATE_USAGE);
  if (appUrlFlag === undefined) {
    if (rest.length) throw new Error(GATE_USAGE);
    return { worktree: path.resolve(worktree), taskFile: path.resolve(taskFile), appUrl: null };
  }
  if (appUrlFlag !== '--app-url' || !appUrl || rest.length) throw new Error(GATE_USAGE);
  try {
    new URL(appUrl);
  } catch (cause) {
    throw new Error(GATE_USAGE, { cause });
  }
  return { worktree: path.resolve(worktree), taskFile: path.resolve(taskFile), appUrl };
}

export function runCommand(cmd, cwd, timeoutMs = STEP_TIMEOUT_MS, env = process.env) {
  const result = spawnSync(cmd[0], cmd.slice(1), { cwd, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs });
  if (result.error?.code === 'ETIMEDOUT') {
    const minutes = (timeoutMs / 60000).toFixed(2);
    return { ok: false, output: `timed out after ${minutes} min\n${result.stdout ?? ''}${result.stderr ?? ''}` };
  }
  if (result.error) return { ok: false, output: `${cmd[0]}: ${result.error.message}` };
  return { ok: result.status === 0, output: `${result.stdout}${result.stderr}`, stderr: result.stderr };
}

function auditStep(worktree, profile) {
  const { blocking, text } = auditReport(worktree, profile);
  return { ok: blocking.length === 0, output: text };
}

// CI runs the toolchain go.mod pins; a newer local Go counts coverage and lints differently.
function goModEnv(worktree) {
  const goMod = readFileSync(path.join(worktree, 'go.mod'), 'utf8');
  const toolchain = goMod.match(/^toolchain (go\S+)$/m)?.[1];
  if (!toolchain) throw new Error(`${worktree}/go.mod has no toolchain line to pin the gate to`);
  return { ...process.env, GOTOOLCHAIN: toolchain };
}

const NO_STATES = 'task names no design states: list them under `states:` (CLAUDE.md stage 1, capture) or declare `noStates: <reason>`';

function fidelitySteps(profile, taskFile, worktree, designScript, appUrl) {
  if (!profile.design || !taskFile) return [];
  // Data classification: the task file's deviation lines can quote app text (a dump key), which
  // may be PHI; only the states list is extracted here, so nothing beyond state ids flows out of this step.
  // Import reuse (not a states list straight off the CLI) because the task file is also how the
  // state's deviations reach `design.mjs fidelity`.
  const { states = [], noStates } = parseTask(readFileSync(taskFile, 'utf8')).fields;
  // Zero states would otherwise be a vacuous pass.
  if (!states.length && !noStates) return [{ name: 'fidelity:states', run: () => ({ ok: false, output: NO_STATES }) }];
  const appUrlArgs = appUrl ? ['--app-url', appUrl] : [];
  return states.map((state) => ({
    name: `fidelity:${state}`,
    run: () => runCommand([process.execPath, designScript, 'fidelity', taskFile, state, ...appUrlArgs], worktree),
  }));
}

export function gateSteps({ worktree, profile, taskFile, appUrl, designScript }) {
  const vars = { baseRef: `origin/${profile.baseBranch}` };
  return [
    { name: 'diff-audit', run: () => auditStep(worktree, profile) },
    ...profile.gates.map((g) => ({ name: g.name, run: () => runCommand(g.cmd.map((arg) => renderTemplate(arg, vars)), worktree, STEP_TIMEOUT_MS, profile.goToolchain ? goModEnv(worktree) : process.env) })),
    ...fidelitySteps(profile, taskFile, worktree, designScript, appUrl),
  ];
}

// A command step carries stdout/stderr separately so a banner on stdout (eg. "> pkg@x check")
// doesn't win over the actual error; a thrown step has only a message, so that's the fallback.
function failureDetail(result) {
  const stderrLine = (result.stderr ?? '').split('\n').find((l) => l.trim());
  if (stderrLine) return stderrLine.trim();
  const outputLine = result.output.split('\n').find((l) => l.trim());
  return outputLine ? outputLine.trim() : '(no output)';
}

export function summarize(results, logDir) {
  const lines = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'} ${r.name}`);
  for (const r of results.filter((x) => !x.ok)) {
    lines.push(`  ${r.name}: ${failureDetail(r).slice(0, 160)} (log: ${r.log})`);
  }
  if (lines.length <= MAX_SUMMARY_LINES) return lines.join('\n');
  const kept = lines.slice(0, MAX_SUMMARY_LINES - 1);
  kept.push(`… +${lines.length - kept.length} more; logs: ${logDir}`);
  return kept.join('\n');
}

export function runGate(steps, logDir) {
  // Stale files from a previous run would otherwise sit next to this run's and look current.
  rmSync(logDir, { recursive: true, force: true });
  mkdirSync(logDir, { recursive: true });
  const results = steps.map((step, index) => {
    let result;
    let logContent;
    try {
      result = step.run();
      logContent = result.output;
    } catch (error) {
      result = { ok: false, output: error.message };
      logContent = error.stack;
    }
    // Index-prefixed so two step names that sanitize the same way (eg. "pixel:a/b" and
    // "pixel:a_b") still get distinct files instead of one overwriting the other.
    const log = path.join(logDir, `${index}-${step.name.replace(/[^\w.-]/g, '_')}.log`);
    writeFileSync(log, logContent);
    return { name: step.name, ...result, log };
  });
  return { ok: results.every((r) => r.ok), summary: summarize(results, logDir) };
}

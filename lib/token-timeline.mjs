import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseLines, parts, readMeta } from './token-usage.mjs';

// A silence this long with nothing in flight is unexplained wall time (retry back-off, rate-limit wait or a stall), not bookkeeping.
const GAP_MS = 5000;
const BUCKETS = ['model', 'tool', 'hook', 'retry', 'gap', 'other'];
const ms = (entry) => Date.parse(entry.timestamp);
const isPrompt = (entry) => entry.type === 'user' && !parts(entry).some((p) => p.type === 'tool_result');

export function splitTurns(entries) {
  const turns = [];
  let current = null;
  for (const entry of entries) {
    if (isPrompt(entry) && (!current || current.some((e) => e.type === 'api-request'))) turns.push((current = []));
    current?.push(entry);
  }
  return turns;
}

// Each request ends at its last streamed assistant line; an error reply carries no requestRef, so it closes the latest request.
function requestEnds(entries) {
  const ends = new Map();
  let latest = null;
  for (const e of entries) {
    if (e.type === 'api-request') latest = e.id;
    if (e.type === 'assistant') ends.set(e.requestRef ?? latest, { at: ms(e), error: Boolean(e.isApiErrorMessage) });
  }
  return ends;
}

function hookDurations(entries, toolIds) {
  let onTools = 0;
  let elsewhere = 0;
  for (const e of entries) {
    const a = e.attachment;
    if (a && /hook/.test(a.type) && Number.isFinite(a.durationMs)) {
      if (toolIds.has(a.toolUseID)) onTools += a.durationMs;
      else elsewhere += a.durationMs;
    }
    if (e.subtype === 'stop_hook_summary') elsewhere += (e.hookInfos ?? []).reduce((n, h) => n + (h.durationMs ?? 0), 0);
  }
  return { onTools, elsewhere };
}

function carve(split, amount, from) {
  for (const bucket of from) {
    const take = Math.min(split[bucket], amount);
    split[bucket] -= take;
    split.hook += take;
    amount -= take;
  }
}

// Charges each interval to what was in flight: an open request (retry if it errors or gets no reply), the wait after an error,
// open tool calls, else idle. A prompt that sat unanswered is idle time, so the turn starts at the prompt its first request answers.
export function turnBreakdown(turn) {
  const sorted = turn.filter((e) => e.timestamp).sort((a, b) => ms(a) - ms(b));
  const firstRequest = sorted.find((e) => e.type === 'api-request');
  const prompt = sorted.filter((e) => isPrompt(e) && (!firstRequest || ms(e) <= ms(firstRequest))).at(-1) ?? sorted[0];
  const entries = sorted.filter((e) => ms(e) >= ms(prompt));
  const closing = entries.filter((e) => e.type === 'assistant' || e.subtype === 'stop_hook_summary');
  const start = ms(prompt);
  const end = closing.length ? ms(closing.at(-1)) : start;
  const queued = sorted.filter((e) => e.attachment?.type === 'queued_command').map(ms);
  const toolStarts = new Map();
  let slowestTool = null;
  const ends = requestEnds(entries);
  const split = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  const tools = new Set();
  const open = new Set();
  const errors = [];
  let request = null;
  let retryWait = false;
  for (const [i, e] of entries.entries()) {
    const t = ms(e);
    if (t > end) break;
    if (e.type === 'api-request') {
      request = e.id;
      retryWait = false;
    }
    if (e.type === 'assistant' && ends.get(request)?.at <= t) {
      if (e.isApiErrorMessage) {
        errors.push(e.apiErrorStatus ?? 'error');
        retryWait = true;
      }
      request = null;
    }
    if (e.subtype === 'api_error') retryWait = true;
    for (const p of parts(e)) {
      if (p.type === 'tool_use') {
        open.add(p.id);
        tools.add(p.id);
        toolStarts.set(p.id, { name: p.name, at: t });
      }
      if (p.type === 'tool_result' && toolStarts.has(p.tool_use_id)) {
        open.delete(p.tool_use_id);
        const { name, at } = toolStarts.get(p.tool_use_id);
        if (!slowestTool || t - at > slowestTool.ms) slowestTool = { name, ms: t - at };
      }
    }
    const dt = Math.min(entries[i + 1] ? ms(entries[i + 1]) : end, end) - t;
    if (dt <= 0) continue;
    if (request) split[ends.get(request)?.error ?? true ? 'retry' : 'model'] += dt;
    else if (retryWait) split.retry += dt;
    else if (open.size) split.tool += dt;
    else split[dt > GAP_MS ? 'gap' : 'other'] += dt;
  }
  const hooks = hookDurations(entries, tools);
  carve(split, hooks.onTools, ['tool']);
  carve(split, hooks.elsewhere, ['other', 'gap']);
  return { start: prompt?.timestamp, origin: prompt?.origin?.kind ?? (prompt?.isMeta ? 'meta' : 'human'), end, queuedAt: queued.length ? Math.min(...queued) : null, wall: end - start, ...split, requests: ends.size, tools: tools.size, errors, slowestTool };
}

export function dominant(b) {
  return BUCKETS.reduce((best, k) => (b[k] > b[best] ? k : best), 'model');
}

export function sumBreakdowns(list) {
  return Object.fromEntries(['wall', ...BUCKETS, 'requests', 'tools'].map((k) => [k, list.reduce((n, b) => n + b[k], 0)]).concat([['errors', list.flatMap((b) => b.errors)]]));
}

function agentCalls(turn) {
  const calls = new Map();
  for (const e of turn) for (const p of parts(e)) if (p.type === 'tool_use' && p.name === 'Agent') calls.set(p.id, null);
  for (const e of turn) {
    const result = parts(e).find((p) => p.type === 'tool_result' && calls.has(p.tool_use_id));
    if (result && e.toolUseResult?.agentId) calls.set(result.tool_use_id, { agentId: e.toolUseResult.agentId, background: Boolean(e.toolUseResult.isAsync) });
  }
  return [...calls.values()].filter(Boolean);
}

function readTranscript(file) {
  try {
    return parseLines(readFileSync(file, 'utf8')).entries;
  } catch (err) {
    throw new Error(`cannot read transcript ${file}`, { cause: err });
  }
}

// Only timings, counts, tool names and agent types leave this function; message content is never returned.
function subagentBreakdown(subDir, { agentId, background }) {
  const file = path.join(subDir, `agent-${agentId}.jsonl`);
  if (!existsSync(file)) return { agentId, background, type: 'missing transcript' };
  const type = readMeta(file.replace(/\.jsonl$/, '.meta.json')).agentType ?? 'unknown';
  return { agentId, background, type, ...sumBreakdowns(splitTurns(readTranscript(file)).map(turnBreakdown)) };
}

export function sessionTimeline(dir, sessionId) {
  const file = path.join(dir, `${sessionId}.jsonl`);
  if (!existsSync(file)) throw new Error(`no session ${sessionId} in ${dir}`);
  const subDir = path.join(dir, sessionId, 'subagents');
  let previousEnd = 0;
  return splitTurns(readTranscript(file)).map((turn) => {
    const b = turnBreakdown(turn);
    // A prompt queued while the session was busy only starts waiting on its own once the previous turn ends.
    const queuedWait = b.queuedAt === null ? 0 : Math.max(0, Date.parse(b.start) - Math.max(b.queuedAt, previousEnd));
    previousEnd = b.end;
    return { ...b, queuedWait, agents: agentCalls(turn).map((call) => subagentBreakdown(subDir, call)) };
  });
}

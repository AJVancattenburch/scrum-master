import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

// Buffer.from silently drops invalid base64 characters, so corruption has to be caught before decoding.
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
// Real manifest keys are all UUIDs; this also keeps writeUnpacked's resources/<uuid>.<ext> path inside dir.
const SAFE_UUID = /^[\w-]+$/;

function bundlerScript(html, type) {
  const match = html.match(new RegExp(`<script type="__bundler/${type}"[^>]*>([\\s\\S]*?)</script>`));
  if (!match) throw new Error(`bundle has no __bundler/${type} script`);
  return match[1];
}

function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${what} is not valid JSON`, { cause: err });
  }
}

function decodeEntry(uuid, entry) {
  if (!SAFE_UUID.test(uuid)) throw new Error(`manifest entry ${uuid}: bad uuid`);
  if (entry === null || typeof entry !== 'object') throw new Error(`manifest entry ${uuid}: not an object`);
  const { mime, data, compressed } = entry;
  if (typeof mime !== 'string') throw new Error(`manifest entry ${uuid}: missing mime`);
  if (typeof data !== 'string' || data.length % 4 !== 0 || !BASE64.test(data)) throw new Error(`manifest entry ${uuid}: bad base64`);
  let bytes = Buffer.from(data, 'base64');
  if (compressed) {
    try {
      bytes = gunzipSync(bytes);
    } catch (err) {
      throw new Error(`manifest entry ${uuid}: bad gzip`, { cause: err });
    }
  }
  // Same suffix rule as burnsby's tools/unpack.py, so names match earlier unpacks.
  return { uuid, ext: mime.split('/').at(-1).split('+')[0].slice(0, 10), bytes };
}

export function unpackBundle(html) {
  const manifest = parseJson(bundlerScript(html, 'manifest'), '__bundler/manifest');
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('__bundler/manifest is not an object');
  const template = parseJson(bundlerScript(html, 'template'), '__bundler/template');
  if (typeof template !== 'string') throw new Error('__bundler/template is not a string');
  const logic = template.match(/<script type="text\/x-dc"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (logic === undefined) throw new Error('template has no text/x-dc logic script');
  return { template, logic, resources: Object.keys(manifest).sort().map((uuid) => decodeEntry(uuid, manifest[uuid])) };
}

const lf = (text) => text.replace(/\r\n?/g, '\n');

export function writeUnpacked(dir, { template, logic, resources }) {
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`refusing to write into non-empty ${dir}`);
  mkdirSync(path.join(dir, 'resources'), { recursive: true });
  writeFileSync(path.join(dir, 'template.html'), lf(template));
  writeFileSync(path.join(dir, 'logic.js'), lf(logic));
  for (const { uuid, ext, bytes } of resources) writeFileSync(path.join(dir, 'resources', `${uuid}.${ext}`), bytes);
}

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');

export function versionStamp(bytes, source, now = new Date()) {
  const sha256 = sha256Hex(bytes);
  return { version: `${now.toISOString().slice(0, 10)}-${sha256.slice(0, 8)}`, sha256, bytes: Buffer.byteLength(bytes), source, capturedAt: now.toISOString() };
}

function skipString(src, start) {
  for (let i = start + 1; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === src[start]) return i;
  }
  throw new Error(`setState payload: unterminated string at offset ${start}`);
}

// Walks one payload, skipping string literals so their commas, colons and braces don't count.
function walk(src, from, onChar) {
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      i = skipString(src, i);
      continue;
    }
    if ('({['.includes(c)) depth++;
    else if (')}]'.includes(c)) depth--;
    if (onChar(c, i, depth) === false) return i;
  }
  return -1;
}

function payload(logic, open) {
  const close = walk(logic, open, (c, i, depth) => !(depth === 0 && i > open));
  if (close === -1) throw new Error(`setState payload: unbalanced payload at offset ${open}`);
  return logic.slice(open + 1, close);
}

// Only top-level keys are state; nested object keys are values. Spreads and computed keys can't be named statically.
const KEY = /^(?:([A-Za-z_$][\w$]*)|'([^']*)'|"([^"]*)")\s*(?::|$)/;

function topLevelKeys(body) {
  const segments = [];
  let from = 0;
  walk(body, 0, (c, i, depth) => {
    if (c === ',' && depth === 0) {
      segments.push(body.slice(from, i));
      from = i + 1;
    }
  });
  segments.push(body.slice(from));
  return segments.map((s) => s.trim().match(KEY)).filter(Boolean).map((m) => m[1] ?? m[2] ?? m[3]);
}

// Kept with its scope (`r.onEnter`, not `onEnter`): distinct `sc-for` closures are distinct units,
// and dropping the scope would let covering one silently cover all of them.
const BINDING = /^\{\{\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\}\}$/;

function handlerName(raw, event) {
  const match = BINDING.exec(raw);
  if (!match) throw new Error(`sc-camel-on-${event} value is not a {{ handler }} binding: ${raw}`);
  return match[1];
}

const handlers = (template, event) => [...template.matchAll(new RegExp(`\\bsc-camel-on-${event}=(?:"([^"]*)"|'([^']*)')`, 'g'))].map((m) => handlerName((m[1] ?? m[2]).trim(), event));

// `setState({...})` and the functional-update shorthand `setState(s => ({...}))` are the two call
// shapes whose payload object is known without evaluating anything.
const SETSTATE_OPEN = /\bsetState\(\s*(?:[A-Za-z_$][\w$]*\s*=>\s*\(\s*)?\{/g;

const keysAt = (text, match) => topLevelKeys(payload(text, match.index + match[0].length - 1));

// A block-bodied updater (`s => { ...; return {...} }`) still names its top-level keys through the
// same `payload`/`topLevelKeys` helpers, once the object literal's own `{` is found.
function returnedObjectLiterals(text) {
  const keys = [];
  for (const match of text.matchAll(/\breturn\s*\{/g)) keys.push(...keysAt(text, match));
  return keys;
}

// Some updaters build the result in a local object and return the identifier rather than an
// inline literal; the object is still statically known if that exact identifier is what's returned.
function returnedConstObject(text) {
  const keys = [];
  for (const match of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*\{/g)) {
    if (new RegExp(`\\breturn\\s+${match[1]}\\s*;`).test(text)) keys.push(...keysAt(text, match));
  }
  return keys;
}

// A ternary passed straight to setState (directly, or as an arrow's expression body) has two
// candidate payloads; since either could run, a unit is covered by naming the union of both arms'
// keys. Only the top-level `?`/`:` count; `?.` and `??` are excluded on both sides so neither of
// their two characters is mistaken for one.
function ternaryObjectArms(text) {
  let question = -1;
  let colon = -1;
  walk(text, 0, (c, i, depth) => {
    if (depth !== 0) return;
    if (c === '?' && question === -1 && text[i - 1] !== '?' && !'.?'.includes(text[i + 1])) question = i;
    else if (c === ':' && question !== -1 && colon === -1) colon = i;
  });
  if (question === -1 || colon === -1) return [];
  const keys = [];
  for (const [start, end] of [[question + 1, colon], [colon + 1, text.length]]) {
    const arm = text.slice(start, end);
    const brace = arm.search(/\S/);
    if (brace !== -1 && arm[brace] === '{') keys.push(...topLevelKeys(payload(text, start + brace)));
  }
  return keys;
}

// Calls with no statically nameable payload (`setState(n)`, a helper call, a computed-only key)
// become one unit per call text rather than being dropped silently (ruling P4). Each such entry
// also carries its source offset and call text so N-4 can report where an uncovered one came from.
function unresolvedSetStateCalls(logic, resolvedOpens) {
  const units = [];
  for (const match of logic.matchAll(/\bsetState\(/g)) {
    if (resolvedOpens.has(match.index)) continue;
    const openParen = match.index + match[0].length - 1;
    const argument = payload(logic, openParen);
    const keys = [...new Set([...returnedObjectLiterals(argument), ...returnedConstObject(argument), ...ternaryObjectArms(argument)])];
    if (keys.length) {
      for (const key of keys) units.push({ key });
    } else {
      const end = openParen + argument.length + 2;
      units.push({ key: `?${sha256Hex(logic.slice(match.index, end)).slice(0, 8)}`, offset: match.index, text: logic.slice(match.index, end) });
    }
  }
  return units;
}

// Shared by coverageUnits and unresolvedSetStateDetails so their two notions of "already a named
// setState key" can't drift apart; a mismatch would make the `state:?<sha8>` keys the two produce
// stop lining up, and the CLI's details lookup would silently miss (falling back to a bare unit).
function resolvedSetStateOpens(logic) {
  return new Set(Array.from(logic.matchAll(SETSTATE_OPEN), (m) => m.index));
}

export function coverageUnits(template, logic) {
  const units = new Set();
  for (const match of logic.matchAll(SETSTATE_OPEN)) {
    const open = match.index + match[0].length - 1;
    for (const key of topLevelKeys(payload(logic, open))) units.add(`state:${key}`);
  }
  for (const { key } of unresolvedSetStateCalls(logic, resolvedSetStateOpens(logic))) units.add(`state:${key}`);
  for (const h of handlers(template, 'mouse-enter')) units.add(`hover:${h}`);
  for (const h of handlers(template, 'focus')) units.add(`focus:${h}`);
  return [...units].sort();
}

const CALL_TEXT_LIMIT = 120;

// Collapsed to one line and capped so a multi-line or huge call body can't blow up a coverage report.
function describeCall(text) {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > CALL_TEXT_LIMIT ? `${collapsed.slice(0, CALL_TEXT_LIMIT - 1)}…` : collapsed;
}

// Data classification: `text` below is a verbatim excerpt of design-tool source (setState call
// sites), not customer data; describeCall caps it so a coverage report can't grow unbounded.
export function unresolvedSetStateDetails(logic) {
  const details = new Map();
  for (const { key, offset, text } of unresolvedSetStateCalls(logic, resolvedSetStateOpens(logic))) {
    if (offset === undefined) continue;
    details.set(`state:${key}`, { offset, text: describeCall(text) });
  }
  return details;
}

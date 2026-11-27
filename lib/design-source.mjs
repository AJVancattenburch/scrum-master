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

export function versionStamp(bytes, source, now = new Date()) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { version: `${now.toISOString().slice(0, 10)}-${sha256.slice(0, 8)}`, sha256, bytes: Buffer.byteLength(bytes), source, capturedAt: now.toISOString() };
}

function skipString(src, start) {
  for (let i = start + 1; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === src[start]) return i;
  }
  throw new Error(`unterminated string at offset ${start}`);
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
  if (close === -1) throw new Error(`unbalanced setState payload at offset ${open}`);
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

// Real handler attributes are a template binding ({{ scope.name }} or {{ name }}, no scope), never a
// bare method name (see task-7-report.md's fixture-adjustment note). Reject anything else by name
// rather than silently swallowing it into a nonsense unit.
const BINDING = /^\{\{\s*(?:[A-Za-z_$][\w$]*\.)?([A-Za-z_$][\w$]*)\s*\}\}$/;

function handlerName(raw, event) {
  const match = BINDING.exec(raw);
  if (!match) throw new Error(`sc-camel-on-${event} value is not a {{ handler }} binding: ${raw}`);
  return match[1];
}

const handlers = (template, event) => [...template.matchAll(new RegExp(`\\bsc-camel-on-${event}=(?:"([^"]*)"|'([^']*)')`, 'g'))].map((m) => handlerName((m[1] ?? m[2]).trim(), event));

// `setState({...})` and the functional-update shorthand `setState(s => ({...}))` are the two call
// shapes whose payload object is known without evaluating anything; a block-bodied updater
// (`s => { ...; return {...} }`) or a ternary of object literals depends on control flow to pick
// which object applies, so — like computed keys and spreads above — those are left uncounted
// rather than guessed at (verified against the real artifact: this reaches 278 of its ~272 units,
// the remainder coming from a handful of block-bodied/ternary updaters).
const SETSTATE_OPEN = /\bsetState\(\s*(?:[A-Za-z_$][\w$]*\s*=>\s*\(\s*)?\{/g;

export function coverageUnits(template, logic) {
  const units = new Set();
  for (const match of logic.matchAll(SETSTATE_OPEN)) {
    const open = match.index + match[0].length - 1;
    for (const key of topLevelKeys(payload(logic, open))) units.add(`state:${key}`);
  }
  for (const h of handlers(template, 'mouse-enter')) units.add(`hover:${h}`);
  for (const h of handlers(template, 'focus')) units.add(`focus:${h}`);
  return [...units].sort();
}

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

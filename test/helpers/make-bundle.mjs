import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const TEMPLATE = readFileSync(new URL('../fixtures/design/template.html', import.meta.url), 'utf8');
// Probed artifacts/monitiv/source.html: real bundles escape the slash in "</" as a JSON \u00-style
// unicode escape, not a bare backslash-slash. Either decodes the same via JSON.parse, but this keeps
// fixtures byte-shaped like production. Without some escape, the template's own closing script tag
// would end the outer bundler/template tag early.
const payload = (value) => JSON.stringify(value).replaceAll('</', '<\\u002F');
const script = (type, value) => (value === null ? '' : `<script type="__bundler/${type}">${payload(value)}</script>`);

export function defaultManifest() {
  return {
    'bbbb-2': { mime: 'text/css', compressed: false, data: Buffer.from('.a{color:red}\n').toString('base64') },
    'aaaa-1': { mime: 'image/svg+xml', compressed: true, data: gzipSync(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')).toString('base64') },
  };
}

export function makeBundle({ template = TEMPLATE, manifest = defaultManifest() } = {}) {
  return `<!DOCTYPE html><html><head>${script('manifest', manifest)}${script('template', template)}</head><body></body></html>`;
}

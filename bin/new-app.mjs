#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SCRIPT_ROOT, configRoot } from '../lib/app.mjs';
import { flag, printError, usage } from '../lib/cli.mjs';
import { renderTemplate } from '../lib/template.mjs';

const USAGE = 'usage: new-app.mjs <name> --prefix <APP>  (name: lowercase kebab-case; APP: uppercase letters and digits)';
const TEMPLATE_FILES = ['app.json', 'CLAUDE.md'];

const [name, ...args] = process.argv.slice(2);
const prefix = flag(args, '--prefix', USAGE);
if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name ?? '') || !/^[A-Z][A-Z0-9]*$/.test(prefix ?? '')) usage(USAGE);

const vars = { name, idPrefix: `${prefix}-` };
const files = TEMPLATE_FILES.map((file) => [file, renderTemplate(readFileSync(path.join(SCRIPT_ROOT, 'apps', '_template', file), 'utf8'), vars)]);
const appDir = path.join(configRoot(), 'apps', name);
try {
  mkdirSync(path.dirname(appDir), { recursive: true });
  mkdirSync(appDir);
} catch (err) {
  if (err.code !== 'EEXIST') throw err;
  printError(new Error(`app "${name}" already exists at ${appDir}; nothing written`));
  process.exit(1);
}
for (const [file, text] of files) writeFileSync(path.join(appDir, file), text);
console.log(appDir);

#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AppError, resolveApp } from '../lib/app.mjs';
import { BoardError, addItem, listLines, loadBoard, moveTask, saveBoard, updateItem } from '../lib/board-store.mjs';
import { flag, printError } from '../lib/cli.mjs';
import { runDataAudit } from '../lib/data-needs-audit.mjs';
import { primaryCheckoutRoot } from '../lib/git.mjs';

const root = primaryCheckoutRoot();

const USAGE = 'usage: board.mjs add <list> k=v… | set <id> k=v… | move <id> <index> | list [list] [--open] | data-audit [--gateway <path>] [--camp <path>]; any command takes --app <name>';

function parsePairs(pairs) {
  return Object.fromEntries(pairs.map((pair) => {
    const at = pair.indexOf('=');
    if (at < 1) throw new BoardError(`expected key=value, got "${pair}"`);
    return [pair.slice(0, at), pair.slice(at + 1)];
  }));
}

function withoutFlag(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? args : [...args.slice(0, i), ...args.slice(i + 2)];
}

async function mutate(app, change) {
  const board = loadBoard(app.boardPath);
  const result = change(board);
  await saveBoard(app.boardPath, board);
  return result;
}

const commands = {
  add: async (app, list, ...pairs) => console.log((await mutate(app, (board) => addItem(board, list, parsePairs(pairs), app.repos, app.idPrefix))).id),
  set: (app, id, ...pairs) => mutate(app, (board) => updateItem(board, id, parsePairs(pairs), app.repos)),
  move: (app, id, index) => mutate(app, (board) => moveTask(board, id, Number(index))),
  list: (app, ...args) => {
    const [list] = args.filter((arg) => arg !== '--open');
    for (const line of listLines(loadBoard(app.boardPath), list, args.includes('--open'))) console.log(line);
  },
  'data-audit': async (app, ...args) => {
    if (args.includes('--snowflake')) throw new BoardError('--snowflake: Tier B is deferred (spec 9); run Tier A only');
    const gatewayRoot = path.resolve(flag(args, '--gateway', USAGE) ?? path.resolve(root, '../monitiv-gateway'));
    const campRoot = path.resolve(flag(args, '--camp', USAGE) ?? path.resolve(root, '../wagon-circle'));
    const date = new Date().toISOString().slice(0, 10);
    const board = loadBoard(app.boardPath);
    let report;
    try {
      report = await runDataAudit({ board, gatewayRoot, campRoot, date });
    } catch (err) {
      printError(err);
      process.exit(1);
    }
    const out = path.join(process.env.AUDIT_DIR ?? app.ticketsDir, `data-needs-audit-${date}.md`);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, report);
    console.log(out);
  },
};

const [command, ...args] = process.argv.slice(2);
if (!Object.hasOwn(commands, command)) {
  console.error(USAGE);
  process.exit(1);
}
const appName = flag(args, '--app', USAGE);
try {
  await commands[command](resolveApp(appName), ...withoutFlag(args, '--app'));
} catch (err) {
  if (!(err instanceof BoardError || err instanceof AppError)) throw err;
  console.error(err.message);
  process.exit(1);
}

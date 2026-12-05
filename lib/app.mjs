import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { primaryCheckoutRoot } from './git.mjs';
import { readJson } from './read-json.mjs';
import { loadProfiles } from './repo-profile.mjs';

const SCRIPT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export class AppError extends Error {}

export function listApps(configRoot) {
  const dir = path.join(configRoot, 'apps');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && existsSync(path.join(dir, entry.name, 'app.json')))
    .map((entry) => entry.name)
    .sort();
}

function pickApp(name, apps) {
  if (name && !apps.includes(name)) throw new AppError(`unknown app "${name}"; known: ${apps.join(', ') || 'none'}`);
  if (!name && apps.length > 1) throw new AppError(`several apps (${apps.join(', ')}); pass --app <name>`);
  return name ?? apps[0];
}

function loadApp(file, profiles) {
  const config = readJson(file);
  if (typeof config?.repos !== 'object' || config.repos === null) throw new AppError(`${file}: "repos" must map board repo values to config/repos.json keys`);
  const unknown = Object.values(config.repos).filter((key) => !Object.hasOwn(profiles, key));
  if (unknown.length) throw new AppError(`${file}: ${unknown.join(', ')} not in config/repos.json; known: ${Object.keys(profiles).join(', ')}`);
  return config;
}

function repoEnum(repos) {
  const keys = Object.keys(repos);
  return keys.length > 1 ? [...keys, 'both'] : keys;
}

// app.json is tracked config, read from this checkout; board.json and the rest of an app's state are
// gitignored, so they live in the primary checkout. An app counts as migrated once its board.json
// exists there; until then every path stays on the legacy root.
export function resolveApp(name, {
  configRoot = process.env.SCRUM_MASTER_ROOT ?? SCRIPT_ROOT,
  stateRoot = process.env.SCRUM_MASTER_ROOT ?? primaryCheckoutRoot(),
} = {}) {
  const app = pickApp(name, listApps(configRoot));
  const config = app && loadApp(path.join(configRoot, 'apps', app, 'app.json'), loadProfiles());
  const appDir = app && path.join(stateRoot, 'apps', app);
  const stateDir = app && existsSync(path.join(appDir, 'board.json')) ? appDir : stateRoot;
  return {
    name: app,
    stateDir,
    boardPath: process.env.BOARD_PATH ?? path.join(stateDir, 'board.json'),
    ticketsDir: path.join(stateDir, 'tickets'),
    design: config?.design,
    repos: config && repoEnum(config.repos),
  };
}

export function withAppDesign(profile, app) {
  if (!profile.design) return profile;
  return { ...profile, design: path.resolve(app.stateDir, app.design ?? profile.design) };
}

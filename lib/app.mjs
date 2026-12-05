import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { primaryCheckoutRoot } from './git.mjs';
import { readJson } from './read-json.mjs';
import { loadProfiles } from './repo-profile.mjs';

export const SCRIPT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
// The legacy root (no app resolved) keeps the values that were hardcoded before app.json carried them.
const LEGACY = {
  ports: { first: 5190, reserved: [5174, 8080] },
  approvedBy: String.raw`camp [A-Z]+-\d+|Brookie \(PM\), relayed by user, \d{4}-\d{2}-\d{2}`,
  idPrefix: '',
};

export const configRoot = () => process.env.SCRUM_MASTER_ROOT ?? SCRIPT_ROOT;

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

// app.json is tracked, so it is read from this checkout; app state is gitignored and lives in the primary
// checkout. Until apps/<app>/board.json exists there (migration), every path stays on the legacy root.
export function resolveApp(name, {
  configRoot: root = configRoot(),
  stateRoot = process.env.SCRUM_MASTER_ROOT ?? primaryCheckoutRoot(),
} = {}) {
  const app = pickApp(name, listApps(root));
  const config = app && loadApp(path.join(root, 'apps', app, 'app.json'), loadProfiles());
  const appDir = app && path.join(stateRoot, 'apps', app);
  const stateDir = app && existsSync(path.join(appDir, 'board.json')) ? appDir : stateRoot;
  return {
    name: app,
    stateDir,
    boardPath: process.env.BOARD_PATH ?? path.join(stateDir, 'board.json'),
    ticketsDir: path.join(stateDir, 'tickets'),
    design: config?.design,
    repos: config && repoEnum(config.repos),
    ports: config?.ports ?? LEGACY.ports,
    approvedBy: config ? config.approvedBy : LEGACY.approvedBy,
    idPrefix: config?.idPrefix ?? LEGACY.idPrefix,
  };
}

export function withAppDesign(profile, app) {
  if (!profile.design) return profile;
  return { ...profile, design: path.resolve(app.stateDir, app.design ?? profile.design) };
}

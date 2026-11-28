import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { chromium } from 'playwright';
import { readJson } from './read-json.mjs';
import { PROPS } from './style-diff.mjs';

const DEFAULTS = { viewports: [{ width: 1440, height: 900 }, { width: 390, height: 844 }], threshold: 0.001, hide: [], remove: [], navigate: [] };

// Shared marker (I-2) so `fidelity` can classify "the app never reached this state" by a stable
// field instead of a message prefix, which a wording tweak here would otherwise silently break.
function unreachable(message, cause) {
  const err = new Error(message, { cause });
  err.code = 'EUNREACHABLE';
  return err;
}

function sized(png) {
  const { width, height } = PNG.sync.read(png);
  return { png, width, height };
}

export function comparePngs(bufA, bufB, { threshold }) {
  const a = PNG.sync.read(bufA);
  const b = PNG.sync.read(bufB);
  if (a.width !== b.width || a.height !== b.height) throw new Error(`size mismatch ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  const diff = new PNG({ width: a.width, height: a.height });
  const mismatched = pixelmatch(a.data, b.data, diff.data, a.width, a.height, { threshold: 0.1 });
  const ratio = mismatched / (a.width * a.height);
  return { mismatched, ratio, pass: ratio <= threshold, diffPng: PNG.sync.write(diff) };
}

async function largestIframe(page) {
  let largest = null;
  let largestArea = 0;
  for (const frame of await page.locator('iframe').all()) {
    const box = await frame.boundingBox();
    const area = box ? box.width * box.height : 0;
    if (area > largestArea) [largest, largestArea] = [frame, area];
  }
  return largest;
}

// The artifact may render inside an iframe, so the mask goes into every frame.
async function hideSelectors(page, hide, remove) {
  if (!hide.length && !remove.length) return;
  const rules = [];
  if (hide.length) rules.push(`${hide.join(',')}{visibility:hidden !important}`);
  if (remove.length) rules.push(`${remove.join(',')}{display:none !important}`);
  const content = rules.join('');
  for (const frame of page.frames()) await frame.addStyleTag({ content });
}

// Steps and locators must run inside the artifact's iframe when there is one.
async function openScope(page, url, viewport) {
  if (viewport) await page.setViewportSize(viewport);
  await page.goto(url, { waitUntil: 'networkidle' });
  const frame = await largestIframe(page);
  return { frame, scope: frame ? frame.contentFrame() : page };
}

// Prototypes keep their route in memory, so non-default pages are reached by clicking through.
export async function captureArtifact(page, url, { hide = [], remove = [], navigate = [] } = {}) {
  const { frame, scope } = await openScope(page, url);
  for (const selector of navigate) await scope.locator(selector).first().click();
  await hideSelectors(page, hide, remove);
  return sized(await (frame ?? page).screenshot());
}

export async function captureLocal(page, url, { width, height }, { hide = [], remove = [] } = {}) {
  await page.setViewportSize({ width, height });
  await page.goto(url, { waitUntil: 'networkidle' });
  await hideSelectors(page, hide, remove);
  return page.screenshot();
}

async function artifactOrBaseline(page, link, viewport, baselinePath, steps) {
  await page.setViewportSize(viewport);
  let artifact;
  try {
    artifact = await captureArtifact(page, link, steps);
  } catch (err) {
    if (!existsSync(baselinePath)) throw new Error(`artifact unreachable and no baseline: ${link}`, { cause: err });
    return { ...sized(await readFile(baselinePath)), source: 'baseline' };
  }
  if (!existsSync(baselinePath)) await writeFile(baselinePath, artifact.png);
  return { ...artifact, source: 'live' };
}

async function diffViewport(page, { featureDir, link, localUrl, viewport, threshold, hide, remove, navigate }) {
  const name = `${viewport.width}x${viewport.height}`;
  const artifact = await artifactOrBaseline(page, link, viewport, path.join(featureDir, `baseline-${name}.png`), { hide, remove, navigate });
  const { ratio, pass, diffPng } = comparePngs(artifact.png, await captureLocal(page, localUrl, artifact, { hide, remove }), { threshold });
  const diffPath = path.join(featureDir, `diff-${name}.png`);
  await writeFile(diffPath, diffPng);
  return { viewport: name, ratio, pass, diffPath, source: artifact.source };
}

function cropTo(png, width, height) {
  if (png.width === width && png.height === height) return png;
  const out = new PNG({ width, height });
  PNG.bitblt(png, out, 0, 0, width, height, 0, 0);
  return out;
}

// Interactive-state crops (opened via clicks) can land at slightly different sizes between
// the Artifact and the app, so this diffs the overlapping area instead of throwing.
export function compareRegion(bufA, bufB, { threshold }) {
  const a = PNG.sync.read(bufA);
  const b = PNG.sync.read(bufB);
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const sizeMismatch = a.width !== b.width || a.height !== b.height
    ? { a: { width: a.width, height: a.height }, b: { width: b.width, height: b.height } }
    : null;
  const diff = new PNG({ width, height });
  const mismatched = pixelmatch(cropTo(a, width, height).data, cropTo(b, width, height).data, diff.data, width, height, { threshold: 0.1 });
  const ratio = mismatched / (width * height);
  return { mismatched, ratio, pass: ratio <= threshold, diffPng: PNG.sync.write(diff), sizeMismatch };
}

async function locatorFor(scope, { selector, role, name }) {
  return role ? scope.getByRole(role, { name }) : scope.locator(selector);
}

async function runStep(scope, step) {
  const locator = await locatorFor(scope, step);
  switch (step.action) {
    case 'click':
      return locator.click();
    case 'fill':
      return locator.fill(step.value ?? '');
    case 'press':
      return locator.press(step.value);
    case 'waitFor':
      return locator.waitFor({ state: step.state ?? 'visible' });
    case 'hover':
      return locator.hover();
    case 'focus':
      return locator.focus();
    default:
      throw new Error(`unknown step action: ${step.action}`);
  }
}

// Runs inside the page, so it must stay self-contained: Playwright serializes it.
// Data classification: app text can be PHI (customer data). Masked elements keep no text, so it never
// reaches a dump file or a diff message.
function dumpSubtree(rootEl, { props, mask }) {
  const rootRect = rootEl.getBoundingClientRect();
  const paintsByTag = new Set(['IMG', 'SVG', 'INPUT', 'SELECT', 'TEXTAREA', 'BUTTON']);
  const ownText = (el) => [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(' ').replace(/\s+/g, ' ').trim();
  const elements = [];
  const sweepable = [];
  for (const el of [rootEl, ...rootEl.querySelectorAll('*')]) {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    if (style.display === 'none' || style.visibility === 'hidden' || !rect.width || !rect.height) continue;
    const text = ownText(el);
    const paints = text || style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.backgroundImage !== 'none' || style.boxShadow !== 'none'
      || ['Top', 'Right', 'Bottom', 'Left'].some((s) => parseFloat(style[`border${s}Width`]) > 0) || paintsByTag.has(el.tagName.toUpperCase());
    if (!paints) continue;
    // `??` doesn't treat `role=""` as missing, which would produce a role-less key.
    const role = el.getAttribute('role') || el.tagName.toLowerCase();
    const masked = mask.some((selector) => el.closest(selector));
    const name = text || el.getAttribute('aria-label') || el.getAttribute('title') || '';
    // The index tag lets the hover sweep find this element again and report it under the same key.
    el.setAttribute('data-dump-i', String(elements.length));
    if (style.cursor === 'pointer' || el.matches('button, a, [tabindex]')) sweepable.push(elements.length);
    elements.push({
      key: masked ? `${role} [masked]` : `${role} ${name}`.trim(),
      role,
      text: masked ? '' : text,
      masked,
      box: { x: rect.x - rootRect.x, y: rect.y - rootRect.y, width: rect.width, height: rect.height },
      props: Object.fromEntries(props.map((p) => [p, style.getPropertyValue(p)])),
    });
  }
  return { tree: { root: { box: { x: rootRect.x, y: rootRect.y, width: rootRect.width, height: rootRect.height } }, elements }, sweepable };
}

// Hover is detected by its effect because how the DC runtime applies style-hover is unverified.
// Data classification: masked elements' keys are already redacted to '<role> [masked]' at dump time
// (dumpSubtree), so reusing `el.key` below is safe; unmasked keys carry app text that may be PHI
// (customer data), so a hover failure must name the element via that key rather than re-reading raw text.
async function sweepHovers(page, scope, tree, sweepable) {
  const read = (locator) => locator.evaluate((el, props) => {
    const style = getComputedStyle(el);
    return Object.fromEntries(props.map((p) => [p, style.getPropertyValue(p)]));
  }, PROPS);
  const hovers = [];
  for (const i of sweepable) {
    const el = tree.elements[i];
    const locator = scope.locator(`[data-dump-i="${i}"]`);
    const before = await read(locator);
    try {
      await locator.hover();
    } catch (err) {
      throw unreachable(`hover failed on "${el.key}"`, err);
    }
    const after = await read(locator);
    await page.mouse.move(0, 0);
    const changed = PROPS.filter((p) => before[p] !== after[p]);
    if (changed.length) hovers.push({ key: el.key, delta: Object.fromEntries(changed.map((p) => [p, [before[p], after[p]]])) });
  }
  return hovers;
}

// Options gate the dump/sweep because both re-run the subtree walk and the hover loop, which the
// plain pixel-diff path (no dump, no sweep) doesn't need to pay for.
export async function captureState(page, side, viewport, { dump = false, sweep = false } = {}) {
  const { scope } = await openScope(page, side.url, viewport);
  if (side.timeoutMs) page.setDefaultTimeout(side.timeoutMs);
  for (const [i, step] of (side.steps ?? []).entries()) {
    try {
      await runStep(scope, step);
    } catch (err) {
      // The index and locator make an UNREACHABLE state actionable without rerunning it (spec 5).
      throw unreachable(`step ${i} (${step.action} ${step.selector ?? `role=${step.role} name=${step.name}`}) failed`, err);
    }
  }
  const targetSelector = side.target ?? side.shot;
  const target = scope.locator(targetSelector);
  try {
    await target.waitFor({ state: 'visible' });
  } catch (err) {
    // R-target: keeps this failure one line like the step-indexed ones above, instead of
    // Playwright's multi-line timeout dump leaking through unreachable logs and gate output.
    throw unreachable(`target ${targetSelector} not visible`, err);
  }
  const maskSelectors = side.mask ?? [];
  const mask = maskSelectors.map((selector) => scope.locator(selector));
  const png = await target.screenshot(mask.length ? { mask } : {});
  if (!dump && !sweep) return { png, dump: null, hovers: null };
  const { tree, sweepable } = await target.evaluate(dumpSubtree, { props: PROPS, mask: maskSelectors });
  return { png, dump: dump ? tree : null, hovers: sweep ? await sweepHovers(page, scope, tree, sweepable) : null };
}

// readJson's fallback value doubles as a valid JSON value (a literal `null` spec file), so
// "file absent" needs its own sentinel distinct from `null`, same pattern as
// design-capture.mjs's ABSENT.
const ABSENT_SPEC = Symbol('absent-spec');

export async function runSpecDiff({ specPath, outDir, threshold }) {
  const spec = readJson(specPath, ABSENT_SPEC);
  if (spec === ABSENT_SPEC) throw new Error(`spec not found: ${specPath}`);
  const { viewport = { width: 1440, height: 900 }, artifact, app } = spec ?? {};
  if (!artifact || !app) throw new Error(`spec needs both "artifact" and "app" sides: ${specPath}`);
  await mkdir(outDir, { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const { png: artifactPng } = await captureState(page, artifact, viewport);
    const { png: appPng } = await captureState(page, app, viewport);
    await writeFile(path.join(outDir, 'artifact.png'), artifactPng);
    await writeFile(path.join(outDir, 'app.png'), appPng);
    const { ratio, pass, diffPng, sizeMismatch } = compareRegion(artifactPng, appPng, { threshold });
    const diffPath = path.join(outDir, 'diff.png');
    await writeFile(diffPath, diffPng);
    return { ratio, pass, diffPath, sizeMismatch };
  } finally {
    await browser.close();
  }
}

export async function runDiff({ featureDir, localUrl }) {
  const link = (await readFile(path.join(featureDir, 'link.txt'), 'utf8')).trim();
  const { viewports, threshold, hide, remove, navigate } = { ...DEFAULTS, ...readJson(path.join(featureDir, 'config.json'), {}) };
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const results = [];
    for (const viewport of viewports) results.push(await diffViewport(page, { featureDir, link, localUrl, viewport, threshold, hide, remove, navigate }));
    return results;
  } finally {
    await browser.close();
  }
}

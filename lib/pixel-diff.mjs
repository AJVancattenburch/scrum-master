import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { PROPS } from './style-diff.mjs';

// Shared marker (I-2) so `fidelity` can classify "the app never reached this state" by a stable
// field instead of a message prefix, which a wording tweak here would otherwise silently break.
function unreachable(message, cause) {
  const err = new Error(message, { cause });
  err.code = 'EUNREACHABLE';
  return err;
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

// Steps and locators must run inside the artifact's iframe when there is one.
async function openScope(page, url, viewport) {
  if (viewport) await page.setViewportSize(viewport);
  await page.goto(url, { waitUntil: 'networkidle' });
  const frame = await largestIframe(page);
  return { frame, scope: frame ? frame.contentFrame() : page };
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
  // The design runtime wraps each resolved {{ }} value in a bare <span class="sc-interp">; sc-missing/sc-unresolved
  // placeholders carry a second class and stay ordinary elements.
  const isInterp = (n) => n.nodeType === Node.ELEMENT_NODE && n.getAttribute('class') === 'sc-interp' && n.attributes.length === 1 && !n.children.length;
  const ownText = (el, withInterp = false) => [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE || (withInterp && isInterp(n))).map((n) => n.textContent).join(' ').replace(/\s+/g, ' ').trim();
  const roleOf = (el) => el.getAttribute('role') || el.tagName.toLowerCase();
  const relBox = (r) => ({ x: r.x - rootRect.x, y: r.y - rootRect.y, width: r.width, height: r.height });
  const readProps = (style) => Object.fromEntries(props.map((p) => [p, style.getPropertyValue(p)]));
  const fieldTags = new Set(['INPUT', 'SELECT', 'TEXTAREA', 'IMG']);
  const noPseudoText = (el) => ['::before', '::after'].every((p) => ['none', 'normal'].includes(getComputedStyle(el, p).content));
  // The styled parent a wrapper can fold into (lib/style-diff.mjs foldInterp); `parent` is its dump index, or -1.
  const interpParent = (p) => ({
    parent: p.hasAttribute('data-dump-i') ? Number(p.getAttribute('data-dump-i')) : -1,
    role: roleOf(p), text: ownText(p, true), box: relBox(p.getBoundingClientRect()), props: readProps(getComputedStyle(p)),
  });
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
    const role = roleOf(el);
    const masked = mask.some((selector) => el.closest(selector));
    const interp = isInterp(el) && !masked && el.parentElement ? { interp: interpParent(el.parentElement) } : {};
    const name = text || el.getAttribute('aria-label') || el.getAttribute('title') || '';
    // The index tag lets the hover sweep find this element again and report it under the same key.
    el.setAttribute('data-dump-i', String(elements.length));
    if (style.cursor === 'pointer' || el.matches('button, a, [tabindex]')) sweepable.push(elements.length);
    elements.push({
      key: masked ? `${role} [masked]` : `${role} ${name}`.trim(),
      role,
      text: masked ? '' : text,
      masked,
      textless: !text && !fieldTags.has(el.tagName.toUpperCase()) && noPseudoText(el),
      box: relBox(rect),
      props: readProps(style),
      ...interp,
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
  // A `:hover`-driven transition is otherwise still running when `read` samples "after", so
  // the delta it sees depends on how fast the two sides happen to run (spec: Source). Disabling
  // transitions/animations for the sweep's duration makes the "after" read the settled value on
  // both the design and the app, with no wall-clock wait.
  const settle = await scope.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
  try {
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
  } finally {
    await settle.evaluate((node) => node.remove());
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
  const targetSelector = side.target;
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

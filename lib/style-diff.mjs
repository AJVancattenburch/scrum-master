const SIDES = ['top', 'right', 'bottom', 'left'];
const CORNERS = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];

export const PROPS = [
  'color', 'background-color', 'background-image', 'opacity',
  'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'text-transform', 'text-decoration-line', 'text-align',
  ...SIDES.flatMap((s) => [`padding-${s}`, `border-${s}-width`, `border-${s}-style`, `border-${s}-color`]),
  ...CORNERS.map((c) => `border-${c}-radius`),
  'box-shadow', 'cursor', 'white-space', 'text-overflow',
];

const BOX_TOLERANCE = 1;
const PAIR_RADIUS = 8;

// Chrome reports opaque colors as rgb() and translucent ones as rgba(); one form keeps equal colors equal.
export function normalizeValue(value) {
  return String(value ?? '').trim()
    .replace(/rgb\((\d+), (\d+), (\d+)\)/g, 'rgba($1, $2, $3, 1)')
    .replace(/(-?\d*\.?\d+)px/g, (_, n) => `${Math.round(Number(n) * 2) / 2}px`);
}

const firstFamily = (v) => v.split(',')[0].replace(/["']/g, '').trim().toLowerCase();
const ZERO_SPACING = new Set(['normal', '0px']);

// Values that differ as strings but render the same: the browser falls back past the first family
// only when it is unavailable, and `normal` letter-spacing computes to 0.
export function sameValue(prop, dv, av) {
  if (dv === av) return true;
  if (prop === 'font-family') return firstFamily(dv) === firstFamily(av);
  if (prop === 'letter-spacing') return ZERO_SPACING.has(dv) && ZERO_SPACING.has(av);
  return false;
}

// An element that renders no text of its own shows these only through its descendants' text and boxes,
// which are compared themselves; dumps captured before `textless` existed keep comparing them.
const TEXT_LAYOUT = new Set(['font-size', 'text-align']);
const textOnly = (prop, d, a) => TEXT_LAYOUT.has(prop) && d.textless === true && a.textless === true;

// A missing width parses to NaN, so a dump without widths keeps comparing style and color.
const borderSide = (prop) => /^border-(top|right|bottom|left)-(style|color)$/.exec(prop)?.[1];
const noBorder = (props, side) => parseFloat(props[`border-${side}-width`]) === 0;

const center = ({ x, y, width, height }) => [x + width / 2, y + height / 2];
const distance = (a, b) => Math.hypot(center(a.box)[0] - center(b.box)[0], center(a.box)[1] - center(b.box)[1]);
const boxDiffers = (a, b) => ['x', 'y', 'width', 'height'].some((k) => Math.abs(a[k] - b[k]) > BOX_TOLERANCE);
const fmtBox = ({ x, y, width, height }) => [x, y, width, height].map(Math.round).join(',');
// Masked keys are rebuilt from role so masked text can't reach a message even if a dump carried it.
const label = (el) => (el.masked ? `${el.role} [masked]` : el.key);

// Non-masked keys/text are role plus normalized app text, which may be PHI; the messages below
// inherit the dump's data classification and must be stored/handled accordingly.

export function pairElements(design, app) {
  const byKey = new Map();
  for (const el of app.elements) if (!el.masked) byKey.set(el.key, [...(byKey.get(el.key) ?? []), el]);
  const used = new Map();
  const pairs = [];
  const unpaired = new Set(app.elements);
  const leftover = [];
  for (const el of design.elements) {
    const k = used.get(el.key) ?? 0;
    const match = el.masked ? undefined : byKey.get(el.key)?.[k];
    if (!match) {
      leftover.push(el);
      continue;
    }
    used.set(el.key, k + 1);
    pairs.push([el, match]);
    unpaired.delete(match);
  }
  const missing = [];
  for (const el of leftover) {
    let best = null;
    for (const cand of unpaired) {
      if (cand.role === el.role && distance(el, cand) <= PAIR_RADIUS && (!best || distance(el, cand) < distance(el, best))) best = cand;
    }
    if (!best) {
      missing.push(el);
      continue;
    }
    pairs.push([el, best]);
    unpaired.delete(best);
  }
  return { pairs, missing, extra: [...unpaired] };
}

// A design interpolation wrapper measures its text run, not the styled element. Unless the app reproduces it (same
// key and box), its dumped parent stands in for it, carrying its text; the parent's own entry, if any, is replaced.
export function foldInterp(design, app) {
  const reproduced = (w) => app.elements.some((a) => a.key === w.key && !boxDiffers(a.box, w.box));
  const folds = new Map();
  const seen = new Set();
  for (const [i, el] of design.elements.entries()) {
    if (!el.interp || reproduced(el)) continue;
    const { parent, role, text, box, props } = el.interp;
    const id = parent >= 0 ? parent : `${text}@${fmtBox(box)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    folds.set(parent >= 0 ? parent : i, { key: `${role} ${text}`.trim(), role, text, masked: false, textless: false, box, props });
  }
  const elements = [];
  for (const [i, el] of design.elements.entries()) {
    if (folds.has(i)) elements.push(folds.get(i));
    else if (!el.interp || reproduced(el)) elements.push(el);
  }
  return { ...design, elements };
}

// Dumps are read back off disk, so a stale or hand-edited one is checked up front: catching the
// TypeError instead would also relabel genuine bugs in this module as bad input.
function assertDump(dump, side) {
  if (!Array.isArray(dump?.elements) || !dump.root?.box) throw new Error(`malformed ${side} dump: needs an elements array and root.box`);
}

export function diffDumps(design, app) {
  assertDump(design, 'design');
  assertDump(app, 'app');
  const messages = [];
  if (boxDiffers(design.root.box, app.root.box)) messages.push(`root box design=${fmtBox(design.root.box)} app=${fmtBox(app.root.box)}`);
  const { pairs, missing, extra } = pairElements(foldInterp(design, app), app);
  for (const [d, a] of pairs) {
    const name = label(d);
    if (boxDiffers(d.box, a.box)) messages.push(`${name} box design=${fmtBox(d.box)} app=${fmtBox(a.box)}`);
    for (const prop of PROPS) {
      const side = borderSide(prop);
      if ((side && noBorder(d.props, side) && noBorder(a.props, side)) || textOnly(prop, d, a)) continue;
      const dv = normalizeValue(d.props[prop]);
      const av = normalizeValue(a.props[prop]);
      if (!sameValue(prop, dv, av)) messages.push(`${name} ${prop} design=${dv} app=${av}`);
    }
  }
  for (const el of missing) messages.push(`missing "${label(el)}"`);
  for (const el of extra) messages.push(`extra "${label(el)}"`);
  return messages;
}

// P5: hovers are matched by key (already redacted for masked elements by dumpSubtree), with the
// same message shape as diffDumps so the gate treats every message as an exact string.
// Data classification: unmasked keys carry app text that may be PHI (customer data); these
// messages inherit the dump's data classification and must be stored/handled accordingly.
export function diffHovers(design = [], app = []) {
  const remaining = [...app];
  const messages = [];
  for (const h of design) {
    const i = remaining.findIndex((a) => a.key === h.key);
    if (i < 0) {
      messages.push(`missing hover "${h.key}"`);
      continue;
    }
    const [match] = remaining.splice(i, 1);
    // Union of both sides' changed props: a prop the app's hover changes but the design's doesn't
    // (or vice versa) is a real mismatch, not something the design-only loop should be blind to.
    for (const prop of new Set([...Object.keys(h.delta), ...Object.keys(match.delta)])) {
      const dv = h.delta[prop] ? normalizeValue(h.delta[prop][1]) : 'unchanged';
      const av = match.delta[prop] ? normalizeValue(match.delta[prop][1]) : 'unchanged';
      if (!sameValue(prop, dv, av)) messages.push(`${h.key} hover ${prop} design=${dv} app=${av}`);
    }
  }
  for (const a of remaining) messages.push(`extra hover "${a.key}"`);
  return messages;
}

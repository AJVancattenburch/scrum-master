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

export function diffDumps(design, app) {
  try {
    const messages = [];
    if (boxDiffers(design.root.box, app.root.box)) messages.push(`root box design=${fmtBox(design.root.box)} app=${fmtBox(app.root.box)}`);
    const { pairs, missing, extra } = pairElements(design, app);
    for (const [d, a] of pairs) {
      const name = label(d);
      if (boxDiffers(d.box, a.box)) messages.push(`${name} box design=${fmtBox(d.box)} app=${fmtBox(a.box)}`);
      for (const prop of PROPS) {
        const dv = normalizeValue(d.props[prop]);
        const av = normalizeValue(a.props[prop]);
        if (dv !== av) messages.push(`${name} ${prop} design=${dv} app=${av}`);
      }
    }
    for (const el of missing) messages.push(`missing "${label(el)}"`);
    for (const el of extra) messages.push(`extra "${label(el)}"`);
    return messages;
  } catch (err) {
    // Plan 2's diffVersions reads dump .json back off disk, so a hand-edited or stale dump
    // missing .elements/.root.box becomes reachable; a bare TypeError gave no hint which side
    // was malformed or why (Task 5 deferred must-fix).
    if (err instanceof TypeError) throw new Error('malformed dump: missing elements or root.box', { cause: err });
    throw err;
  }
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffDumps, diffHovers, normalizeValue, pairElements, PROPS } from '../lib/style-diff.mjs';

const box = (x, y, width = 10, height = 10) => ({ x, y, width, height });
const el = (key, b, props = {}, extra = {}) => ({ key, role: key.split(' ')[0], text: key.split(' ').slice(1).join(' '), box: b, props: { color: 'rgb(0, 0, 0)', ...props }, ...extra });
const dump = (elements, root = box(0, 0, 100, 100)) => ({ root: { box: root }, elements });

test('PROPS expands per-side box properties', () => {
  for (const p of ['padding-left', 'border-top-color', 'border-bottom-left-radius', 'text-overflow']) assert.ok(PROPS.includes(p), p);
});

test('normalizeValue converges rgb and rgba and rounds lengths to 0.5px', () => {
  assert.equal(normalizeValue('rgb(1, 2, 3)'), 'rgba(1, 2, 3, 1)');
  assert.equal(normalizeValue('rgba(1, 2, 3, 0.5)'), 'rgba(1, 2, 3, 0.5)');
  assert.equal(normalizeValue('12.24px 0.76px'), '12px 1px');
});

test('pairElements pairs the k-th exact key, then by role within 8px', () => {
  const design = dump([el('button Save', box(0, 0)), el('button Save', box(0, 50)), el('span Old', box(20, 20))]);
  const app = dump([el('button Save', box(0, 1)), el('button Save', box(0, 51)), el('span New', box(25, 20))]);
  const { pairs, missing, extra } = pairElements(design, app);
  assert.deepEqual(pairs.map(([d, a]) => [d.key, a.key, a.box.y]), [['button Save', 'button Save', 1], ['button Save', 'button Save', 51], ['span Old', 'span New', 20]]);
  assert.deepEqual([missing, extra], [[], []]);
});

test('diffDumps emits each message shape in a stable order', () => {
  const design = dump([el('h2 Notes', box(0, 0), { color: 'rgb(0, 0, 0)' }), el('p Gone', box(0, 40))]);
  const app = dump([el('h2 Notes', box(0, 3), { color: 'rgb(51, 51, 51)' }), el('p Added', box(0, 80))], box(10, 0, 100, 100));
  assert.deepEqual(diffDumps(design, app), [
    'root box design=0,0,100,100 app=10,0,100,100',
    'h2 Notes box design=0,0,10,10 app=0,3,10,10',
    'h2 Notes color design=rgba(0, 0, 0, 1) app=rgba(51, 51, 51, 1)',
    'missing "p Gone"',
    'extra "p Added"',
  ]);
});

test('diffDumps ignores differences within tolerance and normalization', () => {
  const design = dump([el('h2 Notes', box(0, 0), { 'font-size': '14px', color: 'rgb(0, 0, 0)' })]);
  const app = dump([el('h2 Notes', box(0.8, 0), { 'font-size': '14.2px', color: 'rgba(0, 0, 0, 1)' })], box(0.5, 0, 100, 100));
  assert.deepEqual(diffDumps(design, app), []);
});

test('pairElements picks the nearest of several same-role candidates within radius (Task 5 deferred)', () => {
  const design = dump([el('span Old', box(0, 0))]);
  // Far is inserted before Near so a fallback that kept the first match instead of the closest
  // one would wrongly pair Old with Far.
  const app = dump([el('span Far', box(0, 6)), el('span Near', box(0, 3))]);
  const { pairs, missing, extra } = pairElements(design, app);
  assert.deepEqual(pairs.map(([d, a]) => [d.key, a.key]), [['span Old', 'span Near']]);
  assert.deepEqual([missing.length, extra.map((e) => e.key)], [0, ['span Far']]);
});

test('pairElements falls back to role+geometry for a masked app element against an unmasked design element (Task 5 deferred)', () => {
  const design = dump([el('p Hello', box(0, 0))]);
  const app = dump([el('p [masked]', box(0, 2), {}, { text: 'SensitiveData', masked: true })]);
  const { pairs, missing, extra } = pairElements(design, app);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0][0].key, 'p Hello');
  assert.ok(pairs[0][1].masked);
  assert.deepEqual([missing, extra], [[], []]);
});

test('diffDumps names the malformed side instead of throwing a bare TypeError', () => {
  const good = dump([el('p Hello', box(0, 0))]);
  assert.throws(() => diffDumps(dump(undefined), good), /^Error: malformed design dump: needs an elements array and root\.box$/);
  assert.throws(() => diffDumps(good, { elements: [] }), /^Error: malformed app dump: needs an elements array and root\.box$/);
});

test('masked elements pair by geometry only and never emit text', () => {
  const masked = (text, b, props = {}) => el('p [masked]', b, props, { text, masked: true });
  // Bob comes first and shares Alice/Carol's literal key: if key-based matching ran for masked
  // elements it would pair Bob (200px away) with Carol instead of Alice, producing a wrong box
  // diff. Dave's key carries his name so a label() that leaked el.key would surface it below.
  const design = dump([masked('Bob', box(0, 200)), masked('Alice', box(0, 0)), el('p Dave', box(0, 500), {}, { masked: true })]);
  const app = dump([masked('Carol', box(0, 2), { color: 'rgb(9, 9, 9)' })]);
  const messages = diffDumps(design, app);
  assert.deepEqual(messages, [
    'p [masked] box design=0,0,10,10 app=0,2,10,10',
    'p [masked] color design=rgba(0, 0, 0, 1) app=rgba(9, 9, 9, 1)',
    'missing "p [masked]"',
    'missing "p [masked]"',
  ]);
  assert.ok(!messages.join('\n').match(/Alice|Bob|Carol|Dave/));
});

test('diffHovers reports changed after-values, missing and extra hovers by key', () => {
  const h = (key, after) => ({ key, delta: { 'background-color': ['rgb(255, 255, 255)', after] } });
  assert.deepEqual(diffHovers([h('span Go', 'rgb(204, 0, 0)')], [h('span Go', 'rgb(204, 0, 0)')]), []);
  const [msg] = diffHovers([h('span Go', 'rgb(204, 0, 0)')], [h('span Go', 'rgb(0, 0, 204)')]);
  // normalizeValue keeps spaces inside rgba(...), so \S+ as the brief wrote it never matches; .+ does.
  assert.match(msg, /^span Go hover background-color design=.+ app=.+$/);
  assert.deepEqual(diffHovers([h('span Go', 'x')], []), ['missing hover "span Go"']);
  assert.deepEqual(diffHovers([], [h('span Go', 'x')]), ['extra hover "span Go"']);
});

// I-1: a design-only loop over h.delta would miss this because 'color' never appears in the
// design's delta, even though the app's hover visibly changes it.
test('diffHovers reports a prop that only the app changes on hover', () => {
  const design = [{ key: 'span Go', delta: { 'background-color': ['rgb(255, 255, 255)', 'rgb(204, 0, 0)'] } }];
  const app = [{ key: 'span Go', delta: {
    'background-color': ['rgb(255, 255, 255)', 'rgb(204, 0, 0)'],
    color: ['rgb(0, 0, 0)', 'rgb(255, 255, 255)'],
  } }];
  assert.deepEqual(diffHovers(design, app), ['span Go hover color design=unchanged app=rgba(255, 255, 255, 1)']);
});

const propDiff = (dProps, aProps) => diffDumps(dump([el('p Hi', box(0, 0), dProps)]), dump([el('p Hi', box(0, 0), aProps)]));

test('font-family compares the first family only, case- and quote-insensitively', () => {
  assert.deepEqual(propDiff({ 'font-family': 'Inter, "SF Pro Text", sans-serif' }, { 'font-family': '"inter", "SF Pro Text", Roboto, sans-serif' }), []);
  assert.deepEqual(propDiff({ 'font-family': 'Inter, sans-serif' }, { 'font-family': 'Roboto, Inter, sans-serif' }), ['p Hi font-family design=Inter, sans-serif app=Roboto, Inter, sans-serif']);
});

test('letter-spacing normal equals 0px but not a real spacing', () => {
  assert.deepEqual(propDiff({ 'letter-spacing': 'normal' }, { 'letter-spacing': '0px' }), []);
  assert.deepEqual(propDiff({ 'letter-spacing': 'normal' }, { 'letter-spacing': '1px' }), ['p Hi letter-spacing design=normal app=1px']);
});

test('border style and color are skipped per side only when both widths are 0', () => {
  const top = (width, style, color) => ({ 'border-top-width': width, 'border-top-style': style, 'border-top-color': color });
  assert.deepEqual(propDiff(top('0px', 'none', 'rgb(30, 30, 30)'), top('0px', 'solid', 'rgb(0, 0, 0)')), []);
  assert.deepEqual(propDiff(top('1px', 'solid', 'rgb(30, 30, 30)'), top('1px', 'dashed', 'rgb(0, 0, 0)')), [
    'p Hi border-top-style design=solid app=dashed',
    'p Hi border-top-color design=rgba(30, 30, 30, 1) app=rgba(0, 0, 0, 1)',
  ]);
});

test('font-size and text-align are skipped only when both sides render no text of their own', () => {
  const ua = { 'font-size': '13.3333px', 'text-align': 'left' };
  const preflight = { 'font-size': '16px', 'text-align': 'center' };
  const dot = (props, extra) => dump([el('button Sep 3', box(0, 0), props, extra)]);
  assert.deepEqual(diffDumps(dot(ua, { textless: true }), dot(preflight, { textless: true })), []);
  const both = ['button Sep 3 font-size design=13.5px app=16px', 'button Sep 3 text-align design=left app=center'];
  assert.deepEqual(diffDumps(dot(ua, { textless: false }), dot(preflight, { textless: true })), both);
  assert.deepEqual(diffDumps(dot(ua), dot(preflight)), both);
});

test('a textless element still reports a real padding or color difference', () => {
  const dot = (props) => dump([el('span', box(0, 0), props, { textless: true })]);
  assert.deepEqual(diffDumps(dot({ 'padding-left': '0px', 'background-color': 'rgb(224, 168, 0)' }), dot({ 'padding-left': '4px', 'background-color': 'rgb(20, 128, 74)' })), [
    'span background-color design=rgba(224, 168, 0, 1) app=rgba(20, 128, 74, 1)',
    'span padding-left design=0px app=4px',
  ]);
});

const pill = (props = {}) => ({ 'padding-left': '8px', 'background-color': 'rgb(238, 240, 243)', ...props });
const interpDesign = () => dump([
  el('span', box(205, 353, 24, 22), pill(), { textless: true }),
  el('span 3', box(213, 358, 8, 12), {}, { interp: { parent: 0, role: 'span', text: '3', box: box(205, 353, 24, 22), props: { color: 'rgb(0, 0, 0)', ...pill() } } }),
]);

test('an interpolation wrapper folds into its parent when the app styles the text element itself', () => {
  assert.deepEqual(diffDumps(interpDesign(), dump([el('span 3', box(206, 353, 24, 22), pill())])), []);
});

test('an interpolation wrapper the app reproduces is compared as is', () => {
  const app = dump([el('span', box(205, 353, 24, 22), pill(), { textless: true }), el('span 3', box(213, 358, 8, 12))]);
  assert.deepEqual(diffDumps(interpDesign(), app), []);
});

test('a folded interpolation wrapper still reports a real padding or color difference', () => {
  assert.deepEqual(diffDumps(interpDesign(), dump([el('span 3', box(206, 353, 24, 22), pill({ 'padding-left': '4px', 'background-color': 'rgb(255, 0, 0)' }))])), [
    'span 3 background-color design=rgba(238, 240, 243, 1) app=rgba(255, 0, 0, 1)',
    'span 3 padding-left design=8px app=4px',
  ]);
});

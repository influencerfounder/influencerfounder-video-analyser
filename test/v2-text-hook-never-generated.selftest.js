#!/usr/bin/env node
// 🧪 2026-12-02 (Mike, "build 1,2,3"). The source's on-screen text and the writer's hook sentence are READ and SHOWN
// (Recreate Viral Video NEW, hook card), never GENERATED: they must not reach the compiled video prompt on either
// model (R14 — the model would try to render words). An empty hook shot is still described through background /
// end_state, which DO compile. And the writer is told both things.
const assert = require('assert');
const { compile } = require('../v2/compile');
const { writerSystem } = require('../v2/spec');
let pass = 0, fail = 0;
const t = (n, fn) => { try { fn(); pass++; console.log('  ok  ' + n); } catch (e) { fail++; console.log('  x   ' + n + ' :: ' + e.message); } };

const TEXT = 'Zqx mafia meeting 7741';      // a string no compiler rule could ever write by itself
const HOOK = 'The overlay text frames an ordinary walk as a secret gathering, quoted as Hqz-hook-9921';
const SPEC = {
  look: 'phone', setting: 'a rooftop parking lot between tall concrete towers, overcast daylight',
  outfit: { top_name: 'a black long coat', top_front: 'black long coat over a black tee', bottom: 'black trousers', shoes: 'black shoes' },
  cast: [{ id: 'P1', label: 'the bald man in the grey suit', look: 'grey suit' }],
  people_move: true, overlay_text: TEXT, hook: HOOK,
  shots: [
    { start: 0, size: 'wide', angle: 'high angle', camera: { move: 'pushes in' }, main_visible: false, main_events: [], others: [],
      background: 'two black SUVs roll into the empty parking lot', end_state: 'the two SUVs parked side by side' },
    { start: 2.4, cut_before: true, size: 'medium', camera: { move: 'fixed' }, garment_side: 'front', main_events: ['steps out of the SUV'],
      others: [{ id: 'P1', events: ['opens the car door for MAIN'] }] },
  ],
};
const base = { name: 'Dorzy', gender: 'female', cuts: [2.4], camera: [{ from: 0, to: 6 }], durationSec: 6 };

for (const model of ['wan', 'seedance']) {
  const p = compile(SPEC, { ...base, model }).prompt;
  t(`${model}: the on-screen text never reaches the video prompt`, () => assert.ok(!/Zqx|7741/.test(p), p));
  t(`${model}: the hook sentence never reaches the video prompt`, () => assert.ok(!/Hqz|9921/.test(p), p));
  t(`${model}: an empty hook shot is still described (what moves + how it ends)`, () => {
    assert.ok(/SUVs roll into the empty parking lot/i.test(p), p);
    assert.ok(/two SUVs parked side by side/i.test(p), p);
  });
}
const sys = writerSystem({});
t('the writer is told to describe a hook with nobody in it yet', () => assert.ok(/If nobody is in shot 1 yet, the hook still gets described/.test(sys)));
t('the writer is told to quote on-screen text in the hook sentence when it is part of the hook', () => assert.ok(/when on-screen text is part of it, say so and quote the text/.test(sys)));
t('on-screen text still goes to overlay_text only and is not generated', () => assert.ok(/overlay_text" only \(they will NOT be generated\)/.test(sys)));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

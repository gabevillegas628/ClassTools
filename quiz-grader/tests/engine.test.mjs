// Run with: node --test quiz-grader/tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalize, matchText, splitItems } from '../engine/normalize.js';
import { scoreText, scoreCofactors, scoreStructure, scoreSlot, gradedSlots, allEnzymeAliases } from '../engine/score.js';
import { buildRequest, parseResponse, slotInstruction, costOf } from '../engine/prompts.js';
import { parseCSV, readHandGrades, handGradeTemplate, compare } from '../engine/report.js';

// Small made-up key in the same shape as a real one. Real keys stay out of this public repo.
const KEY = {
  pathway: 'test',
  intermediates: {
    a: { name: 'Alpha', features: ['three carbons', 'phosphate on C3', 'ketone at C2'], feature_weights: [1, 1, 2] },
    b: { name: 'Beta', features: ['three carbons'] },
    c: { name: 'Gamma', features: ['three carbons'] },
  },
  steps: {
    1: { from: ['a'], to: ['b'], enzyme: { accept: ['phosphoglycerate kinase', 'PGK'] },
      cofactors: { in: [['ADP']], out: [['ATP']], optional: ['Mg2+'] } },
    2: { from: ['b'], to: ['c'], enzyme: { accept: ['phosphoglycerate mutase', 'PGM', 'PGAM'] } },
    3: { from: ['c'], to: ['a'], enzyme: { accept: ['glyceraldehyde 3-phosphate dehydrogenase', 'GAPDH'] },
      cofactors: { in: [['NAD+', 'NAD']], out: [['NADH']], optional: ['H+', 'Pi'] } },
  },
};
const D = allEnzymeAliases(KEY);

test('normalize handles case, spacing, Greek letters and sub/superscripts', () => {
  assert.equal(normalize('α-Ketoglutarate  DH'), 'alphaketoglutaratedh');
  assert.equal(normalize('NAD⁺'), 'nad');
  assert.equal(normalize('H₂O'), 'h2o');
  assert.equal(normalize('Fructose-1,6-bisphosphate'), 'fructose16bisphosphate');
  assert.equal(normalize(null), '');
});

test('exact and fuzzy matches', () => {
  assert.equal(matchText('Phosphoglycerate Kinase', KEY.steps[1].enzyme.accept).verdict, 'exact');
  assert.equal(matchText('pgk', KEY.steps[1].enzyme.accept).verdict, 'exact');
  assert.equal(matchText('phosphoglycerat kinas', KEY.steps[1].enzyme.accept, { distractors: D }).verdict, 'fuzzy');
  assert.equal(matchText('', KEY.steps[1].enzyme.accept).verdict, 'blank');
});

test('a different enzyme that is a few letters away is wrong, not a misspelling', () => {
  // kinase vs mutase is 3/22 = 0.14, under the 0.2 threshold.
  const m = matchText('phosphoglycerate mutase', KEY.steps[1].enzyme.accept, { distractors: D });
  assert.equal(m.verdict, 'wrong');
  assert.equal(m.closer_to, 'phosphoglycerate mutase');
});

test('short abbreviations only match exactly', () => {
  assert.equal(matchText('PGA', KEY.steps[1].enzyme.accept, { distractors: D }).verdict, 'wrong');
});

test('splitItems keeps charges but splits "NADH + H+"', () => {
  assert.deepEqual(splitItems('NADH + H+'), ['NADH', 'H+']);
  assert.deepEqual(splitItems('NAD+'), ['NAD+']);
  assert.deepEqual(splitItems('ATP, Mg2+'), ['ATP', 'Mg2+']);
});

test('text slot scoring flags answers that match another step', () => {
  const r = scoreText({ transcription: 'phosphoglycerate mutase' }, KEY.steps[1].enzyme.accept, 1, { distractors: D });
  assert.equal(r.points, 0);
  assert.ok(r.flags.includes('matches_other_answer'));
});

test('cofactors: full, partial, wrong side, optional and extra items', () => {
  const spec = KEY.steps[3].cofactors;
  const full = scoreCofactors({ items: [{ text: 'NAD+', side: 'in' }, { text: 'NADH + H+', side: 'out' }] }, spec, 1);
  assert.equal(full.points, 1);
  assert.deepEqual(full.extras, []); // H+ is optional

  const half = scoreCofactors({ items: [{ text: 'NAD+', side: 'in' }] }, spec, 1);
  assert.equal(half.points, 0.5);

  const swapped = scoreCofactors({ items: [{ text: 'NADH', side: 'in' }, { text: 'NAD+', side: 'out' }] }, spec, 1);
  assert.equal(swapped.points, 0);
  assert.ok(swapped.flags.includes('wrong_side'));

  const extra = scoreCofactors({ items: [{ text: 'NAD', side: 'in' }, { text: 'NADH', side: 'out' }, { text: 'FAD', side: 'in' }] }, spec, 1);
  assert.equal(extra.points, 1);
  assert.deepEqual(extra.extras, ['FAD']);
  const penalised = scoreCofactors({ items: [{ text: 'NAD', side: 'in' }, { text: 'FAD', side: 'in' }] }, spec, 1, { wrongItemPenalty: 0.25 });
  assert.equal(penalised.points, 0.25);
});

test('structure points follow feature weights', () => {
  const r = scoreStructure({ features: [{ index: 0, answer: true }, { index: 1, answer: false }, { index: 2, answer: true }] }, KEY.intermediates.a, 2);
  assert.equal(r.points, 1.5); // (1 + 2) / 4 * 2
});

const LAYOUT = { slots: [
  { id: 'name', type: 'identity', ref: 'student.name' },
  { id: 's1_enzyme', type: 'text', ref: 'step.1.enzyme' },
  { id: 's1_cofactors', type: 'cofactor_set', ref: 'step.1.cofactors', in_end: 'top' },
  { id: 's2_enzyme', type: 'text', ref: 'step.2.enzyme' },
  { id: 'int_a', type: 'structure', ref: 'intermediate.a' },
  { id: 'int_b', type: 'structure', ref: 'intermediate.b' },
] };
const ASSESSMENT = {
  defaults: { points: { enzyme: 1, cofactors: 1, structure: 2 }, structure_review: 'always', text_review: 'low_confidence' },
  grade: { enzymes: 'all', cofactors: 'all' },
  versions: { A: { structures: ['a'] }, B: { structures: ['b'] } },
};

test('gradedSlots picks the version\'s structures', () => {
  const ids = gradedSlots(LAYOUT, ASSESSMENT, 'A').map((s) => s.id);
  assert.deepEqual(ids, ['name', 's1_enzyme', 's1_cofactors', 's2_enzyme', 'int_a']);
  assert.throws(() => gradedSlots(LAYOUT, ASSESSMENT, 'Z'));
});

test('scoreSlot applies review policy, blanks and errors', () => {
  const slots = Object.fromEntries(gradedSlots(LAYOUT, ASSESSMENT, 'A').map((s) => [s.id, s]));
  const ok = scoreSlot(slots.s1_enzyme, { blank: false, transcription: 'PGK', confidence: 0.95 }, KEY, ASSESSMENT);
  assert.equal(ok.points_auto, 1);
  assert.equal(ok.needs_review, false);
  const unsure = scoreSlot(slots.s1_enzyme, { blank: false, transcription: 'PGK', confidence: 0.5 }, KEY, ASSESSMENT);
  assert.ok(unsure.needs_review);
  const blank = scoreSlot(slots.s1_enzyme, { blank: true, transcription: '' }, KEY, ASSESSMENT);
  assert.equal(blank.status, 'blank');
  const struct = scoreSlot(slots.int_a, { blank: false, features: [], confidence: 0.99 }, KEY, ASSESSMENT);
  assert.ok(struct.needs_review); // structure_review: always
  const err = scoreSlot(slots.s2_enzyme, { error: 'model declined' }, KEY, ASSESSMENT);
  assert.equal(err.status, 'error');
  assert.ok(err.needs_review);
});

test('prompts: hints can be turned off, and parseResponse reports missing slots', () => {
  const slot = { id: 's1_enzyme', type: 'text', ref: 'step.1.enzyme' };
  assert.match(slotInstruction(slot, KEY, { hints: true }), /Expected answer/);
  assert.doesNotMatch(slotInstruction(slot, KEY, { hints: false }), /Expected answer/);
  const req = buildRequest('text', [{ slot, mediaType: 'image/jpeg', data: 'AAA' }], KEY, { model: 'claude-haiku-5-5', effort: 'low' });
  assert.equal(req.output_config.format.type, 'json_schema');
  assert.equal(req.messages[0].content.filter((b) => b.type === 'image').length, 1);
  const parsed = parseResponse({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"slots":[{"slot_id":"s1_enzyme","blank":false,"transcription":"PGK","items":[],"confidence":0.9}]}' }] }, ['s1_enzyme', 's2_enzyme']);
  assert.equal(parsed.s1_enzyme.transcription, 'PGK');
  assert.ok(parsed.s2_enzyme.error);
  assert.ok(parseResponse({ stop_reason: 'refusal', content: [] }, ['x']).x.error);
  assert.equal(costOf('claude-haiku-5-5', { input_tokens: 1e6, output_tokens: 0 }), 0.1);
});

test('CSV round trip and comparison math', () => {
  const tmpl = handGradeTemplate(2, ['s1_enzyme', 's1_cofactors'], 'A');
  assert.equal(parseCSV(tmpl).length, 2);
  const hand = readHandGrades('page,version,s1_enzyme,s1_cofactors\n1,A,1,0.5\n2,A,0,\n');
  assert.deepEqual(hand[2].grades, { s1_enzyme: 0 });
  const pages = [
    { page: 1, version: 'A', cost: 0.01, seconds: 4, results: [
      { slot_id: 's1_enzyme', type: 'text', points_auto: 1, needs_review: false, flags: [] },
      { slot_id: 's1_cofactors', type: 'cofactor_set', points_auto: 1, needs_review: true, flags: ['wrong_side'] },
    ] },
    { page: 2, version: 'A', cost: 0.01, seconds: 6, results: [
      { slot_id: 's1_enzyme', type: 'text', points_auto: 1, needs_review: false, flags: [] },
    ] },
  ];
  const rep = compare(pages, hand);
  const text = rep.types.find((t) => t.type === 'text');
  assert.equal(text.compared, 2);
  assert.equal(text.agreement_pct, 50);
  assert.equal(text.after_review_pct, 50); // the miss was not flagged
  const cof = rep.types.find((t) => t.type === 'cofactor_set');
  assert.equal(cof.agreement_pct, 0);
  assert.equal(cof.after_review_pct, 100); // flagged, so review catches it
  assert.equal(rep.disagreements.length, 2);
  assert.equal(rep.seconds_per_page, 5);
  assert.equal(Math.round(rep.cost_250 * 100) / 100, 2.5);
});

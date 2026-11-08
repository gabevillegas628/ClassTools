// Deterministic scoring. The model only reads; everything here decides points.
import { normalize, matchText, splitItems } from './normalize.js';

export const DEFAULTS = {
  fuzzyThreshold: 0.2,
  confidenceThreshold: 0.8,
  wrongItemPenalty: 0, // points taken off per extra item that matches nothing (cofactor slots)
};

// "step.6.enzyme" -> { kind: 'step', id: '6', part: 'enzyme' }; "intermediate.pg2" -> { kind, id }
export function parseRef(ref) {
  const [kind, id, part] = String(ref).split('.');
  return { kind, id, part };
}

export function lookup(key, ref) {
  const r = parseRef(ref);
  if (r.kind === 'step') {
    const step = key.steps?.[r.id] ?? key.steps?.[Number(r.id)];
    return step ? (r.part ? step[r.part] : step) : null;
  }
  if (r.kind === 'intermediate') return key.intermediates?.[r.id] ?? null;
  return null;
}

// Every enzyme alias in the key, for rejecting answers that belong to a different step.
export function allEnzymeAliases(key) {
  return Object.values(key.steps || {}).flatMap((s) => s.enzyme?.accept || []);
}

/** Which slots a version grades, and their max points. */
export function gradedSlots(layout, assessment, version) {
  const pts = assessment.defaults?.points || {};
  const v = assessment.versions?.[version];
  if (!v) throw new Error(`Assessment has no version "${version}"`);
  const structures = new Set(v.structures || []);
  const grade = assessment.grade || {};
  const out = [];
  for (const slot of layout.slots) {
    const { kind, id } = parseRef(slot.ref);
    if (slot.type === 'identity') { out.push({ ...slot, max_points: 0 }); continue; }
    if (slot.type === 'text' && kind === 'step' && grade.enzymes) out.push({ ...slot, max_points: pts.enzyme ?? 1 });
    else if (slot.type === 'cofactor_set' && grade.cofactors) out.push({ ...slot, max_points: pts.cofactors ?? 1 });
    else if (slot.type === 'structure' && structures.has(id)) out.push({ ...slot, max_points: pts.structure ?? 2 });
  }
  return out;
}

const round = (x) => Math.round(x * 1000) / 1000;

export function scoreText(read, accept, maxPoints, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const m = matchText(read.transcription, accept, { threshold: o.fuzzyThreshold, distractors: o.distractors || [] });
  const correct = m.verdict === 'exact' || m.verdict === 'fuzzy';
  const flags = [];
  if (m.near_threshold) flags.push('near_fuzzy_threshold');
  if (m.closer_to) flags.push('matches_other_answer');
  return { points: correct ? maxPoints : 0, match: m, flags };
}

/**
 * Cofactors: each required group on each side is satisfied if any accepted form appears on that side.
 * Points = max * satisfied / total groups. Optional items are ignored. A required item written on the
 * wrong side earns nothing for that group and is flagged.
 */
export function scoreCofactors(read, spec, maxPoints, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const items = [];
  for (const it of read.items || []) {
    for (const text of splitItems(it.text)) items.push({ text, norm: normalize(text), side: it.side });
  }
  const groups = [];
  for (const side of ['in', 'out']) for (const g of spec?.[side] || []) groups.push({ side, accept: g.map(normalize), label: g[0] });
  const optional = new Set((spec?.optional || []).map(normalize));
  const used = new Set();
  const flags = [];
  let satisfied = 0;
  const groupResults = groups.map((g) => {
    const hit = items.findIndex((it) => it.side === g.side && g.accept.includes(it.norm));
    if (hit >= 0) { used.add(hit); satisfied++; return { side: g.side, answer: g.label, ok: true }; }
    const wrongSide = items.findIndex((it) => it.side !== g.side && it.side !== 'unclear' && g.accept.includes(it.norm));
    const unclear = items.findIndex((it) => it.side === 'unclear' && g.accept.includes(it.norm));
    if (wrongSide >= 0) { used.add(wrongSide); flags.push('wrong_side'); }
    if (unclear >= 0) { used.add(unclear); flags.push('side_unclear'); }
    return { side: g.side, answer: g.label, ok: false, wrong_side: wrongSide >= 0, side_unclear: unclear >= 0 };
  });
  const extras = items.filter((it, i) => !used.has(i) && !optional.has(it.norm)).map((it) => it.text);
  if (extras.length) flags.push('extra_items');
  let points = groups.length ? (maxPoints * satisfied) / groups.length : 0;
  points = Math.max(0, points - extras.length * o.wrongItemPenalty);
  return { points: round(points), groups: groupResults, extras, flags: [...new Set(flags)] };
}

/** Structures: points split across the intermediate's features by weight. */
export function scoreStructure(read, intermediate, maxPoints) {
  const features = intermediate.features || [];
  const weights = intermediate.feature_weights || features.map(() => 1);
  const total = weights.reduce((a, b) => a + b, 0);
  let got = 0;
  const answers = features.map((f, i) => {
    const a = (read.features || []).find((x) => x.index === i);
    const yes = !!a?.answer;
    if (yes) got += weights[i] ?? 1;
    return { feature: f, answer: yes, confidence: a?.confidence ?? null, weight: weights[i] ?? 1 };
  });
  return { points: total ? round((maxPoints * got) / total) : 0, features: answers, flags: [] };
}

/**
 * Score one slot from what the model read. `read` is { blank, transcription?, items?, features?, confidence }.
 * Returns the result record the review screen and report use.
 */
export function scoreSlot(slot, read, key, assessment, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const base = { slot_id: slot.id, type: slot.type, max_points: slot.max_points };
  if (!read || read.error) {
    return { ...base, status: 'error', points_auto: 0, needs_review: true, flags: ['read_error'], error: read?.error || 'no read' };
  }
  if (read.blank && slot.type !== 'identity') {
    return { ...base, status: 'blank', points_auto: 0, needs_review: false, flags: [], read };
  }
  const target = lookup(key, slot.ref);
  let scored;
  if (slot.type === 'identity') scored = { points: 0, flags: [] };
  else if (!target) scored = { points: 0, flags: ['missing_key_entry'] };
  else if (slot.type === 'text') scored = scoreText(read, target.accept || [], slot.max_points, { ...o, distractors: allEnzymeAliases(key) });
  else if (slot.type === 'cofactor_set') scored = scoreCofactors(read, target, slot.max_points, o);
  else if (slot.type === 'structure') scored = scoreStructure(read, target, slot.max_points);
  else scored = { points: 0, flags: ['unknown_slot_type'] };

  const flags = [...scored.flags];
  const conf = typeof read.confidence === 'number' ? read.confidence : null;
  if (conf !== null && conf < o.confidenceThreshold) flags.push('low_confidence');
  const policy = slot.type === 'structure' ? assessment.defaults?.structure_review : assessment.defaults?.text_review;
  const needs_review = policy === 'always' || (policy !== 'never' && flags.length > 0);
  const { points, flags: _f, ...detail } = scored;
  return { ...base, status: 'read', points_auto: points, needs_review, flags, read, ...detail };
}

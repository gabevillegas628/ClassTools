// Text normalization and fuzzy matching. Pure functions, no dependencies.

const GREEK = { 'α': 'alpha', 'β': 'beta', 'γ': 'gamma', 'δ': 'delta', 'ε': 'epsilon' };
const SUB_SUP = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  '⁺': '+', '₊': '+', '⁻': '-', '₋': '-',
};

// Lowercase, spell out Greek letters, flatten sub/superscripts, then keep only letters and digits.
// "α-Ketoglutarate DH" -> "alphaketoglutaratedh", "NAD⁺" -> "nad", "H₂O" -> "h2o".
export function normalize(s) {
  if (s == null) return '';
  let t = String(s).toLowerCase();
  t = t.replace(/[α-ε]/g, (c) => GREEK[c] || c);
  t = t.replace(/[₀-₉⁰¹²³⁴-⁹⁺₊⁻₋]/g, (c) => SUB_SUP[c] || c);
  t = t.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  return t.replace(/[^a-z0-9]/g, '');
}

export function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// Edit distance scaled to 0-1 by the longer string.
export function normalizedDistance(a, b) {
  const n = Math.max(a.length, b.length);
  return n ? editDistance(a, b) / n : 0;
}

// Abbreviations like "PK" and "HK" are one letter apart, so short strings only match exactly.
export const MIN_FUZZY_LENGTH = 6;

/**
 * Match a transcription against the accepted answers for one slot.
 *
 * `distractors` are answers that belong to OTHER slots in the same key (e.g. the other enzymes).
 * They stop near-misses from being accepted: "phosphoglycerate mutase" is only 3 letters from
 * "phosphoglycerate kinase", so without this check it would pass as a misspelling.
 *
 * Returns { verdict: 'exact'|'fuzzy'|'wrong'|'blank', alias, distance, near_threshold, closer_to }.
 */
export function matchText(transcription, accept, { threshold = 0.2, nearBand = 0.05, distractors = [] } = {}) {
  const t = normalize(transcription);
  if (!t) return { verdict: 'blank', alias: null, distance: null, near_threshold: false, closer_to: null };

  let best = { alias: null, distance: Infinity };
  for (const alias of accept) {
    const d = normalizedDistance(t, normalize(alias));
    if (d < best.distance) best = { alias, distance: d };
  }
  if (best.distance === 0) return { verdict: 'exact', ...best, near_threshold: false, closer_to: null };

  const acceptedNorm = new Set(accept.map(normalize));
  let other = { alias: null, distance: Infinity };
  for (const alias of distractors) {
    const n = normalize(alias);
    if (acceptedNorm.has(n)) continue; // shared answers (e.g. aconitase in two steps) are not distractors
    const d = normalizedDistance(t, n);
    if (d < other.distance) other = { alias, distance: d };
  }

  const near = Math.abs(best.distance - threshold) <= nearBand;
  const longEnough = t.length >= MIN_FUZZY_LENGTH;
  if (longEnough && best.distance <= threshold && best.distance < other.distance) {
    return { verdict: 'fuzzy', ...best, near_threshold: near, closer_to: null };
  }
  return {
    verdict: 'wrong', ...best, near_threshold: longEnough && near,
    closer_to: other.distance <= best.distance ? other.alias : null,
  };
}

// Students sometimes write "NADH + H+" as one item. Split on a plus sign that has spaces
// around it, which keeps the charge in "NAD+" and "Mg2+".
export function splitItems(text) {
  return String(text || '').split(/\s\+\s|,|;|\n/).map((s) => s.trim()).filter(Boolean);
}

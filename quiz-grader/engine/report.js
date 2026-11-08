// Phase 0 comparison: automatic points vs. the instructor's hand grades.

/** Minimal CSV parser (handles quoted fields). Returns an array of row objects keyed by header. */
export function parseCSV(text) {
  const rows = [];
  let row = [], field = '', q = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') q = false;
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((v) => v.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((v) => v.trim() !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

const csvCell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
export const toCSV = (header, rows) => [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';

/** Hand-grade template: one row per scanned page, one column per graded slot (all versions). */
export function handGradeTemplate(pageCount, slotIds, defaultVersion = '') {
  const rows = Array.from({ length: pageCount }, (_, i) => [i + 1, defaultVersion, ...slotIds.map(() => '')]);
  return toCSV(['page', 'version', ...slotIds], rows);
}

/** { pageNumber: { version, grades: { slot_id: number } } } from the filled-in CSV. Empty cells are skipped. */
export function readHandGrades(csvText) {
  const out = {};
  for (const r of parseCSV(csvText)) {
    const page = Number(r.page);
    if (!Number.isFinite(page)) continue;
    const grades = {};
    for (const [k, v] of Object.entries(r)) {
      if (k === 'page' || k === 'version' || v === '') continue;
      const n = Number(v);
      if (Number.isFinite(n)) grades[k] = n;
    }
    out[page] = { version: r.version || '', grades };
  }
  return out;
}

const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
const TYPE_LABEL = { text: 'Enzyme names', cofactor_set: 'Cofactors', structure: 'Structures' };

/**
 * pages: [{ page, version, results: [slotResult], cost, seconds }]
 * hand:  output of readHandGrades
 */
export function compare(pages, hand, { tolerance = 0.01 } = {}) {
  const byType = {};
  const disagreements = [];
  const flagCounts = {};
  for (const p of pages) {
    const h = hand[p.page]?.grades || {};
    for (const r of p.results) {
      if (r.type === 'identity') continue;
      for (const f of r.flags || []) flagCounts[f] = (flagCounts[f] || 0) + 1;
      const t = (byType[r.type] ||= { type: r.type, label: TYPE_LABEL[r.type] || r.type, compared: 0, agree: 0, auto_high: 0, auto_low: 0, flagged: 0, unflagged: 0, unflagged_agree: 0, flagged_disagree: 0, slots: 0 });
      t.slots++;
      if (r.needs_review) t.flagged++;
      if (!(r.slot_id in h)) continue;
      t.compared++;
      const diff = r.points_auto - h[r.slot_id];
      const agree = Math.abs(diff) <= tolerance;
      if (agree) t.agree++;
      else if (diff > 0) t.auto_high++;
      else t.auto_low++;
      if (r.needs_review) { if (!agree) t.flagged_disagree++; }
      else { t.unflagged++; if (agree) t.unflagged_agree++; }
      if (!agree) disagreements.push({ page: p.page, version: p.version, hand: h[r.slot_id], ...r });
    }
  }
  const types = Object.values(byType).map((t) => ({
    ...t,
    agreement_pct: pct(t.agree, t.compared),
    // After review: flagged slots get a human decision, so only unflagged disagreements remain wrong.
    after_review_pct: pct(t.compared - (t.unflagged - t.unflagged_agree), t.compared),
    review_pct: pct(t.flagged, t.slots),
  }));
  const cost = pages.reduce((a, p) => a + (p.cost || 0), 0);
  const seconds = pages.reduce((a, p) => a + (p.seconds || 0), 0);
  const n = pages.length || 1;
  return {
    pages: pages.length,
    types,
    disagreements,
    flagCounts,
    cost_total: cost,
    cost_per_page: cost / n,
    cost_250: (cost / n) * 250,
    seconds_per_page: seconds / n,
  };
}

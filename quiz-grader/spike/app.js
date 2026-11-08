// Phase 0 test page: read filled quizzes, score them, compare with hand grades.
import { gradedSlots, scoreSlot } from '../engine/score.js';
import { buildRequest, parseResponse, costOf, PROMPT_VERSION } from '../engine/prompts.js';
import { readHandGrades, handGradeTemplate, compare, toCSV } from '../engine/report.js';
import { fileToPages, estimateShift, boxRect, cropCanvas, newInk, encode, drawOverlay } from '../engine/image.js';
import { makeClient, send, clearCache, describeError } from '../engine/api.js';

const YAML = 'https://cdn.jsdelivr.net/npm/js-yaml@4.1.0/+esm';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  layout: null, key: null, assessment: null,
  template: null, templateFile: null,
  scans: [], // [{ canvas, shift, label }]
  hand: {},
  view: 0,
  run: null, // { pages: [...], stop: false }
};

let yamlLib;
async function parseYAML(text) {
  yamlLib ||= (await import(YAML)).default;
  return yamlLib.load(text);
}

function setStatus(id, text, kind = '') {
  const el = $(id);
  el.textContent = text;
  el.className = 'st ' + kind;
}

// ---------- settings ----------
const SETTINGS = ['textModel', 'textEffort', 'structModel', 'structEffort', 'hints', 'fuzzy', 'confidence', 'blankInk', 'concurrency', 'rememberKey'];
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem('qgSettings') || '{}');
    for (const id of SETTINGS) if (id in s) { const el = $(id); if (el.type === 'checkbox') el.checked = s[id]; else el.value = s[id]; }
    if ($('rememberKey').checked) $('apiKey').value = localStorage.getItem('qgApiKey') || '';
  } catch { /* defaults */ }
}
function saveSettings() {
  try {
    const s = {};
    for (const id of SETTINGS) { const el = $(id); s[id] = el.type === 'checkbox' ? el.checked : el.value; }
    localStorage.setItem('qgSettings', JSON.stringify(s));
    if ($('rememberKey').checked) localStorage.setItem('qgApiKey', $('apiKey').value.trim());
    else localStorage.removeItem('qgApiKey');
  } catch { /* storage blocked */ }
}
function settings() {
  return {
    textModel: $('textModel').value, textEffort: $('textEffort').value,
    structModel: $('structModel').value, structEffort: $('structEffort').value,
    hints: $('hints').checked,
    fuzzyThreshold: Number($('fuzzy').value), confidenceThreshold: Number($('confidence').value),
    blankInk: Number($('blankInk').value), concurrency: Math.max(1, Math.min(8, Number($('concurrency').value) || 3)),
  };
}

// ---------- files ----------
async function loadDefault(path, target, statusId) {
  try {
    const res = await fetch(path);
    if (!res.ok) throw new Error(res.status);
    state[target] = await parseYAML(await res.text());
    setStatus(statusId, `default: ${path.split('/').pop()}`, 'ok');
  } catch (e) {
    setStatus(statusId, `couldn't load default (${e.message}); choose a file`, 'err');
  }
  refresh();
}

async function onYAMLFile(input, target, statusId, check) {
  const f = input.files[0];
  if (!f) return;
  try {
    const obj = await parseYAML(await f.text());
    const problem = check(obj);
    if (problem) throw new Error(problem);
    state[target] = obj;
    setStatus(statusId, f.name, 'ok');
  } catch (e) {
    setStatus(statusId, `${f.name}: ${e.message}`, 'err');
  }
  refresh();
}

async function loadTemplate() {
  const f = $('fTemplate').files[0];
  if (!f) return;
  setStatus('sTemplate', 'reading…');
  try {
    const pages = await fileToPages(f);
    const n = Math.min(Math.max(1, Number($('templatePage').value) || 1), pages.length);
    state.template = pages[n - 1];
    setStatus('sTemplate', `${f.name}, page ${n} of ${pages.length}`, 'ok');
  } catch (e) {
    state.template = null;
    setStatus('sTemplate', `${f.name}: ${e.message}`, 'err');
  }
  realign();
}

async function loadScans() {
  const files = [...$('fScans').files];
  if (!files.length) return;
  setStatus('sScans', 'reading…');
  const scans = [];
  try {
    for (const f of files) {
      const pages = await fileToPages(f);
      pages.forEach((c, i) => scans.push({ canvas: c, shift: { dx: 0, dy: 0 }, label: pages.length > 1 ? `${f.name} p${i + 1}` : f.name }));
    }
    state.scans = scans;
    state.view = 0;
    setStatus('sScans', `${scans.length} page${scans.length === 1 ? '' : 's'} from ${files.length} file${files.length === 1 ? '' : 's'}`, 'ok');
  } catch (e) {
    setStatus('sScans', e.message, 'err');
  }
  realign();
}

function realign() {
  for (const s of state.scans) s.shift = state.template ? estimateShift(s.canvas, state.template) : { dx: 0, dy: 0 };
  refresh();
}

async function loadHand() {
  const f = $('fHand').files[0];
  if (!f) return;
  state.hand = readHandGrades(await f.text());
  const n = Object.keys(state.hand).length;
  setStatus('sHand', `${f.name}: ${n} page${n === 1 ? '' : 's'} of grades`, n ? 'ok' : 'err');
  if (state.run?.pages?.length) renderReport();
}

const checkKey = (o) => (!o?.steps ? 'no "steps" section; is this an answer key?' : null);
const checkLayout = (o) => (!Array.isArray(o?.slots) ? 'no "slots" list; is this a layout?' : o.slots.some((s) => !s.box) ? 'some slots have no box yet' : null);
const checkAssessment = (o) => (!o?.versions ? 'no "versions" section; is this an assessment?' : null);

// ---------- view ----------
function versionFor(pageNo) {
  return state.hand[pageNo]?.version || $('defaultVersion').value;
}

function refresh() {
  // version picker
  const versions = Object.keys(state.assessment?.versions || {});
  const sel = $('defaultVersion');
  if (sel.dataset.v !== versions.join()) {
    const cur = sel.value;
    sel.innerHTML = versions.map((v) => `<option>${esc(v)}</option>`).join('');
    if (versions.includes(cur)) sel.value = cur;
    sel.dataset.v = versions.join();
  }
  $('dlTemplate').disabled = !(state.layout && state.assessment);
  $('templateNote').textContent = state.scans.length ? `${state.scans.length} rows, one per scanned page` : 'Load scans first to get one row per page';

  const n = state.scans.length;
  $('prevPage').disabled = $('nextPage').disabled = n < 2;
  if (n && state.layout) {
    const s = state.scans[state.view];
    const pageNo = state.view + 1;
    let slots = state.layout.slots;
    try { if (state.assessment) slots = gradedSlots(state.layout, state.assessment, versionFor(pageNo)); } catch { /* show all */ }
    $('overlayImg').src = drawOverlay(s.canvas, slots, s.shift).toDataURL('image/jpeg', 0.8);
    $('overlayWrap').hidden = false;
    const shift = state.template ? `shifted ${(s.shift.dx * 100).toFixed(1)}% across, ${(s.shift.dy * 100).toFixed(1)}% down` : 'load the blank quiz to line pages up';
    $('pageLabel').textContent = `Page ${pageNo} of ${n} · version ${versionFor(pageNo)} · ${shift}`;
  } else {
    $('overlayWrap').hidden = true;
    $('pageLabel').textContent = n ? 'Load a layout to see boxes' : 'No scans loaded';
  }

  const ready = state.layout && state.key && state.assessment && state.template && n && !state.run?.active;
  $('runBtn').disabled = !ready;
  if (!state.run?.active) {
    const missing = [!state.template && 'blank quiz', !state.key && 'answer key', !n && 'scans', !state.layout && 'layout', !state.assessment && 'assessment'].filter(Boolean);
    if (missing.length) { $('runStatus').textContent = `Still needed: ${missing.join(', ')}`; $('runStatus').className = 'status'; }
    else if ($('runStatus').textContent.startsWith('Still needed')) $('runStatus').textContent = '';
  }
}

// ---------- run ----------
function parseRange(text, n) {
  const t = text.trim().toLowerCase();
  if (!t || t === 'all') return Array.from({ length: n }, (_, i) => i + 1);
  const out = new Set();
  for (const part of t.split(',')) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) throw new Error(`Couldn't read page range "${part.trim()}"`);
    const a = Number(m[1]), b = Number(m[2] || m[1]);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (i >= 1 && i <= n) out.add(i);
  }
  return [...out].sort((a, b) => a - b);
}

async function processPage(client, pageNo, opts) {
  const scan = state.scans[pageNo - 1];
  const version = versionFor(pageNo);
  const slots = gradedSlots(state.layout, state.assessment, version).filter((s) => s.box);
  const crops = slots.map((slot) => {
    const c = cropCanvas(scan.canvas, boxRect(slot.box, scan.canvas, scan.shift));
    const extraInk = newInk(c, cropCanvas(state.template, boxRect(slot.box, state.template)));
    return { slot, extraInk, blank: slot.type !== 'identity' && extraInk < opts.blankInk, ...encode(c) };
  });

  const groups = [
    ['text', crops.filter((c) => !c.blank && c.slot.type !== 'structure'), opts.textModel, opts.textEffort],
    ['structure', crops.filter((c) => !c.blank && c.slot.type === 'structure'), opts.structModel, opts.structEffort],
  ].filter((g) => g[1].length);

  const reads = {};
  let cost = 0, seconds = 0, cachedAll = true;
  const calls = await Promise.all(groups.map(async ([kind, list, model, effort]) => {
    const params = buildRequest(kind, list, state.key, { model, effort, hints: opts.hints });
    try {
      const r = await send(client, params);
      return { kind, list, model, ...r };
    } catch (e) {
      return { kind, list, model, error: describeError(e), fatal: e?.status === 401 || e?.status === 404 };
    }
  }));
  for (const call of calls) {
    const ids = call.list.map((c) => c.slot.id);
    if (call.error) {
      for (const id of ids) reads[id] = { error: call.error };
      if (call.fatal) throw new Error(call.error);
      cachedAll = false;
      continue;
    }
    Object.assign(reads, parseResponse(call.message, ids));
    cost += costOf(call.model, call.message.usage) || 0;
    seconds = Math.max(seconds, call.seconds || 0); // the two requests run side by side
    if (!call.cached) cachedAll = false;
  }

  const results = crops.map((c) => {
    const read = c.blank ? { blank: true, confidence: 1 } : reads[c.slot.id];
    const r = scoreSlot(c.slot, read, state.key, state.assessment, opts);
    // A box skipped as blank that still has some new ink might hold a faint answer: send it to review.
    if (c.blank && c.extraInk >= opts.blankInk / 2) { r.flags = [...r.flags, 'maybe_not_blank']; r.needs_review = true; }
    return { ...r, crop: c.url, extra_ink: Math.round(c.extraInk * 10000) / 10000, skipped_blank: c.blank };
  });
  return { page: pageNo, label: scan.label, version, shift: scan.shift, results, cost, seconds, cached: cachedAll };
}

async function run() {
  saveSettings();
  const apiKey = $('apiKey').value.trim();
  if (!apiKey) { $('runStatus').textContent = 'Enter an API key first.'; $('runStatus').className = 'status err'; return; }
  let pages;
  try { pages = parseRange($('pageRange').value, state.scans.length); } catch (e) { $('runStatus').textContent = e.message; $('runStatus').className = 'status err'; return; }
  if (!pages.length) { $('runStatus').textContent = 'No pages in that range.'; $('runStatus').className = 'status err'; return; }

  const opts = settings();
  const client = await makeClient(apiKey);
  state.run = { active: true, stop: false, pages: [], settings: opts, started: new Date().toISOString() };
  $('runBtn').disabled = true;
  $('stopBtn').disabled = false;
  const status = (t, k = '') => { $('runStatus').textContent = t; $('runStatus').className = 'status ' + k; };
  status(`Reading 0 of ${pages.length}…`);

  const queue = [...pages];
  let done = 0, fatal = null;
  const worker = async () => {
    while (queue.length && !state.run.stop && !fatal) {
      const p = queue.shift();
      try {
        state.run.pages.push(await processPage(client, p, opts));
      } catch (e) {
        fatal = e.message;
      }
      done++;
      status(`Reading ${done} of ${pages.length}…`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency, pages.length) }, worker));
  state.run.pages.sort((a, b) => a.page - b.page);
  state.run.active = false;
  $('stopBtn').disabled = true;
  if (fatal) status(`Stopped: ${fatal}`, 'err');
  else if (state.run.stop) status(`Stopped after ${state.run.pages.length} page(s).`);
  else status(`Done: ${state.run.pages.length} page(s).`, 'ok');
  refresh();
  if (state.run.pages.length) renderReport();
}

// ---------- report ----------
const money = (x) => (x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`);
const pctCell = (v) => (v == null ? '—' : `${v}%`);

function readSummary(r) {
  const read = r.read || {};
  if (r.status === 'error') return `<span class="bad">Error: ${esc(r.error)}</span>`;
  if (r.skipped_blank) return `Blank (skipped model; extra ink ${r.extra_ink})`;
  if (read.blank) return 'Model saw it as blank';
  if (r.type === 'text' || r.type === 'identity') {
    const m = r.match ? ` · ${r.match.verdict}${r.match.alias ? ` → "${esc(r.match.alias)}"` : ''}${r.match.distance ? ` (distance ${r.match.distance.toFixed(2)})` : ''}` : '';
    return `Read "<b>${esc(read.transcription)}</b>"${m}`;
  }
  if (r.type === 'cofactor_set') {
    const items = (read.items || []).map((i) => `${esc(i.text)} <span class="tag">${esc(i.side)}</span>`).join(' ') || 'nothing';
    const groups = (r.groups || []).map((g) => `${g.ok ? '✓' : '✗'} ${esc(g.answer)} (${g.side})`).join(', ');
    return `Read: ${items}<br>Groups: ${groups}${r.extras?.length ? `<br>Extra: ${esc(r.extras.join(', '))}` : ''}`;
  }
  if (r.type === 'structure') {
    const feats = (r.features || []).map((f) => `${f.answer ? '✓' : '✗'} ${esc(f.feature)}`).join('<br>');
    return `Drawn: "${esc(read.description)}"<br>${feats}`;
  }
  return '';
}

function renderReport() {
  const pages = state.run.pages;
  const rep = compare(pages, state.hand);
  const hasHand = rep.types.some((t) => t.compared);
  const opts = state.run.settings;
  const s = [];
  s.push(`<p class="hint">${pages.length} page(s) · text: ${esc(opts.textModel)} (${esc(opts.textEffort)}) · structures: ${esc(opts.structModel)} (${esc(opts.structEffort)}) · expected-answer hints ${opts.hints ? 'on' : 'off'} · prompt ${PROMPT_VERSION}</p>`);
  s.push('<div class="stats">');
  s.push(`<div class="stat"><div class="v">${money(rep.cost_per_page)}</div><div class="k">per page</div></div>`);
  s.push(`<div class="stat"><div class="v">${money(rep.cost_250)}</div><div class="k">estimated for 250 papers</div></div>`);
  s.push(`<div class="stat"><div class="v">${rep.seconds_per_page.toFixed(1)}s</div><div class="k">model time per page</div></div>`);
  const flagged = pages.reduce((a, p) => a + p.results.filter((r) => r.needs_review && r.type !== 'identity').length, 0);
  const total = pages.reduce((a, p) => a + p.results.filter((r) => r.type !== 'identity').length, 0);
  s.push(`<div class="stat"><div class="v">${flagged} / ${total}</div><div class="k">slots flagged for review</div></div>`);
  s.push('</div>');

  if (!hasHand) {
    s.push('<p class="hint">Load your hand grades (step 2) to see agreement. The readings below are still useful for spotting problems.</p>');
  }
  s.push('<div class="table-wrap"><table><thead><tr><th>Slot type</th><th class="num">Compared</th><th class="num">Agree</th><th class="num">After review</th><th class="num">Flagged</th><th class="num">Auto too high</th><th class="num">Auto too low</th></tr></thead><tbody>');
  for (const t of rep.types) {
    s.push(`<tr><td>${esc(t.label)}</td><td class="num">${t.compared}</td><td class="num">${pctCell(t.agreement_pct)}</td><td class="num">${pctCell(t.after_review_pct)}</td><td class="num">${pctCell(t.review_pct)}</td><td class="num">${t.auto_high}</td><td class="num">${t.auto_low}</td></tr>`);
  }
  s.push('</tbody></table></div>');
  s.push('<p class="hint" style="margin-top:8px">"After review" assumes you fix every flagged slot, so only unflagged disagreements remain wrong. The goal in the spec is 98% or better for enzyme names.</p>');

  const flags = Object.entries(rep.flagCounts).sort((a, b) => b[1] - a[1]);
  if (flags.length) s.push(`<p class="hint">Flags raised: ${flags.map(([f, n]) => `<span class="tag warn">${esc(f)} ×${n}</span>`).join(' ')}</p>`);

  if (hasHand) {
    s.push(`<h3 style="margin:18px 0 4px">Disagreements (${rep.disagreements.length})</h3>`);
    if (!rep.disagreements.length) s.push('<p class="hint">None. The automatic points matched your hand grades on every compared slot.</p>');
    for (const d of rep.disagreements) {
      s.push(`<div class="fail"><img src="${d.crop}" alt="Crop of ${esc(d.slot_id)}" loading="lazy"><div class="meta"><b>Page ${d.page} · ${esc(d.slot_id)}</b> · auto <b>${d.points_auto}</b>, you <b>${d.hand}</b> (of ${d.max_points})${d.needs_review ? ' · <span class="tag warn">flagged</span>' : ' · <span class="tag">not flagged</span>'}<br>${readSummary(d)}${d.flags?.length ? `<br>${d.flags.map((f) => `<span class="tag">${esc(f)}</span>`).join('')}` : ''}${d.read?.confidence != null ? ` <span class="tag">confidence ${d.read.confidence}</span>` : ''}</div></div>`);
    }
  }

  s.push('<details><summary>Every reading, page by page</summary>');
  for (const p of pages) {
    s.push(`<details><summary>Page ${p.page} (${esc(p.label)}) · version ${esc(p.version)} · ${money(p.cost)}${p.cached ? ' · cached' : ''}</summary>`);
    for (const r of p.results) {
      const hand = state.hand[p.page]?.grades?.[r.slot_id];
      s.push(`<div class="fail"><img src="${r.crop}" alt="Crop of ${esc(r.slot_id)}" loading="lazy"><div class="meta"><b>${esc(r.slot_id)}</b>${r.type !== 'identity' ? ` · auto <b>${r.points_auto}</b>${hand != null ? `, you <b>${hand}</b>` : ''} (of ${r.max_points})` : ''}${r.needs_review ? ' · <span class="tag warn">review</span>' : ''}<br>${readSummary(r)}${r.flags?.length ? `<br>${r.flags.map((f) => `<span class="tag">${esc(f)}</span>`).join('')}` : ''}${r.read?.confidence != null ? ` <span class="tag">confidence ${r.read.confidence}</span>` : ''}</div></div>`);
    }
    s.push('</details>');
  }
  s.push('</details>');

  $('report').innerHTML = s.join('');
  $('reportSection').hidden = false;
}

function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function resultsCSV() {
  const rows = [];
  for (const p of state.run.pages) {
    for (const r of p.results) {
      const read = r.read || {};
      const what = r.type === 'cofactor_set' ? (read.items || []).map((i) => `${i.text}[${i.side}]`).join(' ')
        : r.type === 'structure' ? read.description || '' : read.transcription || '';
      rows.push([p.page, p.version, r.slot_id, r.type, r.skipped_blank ? 'blank_skipped' : r.status, what, read.confidence ?? '', r.points_auto ?? '', state.hand[p.page]?.grades?.[r.slot_id] ?? '', r.max_points, r.needs_review ? 'yes' : '', (r.flags || []).join(' '), r.extra_ink]);
    }
  }
  return toCSV(['page', 'version', 'slot_id', 'type', 'status', 'read', 'confidence', 'points_auto', 'points_hand', 'max_points', 'needs_review', 'flags', 'extra_ink'], rows);
}

// ---------- wire up ----------
loadSettings();
for (const id of SETTINGS) $(id).addEventListener('change', saveSettings);
$('apiKey').addEventListener('change', saveSettings);
$('fTemplate').addEventListener('change', loadTemplate);
$('templatePage').addEventListener('change', loadTemplate);
$('fScans').addEventListener('change', loadScans);
$('fHand').addEventListener('change', loadHand);
$('fKey').addEventListener('change', (e) => onYAMLFile(e.target, 'key', 'sKey', checkKey));
$('fLayout').addEventListener('change', (e) => onYAMLFile(e.target, 'layout', 'sLayout', checkLayout));
$('fAssessment').addEventListener('change', (e) => onYAMLFile(e.target, 'assessment', 'sAssessment', checkAssessment));
$('defaultVersion').addEventListener('change', refresh);
$('prevPage').addEventListener('click', () => { state.view = (state.view - 1 + state.scans.length) % state.scans.length; refresh(); });
$('nextPage').addEventListener('click', () => { state.view = (state.view + 1) % state.scans.length; refresh(); });
$('runBtn').addEventListener('click', run);
$('stopBtn').addEventListener('click', () => { if (state.run) state.run.stop = true; $('stopBtn').disabled = true; });
$('clearCacheBtn').addEventListener('click', async () => { await clearCache(); $('runStatus').textContent = 'Cached responses cleared.'; $('runStatus').className = 'status'; });
$('dlTemplate').addEventListener('click', () => {
  const ids = [...new Set(Object.keys(state.assessment.versions).flatMap((v) => gradedSlots(state.layout, state.assessment, v)).filter((s) => s.type !== 'identity').map((s) => s.id))];
  download('hand-grades.csv', handGradeTemplate(state.scans.length || 20, ids, $('defaultVersion').value), 'text/csv');
});
$('dlResults').addEventListener('click', () => download('quiz-grader-results.csv', resultsCSV(), 'text/csv'));
$('dlJson').addEventListener('click', () => download('quiz-grader-results.json', JSON.stringify({ settings: state.run.settings, prompt_version: PROMPT_VERSION, pages: state.run.pages.map((p) => ({ ...p, results: p.results.map(({ crop, ...r }) => r) })) }, null, 2), 'application/json'));
$('dlReport').addEventListener('click', () => {
  const css = document.querySelector('style').textContent;
  download('quiz-grader-report.html', `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Quiz Grader Report</title><style>${css}</style></head><body><div class="app"><h1>Quiz Grader: Phase 0 report</h1><p class="lead">${esc(new Date().toLocaleString())}</p><section>${$('report').innerHTML}</section></div></body></html>`, 'text/html');
});

loadDefault('../layouts/glycolysis-template-v1.yaml', 'layout', 'sLayout');
loadDefault('../assessments/glycolysis-quiz.yaml', 'assessment', 'sAssessment');
refresh();

// Builds the model requests. The model transcribes and answers yes/no questions; it never grades.
import { lookup, parseRef } from './score.js';

export const PROMPT_VERSION = 'p0-1';

const SYSTEM = `You read handwriting on photographed or scanned biochemistry quizzes.
Students fill in a printed metabolic pathway: enzyme names on blank lines, cofactors at the ends of curved arrows, and drawings of molecules.
You are a transcriber, not a grader. Report exactly what the student wrote, including misspellings and wrong answers.
When you are told the expected answer, use it only to decode hard-to-read letters. If the writing says something else, even a closely related enzyme or molecule, transcribe what is written.
Each image is a crop of one region of the page and may include parts of neighbouring regions; read only the part described for that image.
Report confidence from 0 to 1 for how sure you are of the reading itself (not whether the answer is right).`;

const SIDE_WORDS = {
  top: 'the end of the curve near the top, where the curve starts (no arrowhead)',
  bottom: 'the end of the curve near the bottom, where the curve starts (no arrowhead)',
  left: 'the left end of the curve, where it starts (no arrowhead)',
  right: 'the right end of the curve, where it starts (no arrowhead)',
};

function stepPhrase(key, ref) {
  const { id } = parseRef(ref);
  const step = key.steps?.[id];
  const name = (iid) => key.intermediates?.[iid]?.name || iid;
  if (!step) return `step ${id}`;
  return `step ${id} (${(step.from || []).map(name).join(' + ')} → ${(step.to || []).map(name).join(' + ')})`;
}

/** The instruction text that sits next to one slot's image. */
export function slotInstruction(slot, key, { hints = true } = {}) {
  const target = lookup(key, slot.ref);
  if (slot.type === 'identity') {
    return `Slot ${slot.id}: the student's ${parseRef(slot.ref).id} written on the line. Transcribe it. Set blank=true if nothing is written.`;
  }
  if (slot.type === 'text') {
    let s = `Slot ${slot.id}: the enzyme name written on the horizontal blank line next to the straight arrow for ${stepPhrase(key, slot.ref)}. Ignore cofactors written at the ends of any curved arrow. Transcribe the enzyme name exactly as written. Leave items empty.`;
    if (hints && target?.accept?.length) s += ` Expected answer, for decoding handwriting only: "${target.accept[0]}" (abbreviations such as ${target.accept.slice(1, 4).map((a) => `"${a}"`).join(', ') || 'none'} are also common).`;
    return s;
  }
  if (slot.type === 'cofactor_set') {
    const inEnd = SIDE_WORDS[slot.in_end] || SIDE_WORDS.top;
    return `Slot ${slot.id}: cofactors for ${stepPhrase(key, slot.ref)}, written at the ends of the curved arrow beside the straight arrow. ` +
      `Items written at ${inEnd} are side "in". Items written at the arrowhead end of the curve are side "out". ` +
      `Use side "unclear" if you cannot tell. List every separate item (e.g. "NADH" and "H+" are two items). ` +
      `Ignore the enzyme name on the horizontal line. Leave transcription empty.`;
  }
  if (slot.type === 'structure') {
    const feats = (target?.features || []).map((f, i) => `  ${i}. ${f}`).join('\n');
    return `Slot ${slot.id}: a hand-drawn chemical structure. Describe in one line what is drawn, then answer each yes/no question about the drawing itself (not about what the molecule should be):\n${feats}\n` +
      `Fischer, Haworth and line-angle drawings are all acceptable. Answer every question by its number. Set blank=true if nothing is drawn.`;
  }
  return `Slot ${slot.id}: transcribe what is written.`;
}

const TEXT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['slots'],
  properties: {
    slots: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['slot_id', 'blank', 'transcription', 'items', 'confidence'],
        properties: {
          slot_id: { type: 'string' },
          blank: { type: 'boolean' },
          transcription: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['text', 'side'],
              properties: { text: { type: 'string' }, side: { type: 'string', enum: ['in', 'out', 'unclear'] } },
            },
          },
          confidence: { type: 'number' },
        },
      },
    },
  },
};

const STRUCTURE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['slots'],
  properties: {
    slots: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['slot_id', 'blank', 'description', 'features', 'confidence'],
        properties: {
          slot_id: { type: 'string' },
          blank: { type: 'boolean' },
          description: { type: 'string' },
          features: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['index', 'answer', 'confidence'],
              properties: { index: { type: 'integer' }, answer: { type: 'boolean' }, confidence: { type: 'number' } },
            },
          },
          confidence: { type: 'number' },
        },
      },
    },
  },
};

/**
 * One request for a group of slots from the same page.
 * `crops` is [{ slot, mediaType, data (base64) }]. `kind` is 'text' (text, cofactor, identity) or 'structure'.
 */
export function buildRequest(kind, crops, key, { model, effort, hints = true, maxTokens = 8000 }) {
  const content = [];
  for (const c of crops) {
    content.push({ type: 'text', text: slotInstruction(c.slot, key, { hints }) });
    content.push({ type: 'image', source: { type: 'base64', media_type: c.mediaType, data: c.data } });
  }
  content.push({ type: 'text', text: `Return one entry per slot, using these slot_ids: ${crops.map((c) => c.slot.id).join(', ')}.` });
  return {
    model,
    max_tokens: maxTokens,
    system: SYSTEM,
    messages: [{ role: 'user', content }],
    output_config: { effort, format: { type: 'json_schema', schema: kind === 'structure' ? STRUCTURE_SCHEMA : TEXT_SCHEMA } },
  };
}

/** Pull per-slot reads out of a response. Missing slots come back as errors so they get reviewed. */
export function parseResponse(message, slotIds) {
  if (message.stop_reason === 'refusal') return Object.fromEntries(slotIds.map((id) => [id, { error: 'model declined' }]));
  if (message.stop_reason === 'max_tokens') return Object.fromEntries(slotIds.map((id) => [id, { error: 'response cut off (max_tokens)' }]));
  const text = (message.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  let parsed;
  try { parsed = JSON.parse(text); } catch { return Object.fromEntries(slotIds.map((id) => [id, { error: 'unparseable response' }])); }
  const out = {};
  for (const id of slotIds) {
    const r = (parsed.slots || []).find((s) => s.slot_id === id);
    out[id] = r || { error: 'slot missing from response' };
  }
  return out;
}

// $ per million tokens (input, output). Thinking tokens bill as output.
export const PRICES = {
  'claude-haiku-5-5': [0.10, 0.50],
  'claude-sonnet-5-5': [2, 10],
  'claude-opus-5-5': [4, 20],
};

export function costOf(model, usage) {
  const p = PRICES[model];
  if (!p || !usage) return null;
  const input = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) * 1.25 + (usage.cache_read_input_tokens || 0) * 0.1;
  return (input * p[0] + (usage.output_tokens || 0) * p[1]) / 1e6;
}

// Zero-dependency pure TypeScript Model2Vec (minishlab/blink-8M) WordPiece tokenizer,
// int4/int8 quantized binary codec, semantic taste phrase parser, and multi-interest scorer.
// Shared directly by both Node (engine/service.ts) and the browser (web/client.ts, web/app.ts).

export interface SemanticModel {
  readonly dim: number;
  readonly vocabSize: number;
  readonly bits: 4 | 8;
  tokenize(text: string): number[];
  embed(text: string): Float32Array;
  embedItem(item: { title?: string; body?: string; tags?: string[] }): { vec: Float32Array; titleVec: Float32Array };
}

export interface SemanticVectorEntry {
  sig: string;
  vec: Float32Array;
  titleVec: Float32Array;
}

export interface SemanticTastePhrase {
  text: string;
  vec: Float32Array;
  strong?: boolean;
}

export interface SemanticExample {
  id: string;
  vec: Float32Array;
  weight: number;
}

export interface SemanticContext {
  model: SemanticModel;
  positivePhrases: SemanticTastePhrase[];
  negativePhrases: SemanticTastePhrase[];
  positiveExamples: SemanticExample[];
  negativeExamples: SemanticExample[];
  itemVectors: Map<string, SemanticVectorEntry>;
}

const MAGIC_Q4 = 0x3456324d; // 'M2V4' little-endian
const MAGIC_Q8 = 0x3856324d; // 'M2V8' little-endian
const HEADER_BYTES = 16;

function align4(n: number): number {
  return (n + 3) & ~3;
}

export function cosineSim(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}

export function encodeModel2VecBinary(
  tokens: string[],
  floatWeights: Float32Array,
  dim: number,
  bits: 4 | 8 = 4
): Uint8Array {
  const vocabSize = tokens.length;
  if (dim <= 0 || (bits === 4 && dim % 2 !== 0)) throw new Error('Invalid Model2Vec dimensions.');
  if (floatWeights.length < vocabSize * dim) throw new Error('Weight buffer smaller than vocabSize * dim.');

  const vocabBytes = new TextEncoder().encode(tokens.join('\n'));
  const vocabPadded = align4(vocabBytes.byteLength);
  const scalesOffset = HEADER_BYTES + vocabPadded;
  const scalesBytes = vocabSize * 4;
  const weightsOffset = scalesOffset + scalesBytes;
  const stride = bits === 4 ? dim >>> 1 : dim;
  const totalBytes = weightsOffset + vocabSize * stride;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  view.setUint32(0, bits === 4 ? MAGIC_Q4 : MAGIC_Q8, true);
  view.setUint32(4, vocabSize, true);
  view.setUint32(8, dim, true);
  view.setUint32(12, vocabBytes.byteLength, true);
  out.set(vocabBytes, HEADER_BYTES);

  const scales = new Float32Array(out.buffer, scalesOffset, vocabSize);
  const qMax = bits === 4 ? 7 : 127;

  if (bits === 4) {
    for (let i = 0; i < vocabSize; i++) {
      const fBase = i * dim;
      let maxAbs = 0;
      for (let j = 0; j < dim; j++) {
        const a = Math.abs(floatWeights[fBase + j]);
        if (a > maxAbs) maxAbs = a;
      }
      scales[i] = maxAbs > 0 ? maxAbs / qMax : 0;
      const inv = maxAbs > 0 ? qMax / maxAbs : 0;
      const wBase = weightsOffset + i * stride;
      for (let j = 0; j < dim; j += 2) {
        const q0 = Math.max(-7, Math.min(7, Math.round(floatWeights[fBase + j] * inv))) + 7;
        const q1 = Math.max(-7, Math.min(7, Math.round(floatWeights[fBase + j + 1] * inv))) + 7;
        out[wBase + (j >>> 1)] = (q0 & 0x0f) | ((q1 & 0x0f) << 4);
      }
    }
  } else {
    const q8 = new Int8Array(out.buffer, weightsOffset, vocabSize * dim);
    for (let i = 0; i < vocabSize; i++) {
      const fBase = i * dim;
      let maxAbs = 0;
      for (let j = 0; j < dim; j++) {
        const a = Math.abs(floatWeights[fBase + j]);
        if (a > maxAbs) maxAbs = a;
      }
      scales[i] = maxAbs > 0 ? maxAbs / qMax : 0;
      const inv = maxAbs > 0 ? qMax / maxAbs : 0;
      for (let j = 0; j < dim; j++) {
        q8[fBase + j] = Math.max(-127, Math.min(127, Math.round(floatWeights[fBase + j] * inv)));
      }
    }
  }
  return out;
}

export function decodeModel2VecBinary(input: ArrayBuffer | Uint8Array): SemanticModel {
  const bytes = input instanceof Uint8Array
    ? (input.byteOffset === 0 && input.byteLength === input.buffer.byteLength
        ? input
        : input.slice())
    : new Uint8Array(input);
  if (bytes.byteLength < HEADER_BYTES) throw new Error('Truncated Model2Vec header.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== MAGIC_Q4 && magic !== MAGIC_Q8) throw new Error('Invalid Model2Vec magic header.');
  const bits: 4 | 8 = magic === MAGIC_Q4 ? 4 : 8;
  const vocabSize = view.getUint32(4, true);
  const dim = view.getUint32(8, true);
  const vocabByteLen = view.getUint32(12, true);
  if (!vocabSize || !dim || (bits === 4 && dim % 2 !== 0)) throw new Error('Invalid Model2Vec metadata.');

  const vocabPadded = align4(vocabByteLen);
  const scalesOffset = HEADER_BYTES + vocabPadded;
  const weightsOffset = scalesOffset + vocabSize * 4;
  const stride = bits === 4 ? dim >>> 1 : dim;
  if (bytes.byteLength < weightsOffset + vocabSize * stride) throw new Error('Truncated Model2Vec weight payload.');

  const tokenList = new TextDecoder().decode(bytes.subarray(HEADER_BYTES, HEADER_BYTES + vocabByteLen)).split('\n');
  if (tokenList.length !== vocabSize) throw new Error('Model2Vec vocabulary size mismatch.');

  const vocab = new Map<string, number>();
  for (let i = 0; i < vocabSize; i++) vocab.set(tokenList[i], i);

  const unkId = vocab.get('[UNK]') ?? -1;
  const specialIds = new Set<number>();
  for (const sp of ['[PAD]', '[UNK]', '[CLS]', '[SEP]', '[MASK]']) {
    const id = vocab.get(sp);
    if (id !== undefined) specialIds.add(id);
  }

  const scales = new Float32Array(bytes.buffer, bytes.byteOffset + scalesOffset, vocabSize);
  const packed = bits === 4 ? bytes.subarray(weightsOffset, weightsOffset + vocabSize * stride) : null;
  const q8 = bits === 8 ? new Int8Array(bytes.buffer, bytes.byteOffset + weightsOffset, vocabSize * dim) : null;

  function tokenize(text: string): number[] {
    const clean = String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const preTokens = clean.match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu);
    if (!preTokens?.length) return [];
    const ids: number[] = [];
    for (let t = 0; t < preTokens.length; t++) {
      const tok = preTokens[t];
      if (tok.length > 100) {
        if (unkId >= 0 && !specialIds.has(unkId)) ids.push(unkId);
        continue;
      }
      const direct = vocab.get(tok);
      if (direct !== undefined) {
        if (!specialIds.has(direct)) ids.push(direct);
        continue;
      }
      let start = 0;
      let bad = false;
      const subIds: number[] = [];
      while (start < tok.length) {
        let end = tok.length;
        let hit: number | undefined;
        while (start < end) {
          const piece = start > 0 ? '##' + tok.slice(start, end) : tok.slice(start, end);
          hit = vocab.get(piece);
          if (hit !== undefined) break;
          end--;
        }
        if (hit === undefined) { bad = true; break; }
        subIds.push(hit);
        start = end;
      }
      if (!bad) {
        for (let k = 0; k < subIds.length; k++) {
          if (!specialIds.has(subIds[k])) ids.push(subIds[k]);
        }
      }
    }
    return ids;
  }

  function embed(text: string): Float32Array {
    const ids = tokenize(text);
    const vec = new Float32Array(dim);
    if (!ids.length) return vec;
    if (packed) {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const s = scales[id];
        if (!s) continue;
        const base = id * stride;
        for (let j = 0, p = 0; p < stride; p++, j += 2) {
          const byte = packed[base + p];
          vec[j] += ((byte & 0x0f) - 7) * s;
          vec[j + 1] += (((byte >>> 4) & 0x0f) - 7) * s;
        }
      }
    } else if (q8) {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const s = scales[id];
        if (!s) continue;
        const base = id * dim;
        for (let j = 0; j < dim; j++) vec[j] += q8[base + j] * s;
      }
    }
    let normSq = 0;
    for (let j = 0; j < dim; j++) normSq += vec[j] * vec[j];
    const norm = Math.sqrt(normSq);
    if (norm > 1e-8) {
      const inv = 1 / norm;
      for (let j = 0; j < dim; j++) vec[j] *= inv;
    }
    return vec;
  }

  function embedItem(item: { title?: string; body?: string; tags?: string[] }) {
    const title = String(item?.title ?? '').trim();
    const body = String(item?.body ?? '').replace(/https?:\/\/\S+/gi, ' ').trim().slice(0, 260);
    const tags = Array.isArray(item?.tags) ? item.tags.slice(0, 8).join(' ') : '';
    const full = [title, title, body, tags].filter(Boolean).join(' ');
    return { vec: embed(full), titleVec: title ? embed(title) : new Float32Array(dim) };
  }

  return { dim, vocabSize, bits, tokenize, embed, embedItem };
}

/* ---------- Semantic taste phrase extraction & multi-interest context ---------- */

const CLAUSE_MARKERS = /(\b(?:don['’]t\s+(?:like|want|show|care(?:\s+about)?)|do\s+not\s+(?:like|want|show)|no more|less|fewer|avoid|hide|dislike|skip|no|not|more|prefer|enjoy|love|(?:i|we|but)\s+like)\b|[.!?;\n]+)/gi;
const NEG_CLAUSE_RE = /^(?:don|do not|no\b|not\b|less|fewer|avoid|hide|dislike|skip)/;
const SOFT_NEG_RE = /^(?:less|fewer)\b/;
const FILLER_EDGE_RE = /^(?:i|we|me|my|show|give|see|hear|about|of|to|on|the|a|an|some|any|such as|like|things|stuff|content|activity|posts?|articles?|blogs?|videos?)\b[\s:,-]*/i;
const GENERIC_PHRASES = new Set([
  'post', 'posts', 'blog', 'blogs', 'article', 'articles', 'essay', 'essays', 'writing',
  'paper', 'papers', 'video', 'videos', 'podcast', 'podcasts', 'review', 'reviews',
  'content', 'stuff', 'things', 'activity', 'routine', 'routine activity', 'commit', 'commits',
  'commit log', 'commit logs', 'github activity'
]);

function cleanPhrase(raw: string): string {
  let s = String(raw ?? '').replace(/\s+/g, ' ').trim().replace(/^[,:;\-–—\s]+|[,:;\-–—\s]+$/g, '');
  let prev = '';
  while (s && s !== prev) {
    prev = s;
    s = s.replace(FILLER_EDGE_RE, '').trim();
  }
  s = s.replace(/\b(?:such as|for example|e\.g\.?)\s*$/i, '').trim();
  return s;
}

export function extractTastePhrases(tasteText = ''): {
  positive: string[];
  negative: Array<{ text: string; strong: boolean }>;
} {
  const positive: string[] = [];
  const negative: Array<{ text: string; strong: boolean }> = [];
  const seenPos = new Set<string>();
  const seenNeg = new Set<string>();

  let sign = 1;
  let strongNeg = true;
  const parts = String(tasteText ?? '').split(CLAUSE_MARKERS);

  for (let i = 0; i < parts.length; i++) {
    const chunk = parts[i] ?? '';
    if (i % 2) {
      const low = chunk.toLowerCase();
      if (NEG_CLAUSE_RE.test(low)) {
        sign = -1;
        strongNeg = !SOFT_NEG_RE.test(low);
      } else {
        sign = 1;
      }
      continue;
    }
    // Split comma / "and" / "or" / "such as" lists into crisp per-topic phrases
    const pieces = chunk.split(/,|\b(?:and|or|such as)\b/i);
    for (const piece of pieces) {
      const cleaned = cleanPhrase(piece);
      const low = cleaned.toLowerCase();
      if (!cleaned || cleaned.length < 2 || GENERIC_PHRASES.has(low)) continue;
      if (sign > 0) {
        if (!seenPos.has(low)) { seenPos.add(low); positive.push(cleaned); }
      } else {
        if (!seenNeg.has(low)) { seenNeg.add(low); negative.push({ text: cleaned, strong: strongNeg }); }
      }
    }
  }
  return { positive: positive.slice(0, 12), negative: negative.slice(0, 12) };
}

export function getOrEmbedItem(
  model: SemanticModel,
  item: { id: string; title?: string; body?: string; tags?: string[] },
  cache: Map<string, SemanticVectorEntry>
): SemanticVectorEntry {
  const sig = `${String(item.title ?? '').length}:${String(item.body ?? '').length}:${(item.tags ?? []).length}`;
  const hit = cache.get(item.id);
  if (hit && hit.sig === sig) return hit;
  const { vec, titleVec } = model.embedItem(item);
  const entry: SemanticVectorEntry = { sig, vec, titleVec };
  cache.set(item.id, entry);
  return entry;
}

export function buildSemanticContext(
  model: SemanticModel | null | undefined,
  items: Array<{ id: string; title?: string; body?: string; tags?: string[] }>,
  {
    tasteText = '',
    votes = {},
    signals = null,
    cache = new Map<string, SemanticVectorEntry>()
  }: {
    tasteText?: string;
    votes?: Record<string, number>;
    signals?: { enabled?: boolean; items?: Record<string, { opens?: number; dwellSec?: number }> } | null;
    cache?: Map<string, SemanticVectorEntry>;
  } = {}
): SemanticContext | null {
  if (!model) return null;
  const itemVectors = cache;
  for (const item of items) {
    if (item?.id) getOrEmbedItem(model, item, itemVectors);
  }

  const phrases = extractTastePhrases(tasteText);
  const positivePhrases: SemanticTastePhrase[] = [];
  for (const text of phrases.positive) {
    const vec = model.embed(text);
    if (vec.some(v => v !== 0)) positivePhrases.push({ text, vec });
  }
  const negativePhrases: SemanticTastePhrase[] = [];
  for (const { text, strong } of phrases.negative) {
    const vec = model.embed(text);
    if (vec.some(v => v !== 0)) negativePhrases.push({ text, vec, strong });
  }

  const positiveExamples: SemanticExample[] = [];
  const negativeExamples: SemanticExample[] = [];
  const seenExample = new Set<string>();

  for (const [id, v] of Object.entries(votes || {})) {
    const entry = itemVectors.get(id);
    if (!entry) continue;
    seenExample.add(id);
    if (v === 1) positiveExamples.push({ id, vec: entry.vec, weight: 1.0 });
    else if (v === -1) negativeExamples.push({ id, vec: entry.vec, weight: 1.0 });
  }

  if (signals && signals.enabled !== false && signals.items) {
    for (const [id, sig] of Object.entries(signals.items)) {
      if (seenExample.has(id) || !sig) continue;
      const entry = itemVectors.get(id);
      if (!entry) continue;
      const dwell = Number(sig.dwellSec || 0);
      const opens = Number(sig.opens || 0);
      if (dwell >= 90 || opens >= 2) {
        positiveExamples.push({ id, vec: entry.vec, weight: 0.72 });
      }
    }
  }

  return { model, positivePhrases, negativePhrases, positiveExamples, negativeExamples, itemVectors };
}

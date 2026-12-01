// Fetches and quantizes minishlab/blink-8M (Model2Vec) into a compact int4 binary (data/m2v.bin)
// and loads it for Node engine scoring. Zero npm dependencies.
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeModel2VecBinary, encodeModel2VecBinary, type SemanticModel } from '../web/embed.ts';
import { rootDir } from './fetch.ts';

export const DEFAULT_MODEL_REPO = 'minishlab/blink-8M';
export const DEFAULT_MODEL_FILE = join(rootDir, 'data', 'm2v.bin');

export function packSafetensorsToModel2Vec(
  safetensorsBytes: Uint8Array,
  tokenizerJson: any,
  bits: 4 | 8 = 4
): { binary: Uint8Array; vocabSize: number; dim: number } {
  const buf = Buffer.from(safetensorsBytes.buffer, safetensorsBytes.byteOffset, safetensorsBytes.byteLength);
  const headerLen = Number(buf.readBigUInt64LE(0));
  const header = JSON.parse(buf.subarray(8, 8 + headerLen).toString('utf8'));
  const tensorKey = Object.keys(header).find(k => k !== '__metadata__');
  if (!tensorKey) throw new Error('Safetensors file has no embedding tensor.');
  const meta = header[tensorKey];
  if (meta.dtype !== 'F32' || !Array.isArray(meta.shape) || meta.shape.length !== 2) {
    throw new Error(`Unsupported embedding tensor format: ${meta.dtype} ${JSON.stringify(meta.shape)}`);
  }
  const [vocabSize, dim] = meta.shape as [number, number];
  const [start, end] = meta.data_offsets as [number, number];
  const rawSlice = buf.subarray(8 + headerLen + start, 8 + headerLen + end);
  const aligned = new Uint8Array(rawSlice.byteLength);
  aligned.set(rawSlice);
  const floatWeights = new Float32Array(aligned.buffer);

  const vocabObj = tokenizerJson?.model?.vocab;
  if (!vocabObj || typeof vocabObj !== 'object') throw new Error('Tokenizer JSON is missing model.vocab.');
  const tokens = new Array<string>(vocabSize).fill('');
  for (const [tok, idx] of Object.entries<any>(vocabObj)) {
    const id = Number(idx);
    if (Number.isInteger(id) && id >= 0 && id < vocabSize) tokens[id] = tok;
  }
  const binary = encodeModel2VecBinary(tokens, floatWeights, dim, bits);
  return { binary, vocabSize, dim };
}

export async function fetchAndPackModel2Vec({
  repo = DEFAULT_MODEL_REPO,
  outPath = DEFAULT_MODEL_FILE,
  bits = 4,
  fetchImpl = fetch
}: {
  repo?: string;
  outPath?: string;
  bits?: 4 | 8;
  fetchImpl?: typeof fetch;
} = {}) {
  const base = `https://huggingface.co/${repo}/resolve/main`;
  const [tokRes, modelRes] = await Promise.all([
    fetchImpl(`${base}/tokenizer.json`),
    fetchImpl(`${base}/model.safetensors`)
  ]);
  if (!tokRes.ok) throw new Error(`Failed to fetch tokenizer.json (${tokRes.status})`);
  if (!modelRes.ok) throw new Error(`Failed to fetch model.safetensors (${modelRes.status})`);
  const tokenizerJson = await tokRes.json();
  const safetensorsBytes = new Uint8Array(await modelRes.arrayBuffer());
  const { binary, vocabSize, dim } = packSafetensorsToModel2Vec(safetensorsBytes, tokenizerJson, bits);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, binary);
  return { outPath, bytes: binary.byteLength, vocabSize, dim, bits };
}

const modelCache = new Map<string, SemanticModel | null>();

export function loadLocalModel2Vec(dataDir: string): SemanticModel | null {
  const file = join(dataDir, 'm2v.bin');
  if (modelCache.has(file)) return modelCache.get(file)!;
  if (!existsSync(file)) return null;
  try {
    const model = decodeModel2VecBinary(readFileSync(file));
    modelCache.set(file, model);
    return model;
  } catch {
    modelCache.set(file, null);
    return null;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const force = process.argv.includes('--force');
  if (!force && existsSync(DEFAULT_MODEL_FILE)) {
    const m = decodeModel2VecBinary(readFileSync(DEFAULT_MODEL_FILE));
    console.log(`Model2Vec ready → ${DEFAULT_MODEL_FILE} (${m.vocabSize} tokens, ${m.dim}D, q${m.bits})`);
  } else {
    console.log(`Fetching and packing ${DEFAULT_MODEL_REPO}…`);
    const res = await fetchAndPackModel2Vec();
    console.log(`Packed ${DEFAULT_MODEL_REPO} → ${res.outPath} (${(res.bytes / 1e6).toFixed(2)} MB, ${res.vocabSize} tokens, ${res.dim}D, q${res.bits})`);
  }
}

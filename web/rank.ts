// Pure TypeScript deduplication, ranking, taste parsing, vote model, provenance, and shared types.
// Zero Node.js dependencies — shared directly by the Node engine and the browser static client.
import { cosineSim, getOrEmbedItem, type SemanticContext } from './embed.ts';

export type Kind = 'post' | 'paper' | 'film' | 'music' | 'anime' | 'book' | 'video' | 'podcast' | 'code';
export type Adapter = 'ourspace' | 'rss' | 'atom' | 'youtube' | 'scholar' | 'openalex' | 'gwern';
export type Hop = 0 | 1 | 2;
export type DiscoveryMethod = 'self' | 'ourspace' | 'bluesky' | 'opml' | 'seed';
export type Vote = -1 | 0 | 1;

export interface Source {
  kind: Kind | string;
  label: string;
  uri: string;
  adapter: Adapter | string;
  status?: 'pending' | 'live' | 'cached' | 'error';
  itemCount?: number;
}

export interface Person {
  id: string;
  name: string;
  handle: string;
  bio: string;
  avatar: string;
  color: string;
  siteUrl: string;
  blogrollUrl?: string;
  blueskyDid?: string;
  followed?: boolean;
  muted?: boolean;
  hop?: Hop | null;
  follows?: string[];
  discoveredVia?: string[];
  discoveryMethod?: DiscoveryMethod | null;
  intermediaryFollowsCount?: number;
  sources: Source[];
}

export interface AlsoOnLink {
  label: string;
  itemUri: string;
  sourceUri?: string;
  adapter?: string;
}

export type ItemFormat = 'longform' | 'video' | 'podcast' | 'short' | 'paper' | 'review' | 'micro';

export interface ItemEngagement {
  likes?: number;
  points?: number;
  comments?: number;
  views?: number;
  reposts?: number;
  replies?: number;
  quotes?: number;
  citations?: number;
  hasExternal?: boolean;
  isQuote?: boolean;
}

export interface ItemMedia {
  image?: string;
  audio?: string;
  rating?: string;
  duration?: string;
  venue?: string;
  engagement?: ItemEngagement;
  alsoOn?: AlsoOnLink[];
}

export interface ItemSignal {
  opens?: number;
  dwellSec?: number;
  impressions?: number;
  lastSeenAt?: number;
  lastOpenAt?: number;
  features?: string[];
}

export interface UserSignals {
  enabled: boolean;
  items: Record<string, ItemSignal>;
}

export interface BanditModel {
  weights: Map<string, number>;
  exposure: Map<string, number>;
  exampleCount: number;
  implicitCount: number;
}

export interface RawItem {
  id: string;
  authorId?: string;
  author?: { id: string; name?: string; handle?: string; siteUrl?: string; avatar?: string; color?: string; followed?: boolean };
  title: string;
  body: string;
  itemUri: string;
  sourceUri: string;
  sourceLabel: string;
  adapter: string;
  kind: string;
  publishedAt: string | null;
  tags: string[];
  media: ItemMedia;
  live?: boolean;
  vote?: Vote;
  score?: number;
  blame?: Blame;
}

export interface Factor {
  label: string;
  delta: number;
  type: 'taste' | 'trained' | 'graph' | 'recency' | 'quality' | 'wellness';
}

export interface Blame {
  hop: Hop | null;
  summary: string;
  discoveryMethod: DiscoveryMethod | null;
  intermediaryId: string | null;
  sourceFeedUri: string;
  path: Array<{ id: string; name: string; feedUri: string }>;
  factors?: Factor[];
}

export interface ScoredItem extends Omit<RawItem, 'authorId'> {
  author: { id: string; name: string; handle: string; siteUrl: string; avatar: string; color: string; followed: boolean };
  vote: Vote;
  score: number;
  blame: Blame & { factors: Factor[] };
}

export interface GraphEdge {
  fromId: string;
  toId: string;
  method: DiscoveryMethod | string;
  originUri?: string;
}

export interface Graph {
  people: Map<string, Person>;
  me: Person;
  edges?: GraphEdge[];
}

export interface PersonOverride {
  followed?: boolean;
  muted?: boolean;
  blogrollUrl?: string;
  sources?: Source[];
  follows?: string[];
}

export interface State {
  tasteText: string;
  tasteEdited?: boolean;
  discoveryPerFollow?: number;
  votes: Record<string, Vote>;
  voteFeatures: Record<string, string[]>;
  people: Person[];
  overrides: Record<string, PersonOverride>;
}

export interface ModelSummary {
  upvotes: number;
  downvotes: number;
  implicitSignals?: number;
  topPositive: Array<{ feature: string; weight: number }>;
  topNegative: Array<{ feature: string; weight: number }>;
}

export interface EditionSnapshot {
  date: string;
  savedAt: string;
  tasteText: string;
  total: number;
  stats: {
    totalItems: number;
    liveItems: number;
    followingCount: number;
    secondHopCount: number;
    upvotes: number;
    downvotes: number;
  };
  items: ScoredItem[];
}

export const DEFAULT_DISCOVERY_PER_FOLLOW = 10;
export const MAX_DISCOVERY_PER_FOLLOW = 50;

export function parseDiscoveryLimit(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value <= MAX_DISCOVERY_PER_FOLLOW ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 && n <= MAX_DISCOVERY_PER_FOLLOW ? n : null;
  }
  return null;
}

export function clampDiscoveryLimit(value: unknown, fallback = DEFAULT_DISCOVERY_PER_FOLLOW): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.min(MAX_DISCOVERY_PER_FOLLOW, Math.round(value)));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && Number.isFinite(Number(trimmed))) {
      return Math.max(0, Math.min(MAX_DISCOVERY_PER_FOLLOW, Math.round(Number(trimmed))));
    }
  }
  return fallback;
}

/* ---------- Deduplication ---------- */

const TRACKING_PARAMS = new Set(['ref', 's', 'si', 'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'feature']);
const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const YT_ID_RE = /^[\w-]{11}$/;

export function canonicalUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    const host = url.hostname.toLowerCase().replace(/^(?:www|m)\./, '');
    if (host === 'youtu.be') {
      const id = url.pathname.replace(/^\/+/, '').split('/')[0];
      if (YT_ID_RE.test(id)) return 'https://youtube.com/watch?v=' + id;
    }
    if (host === 'youtube.com') {
      const watchId = url.pathname === '/watch' ? url.searchParams.get('v') ?? '' : '';
      const shortId = /^\/(?:shorts|embed|live)\/([^/?#]+)/.exec(url.pathname)?.[1] ?? '';
      const id = watchId || shortId;
      if (YT_ID_RE.test(id)) return 'https://youtube.com/watch?v=' + id;
    }
    url.protocol = 'https:';
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith('utm_') || TRACKING_PARAMS.has(key.toLowerCase())) {
        url.searchParams.delete(key);
      }
    }
    url.searchParams.sort();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
    return url.href;
  } catch {
    return '';
  }
}

export function normalizeTitle(title: unknown): string {
  return String(title ?? '')
    .replace(URL_RE, ' ')
    .replace(/(?:\.{2,}|…)+$/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function extractUrls(text: string): Set<string> {
  const urls = new Set<string>();
  for (const match of String(text ?? '').matchAll(URL_RE)) {
    const cleaned = match[0].replace(/[.,;:!?)\]]+$/, '');
    const canonical = canonicalUrl(cleaned);
    if (canonical) urls.add(canonical);
  }
  return urls;
}

const itemUrls = (item: RawItem) => extractUrls(String(item?.title ?? '') + ' ' + String(item?.body ?? ''));
const isSocialSyndication = (item: RawItem) =>
  String(item.sourceLabel ?? '').toLowerCase() === 'bluesky' || /^https?:\/\/bsky\.app\//i.test(item.sourceUri ?? '');

function daysApart(a: RawItem, b: RawItem): number {
  const ta = Date.parse(a.publishedAt ?? '');
  const tb = Date.parse(b.publishedAt ?? '');
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return 0;
  return Math.abs(ta - tb) / 86_400_000;
}

const authorKey = (item: RawItem) => item?.authorId ?? item?.author?.id ?? '';

export function isDuplicatePair(a: RawItem, b: RawItem): boolean {
  const aid = authorKey(a);
  if (!a || !b || !aid || aid !== authorKey(b)) return false;
  const na = normalizeTitle(a.title);
  const nb = normalizeTitle(b.title);
  if (a.sourceUri === b.sourceUri) {
    if (na.length < 12 || na !== nb) return false;
    if (a.adapter === 'openalex' && b.adapter === 'openalex') return na.length >= 24;
    return daysApart(a, b) <= 2;
  }
  const ua = canonicalUrl(a.itemUri);
  const ub = canonicalUrl(b.itemUri);
  if (ua && ub && ua === ub) return true;
  if (ub && itemUrls(a).has(ub)) return true;
  if (ua && itemUrls(b).has(ua)) return true;

  const gap = daysApart(a, b);
  if (!na || !nb || gap > 14) return false;
  if (na === nb && na.length >= 8) return true;

  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  if (shorter.length >= 20 && shorter.split(' ').filter(Boolean).length >= 4 && longer.startsWith(shorter)) return true;

  if (gap <= 7) {
    const wa = new Set(na.split(' ').filter(w => w.length >= 3));
    const wb = new Set(nb.split(' ').filter(w => w.length >= 3));
    let shared = 0;
    for (const w of wa) if (wb.has(w)) shared++;
    const union = wa.size + wb.size - shared;
    if (shared >= 4 && union > 0 && shared / union >= 0.82) return true;
  }
  return false;
}

export function itemRichness(item: RawItem): number {
  let score = 0;
  if (item.adapter !== 'ourspace') score += 10;
  if (!isSocialSyndication(item)) score += 4;
  if (item.media?.image) score += 4;
  if (item.tags?.length) score += 2;
  if (item.media?.rating || item.media?.venue || item.media?.duration) score += 2;
  const title = String(item.title ?? '').trim();
  if (title && !/(?:\.{3}|…)$/.test(title)) score += 2;
  const body = String(item.body ?? '').trim();
  if (body && body !== title && !body.startsWith(title + ': http')) score += 2;
  score += Math.min(1.5, body.length / 220);
  return score;
}

function mergeTwo<T extends RawItem>(primary: T, secondary: T): T {
  const seenTags = new Set((primary.tags ?? []).map(t => String(t).toLowerCase()));
  const tags = [...(primary.tags ?? [])];
  for (const tag of secondary.tags ?? []) {
    const key = String(tag).toLowerCase();
    if (!seenTags.has(key)) { seenTags.add(key); tags.push(tag); }
  }
  const media: ItemMedia = { ...(primary.media ?? {}) };
  for (const field of ['image', 'audio', 'duration', 'rating', 'venue'] as const) {
    if (!media[field] && secondary.media?.[field]) (media as Record<string, unknown>)[field] = secondary.media[field];
  }
  if (primary.media?.engagement || secondary.media?.engagement) {
    const a = secondary.media?.engagement ?? {};
    const b = primary.media?.engagement ?? {};
    const mergedEng: ItemEngagement = { ...a, ...b };
    for (const k of ['likes', 'points', 'comments', 'views', 'reposts', 'replies', 'quotes', 'citations'] as const) {
      const av = a[k], bv = b[k];
      if (typeof av === 'number' && typeof bv === 'number') mergedEng[k] = Math.max(av, bv);
    }
    media.engagement = mergedEng;
  }
  const primaryUrl = canonicalUrl(primary.itemUri);
  const links: AlsoOnLink[] = [
    ...(Array.isArray(primary.media?.alsoOn) ? primary.media.alsoOn : []),
    ...(Array.isArray(secondary.media?.alsoOn) ? secondary.media.alsoOn : []),
    { label: secondary.sourceLabel || secondary.adapter || 'Link', itemUri: secondary.itemUri, sourceUri: secondary.sourceUri, adapter: secondary.adapter }
  ];
  const seenUrls = new Set(primaryUrl ? [primaryUrl] : []);
  const alsoOn: AlsoOnLink[] = [];
  for (const link of links) {
    const canon = canonicalUrl(link?.itemUri);
    if (!canon || seenUrls.has(canon)) continue;
    seenUrls.add(canon);
    alsoOn.push({ label: link.label || 'Link', itemUri: link.itemUri, sourceUri: link.sourceUri || '', adapter: link.adapter || 'rss' });
  }
  if (alsoOn.length) media.alsoOn = alsoOn;
  else delete media.alsoOn;

  return {
    ...primary,
    publishedAt: primary.publishedAt || secondary.publishedAt || null,
    live: Boolean(primary.live || secondary.live),
    tags,
    media
  };
}

export function dedupeItems<T extends RawItem>(items: T[]): T[] {
  if (!Array.isArray(items) || items.length < 2) return items ? [...items] : [];
  const positions = new Map<T, number>();
  const byAuthor = new Map<string, T[]>();
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    positions.set(item, idx);
    const key = authorKey(item);
    let group = byAuthor.get(key);
    if (!group) { group = []; byAuthor.set(key, group); }
    group.push(item);
  }
  const merged: Array<{ pos: number; item: T }> = [];
  for (const group of byAuthor.values()) {
    const clusters: T[][] = [];
    for (const item of group) {
      const matched: number[] = [];
      for (let i = 0; i < clusters.length; i++) {
        if (clusters[i].some(existing => isDuplicatePair(existing, item))) matched.push(i);
      }
      if (!matched.length) {
        clusters.push([item]);
      } else {
        const target = clusters[matched[0]];
        target.push(item);
        for (let m = matched.length - 1; m >= 1; m--) {
          target.push(...clusters[matched[m]]);
          clusters.splice(matched[m], 1);
        }
      }
    }
    for (const cluster of clusters) {
      const firstPos = Math.min(...cluster.map(i => positions.get(i) ?? 0));
      if (cluster.length === 1) { merged.push({ pos: firstPos, item: cluster[0] }); continue; }
      cluster.sort((a, b) => itemRichness(b) - itemRichness(a)
        || (b.publishedAt ?? '').localeCompare(a.publishedAt ?? '')
        || String(a.id).localeCompare(String(b.id)));
      let combined = cluster[0];
      for (let i = 1; i < cluster.length; i++) combined = mergeTwo(combined, cluster[i]);
      merged.push({ pos: firstPos, item: combined });
    }
  }
  return merged.sort((a, b) => a.pos - b.pos).map(entry => entry.item);
}

/* ---------- Ranking, taste parsing, vote model & diversity ---------- */

export const feedUri = (p: Person): string =>
  (p.sources.find(s => s.adapter === 'ourspace') ?? p.sources[0])?.uri || p.siteUrl;

export const newest = (a: { publishedAt: string | null; id: string }, b: { publishedAt: string | null; id: string }): number =>
  (b.publishedAt ?? '').localeCompare(a.publishedAt ?? '') || a.id.localeCompare(b.id);

export function provenance(author: Person, graph: Graph, sourceUri: string): Blame {
  const discoveredVia = author.discoveredVia ?? [];
  const intermediary = graph.people.get(discoveredVia[0]);
  const path = author.hop === 0 ? [author] : [graph.me, ...(intermediary ? [intermediary] : []), author];
  let summary = 'From your own feed';
  if (author.hop === 1) summary = 'Because you follow ' + author.name;
  if (intermediary) {
    summary = 'Because you follow ' + intermediary.name + (author.discoveryMethod === 'opml' ? ', who links ' : ', who follows ') + author.name;
  }
  const labels: Record<string, string> = {
    ourspace: 'via ourspace:following',
    bluesky: 'discovered live via Bluesky',
    opml: 'discovered live via OPML blogroll'
  };
  if (author.discoveryMethod && labels[author.discoveryMethod]) summary += ' (' + labels[author.discoveryMethod] + ')';
  if (discoveredVia.length > 1) summary += ' (+' + (discoveredVia.length - 1) + ' others)';
  return {
    hop: author.hop ?? null,
    summary,
    discoveryMethod: author.discoveryMethod ?? null,
    intermediaryId: intermediary?.id ?? null,
    sourceFeedUri: sourceUri,
    path: path.map(p => ({ id: p.id, name: p.name, feedUri: feedUri(p) }))
  };
}

const stopwords = new Set(('a an the and or but as at by for from in into of on out to with without than that these those ' +
  'about after all also am are be been can did do does had has have how if is it its just may more most ' +
  'not now one so some such their them then there they this through was we were what when which who will ' +
  'would you your our my me us show less like love prefer want see very such activity routine please http https www com').split(/\s+/));

const words = (text: unknown): string[] => {
  const out: string[] = [];
  for (const raw of String(text ?? '').toLowerCase().match(/[\p{L}][\p{L}\p{N}-]*/gu) ?? []) {
    if (raw.length > 1 && raw.length < 50 && !stopwords.has(raw)) out.push(raw);
    if (raw.includes('-')) {
      for (const part of raw.split('-')) {
        if (part.length > 1 && part.length < 50 && !stopwords.has(part)) out.push(part);
      }
    }
  }
  return out;
};
const singular = (w: string): string => (w.endsWith('s') && !/(?:ss|us|is)$/.test(w) ? w.slice(0, -1) : w);

const domains: Record<string, RegExp> = {
  post: /\b(?:posts?|blogs?|essays?|articles?|writing)\b/, paper: /\b(?:papers?|research|scholar|science|journals?)\b/,
  film: /\b(?:films?|movies?|cinema|letterboxd)\b/, music: /\b(?:music|albums?|records?|songs?|aoty)\b/,
  anime: /\b(?:anime|manga|sakuga|myanimelist)\b/, book: /\b(?:books?|novels?|reading|fiction|literature)\b/,
  video: /\b(?:videos?|youtube|lectures?)\b/, podcast: /\b(?:podcasts?|episodes?|audio shows?)\b/,
  code: /\b(?:code|coding|programming|software|github)\b/
};
const markers = /(\b(?:don['’]t\s+(?:like|want)|do\s+not\s+(?:like|want)|no more|less|fewer|avoid|hide|dislike|skip|no|not|more|prefer|enjoy|love|(?:i|we|but)\s+like)\b|[.!?;\n]+)/gi;
const negative = /^(?:don|do not|no\b|not\b|less|fewer|avoid|hide|dislike|skip)/;
const softNegative = /^(?:less|fewer)\b/;
const routinePatterns: Record<string, RegExp> = {
  'commit': /\b(?:commits?|committed|commit logs?)\b/i,
  'pushed to': /\bpush(?:ed|es) (?:to |[\w./-]+)/i,
  'merged pull request': /\b(?:merged|opened|closed) (?:a |an )?(?:pull request|pr)\b/i,
  'branch activity': /\b(?:created|deleted) (?:a |the )?(?:branch|tag|repository)\b/i,
  'github activity': /\b(?:starred|forked|watched)\s+[\w.-]+\/[\w.-]+/i,
  'software release': /(?:^|\b)release:\s*[\w.-]+\s+v?\d+\.\d+/i
};

const FORMAT_NOUNS = new Set([
  'post', 'blog', 'essay', 'article', 'writing', 'paper', 'research', 'scholar', 'journal',
  'film', 'movie', 'music', 'album', 'record', 'song', 'anime', 'manga', 'book', 'novel',
  'reading', 'video', 'youtube', 'podcast', 'episode', 'code', 'coding', 'review', 'log'
]);

const TOPIC_EXPANSIONS: Record<string, readonly string[]> = {
  politic: ['political', 'politician', 'trump', 'biden', 'gop', 'republican', 'democrat', 'democratic', 'senate', 'senator', 'congress', 'congressional', 'election', 'president', 'presidential', 'tariff', 'lawmaker', 'governor', 'partisan', 'legislation', 'geopolitic', 'geopolitical', 'maga', 'voter', 'ballot', 'filibuster', 'lobbying', 'diplomacy'],
  political: ['politic', 'politician', 'trump', 'biden', 'gop', 'republican', 'democrat', 'democratic', 'senate', 'senator', 'congress', 'election', 'president', 'presidential', 'tariff', 'lawmaker', 'governor', 'partisan', 'legislation', 'geopolitic', 'maga'],
  crypto: ['cryptocurrency', 'bitcoin', 'btc', 'ethereum', 'blockchain', 'web3', 'nft', 'memecoin', 'stablecoin', 'solana', 'coinbase', 'binance', 'defi', 'altcoin', 'dogecoin', 'polymarket'],
  cryptocurrency: ['crypto', 'bitcoin', 'btc', 'ethereum', 'blockchain', 'web3', 'nft', 'memecoin', 'stablecoin', 'solana', 'coinbase', 'binance', 'defi'],
  ai: ['llm', 'chatgpt', 'openai', 'anthropic', 'claude', 'gpt', 'genai', 'neural', 'transformer', 'agentic', 'deepmind'],
  biology: ['biotech', 'protein', 'genome', 'genomic', 'molecular', 'dna', 'rna', 'enzyme', 'kinase', 'cellular', 'biochemistry', 'pharma', 'clinical', 'therapeutics', 'neuroscience', 'genetics', 'peptide', 'antibody', 'hydrolase'],
  biotech: ['biology', 'protein', 'genome', 'genomic', 'molecular', 'enzyme', 'kinase', 'pharma', 'clinical', 'therapeutics', 'drug', 'peptide', 'antibody'],
  math: ['mathematics', 'theorem', 'proof', 'lean', 'mathlib', 'algebra', 'calculus', 'topology', 'geometry', 'combinatorics', 'probability', 'statistics', 'statistical', 'equation'],
  security: ['cybersecurity', 'malware', 'vulnerability', 'exploit', 'ransomware', 'spyware', 'phishing', 'infosec', 'cryptography', 'encryption', 'surveillance', 'backdoor'],
  software: ['compiler', 'linux', 'kernel', 'database', 'sqlite', 'postgres', 'rust', 'typescript', 'python', 'javascript', 'wasm', 'browser', 'debugger', 'algorithm', 'distributed', 'kubernetes'],
  programming: ['compiler', 'linux', 'kernel', 'database', 'sqlite', 'postgres', 'rust', 'typescript', 'python', 'javascript', 'wasm', 'debugger', 'algorithm'],
  system: ['compiler', 'linux', 'kernel', 'database', 'distributed', 'network', 'hardware', 'browser', 'runtime', 'concurrency'],
  science: ['physics', 'chemistry', 'biology', 'astronomy', 'neuroscience', 'quantum', 'preprint', 'hypothesis', 'experiment'],
  drama: ['gossip', 'scandal', 'feud', 'celebrity', 'tabloid', 'influencer', 'paparazzi'],
  gossip: ['drama', 'scandal', 'feud', 'celebrity', 'tabloid', 'influencer', 'paparazzi'],
  sport: ['nfl', 'nba', 'mlb', 'nhl', 'fifa', 'soccer', 'football', 'basketball', 'baseball', 'playoff', 'quarterback', 'championship'],
  finance: ['stock', 'nasdaq', 'hedge', 'earnings', 'ipo', 'valuation', 'recession', 'inflation', 'dividend']
};

export function parseTaste(tasteText = ''): Record<string, number> {
  const priors: Record<string, number> = Object.create(null);
  const explicitKeys = new Set<string>();
  let sign = 1;
  let negKwWeight = -2.4;
  const parts = String(tasteText ?? '').toLowerCase().split(markers);
  for (let i = 0; i < parts.length; i++) {
    const clause = parts[i];
    if (i % 2) {
      if (negative.test(clause)) {
        sign = -1;
        negKwWeight = softNegative.test(clause) ? -1.5 : -2.4;
      } else {
        sign = 1;
      }
      continue;
    }
    for (const [kind, pattern] of Object.entries(domains)) {
      if (pattern.test(clause)) priors['kind:' + kind] = sign * (sign < 0 ? 1.85 : 1.35);
    }
    for (const token of words(clause)) {
      const s = singular(token);
      const baseWeight = sign > 0 ? 0.45 : negKwWeight;
      if (!FORMAT_NOUNS.has(s)) {
        const key = 'keyword:' + s;
        priors[key] = baseWeight;
        explicitKeys.add(key);
      }
      const related = TOPIC_EXPANSIONS[s];
      if (related) {
        const expWeight = rounded(baseWeight * (sign > 0 ? 0.75 : 0.85));
        for (const term of related) {
          const rKey = 'keyword:' + singular(term);
          if (!explicitKeys.has(rKey)) priors[rKey] = expWeight;
        }
      }
    }
    if (/\b(?:routine|commits?|commit logs?|push(?:ed|es)?|pull requests?|branch activity)\b/.test(clause)) {
      for (const phrase of Object.keys(routinePatterns)) priors['keyword:' + phrase] = sign * 2.1;
    }
  }
  return priors;
}

const featureScale: Record<string, number> = {
  kind: 1.1, format: 0.9, author: 1.05, domain: 0.75, source: 0.55, hop: 0.4, tag: 0.72, word: 0.62, bi: 0.78
};

function parseDurationSec(raw?: string): number | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) return Number(s);
  const colon = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(s);
  if (colon) return (Number(colon[1] || 0) * 3600) + (Number(colon[2]) * 60) + Number(colon[3]);
  const iso = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(s);
  if (iso && (iso[1] || iso[2] || iso[3])) return (Number(iso[1] || 0) * 3600) + (Number(iso[2] || 0) * 60) + Number(iso[3] || 0);
  return null;
}

export function isPaperFeedUri(uri?: string): boolean {
  if (!uri) return false;
  try {
    const u = new URL(uri);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'paperswelove.org' && /^\/papers_feed\.xml$/i.test(u.pathname)) return true;
    if ((host === 'export.arxiv.org' || host === 'rss.arxiv.org') && /^\/rss\//i.test(u.pathname)) return true;
    if ((host === 'connect.biorxiv.org' || host === 'connect.medrxiv.org') && /xml$/i.test(u.pathname)) return true;
  } catch {}
  return false;
}

export function effectiveItemKind(item: {
  kind?: string; adapter?: string; sourceUri?: string; media?: { audio?: string };
}): string {
  const k = item.kind || 'post';
  if (k === 'paper' || item.adapter === 'openalex' || item.adapter === 'scholar' || isPaperFeedUri(item.sourceUri)) return 'paper';
  if (item.adapter === 'youtube' || k === 'video') return 'video';
  if (item.media?.audio) return 'podcast';
  if (k === 'podcast') return 'post';
  return k;
}

export function matchesKindFilter(
  item: { kind?: string; adapter?: string; sourceUri?: string; media?: { audio?: string } },
  filter: readonly string[]
): boolean {
  if (filter.includes('all')) return true;
  return filter.includes(effectiveItemKind(item));
}

export function countFeedKinds(
  items: ReadonlyArray<{ kind?: string; adapter?: string; sourceUri?: string; media?: { audio?: string } }>
): Record<string, number> {
  const counts: Record<string, number> = { post: 0, paper: 0, video: 0, podcast: 0 };
  for (const item of items) {
    const eff = effectiveItemKind(item);
    if (eff in counts) counts[eff]++;
  }
  return counts;
}

export function classifyFormat(item: RawItem): ItemFormat {
  const uri = String(item.itemUri ?? '');
  const titleTags = String(item.title ?? '') + ' ' + (item.tags ?? []).join(' ');
  const isYt = item.adapter === 'youtube' || item.kind === 'video' || /(?:^|\.)(?:youtube\.com|youtu\.be)$/i.test(itemHost(uri));
  const dur = parseDurationSec(item.media?.duration);
  if (isYt && (/\/shorts\//i.test(uri) || /#shorts?\b/i.test(titleTags) || (dur !== null && dur > 0 && dur <= 65))) {
    return 'short';
  }
  if (isSocialSyndication(item)) return 'micro';
  if (item.kind === 'paper' || item.adapter === 'openalex' || item.adapter === 'scholar' || isPaperFeedUri(item.sourceUri)) return 'paper';
  if (Boolean(item.media?.audio)) return 'podcast';
  if (isYt) return 'video';
  if (item.kind === 'film' || item.kind === 'music' || item.kind === 'anime' || item.kind === 'book') return 'review';
  return 'longform';
}

function itemHost(raw: string): string {
  if (!raw) return '';
  try { return new URL(raw).hostname.toLowerCase().replace(/^(?:www|m)\./, ''); }
  catch { return ''; }
}

const GENERIC_HOSTS = new Set(['bsky.app', 'youtube.com', 'youtu.be', 'github.com', 'news.ycombinator.com', 'doi.org', 'openalex.org', 'scholar.google.com']);

function extractBigrams(text: string): string[] {
  const list = words(text).map(singular);
  const out: string[] = [];
  for (let i = 0; i + 1 < list.length; i++) {
    if (list[i] !== list[i + 1]) out.push(list[i] + '_' + list[i + 1]);
  }
  return out;
}

export function featuresFor(item: RawItem, hop: number): string[] {
  const tokenCounts = new Map<string, number>();
  const biCounts = new Map<string, number>();
  function count(text: string, strength: number) {
    for (const word of words(text)) tokenCounts.set(word, (tokenCounts.get(word) ?? 0) + strength);
    for (const bi of extractBigrams(text)) biCounts.set(bi, (biCounts.get(bi) ?? 0) + strength);
  }
  count(item.title, 3);
  count(item.body, 1);
  const tokens = [...tokenCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8);
  const bigrams = [...biCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 4);
  const authorId = item.authorId ?? item.author?.id ?? '';
  const format = classifyFormat(item);
  const host = itemHost(item.itemUri) || itemHost(item.sourceUri);
  return [...new Set([
    'kind:' + item.kind,
    'format:' + format,
    'author:' + authorId,
    'source:' + item.adapter,
    'hop:' + hop,
    ...(host && !GENERIC_HOSTS.has(host) ? ['domain:' + host] : []),
    ...(item.tags ?? []).slice(0, 8).map(tag => 'tag:' + String(tag).toLowerCase()),
    ...tokens.map(([word]) => 'word:' + word),
    ...bigrams.map(([bi]) => 'bi:' + bi)
  ])];
}

function vector(features: string[]): Array<[string, number]> {
  const scaled: Array<[string, number]> = features.map(feature => [feature, featureScale[feature.split(':', 1)[0]] ?? 1]);
  const norm = Math.hypot(...scaled.map(([, value]) => value)) || 1;
  return scaled.map(([feature, value]) => [feature, value / norm]);
}

function recencyWeight(ts: number | undefined, now: number): number {
  if (!Number.isFinite(ts) || !ts) return 0.85;
  const ageDays = Math.max(0, (now - ts) / 86_400_000);
  return Math.max(0.25, 2 ** (-ageDays / 30));
}

export function trainBandit(
  votes: Record<string, Vote>,
  featureSets: Record<string, string[]>,
  signals?: UserSignals | null,
  now = Date.now()
): BanditModel {
  const examples: Array<{ target: number; weight: number; x: Array<[string, number]> }> = [];
  const exposure = new Map<string, number>();
  const bumpExposure = (feats: string[], amount: number) => {
    for (const f of feats) {
      if (f.startsWith('author:') || f.startsWith('domain:')) {
        exposure.set(f, (exposure.get(f) ?? 0) + amount);
      }
    }
  };

  for (const id of Object.keys(votes || {}).sort()) {
    const v = votes[id];
    const feats = featureSets?.[id];
    if (Math.abs(v) !== 1 || !feats?.length) continue;
    examples.push({ target: 3 * v, weight: 1.0, x: vector(feats) });
    bumpExposure(feats, 1);
  }

  let implicitCount = 0;
  if (signals && signals.enabled !== false && signals.items) {
    for (const id of Object.keys(signals.items).sort()) {
      const sig = signals.items[id];
      if (!sig || typeof sig !== 'object') continue;
      const feats = featureSets?.[id] ?? sig.features;
      if (!feats?.length) continue;
      const opens = Number(sig.opens || 0);
      if (opens > 0) bumpExposure(feats, Math.min(3, opens));
      if (Math.abs(votes?.[id] ?? 0) === 1) continue; // explicit vote takes precedence
      const decay = recencyWeight(sig.lastOpenAt ?? sig.lastSeenAt, now);
      const dwell = typeof sig.dwellSec === 'number' && Number.isFinite(sig.dwellSec) ? sig.dwellSec : null;
      if (dwell !== null && dwell >= 90) {
        examples.push({ target: 2.2, weight: 0.78 * decay, x: vector(feats) });
        implicitCount++;
      } else if (opens >= 2) {
        examples.push({ target: 2.0, weight: 0.72 * decay, x: vector(feats) });
        implicitCount++;
      } else if (opens >= 1 && (dwell === null || dwell >= 18)) {
        examples.push({ target: 1.25, weight: 0.52 * decay, x: vector(feats) });
        implicitCount++;
      }
    }
  }

  const weights = new Map<string, number>();
  if (!examples.length) return { weights, exposure, exampleCount: 0, implicitCount };
  const totalWeight = examples.reduce((s, e) => s + e.weight, 0) || 1;
  for (let pass = 0; pass < 32; pass++) {
    const gradient = new Map<string, number>();
    for (const { x, target, weight } of examples) {
      const prediction = x.reduce((sum, [f, v]) => sum + (weights.get(f) ?? 0) * v, 0);
      const err = (target - prediction) * weight;
      for (const [f, v] of x) gradient.set(f, (gradient.get(f) ?? 0) + err * v);
    }
    for (const [f, sum] of gradient) {
      const previous = weights.get(f) ?? 0;
      weights.set(f, previous + 0.72 * (sum / totalWeight - 0.22 * previous));
    }
  }
  // Bayesian small-sample shrinkage: prevents a single vote from dominating the entire feed
  const shrinkage = totalWeight / (totalWeight + 1.4);
  for (const [f, v] of weights) weights.set(f, v * shrinkage);
  return { weights, exposure, exampleCount: examples.length, implicitCount };
}

export function trainModel(
  votes: Record<string, Vote>,
  featureSets: Record<string, string[]>,
  signals?: UserSignals | null,
  now = Date.now()
): Map<string, number> {
  return trainBandit(votes, featureSets, signals, now).weights;
}

const rounded = (x: number): number => Math.round(x * 100) / 100 || 0;

export function modelSummary(
  weights: Map<string, number>,
  state?: Partial<State>,
  bandit?: Partial<BanditModel>
): ModelSummary {
  const entries = [...weights].map(([feature, value]) => ({ feature, weight: rounded(value) }));
  const votes = Object.values(state?.votes || {});
  return {
    upvotes: votes.filter(v => v === 1).length,
    downvotes: votes.filter(v => v === -1).length,
    ...(bandit?.implicitCount !== undefined ? { implicitSignals: bandit.implicitCount } : {}),
    topPositive: entries.filter(e => e.weight > 0).sort((a, b) => b.weight - a.weight || a.feature.localeCompare(b.feature)).slice(0, 8),
    topNegative: entries.filter(e => e.weight < 0).sort((a, b) => a.weight - b.weight || a.feature.localeCompare(b.feature)).slice(0, 8)
  };
}

const OUTRAGE_FUD_RE = /\b(?:destroyed|obliterated|eviscerates|slams|blasts|rips|claps back|humiliated|you won['’]t believe|we are doomed|are doomed|terrifying new|enormous fear|everyone is panicking|panic over|outrage over|fury over|wake up people|total collapse|shocking truth|meltdown over|case of treason|crisis deepens)\b/i;

function uppercaseRatio(text: string): number {
  const letters = text.match(/[A-Za-z]/g);
  if (!letters || letters.length < 20) return 0;
  let upper = 0;
  for (const ch of letters) if (ch >= 'A' && ch <= 'Z') upper++;
  return upper / letters.length;
}

function seededRipple(key: string, amplitude: number): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (((h >>> 0) % 2001) / 1000 - 1) * amplitude;
}

function dailyRipple(itemId: string, now: number): number {
  const day = Math.floor(now / 86_400_000);
  return seededRipple(day + ':' + itemId, 0.08);
}

function formatAgeLabel(ageHours: number): string {
  if (ageHours < 1) return 'just now';
  if (ageHours < 48) return Math.round(ageHours) + 'h ago';
  const days = Math.round(ageHours / 24);
  return days + (days === 1 ? ' day ago' : ' days ago');
}

export interface ScoreOptions {
  priors: Record<string, number>;
  weights: Map<string, number>;
  bandit?: BanditModel | null;
  vote?: Vote;
  now?: number;
  priorEditions?: Record<string, number>;
  signals?: UserSignals | null;
  sessionStartMs?: number;
  semantic?: SemanticContext | null;
  shuffleSeed?: number;
  recentShown?: ReadonlySet<string> | null;
}

export function scoreItem(
  item: RawItem,
  graph: Graph,
  { priors, weights, bandit, vote = 0, now = Date.now(), priorEditions, signals, sessionStartMs = now, semantic = null, shuffleSeed = 0, recentShown = null }: ScoreOptions
): ScoredItem {
  const p = graph.people.get(item.authorId ?? '')!;
  const hop = (p.hop ?? 2) as Hop;
  const format = classifyFormat(item);
  const blame = provenance(p, graph, item.sourceUri);
  const factors: Factor[] = [];
  const add = (label: string, value: number, type: Factor['type']) => {
    const d = rounded(value);
    if (d !== 0 || type === 'recency' || type === 'graph') factors.push({ label, delta: d, type });
  };

  // 1. Graph provenance (don't let your own logs hijack the top of discovery)
  add(['Your own feed', 'Direct follow', 'Through a direct follow'][hop], [0.15, 0.9, 0.45][hop], 'graph');
  const via = p.discoveredVia ?? [];
  if (hop === 2 && via.length > 1) {
    add('Followed by ' + via.length + ' of your follows', Math.min(0.9, 0.3 * (via.length - 1)), 'graph');
  } else if (hop === 2 && format === 'micro' && p.discoveryMethod === 'bluesky' && Number.isFinite(p.intermediaryFollowsCount) && (p.intermediaryFollowsCount ?? 0) > 300) {
    const fc = p.intermediaryFollowsCount!;
    const penalty = fc > 1500 ? -0.95 : fc > 750 ? -0.65 : -0.35;
    add('Broad Bluesky follow list (' + fc.toLocaleString('en-US') + ' follows)', penalty, 'graph');
  }

  // 2. Format-aware hourly freshness + staleness decay
  const parsedMs = item.publishedAt ? Date.parse(item.publishedAt) : NaN;
  const ageHours = Number.isFinite(parsedMs) ? Math.max(0, (now - parsedMs) / 3_600_000) : null;
  const ageDays = ageHours === null ? null : ageHours / 24;
  const isFastWire = format === 'micro' || format === 'short' || item.sourceLabel === 'Hacker News';
  if (ageHours === null || ageDays === null) {
    add('Publication date unknown', -0.25, 'recency');
  } else if (isFastWire) {
    const fresh = 2.0 * 2 ** (-ageHours / 24);
    const stale = ageDays > 5 ? -Math.min(1.6, 0.25 * (ageDays - 5)) : 0;
    const net = fresh + stale;
    add((net < 0 ? 'Stale · ' : 'Freshness · ') + formatAgeLabel(ageHours), net, 'recency');
  } else if (format === 'paper') {
    const fresh = 1.95 * 2 ** (-ageHours / 240);
    const stale = ageDays > 45 ? -Math.min(2.2, 0.015 * (ageDays - 45)) : 0;
    const net = fresh + stale;
    add((net < 0 ? 'Older paper · ' : 'Freshness · ') + formatAgeLabel(ageHours), net, 'recency');
  } else if (format === 'video') {
    const fresh = 2.25 * 2 ** (-ageHours / 168);
    const stale = ageDays > 30 ? -Math.min(1.6, 0.025 * (ageDays - 30)) : 0;
    const net = fresh + stale;
    add((net < 0 ? 'Older video · ' : 'Freshness · ') + formatAgeLabel(ageHours), net, 'recency');
  } else {
    const fresh = 2.35 * 2 ** (-ageHours / 54);
    const stale = ageDays > 14 ? -Math.min(1.8, 0.08 * (ageDays - 14)) : 0;
    const net = fresh + stale;
    add((net < 0 ? 'Older · ' : 'Freshness · ') + formatAgeLabel(ageHours), net, 'recency');
  }

  // 3. Taste statement priors (calibrated so short linkless micro-posts don't steal longform essay bonuses)
  const content = [item.title, item.body, ...(item.tags ?? [])].join(' ');
  const commentaryText = (String(item.body || item.title || ''))
    .replace(URL_RE, ' ')
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/\S*/gi, ' ')
    .replace(/\[contains [^\]]+\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const hasLinkInText = Boolean(item.media?.engagement?.hasExternal) || /https?:\/\/\S+/i.test(content);
  const isWireHeadline = item.sourceLabel === 'Hacker News' && (!item.body || item.body.trim().length < 20);
  const rawKindPrior = priors['kind:' + item.kind];
  const videoFormatPrior = format === 'video' ? priors['kind:video'] : undefined;
  const kindPrior = rawKindPrior ?? videoFormatPrior;
  const kindPriorLabel = rawKindPrior !== undefined ? item.kind : 'video';
  if (kindPrior) {
    let scale = 1;
    if (format === 'micro' && item.kind === 'post' && kindPrior > 0) scale = (hasLinkInText && commentaryText.length >= 45) ? 0.65 : 0.25;
    else if (format === 'short' && kindPrior > 0) scale = 0.2;
    else if (isWireHeadline && kindPrior > 0) scale = 0.75;
    add('Taste for ' + kindPriorLabel, kindPrior * scale, 'taste');
  }
  const routine = Object.entries(routinePatterns).find(([phrase, pattern]) => priors['keyword:' + phrase] && pattern.test(content));
  if (routine) add('Routine activity · ' + routine[0], priors['keyword:' + routine[0]], 'taste');
  const titleWords = new Set(words([item.title, ...(item.tags ?? [])].join(' ')).map(singular));
  let kwPosTotal = 0;
  let kwNegTotal = 0;
  for (const word of new Set(words(content).map(singular))) {
    const baseWeight = priors['keyword:' + word];
    if (!baseWeight || Object.hasOwn(routinePatterns, word)) continue;
    const inTitle = titleWords.has(word);
    if (baseWeight > 0) {
      const w = inTitle ? baseWeight * 1.35 : baseWeight;
      const next = Math.min(2.0, kwPosTotal + w);
      const applied = next - kwPosTotal;
      if (applied >= 0.01) {
        add('Taste keyword · ' + word, applied, 'taste');
        kwPosTotal = next;
      }
    } else {
      const w = inTitle ? baseWeight * 1.5 : baseWeight;
      const next = Math.max(-5.5, kwNegTotal + w);
      const applied = next - kwNegTotal;
      if (applied <= -0.01) {
        add('Avoided keyword · ' + word, applied, 'taste');
        kwNegTotal = next;
      }
    }
  }

  // 3b. Semantic Model2Vec taste matching (in-browser / local blink-8M embeddings)
  let semanticAvoided = false;
  const semVecEntry = semantic ? getOrEmbedItem(semantic.model, item, semantic.itemVectors) : null;
  if (semantic && semVecEntry) {
    let bestPosPhrase = '';
    let bestPosSim = 0;
    for (const phrase of semantic.positivePhrases) {
      const sim = Math.max(cosineSim(semVecEntry.vec, phrase.vec), cosineSim(semVecEntry.titleVec, phrase.vec) * 0.92);
      if (sim > bestPosSim) { bestPosSim = sim; bestPosPhrase = phrase.text; }
    }
    if (bestPosSim > 0.15) {
      add('Semantic taste · ' + bestPosPhrase, Math.min(1.45, (bestPosSim - 0.15) * 4.6), 'taste');
    }

    let worstNegPhrase = '';
    let worstNegDelta = 0;
    for (const phrase of semantic.negativePhrases) {
      const sim = Math.max(cosineSim(semVecEntry.vec, phrase.vec), cosineSim(semVecEntry.titleVec, phrase.vec) * 0.92);
      if (sim > 0.16) {
        const delta = phrase.strong
          ? -Math.min(4.2, (sim - 0.16) * 14.5)
          : -Math.min(2.6, (sim - 0.16) * 9.5);
        if (delta < worstNegDelta) { worstNegDelta = delta; worstNegPhrase = phrase.text; }
      }
    }
    if (worstNegDelta <= -0.08) {
      add('Semantic avoid · ' + worstNegPhrase, worstNegDelta, 'taste');
      semanticAvoided = true;
    }
  }

  // 4. Craft & Mental Wellness signals
  let wellnessFlagged = false;
  const textLen = commentaryText.length;
  if (format === 'video') {
    add('Full video / essay', 0.75, 'quality');
  } else if (format === 'podcast') {
    add('Podcast episode', 0.7, 'quality');
  } else if (format === 'short') {
    add('Wellness · short-form guard', -0.9, 'wellness');
    wellnessFlagged = true;
  } else if (format === 'longform' && item.kind !== 'code' && item.body && item.body !== item.title && item.body.length >= 80) {
    add('Substantive writing', 0.45, 'quality');
  } else if (format === 'longform' && item.kind !== 'code' && item.body && item.body !== item.title && item.body.length >= 45) {
    add('Includes a written summary', 0.22, 'quality');
  } else if (format === 'paper' && (item.media?.venue || (item.body && item.body.length >= 60))) {
    add('Research publication', 0.3, 'quality');
  } else if (format === 'review' && (item.media?.venue || item.media?.rating)) {
    add('Review with credit or rating', 0.3, 'quality');
  }
  if (item.media?.image && format !== 'micro' && format !== 'short' && item.kind !== 'code') {
    add('Visual media', 0.14, 'quality');
  }

  if (format === 'micro') {
    const eng = item.media?.engagement;
    const likes = Number(eng?.likes) || 0;
    const reposts = Number(eng?.reposts) || 0;
    const replies = Number(eng?.replies) || 0;
    const signal = likes + 2 * reposts;
    const ratioed = replies >= 10 && replies > likes * 0.65;

    if (textLen < 40 || (!hasLinkInText && !item.media?.image && textLen < 100)) {
      add('Brief micro-post', -0.45, 'quality');
    } else if (hasLinkInText && textLen >= 45) {
      add('Shares a link with commentary', 0.2, 'quality');
    }
    if (ratioed) {
      add('Wellness · high reply-to-like ratio', -0.95, 'wellness');
      wellnessFlagged = true;
    }
    const isQuoteDunk = (eng?.isQuote || /\[contains quote post/i.test(content)) && !hasLinkInText;
    if (isQuoteDunk) {
      add('Wellness · quote-post reaction', -0.55, 'wellness');
      wellnessFlagged = true;
    }
    if (hop === 2 && eng) {
      if (signal < 15) add('Low 2nd-hop engagement (' + likes + (likes === 1 ? ' like)' : ' likes)'), -0.85, 'quality');
      else if (!ratioed && signal >= 300) add('Standout 2nd-hop engagement (' + likes + ' likes)', 0.62, 'quality');
      else if (!ratioed && signal >= 80) add('Strong 2nd-hop engagement (' + likes + ' likes)', 0.38, 'quality');
    }
  }

  // Outrage / FUD / shouting guard on short social/news headlines (never penalizes academic papers or long essays)
  if (format === 'micro' || format === 'short' || item.sourceLabel === 'Hacker News') {
    if (uppercaseRatio(item.title || '') >= 0.45) {
      add('Wellness · all-caps shouting', -0.6, 'wellness');
      wellnessFlagged = true;
    }
    if (OUTRAGE_FUD_RE.test(item.title || '') || (format === 'micro' && OUTRAGE_FUD_RE.test(item.body || ''))) {
      add('Wellness · outrage/FUD framing', -0.55, 'wellness');
      wellnessFlagged = true;
    }
  }

  // 5. Anti-repetition cooldown (prior daily editions + private browser seen/opened history)
  let cooldown = 0;
  let cooldownLabel = '';
  const edAge = priorEditions?.[item.id];
  if (typeof edAge === 'number' && edAge >= 1 && edAge <= 3) {
    cooldown = edAge === 1 ? -2.2 : edAge === 2 ? -1.35 : -0.75;
    cooldownLabel = edAge === 1 ? 'Featured yesterday' : 'Featured ' + edAge + ' days ago';
  }
  const sig = signals && signals.enabled !== false ? signals.items?.[item.id] : undefined;
  if (sig) {
    const openedEarlier = (sig.opens ?? 0) > 0 && (sig.lastOpenAt ?? 0) < sessionStartMs;
    const seenGapMs = sessionStartMs - (sig.lastSeenAt ?? 0);
    // Require >= 30m since last impression so refreshing the page never scrambles or hides cards
    const seenEarlier = (sig.impressions ?? 0) > 0 && seenGapMs >= 30 * 60_000;
    if (openedEarlier && -2.4 < cooldown) {
      cooldown = -2.4;
      cooldownLabel = 'Already opened';
    } else if (seenEarlier) {
      const imps = sig.impressions ?? 1;
      const seenPen = imps >= 3 ? -1.65 : imps === 2 ? -0.95 : -0.35;
      if (seenPen < cooldown) {
        cooldown = seenPen;
        cooldownLabel = imps > 1 ? 'Seen ' + imps + '× earlier' : 'Seen earlier';
      }
    }
  }
  if (recentShown?.has(item.id) && -1.45 < cooldown) {
    cooldown = -1.45;
    cooldownLabel = 'Shown on last view';
  }
  if (cooldown < 0) add(cooldownLabel, cooldown, 'wellness');

  // 6. Contextual bandit personalization (explicit votes + private reading signals)
  const itemFeats = featuresFor(item, hop);
  const wMap = bandit?.weights ?? weights;
  if (wMap.size) {
    const rawActive = vector(itemFeats).map(([feature, v]) => ({ feature, value: (wMap.get(feature) ?? 0) * v }))
      .filter(e => Math.abs(e.value) >= 0.01)
      .sort((a, b) => Math.abs(b.value) - Math.abs(a.value) || a.feature.localeCompare(b.feature));
    const totalLearned = rawActive.reduce((s, e) => s + e.value, 0);
    const capScale = Math.abs(totalLearned) > 2.8 ? 2.8 / Math.abs(totalLearned) : 1;
    const prefix = (bandit?.implicitCount ?? 0) > 0 ? 'Learned · ' : 'Votes · ';
    for (const e of rawActive.slice(0, 4)) add(prefix + e.feature, e.value * capScale, 'trained');
    if (rawActive.length > 4) {
      add('Other learned features (' + (rawActive.length - 4) + ')', rawActive.slice(4).reduce((sum, e) => sum + e.value * capScale, 0), 'trained');
    }
  }

  // 6b. Multi-interest semantic similarity to upvoted/read & downvoted items
  if (semantic && semVecEntry) {
    if (semantic.positiveExamples.length) {
      let top1 = -1, top2 = -1;
      for (const ex of semantic.positiveExamples) {
        if (ex.id === item.id) continue;
        const s = cosineSim(semVecEntry.vec, ex.vec) * ex.weight;
        if (s > top1) { top2 = top1; top1 = s; }
        else if (s > top2) top2 = s;
      }
      const posSim = top2 > -1 ? (top1 + top2) / 2 : top1;
      if (posSim > 0.34) {
        add('Semantic match · similar to likes', Math.min(1.45, (posSim - 0.34) * 5.0), 'trained');
      }
    }
    if (semantic.negativeExamples.length) {
      let top1 = -1, top2 = -1;
      for (const ex of semantic.negativeExamples) {
        if (ex.id === item.id) continue;
        const s = cosineSim(semVecEntry.vec, ex.vec) * ex.weight;
        if (s > top1) { top2 = top1; top1 = s; }
        else if (s > top2) top2 = s;
      }
      const negSim = top2 > -1 ? (top1 + top2) / 2 : top1;
      if (negSim > 0.36) {
        add('Semantic match · similar to dislikes', -Math.min(1.85, (negSim - 0.36) * 6.0), 'trained');
      }
    }
  }

  // 7. Bounded LinUCB-style novelty bonus for fresh, high-craft, under-explored voices
  if (
    !wellnessFlagged && cooldown === 0 && kwNegTotal === 0 && !semanticAvoided && hop !== 0 && !isWireHeadline &&
    format !== 'micro' && format !== 'short' && item.kind !== 'code' &&
    ageDays !== null && ageDays <= 7
  ) {
    const authorExp = bandit?.exposure?.get('author:' + p.id) ?? 0;
    const ucb = 0.44 / Math.sqrt(1 + authorExp);
    if (ucb >= 0.14) add('Discovery · fresh voice', ucb, 'quality');
  }

  // Deterministic daily tie-break (or bounded session exploration jitter when refreshing)
  if (shuffleSeed > 0) {
    const jitter = seededRipple('s' + shuffleSeed + ':' + item.id, 0.95);
    const allowPositive = !wellnessFlagged && kwNegTotal === 0 && !semanticAvoided;
    const applied = jitter > 0 && !allowPositive ? 0 : jitter;
    if (Math.abs(applied) >= 0.02) add('Session variety', applied, 'quality');
  } else {
    const ripple = dailyRipple(item.id, now);
    if (Math.abs(ripple) >= 0.02) add('Daily variety', ripple, 'quality');
  }

  const score = factors.reduce((cents, f) => cents + Math.round(f.delta * 100), 0) / 100;
  const { id, name, handle, siteUrl, avatar, color, followed } = p;
  const { authorId: _authorId, ...fields } = item;
  return { ...fields, author: { id, name, handle, siteUrl, avatar, color, followed: Boolean(followed) }, vote, score, blame: { ...blame, factors } };
}

function titleTokenSet(item: ScoredItem): Set<string> {
  return new Set(words([item.title, ...(item.tags ?? []).slice(0, 4)].join(' ')).map(singular));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

export function diversifyCurated(
  ranked: ScoredItem[],
  { balanceKinds = true, tieBreak }: { balanceKinds?: boolean; tieBreak?: (a: ScoredItem, b: ScoredItem) => number } = {}
): ScoredItem[] {
  if (ranked.length < 2) return [...ranked];
  const byScore = (a: ScoredItem, b: ScoredItem) => b.score - a.score || (tieBreak ? tieBreak(a, b) : 0);
  const addFactors = (item: ScoredItem, extra: Factor[]): ScoredItem => {
    if (!extra.length) return item;
    const factors = [...item.blame.factors, ...extra];
    const score = factors.reduce((cents, f) => cents + Math.round(f.delta * 100), 0) / 100;
    return { ...item, score, blame: { ...item.blame, factors } };
  };

  // Detect multi-author link aggregators (e.g. Hacker News, Lobsters) whose items span many distinct external domains
  const authorHostStats = new Map<string, { total: number; hosts: Set<string> }>();
  for (const item of ranked) {
    let rec = authorHostStats.get(item.author.id);
    if (!rec) { rec = { total: 0, hosts: new Set() }; authorHostStats.set(item.author.id, rec); }
    rec.total++;
    const h = itemHost(item.itemUri);
    if (h) rec.hosts.add(h);
  }
  const aggregators = new Set<string>();
  for (const [id, rec] of authorHostStats) {
    if (rec.hosts.size >= 4 && rec.hosts.size / rec.total >= 0.6) aggregators.add(id);
  }

  // Pre-sort descending by base score and build top 80 greedily for rhythmic variety + MMR deduplication
  const pool = [...ranked].sort(byScore).map(item => ({
    item,
    format: classifyFormat(item),
    host: itemHost(item.itemUri),
    tokens: titleTokenSet(item)
  }));
  const slateLimit = Math.min(80, pool.length);
  const picked: ScoredItem[] = [];
  const pickedFormats: ItemFormat[] = [];
  const pickedKinds: string[] = [];
  const pickedAuthors: string[] = [];
  const pickedVia: Array<string | null> = [];
  const recentTokens: Array<Set<string>> = [];
  const authorCounts = new Map<string, number>();
  const hostCounts = new Map<string, number>();
  const kindCounts = new Map<string, number>();
  const viaCounts = new Map<string, number>();
  let microCount = 0;
  let videoCount = 0;

  for (let slot = 0; slot < slateLimit; slot++) {
    let bestIdx = 0;
    let bestScore = -Infinity;
    let bestExtras: Factor[] = [];
    const scanWindow = Math.min(pool.length, 160);
    const prevAuthor = pickedAuthors[slot - 1] ?? '';
    const prevFormat = pickedFormats[slot - 1] ?? '';
    const prevKind1 = pickedKinds[slot - 1] ?? '';
    const prevKind2 = pickedKinds[slot - 2] ?? '';
    const prevVia = pickedVia[slot - 1] ?? null;

    for (let i = 0; i < scanWindow; i++) {
      const cand = pool[i];
      const item = cand.item;
      const extras: Factor[] = [];
      let adj = 0;

      const isAgg = aggregators.has(item.author.id);
      const aCount = authorCounts.get(item.author.id) ?? 0;
      if (aCount >= 1) {
        const basePen = isAgg
          ? (aCount === 1 ? 0.25 : aCount === 2 ? 0.55 : aCount === 3 ? 0.95 : 0.95 + 0.65 * (aCount - 3))
          : 1.55 * aCount;
        const adjPen = item.author.id === prevAuthor ? (isAgg ? 1.4 : 1.8) : 0;
        const pen = -Math.min(isAgg ? 4.2 : 4.8, basePen + adjPen);
        extras.push({ label: 'Feed diversity · #' + (aCount + 1) + ' from ' + item.author.name, delta: rounded(pen), type: 'quality' });
        adj += pen;
      }
      if (isAgg && cand.host && !GENERIC_HOSTS.has(cand.host)) {
        const hCount = hostCounts.get(cand.host) ?? 0;
        if (hCount >= 1) {
          const pen = -Math.min(2.4, 1.2 * hCount);
          extras.push({ label: 'Domain diversity · #' + (hCount + 1) + ' from ' + cand.host, delta: rounded(pen), type: 'quality' });
          adj += pen;
        }
      }

      const via = item.blame?.hop === 2 ? item.blame.intermediaryId : null;
      const vCount = via ? (viaCounts.get(via) ?? 0) : 0;
      if (via && vCount >= 1) {
        const pen = -Math.min(2.0, 0.5 * vCount + (via === prevVia ? 0.4 : 0));
        extras.push({ label: '2nd-hop diversity · #' + (vCount + 1) + ' via same follow', delta: rounded(pen), type: 'quality' });
        adj += pen;
      }

      if (balanceKinds) {
        const microAllowance = Math.floor((slot + 2) / 5);
        if (cand.format === 'micro' && microCount >= microAllowance) {
          const pen = -Math.min(2.2, 0.75 * (microCount - microAllowance + 1));
          extras.push({ label: 'Wellness pacing · deeper reads first', delta: rounded(pen), type: 'wellness' });
          adj += pen;
        }
        const videoTarget = Math.floor((slot + 3) / 6);
        if (cand.format === 'video' && videoCount < videoTarget && slot > 0 && prevFormat !== 'video' && aCount === 0 && item.score >= 0.4) {
          const blocked = item.blame.factors.some(f =>
            (f.type === 'taste' && f.delta < 0) ||
            (f.type === 'wellness' && f.delta < 0 && String(f.label || '').startsWith('Wellness · '))
          );
          if (!blocked) {
            const lift = 1.05;
            extras.push({ label: 'Feed variety · video break', delta: lift, type: 'quality' });
            adj += lift;
          }
        }
        const kCount = kindCounts.get(item.kind) ?? 0;
        const kindAllowance = 3 + Math.floor(slot / 4);
        if (kCount >= kindAllowance) {
          const pen = -Math.min(1.6, 0.4 * (kCount - kindAllowance + 1));
          extras.push({ label: 'Feed diversity · balancing ' + item.kind + 's', delta: rounded(pen), type: 'quality' });
          adj += pen;
        }
        if (slot > 0 && cand.format === prevFormat && aCount === 0) {
          const pen = -0.32;
          extras.push({ label: 'Rhythm · alternating formats', delta: pen, type: 'quality' });
          adj += pen;
        }
        if (slot > 1 && item.kind === prevKind1 && item.kind === prevKind2) {
          const pen = -0.55;
          extras.push({ label: 'Rhythm · breaking ' + item.kind + ' streak', delta: pen, type: 'quality' });
          adj += pen;
        }
      }

      let maxSim = 0;
      for (const rt of recentTokens) {
        const sim = jaccard(cand.tokens, rt);
        if (sim > maxSim) maxSim = sim;
      }
      if (maxSim >= 0.35) {
        const pen = -Math.min(1.6, 1.45 * maxSim);
        extras.push({ label: 'Topic variety · similar to nearby post', delta: rounded(pen), type: 'quality' });
        adj += pen;
      }

      const eff = item.score + adj;
      if (eff > bestScore || (eff === bestScore && tieBreak && tieBreak(item, pool[bestIdx].item) < 0)) {
        bestScore = eff;
        bestIdx = i;
        bestExtras = extras;
      }
    }

    const chosen = pool.splice(bestIdx, 1)[0];
    const finalized = addFactors(chosen.item, bestExtras);
    picked.push(finalized);
    pickedFormats.push(chosen.format);
    pickedKinds.push(chosen.item.kind);
    pickedAuthors.push(chosen.item.author.id);
    const via = chosen.item.blame?.hop === 2 ? chosen.item.blame.intermediaryId : null;
    pickedVia.push(via);
    if (chosen.format === 'micro') microCount++;
    if (chosen.format === 'video') videoCount++;
    authorCounts.set(chosen.item.author.id, (authorCounts.get(chosen.item.author.id) ?? 0) + 1);
    if (chosen.host && !GENERIC_HOSTS.has(chosen.host)) hostCounts.set(chosen.host, (hostCounts.get(chosen.host) ?? 0) + 1);
    kindCounts.set(chosen.item.kind, (kindCounts.get(chosen.item.kind) ?? 0) + 1);
    if (via) viaCounts.set(via, (viaCounts.get(via) ?? 0) + 1);
    recentTokens.push(chosen.tokens);
    if (recentTokens.length > 5) recentTokens.shift();
  }

  // Fast linear tail beyond slot 80
  const tail = pool.map(({ item }) => {
    const aCount = authorCounts.get(item.author.id) ?? 0;
    authorCounts.set(item.author.id, aCount + 1);
    const step = aggregators.has(item.author.id) ? 0.55 : 1.35;
    return aCount >= 1
      ? addFactors(item, [{ label: 'Feed diversity · #' + (aCount + 1) + ' from ' + item.author.name, delta: rounded(-Math.min(4.5, step * aCount)), type: 'quality' }])
      : item;
  }).sort(byScore);

  return [...picked, ...tail];
}

/* ---------- Taste-informed Feeling Lucky ---------- */

export type LuckyBucket = 'video' | 'blog' | 'bluesky' | 'creator' | 'other';

export interface LuckyCandidate {
  key: string;
  bucket: LuckyBucket;
  url: string;
  score: number;
  weight: number;
  authorId: string;
  authorName: string;
  title: string;
  itemId?: string;
  hop?: Hop | null;
}

export interface LuckyPool {
  bucketWeights: Record<LuckyBucket, number>;
  candidates: LuckyCandidate[];
}

export interface PickLuckyOptions {
  excludeKeys?: Iterable<string>;
  lastKey?: string;
  lastBucket?: LuckyBucket | '';
  lastAuthorId?: string;
  random?: () => number;
}

const LUCKY_BUCKET_ORDER: readonly LuckyBucket[] = ['video', 'blog', 'bluesky', 'creator', 'other'];

function safeHttpUrl(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s || /[\x00-\x1f\x7f]/.test(s)) return '';
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password ? u.href : '';
  } catch {
    return '';
  }
}

export function resolvePersonPageUrl(person: Partial<Person> | null | undefined): string {
  const direct = safeHttpUrl(person?.siteUrl);
  if (direct && !/^https?:\/\/api\.openalex\.org\/?$/i.test(direct)) return direct;
  for (const s of person?.sources || []) {
    const u = safeHttpUrl(s?.uri);
    if (!u) continue;
    try {
      const parsed = new URL(u);
      if (/^bsky\.app$/i.test(parsed.hostname)) {
        const m = /^\/profile\/([^/]+)/i.exec(parsed.pathname);
        if (m) return `https://bsky.app/profile/${encodeURIComponent(m[1])}`;
      }
      if (/^(?:www\.|m\.)?youtube\.com$/i.test(parsed.hostname) && parsed.searchParams.get('channel_id')) {
        return `https://www.youtube.com/channel/${encodeURIComponent(parsed.searchParams.get('channel_id')!)}`;
      }
      if (/^api\.openalex\.org$/i.test(parsed.hostname)) {
        const id = /author\.id:(A\d+)/i.exec(parsed.searchParams.get('filter') ?? '')?.[1];
        if (id) return `https://openalex.org/authors/${id.toUpperCase()}`;
      }
      if (/^scholar\.google\.com$/i.test(parsed.hostname) && parsed.pathname === '/citations' && parsed.searchParams.get('user')) {
        return `https://scholar.google.com/citations?user=${encodeURIComponent(parsed.searchParams.get('user')!)}`;
      }
      if (/^(?:www\.)?github\.com$/i.test(parsed.hostname)) {
        const m = /^\/([^/]+)\.atom$/i.exec(parsed.pathname);
        if (m) return `https://github.com/${encodeURIComponent(m[1])}`;
      }
      if (/^(?:www\.)?letterboxd\.com$/i.test(parsed.hostname)) {
        const m = /^\/([^/]+)\/rss\/?$/i.exec(parsed.pathname);
        if (m) return `https://letterboxd.com/${encodeURIComponent(m[1])}/`;
      }
      if (/^(?:www\.)?myanimelist\.net$/i.test(parsed.hostname) && parsed.searchParams.get('u')) {
        return `https://myanimelist.net/profile/${encodeURIComponent(parsed.searchParams.get('u')!)}`;
      }
      return parsed.origin + '/';
    } catch {}
  }
  return '';
}

export function classifyLuckyBucket(item: RawItem): Exclude<LuckyBucket, 'creator'> | null {
  const format = classifyFormat(item);
  if (format === 'short') return null;
  if (format === 'video') return 'video';
  if (format === 'micro') return 'bluesky';
  if ((format === 'longform' && item.kind !== 'code') || format === 'review') return 'blog';
  if (format === 'paper' || format === 'podcast') return 'other';
  return null;
}

export function luckyItemScore(item: ScoredItem, bucket: Exclude<LuckyBucket, 'creator'>): { score: number; wellnessFlagged: boolean } {
  const factors = item.blame?.factors;
  if (!Array.isArray(factors) || !factors.length) {
    return { score: Number.isFinite(item.score) ? item.score : 0, wellnessFlagged: false };
  }
  let score = 0;
  let wellnessFlagged = false;
  const recencyScale = bucket === 'bluesky' ? 0.5 : 0.35;
  for (const f of factors) {
    if (!f || !Number.isFinite(f.delta)) continue;
    if (f.type === 'recency') score += f.delta * recencyScale;
    else if (f.type === 'taste' || f.type === 'trained') score += f.delta * 1.25;
    else score += f.delta;
    if (f.type === 'wellness' && f.delta < 0 && String(f.label || '').startsWith('Wellness · ')) {
      wellnessFlagged = true;
    }
  }
  return { score: rounded(score), wellnessFlagged };
}

export function buildLuckyPool(
  scoredItems: ScoredItem[],
  people: Iterable<Person>,
  priors: Record<string, number> = {}
): LuckyPool {
  const peopleList = [...(people || [])];
  const peopleById = new Map<string, Person>(peopleList.map(p => [p.id, p]));
  const authorAffinities = new Map<string, number[]>();

  type RawEntry = { item: ScoredItem; url: string; score: number; wellnessFlagged: boolean; hop: Hop };
  const byBucket: Record<Exclude<LuckyBucket, 'creator'>, RawEntry[]> = { video: [], blog: [], bluesky: [], other: [] };

  for (const item of scoredItems || []) {
    const authorId = item.author?.id ?? '';
    const person = peopleById.get(authorId);
    const hop = (item.blame?.hop ?? person?.hop ?? null) as Hop | null;
    if ((hop !== 1 && hop !== 2) || person?.muted) continue;

    // Track per-author taste affinity (including downvotes) so creator pages are taste-informed too
    let affinity = item.vote === 1 ? 1.2 : item.vote === -1 ? -2.0 : 0;
    for (const f of item.blame?.factors || []) {
      if (f.type === 'taste' || f.type === 'trained' || f.type === 'quality') affinity += f.delta;
    }
    let affs = authorAffinities.get(authorId);
    if (!affs) { affs = []; authorAffinities.set(authorId, affs); }
    affs.push(affinity);

    if (item.vote === -1) continue;
    const url = safeHttpUrl(item.itemUri);
    if (!url) continue;
    const bucket = classifyLuckyBucket(item);
    if (!bucket) continue;
    const { score, wellnessFlagged } = luckyItemScore(item, bucket);
    byBucket[bucket].push({ item, url, score, wellnessFlagged, hop });
  }

  const hasPrimaryItems = byBucket.video.length > 0 || byBucket.blog.length > 0 || byBucket.bluesky.length > 0;
  const activeItemBuckets: Array<Exclude<LuckyBucket, 'creator'>> = hasPrimaryItems
    ? ['video', 'blog', 'bluesky']
    : ['other'];

  const candidates: LuckyCandidate[] = [];
  const itemTemp = 1.45;

  for (const bucket of activeItemBuckets) {
    let entries = byBucket[bucket];
    if (!entries.length) continue;
    if (bucket === 'bluesky') {
      const clean = entries.filter(e => !e.wellnessFlagged);
      if (clean.length) entries = clean;
    }

    const byAuthor = new Map<string, RawEntry[]>();
    for (const entry of entries) {
      const aid = entry.item.author?.id || '';
      let list = byAuthor.get(aid);
      if (!list) { list = []; byAuthor.set(aid, list); }
      list.push(entry);
    }

    const capped: Array<RawEntry & { authorRank: number }> = [];
    const capPerAuthor = bucket === 'bluesky' ? 4 : 5;
    for (const list of byAuthor.values()) {
      list.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
      for (let idx = 0; idx < Math.min(capPerAuthor, list.length); idx++) {
        capped.push({ ...list[idx], authorRank: idx });
      }
    }

    capped.sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
    const sliced = capped.slice(0, bucket === 'bluesky' ? 120 : 80);
    const maxScore = sliced[0]?.score ?? 0;

    for (const entry of sliced) {
      const w = Math.exp((entry.score - maxScore) / itemTemp) / (1 + 0.65 * entry.authorRank);
      candidates.push({
        key: 'item:' + entry.item.id,
        bucket,
        url: entry.url,
        score: entry.score,
        weight: Math.max(0.0001, Math.round(w * 10_000) / 10_000),
        authorId: entry.item.author?.id || '',
        authorName: entry.item.author?.name || '',
        title: entry.item.title || '',
        itemId: entry.item.id,
        hop: entry.hop
      });
    }
  }

  // Taste-informed 1st & 2nd degree creator pages
  const creatorRows: Array<{ person: Person; url: string; score: number }> = [];
  for (const person of peopleList) {
    if ((person.hop !== 1 && person.hop !== 2) || person.muted) continue;
    const url = resolvePersonPageUrl(person);
    if (!url) continue;
    const affs = authorAffinities.get(person.id);
    let tasteLift = 0;
    if (affs?.length) {
      const top = [...affs].sort((a, b) => b - a).slice(0, 2);
      const mean = top.reduce((s, v) => s + v, 0) / top.length;
      tasteLift = 0.35 * Math.max(-1.5, Math.min(2.0, mean));
    }
    const score = rounded((person.hop === 1 ? 0.35 : 0) + tasteLift);
    creatorRows.push({ person, url, score });
  }
  creatorRows.sort((a, b) => b.score - a.score || a.person.id.localeCompare(b.person.id));
  const maxCreatorScore = creatorRows[0]?.score ?? 0;
  for (const row of creatorRows) {
    const w = Math.exp((row.score - maxCreatorScore) / 1.8);
    candidates.push({
      key: 'person:' + row.person.id,
      bucket: 'creator',
      url: row.url,
      score: row.score,
      weight: Math.max(0.0001, Math.round(w * 10_000) / 10_000),
      authorId: row.person.id,
      authorName: row.person.name,
      title: row.person.name,
      hop: row.person.hop ?? null
    });
  }

  const videoPrior = priors['kind:video'] ?? 0;
  const postPrior = priors['kind:post'] ?? 0;
  const bucketWeights: Record<LuckyBucket, number> = {
    video: videoPrior < 0 ? 0.08 : videoPrior > 0 ? 0.34 : 0.30,
    blog: postPrior < 0 ? 0.14 : 0.30,
    bluesky: postPrior < 0 ? 0.10 : 0.22,
    creator: 0.18,
    other: 0.15
  };

  return { bucketWeights, candidates };
}

function drawWeighted<T>(entries: Array<{ item: T; weight: number }>, random: () => number): T | null {
  if (!entries.length) return null;
  let total = 0;
  for (const e of entries) total += Math.max(0, e.weight);
  if (total <= 0) return entries[0].item;
  const roll = Math.min(1 - 1e-12, Math.max(0, random())) * total;
  let acc = 0;
  for (const e of entries) {
    acc += Math.max(0, e.weight);
    if (roll < acc) return e.item;
  }
  return entries[entries.length - 1].item;
}

export function pickLuckyTarget(
  pool: LuckyPool | null | undefined,
  { excludeKeys, lastKey = '', lastBucket = '', lastAuthorId = '', random = Math.random }: PickLuckyOptions = {}
): LuckyCandidate | null {
  const all = (pool?.candidates || []).filter(c => Boolean(safeHttpUrl(c?.url)));
  if (!all.length) return null;

  const excluded = new Set<string>(excludeKeys || []);
  if (lastKey) excluded.add(lastKey);
  let eligible = excluded.size ? all.filter(c => !excluded.has(c.key)) : all;
  if (!eligible.length && lastKey) eligible = all.filter(c => c.key !== lastKey);
  if (!eligible.length) eligible = all;

  const grouped = new Map<LuckyBucket, LuckyCandidate[]>();
  for (const c of eligible) {
    let list = grouped.get(c.bucket);
    if (!list) { list = []; grouped.set(c.bucket, list); }
    list.push(c);
  }

  const activeBuckets = LUCKY_BUCKET_ORDER.filter(b => (grouped.get(b)?.length ?? 0) > 0);
  if (!activeBuckets.length) return null;

  const chosenBucket = drawWeighted(
    activeBuckets.map(bucket => {
      const base = Math.max(0.01, Number(pool?.bucketWeights?.[bucket]) || 0.2);
      const damp = activeBuckets.length >= 2 && lastBucket && bucket === lastBucket ? 0.45 : 1;
      return { item: bucket, weight: base * damp };
    }),
    random
  );
  if (!chosenBucket) return null;

  const bucketItems = grouped.get(chosenBucket) || [];
  const hasOtherAuthor = Boolean(lastAuthorId && bucketItems.some(c => c.authorId !== lastAuthorId));
  return drawWeighted(
    bucketItems.map(c => ({
      item: c,
      weight: Math.max(1e-6, Number(c.weight) || 1) * (hasOtherAuthor && c.authorId === lastAuthorId ? 0.35 : 1)
    })),
    random
  );
}

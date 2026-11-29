// Pure TypeScript deduplication, ranking, taste parsing, vote model, provenance, and shared types.
// Zero Node.js dependencies — shared directly by the Node engine and the browser static client.

export type Kind = 'post' | 'paper' | 'film' | 'music' | 'anime' | 'book' | 'video' | 'code';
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

export interface ItemMedia {
  image?: string;
  rating?: string;
  duration?: string;
  venue?: string;
  engagement?: { likes: number; reposts: number };
  alsoOn?: AlsoOnLink[];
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
  type: 'taste' | 'trained' | 'graph' | 'recency' | 'quality';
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
  for (const field of ['image', 'duration', 'rating', 'venue', 'engagement'] as const) {
    if (!media[field] && secondary.media?.[field]) (media as Record<string, unknown>)[field] = secondary.media[field];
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

const words = (text: unknown): string[] =>
  (String(text ?? '').toLowerCase().match(/[\p{L}][\p{L}\p{N}-]*/gu) ?? [])
    .filter(w => w.length > 1 && w.length < 50 && !stopwords.has(w));
const singular = (w: string): string => (w.endsWith('s') && !/(?:ss|us|is)$/.test(w) ? w.slice(0, -1) : w);

const domains: Record<string, RegExp> = {
  post: /\b(?:posts?|blogs?|essays?|articles?|writing)\b/, paper: /\b(?:papers?|research|scholar|science|journals?)\b/,
  film: /\b(?:films?|movies?|cinema|letterboxd)\b/, music: /\b(?:music|albums?|records?|songs?|aoty)\b/,
  anime: /\b(?:anime|manga|sakuga|myanimelist)\b/, book: /\b(?:books?|novels?|reading|fiction|literature)\b/,
  video: /\b(?:videos?|youtube|lectures?)\b/, code: /\b(?:code|coding|programming|software|github)\b/
};
const markers = /(\b(?:don['’]t\s+(?:like|want)|do\s+not\s+(?:like|want)|no more|less|fewer|avoid|hide|dislike|skip|no|not|more|prefer|enjoy|love|(?:i|we|but)\s+like)\b|[.!?;\n]+)/gi;
const negative = /^(?:don|do not|no\b|not\b|less|fewer|avoid|hide|dislike|skip)/;
const routinePatterns: Record<string, RegExp> = {
  'commit': /\b(?:commits?|committed|commit logs?)\b/i,
  'pushed to': /\bpush(?:ed|es) (?:to |[\w./-]+)/i,
  'merged pull request': /\b(?:merged|opened|closed) (?:a |an )?(?:pull request|pr)\b/i,
  'branch activity': /\b(?:created|deleted) (?:a |the )?(?:branch|tag)\b/i,
  'software release': /(?:^|\b)release:\s*[\w.-]+\s+v?\d+\.\d+/i
};

export function parseTaste(tasteText = ''): Record<string, number> {
  const priors: Record<string, number> = Object.create(null);
  let sign = 1;
  const parts = String(tasteText ?? '').toLowerCase().split(markers);
  for (let i = 0; i < parts.length; i++) {
    const clause = parts[i];
    if (i % 2) { sign = negative.test(clause) ? -1 : 1; continue; }
    for (const [kind, pattern] of Object.entries(domains)) {
      if (pattern.test(clause)) priors['kind:' + kind] = sign * 1.35;
    }
    for (const token of words(clause)) priors['keyword:' + singular(token)] = sign * 0.45;
    if (/\b(?:routine|commits?|commit logs?|push(?:ed|es)?|pull requests?|branch activity)\b/.test(clause)) {
      for (const phrase of Object.keys(routinePatterns)) priors['keyword:' + phrase] = sign * 2.1;
    }
  }
  return priors;
}

const featureScale: Record<string, number> = { kind: 1.15, author: 1, source: 0.65, hop: 0.45, tag: 0.72, word: 0.65 };

export function featuresFor(item: RawItem, hop: number): string[] {
  const tokenCounts = new Map<string, number>();
  function count(text: string, strength: number) {
    for (const word of words(text)) tokenCounts.set(word, (tokenCounts.get(word) ?? 0) + strength);
  }
  count(item.title, 3);
  count(item.body, 1);
  const tokens = [...tokenCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8);
  const authorId = item.authorId ?? item.author?.id ?? '';
  return [...new Set([
    'kind:' + item.kind, 'author:' + authorId, 'source:' + item.adapter, 'hop:' + hop,
    ...(item.tags ?? []).slice(0, 8).map(tag => 'tag:' + String(tag).toLowerCase()),
    ...tokens.map(([word]) => 'word:' + word)
  ])];
}

function vector(features: string[]): Array<[string, number]> {
  const scaled: Array<[string, number]> = features.map(feature => [feature, featureScale[feature.split(':', 1)[0]] ?? 1]);
  const norm = Math.hypot(...scaled.map(([, value]) => value));
  return scaled.map(([feature, value]) => [feature, value / norm]);
}

export function trainModel(votes: Record<string, Vote>, featureSets: Record<string, string[]>): Map<string, number> {
  const examples = Object.keys(votes || {}).sort().filter(id => Math.abs(votes[id]) === 1 && featureSets?.[id]?.length)
    .map(id => ({ target: 3 * votes[id], x: vector(featureSets[id]) }));
  const weights = new Map<string, number>();
  if (!examples.length) return weights;
  for (let pass = 0; pass < 32; pass++) {
    const gradient = new Map<string, number>();
    for (const { x, target } of examples) {
      const prediction = x.reduce((sum, [f, v]) => sum + (weights.get(f) ?? 0) * v, 0);
      for (const [f, v] of x) gradient.set(f, (gradient.get(f) ?? 0) + (target - prediction) * v);
    }
    for (const [f, sum] of gradient) {
      const previous = weights.get(f) ?? 0;
      weights.set(f, previous + 0.75 * (sum / examples.length - 0.12 * previous));
    }
  }
  return weights;
}

const rounded = (x: number): number => Math.round(x * 100) / 100 || 0;

export function modelSummary(weights: Map<string, number>, state?: Partial<State>): ModelSummary {
  const entries = [...weights].map(([feature, value]) => ({ feature, weight: rounded(value) }));
  const votes = Object.values(state?.votes || {});
  return {
    upvotes: votes.filter(v => v === 1).length,
    downvotes: votes.filter(v => v === -1).length,
    topPositive: entries.filter(e => e.weight > 0).sort((a, b) => b.weight - a.weight || a.feature.localeCompare(b.feature)).slice(0, 8),
    topNegative: entries.filter(e => e.weight < 0).sort((a, b) => a.weight - b.weight || a.feature.localeCompare(b.feature)).slice(0, 8)
  };
}

export function scoreItem(
  item: RawItem,
  graph: Graph,
  { priors, weights, vote = 0, now = Date.now() }: { priors: Record<string, number>; weights: Map<string, number>; vote?: Vote; now?: number }
): ScoredItem {
  const p = graph.people.get(item.authorId ?? '')!;
  const hop = (p.hop ?? 2) as Hop;
  const blame = provenance(p, graph, item.sourceUri);
  const factors: Factor[] = [];
  const add = (label: string, value: number, type: Factor['type']) => { factors.push({ label, delta: rounded(value), type }); };
  add(['Your own feed', 'Direct follow', 'Through a direct follow'][hop], [0.95, 0.8, 0.45][hop], 'graph');
  const via = p.discoveredVia ?? [];
  if (hop === 2 && via.length > 1) {
    add('Followed by ' + via.length + ' of your follows', Math.min(0.75, 0.25 * (via.length - 1)), 'graph');
  } else if (hop === 2 && p.discoveryMethod === 'bluesky' && Number.isFinite(p.intermediaryFollowsCount) && (p.intermediaryFollowsCount ?? 0) > 300) {
    const fc = p.intermediaryFollowsCount!;
    const penalty = fc > 1500 ? -0.95 : fc > 750 ? -0.65 : -0.35;
    add('Broad Bluesky follow list (' + fc.toLocaleString('en-US') + ' follows)', penalty, 'graph');
  }
  const age = item.publishedAt ? Math.max(0, Math.floor((now - Date.parse(item.publishedAt)) / 86_400_000)) : null;
  add(age === null ? 'Publication date unknown' : 'Freshness · ' + age + (age === 1 ? ' day old' : ' days old'), age === null ? 0 : 1.3 * 2 ** (-age / 45), 'recency');
  const kindPrior = priors['kind:' + item.kind];
  if (kindPrior) add('Taste for ' + item.kind, kindPrior, 'taste');
  const content = [item.title, item.body, ...(item.tags ?? [])].join(' ');
  const routine = Object.entries(routinePatterns).find(([phrase, pattern]) => priors['keyword:' + phrase] && pattern.test(content));
  if (routine) add('Routine activity · ' + routine[0], priors['keyword:' + routine[0]], 'taste');
  for (const word of new Set(words(content).map(singular))) {
    const weight = priors['keyword:' + word];
    if (weight && !Object.hasOwn(routinePatterns, word)) add('Taste keyword · ' + word, weight, 'taste');
  }
  if (item.body && item.body !== item.title && item.body.length >= 45) add('Includes a written summary', 0.18, 'quality');
  if (item.media?.venue || item.media?.rating) add('Includes a credit or rating', 0.12, 'quality');
  if (hop === 2 && item.media?.engagement) {
    const likes = Number(item.media.engagement.likes) || 0;
    const reposts = Number(item.media.engagement.reposts) || 0;
    const signal = likes + 2 * reposts;
    if (signal < 15) add('Low 2nd-hop engagement (' + likes + (likes === 1 ? ' like)' : ' likes)'), -0.85, 'quality');
    else if (signal >= 100) add('High 2nd-hop engagement (' + likes + ' likes)', 0.3, 'quality');
  }
  if (weights.size) {
    const active = vector(featuresFor(item, hop)).map(([feature, v]) => ({ feature, value: (weights.get(feature) ?? 0) * v }))
      .filter(e => e.value !== 0).sort((a, b) => Math.abs(b.value) - Math.abs(a.value) || a.feature.localeCompare(b.feature));
    for (const e of active.slice(0, 4)) add('Votes · ' + e.feature, e.value, 'trained');
    if (active.length > 4) add('Other learned features (' + (active.length - 4) + ')', active.slice(4).reduce((sum, e) => sum + e.value, 0), 'trained');
  }
  const score = factors.reduce((cents, f) => cents + Math.round(f.delta * 100), 0) / 100;
  const { id, name, handle, siteUrl, avatar, color, followed } = p;
  const { authorId: _authorId, ...fields } = item;
  return { ...fields, author: { id, name, handle, siteUrl, avatar, color, followed: Boolean(followed) }, vote, score, blame: { ...blame, factors } };
}

export function diversifyCurated(
  ranked: ScoredItem[],
  { balanceKinds = true, tieBreak }: { balanceKinds?: boolean; tieBreak?: (a: ScoredItem, b: ScoredItem) => number } = {}
): ScoredItem[] {
  const byScore = (a: ScoredItem, b: ScoredItem) => b.score - a.score || (tieBreak ? tieBreak(a, b) : 0);
  const addFactors = (item: ScoredItem, extra: Factor[]): ScoredItem => {
    if (!extra.length) return item;
    const factors = [...item.blame.factors, ...extra];
    const score = factors.reduce((cents, f) => cents + Math.round(f.delta * 100), 0) / 100;
    return { ...item, score, blame: { ...item.blame, factors } };
  };
  const seenAuthor = new Map<string, number>();
  const byAuthor = [...ranked].sort(byScore).map(item => {
    const authorRank = seenAuthor.get(item.author.id) ?? 0;
    seenAuthor.set(item.author.id, authorRank + 1);
    return authorRank >= 1
      ? addFactors(item, [{ label: 'Feed diversity · #' + (authorRank + 1) + ' from ' + item.author.name, delta: rounded(-Math.min(4.5, 1.35 * authorRank)), type: 'quality' }])
      : item;
  }).sort(byScore);

  const seenKind = new Map<string, number>();
  const seenIntermediary = new Map<string, number>();
  return byAuthor.map(item => {
    const kindRank = seenKind.get(item.kind) ?? 0;
    seenKind.set(item.kind, kindRank + 1);
    const via = item.blame?.hop === 2 ? item.blame.intermediaryId : null;
    const viaRank = via ? (seenIntermediary.get(via) ?? 0) : 0;
    if (via) seenIntermediary.set(via, viaRank + 1);
    const extra: Factor[] = [];
    if (via && viaRank >= 1) {
      extra.push({ label: '2nd-hop diversity · #' + (viaRank + 1) + ' via same follow', delta: rounded(-Math.min(1.75, 0.45 * viaRank)), type: 'quality' });
    }
    if (balanceKinds && kindRank >= 3) {
      extra.push({ label: 'Feed diversity · balancing ' + item.kind + 's', delta: rounded(-Math.min(1.8, 0.45 * (kindRank - 2))), type: 'quality' });
    }
    return addFactors(item, extra);
  }).sort(byScore);
}

// Data store (state.json, cache.json, daily editions), social graph computation, and feed refresher.
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  canonicalUrl, clampDiscoveryLimit, DEFAULT_DISCOVERY_PER_FOLLOW, feedUri, MAX_DISCOVERY_PER_FOLLOW, newest, provenance,
  type DiscoveryMethod, type EditionSnapshot, type Graph, type GraphEdge, type Person, type RawItem, type Source, type State
} from '../web/rank.ts';
import {
  blueskyHandle, blueskyPostKey, digest, discoverPrimaryFeedFromBluesky, discoveryInputs, discoveryKey, feedPerson,
  fetchBlueskyEngagement, fetchBlueskyProfiles, fetchSource, guessSource, matchDiscovery, readDiscoveryList, rootDir,
  type DiscoveryInput, type FetchOptions
} from './fetch.ts';
import { defaultSeed } from './people.ts';
import { webUrl } from './xml.ts';

export { feedUri, newest, provenance };
export const SELF = 'murfalo';
export const cacheKey = (id: string, uri: string): string => id + ' ' + uri;
export const defaultDataDir = join(rootDir, 'data');

export interface Cache {
  lastRefreshedAt: string | null;
  sources: Record<string, any>;
  items: RawItem[];
  discoveredPeople: Record<string, Person>;
  edges: GraphEdge[];
  discoveryChecks: Record<string, { startedMicros: number; error: string | null; followsCount?: number; limit?: number }>;
}

export interface Store {
  dataDir: string;
  seed: () => { people: Person[] };
  read: {
    (key: 'state'): State;
    (key: 'cache'): Cache;
  };
  snapshot: () => { seed: { people: Person[] }; state: State; cache: Cache };
  change: {
    <R>(key: 'state', update: (value: State) => R): Promise<R>;
    <R>(key: 'cache', update: (value: Cache) => R): Promise<R>;
  };
}

export function defaultTaste(): string {
  return 'I like posts, papers, podcasts, and reviews of films, albums, anime and books. Show me less routine activity, such as commit logs.';
}

const defaults = {
  cache: (): Cache => ({ lastRefreshedAt: null, sources: {}, items: [], discoveredPeople: {}, edges: [], discoveryChecks: {} }),
  state: (): State => ({
    tasteText: defaultTaste(),
    discoveryPerFollow: DEFAULT_DISCOVERY_PER_FOLLOW,
    votes: {},
    voteFeatures: {},
    people: [],
    overrides: {}
  })
};

function atomicWrite(file: string, value: unknown, staging: string, initial = false) {
  const tmp = join(staging, '.murphyland-' + randomUUID() + '.tmp');
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', flush: true });
    if (initial) {
      try { linkSync(tmp, file); } catch (error: any) { if (error.code !== 'EEXIST') throw error; }
    } else {
      renameSync(tmp, file);
    }
  } finally { rmSync(tmp, { force: true }); }
}

async function withLock<R>(file: string, operation: () => R): Promise<R> {
  const start = Date.now();
  while (true) {
    let fd: number;
    try { fd = openSync(file, 'wx'); } catch (error: any) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const pid = Number(readFileSync(file, 'utf8'));
        const abandoned = !pid && Date.now() - statSync(file).mtimeMs > 5000;
        if (pid > 0) process.kill(pid, 0);
        if (abandoned) rmSync(file, { force: true });
      } catch (probe: any) {
        if (probe.code === 'ESRCH') rmSync(file, { force: true });
        else if (!['ENOENT', 'EPERM'].includes(probe.code)) throw probe;
      }
      if (Date.now() - start > 15_000) throw new Error('Timed out waiting for the data store');
      await delay(20);
      continue;
    }
    try {
      writeFileSync(fd, String(process.pid));
      return operation();
    } finally {
      closeSync(fd);
      rmSync(file, { force: true });
    }
  }
}

export function createStore({ dataDir = defaultDataDir, seedGraph }: { dataDir?: string; seedGraph?: { people: Person[] } } = {}): Store {
  const dir = resolve(dataDir);
  const staging = dir === defaultDataDir ? import.meta.dirname : dir;
  mkdirSync(dir, { recursive: true });
  const seed = () => structuredClone(seedGraph ?? defaultSeed());
  function pathFor(key: 'state' | 'cache'): string {
    if (!Object.hasOwn(defaults, key)) throw new Error('Unknown data store');
    return join(dir, key + '.json');
  }
  function ensure(key: 'state' | 'cache'): string {
    const file = pathFor(key);
    if (!existsSync(file)) atomicWrite(file, defaults[key](), staging, true);
    return file;
  }
  ensure('state');
  ensure('cache');
  const readRaw = (key: 'state' | 'cache') => JSON.parse(readFileSync(ensure(key), 'utf8'));
  const read = readRaw as Store['read'];
  return {
    dataDir: dir,
    seed,
    read,
    snapshot: () => ({ seed: seed(), state: read('state'), cache: read('cache') }),
    change: ((key: 'state' | 'cache', update: (v: any) => any) => {
      const file = pathFor(key);
      return withLock(join(staging, '.murphyland-' + key + '.lock'), () => {
        const value = readRaw(key);
        const result = update(value);
        atomicWrite(file, value, staging);
        return result;
      });
    }) as Store['change']
  };
}

/* ---------- Daily edition archive ---------- */

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidEditionDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function editionDateKey(ts: number | Date = Date.now()): string {
  const d = ts instanceof Date ? ts : new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export const editionsDir = (dataDir: string): string => join(dataDir, 'editions');

export function listEditions(dataDir: string): string[] {
  let entries: string[];
  try { entries = readdirSync(editionsDir(dataDir)); }
  catch (error: any) { if (error.code === 'ENOENT') return []; throw error; }
  return entries
    .map(name => /^(\d{4}-\d{2}-\d{2})\.json$/.exec(name)?.[1])
    .filter((date): date is string => Boolean(date && isValidEditionDate(date)))
    .sort();
}

export function readEdition(dataDir: string, date: string): EditionSnapshot | null {
  if (!isValidEditionDate(date)) return null;
  try {
    const raw = JSON.parse(readFileSync(join(editionsDir(dataDir), `${date}.json`), 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch (error: any) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function writeEdition(dataDir: string, date: string, snapshot: EditionSnapshot): string {
  if (!isValidEditionDate(date)) throw new Error('Invalid edition date');
  const dir = editionsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${date}.json`);
  const tmp = join(dir, `.edition-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx', flush: true });
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
  return target;
}

export function findArchivedItem(dataDir: string, itemId: string): any {
  for (const date of listEditions(dataDir).reverse()) {
    const snap = readEdition(dataDir, date);
    const hit = snap?.items?.find(i => i.id === itemId);
    if (hit) return hit;
  }
  return null;
}

/* ---------- Social graph ---------- */

const priority: Record<string, number> = { seed: 0, opml: 1, bluesky: 2, ourspace: 3 };

export function computeGraph(seed: { people: Person[] }, state: Partial<State>, cache: Partial<Cache>): Graph & { edges: GraphEdge[] } {
  const people = new Map<string, Person>();
  const owners = new Map<string, string>();
  const counts = new Map<string, number>();
  const evidence = new Map<string, GraphEdge>();
  const routes = new Map<string, Map<string, DiscoveryMethod>>();
  const discovered = cache.discoveredPeople ?? {};
  const cacheSources = cache.sources ?? {};
  const cacheItems = cache.items ?? [];
  const perFollow = clampDiscoveryLimit(state?.discoveryPerFollow);

  for (const item of cacheItems) {
    const key = cacheKey(item.authorId ?? '', item.sourceUri);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  function add(config: Person): Person {
    const override = state.overrides?.[config.id] ?? {};
    const cached = discovered[config.id];
    const sources = new Map<string, Source>();
    const extra = (cached?.sources ?? []).filter(s => !config.sources.some(own => own.uri === s.uri));
    for (const source of [...config.sources, ...extra, ...(override.sources ?? [])]) {
      const key = cacheKey(config.id, source.uri);
      const info = cacheSources[key];
      sources.set(source.uri, { ...source, status: info?.status ?? 'pending', itemCount: counts.get(key) ?? 0 });
      owners.set(webUrl(source.uri) || source.uri, config.id);
    }
    const p: Person = {
      ...cached, ...config, ...override,
      follows: override.follows ?? config.follows ?? [],
      sources: [...sources.values()],
      muted: override.muted ?? config.muted ?? false,
      followed: override.followed ?? config.followed ?? false,
      discoveredVia: [],
      discoveryMethod: null,
      hop: null
    };
    if (p.id.startsWith('feed-') && p.sources[0] && p.siteUrl === new URL(p.sources[0].uri).origin + '/') {
      p.siteUrl = cacheSources[cacheKey(p.id, p.sources[0].uri)]?.siteUrl || p.siteUrl;
    }
    const logoSources = p.id === SELF
      ? p.sources.filter(s => s.adapter === 'ourspace')
      : [...p.sources].sort((a, b) => Number(b.adapter === 'ourspace') - Number(a.adapter === 'ourspace'));
    const feedLogo = logoSources.map(s => webUrl(cacheSources[cacheKey(p.id, s.uri)]?.logo)).find(Boolean);
    if (feedLogo) p.avatar = feedLogo;
    people.set(p.id, p);
    return p;
  }

  for (const p of [...seed.people, ...(state.people ?? [])]) add(p);
  for (const p of Object.values(discovered)) if (!people.has(p.id)) add(p);

  function discover(uri: string): Person {
    const source = guessSource(uri);
    const id = 'feed-' + digest(uri);
    const info = cacheSources[cacheKey(id, uri)];
    if (info?.adapter) source.adapter = info.adapter;
    source.label = info?.title || source.label;
    return add(feedPerson(source, info?.title, '', info?.siteUrl));
  }

  for (const meta of Object.values(cacheSources)) {
    if (meta.authorId?.startsWith('feed-') && webUrl(meta.uri) && !owners.has(meta.uri)) discover(meta.uri);
  }

  function record(fromId: string, toId: string, method: DiscoveryMethod, originUri?: string) {
    if (fromId === toId || !people.has(fromId) || !people.has(toId)) return;
    const edge: GraphEdge = { fromId, toId, method, ...(originUri && { originUri }) };
    evidence.set(JSON.stringify([fromId, toId, method, originUri]), edge);
    let peers = routes.get(fromId);
    if (!peers) { peers = new Map(); routes.set(fromId, peers); }
    if (!peers.has(toId) || priority[method] > priority[peers.get(toId)!]) peers.set(toId, method);
  }

  for (const p of people.values()) {
    for (const id of p.follows ?? []) record(p.id, id, 'seed');
    if (p.followed) record(SELF, p.id, 'seed');
    for (const source of p.sources) {
      const info = cacheSources[cacheKey(p.id, source.uri)];
      for (const address of info?.following ?? []) {
        const uri = webUrl(address);
        if (!uri) continue;
        const id = owners.get(uri) ?? discover(uri).id;
        record(p.id, id, 'ourspace', source.uri);
      }
    }
  }

  const inputs = new Set([...people.values()].flatMap(p => discoveryInputs(p, perFollow)).map(discoveryKey));
  const cachedEdges = (cache.edges ?? []).filter(e => inputs.has(discoveryKey(e)) && e.fromId !== e.toId && people.has(e.fromId) && people.has(e.toId));
  for (const e of cachedEdges) {
    if (e.fromId === SELF) record(e.fromId, e.toId, e.method as DiscoveryMethod, e.originUri);
  }
  const directOrMuted = (id: string) => {
    if (id === SELF) return true;
    const target = people.get(id);
    if (!target || target.muted) return true;
    if (target.followed) return true;
    const selfMethod = routes.get(SELF)?.get(id);
    return Boolean(selfMethod && selfMethod !== 'seed' && state.overrides?.[id]?.followed === undefined);
  };
  const liveTargets = new Map<string, Set<string>>();
  for (const e of cachedEdges) {
    if (e.fromId === SELF) continue;
    if (e.method === 'bluesky' || e.method === 'opml') {
      if (e.toId === SELF || perFollow <= 0) continue;
      if (!directOrMuted(e.toId)) {
        const k = e.fromId + '\n' + e.method;
        let targets = liveTargets.get(k);
        if (!targets) { targets = new Set(); liveTargets.set(k, targets); }
        if (!targets.has(e.toId) && targets.size >= perFollow) continue;
        targets.add(e.toId);
      }
    }
    record(e.fromId, e.toId, e.method as DiscoveryMethod, e.originUri);
  }

  for (const p of people.values()) p.follows = [...(routes.get(p.id)?.keys() ?? [])];
  const me = people.get(SELF);
  if (!me) throw new Error('The seed graph needs a murfalo profile');
  me.hop = 0;
  me.discoveryMethod = 'self';
  me.followed = true;
  me.muted = false;

  const direct: Person[] = [];
  for (const p of people.values()) {
    if (p === me) continue;
    const method = routes.get(SELF)?.get(p.id);
    if (method && method !== 'seed' && state.overrides?.[p.id]?.followed === undefined) p.followed = true;
    if (p.followed && !p.muted) { p.hop = 1; p.discoveryMethod = method || 'seed'; direct.push(p); }
  }
  me.follows = direct.map(p => p.id);

  for (const parent of direct) {
    for (const id of parent.follows ?? []) {
      const p = people.get(id);
      if (!p || p.muted || p.followed) continue;
      p.hop = 2;
      p.discoveredVia!.push(parent.id);
    }
  }

  const blueskyFollowCounts = new Map<string, number>();
  for (const [key, info] of Object.entries(cache.discoveryChecks ?? {})) {
    if (!Number.isFinite(info?.followsCount)) continue;
    const match = /^bluesky\s+(\S+)\s+/.exec(key);
    if (match) {
      const prev = blueskyFollowCounts.get(match[1]);
      if (prev === undefined || info.followsCount! > prev) blueskyFollowCounts.set(match[1], info.followsCount!);
    }
  }

  for (const p of people.values()) {
    if (p.hop !== 2) continue;
    const method = (parent: string) => routes.get(parent)?.get(p.id) ?? 'seed';
    p.discoveredVia!.sort((a, b) => priority[method(b)] - priority[method(a)]);
    p.discoveryMethod = method(p.discoveredVia![0]);
    if (p.discoveryMethod === 'bluesky') {
      const counts = p.discoveredVia!.map(id => blueskyFollowCounts.get(id)).filter((n): n is number => Number.isFinite(n));
      if (counts.length) p.intermediaryFollowsCount = Math.min(...counts);
    }
  }
  return { people, me, edges: [...evidence.values()] };
}

export function publicPerson(p: Person): Person {
  const { id, name, handle, bio, avatar, color, siteUrl, hop, followed, muted, discoveredVia, follows } = p;
  return {
    id, name, handle, bio, avatar, color, siteUrl, hop, followed, muted, discoveredVia, follows,
    discoveryMethod: p.discoveryMethod,
    ...(p.blogrollUrl && { blogrollUrl: p.blogrollUrl }),
    sources: p.sources.map(({ kind, label, uri, adapter, status, itemCount }) => ({ kind, label, uri, adapter, status, itemCount }))
  };
}

/* ---------- Feed refresh ---------- */

const nowMicros = () => Math.floor((performance.timeOrigin + performance.now()) * 1000);

function balanced(items: RawItem[], limit: number): RawItem[] {
  const groups = Map.groupBy(items.toSorted(newest), item => item.sourceLabel);
  const result: RawItem[] = [];
  for (let index = 0; result.length < limit; index++) {
    const before = result.length;
    for (const group of groups.values()) {
      if (group[index]) result.push(group[index]);
      if (result.length === limit) break;
    }
    if (result.length === before) break;
  }
  return result.toSorted(newest);
}

export async function mapLimited<T, R>(values: T[], parallel: number, fn: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  async function worker() {
    while (next < values.length) {
      const index = next++;
      results[index] = await fn(values[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, values.length) }, worker));
  return results;
}

interface PullJob {
  authorId: string;
  source: Source;
  hop: number | null | undefined;
}

interface PullResult extends PullJob {
  startedMicros: number;
  items?: RawItem[];
  metadata?: Record<string, any>;
  error?: string;
}

async function pull(job: PullJob, options: FetchOptions): Promise<PullResult> {
  const { authorId, source, hop } = job;
  const startedMicros = nowMicros();
  try {
    const { items, metadata } = await fetchSource(source, authorId, options);
    const unique = [...new Map(items.map(i => [i.id, i])).values()];
    let selected = authorId === SELF && source.adapter === 'ourspace' ? balanced(unique, 34) : unique.toSorted(newest).slice(0, 12);
    const bsky = (hop === 1 || hop === 2) ? blueskyHandle(source.uri) : '';
    if (bsky && selected.length) {
      const engagement = await fetchBlueskyEngagement(bsky, options);
      if (engagement?.size) {
        selected = selected.map(item => {
          const stats = engagement.get(blueskyPostKey(item.itemUri));
          return stats ? { ...item, media: { ...(item.media ?? {}), engagement: stats } } : item;
        });
      }
    }
    return { ...job, startedMicros, items: selected, metadata };
  } catch (error: any) {
    return { ...job, startedMicros, error: error?.message || 'Could not read the source' };
  }
}

function collapseOurSpaceMirrors(items: RawItem[]): RawItem[] {
  const nativeByAuthorUrl = new Map<string, RawItem>();
  for (const item of items) {
    if (item.adapter === 'ourspace') continue;
    const canon = canonicalUrl(item.itemUri);
    if (canon) nativeByAuthorUrl.set(item.authorId + '\n' + canon, item);
  }
  const extraTags = new Map<string, string[]>();
  const kept: RawItem[] = [];
  for (const item of items) {
    if (item.adapter === 'ourspace') {
      const canon = canonicalUrl(item.itemUri);
      const native = canon && nativeByAuthorUrl.get(item.authorId + '\n' + canon);
      if (native) {
        const list = extraTags.get(native.id) ?? [];
        list.push(...(item.tags ?? []));
        extraTags.set(native.id, list);
        continue;
      }
    }
    kept.push(item);
  }
  if (!extraTags.size) return kept;
  return kept.map(item => {
    const more = extraTags.get(item.id);
    if (!more?.length) return item;
    const seen = new Set((item.tags ?? []).map(t => String(t).toLowerCase()));
    const tags = [...(item.tags ?? [])];
    for (const tag of more) {
      const low = String(tag).toLowerCase();
      if (!seen.has(low)) { seen.add(low); tags.push(tag); }
    }
    return { ...item, tags };
  });
}

function mergeBatch(cache: Cache, results: PullResult[]) {
  const replacements = new Map<string, RawItem[]>();
  const finished = new Date().toISOString();
  for (const { authorId, source, metadata, items, error, startedMicros } of results) {
    const key = cacheKey(authorId, source.uri);
    const previous = cache.sources[key];
    if ((previous?.startedMicros ?? Date.parse(previous?.attemptedAt) * 1000) > startedMicros) continue;
    cache.sources[key] = {
      ...previous, ...metadata, uri: source.uri, authorId, startedMicros,
      attemptedAt: new Date(startedMicros / 1000).toISOString(),
      lastSuccessAt: error ? previous?.lastSuccessAt ?? null : finished,
      status: error ? (previous?.lastSuccessAt ? 'cached' : 'error') : 'live',
      error: error ?? null
    };
    if (!error && items) replacements.set(key, items);
  }
  const kept = cache.items.filter(i => !replacements.has(cacheKey(i.authorId ?? '', i.sourceUri)));
  const combined = [...kept, ...[...replacements.values()].flat()];
  const distinct = new Map<string, RawItem>();
  for (const i of combined) distinct.set(i.id, i);
  const all = collapseOurSpaceMirrors([...distinct.values()]);
  cache.items = [...balanced(all.filter(i => i.authorId === SELF), 34), ...all.filter(i => i.authorId !== SELF)].sort(newest);
  cache.lastRefreshedAt = finished;
}

interface ListScanResult extends DiscoveryInput {
  startedMicros: number;
  limit: number;
  followsCount?: number | null;
  error?: string;
  accepted?: Array<{ person: Person; result: PullResult; extraResults?: PullResult[]; bioCheckedKey?: string }>;
  inactiveFeeds?: PullResult[];
}

async function scanList(
  input: DiscoveryInput,
  { graph, configured, cache, perFollow }: { graph: Graph; configured: Set<string>; cache: Cache; perFollow: number },
  readOnce: (job: PullJob, settings?: FetchOptions) => Promise<PullResult>,
  options: FetchOptions
): Promise<ListScanResult> {
  const startedMicros = nowMicros();
  const limit = input.fromId === SELF ? Math.max(DEFAULT_DISCOVERY_PER_FOLLOW, perFollow) : perFollow;
  if (limit <= 0) {
    return { ...input, startedMicros, limit: 0, followsCount: null, accepted: [], inactiveFeeds: [] };
  }
  const short: FetchOptions = { ...options, perFollow: limit, timeoutMs: Math.min(options.timeoutMs ?? 4000, 4000) };
  let candidates;
  try { candidates = await readDiscoveryList(input, short); }
  catch (error: any) { return { ...input, startedMicros, limit, error: error?.message || 'Could not read the discovery list' }; }

  const fromHop = graph.people.get(input.fromId)?.hop ?? 1;
  const targetHop = fromHop === 0 ? 1 : 2;
  let followsCount: number | null = null;
  let profiles: Awaited<ReturnType<typeof fetchBlueskyProfiles>> = null;
  if (input.method === 'bluesky') {
    const actor = new URL(input.uri).searchParams.get('actor')?.toLowerCase() || '';
    profiles = await fetchBlueskyProfiles([actor, ...candidates.map(c => c.handle ?? '')], short);
    followsCount = profiles?.get(actor)?.followsCount ?? null;
  }

  const matches = candidates.map((target, order) => ({ target, order, known: matchDiscovery(graph.people, target) }));
  if (input.method === 'bluesky') {
    const massive = Number.isFinite(followsCount) && followsCount! > 300;
    matches.sort((a, b) => {
      const diff = Number(configured.has(b.known?.id ?? '')) - Number(configured.has(a.known?.id ?? ''));
      if (diff) return diff;
      if (massive && !configured.has(a.known?.id ?? '') && profiles) {
        const pa = profiles.get(a.target.handle ?? '');
        const pb = profiles.get(b.target.handle ?? '');
        const activeDiff = Number((pb?.postsCount ?? 1) > 0) - Number((pa?.postsCount ?? 1) > 0);
        if (activeDiff) return activeDiff;
        const folDiff = (pb?.followersCount ?? -1) - (pa?.followersCount ?? -1);
        if (folDiff) return folDiff;
      }
      return a.order - b.order;
    });
  }

  const seen = new Set([input.fromId, SELF]);
  const choices: Array<{ target: (typeof matches)[number]['target']; person: Person; known?: Person }> = [];
  for (const { target, known } of matches) {
    if (targetHop === 2 && known && (known.followed || known.muted)) continue;
    const person = feedPerson(target.source, target.name, target.handle, target.siteUrl);
    if (known) person.id = known.id;
    if (seen.has(person.id)) continue;
    seen.add(person.id);
    choices.push({ target, person, known });
  }

  const accepted: Array<{ person: Person; result: PullResult; extraResults?: PullResult[]; bioCheckedKey?: string }> = [];
  const inactiveFeeds: PullResult[] = [];
  let index = 0;
  const inputKey = discoveryKey(input);
  const BIO_PROBE_TTL_MICROS = 7 * 86_400_000 * 1000;
  while (index < choices.length && accepted.length < limit) {
    const batch = choices.slice(index, index + Math.min(6, limit - accepted.length));
    index += batch.length;
    if (!batch.length) break;
    const verified = await Promise.all(batch.map(async ({ target, person, known }) => {
      const existing = known?.sources.find(s => s.uri === target.source.uri || (target.handle && blueskyHandle(s.uri) === target.handle));
      const source = existing ?? target.source;
      const result = await readOnce({ authorId: person.id, source, hop: targetHop }, { ...short, detectAdapter: !existing });
      if (!result.items?.length) {
        const prior = result.error && cache.edges?.some(e => e.toId === person.id && discoveryKey(e) === inputKey);
        if (!prior || !cache.items.some(i => i.authorId === person.id && i.sourceUri === source.uri)) {
          if (cache.sources[cacheKey(person.id, source.uri)]) inactiveFeeds.push(result);
          return null;
        }
      }
      const metadata = result.metadata ?? cache.sources[cacheKey(person.id, source.uri)] ?? {};
      const { kind, label, uri } = source;
      person.sources = [{ kind, label, uri, adapter: metadata.adapter ?? source.adapter }];
      if (!target.name && metadata.title) person.name = metadata.title;
      if (!target.siteUrl && metadata.siteUrl) person.siteUrl = metadata.siteUrl;
      if (target.bio) person.bio = target.bio;
      if (target.did) person.blueskyDid = target.did;

      // Harvest primary blog / Substack / YouTube feed from Bluesky bio or custom domain handle
      const extraResults: PullResult[] = [];
      let bioCheckedKey: string | undefined;
      const prevPerson = known ?? cache.discoveredPeople?.[person.id];
      const alreadyHasPrimary = (prevPerson?.sources ?? []).some(s => !blueskyHandle(s.uri));
      const bioKey = 'bio ' + person.id;
      const lastProbe = cache.discoveryChecks?.[bioKey]?.startedMicros ?? 0;
      if (input.method === 'bluesky' && !alreadyHasPrimary && (startedMicros - lastProbe) > BIO_PROBE_TTL_MICROS) {
        bioCheckedKey = bioKey;
        const primary = await discoverPrimaryFeedFromBluesky({ bio: target.bio || '', handle: target.handle || '' }, short);
        if (primary && !person.sources.some(s => s.uri === primary.source.uri)) {
          const primaryRes = await readOnce({ authorId: person.id, source: primary.source, hop: targetHop }, { ...short, detectAdapter: true });
          if (primaryRes.items?.length) {
            const pMeta = primaryRes.metadata ?? {};
            const pSrc: Source = {
              kind: primary.source.kind,
              label: primary.source.label || pMeta.title || new URL(primary.source.uri).hostname,
              uri: primary.source.uri,
              adapter: pMeta.adapter ?? primary.source.adapter
            };
            person.sources = [pSrc, ...person.sources];
            person.siteUrl = primary.siteUrl || pMeta.siteUrl || person.siteUrl;
            extraResults.push(primaryRes);
          }
        }
      }
      return { person, result, ...(extraResults.length ? { extraResults } : {}), ...(bioCheckedKey ? { bioCheckedKey } : {}) };
    }));
    for (const entry of verified) {
      if (entry && accepted.length < limit) accepted.push(entry);
    }
  }
  return { ...input, startedMicros, limit, followsCount, accepted, inactiveFeeds };
}

export function sameCheckKey(existingKey: string, canonicalKey: string): boolean {
  if (existingKey === canonicalKey) return true;
  const first = existingKey.indexOf(' ');
  const second = first >= 0 ? existingKey.indexOf(' ', first + 1) : -1;
  if (second < 0) return false;
  return discoveryKey({
    method: existingKey.slice(0, first),
    fromId: existingKey.slice(first + 1, second),
    uri: existingKey.slice(second + 1)
  }) === canonicalKey;
}

function mergeList(cache: Cache, list: ListScanResult): PullResult[] {
  const { fromId, method, uri: originUri, startedMicros, error, followsCount, limit } = list;
  const key = discoveryKey(list);
  const checks = cache.discoveryChecks ??= {};
  const matchingKeys = Object.keys(checks).filter(k => sameCheckKey(k, key));
  if (matchingKeys.some(k => checks[k]?.startedMicros > startedMicros)) return [];
  const prevFollowsCount = matchingKeys.map(k => checks[k]?.followsCount).find((n): n is number => Number.isFinite(n));
  for (const k of matchingKeys) if (k !== key) delete checks[k];
  checks[key] = {
    startedMicros,
    error: error ?? null,
    limit,
    ...(Number.isFinite(followsCount) ? { followsCount: followsCount! } : Number.isFinite(prevFollowsCount) ? { followsCount: prevFollowsCount } : {})
  };
  if (error) return [];
  cache.edges = (cache.edges ?? []).filter(e => discoveryKey(e) !== key);
  const registry = cache.discoveredPeople ??= {};
  for (const { person, bioCheckedKey } of list.accepted ?? []) {
    const previous = registry[person.id];
    const sources = new Map([...person.sources, ...(previous?.sources ?? [])].map(s => [s.uri, s]));
    const profile = previous?.blueskyDid && !person.blueskyDid ? previous : person;
    const siteUrl = person.siteUrl && !/^https:\/\/bsky\.app\//i.test(person.siteUrl)
      ? person.siteUrl
      : (previous?.siteUrl && !/^https:\/\/bsky\.app\//i.test(previous.siteUrl) ? previous.siteUrl : profile.siteUrl);
    registry[person.id] = { ...previous, ...profile, siteUrl, sources: [...sources.values()] };
    if (bioCheckedKey) checks[bioCheckedKey] = { startedMicros, error: null };
    cache.edges.push({ fromId, toId: person.id, method, originUri });
  }
  return [
    ...(list.accepted ?? []).flatMap(a => [a.result, ...(a.extraResults ?? [])]),
    ...(list.inactiveFeeds ?? [])
  ];
}

export interface RefreshOptions extends FetchOptions {
  personId?: string;
  sourceUris?: Set<string>;
  concurrency?: number;
  onSource?: (result: PullResult) => void;
}

export async function refreshFeeds(store: Store, options: RefreshOptions = {}) {
  const { personId, concurrency = 5, onSource } = options;
  const pulls = new Map<string, Promise<PullResult>>();
  const saved = new Set<string>();
  const scanned = new Set<string>();
  const errors: Array<{ personId: string; uri: string; error: string }> = [];
  let refreshedSources = 0;

  function snapshot() {
    const { seed, state, cache } = store.snapshot();
    const configured = new Set([...seed.people, ...(state.people ?? [])].map(p => p.id));
    const perFollow = clampDiscoveryLimit(state.discoveryPerFollow);
    return { graph: computeGraph(seed, state, cache), configured, cache, perFollow };
  }

  function readOnce(job: PullJob, settings: FetchOptions = options): Promise<PullResult> {
    const key = cacheKey(job.authorId, job.source.uri);
    if (!pulls.has(key)) pulls.set(key, pull(job, settings));
    return pulls.get(key)!;
  }

  async function persist(results: PullResult[], lists: ListScanResult[] = []) {
    const writes = await store.change('cache', current => {
      const all = [...results, ...lists.flatMap(list => mergeList(current, list))];
      const fresh = all.filter(r => {
        const key = cacheKey(r.authorId, r.source.uri);
        if (saved.has(key)) return false;
        saved.add(key);
        return true;
      });
      mergeBatch(current, fresh);
      current.edges = computeGraph(store.seed(), { ...store.read('state'), discoveryPerFollow: MAX_DISCOVERY_PER_FOLLOW }, current).edges;
      return fresh;
    });
    for (const r of writes) {
      onSource?.(r);
      if (r.error) errors.push({ personId: r.authorId, uri: r.source.uri, error: r.error });
      else refreshedSources++;
    }
    for (const list of lists) if (list.error) errors.push({ personId: list.fromId, uri: list.uri, error: list.error });
  }

  for (let wave = 0; wave < (personId ? 1 : 3); wave++) {
    let ctx = snapshot();
    if (personId && !ctx.graph.people.has(personId)) throw Object.assign(new Error('Unknown person'), { status: 404 });
    const jobs: PullJob[] = [];
    for (const p of ctx.graph.people.values()) {
      if (personId ? p.id !== personId : !ctx.configured.has(p.id) && p.hop === null) continue;
      for (const source of p.sources) {
        if (options.sourceUris && !options.sourceUris.has(source.uri)) continue;
        if (!saved.has(cacheKey(p.id, source.uri))) jobs.push({ authorId: p.id, source, hop: p.hop });
      }
    }
    if (jobs.length) {
      await persist(await mapLimited(jobs, concurrency, job => readOnce(job)));
      ctx = snapshot();
    }
    const inputs = [...ctx.graph.people.values()]
      .filter(p => (p.hop === 0 || p.hop === 1) && (!personId || p.id === personId))
      .flatMap(p => discoveryInputs(p, ctx.perFollow))
      .filter(input => !scanned.has(discoveryKey(input)));
    for (const input of inputs) scanned.add(discoveryKey(input));
    if (inputs.length) await persist([], await mapLimited(inputs, concurrency, i => scanList(i, ctx, readOnce, options)));

    const publisher = personId ? ctx.graph.people.get(personId) : undefined;
    if (publisher?.hop === 0 || publisher?.hop === 1) {
      const addresses = new Set(publisher.sources.flatMap(s => ctx.cache.sources[cacheKey(publisher.id, s.uri)]?.following ?? []));
      const pending: PullJob[] = [];
      for (const target of ctx.graph.people.values()) {
        if (target.hop === null || target === publisher) continue;
        for (const source of target.sources) {
          const key = cacheKey(target.id, source.uri);
          if (addresses.has(source.uri) && !ctx.cache.sources[key]?.lastSuccessAt && !saved.has(key)) {
            pending.push({ authorId: target.id, source, hop: target.hop });
          }
        }
      }
      if (pending.length) await persist(await mapLimited(pending, concurrency, job => readOnce(job)));
    }
    if (!jobs.length && !inputs.length) break;
  }
  const cache = store.read('cache');
  return { ok: true, refreshedSources, liveItems: cache.items.filter(i => i.live).length, errors, lastRefreshedAt: cache.lastRefreshedAt };
}

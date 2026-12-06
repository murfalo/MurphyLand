// Engine service, CLI runner (--refresh / --build / --snapshot), and zero-dep static site builder.
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSemanticContext, type SemanticModel, type SemanticVectorEntry } from '../web/embed.ts';
import {
  buildLuckyPool, clampDiscoveryLimit, countFeedKinds, dedupeItems, DEFAULT_DISCOVERY_PER_FOLLOW, diversifyCurated, featuresFor,
  feedUri, matchesKindFilter, MAX_DISCOVERY_PER_FOLLOW, modelSummary, newest, parseDiscoveryLimit, parseTaste, scoreItem, trainBandit,
  type EditionSnapshot, type LuckyPool, type Person, type Source, type State, type Vote
} from '../web/rank.ts';
import {
  discoverFeedUrl, discoveryInputs, discoveryKey, feedPerson, kinds, parseTwitterInput,
  resolveTwitterEntry, rootDir, type FetchOptions
} from './fetch.ts';
import { loadLocalModel2Vec } from './model2vec.ts';
import { handleDirectory } from './people.ts';
import {
  cacheKey, computeGraph, createStore, defaultDataDir, defaultTaste, editionDateKey, findArchivedItem,
  isValidEditionDate, listEditions, mapLimited, publicPerson, readEdition, refreshFeeds, sameCheckKey,
  SELF, writeEdition, type Store
} from './refresh.ts';
import { exportOurSpaceXml, webUrl } from './xml.ts';

export function problem(message: string, status = 400): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

const RELATIVE_TS_SPEC = /^\.\.?\/[^'"\n]+\.ts$/;
const REGEX_AFTER_WORD = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'await', 'yield', 'new', 'else', 'do']);

export function transpileTs(source: string): string {
  const code = stripTypeScriptTypes(source);
  const out: string[] = [];
  const templateDepths: number[] = [];
  let i = 0, braceDepth = 0, lastWord = '', prevPunct = '', canStartRegex = true;
  const n = code.length;
  const isIdent = (c: string) => /[\w$]/.test(c);

  const scanTemplateChunk = () => {
    const start = i++;
    while (i < n) {
      if (code[i] === '\\') { i += 2; continue; }
      if (code[i] === '`') { i++; out.push(code.slice(start, i)); canStartRegex = false; return; }
      if (code[i] === '$' && code[i + 1] === '{') {
        i += 2; braceDepth++; templateDepths.push(braceDepth);
        out.push(code.slice(start, i)); canStartRegex = true; return;
      }
      i++;
    }
    out.push(code.slice(start, i));
  };

  while (i < n) {
    const ch = code[i], next = code[i + 1] ?? '';
    if (ch === '/' && next === '/') {
      const end = code.indexOf('\n', i + 2);
      const stop = end < 0 ? n : end + 1;
      out.push(code.slice(i, stop)); i = stop; continue;
    }
    if (ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      out.push(code.slice(i, stop)); i = stop; continue;
    }
    if (ch === '/' && canStartRegex) {
      const start = i++;
      let inClass = false;
      while (i < n) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === '[') { inClass = true; i++; continue; }
        if (code[i] === ']') { inClass = false; i++; continue; }
        if (code[i] === '/' && !inClass) { i++; while (i < n && /[a-z]/i.test(code[i])) i++; break; }
        if (code[i] === '\n') break;
        i++;
      }
      out.push(code.slice(start, i));
      lastWord = ''; prevPunct = ''; canStartRegex = false; continue;
    }
    if (ch === '`') { lastWord = ''; prevPunct = ''; scanTemplateChunk(); continue; }
    if (ch === '}' && templateDepths.length && templateDepths.at(-1) === braceDepth) {
      templateDepths.pop(); braceDepth--;
      lastWord = ''; prevPunct = ''; scanTemplateChunk(); continue;
    }
    if (ch === "'" || ch === '"') {
      const start = i++;
      while (i < n) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === ch) { i++; break; }
        i++;
      }
      const lit = code.slice(start, i), inner = lit.slice(1, -1);
      const isImportSpec = (lastWord === 'from' && prevPunct === '')
        || (lastWord === 'import' && (prevPunct === '' || prevPunct === '('));
      out.push(isImportSpec && RELATIVE_TS_SPEC.test(inner) ? ch + inner.slice(0, -3) + '.js' + ch : lit);
      lastWord = ''; prevPunct = ''; canStartRegex = false; continue;
    }
    if (isIdent(ch)) {
      const start = i++;
      while (i < n && isIdent(code[i])) i++;
      const word = code.slice(start, i);
      out.push(word);
      lastWord = prevPunct === '.' ? '' : word;
      prevPunct = '';
      canStartRegex = REGEX_AFTER_WORD.has(word);
      continue;
    }
    if (/\s/.test(ch)) {
      const start = i++;
      while (i < n && /\s/.test(code[i])) i++;
      out.push(code.slice(start, i)); continue;
    }
    out.push(ch);
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    if (ch === '(' && lastWord === 'import' && prevPunct === '') prevPunct = '(';
    else { lastWord = ''; prevPunct = ch; }
    canStartRegex = !')]}'.includes(ch);
    i++;
  }
  return out.join('');
}

function requiredString(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.trim()) throw problem('Expected a nonempty ' + key);
  return value.trim();
}

function integer(value: string | null, fallback: number): number {
  if (value === null || value === '') return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw problem('Pagination requires nonnegative integers');
  return Number(value);
}

function findPerson(graph: ReturnType<typeof computeGraph>, id: unknown): Person {
  const p = graph.people.get(requiredString(id, 'personId'));
  if (!p) throw problem('Unknown person', 404);
  return p;
}

const sourceConfig = ({ kind, label, uri, adapter }: Source): Source => ({ kind, label, uri, adapter });

export interface EngineOptions extends FetchOptions {
  store?: Store;
  dataDir?: string;
  seedGraph?: { people: Person[] };
  now?: number | (() => number);
  semanticModel?: SemanticModel | null;
}

function priorEditionMap(dataDir: string, beforeDate: string): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isValidEditionDate(beforeDate)) return out;
  const targetMs = Date.parse(`${beforeDate}T00:00:00Z`);
  const priorDates = listEditions(dataDir).filter(d => d < beforeDate).slice(-3);
  for (const d of priorDates) {
    const diffDays = Math.round((targetMs - Date.parse(`${d}T00:00:00Z`)) / 86_400_000);
    if (diffDays < 1 || diffDays > 3) continue;
    const snap = readEdition(dataDir, d);
    for (const item of (snap?.items ?? []).slice(0, 45)) {
      if (!item?.id) continue;
      if (out[item.id] === undefined || diffDays < out[item.id]) out[item.id] = diffDays;
    }
  }
  return out;
}

export function createEngine(options: EngineOptions = {}) {
  const store = options.store ?? createStore(options);
  const dataDir = store.dataDir ?? options.dataDir ?? defaultDataDir;
  const manifesto = defaultTaste();
  const currentNow = () => (typeof options.now === 'function' ? options.now() : options.now ?? Date.now());
  const activeSemanticModel = options.semanticModel !== undefined ? options.semanticModel : loadLocalModel2Vec(dataDir);
  const semanticVecCache = new Map<string, SemanticVectorEntry>();
  let feedVersion = 0;
  let feedCache: {
    key: string; version: number; ordered: any[]; total: number;
    lastRefreshedAt: string | null; tasteText: string; stats: any; kindCounts: Record<string, number>;
  } | null = null;
  let luckyCache: { version: number; pool: LuckyPool } | null = null;

  function effectiveTaste(state: State, cache: ReturnType<Store['read']>, me: Person): string {
    if (state.tasteEdited || (state.tasteText !== manifesto && state.tasteText !== undefined)) return state.tasteText;
    return (cache as any).sources[cacheKey(SELF, feedUri(me))]?.tasteText || state.tasteText || manifesto;
  }

  function context() {
    const { seed, state, cache } = store.snapshot();
    const graph = computeGraph(seed, state, cache);
    state.tasteText = effectiveTaste(state, cache, graph.me);
    state.discoveryPerFollow = clampDiscoveryLimit(state.discoveryPerFollow);
    return { seed, state, cache, graph };
  }

  function model({ state, graph, cache }: ReturnType<typeof context>) {
    const featureSets = { ...state.voteFeatures };
    for (const item of cache.items) {
      if (state.votes[item.id] && !featureSets[item.id]) {
        featureSets[item.id] = featuresFor(item, graph.people.get(item.authorId ?? '')?.hop ?? 2);
      }
    }
    const bandit = trainBandit(state.votes, featureSets, null, currentNow());
    return { bandit, weights: bandit.weights, summary: modelSummary(bandit.weights, state, bandit) };
  }

  function graphResponse() {
    const ctx = context();
    const { me, people } = ctx.graph;
    return {
      me: { id: me.id, name: me.name, feedUri: feedUri(me), tasteText: ctx.state.tasteText },
      settings: { discoveryPerFollow: clampDiscoveryLimit(ctx.state.discoveryPerFollow) },
      people: [...people.values()].map(publicPerson),
      modelSummary: model(ctx).summary,
      semanticModel: activeSemanticModel ? 'blink-8M' : null
    };
  }

  function feed(params: URLSearchParams) {
    const offset = integer(params.get('offset'), 0);
    const limit = integer(params.get('limit'), 20);
    const sort = params.get('sort') || 'curated';
    const hop = params.get('hop') || 'all';
    const kindFilter = (params.get('kind') || 'all').split(',').map(s => s.trim().toLowerCase());
    if (!['curated', 'chronological'].includes(sort) || !['all', '0', '1', '2'].includes(hop)) throw problem('Unknown sort or hop');
    if (kindFilter.some(k => k !== 'all' && !(kinds as readonly string[]).includes(k))) throw problem('Unknown item kind');
    const author = (params.get('author') || '').trim().replace(/^@/, '').toLowerCase();
    const query = (params.get('q') || '').trim().toLowerCase();
    const editionParam = (params.get('edition') || '').trim();
    const rawSeed = Number(params.get('seed') || 0);
    const shuffleSeed = Number.isInteger(rawSeed) && rawSeed > 0 ? rawSeed : 0;
    const seenList = (params.get('seen') || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 24);
    const recentShown = seenList.length ? new Set(seenList) : null;

    if (editionParam) {
      if (!isValidEditionDate(editionParam)) throw problem('Invalid edition date');
      const snap = readEdition(dataDir, editionParam);
      if (!snap) throw problem('Edition not found', 404);
      const { state } = context();
      const baseItems = (Array.isArray(snap.items) ? snap.items : []).map(item => ({
        ...item, vote: (state.votes[item.id] ?? item.vote ?? 0) as Vote
      }));
      const scoped = baseItems.filter(item => {
        if (hop !== 'all' && Number(hop) !== item.blame?.hop) return false;
        const aId = (item.author?.id || '').toLowerCase();
        const aHandle = (item.author?.handle || '').replace(/^@/, '').toLowerCase();
        if (author && author !== 'all' && aId !== author && aHandle !== author) return false;
        return !query || [item.title, item.body, item.sourceLabel, item.kind, item.media?.venue, item.author?.name, item.author?.handle, ...(item.tags || [])].join(' ').toLowerCase().includes(query);
      });
      const kindCounts = countFeedKinds(scoped);
      const matches = scoped.filter(item => matchesKindFilter(item, kindFilter));
      const ordered = sort === 'chronological' ? [...matches].sort(newest) : matches;
      const items = ordered.slice(offset, offset + limit);
      return {
        items, total: matches.length, offset, limit, hasMore: offset + items.length < matches.length,
        lastRefreshedAt: snap.savedAt ?? null, tasteText: snap.tasteText ?? '',
        stats: snap.stats ?? { totalItems: baseItems.length, liveItems: baseItems.length, followingCount: 0, secondHopCount: 0, upvotes: 0, downvotes: 0 },
        kindCounts,
        editionDate: snap.date
      };
    }

    const cacheKeyStr = [sort, hop, kindFilter.join(','), author, query, String(shuffleSeed), seenList.join(',')].join('\0');
    if (offset > 0 && sort === 'curated' && feedCache && feedCache.key === cacheKeyStr && feedCache.version === feedVersion) {
      const items = feedCache.ordered.slice(offset, offset + limit);
      return {
        items, total: feedCache.total, offset, limit, hasMore: offset + items.length < feedCache.total,
        lastRefreshedAt: feedCache.lastRefreshedAt, tasteText: feedCache.tasteText, stats: feedCache.stats, kindCounts: feedCache.kindCounts
      };
    }

    const ctx = context();
    const { state, cache, graph } = ctx;
    const { bandit, weights, summary } = model(ctx);
    const priors = parseTaste(state.tasteText);
    const now = currentNow();
    const priorEditions = priorEditionMap(dataDir, editionDateKey(now));
    const visible = dedupeItems(cache.items.filter(i => graph.people.get(i.authorId ?? '')?.hop != null));
    const hideVoted = sort === 'curated' && (!author || author === 'all') && !query;
    const scoped = visible.filter(item => {
      if (hideVoted && state.votes[item.id]) return false;
      const p = graph.people.get(item.authorId ?? '')!;
      if (hop !== 'all' && Number(hop) !== p.hop) return false;
      if (author && author !== 'all' && ![p.id, p.handle.replace(/^@/, '')].some(s => s.toLowerCase() === author)) return false;
      return !query || [item.title, item.body, item.sourceLabel, item.kind, item.media?.venue, p.name, p.handle, ...item.tags].join(' ').toLowerCase().includes(query);
    });
    const kindCounts = countFeedKinds(scoped);
    const matches = scoped.filter(item => matchesKindFilter(item, kindFilter));
    const semantic = buildSemanticContext(activeSemanticModel, visible, {
      tasteText: state.tasteText, votes: state.votes, cache: semanticVecCache
    });
    const rank = (i: (typeof matches)[number]) => scoreItem(i, graph, {
      priors, weights, bandit, now, priorEditions, semantic,
      shuffleSeed: sort === 'curated' && (!author || author === 'all') ? shuffleSeed : 0,
      recentShown: sort === 'curated' && (!author || author === 'all') ? recentShown : null,
      vote: (state.votes[i.id] ?? 0) as Vote
    });
    const stats = {
      totalItems: visible.length, liveItems: visible.filter(i => i.live).length,
      followingCount: (graph.me.follows ?? []).length,
      secondHopCount: [...graph.people.values()].filter(p => p.hop === 2).length,
      upvotes: summary.upvotes, downvotes: summary.downvotes
    };
    let items;
    if (sort === 'chronological') {
      items = matches.sort(newest).slice(offset, offset + limit).map(rank);
    } else {
      const scored = matches.map(rank);
      const ordered = (!author || author === 'all')
        ? diversifyCurated(scored, { balanceKinds: kindFilter.includes('all'), tieBreak: newest })
        : scored.sort((a, b) => b.score - a.score || newest(a, b));
      feedCache = { key: cacheKeyStr, version: feedVersion, ordered, total: matches.length, lastRefreshedAt: cache.lastRefreshedAt, tasteText: state.tasteText, stats, kindCounts };
      items = ordered.slice(offset, offset + limit);
    }
    return {
      items, total: matches.length, offset, limit, hasMore: offset + items.length < matches.length,
      lastRefreshedAt: cache.lastRefreshedAt, tasteText: state.tasteText, stats, kindCounts
    };
  }

  function lucky(): LuckyPool {
    if (luckyCache && luckyCache.version === feedVersion) return luckyCache.pool;
    const ctx = context();
    const { state, cache, graph } = ctx;
    const { bandit, weights } = model(ctx);
    const priors = parseTaste(state.tasteText);
    const now = currentNow();
    const priorEditions = priorEditionMap(dataDir, editionDateKey(now));
    const allVisible = dedupeItems(cache.items.filter(i => graph.people.get(i.authorId ?? '')?.hop != null));
    const semantic = buildSemanticContext(activeSemanticModel, allVisible, {
      tasteText: state.tasteText, votes: state.votes, cache: semanticVecCache
    });
    const visible = allVisible.filter(i => {
      const hop = graph.people.get(i.authorId ?? '')?.hop;
      return hop === 1 || hop === 2;
    });
    const scored = visible.map(i => scoreItem(i, graph, { priors, weights, bandit, now, priorEditions, semantic, vote: (state.votes[i.id] ?? 0) as Vote }));
    const pool = buildLuckyPool(scored, graph.people.values(), priors);
    luckyCache = { version: feedVersion, pool };
    return pool;
  }

  async function vote({ itemId, vote: value, visibleIds, seed, seen }: {
    itemId?: string; vote?: Vote; visibleIds?: string[]; seed?: number; seen?: string[];
  }) {
    const id = requiredString(itemId, 'itemId');
    if (![1, -1, 0].includes(value as number)) throw problem('vote must be 1, -1, or 0');
    const { cache, graph } = context();
    const liveItem = cache.items.find(i => i.id === id);
    const archivedItem = liveItem ? null : findArchivedItem(dataDir, id);
    await store.change('state', state => {
      if (!liveItem && !archivedItem && !Object.hasOwn(state.votes, id)) throw problem('Unknown item', 404);
      state.voteFeatures ??= {};
      if (value === 0) { delete state.votes[id]; delete state.voteFeatures[id]; }
      else {
        state.votes[id] = value!;
        if (liveItem) state.voteFeatures[id] ??= featuresFor(liveItem, graph.people.get(liveItem.authorId ?? '')?.hop ?? 2);
        else if (archivedItem) {
          const authorId = archivedItem.author?.id ?? archivedItem.authorId ?? '';
          const hop = archivedItem.blame?.hop ?? graph.people.get(authorId)?.hop ?? 2;
          state.voteFeatures[id] ??= featuresFor({ ...archivedItem, authorId, tags: archivedItem.tags ?? [] }, hop);
        }
      }
    });
    feedVersion++;
    const nextCtx = context();
    const { bandit, weights, summary } = model(nextCtx);
    const targetIds = new Set(
      (Array.isArray(visibleIds) && visibleIds.length ? visibleIds : [id])
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .slice(0, 60)
    );
    targetIds.add(id);
    const visible = dedupeItems(nextCtx.cache.items.filter(i => nextCtx.graph.people.get(i.authorId ?? '')?.hop != null));
    const priors = parseTaste(nextCtx.state.tasteText);
    const now = currentNow();
    const priorEditions = priorEditionMap(dataDir, editionDateKey(now));
    const semantic = buildSemanticContext(activeSemanticModel, visible, {
      tasteText: nextCtx.state.tasteText, votes: nextCtx.state.votes, cache: semanticVecCache
    });
    const shuffleSeed = Number.isInteger(seed) && (seed as number) > 0 ? (seed as number) : 0;
    const recentShown = Array.isArray(seen) && seen.length ? new Set(seen.filter(s => typeof s === 'string').slice(0, 24)) : null;
    const updated: Record<string, { score: number; blame: any }> = {};
    for (const raw of visible) {
      if (!targetIds.has(raw.id)) continue;
      const scored = scoreItem(raw, nextCtx.graph, {
        priors, weights, bandit, now, priorEditions, semantic, shuffleSeed, recentShown,
        vote: (nextCtx.state.votes[raw.id] ?? 0) as Vote
      });
      updated[raw.id] = { score: scored.score, blame: scored.blame };
    }
    return { ok: true, itemId: id, vote: value, modelSummary: summary, updated };
  }

  async function taste(body: { tasteText?: unknown; resetVotes?: unknown; discoveryPerFollow?: unknown }) {
    if (body.tasteText !== undefined && typeof body.tasteText !== 'string') throw problem('tasteText must be a string');
    if (body.resetVotes !== undefined && typeof body.resetVotes !== 'boolean') throw problem('resetVotes must be a boolean');
    let parsedLimit: number | null = null;
    if (body.discoveryPerFollow !== undefined) {
      parsedLimit = parseDiscoveryLimit(body.discoveryPerFollow);
      if (parsedLimit === null) {
        throw problem(`discoveryPerFollow must be an integer between 0 and ${MAX_DISCOVERY_PER_FOLLOW}`);
      }
    }
    await store.change('state', state => {
      if (typeof body.tasteText === 'string') { state.tasteText = body.tasteText.trim(); state.tasteEdited = true; }
      if (body.resetVotes) { state.votes = {}; state.voteFeatures = {}; }
      if (parsedLimit !== null) state.discoveryPerFollow = parsedLimit;
    });
    feedVersion++;
    const ctx = context();
    return {
      ok: true,
      tasteText: ctx.state.tasteText,
      discoveryPerFollow: clampDiscoveryLimit(ctx.state.discoveryPerFollow),
      modelSummary: model(ctx).summary
    };
  }

  async function settings(body: { discoveryPerFollow?: unknown }) {
    if (body.discoveryPerFollow === undefined) throw problem('Expected discoveryPerFollow');
    const n = parseDiscoveryLimit(body.discoveryPerFollow);
    if (n === null) {
      throw problem(`discoveryPerFollow must be an integer between 0 and ${MAX_DISCOVERY_PER_FOLLOW}`);
    }
    await store.change('state', state => {
      state.discoveryPerFollow = n;
    });
    feedVersion++;
    return { ok: true, discoveryPerFollow: n };
  }

  function retain(state: State, seed: { people: Person[] }, p: Person) {
    if (seed.people.some(s => s.id === p.id) || state.people.some(s => s.id === p.id)) return;
    const { id, name, handle, bio, avatar, color, siteUrl } = p;
    state.people.push({
      id, name, handle, bio, avatar, color, siteUrl, ...(p.blogrollUrl && { blogrollUrl: p.blogrollUrl }),
      followed: false, follows: p.id.startsWith('feed-') ? [] : [...(p.follows ?? [])], sources: p.sources.map(sourceConfig)
    });
  }

  async function subscribe(candidate: Person, extra: Source | undefined, fetchOptions: FetchOptions, blogrollUrl?: string) {
    const { seed, cache } = context();
    const selection = await store.change('state', state => {
      const g = computeGraph(seed, state, cache);
      const known = g.people.get(candidate.id) ?? [...g.people.values()].find(p =>
        p.sources.some(s => candidate.sources.some(c => c.uri === s.uri)) ||
        (p.handle.toLowerCase() === candidate.handle.toLowerCase() && !candidate.id.startsWith('feed-'))
      );
      const p = known ?? candidate;
      if (p.id === SELF) throw problem('Your own feed is already on the graph');
      retain(state, seed, p);
      const override = state.overrides[p.id] ??= {};
      override.followed = true;
      override.muted = false;
      if (blogrollUrl) {
        const local = state.people.find(person => person.id === p.id);
        if (local) { local.blogrollUrl = blogrollUrl; delete override.blogrollUrl; }
        else override.blogrollUrl = blogrollUrl;
      }
      const attached = extra && !p.sources.some(s => s.uri === extra.uri);
      if (attached && extra) (override.sources ??= []).push(sourceConfig(extra));
      const sources = attached && extra ? [extra] : p.sources;
      const need = sources.filter(s => !cache.sources[cacheKey(p.id, s.uri)]?.lastSuccessAt).map(s => s.uri);
      const changed = known?.hop !== 1 || Boolean(attached) || Boolean(blogrollUrl && blogrollUrl !== p.blogrollUrl);
      const inputs = discoveryInputs({ ...p, sources: attached && extra ? [...p.sources, extra] : p.sources, blogrollUrl: blogrollUrl || p.blogrollUrl }, clampDiscoveryLimit(state.discoveryPerFollow));
      const publishesFollows = p.sources.some(s => cache.sources[cacheKey(p.id, s.uri)]?.following?.length);
      return { id: p.id, changed, need, discover: changed && (inputs.length > 0 || publishesFollows) };
    });

    let fetchedCount = 0;
    let note = 'Following with the existing cache.';
    if (selection.need.length || selection.discover) {
      const sourceUris = new Set(selection.need);
      const result = await refreshFeeds(store, { ...fetchOptions, personId: selection.id, sourceUris });
      const refreshed = store.read('cache');
      fetchedCount = refreshed.items.filter(i => i.authorId === selection.id && sourceUris.has(i.sourceUri)
        && refreshed.sources[cacheKey(i.authorId ?? '', i.sourceUri)]?.status === 'live').length;
      if (sourceUris.size) note = 'Fetched ' + fetchedCount + ' items.';
      if (result.errors.length) note += ' Follow saved. ' + result.errors.map(e => e.uri + ' — ' + e.error).join('. ');
    }
    feedVersion++;
    return { person: publicPerson(context().graph.people.get(selection.id)!), fetchedCount, note, changed: selection.changed };
  }

  async function follow(body: Record<string, any>) {
    const ctx = context();
    const fetchOptions: FetchOptions = { ...options, documents: new Map() };
    let blogrollUrl: string | undefined;
    if (body.blogrollUrl !== undefined) {
      blogrollUrl = webUrl(requiredString(body.blogrollUrl, 'blogrollUrl'));
      if (!blogrollUrl) throw problem('blogrollUrl must be an HTTP or HTTPS URL');
    }
    let candidate: Person | undefined;
    let extra: Source | undefined;
    if (body.personId !== undefined) candidate = findPerson(ctx.graph, body.personId);
    else {
      const uri = requiredString(body.uri, 'uri');
      if (body.name !== undefined && typeof body.name !== 'string') throw problem('name must be a string');
      if (body.handle !== undefined && typeof body.handle !== 'string') throw problem('handle must be a string');
      const sourceHints = new Set(['auto', 'rss', 'atom', 'youtube', 'podcast', 'scholar', 'openalex', 'gwern', 'twitter', 'ourspace', 'bluesky', 'opml']);
      const hintDefaults: Record<string, string> = { youtube: 'video', podcast: 'podcast', scholar: 'paper', openalex: 'paper' };
      let normalizedKind: string | undefined;
      if (body.kind !== undefined) {
        if (typeof body.kind !== 'string') throw problem('Unknown item kind');
        const k = body.kind.trim().toLowerCase();
        if (k && !(kinds as readonly string[]).includes(k) && !sourceHints.has(k)) throw problem('Unknown item kind');
        normalizedKind = k;
      }
      candidate = [...ctx.graph.people.values()].find(p => p.sources.some(s => s.uri === uri));
      if (!candidate) {
        try { extra = await discoverFeedUrl(uri, fetchOptions); } catch (error: any) { throw problem(error.message); }
        if (normalizedKind && (kinds as readonly string[]).includes(normalizedKind)) extra.kind = normalizedKind;
        else if (normalizedKind && hintDefaults[normalizedKind] && extra.kind === 'post') extra.kind = hintDefaults[normalizedKind];
        candidate = [...ctx.graph.people.values()].find(p => body.handle && p.handle.toLowerCase().replace(/^@/, '') === body.handle.toLowerCase().replace(/^@/, ''))
          ?? feedPerson(extra, body.name || extra.label, body.handle);
      }
    }
    const { person, fetchedCount, note } = await subscribe(candidate, extra, fetchOptions, blogrollUrl);
    return { ok: true, person, fetchedCount, note };
  }

  async function unfollow({ personId, action = 'unfollow' }: { personId?: string; action?: string }) {
    if (!['unfollow', 'mute', 'unmute'].includes(action)) throw problem('Unknown unfollow action');
    const { seed, graph } = context();
    const p = findPerson(graph, personId);
    if (p.id === SELF) throw problem('Your own feed stays at hop zero');
    await store.change('state', state => {
      retain(state, seed, p);
      const override = state.overrides[p.id] ??= {};
      if (action === 'unfollow') override.followed = false;
      else override.muted = action === 'mute';
    });
    feedVersion++;
    return { ok: true, personId, action };
  }

  async function importTwitter(body: { handles?: unknown; rawText?: unknown }) {
    if (body.handles !== undefined && (!Array.isArray(body.handles) || body.handles.some(h => typeof h !== 'string'))) {
      throw problem('handles must be a string array');
    }
    if (body.rawText !== undefined && typeof body.rawText !== 'string') throw problem('rawText must be a string');
    const { entries, notes } = parseTwitterInput(body as { handles?: string[]; rawText?: string });
    if (!entries.length && !notes.length) throw problem('Paste handles, profile URLs, an RSS bridge, or following JSON');
    const results = await mapLimited(entries, 4, async entry => {
      const fetchOptions: FetchOptions = { ...options, documents: new Map() };
      try {
        const { person, source, note } = await resolveTwitterEntry(entry, context().graph.people, fetchOptions);
        if (!person || person.id === SELF) return { id: null as string | null, notes: [note || 'Your own profile is already in the feed.'] };
        const sub = await subscribe(person, source, fetchOptions);
        const remarks = [note, sub.changed ? null : 'Already following ' + sub.person.name + '.', sub.note.includes('Follow saved') ? sub.note : null];
        return { id: sub.changed ? sub.person.id : null, notes: remarks.filter((x): x is string => Boolean(x)) };
      } catch (error: any) { return { id: null as string | null, notes: [(entry.uri || entry.handle) + ' — ' + error.message] }; }
    });
    const graph = context().graph;
    const ids = new Set(results.map(r => r.id).filter((x): x is string => Boolean(x)));
    return { ok: true, added: [...ids].map(id => publicPerson(graph.people.get(id)!)), notes: [...notes, ...results.flatMap(r => r.notes)] };
  }

  function xml(): string {
    const { graph, cache, state } = context();
    const me = graph.me;
    return exportOurSpaceXml({
      me: { ...me, feedUri: feedUri(me) },
      tasteText: state.tasteText,
      identities: [...new Set(me.sources.flatMap(s => cache.sources[cacheKey(me.id, s.uri)]?.identities ?? []))],
      following: (me.follows ?? []).flatMap(id => graph.people.get(id)!.sources.map(s => s.uri)),
      items: cache.items.filter(i => i.authorId === SELF).toSorted(newest)
    });
  }

  function editions() {
    return { dates: listEditions(dataDir), today: editionDateKey(currentNow()) };
  }

  function edition(date: string) {
    if (!isValidEditionDate(date)) throw problem('Invalid edition date');
    const snap = readEdition(dataDir, date);
    if (!snap) throw problem('Edition not found', 404);
    const { state } = context();
    return {
      ...snap,
      items: (Array.isArray(snap.items) ? snap.items : []).map(item => ({
        ...item, vote: (state.votes[item.id] ?? item.vote ?? 0) as Vote
      }))
    };
  }

  function saveEdition(opts: { date?: string; limit?: number } = {}) {
    const nowMs = currentNow();
    const today = editionDateKey(nowMs);
    const date = opts.date !== undefined ? String(opts.date).trim() : today;
    if (!isValidEditionDate(date)) throw problem('Invalid edition date');
    const limit = Number.isInteger(opts.limit) && (opts.limit ?? 0) > 0 ? Math.min(opts.limit!, 120) : 60;
    const isPast = date < today;
    const cutoffMs = Date.parse(`${date}T23:59:59.999Z`);
    const evalNow = isPast ? cutoffMs : nowMs;
    const ctx = context();
    const { state, cache, graph } = ctx;
    const { bandit, weights, summary } = model(ctx);
    const priors = parseTaste(state.tasteText);
    const priorEditions = priorEditionMap(dataDir, date);
    const visible = dedupeItems(cache.items.filter(i => {
      if (graph.people.get(i.authorId ?? '')?.hop == null) return false;
      if (state.votes[i.id]) return false;
      if (isPast && i.publishedAt) {
        const t = Date.parse(i.publishedAt);
        if (Number.isFinite(t) && t > cutoffMs) return false;
      }
      return true;
    }));
    const allForSem = dedupeItems(cache.items.filter(i => graph.people.get(i.authorId ?? '')?.hop != null));
    const semantic = buildSemanticContext(activeSemanticModel, allForSem, {
      tasteText: state.tasteText, votes: state.votes, cache: semanticVecCache
    });
    const scored = visible.map(i => scoreItem(i, graph, { priors, weights, bandit, now: evalNow, priorEditions, semantic, vote: (state.votes[i.id] ?? 0) as Vote }));
    const ordered = diversifyCurated(scored, { balanceKinds: true, tieBreak: newest });
    const items = ordered.slice(0, limit);
    const savedAt = new Date(evalNow).toISOString();
    const snapshot: EditionSnapshot = {
      date, savedAt, tasteText: state.tasteText, total: visible.length,
      stats: {
        totalItems: visible.length, liveItems: visible.filter(i => i.live).length,
        followingCount: (graph.me.follows ?? []).length,
        secondHopCount: [...graph.people.values()].filter(p => p.hop === 2).length,
        upvotes: summary.upvotes, downvotes: summary.downvotes
      },
      items
    };
    const file = writeEdition(dataDir, date, snapshot);
    return { ok: true, date, count: items.length, savedAt, file };
  }

  function stateResponse() {
    const { state } = context();
    return { ok: true, state };
  }

  return {
    feed, lucky, graph: graphResponse, state: stateResponse, settings, vote, taste, follow, unfollow, importTwitter,
    xml, editions, edition, saveEdition,
    async refresh(body: { personId?: string; missingOnly?: boolean } = {}) {
      if (body.missingOnly === true && body.personId === undefined) {
        const res = await runRefresh({ store, missingOnly: true, fetchOptions: options });
        feedVersion++;
        return res;
      }
      if (body.personId !== undefined) findPerson(context().graph, body.personId);
      const result = await refreshFeeds(store, { ...options, personId: body.personId });
      feedVersion++;
      if (body.personId === undefined && result.liveItems > 0) {
        try { saveEdition(); } catch {}
      }
      return result;
    }
  };
}

/* ---------- Refresh CLI helper (--missing-only supports expanded discoveryPerFollow) ---------- */

export async function runRefresh({
  store = createStore(),
  missingOnly = false,
  fetchImpl,
  fetchOptions,
  onSource
}: {
  store?: Store;
  missingOnly?: boolean;
  fetchImpl?: typeof fetch;
  fetchOptions?: FetchOptions;
  onSource?: (r: any) => void;
} = {}) {
  const netOpts: FetchOptions = { ...(fetchOptions ?? {}), ...(fetchImpl ? { fetchImpl } : {}) };
  if (missingOnly) {
    const { seed, state, cache } = store.snapshot();
    const perFollow = clampDiscoveryLimit(state.discoveryPerFollow);
    const graph = computeGraph(seed, state, cache);
    const missing: Array<{ personId: string; sourceUris: Set<string> }> = [];
    for (const p of graph.people.values()) {
      if (p.hop === null || p.muted) continue;
      const uncached = p.sources.filter(s => !cache.sources[cacheKey(p.id, s.uri)]?.lastSuccessAt).map(s => s.uri);
      let needsDiscovery = false;
      if ((p.hop === 0 || p.hop === 1) && perFollow > 0) {
        for (const input of discoveryInputs(p, perFollow)) {
          const key = discoveryKey(input);
          const checkEntry = Object.entries(cache.discoveryChecks ?? {}).find(([k]) => sameCheckKey(k, key))?.[1];
          const recordedLimit = checkEntry?.limit ?? 3;
          if (!checkEntry || recordedLimit < perFollow) { needsDiscovery = true; break; }
        }
      }
      if (uncached.length || needsDiscovery) missing.push({ personId: p.id, sourceUris: new Set(uncached) });
    }
    if (!missing.length) {
      return { ok: true, refreshedSources: 0, skipped: true, errors: [], liveItems: cache.items.filter(i => i.live).length };
    }
    let refreshedSources = 0;
    const errors: Array<{ personId: string; uri: string; error: string }> = [];
    for (const entry of missing) {
      const res = await refreshFeeds(store, {
        ...netOpts,
        ...(onSource ? { onSource } : {}),
        personId: entry.personId,
        sourceUris: entry.sourceUris
      });
      refreshedSources += res.refreshedSources;
      errors.push(...res.errors);
    }
    const updatedCache = store.read('cache');
    return {
      ok: true, refreshedSources, skipped: false, errors,
      liveItems: updatedCache.items.filter(i => i.live).length,
      lastRefreshedAt: updatedCache.lastRefreshedAt
    };
  }

  const result = await refreshFeeds(store, {
    ...netOpts,
    ...(onSource ? { onSource } : {})
  });
  let saved = null;
  if (result.liveItems > 0) saved = createEngine({ store }).saveEdition();
  return { ...result, saved };
}

/* ---------- Static site builder ---------- */

interface SiteConfig {
  cname?: string;
  repo?: string;
  branch?: string;
  statePath?: string;
}

async function readSiteConfig(baseDir: string): Promise<SiteConfig> {
  try {
    const pkg = JSON.parse(await readFile(join(baseDir, 'package.json'), 'utf8'));
    if (pkg?.site && typeof pkg.site === 'object') return pkg.site;
  } catch {}
  return { cname: '', repo: 'murfalo/MurphyLand', branch: 'main', statePath: 'data/state.json' };
}

function parseRepo(slug?: string) {
  const [owner = 'murfalo', name = 'MurphyLand'] = String(slug || 'murfalo/MurphyLand').split('/');
  return { owner: owner.trim(), name: name.trim() };
}

function sanitizeSource(s: Source): Source {
  return {
    kind: s.kind || 'post', label: s.label || 'Feed', uri: s.uri,
    adapter: s.adapter || 'rss', status: s.status ?? 'pending', itemCount: Number(s.itemCount ?? 0)
  };
}

function compactDirectory() {
  const byId = new Map<string, any>();
  for (const [alias, person] of handleDirectory.entries()) {
    if (person.id === SELF) continue;
    let entry = byId.get(person.id);
    if (!entry) {
      entry = {
        id: person.id, name: person.name, handle: person.handle, bio: person.bio || '',
        avatar: person.avatar || '', color: person.color || '#476b91', siteUrl: person.siteUrl || '',
        sources: (person.sources || []).map(({ kind, label, uri, adapter }) => ({ kind, label, uri, adapter })),
        aliases: [] as string[]
      };
      byId.set(person.id, entry);
    }
    const cleanAlias = String(alias).toLowerCase();
    if (cleanAlias && !entry.aliases.includes(cleanAlias)) entry.aliases.push(cleanAlias);
  }
  return [...byId.values()];
}

export function buildBundle({
  store, dataDir = defaultDataDir, config = {}, now = Date.now()
}: { store?: Store; dataDir?: string; config?: SiteConfig; now?: number } = {}) {
  const activeStore = store ?? createStore({ dataDir });
  const dir = activeStore.dataDir ?? dataDir;
  const { seed, state, cache } = activeStore.snapshot();
  const manifesto = defaultTaste();

  // Compute baseGraph at max discoveryPerFollow so all cached edges ship to the browser
  // and live changes to discoveryPerFollow (including exact undo) work client-side.
  const emptyState: State = {
    tasteText: manifesto, discoveryPerFollow: MAX_DISCOVERY_PER_FOLLOW,
    votes: {}, voteFeatures: {}, people: [], overrides: {}
  };
  const baseGraph = computeGraph(seed, emptyState, cache);
  const fullGraph = computeGraph(seed, state, cache);
  const allEdgesGraph = computeGraph(seed, { ...state, discoveryPerFollow: MAX_DISCOVERY_PER_FOLLOW }, cache);

  const seedById = new Map(seed.people.map(p => [p.id, p]));
  const effectiveTaste = (state.tasteEdited || (state.tasteText !== manifesto && state.tasteText !== undefined))
    ? state.tasteText
    : (cache.sources[cacheKey(SELF, feedUri(fullGraph.me))]?.tasteText || state.tasteText || manifesto);

  const people = [...baseGraph.people.values()].map(p => {
    const seedPerson = seedById.get(p.id);
    return {
      id: p.id, name: p.name, handle: p.handle, bio: p.bio || '', avatar: p.avatar || '',
      color: p.color || '#476b91', siteUrl: p.siteUrl || '',
      ...(p.blogrollUrl ? { blogrollUrl: p.blogrollUrl } : {}),
      followed: Boolean(seedPerson?.followed),
      follows: Array.isArray(seedPerson?.follows) ? [...seedPerson.follows] : [],
      sources: p.sources.map(sanitizeSource)
    };
  });

  const edgeMap = new Map<string, { fromId: string; toId: string; method: string }>();
  for (const e of [...baseGraph.edges, ...allEdgesGraph.edges]) {
    if (e.method === 'seed') continue;
    edgeMap.set(`${e.fromId}\n${e.toId}\n${e.method}`, { fromId: e.fromId, toId: e.toId, method: e.method });
  }

  const blueskyFollowCounts: Record<string, number> = {};
  for (const [key, info] of Object.entries(cache.discoveryChecks ?? {})) {
    if (!Number.isFinite(info?.followsCount)) continue;
    const match = /^bluesky\s+(\S+)\s+/.exec(key);
    if (match) {
      const prev = blueskyFollowCounts[match[1]];
      if (prev === undefined || info.followsCount! > prev) blueskyFollowCounts[match[1]] = info.followsCount!;
    }
  }

  const knownPeople = new Set([...baseGraph.people.keys(), ...fullGraph.people.keys()]);
  const items = (cache.items || []).filter(i => knownPeople.has(i.authorId ?? '')).map(i => ({
    id: i.id, authorId: i.authorId, title: i.title, body: i.body || '', itemUri: i.itemUri,
    sourceUri: i.sourceUri, sourceLabel: i.sourceLabel || '', adapter: i.adapter || 'rss',
    kind: i.kind || 'post', publishedAt: i.publishedAt ?? null,
    tags: Array.isArray(i.tags) ? i.tags : [],
    media: i.media && typeof i.media === 'object' ? i.media : {},
    live: Boolean(i.live)
  }));

  const baseState = {
    ...state,
    tasteText: effectiveTaste,
    discoveryPerFollow: clampDiscoveryLimit(state.discoveryPerFollow),
    people: (state.people || []).map(p => {
      const livePerson = fullGraph.people.get(p.id);
      return { ...p, sources: (livePerson?.sources ?? p.sources ?? []).map(sanitizeSource) };
    })
  };

  const editionDates = listEditions(dir).filter(isValidEditionDate);
  const engine = createEngine({ store: activeStore, dataDir: dir, now });
  const { today } = engine.editions();
  const priorEditions = priorEditionMap(dir, editionDateKey(now));
  const repoInfo = parseRepo(process.env.MURPHYLAND_REPO || process.env.OURSPACE_REPO || config.repo);

  return {
    version: 1,
    builtAt: new Date(now).toISOString(),
    today: editionDates.at(-1) || today,
    editions: editionDates,
    priorEditions,
    repo: {
      owner: repoInfo.owner,
      name: repoInfo.name,
      branch: String(process.env.MURPHYLAND_BRANCH || process.env.OURSPACE_BRANCH || config.branch || 'main').trim(),
      statePath: String(config.statePath || 'data/state.json').trim()
    },
    meId: SELF,
    defaultTaste: manifesto,
    baseState,
    people,
    edges: [...edgeMap.values()],
    blueskyFollowCounts,
    items,
    directory: compactDirectory()
  };
}

export async function buildStaticSite({
  baseDir = rootDir,
  webDir = join(rootDir, 'web'),
  dataDir = defaultDataDir,
  outDir = join(rootDir, 'dist'),
  seedGraph,
  cname,
  now = Date.now()
}: {
  baseDir?: string; webDir?: string; dataDir?: string; outDir?: string;
  seedGraph?: { people: Person[] }; cname?: string; now?: number;
} = {}) {
  const config = await readSiteConfig(baseDir);
  const store = createStore({ dataDir, seedGraph });
  const bundle = buildBundle({ store, dataDir, config, now });
  const engine = createEngine({ store, dataDir, now });

  await rm(outDir, { recursive: true, force: true });
  await mkdir(join(outDir, 'data', 'editions'), { recursive: true });

  // Copy static assets and strip TypeScript web/*.ts -> dist/*.js.
  for (const name of await readdir(webDir)) {
    const src = join(webDir, name);
    if (name.endsWith('.ts')) {
      const js = transpileTs(await readFile(src, 'utf8'));
      await writeFile(join(outDir, name.slice(0, -3) + '.js'), js, 'utf8');
    } else {
      await cp(src, join(outDir, name), { recursive: true });
    }
  }

  const indexPath = join(outDir, 'index.html');
  const html = await readFile(indexPath, 'utf8');
  await writeFile(
    indexPath,
    html.replace(/<meta name="ourspace-mode" content="[^"]*">/, '<meta name="ourspace-mode" content="static">'),
    'utf8'
  );

  await writeFile(join(outDir, 'data', 'bundle.json'), JSON.stringify(bundle) + '\n', 'utf8');
  const localModelFile = join(dataDir, 'm2v.bin');
  if (existsSync(localModelFile)) {
    await cp(localModelFile, join(outDir, 'data', 'm2v.bin'));
  }
  for (const date of bundle.editions) {
    const snap = readEdition(dataDir, date);
    if (snap) await writeFile(join(outDir, 'data', 'editions', `${date}.json`), JSON.stringify(snap) + '\n', 'utf8');
  }
  await writeFile(join(outDir, 'rss.xml'), engine.xml(), 'utf8');
  await writeFile(join(outDir, '.nojekyll'), '', 'utf8');

  const resolvedCname = (cname ?? process.env.MURPHYLAND_CNAME ?? process.env.OURSPACE_CNAME ?? config.cname ?? '').trim();
  if (resolvedCname && /^[a-z0-9.-]+$/i.test(resolvedCname)) {
    await writeFile(join(outDir, 'CNAME'), resolvedCname + '\n', 'utf8');
  }
  return { outDir, itemCount: bundle.items.length, peopleCount: bundle.people.length, editions: bundle.editions, cname: resolvedCname };
}

/* ---------- CLI entrypoint ---------- */

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  try {
    if (args.includes('--build')) {
      const r = await buildStaticSite();
      console.log(`Built static site → ${r.outDir} (${r.itemCount} items, ${r.peopleCount} people, ${r.editions.length} edition${r.editions.length === 1 ? '' : 's'}${r.cname ? ', CNAME ' + r.cname : ''})`);
    } else if (args.includes('--snapshot')) {
      const idx = args.indexOf('--date');
      const date = idx >= 0 ? args[idx + 1] : undefined;
      const saved = createEngine().saveEdition(date ? { date } : {});
      console.log(`Saved daily edition ${saved.date} (${saved.count} items) → ${saved.file}`);
    } else {
      const missingOnly = args.includes('--missing-only');
      const result = await runRefresh({
        missingOnly,
        onSource({ authorId, source, items, error }) {
          console.log(authorId + ' / ' + source.label + ' — ' + (error || items.length + ' items'));
        }
      });
      if ((result as any).skipped) {
        console.log('All active sources already cached — skipping refresh.');
      } else {
        for (const f of result.errors) console.warn(f.uri + ' — ' + f.error);
        console.log(result.liveItems + ' cached items · ' + result.refreshedSources + ' refreshed sources · ' + result.errors.length + ' errors' + (result.lastRefreshedAt ? ' · ' + result.lastRefreshedAt : ''));
        if ((result as any).saved) console.log('Saved daily edition ' + (result as any).saved.date + ' (' + (result as any).saved.count + ' items)');
        if (!missingOnly && !result.refreshedSources && result.errors.length) process.exitCode = 1;
      }
    }
  } catch (error: any) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}

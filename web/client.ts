// In-browser static reader engine + Konami GitHub Contents API admin client.
// Runs over prebuilt static JSON with zero backend; GitHub API pinned strictly to https://api.github.com.

import { buildSemanticContext, type SemanticModel, type SemanticVectorEntry } from './embed.ts';
import {
  buildLuckyPool, canonicalUrl, clampDiscoveryLimit, countFeedKinds, dedupeItems, DEFAULT_DISCOVERY_PER_FOLLOW, diversifyCurated, featuresFor,
  feedUri, isPaperFeedUri, matchesKindFilter, MAX_DISCOVERY_PER_FOLLOW, modelSummary, newest, parseDiscoveryLimit, parseTaste, scoreItem, trainBandit,
  type DiscoveryMethod, type EditionSnapshot, type Graph, type ItemSignal, type LuckyPool, type Person, type PersonOverride, type RawItem, type Source, type State, type UserSignals, type Vote
} from './rank.ts';

const PRIORITY: Record<string, number> = { seed: 0, opml: 1, bluesky: 2, ourspace: 3 };
const VALID_KINDS = new Set(['post', 'paper', 'film', 'music', 'anime', 'book', 'video', 'podcast', 'code']);

function deepClone<T>(value: T): T {
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

function stableSlugHash(text: string): string {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function safeWebUrl(raw: unknown): string {
  try {
    const u = new URL(String(raw ?? '').trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password ? u.href : '';
  } catch { return ''; }
}

function sourceConfig(s: any): Source {
  return {
    kind: VALID_KINDS.has(s?.kind) ? s.kind : 'post',
    label: String(s?.label || 'Feed'),
    uri: String(s?.uri || ''),
    adapter: String(s?.adapter || 'rss')
  };
}

function guessStaticSource(rawUri: string): Source {
  const uri = safeWebUrl(rawUri);
  if (!uri) throw new Error('Enter an HTTP or HTTPS feed or site URL.');
  const u = new URL(uri);
  if (u.hostname === 'scholar.google.com' && u.pathname === '/citations' && u.searchParams.get('user')) {
    return { uri, kind: 'paper', label: 'Google Scholar', adapter: 'scholar' };
  }
  if (/^(?:www\.)?openalex\.org$/i.test(u.hostname)) {
    const id = /^\/(?:authors\/)?(A\d+)\/?$/i.exec(u.pathname)?.[1]?.toUpperCase();
    if (id) {
      return {
        uri: `https://api.openalex.org/works?filter=author.id:${id},type:article|preprint&sort=publication_date:desc&per-page=15`,
        kind: 'paper', label: 'OpenAlex', adapter: 'openalex'
      };
    }
  }
  if (/^api\.openalex\.org$/i.test(u.hostname) && /^\/works\/?$/i.test(u.pathname)) {
    return { uri, kind: 'paper', label: 'OpenAlex', adapter: 'openalex' };
  }
  if (isPaperFeedUri(uri)) {
    return { uri, kind: 'paper', label: u.hostname.replace(/^www\./, ''), adapter: 'rss' };
  }
  if (/^(?:www\.)?gwern\.net$/i.test(u.hostname) && /^\/blog\/index\.md$/i.test(u.pathname)) {
    return { uri, kind: 'post', label: 'Gwern Blog', adapter: 'gwern' };
  }
  if (/^(?:(?:www|m)\.)?youtube\.com$/i.test(u.hostname)) {
    const cid = u.searchParams.get('channel_id') || /^\/channel\/(UC[\w-]{22})(?:\/|$)/.exec(u.pathname)?.[1];
    if (cid && /^UC[\w-]{22}$/.test(cid)) {
      return { uri: 'https://www.youtube.com/feeds/videos.xml?channel_id=' + cid, kind: 'video', label: 'YouTube', adapter: 'youtube' };
    }
    if (u.searchParams.has('channel_id')) return { uri, kind: 'video', label: 'YouTube', adapter: 'youtube' };
  }
  if (/^(?:podcasts|itunes)\.apple\.com$/i.test(u.hostname) && /\/id\d{5,15}(?:\/|$)/i.test(u.pathname)) {
    return { uri, kind: 'podcast', label: 'Podcast', adapter: 'rss' };
  }
  if (/(?:omnycontent\.com\/d\/playlist\/|feeds\.(?:megaphone\.fm|simplecast\.com|transistor\.fm|buzzsprout\.com|acast\.com|libsyn\.com)\/|\/podcast\.rss(?:[?#]|$))/i.test(uri)) {
    return { uri, kind: 'podcast', label: 'Podcast', adapter: 'rss' };
  }
  if (/^bsky\.app$/i.test(u.hostname)) {
    const m = /^\/profile\/([^/]+)(?:\/rss)?\/?$/i.exec(u.pathname);
    if (m) return { uri: `https://bsky.app/profile/${m[1]}/rss`, kind: 'post', label: 'Bluesky', adapter: 'rss' };
  }
  const ourspace = /\/ourspace\.xml$/i.test(u.pathname);
  return { uri, kind: 'post', label: ourspace ? 'OurSpace XML' : u.hostname.replace(/^www\./, ''), adapter: ourspace ? 'ourspace' : 'rss' };
}

function makeFeedPerson(source: Source, name?: string, handle?: string, siteUrl?: string): Person {
  const u = new URL(source.uri);
  let resolvedSite = siteUrl || '';
  if (!resolvedSite && source.adapter === 'youtube' && u.searchParams.get('channel_id')) {
    resolvedSite = 'https://www.youtube.com/channel/' + encodeURIComponent(u.searchParams.get('channel_id')!);
  }
  if (!resolvedSite && /^bsky\.app$/i.test(u.hostname)) {
    const m = /^\/profile\/([^/]+)/i.exec(u.pathname);
    if (m) resolvedSite = 'https://bsky.app/profile/' + encodeURIComponent(m[1]);
  }
  const displayName = String(name || '').trim() || source.label || u.hostname;
  const initials = displayName.split(/\s+/).slice(0, 2).map(w => Array.from(w)[0] || '').join('').toUpperCase() || '?';
  const hash = stableSlugHash(source.uri);
  return {
    id: 'feed-' + hash, name: displayName,
    handle: '@' + (String(handle || '').replace(/^@/, '') || u.hostname.replace(/^www\./, '')),
    bio: 'Public feed from ' + u.hostname + '.', avatar: initials, color: '#' + hash.slice(0, 6),
    siteUrl: resolvedSite || u.origin + '/', followed: false, follows: [], sources: [sourceConfig(source)]
  };
}

export function normalizeState(raw: any, fallbackTaste = ''): State {
  const src = raw && typeof raw === 'object' ? raw : {};
  const votes: Record<string, Vote> = {};
  if (src.votes && typeof src.votes === 'object') {
    for (const [id, v] of Object.entries(src.votes)) {
      if (v === 1 || v === -1) votes[id] = v;
    }
  }
  const voteFeatures: Record<string, string[]> = {};
  if (src.voteFeatures && typeof src.voteFeatures === 'object') {
    for (const [id, feats] of Object.entries(src.voteFeatures)) {
      if (votes[id] && Array.isArray(feats)) voteFeatures[id] = feats.map(String);
    }
  }
  const overrides: Record<string, PersonOverride> = {};
  if (src.overrides && typeof src.overrides === 'object') {
    for (const [id, ov] of Object.entries<any>(src.overrides)) {
      if (!ov || typeof ov !== 'object') continue;
      const clean: PersonOverride = {};
      if (typeof ov.followed === 'boolean') clean.followed = ov.followed;
      if (typeof ov.muted === 'boolean') clean.muted = ov.muted;
      if (typeof ov.blogrollUrl === 'string' && safeWebUrl(ov.blogrollUrl)) clean.blogrollUrl = safeWebUrl(ov.blogrollUrl);
      if (Array.isArray(ov.sources) && ov.sources.length) clean.sources = ov.sources.map(sourceConfig).filter((s: Source) => safeWebUrl(s.uri));
      if (Array.isArray(ov.follows)) clean.follows = ov.follows.map(String);
      if (Object.keys(clean).length) overrides[id] = clean;
    }
  }
  const people: Person[] = Array.isArray(src.people)
    ? src.people.filter((p: any) => p && typeof p.id === 'string' && Array.isArray(p.sources)).map((p: any) => ({
        id: p.id, name: String(p.name || p.id), handle: String(p.handle || '@' + p.id),
        bio: String(p.bio || ''), avatar: String(p.avatar || ''), color: String(p.color || '#476b91'),
        siteUrl: String(p.siteUrl || ''),
        ...(typeof p.blogrollUrl === 'string' && safeWebUrl(p.blogrollUrl) ? { blogrollUrl: safeWebUrl(p.blogrollUrl) } : {}),
        followed: Boolean(p.followed),
        follows: Array.isArray(p.follows) ? p.follows.map(String) : [],
        sources: p.sources.map(sourceConfig).filter((s: Source) => safeWebUrl(s.uri))
      }))
    : [];
  return {
    tasteText: typeof src.tasteText === 'string' ? src.tasteText : String(fallbackTaste || ''),
    ...(src.tasteEdited === true ? { tasteEdited: true } : {}),
    discoveryPerFollow: clampDiscoveryLimit(src.discoveryPerFollow, DEFAULT_DISCOVERY_PER_FOLLOW),
    votes, voteFeatures, people, overrides
  };
}

export function computeStaticGraph(bundle: any, draftState: State): Graph {
  const selfId = bundle.meId || 'murfalo';
  const people = new Map<string, Person>();
  const routes = new Map<string, Map<string, DiscoveryMethod>>();
  const perFollow = clampDiscoveryLimit(draftState.discoveryPerFollow);

  function add(config: Person): Person {
    const override = draftState.overrides?.[config.id] ?? {};
    const sources = new Map<string, Source>();
    for (const source of [...(config.sources || []), ...(override.sources || [])]) {
      sources.set(source.uri, {
        kind: source.kind || 'post', label: source.label || 'Feed', uri: source.uri,
        adapter: source.adapter || 'rss', status: source.status ?? 'pending', itemCount: Number(source.itemCount ?? 0)
      });
    }
    const p: Person = {
      ...config, ...override,
      follows: override.follows ?? config.follows ?? [],
      sources: [...sources.values()],
      muted: override.muted ?? config.muted ?? false,
      followed: override.followed ?? config.followed ?? false,
      discoveredVia: [], discoveryMethod: null, hop: null
    };
    people.set(p.id, p);
    return p;
  }

  const bundleById = new Map<string, Person>((bundle.people || []).map((p: Person) => [p.id, p]));
  for (const p of bundle.people || []) add(p);
  for (const p of draftState.people || []) {
    const existing = bundleById.get(p.id);
    if (!existing) add(p);
    else {
      const mergedSources = new Map<string, Source>();
      for (const s of [...(existing.sources || []), ...(p.sources || [])]) {
        const prev = mergedSources.get(s.uri);
        mergedSources.set(s.uri, prev ? { ...prev, ...s, status: prev.status ?? s.status, itemCount: prev.itemCount ?? s.itemCount } : s);
      }
      add({ ...existing, ...p, sources: [...mergedSources.values()] });
    }
  }

  function record(fromId: string, toId: string, method: DiscoveryMethod) {
    if (fromId === toId || !people.has(fromId) || !people.has(toId)) return;
    let peers = routes.get(fromId);
    if (!peers) { peers = new Map(); routes.set(fromId, peers); }
    const rank = PRIORITY[method] ?? 0;
    if (!peers.has(toId) || rank > (PRIORITY[peers.get(toId)!] ?? 0)) peers.set(toId, method);
  }

  for (const p of people.values()) {
    for (const id of p.follows || []) record(p.id, id, 'seed');
    if (p.followed) record(selfId, p.id, 'seed');
  }
  const validEdges = (bundle.edges || []).filter((e: any) => e.fromId !== e.toId && people.has(e.fromId) && people.has(e.toId));
  for (const edge of validEdges) {
    if (edge.fromId === selfId) record(edge.fromId, edge.toId, (edge.method || 'seed') as DiscoveryMethod);
  }
  const directOrMuted = (id: string) => {
    if (id === selfId) return true;
    const target = people.get(id);
    if (!target || target.muted) return true;
    if (target.followed) return true;
    const selfMethod = routes.get(selfId)?.get(id);
    return Boolean(selfMethod && selfMethod !== 'seed' && draftState.overrides?.[id]?.followed === undefined);
  };
  const liveTargets = new Map<string, Set<string>>();
  for (const edge of validEdges) {
    if (edge.fromId === selfId) continue;
    const method = (edge.method || 'seed') as DiscoveryMethod;
    if (method === 'bluesky' || method === 'opml') {
      if (edge.toId === selfId || perFollow <= 0) continue;
      if (!directOrMuted(edge.toId)) {
        const k = edge.fromId + '\n' + method;
        let targets = liveTargets.get(k);
        if (!targets) { targets = new Set(); liveTargets.set(k, targets); }
        if (!targets.has(edge.toId) && targets.size >= perFollow) continue;
        targets.add(edge.toId);
      }
    }
    record(edge.fromId, edge.toId, method);
  }

  for (const p of people.values()) p.follows = [...(routes.get(p.id)?.keys() ?? [])];
  const me = people.get(selfId);
  if (!me) throw new Error('Bundle is missing owner profile');
  me.hop = 0; me.discoveryMethod = 'self'; me.followed = true; me.muted = false;

  const direct: Person[] = [];
  for (const p of people.values()) {
    if (p === me) continue;
    const method = routes.get(selfId)?.get(p.id);
    if (method && method !== 'seed' && draftState.overrides?.[p.id]?.followed === undefined) p.followed = true;
    if (p.followed && !p.muted) { p.hop = 1; p.discoveryMethod = method || 'seed'; direct.push(p); }
  }
  me.follows = direct.map(p => p.id);

  for (const parent of direct) {
    for (const id of parent.follows ?? []) {
      const p = people.get(id);
      if (!p || p.muted || p.followed) continue;
      p.hop = 2;
      if (!p.discoveredVia!.includes(parent.id)) p.discoveredVia!.push(parent.id);
    }
  }

  const bskyCounts = bundle.blueskyFollowCounts || {};
  for (const p of people.values()) {
    if (p.hop !== 2) continue;
    const methodOf = (parent: string) => routes.get(parent)?.get(p.id) || 'seed';
    p.discoveredVia!.sort((a, b) => (PRIORITY[methodOf(b)] ?? 0) - (PRIORITY[methodOf(a)] ?? 0));
    p.discoveryMethod = methodOf(p.discoveredVia![0]) as DiscoveryMethod;
    if (p.discoveryMethod === 'bluesky') {
      const counts = p.discoveredVia!.map(id => bskyCounts[id]).filter(Number.isFinite);
      if (counts.length) p.intermediaryFollowsCount = Math.min(...counts);
    }
  }
  return { people, me };
}

function publicPerson(p: Person): Person {
  const { id, name, handle, bio, avatar, color, siteUrl, hop, followed, muted, discoveredVia, follows, discoveryMethod } = p;
  return {
    id, name, handle, bio, avatar, color, siteUrl, hop, followed, muted, discoveredVia, follows, discoveryMethod,
    ...(p.blogrollUrl ? { blogrollUrl: p.blogrollUrl } : {}),
    sources: p.sources.map(({ kind, label, uri, adapter, status, itemCount }) => ({ kind, label, uri, adapter, status, itemCount }))
  };
}

function canonicalValue(v: any): any {
  if (Array.isArray(v)) return v.map(canonicalValue);
  if (v && typeof v === 'object') {
    const out: Record<string, any> = {};
    for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out[k] = canonicalValue(v[k]);
    return out;
  }
  return v;
}

export function statesEqual(aRaw: any, bRaw: any, fallbackTaste = ''): boolean {
  const a = normalizeState(aRaw, fallbackTaste);
  const b = normalizeState(bRaw, fallbackTaste);
  delete a.tasteEdited;
  delete b.tasteEdited;
  return JSON.stringify(canonicalValue(a)) === JSON.stringify(canonicalValue(b));
}

export function diffStates(
  baseRaw: any,
  draftRaw: any,
  peopleById = new Map<string, any>(),
  { basePeople = null, draftPeople = null }: { basePeople?: Map<string, Person> | null; draftPeople?: Map<string, Person> | null } = {}
) {
  const base = normalizeState(baseRaw);
  const draft = normalizeState(draftRaw);
  const tasteChanged = base.tasteText.trim() !== draft.tasteText.trim();
  const limitChanged = clampDiscoveryLimit(base.discoveryPerFollow) !== clampDiscoveryLimit(draft.discoveryPerFollow);

  const voteIds = new Set([...Object.keys(base.votes), ...Object.keys(draft.votes)]);
  let votesUp = 0, votesDown = 0, votesCleared = 0;
  for (const id of voteIds) {
    const b = base.votes[id] || 0;
    const d = draft.votes[id] || 0;
    if (b === d) continue;
    if (d === 1) votesUp++;
    else if (d === -1) votesDown++;
    else votesCleared++;
  }
  const voteChangeCount = votesUp + votesDown + votesCleared;

  const followLabels: string[] = [];
  if (basePeople && draftPeople) {
    for (const id of new Set([...basePeople.keys(), ...draftPeople.keys()])) {
      const bp = basePeople.get(id);
      const dp = draftPeople.get(id);
      if (bp?.hop === 0 || dp?.hop === 0) continue;
      const name = dp?.name || bp?.name || peopleById.get(id)?.name || id;
      let recorded = false;
      if (Boolean(bp?.followed) !== Boolean(dp?.followed)) { followLabels.push((dp?.followed ? 'Follow ' : 'Unfollow ') + name); recorded = true; }
      if (Boolean(bp?.muted) !== Boolean(dp?.muted)) { followLabels.push((dp?.muted ? 'Mute ' : 'Unmute ') + name); recorded = true; }
      const bUris = (bp?.sources || []).map(s => s.uri).sort().join('\n');
      const dUris = (dp?.sources || []).map(s => s.uri).sort().join('\n');
      if (!recorded && ((!bp && dp) || (bp?.blogrollUrl || '') !== (dp?.blogrollUrl || '') || bUris !== dUris)) {
        followLabels.push((!bp ? 'Add ' : 'Update ') + name);
      }
    }
  } else {
    const basePeopleIds = new Set(base.people.map(p => p.id));
    const addedPeople = draft.people.filter(p => !basePeopleIds.has(p.id));
    for (const id of new Set([...Object.keys(base.overrides), ...Object.keys(draft.overrides)])) {
      const b = base.overrides[id] || {};
      const d = draft.overrides[id] || {};
      const person = peopleById.get(id);
      const name = person?.name || draft.people.find(p => p.id === id)?.name || id;
      const defaultFollowed = typeof person?.followed === 'boolean' ? person.followed : undefined;
      const bf = b.followed !== undefined ? b.followed : defaultFollowed;
      const df = d.followed !== undefined ? d.followed : defaultFollowed;
      if (bf !== df && df !== undefined) followLabels.push((df ? 'Follow ' : 'Unfollow ') + name);
      const defaultMuted = typeof person?.muted === 'boolean' ? person.muted : false;
      if ((b.muted ?? defaultMuted) !== (d.muted ?? defaultMuted)) followLabels.push(((d.muted ?? defaultMuted) ? 'Mute ' : 'Unmute ') + name);
      if ((b.blogrollUrl || '') !== (d.blogrollUrl || '')) followLabels.push('Update ' + name);
    }
    for (const p of addedPeople) if (!followLabels.some(l => l.includes(p.name))) followLabels.push('Add ' + p.name);
  }

  const summary: string[] = [];
  if (tasteChanged) summary.push('Taste statement updated');
  if (limitChanged) summary.push(`2nd-degree limit: ${clampDiscoveryLimit(base.discoveryPerFollow)} → ${clampDiscoveryLimit(draft.discoveryPerFollow)}/follow`);
  if (voteChangeCount) {
    const parts: string[] = [];
    if (votesUp) parts.push(`+${votesUp} up`);
    if (votesDown) parts.push(`+${votesDown} down`);
    if (votesCleared) parts.push(`${votesCleared} cleared`);
    summary.push(`Votes updated (${parts.join(', ')})`);
  }
  if (followLabels.length) {
    summary.push(followLabels.length <= 2 ? followLabels.join(', ') : `${followLabels.length} follow/mute updates`);
  }

  const totalChanges = (tasteChanged ? 1 : 0) + (limitChanged ? 1 : 0) + voteChangeCount + followLabels.length;
  const commitParts: string[] = [];
  if (tasteChanged) commitParts.push('taste');
  if (limitChanged) commitParts.push('discovery limit');
  if (voteChangeCount) commitParts.push(`${voteChangeCount} vote${voteChangeCount === 1 ? '' : 's'}`);
  if (followLabels.length) commitParts.push(`${followLabels.length} follow update${followLabels.length === 1 ? '' : 's'}`);
  const commitMessage = commitParts.length ? `Update ${commitParts.join(', ')} from Murphy land` : 'Update state from Murphy land';

  return { dirty: totalChanges > 0, totalChanges, tasteChanged, limitChanged, voteChangeCount, followChangeCount: followLabels.length, summary, commitMessage };
}

export function createStaticEngine(
  bundle: any,
  { initialDraft = null, fetchEdition, now, getSignals, sessionStartMs, semanticModel = null }: {
    initialDraft?: any;
    fetchEdition?: (date: string) => Promise<EditionSnapshot>;
    now?: number | (() => number);
    getSignals?: () => UserSignals | null;
    sessionStartMs?: number;
    semanticModel?: SemanticModel | null;
  } = {}
) {
  const fallbackTaste = bundle.defaultTaste || bundle.baseState?.tasteText || '';
  let baseState = normalizeState(bundle.baseState, fallbackTaste);
  let draftState = initialDraft ? normalizeState(initialDraft, fallbackTaste) : deepClone(baseState);
  const editionCache = new Map<string, EditionSnapshot>();
  const basePeopleIds = new Set<string>((bundle.people || []).map((p: Person) => p.id));
  const currentNow = () => (typeof now === 'function' ? now() : now ?? Date.now());
  const activeSignals = () => (typeof getSignals === 'function' ? getSignals() : null);
  const liveById = new Map<string, RawItem>();
  let activeSemanticModel: SemanticModel | null = semanticModel ?? null;
  const semanticVecCache = new Map<string, SemanticVectorEntry>();
  let liveRefreshedAt: string | null = null;

  function combinedItems(): RawItem[] {
    const base: RawItem[] = bundle.items || [];
    if (!liveById.size) return base;
    const seen = new Set<string>();
    const out: RawItem[] = [];
    for (const item of base) {
      const fresh = liveById.get(item.id);
      if (fresh) {
        seen.add(item.id);
        out.push({
          ...item, ...fresh,
          media: {
            ...(item.media || {}), ...(fresh.media || {}),
            ...(item.media?.engagement || fresh.media?.engagement
              ? { engagement: { ...(item.media?.engagement || {}), ...(fresh.media?.engagement || {}) } }
              : {}),
            ...(fresh.media?.alsoOn?.length ? { alsoOn: fresh.media.alsoOn } : item.media?.alsoOn?.length ? { alsoOn: item.media.alsoOn } : {})
          }
        });
      } else {
        out.push(item);
      }
    }
    for (const [id, item] of liveById) {
      if (!seen.has(id)) out.push(item);
    }
    return out;
  }

  let feedVersion = 0;
  let feedCache: {
    key: string; version: number; ordered: any[]; total: number;
    lastRefreshedAt: string | null; tasteText: string; stats: any; kindCounts: Record<string, number>;
  } | null = null;
  let luckyCache: { version: number; sigKey: string; pool: LuckyPool } | null = null;

  function mergeLiveItems(items: RawItem[], refreshedAt?: string): { added: number; updated: number } {
    const baseById = new Map<string, RawItem>((bundle.items || []).map((i: RawItem) => [i.id, i]));
    let added = 0, updated = 0;
    for (const item of items || []) {
      if (!item?.id || !item?.authorId || !item?.itemUri) continue;
      const existed = baseById.has(item.id) || liveById.has(item.id);
      liveById.set(item.id, item);
      if (existed) updated++; else added++;
    }
    if (refreshedAt) liveRefreshedAt = refreshedAt;
    if (added || updated) feedVersion++;
    return { added, updated };
  }

  function buildContext() {
    const nowMs = currentNow();
    const graph = computeStaticGraph(bundle, draftState);
    const featureSets = { ...draftState.voteFeatures };
    const signals = activeSignals();
    for (const item of combinedItems()) {
      const needFeat = draftState.votes[item.id] || (signals?.enabled !== false && signals?.items?.[item.id]);
      if (needFeat && !featureSets[item.id]) {
        featureSets[item.id] = featuresFor(item, graph.people.get(item.authorId ?? '')?.hop ?? 2);
      }
    }
    const bandit = trainBandit(draftState.votes, featureSets, signals, nowMs);
    return { graph, bandit, weights: bandit.weights, signals, summary: modelSummary(bandit.weights, draftState, bandit) };
  }

  function retain(person: Person) {
    if (basePeopleIds.has(person.id) || draftState.people.some(p => p.id === person.id)) return;
    const { id, name, handle, bio, avatar, color, siteUrl } = person;
    draftState.people.push({
      id, name, handle, bio, avatar, color, siteUrl,
      ...(person.blogrollUrl ? { blogrollUrl: person.blogrollUrl } : {}),
      followed: false, follows: id.startsWith('feed-') ? [] : [...(person.follows || [])],
      sources: (person.sources || []).map(sourceConfig)
    });
  }

  function editions() {
    const dates = [...new Set((Array.isArray(bundle.editions) ? bundle.editions : []).filter((d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
    const today = typeof bundle.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(bundle.today) ? bundle.today : (dates.at(-1) || '');
    return { dates, today };
  }

  function graphResponse() {
    const { graph, summary } = buildContext();
    const { me, people } = graph;
    return {
      me: { id: me.id, name: me.name, feedUri: feedUri(me), tasteText: draftState.tasteText },
      settings: { discoveryPerFollow: clampDiscoveryLimit(draftState.discoveryPerFollow) },
      people: [...people.values()].map(publicPerson),
      modelSummary: summary,
      semanticModel: activeSemanticModel ? 'blink-8M' : null
    };
  }

  async function loadEditionSnapshot(date: string) {
    if (!editions().dates.includes(date)) throw new Error('Edition not found.');
    if (editionCache.has(date)) return editionCache.get(date)!;
    if (typeof fetchEdition !== 'function') throw new Error('Archived edition loader is unavailable.');
    const snap = await fetchEdition(date);
    if (!snap || typeof snap !== 'object') throw new Error('Edition not found.');
    editionCache.set(date, snap);
    return snap;
  }

  async function feed(paramsInput?: URLSearchParams | string) {
    const params = paramsInput instanceof URLSearchParams ? paramsInput : new URLSearchParams(paramsInput || '');
    const offset = Math.max(0, Number(params.get('offset') || 0) || 0);
    const limit = Math.max(0, Number(params.get('limit') || 15) || 15);
    const sort = params.get('sort') === 'chronological' ? 'chronological' : 'curated';
    const hop = ['all', '0', '1', '2'].includes(params.get('hop') ?? '') ? params.get('hop')! : 'all';
    const kindFilter = (params.get('kind') || 'all').split(',').map(s => s.trim().toLowerCase());
    const author = (params.get('author') || '').trim().replace(/^@/, '').toLowerCase();
    const query = (params.get('q') || '').trim().toLowerCase();
    const editionParam = (params.get('edition') || '').trim();
    const rawSeed = Number(params.get('seed') || 0);
    const shuffleSeed = Number.isInteger(rawSeed) && rawSeed > 0 ? rawSeed : 0;
    const seenList = (params.get('seen') || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 24);
    const recentShown = seenList.length ? new Set(seenList) : null;

    if (editionParam) {
      const snap = await loadEditionSnapshot(editionParam);
      const baseItems = (Array.isArray(snap.items) ? snap.items : []).map(item => ({ ...item, vote: (draftState.votes[item.id] ?? item.vote ?? 0) as Vote }));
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

    const cacheKey = [sort, hop, kindFilter.join(','), author, query, String(shuffleSeed), seenList.join(',')].join('\0');
    if (offset > 0 && sort === 'curated' && feedCache && feedCache.key === cacheKey && feedCache.version === feedVersion) {
      const items = feedCache.ordered.slice(offset, offset + limit);
      return {
        items, total: feedCache.total, offset, limit, hasMore: offset + items.length < feedCache.total,
        lastRefreshedAt: feedCache.lastRefreshedAt, tasteText: feedCache.tasteText, stats: feedCache.stats, kindCounts: feedCache.kindCounts
      };
    }

    const { graph, bandit, weights, signals, summary } = buildContext();
    const priors = parseTaste(draftState.tasteText);
    const nowMs = currentNow();
    const priorEditions = bundle.priorEditions && typeof bundle.priorEditions === 'object' ? bundle.priorEditions : undefined;
    const visible = dedupeItems(combinedItems().filter((i: RawItem) => graph.people.get(i.authorId ?? '')?.hop != null));
    const hideVoted = sort === 'curated' && (!author || author === 'all') && !query;
    const scoped = visible.filter((item: RawItem) => {
      if (hideVoted && draftState.votes[item.id]) return false;
      const p = graph.people.get(item.authorId ?? '')!;
      if (hop !== 'all' && Number(hop) !== p.hop) return false;
      if (author && author !== 'all' && ![p.id, p.handle.replace(/^@/, '')].some(s => s.toLowerCase() === author)) return false;
      return !query || [item.title, item.body, item.sourceLabel, item.kind, item.media?.venue, p.name, p.handle, ...(item.tags || [])].join(' ').toLowerCase().includes(query);
    });
    const kindCounts = countFeedKinds(scoped);
    const matches = scoped.filter((item: RawItem) => matchesKindFilter(item, kindFilter));
    const semantic = buildSemanticContext(activeSemanticModel, visible, {
      tasteText: draftState.tasteText, votes: draftState.votes, signals, cache: semanticVecCache
    });
    const rank = (i: RawItem) => scoreItem(i, graph, {
      priors, weights, bandit, now: nowMs, priorEditions, signals, semantic,
      shuffleSeed: sort === 'curated' && (!author || author === 'all') ? shuffleSeed : 0,
      recentShown: sort === 'curated' && (!author || author === 'all') ? recentShown : null,
      sessionStartMs: sessionStartMs ?? nowMs,
      vote: (draftState.votes[i.id] ?? 0) as Vote
    });
    const lastRefreshedAt = liveRefreshedAt || bundle.builtAt || null;
    const stats = {
      totalItems: visible.length, liveItems: visible.filter(i => i.live).length,
      followingCount: (graph.me.follows ?? []).length,
      secondHopCount: [...graph.people.values()].filter(p => p.hop === 2).length,
      upvotes: summary.upvotes, downvotes: summary.downvotes
    };
    let items;
    if (sort === 'chronological') {
      items = [...matches].sort(newest).slice(offset, offset + limit).map(rank);
    } else {
      const scored = matches.map(rank);
      const ordered = (!author || author === 'all')
        ? diversifyCurated(scored, { balanceKinds: kindFilter.includes('all'), tieBreak: newest })
        : scored.sort((a, b) => b.score - a.score || newest(a, b));
      feedCache = { key: cacheKey, version: feedVersion, ordered, total: matches.length, lastRefreshedAt, tasteText: draftState.tasteText, stats, kindCounts };
      items = ordered.slice(offset, offset + limit);
    }
    return {
      items, total: matches.length, offset, limit, hasMore: offset + items.length < matches.length,
      lastRefreshedAt, tasteText: draftState.tasteText, stats, kindCounts
    };
  }

  function lucky(): LuckyPool {
    const signals = activeSignals();
    const sigKey = signals?.enabled !== false ? '1' : '0';
    if (luckyCache && luckyCache.version === feedVersion && luckyCache.sigKey === sigKey) return luckyCache.pool;

    const { graph, bandit, weights } = buildContext();
    const priors = parseTaste(draftState.tasteText);
    const nowMs = currentNow();
    const priorEditions = bundle.priorEditions && typeof bundle.priorEditions === 'object' ? bundle.priorEditions : undefined;
    const allVisible = dedupeItems(combinedItems().filter((i: RawItem) => graph.people.get(i.authorId ?? '')?.hop != null));
    const semantic = buildSemanticContext(activeSemanticModel, allVisible, {
      tasteText: draftState.tasteText, votes: draftState.votes, signals, cache: semanticVecCache
    });
    const visible = allVisible.filter((i: RawItem) => {
      const hop = graph.people.get(i.authorId ?? '')?.hop;
      return hop === 1 || hop === 2;
    });
    const scored = visible.map((i: RawItem) => scoreItem(i, graph, {
      priors, weights, bandit, now: nowMs, priorEditions, signals, semantic,
      sessionStartMs: sessionStartMs ?? nowMs,
      vote: (draftState.votes[i.id] ?? 0) as Vote
    }));
    const pool = buildLuckyPool(scored, graph.people.values(), priors);
    luckyCache = { version: feedVersion, sigKey, pool };
    return pool;
  }

  function vote({ itemId, vote: value, visibleIds, seed, seen }: {
    itemId: string; vote: Vote; visibleIds?: string[]; seed?: number; seen?: string[];
  }) {
    if (![1, -1, 0].includes(value)) throw new Error('Invalid vote value.');
    const { graph } = buildContext();
    const liveItem = combinedItems().find((i: RawItem) => i.id === itemId);
    let archivedItem: any = null;
    if (!liveItem) {
      for (const snap of editionCache.values()) {
        const hit = snap?.items?.find(i => i.id === itemId);
        if (hit) { archivedItem = hit; break; }
      }
    }
    if (!liveItem && !archivedItem && !Object.hasOwn(draftState.votes, itemId)) throw new Error('Unknown item.');
    if (value === 0) { delete draftState.votes[itemId]; delete draftState.voteFeatures[itemId]; }
    else {
      draftState.votes[itemId] = value;
      if (liveItem) draftState.voteFeatures[itemId] ??= featuresFor(liveItem, graph.people.get(liveItem.authorId ?? '')?.hop ?? 2);
      else if (archivedItem) {
        const authorId = archivedItem.author?.id ?? archivedItem.authorId ?? '';
        const hop = archivedItem.blame?.hop ?? graph.people.get(authorId)?.hop ?? 2;
        draftState.voteFeatures[itemId] ??= featuresFor({ ...archivedItem, authorId, tags: archivedItem.tags ?? [] }, hop);
      }
    }
    feedVersion++;
    const nextCtx = buildContext();
    const targetIds = new Set(
      (Array.isArray(visibleIds) && visibleIds.length ? visibleIds : [itemId])
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .slice(0, 60)
    );
    targetIds.add(itemId);
    const visible = dedupeItems(combinedItems().filter((i: RawItem) => nextCtx.graph.people.get(i.authorId ?? '')?.hop != null));
    const priors = parseTaste(draftState.tasteText);
    const nowMs = currentNow();
    const priorEditions = bundle.priorEditions && typeof bundle.priorEditions === 'object' ? bundle.priorEditions : undefined;
    const semantic = buildSemanticContext(activeSemanticModel, visible, {
      tasteText: draftState.tasteText, votes: draftState.votes, signals: nextCtx.signals, cache: semanticVecCache
    });
    const shuffleSeed = Number.isInteger(seed) && (seed as number) > 0 ? (seed as number) : 0;
    const recentShown = Array.isArray(seen) && seen.length ? new Set(seen.filter(s => typeof s === 'string').slice(0, 24)) : null;
    const updated: Record<string, { score: number; blame: any }> = {};
    for (const raw of visible) {
      if (!targetIds.has(raw.id)) continue;
      const scored = scoreItem(raw, nextCtx.graph, {
        priors, weights: nextCtx.weights, bandit: nextCtx.bandit, now: nowMs, priorEditions,
        signals: nextCtx.signals, semantic, shuffleSeed, recentShown,
        sessionStartMs: sessionStartMs ?? nowMs,
        vote: (draftState.votes[raw.id] ?? 0) as Vote
      });
      updated[raw.id] = { score: scored.score, blame: scored.blame };
    }
    return { ok: true, itemId, vote: value, modelSummary: nextCtx.summary, updated };
  }

  function taste({ tasteText, resetVotes, discoveryPerFollow }: { tasteText?: string; resetVotes?: boolean; discoveryPerFollow?: number } = {}) {
    if (typeof tasteText === 'string') { draftState.tasteText = tasteText.trim(); draftState.tasteEdited = true; }
    if (resetVotes) { draftState.votes = {}; draftState.voteFeatures = {}; }
    if (discoveryPerFollow !== undefined) draftState.discoveryPerFollow = clampDiscoveryLimit(discoveryPerFollow);
    feedVersion++;
    return { ok: true, tasteText: draftState.tasteText, discoveryPerFollow: clampDiscoveryLimit(draftState.discoveryPerFollow), modelSummary: buildContext().summary };
  }

  function settings({ discoveryPerFollow }: { discoveryPerFollow?: unknown } = {}) {
    const n = parseDiscoveryLimit(discoveryPerFollow);
    if (n === null) {
      throw new Error(`2nd-degree limit must be between 0 and ${MAX_DISCOVERY_PER_FOLLOW}.`);
    }
    draftState.discoveryPerFollow = n;
    feedVersion++;
    return { ok: true, discoveryPerFollow: n };
  }

  function follow({ personId, uri, name, handle, blogrollUrl }: { personId?: string; uri?: string; name?: string; handle?: string; blogrollUrl?: string } = {}) {
    const { graph } = buildContext();
    const selfId = bundle.meId || 'murfalo';
    let target: Person | null = null;
    let note = 'Followed.';
    if (personId) {
      target = graph.people.get(personId) ?? null;
      if (!target) throw new Error('Unknown person.');
      if (target.id === selfId) throw new Error('Your own feed is already on the graph.');
      retain(target);
      const ov = draftState.overrides[target.id] ??= {};
      ov.followed = true; ov.muted = false;
      if (blogrollUrl && safeWebUrl(blogrollUrl)) ov.blogrollUrl = safeWebUrl(blogrollUrl);
    } else if (uri) {
      const raw = String(uri).trim();
      const source = /^UC[\w-]{22}$/.test(raw)
        ? { uri: 'https://www.youtube.com/feeds/videos.xml?channel_id=' + raw, kind: 'video', label: 'YouTube', adapter: 'youtube' }
        : guessStaticSource(raw);
      const known = [...graph.people.values()].find(p => p.sources.some(s => s.uri === source.uri));
      if (known) {
        if (known.id === selfId) throw new Error('Your own feed is already on the graph.');
        retain(known);
        const ov = draftState.overrides[known.id] ??= {};
        ov.followed = true; ov.muted = false;
        target = known;
      } else {
        const created = makeFeedPerson(source, name, handle);
        if (blogrollUrl && safeWebUrl(blogrollUrl)) created.blogrollUrl = safeWebUrl(blogrollUrl);
        draftState.people.push(created);
        draftState.overrides[created.id] = { followed: true, muted: false };
        target = created;
        note = 'Staged feed. Commit in Admin Mode so GitHub Actions fetches its posts.';
      }
    } else throw new Error('Provide a person or feed URL to follow.');
    const updated = computeStaticGraph(bundle, draftState).people.get(target.id)!;
    feedVersion++;
    return { ok: true, person: publicPerson(updated), fetchedCount: 0, note };
  }

  function unfollow({ personId, action = 'unfollow' }: { personId?: string; action?: string } = {}) {
    if (!['unfollow', 'mute', 'unmute'].includes(action)) throw new Error('Unknown action.');
    const { graph } = buildContext();
    const target = personId ? graph.people.get(personId) : undefined;
    if (!target) throw new Error('Unknown person.');
    if (target.id === (bundle.meId || 'murfalo')) throw new Error('Your own feed stays at hop zero.');
    retain(target);
    const ov = draftState.overrides[target.id] ??= {};
    if (action === 'unfollow') ov.followed = false;
    else ov.muted = action === 'mute';
    feedVersion++;
    return { ok: true, personId, action };
  }

  function importTwitter({ rawText = '' }: { rawText?: string } = {}) {
    const tokens = String(rawText).split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
    if (!tokens.length) throw new Error('Paste @handles or profile URLs.');
    const { graph } = buildContext();
    const directory = Array.isArray(bundle.directory) ? bundle.directory : [];
    const added: Person[] = [];
    const notes: string[] = [];
    for (const tok of tokens) {
      const clean = tok.replace(/^https?:\/\/(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\//i, '').replace(/^@/, '').replace(/\/.*$/, '').toLowerCase();
      if (!clean) continue;
      const inGraph = [...graph.people.values()].find(p => p.id.toLowerCase() === clean || p.handle.replace(/^@/, '').toLowerCase() === clean);
      if (inGraph) {
        if (inGraph.id === (bundle.meId || 'murfalo')) { notes.push('Your own profile is already in the feed.'); continue; }
        added.push(follow({ personId: inGraph.id }).person);
        continue;
      }
      const dirHit = directory.find((d: any) => d.id === clean || d.handle.replace(/^@/, '').toLowerCase() === clean || (Array.isArray(d.aliases) && d.aliases.includes(clean)));
      if (dirHit) {
        if (!draftState.people.some(p => p.id === dirHit.id)) {
          draftState.people.push({
            id: dirHit.id, name: dirHit.name, handle: dirHit.handle, bio: dirHit.bio || '',
            avatar: dirHit.avatar || '', color: dirHit.color || '#476b91', siteUrl: dirHit.siteUrl || '',
            followed: false, follows: [], sources: (dirHit.sources || []).map(sourceConfig)
          });
        }
        draftState.overrides[dirHit.id] = { followed: true, muted: false };
        added.push(publicPerson(computeStaticGraph(bundle, draftState).people.get(dirHit.id)!));
        notes.push(`Staged ${dirHit.name} — commit in Admin Mode to fetch posts.`);
      } else notes.push(`@${clean} not in built-in directory. Paste their direct RSS/Atom or YouTube URL.`);
    }
    feedVersion++;
    return { ok: true, added, notes };
  }

  return {
    editions, graph: graphResponse, feed, lucky, vote, taste, settings, follow, unfollow, importTwitter,
    mergeLiveItems,
    setSemanticModel: (model: SemanticModel | null) => {
      if (activeSemanticModel === model) return;
      activeSemanticModel = model;
      semanticVecCache.clear();
      feedVersion++;
    },
    hasSemanticModel: () => Boolean(activeSemanticModel),
    liveContext: () => ({ graph: computeStaticGraph(bundle, draftState), items: combinedItems() }),
    exportState: () => deepClone(normalizeState(draftState, fallbackTaste)),
    exportBaseState: () => deepClone(normalizeState(baseState, fallbackTaste)),
    ownItems: () => dedupeItems(combinedItems().filter((i: RawItem) => i.authorId === (bundle.meId || 'murfalo'))).sort(newest),
    getDiff: () => {
      const baseGraph = computeStaticGraph(bundle, baseState);
      const draftGraph = computeStaticGraph(bundle, draftState);
      return diffStates(baseState, draftState, draftGraph.people, { basePeople: baseGraph.people, draftPeople: draftGraph.people });
    },
    markCommitted: (committedState?: any) => {
      baseState = normalizeState(committedState ?? draftState, fallbackTaste);
      draftState = deepClone(baseState);
      feedVersion++;
    },
    discardDraft: () => { draftState = deepClone(baseState); feedVersion++; }
  };
}

/* ---------- Browser live feed refresh (HN Firebase + Bluesky AppView + CORS RSS/Atom) ---------- */

export const LIVE_CACHE_KEY = 'murphyland.live.v1';
export const LIVE_CACHE_TTL_MS = 5 * 60_000;

export interface LiveCacheRecord {
  fetchedAt: number;
  items: RawItem[];
  refreshedSources: number;
}

export function loadLiveCache(storage?: SignalStorage | null): LiveCacheRecord | null {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return null;
    const raw = JSON.parse(store.getItem(LIVE_CACHE_KEY) || 'null');
    if (!raw || typeof raw !== 'object' || !Number.isFinite(raw.fetchedAt) || !Array.isArray(raw.items)) return null;
    return { fetchedAt: Number(raw.fetchedAt), items: raw.items, refreshedSources: Number(raw.refreshedSources) || 0 };
  } catch { return null; }
}

export function saveLiveCache(record: LiveCacheRecord, storage?: SignalStorage | null) {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return;
    const trimmed = [...(record.items || [])].sort(newest).slice(0, 250);
    store.setItem(LIVE_CACHE_KEY, JSON.stringify({
      fetchedAt: record.fetchedAt, refreshedSources: record.refreshedSources, items: trimmed
    }));
  } catch {}
}

async function fetchJsonWithTimeout(url: string, fetchImpl: typeof fetch, timeoutMs = 4000): Promise<any> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, { signal: ctrl?.signal, cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(url: string, fetchImpl: typeof fetch, timeoutMs = 3500): Promise<string> {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, { signal: ctrl?.signal, cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const next = items[idx++];
      try { await fn(next); } catch {}
    }
  });
  await Promise.all(workers);
}

const CLIENT_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–',
  hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”'
};

function decodeClientText(raw: string): string {
  let s = String(raw || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  for (let i = 0; i < 3 && s.includes('&'); i++) {
    s = s.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (m, k: string) => {
      if (k[0] !== '#') return Object.hasOwn(CLIENT_ENTITIES, k.toLowerCase()) ? CLIENT_ENTITIES[k.toLowerCase()] : m;
      const n = k[1].toLowerCase() === 'x' ? parseInt(k.slice(2), 16) : Number(k.slice(1));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    });
  }
  return s
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:p|div|br|li|h[1-6]|blockquote)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clipText(text: string, max = 340): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const ws = cut.search(/\s+\S*$/);
  return (ws > 0 ? cut.slice(0, ws) : cut).trimEnd() + '…';
}

function xmlTagContent(block: string, tags: string[]): string {
  for (const tag of tags) {
    const escTag = tag.replace(':', '\\:');
    const m = new RegExp(`<${escTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escTag}>`, 'i').exec(block);
    if (m?.[1]) return m[1];
  }
  return '';
}

function xmlAttr(tagStr: string, name: string): string {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tagStr);
  return m ? decodeClientText(m[1] ?? m[2] ?? '') : '';
}

export function parseLiveRssXml(xmlText: string, source: Source, authorId: string): RawItem[] {
  const xml = String(xmlText || '');
  if (!/<(?:rss|feed|rdf:rdf)\b/i.test(xml.slice(0, 4096))) return [];
  const isAtom = /<feed\b/i.test(xml.slice(0, 4096));
  const blocks = isAtom
    ? [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].map(m => m[1])
    : [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map(m => m[1]);
  const out: RawItem[] = [];
  for (const block of blocks.slice(0, 12)) {
    const title = decodeClientText(xmlTagContent(block, ['title', 'atom:title']));
    let link = '';
    if (isAtom) {
      for (const m of block.matchAll(/<link\b[^>]*>/gi)) {
        const rel = xmlAttr(m[0], 'rel') || 'alternate';
        if (rel === 'alternate') { link = xmlAttr(m[0], 'href'); if (link) break; }
      }
    }
    if (!link) link = decodeClientText(xmlTagContent(block, ['link']));
    let itemUri = '';
    try { itemUri = safeWebUrl(new URL(link, source.uri).href); } catch {}
    const guid = decodeClientText(xmlTagContent(block, ['guid', 'id']));
    if (!itemUri && guid) itemUri = safeWebUrl(guid);
    if (!itemUri || !title) continue;

    const rawDate = decodeClientText(xmlTagContent(block, ['pubDate', 'published', 'updated', 'dc:date']));
    const parsedMs = rawDate ? Date.parse(rawDate) : NaN;
    const publishedAt = Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : null;
    const rawBody = decodeClientText(xmlTagContent(block, ['description', 'summary', 'content:encoded', 'content']));
    const body = rawBody && rawBody !== title ? clipText(rawBody) : '';

    const media: RawItem['media'] = {};
    for (const m of block.matchAll(/<(?:enclosure|media:content|media:thumbnail|itunes:image)\b[^>]*>/gi)) {
      const url = safeWebUrl(xmlAttr(m[0], 'url') || xmlAttr(m[0], 'href'));
      const type = xmlAttr(m[0], 'type');
      if (!url) continue;
      if (!media.audio && (/^audio\//i.test(type) || /\.(?:mp3|m4a|aac|ogg|opus|wav)(?:[?#]|$)/i.test(url))) media.audio = url;
      else if (!media.image && (/^image\//i.test(type) || /^<(?:media:thumbnail|itunes:image)/i.test(m[0]))) media.image = url;
    }
    const dur = decodeClientText(xmlTagContent(block, ['itunes:duration']));
    if (dur) media.duration = dur;
    const comRaw = decodeClientText(xmlTagContent(block, ['slash:comments', 'thr:total']));
    if (/^\d+$/.test(comRaw)) media.engagement = { comments: Number(comRaw) };
    const kind = isPaperFeedUri(source.uri) && (!source.kind || source.kind === 'post')
      ? 'paper'
      : (media.audio && (!source.kind || source.kind === 'post') ? 'podcast' : (source.kind || 'post'));
    out.push({
      id: 'live-' + stableSlugHash(authorId + '\n' + (guid || itemUri)),
      authorId, title, body, itemUri, sourceUri: source.uri, sourceLabel: source.label,
      adapter: isAtom ? 'atom' : (source.adapter || 'rss'), kind, publishedAt, tags: [], media, live: true
    });
  }
  return out;
}

export async function fetchLiveFeeds(
  graph: Graph,
  existingItems: RawItem[],
  { fetchImpl = fetch, maxBskyHop2 = 12, maxRss = 16 }: { fetchImpl?: typeof fetch; maxBskyHop2?: number; maxRss?: number } = {}
): Promise<{ items: RawItem[]; refreshedSources: number; fetchedAt: string }> {
  const existingByKey = new Map<string, string>();
  for (const item of existingItems || []) {
    const canon = canonicalUrl(item.itemUri);
    if (item.authorId && canon) existingByKey.set(item.authorId + '\n' + canon, item.id);
  }
  const adoptId = (item: RawItem): RawItem => {
    const canon = canonicalUrl(item.itemUri);
    const prevId = item.authorId && canon ? existingByKey.get(item.authorId + '\n' + canon) : undefined;
    return prevId ? { ...item, id: prevId } : item;
  };

  const results: RawItem[] = [];
  let refreshedSources = 0;

  // Collect active targets from graph
  let hnTarget: { authorId: string; source: Source } | null = null;
  const bskyHop1: Array<{ authorId: string; handle: string; source: Source }> = [];
  const bskyHop2: Array<{ authorId: string; handle: string; source: Source }> = [];
  const rssTargets: Array<{ authorId: string; source: Source }> = [];
  const seenBsky = new Set<string>();
  const seenRss = new Set<string>();

  for (const p of graph.people.values()) {
    if (p.hop == null || p.muted) continue;
    for (const s of p.sources || []) {
      const uri = safeWebUrl(s.uri);
      if (!uri) continue;
      if (/^https?:\/\/news\.ycombinator\.com\/rss\/?$/i.test(uri) && !hnTarget) {
        hnTarget = { authorId: p.id, source: s };
        continue;
      }
      const bskyMatch = /^https:\/\/bsky\.app\/profile\/([^/?#]+)\/rss\/?$/i.exec(uri);
      if (bskyMatch) {
        const handle = bskyMatch[1].toLowerCase();
        if (!seenBsky.has(handle) && p.hop !== 0) {
          seenBsky.add(handle);
          (p.hop === 1 ? bskyHop1 : bskyHop2).push({ authorId: p.id, handle, source: s });
        }
        continue;
      }
      if (p.hop <= 1 && (s.adapter === 'rss' || s.adapter === 'atom' || s.adapter === 'ourspace')) {
        if (seenRss.has(uri)) continue;
        const host = new URL(uri).hostname.toLowerCase();
        if (/(?:^|\.)(?:youtube\.com|github\.com|letterboxd\.com|myanimelist\.net|scholar\.google\.com|openalex\.org|gwern\.net|substack\.com|bearblog\.dev|oreilly\.com|thoughtforms\.life)$/i.test(host)) continue;
        seenRss.add(uri);
        rssTargets.push({ authorId: p.id, source: s });
      }
    }
  }

  const tasks: Array<() => Promise<void>> = [];

  if (hnTarget) {
    const target = hnTarget;
    tasks.push(async () => {
      const ids = await fetchJsonWithTimeout('https://hacker-news.firebaseio.com/v0/topstories.json', fetchImpl, 4000);
      if (!Array.isArray(ids)) return;
      let got = 0;
      await runPool(ids.slice(0, 14), 6, async id => {
        const d = await fetchJsonWithTimeout(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, fetchImpl, 3500);
        if (!d || d.type !== 'story' || !d.title) return;
        const hnUrl = `https://news.ycombinator.com/item?id=${d.id}`;
        const itemUri = safeWebUrl(d.url) || hnUrl;
        const publishedAt = Number.isFinite(d.time) ? new Date(d.time * 1000).toISOString() : null;
        const engagement: RawItem['media']['engagement'] = {};
        if (Number.isFinite(d.score)) engagement.points = Math.round(d.score);
        if (Number.isFinite(d.descendants)) engagement.comments = Math.round(d.descendants);
        results.push(adoptId({
          id: 'live-' + stableSlugHash(target.authorId + '\n' + hnUrl),
          authorId: target.authorId, title: String(d.title).trim(), body: '', itemUri,
          sourceUri: target.source.uri, sourceLabel: target.source.label || 'Hacker News',
          adapter: 'rss', kind: 'post', publishedAt, tags: [],
          media: { engagement, ...(itemUri !== hnUrl ? { alsoOn: [{ label: 'Hacker News', itemUri: hnUrl }] } : {}) },
          live: true
        }));
        got++;
      });
      if (got > 0) refreshedSources++;
    });
  }

  for (const target of [...bskyHop1, ...bskyHop2.slice(0, maxBskyHop2)]) {
    tasks.push(async () => {
      const url = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=' + encodeURIComponent(target.handle) + '&filter=posts_no_replies&limit=8';
      const data = await fetchJsonWithTimeout(url, fetchImpl, 4000);
      const feed = Array.isArray(data?.feed) ? data.feed : [];
      let got = 0;
      for (const entry of feed) {
        if (entry?.reason) continue; // skip reposts
        const post = entry?.post;
        const rec = post?.record;
        const text = String(rec?.text || '').trim();
        const rkey = /\/app\.bsky\.feed\.post\/([^/?#]+)$/.exec(String(post?.uri || ''))?.[1];
        if (!rkey || !text) continue;
        const itemUri = `https://bsky.app/profile/${target.handle}/post/${rkey}`;
        const publishedAt = rec?.createdAt && Number.isFinite(Date.parse(rec.createdAt)) ? new Date(Date.parse(rec.createdAt)).toISOString() : null;
        const embedType = String(post?.embed?.$type || '');
        const hasExternal = Boolean(embedType.includes('external') || post?.embed?.external?.uri || /https?:\/\/\S+/i.test(text));
        const isQuote = Boolean(embedType.includes('record') && !embedType.includes('external'));
        const image = safeWebUrl(post?.embed?.images?.[0]?.thumb || post?.embed?.external?.thumb || '');
        const media: RawItem['media'] = {
          ...(image ? { image } : {}),
          engagement: {
            likes: Number(post?.likeCount) || 0,
            reposts: Number(post?.repostCount) || 0,
            replies: Number(post?.replyCount) || 0,
            quotes: Number(post?.quoteCount) || 0,
            hasExternal,
            isQuote
          }
        };
        results.push(adoptId({
          id: 'live-' + stableSlugHash(target.authorId + '\n' + itemUri),
          authorId: target.authorId, title: clipText(text, 90), body: clipText(text, 340), itemUri,
          sourceUri: target.source.uri, sourceLabel: target.source.label || 'Bluesky',
          adapter: 'rss', kind: 'post', publishedAt, tags: [], media, live: true
        }));
        got++;
      }
      if (got > 0) refreshedSources++;
    });
  }

  for (const target of rssTargets.slice(0, maxRss)) {
    tasks.push(async () => {
      const xml = await fetchTextWithTimeout(target.source.uri, fetchImpl, 3500);
      const parsed = parseLiveRssXml(xml, target.source, target.authorId);
      if (!parsed.length) return;
      for (const item of parsed) results.push(adoptId(item));
      refreshedSources++;
    });
  }

  await runPool(tasks, 6, fn => fn());
  return { items: results, refreshedSources, fetchedAt: new Date().toISOString() };
}

/* ---------- Private browser signals (localStorage only, never pushed to GitHub) ---------- */

export const SIGNALS_STORAGE_KEY = 'murphyland.signals.v1';
const MAX_SIGNAL_ITEMS = 600;
const MAX_DWELL_SEC = 2700; // cap at 45 min so overnight tabs don't distort read time

type SignalStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function loadUserSignals(storage?: SignalStorage | null): UserSignals {
  const fallback: UserSignals = { enabled: true, items: {} };
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return fallback;
    const raw = JSON.parse(store.getItem(SIGNALS_STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return fallback;
    const items: Record<string, ItemSignal> = {};
    if (raw.items && typeof raw.items === 'object') {
      for (const [id, sig] of Object.entries<any>(raw.items)) {
        if (!sig || typeof sig !== 'object') continue;
        const clean: ItemSignal = {};
        if (Number.isFinite(sig.opens) && sig.opens > 0) clean.opens = Math.min(50, Math.round(sig.opens));
        if (Number.isFinite(sig.dwellSec) && sig.dwellSec > 0) clean.dwellSec = Math.min(MAX_DWELL_SEC, Math.round(sig.dwellSec));
        if (Number.isFinite(sig.impressions) && sig.impressions > 0) clean.impressions = Math.min(50, Math.round(sig.impressions));
        if (Number.isFinite(sig.lastSeenAt)) clean.lastSeenAt = Number(sig.lastSeenAt);
        if (Number.isFinite(sig.lastOpenAt)) clean.lastOpenAt = Number(sig.lastOpenAt);
        if (Array.isArray(sig.features) && sig.features.length) clean.features = sig.features.slice(0, 24).map(String);
        if (Object.keys(clean).length) items[id] = clean;
      }
    }
    return { enabled: raw.enabled !== false, items };
  } catch { return fallback; }
}

export function saveUserSignals(signals: UserSignals, storage?: SignalStorage | null) {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!store) return;
    const entries = Object.entries(signals.items || {});
    if (entries.length > MAX_SIGNAL_ITEMS) {
      entries.sort((a, b) => Math.max(b[1].lastOpenAt ?? 0, b[1].lastSeenAt ?? 0) - Math.max(a[1].lastOpenAt ?? 0, a[1].lastSeenAt ?? 0));
      signals.items = Object.fromEntries(entries.slice(0, MAX_SIGNAL_ITEMS));
    }
    store.setItem(SIGNALS_STORAGE_KEY, JSON.stringify(signals));
  } catch {}
}

export function clearUserSignals(storage?: SignalStorage | null, keepEnabled = true): UserSignals {
  const fresh: UserSignals = { enabled: keepEnabled, items: {} };
  saveUserSignals(fresh, storage);
  return fresh;
}

export function recordItemOpen(signals: UserSignals, itemId: string, features?: string[], now = Date.now()) {
  if (!signals.enabled || !itemId) return;
  const cur = signals.items[itemId] ??= {};
  cur.opens = Math.min(50, (cur.opens ?? 0) + 1);
  cur.lastOpenAt = now;
  cur.lastSeenAt = now;
  if (features?.length && !cur.features?.length) cur.features = features.slice(0, 24);
}

export function recordItemDwell(signals: UserSignals, itemId: string, dwellSec: number, now = Date.now()) {
  if (!signals.enabled || !itemId || !Number.isFinite(dwellSec) || dwellSec < 2) return;
  const cur = signals.items[itemId] ??= {};
  const clamped = Math.min(MAX_DWELL_SEC, Math.round(dwellSec));
  cur.dwellSec = Math.max(cur.dwellSec ?? 0, clamped);
  cur.lastOpenAt = cur.lastOpenAt ?? now;
}

const IMPRESSION_COOLDOWN_MS = 30 * 60_000;

export function recordItemImpression(signals: UserSignals, itemId: string, features?: string[], now = Date.now()): boolean {
  if (!signals.enabled || !itemId) return false;
  const cur = signals.items[itemId] ??= {};
  if (cur.lastSeenAt && now - cur.lastSeenAt < IMPRESSION_COOLDOWN_MS) return false;
  cur.impressions = Math.min(50, (cur.impressions ?? 0) + 1);
  cur.lastSeenAt = now;
  if (features?.length && !cur.features?.length) cur.features = features.slice(0, 24);
  return true;
}

/* ---------- YouTube Takeout subscriptions.csv parser ---------- */

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

const YT_CHANNEL_ID_RE = /^UC[\w-]{20,26}$/;

export function parseYouTubeSubscriptionsCsv(text: string): Array<{ channelId: string; title: string; feedUri: string; siteUrl: string }> {
  const rows = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const seen = new Set<string>();
  const out: Array<{ channelId: string; title: string; feedUri: string; siteUrl: string }> = [];
  for (const row of rows) {
    const cols = parseCsvLine(row);
    if (!cols.length) continue;
    let id = '';
    let title = '';
    for (const c of cols) {
      if (!id && YT_CHANNEL_ID_RE.test(c)) { id = c; continue; }
      const urlMatch = /youtube\.com\/channel\/(UC[\w-]{20,26})/i.exec(c);
      if (!id && urlMatch) { id = urlMatch[1]; continue; }
    }
    if (!id) continue;
    // Standard Google Takeout format: Channel Id, Channel Url, Channel Title
    title = cols.find(c => c && !YT_CHANNEL_ID_RE.test(c) && !/^https?:\/\//i.test(c)) || id;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      channelId: id,
      title,
      feedUri: 'https://www.youtube.com/feeds/videos.xml?channel_id=' + id,
      siteUrl: 'https://www.youtube.com/channel/' + id
    });
  }
  return out;
}

/* ---------- Konami detector & GitHub Contents API admin client ---------- */

export const GITHUB_API_BASE = 'https://api.github.com';
export const ADMIN_STORAGE_KEY = 'ourspace.admin.v1';
export const KONAMI_SEQUENCE = ['arrowup', 'arrowup', 'arrowdown', 'arrowdown', 'arrowleft', 'arrowright', 'arrowleft', 'arrowright', 'b', 'a', 'enter'];

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const PATH_RE = /^[A-Za-z0-9_./-]{1,200}\.json$/;

export function createKonamiDetector(onMatch?: () => void) {
  const recent: string[] = [];
  return function handleKeyEvent(e: any): boolean {
    if (!e || e.ctrlKey || e.metaKey || e.altKey) return false;
    const target = e.target;
    if (target && typeof target === 'object') {
      const tag = String(target.tagName || '').toUpperCase();
      const nonTextInput = tag === 'INPUT' && ['checkbox', 'radio', 'button', 'submit', 'reset'].includes(String(target.type || '').toLowerCase());
      if ((tag === 'INPUT' && !nonTextInput) || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return false;
    }
    const key = String(e.key || '').toLowerCase();
    if (!key) return false;
    recent.push(key);
    if (recent.length > KONAMI_SEQUENCE.length) recent.shift();
    if (recent.length === KONAMI_SEQUENCE.length && KONAMI_SEQUENCE.every((k, i) => recent[i] === k)) {
      recent.length = 0;
      e.preventDefault?.();
      onMatch?.();
      return true;
    }
    return false;
  };
}

export function validateRepoConfig({ owner, repo, branch = 'main', statePath = 'data/state.json' }: { owner?: string; repo?: string; branch?: string; statePath?: string } = {}) {
  const o = String(owner ?? '').trim();
  const r = String(repo ?? '').trim();
  const b = String(branch ?? 'main').trim();
  const p = String(statePath ?? 'data/state.json').trim();
  if (!OWNER_RE.test(o)) throw new Error('Invalid GitHub owner name.');
  if (!REPO_RE.test(r) || r === '.' || r === '..') throw new Error('Invalid GitHub repository name.');
  if (!BRANCH_RE.test(b) || b.startsWith('/') || b.endsWith('/') || b.includes('..') || b.includes('//')) throw new Error('Invalid branch name.');
  if (!PATH_RE.test(p) || p.startsWith('/') || p.includes('..') || p.includes('//')) throw new Error('State file path must be a safe relative .json path.');
  return { owner: o, repo: r, branch: b, statePath: p };
}

export function parseRepoSlug(slug: unknown, fallback = { owner: 'murfalo', repo: 'MurphyLand' }) {
  const s = String(slug ?? '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  if (!s) return { ...fallback };
  const parts = s.split('/');
  if (parts.length !== 2) throw new Error('Repository must be in owner/repo format.');
  return { owner: parts[0], repo: parts[1] };
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(String(text));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function base64ToUtf8(b64: string): string {
  const binary = atob(String(b64 ?? '').replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

function ghHeaders(token: string): Record<string, string> {
  const clean = String(token ?? '').trim();
  if (!clean || /[\r\n\x00-\x1f]/.test(clean)) throw new Error('Enter a valid GitHub Personal Access Token.');
  return { Authorization: 'Bearer ' + clean, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

function mapGitHubError(status: number, fallback?: string): string {
  if (status === 401) return 'GitHub rejected the token (401). Check that it is valid and not expired.';
  if (status === 403) return 'Permission denied by GitHub (403). Ensure the token has Contents: Read and write access on this repository.';
  if (status === 404) return 'Repository or file not found (404). Check owner/repo, branch, and token repository access.';
  if (status === 409) return 'Conflict (409): state.json changed on GitHub since load. Reload or overwrite in Admin mode.';
  if (status === 422) return 'GitHub rejected the commit payload (422).';
  return fallback || `GitHub API error (${status}).`;
}

function canonicalStateKey(raw: any): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '';
  const copy = normalizeState(raw);
  delete copy.tasteEdited;
  copy.tasteText = copy.tasteText.trim();
  return JSON.stringify(canonicalValue(copy));
}

export async function verifyGitHubToken({
  token, owner, repo, branch = 'main', statePath = 'data/state.json', fetchImpl = fetch
}: { token: string; owner?: string; repo?: string; branch?: string; statePath?: string; fetchImpl?: typeof fetch }) {
  const cfg = validateRepoConfig({ owner, repo, branch, statePath });
  const headers = ghHeaders(token);
  const repoUrl = `${GITHUB_API_BASE}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
  let res: Response;
  try { res = await fetchImpl(repoUrl, { headers, cache: 'no-store' }); }
  catch { throw new Error('Could not reach api.github.com. Check your network connection.'); }
  if (!res.ok) throw new Error(mapGitHubError(res.status));
  const data: any = await res.json();
  if (data?.permissions && data.permissions.push === false) {
    throw new Error('This token only has read access. Grant Contents: Read and write on this repository.');
  }
  return { ok: true, fullName: data?.full_name || `${cfg.owner}/${cfg.repo}`, defaultBranch: data?.default_branch || cfg.branch, ...cfg };
}

export async function commitStateToGitHub({
  token, owner, repo, branch = 'main', statePath = 'data/state.json',
  stateObj, expectedBaseState = null, force = false, message = 'Update state from Murphy land', fetchImpl = fetch
}: {
  token: string; owner?: string; repo?: string; branch?: string; statePath?: string;
  stateObj: any; expectedBaseState?: any; force?: boolean; message?: string; fetchImpl?: typeof fetch;
}) {
  const cfg = validateRepoConfig({ owner, repo, branch, statePath });
  if (!stateObj || typeof stateObj !== 'object' || Array.isArray(stateObj)) throw new Error('State payload must be a JSON object.');
  const headers = ghHeaders(token);
  const contentsUrl = `${GITHUB_API_BASE}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodePath(cfg.statePath)}`;
  const repoHtml = `https://github.com/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;

  let sha: string | null = null;
  let remoteObj: any = null;
  let getRes: Response;
  try { getRes = await fetchImpl(`${contentsUrl}?ref=${encodeURIComponent(cfg.branch)}`, { headers, cache: 'no-store' }); }
  catch { throw new Error('Could not reach api.github.com.'); }
  if (getRes.ok) {
    const existing: any = await getRes.json();
    if (typeof existing?.sha === 'string' && existing.sha) sha = existing.sha;
    if (typeof existing?.content === 'string' && existing.content.trim()) {
      try { remoteObj = JSON.parse(base64ToUtf8(existing.content)); } catch {}
    }
  } else if (getRes.status !== 404) throw new Error(mapGitHubError(getRes.status));

  if (remoteObj && !force) {
    const remoteKey = canonicalStateKey(remoteObj);
    const targetKey = canonicalStateKey(stateObj);
    if (remoteKey && remoteKey === targetKey) {
      return { ok: true, alreadySynced: true, sha: '', shortSha: '', commitUrl: repoHtml, actionsUrl: `${repoHtml}/actions` };
    }
    if (expectedBaseState) {
      const baseKey = canonicalStateKey(expectedBaseState);
      if (remoteKey && baseKey && remoteKey !== baseKey) {
        const conflict = Object.assign(
          new Error(`Conflict: ${cfg.statePath} changed on GitHub since this page loaded. Reload to pull latest changes, or overwrite in Admin mode.`),
          { code: 'CONFLICT' }
        );
        throw conflict;
      }
    }
  }

  const serialized = JSON.stringify(stateObj, null, 2) + '\n';
  const cleanMsg = String(message || 'Update state from Murphy land').replace(/[\r\n]+/g, ' ').trim().slice(0, 140) || 'Update state from Murphy land';
  let putRes: Response;
  try {
    putRes = await fetchImpl(contentsUrl, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: cleanMsg, content: utf8ToBase64(serialized), branch: cfg.branch, ...(sha ? { sha } : {}) }),
      cache: 'no-store'
    });
  } catch { throw new Error('Network error while committing to GitHub.'); }
  if (!putRes.ok) {
    const err: any = new Error(mapGitHubError(putRes.status));
    if (putRes.status === 409) err.code = 'CONFLICT';
    throw err;
  }
  const committed: any = await putRes.json();
  const commitSha = String(committed?.commit?.sha || '');
  return {
    ok: true, alreadySynced: false, sha: commitSha, shortSha: commitSha.slice(0, 7),
    commitUrl: commitSha ? `${repoHtml}/commit/${encodeURIComponent(commitSha)}` : repoHtml,
    actionsUrl: `${repoHtml}/actions`
  };
}

interface SimpleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function loadAdminSession({ session = globalThis.sessionStorage, persistent = globalThis.localStorage }: { session?: SimpleStorage; persistent?: SimpleStorage } = {}) {
  for (const [store, remember] of [[session, false], [persistent, true]] as const) {
    try {
      const raw = JSON.parse(store?.getItem(ADMIN_STORAGE_KEY) || 'null');
      if (raw && typeof raw === 'object' && typeof raw.token === 'string' && raw.token.trim()) {
        const token = raw.token.trim();
        const cfg = validateRepoConfig(raw);
        if (cfg.owner.toLowerCase() === 'murfalo' && cfg.repo.toLowerCase() === 'ourspace') {
          cfg.repo = 'MurphyLand';
          try { store?.setItem(ADMIN_STORAGE_KEY, JSON.stringify({ token, ...cfg })); } catch {}
        }
        return { token, remember, ...cfg };
      }
    } catch {}
  }
  return null;
}

export function saveAdminSession(
  sessionData: { token: string; owner?: string; repo?: string; branch?: string; statePath?: string },
  { remember = false, session = globalThis.sessionStorage, persistent = globalThis.localStorage }: { remember?: boolean; session?: SimpleStorage; persistent?: SimpleStorage } = {}
) {
  const cfg = validateRepoConfig(sessionData);
  const token = String(sessionData?.token ?? '').trim();
  if (!token) throw new Error('Missing GitHub token.');
  const payload = JSON.stringify({ token, ...cfg });
  try { session?.removeItem(ADMIN_STORAGE_KEY); } catch {}
  try { persistent?.removeItem(ADMIN_STORAGE_KEY); } catch {}
  try { (remember ? persistent : session)?.setItem(ADMIN_STORAGE_KEY, payload); } catch {}
  return { token, remember, ...cfg };
}

export function clearAdminSession({ session = globalThis.sessionStorage, persistent = globalThis.localStorage }: { session?: SimpleStorage; persistent?: SimpleStorage } = {}) {
  try { session?.removeItem(ADMIN_STORAGE_KEY); } catch {}
  try { persistent?.removeItem(ADMIN_STORAGE_KEY); } catch {}
}

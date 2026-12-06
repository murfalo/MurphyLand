// Murphy land client UI: dual static-JSON + local-server reader, fzf poster picker,
// daily editions, configurable 2nd-degree discovery in Follows, Taste, Notify, and Konami Admin Mode.

import { decodeModel2VecBinary } from './embed.ts';
import {
  buildLuckyPool, clampDiscoveryLimit, countFeedKinds, dedupeItems, DEFAULT_DISCOVERY_PER_FOLLOW, featuresFor,
  matchesKindFilter, MAX_DISCOVERY_PER_FOLLOW, parseDiscoveryLimit, parseTaste, pickLuckyTarget, resolvePersonPageUrl
} from './rank.ts';
import {
  clearAdminSession, clearUserSignals, commitStateToGitHub, createKonamiDetector, createStaticEngine,
  fetchLiveFeeds, LIVE_CACHE_TTL_MS, loadAdminSession, loadLiveCache, loadUserSignals, parseRepoSlug,
  parseYouTubeSubscriptionsCsv, recordItemDwell, recordItemImpression, recordItemOpen, saveAdminSession,
  saveLiveCache, saveUserSignals, statesEqual, validateRepoConfig, verifyGitHubToken
} from './client.ts';

const STORAGE_KEY = 'ourspace.local.v2';
const DRAFT_STORAGE_KEY = 'ourspace.draft.v1';
const PAGE_SIZE = 15;
const DEFAULT_LOGO = './murfalo.webp';
const GITHUB_URL = 'https://github.com/murfalo/MurphyLand';
const DEFAULT_REPO = { owner: 'murfalo', repo: 'MurphyLand', branch: 'main', statePath: 'data/state.json' };
const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i;
const SAFE_REL_RE = /^(?:\.\/|\/)(?![\\/])[^\s<>"'`\\]+$/;

export const KINDS: ReadonlyArray<[string, string]> = [
  ['all', 'All'], ['post', 'Posts'], ['paper', 'Papers'], ['video', 'Videos'], ['podcast', 'Podcasts']
];
const KIND_LABEL: Record<string, string> = {
  ...Object.fromEntries(KINDS),
  music: 'Music', book: 'Books', film: 'Films', anime: 'Anime', code: 'Code'
};
const VALID_KINDS = new Set(KINDS.map(([k]) => k).filter(k => k !== 'all'));

const HTML_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, c => HTML_MAP[c]);

export function safeUrl(v: unknown, allowDataImage = false): string {
  const s = String(v ?? '').trim();
  if (!s || /[\x00-\x1f\x7f]/.test(s)) return '#';
  if (allowDataImage && DATA_IMAGE_RE.test(s)) return s;
  if (SAFE_REL_RE.test(s)) {
    const segs = s.split(/[/?#]/);
    if (!segs.some(seg => seg === '..' || /^%2e%2e$/i.test(seg) || /^%2e\.$/i.test(seg) || /^\.%2e$/i.test(seg))) return s;
    return '#';
  }
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password ? u.href : '#';
  } catch { return '#'; }
}

function truncateLabel(text: string, maxLen: number): string {
  const chars = Array.from(String(text));
  if (chars.length <= maxLen) return String(text);
  return chars.slice(0, Math.max(1, maxLen - 1)).join('').replace(/[/?&#=._-]+$/, '') + '…';
}

export function formatUriLabel(uri: unknown, maxLen = 36): string {
  const safe = safeUrl(uri);
  if (safe === '#') return '';
  let parsed: URL;
  try { parsed = new URL(safe); } catch { return ''; }
  const host = parsed.hostname;
  const bareHost = host.replace(/^www\./i, '');

  if (/^api\.openalex\.org$/i.test(host) && /^\/works\/?$/i.test(parsed.pathname)) {
    const id = /author\.id:(A\d+)/i.exec(parsed.searchParams.get('filter') ?? '')?.[1];
    if (id) return truncateLabel(`openalex.org/${id}`, maxLen);
  }
  if (/^(?:www\.|m\.)?youtube\.com$/i.test(host) && /^\/feeds\/videos\.xml$/i.test(parsed.pathname)) {
    const cid = parsed.searchParams.get('channel_id');
    if (cid) return truncateLabel(`youtube.com/channel/${cid.length > 10 ? cid.slice(0, 10) + '…' : cid}`, maxLen);
  }
  if (/^scholar\.google\.com$/i.test(host) && parsed.pathname === '/citations') {
    const user = parsed.searchParams.get('user');
    if (user) return truncateLabel(`scholar.google.com/user/${user}`, maxLen);
  }
  if (/^(?:www\.)?omnycontent\.com$/i.test(host) && /\/podcast\.rss$/i.test(parsed.pathname)) {
    return 'omnycontent.com/podcast.rss';
  }

  const raw = safe.replace(/^https?:\/\//i, '').replace(/^([^/?#]+)\/$/, '$1');
  if (raw.length <= maxLen) return raw;

  if (/^(?:www\.|m\.)?youtube\.com$/i.test(host) && parsed.pathname === '/watch') {
    const vid = parsed.searchParams.get('v');
    if (vid) return truncateLabel(`youtube.com/watch?v=${vid}`, maxLen);
  }
  if (/^bsky\.app$/i.test(host)) {
    const prof = /^\/profile\/([^/]+)(?:\/rss\/?)?$/i.exec(parsed.pathname);
    if (prof) return truncateLabel(`bsky.app/@${prof[1].replace(/\.bsky\.social$/i, '')}`, maxLen);
    const post = /^\/profile\/([^/]+)\/post\/([^/]+)/i.exec(parsed.pathname);
    if (post) return truncateLabel(`bsky.app/@${post[1].replace(/\.bsky\.social$/i, '')}/post/${post[2]}`, maxLen);
  }

  const path = parsed.pathname === '/' ? '' : parsed.pathname;
  const compact = bareHost + path;
  if (parsed.search) {
    const withQuery = (path ? compact : bareHost + '/') + parsed.search;
    if (withQuery.length <= maxLen) return withQuery;
    if (path && compact.length <= maxLen) return compact;
    if (!path) return truncateLabel(withQuery, maxLen);
  }
  return truncateLabel(compact, maxLen);
}

const CLOSING_PAIRS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

export function formatInlineText(text: unknown, { linkify = false, maxLen = 34 } = {}): string {
  const s = String(text ?? '');
  if (!s) return '';
  let out = '';
  let last = 0;
  for (const m of s.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    const start = m.index!;
    let raw = m[0];
    let trail = '';
    while (raw.length > 8) {
      const ch = raw.slice(-1);
      if (/[.,;:!?]/.test(ch)) { trail = ch + trail; raw = raw.slice(0, -1); }
      else if (CLOSING_PAIRS[ch]) {
        const open = CLOSING_PAIRS[ch];
        if (raw.split(ch).length - 1 > raw.split(open).length - 1) { trail = ch + trail; raw = raw.slice(0, -1); }
        else break;
      } else break;
    }
    out += esc(s.slice(last, start));
    const truncatedInFeed = raw.endsWith('…') || raw.endsWith('...');
    const probe = truncatedInFeed ? raw.replace(/(?:…|\.\.\.)+$/, '') : raw;
    const safe = safeUrl(probe);
    if (safe !== '#') {
      const label = formatUriLabel(safe, maxLen) || raw;
      const shown = truncatedInFeed && !label.endsWith('…') ? truncateLabel(label + '…', maxLen) : label;
      out += linkify && !truncatedInFeed
        ? `<a class="body-link" href="${esc(safe)}" target="_blank" rel="noopener noreferrer" title="${esc(safe)}">${esc(shown)}</a>`
        : esc(shown);
    } else out += esc(raw);
    out += esc(trail);
    last = start + m[0].length;
  }
  return out + esc(s.slice(last));
}

/* ---------- Feeling Lucky & Theme ---------- */

export function personPageUrl(person: any): string {
  return resolvePersonPageUrl(person);
}

export { buildLuckyPool, pickLuckyTarget };

export function pickLuckyConnection(people: any[], { excludeId = '', random = Math.random } = {}) {
  const candidates = (Array.isArray(people) ? people : [])
    .filter(p => (p?.hop === 1 || p?.hop === 2) && !p.muted)
    .map(person => ({ person, url: personPageUrl(person) }))
    .filter(entry => entry.url);
  if (!candidates.length) return null;
  const pool = candidates.length > 1 && excludeId ? candidates.filter(c => c.person.id !== excludeId) : candidates;
  return pool[Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)))];
}

export function resolveTheme(pref: string, systemDark: boolean): 'light' | 'dark' {
  if (pref === 'dark' || pref === 'light') return pref;
  return systemDark ? 'dark' : 'light';
}

export function nextTheme(pref: string, systemDark: boolean): 'system' | 'light' | 'dark' {
  const target = resolveTheme(pref, systemDark) === 'dark' ? 'light' : 'dark';
  return target === (systemDark ? 'dark' : 'light') ? 'system' : target;
}

/* ---------- fzf-style fuzzy matching ---------- */

function fuzzyToken(token: string, target: string) {
  const q = token.toLowerCase();
  const s = String(target ?? '');
  const sl = s.toLowerCase();
  const m = q.length, n = sl.length;
  if (!m) return { score: 0, indices: [] as number[] };
  if (m > n) return null;
  let probe = 0;
  for (let j = 0; j < n && probe < m; j++) if (sl[j] === q[probe]) probe++;
  if (probe < m) return null;

  const NEG = -1e9;
  const dp = Array.from({ length: m }, () => new Float64Array(n).fill(NEG));
  const prev = Array.from({ length: m }, () => new Int32Array(n).fill(-1));
  const isBoundary = (j: number) => {
    if (j === 0) return true;
    const before = s[j - 1], cur = s[j];
    return /[\s._\-/@(]/.test(before) || (before >= 'a' && before <= 'z' && cur >= 'A' && cur <= 'Z');
  };

  for (let i = 0; i < m; i++) {
    for (let j = i; j < n; j++) {
      if (sl[j] !== q[i]) continue;
      const base = (isBoundary(j) ? 12 : 0) + (j === 0 ? 8 : 0) - j * 0.05;
      if (i === 0) dp[0][j] = base;
      else {
        let best = NEG, bestK = -1;
        for (let k = i - 1; k < j; k++) {
          if (dp[i - 1][k] <= NEG / 2) continue;
          const cand = dp[i - 1][k] + (k === j - 1 ? 10 : -(j - k - 1)) + base;
          if (cand > best) { best = cand; bestK = k; }
        }
        if (bestK >= 0) { dp[i][j] = best; prev[i][j] = bestK; }
      }
    }
  }

  let bestEnd = -1, bestScore = NEG;
  for (let j = m - 1; j < n; j++) if (dp[m - 1][j] > bestScore) { bestScore = dp[m - 1][j]; bestEnd = j; }
  if (bestEnd < 0) return null;
  const indices = new Array<number>(m);
  for (let i = m - 1, cur = bestEnd; i >= 0; i--) { indices[i] = cur; cur = prev[i][cur]; }
  return { score: bestScore - n * 0.02, indices };
}

export function fuzzyScore(query: string, target: string) {
  const trimmed = String(query ?? '').trim();
  const s = String(target ?? '');
  if (!trimmed) return { score: 0, indices: [] as number[] };
  let total = 0;
  const hit = new Set<number>();
  for (const tok of trimmed.split(/\s+/).filter(Boolean)) {
    const res = fuzzyToken(tok, s);
    if (!res) return null;
    total += res.score;
    for (const idx of res.indices) hit.add(idx);
  }
  const lowS = s.toLowerCase(), lowQ = trimmed.toLowerCase();
  if (lowS.startsWith(lowQ)) total += 35;
  else if (lowS.includes(lowQ)) total += 20;
  return { score: total, indices: [...hit].sort((a, b) => a - b) };
}

export function highlightFuzzy(text: string, indices: number[] = []): string {
  const s = String(text ?? '');
  if (!indices.length) return esc(s);
  const set = new Set(indices);
  let out = '', inMark = false;
  for (let i = 0; i < s.length; i++) {
    const on = set.has(i);
    if (on && !inMark) { out += '<mark>'; inMark = true; }
    else if (!on && inMark) { out += '</mark>'; inMark = false; }
    out += esc(s[i]);
  }
  return inMark ? out + '</mark>' : out;
}

export function filterPostersFzf(query: string, people: any[], { displayName = 'You' } = {}) {
  const list = Array.isArray(people) ? people : [];
  const me = list.filter(p => p.hop === 0);
  const first = list.filter(p => p.hop === 1 && !p.muted).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const second = list.filter(p => p.hop === 2 && !p.muted).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const all = [
    { value: '', text: 'All posters', note: '', handle: '', hop: -1 },
    ...me.map(p => ({ value: p.id, text: displayName, note: 'Mine', handle: p.handle || '', hop: 0 })),
    ...first.map(p => ({ value: p.id, text: p.name || p.handle || p.id, note: '1st', handle: p.handle || '', hop: 1 })),
    ...second.map(p => ({ value: p.id, text: p.name || p.handle || p.id, note: '2nd', handle: p.handle || '', hop: 2 }))
  ];
  const q = String(query ?? '').trim();
  if (!q) return all.map(o => ({ ...o, indices: [] as number[], noteIndices: [] as number[] }));
  const ranked: any[] = [];
  for (const opt of all) {
    const nameHit = fuzzyScore(q, opt.text);
    const handleHit = opt.handle ? fuzzyScore(q, opt.handle) : null;
    if (!nameHit && !handleHit) continue;
    const useHandleNote = !nameHit && Boolean(handleHit);
    ranked.push({
      ...opt,
      score: nameHit ? nameHit.score + 12 : handleHit!.score - 4,
      indices: nameHit ? nameHit.indices : [],
      note: useHandleNote ? opt.handle : opt.note,
      noteIndices: useHandleNote ? handleHit!.indices : []
    });
  }
  ranked.sort((a, b) => b.score - a.score || a.hop - b.hop || a.text.localeCompare(b.text));
  return ranked;
}

/* ---------- Dates & formatting ---------- */

const dateLong = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const dateShort = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const dateMed = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const dateFull = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });

export function localDateKey(ts: number | Date = Date.now()): string {
  const d = ts instanceof Date ? ts : new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatEditionDate(dateStr: string, style: 'long' | 'med' = 'long'): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr ?? ''));
  if (!m) return dateLong.format(new Date());
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return style === 'med' ? dateMed.format(d) : dateLong.format(d);
}

export function editionTimeline(dates: unknown, fallbackDate = ''): string[] {
  const valid = [...new Set((Array.isArray(dates) ? dates : []).filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
  if (valid.length) return valid;
  return /^\d{4}-\d{2}-\d{2}$/.test(fallbackDate) ? [fallbackDate] : [];
}

export function timeAgo(iso: string | null | undefined): string {
  const t = Date.parse(iso ?? '');
  if (!Number.isFinite(t)) return '';
  const s = Math.round((Date.now() - t) / 1000);
  if (s >= 0 && s < 60) return 'just now';
  if (s >= 0 && s < 3600) return Math.max(1, Math.round(s / 60)) + 'm';
  if (s >= 0 && s < 86400) return Math.round(s / 3600) + 'h';
  if (s >= 0 && s < 7 * 86400) return Math.round(s / 86400) + 'd';
  const d = new Date(t);
  return dateShort.format(d) + (d.getFullYear() === new Date().getFullYear() ? '' : ', ' + d.getFullYear());
}

const signed = (n: unknown) => { const x = Number(n) || 0; return (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x).toFixed(2); };

export function formatDurationLabel(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  let secs = NaN;
  if (/^\d+$/.test(s)) secs = Number(s);
  else {
    const colon = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(s);
    if (colon) secs = (Number(colon[1] || 0) * 3600) + (Number(colon[2]) * 60) + Number(colon[3]);
    else {
      const iso = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i.exec(s);
      if (iso && (iso[1] || iso[2] || iso[3])) secs = (Number(iso[1] || 0) * 3600) + (Number(iso[2] || 0) * 60) + Number(iso[3] || 0);
    }
  }
  if (!Number.isFinite(secs) || secs <= 0) return '';
  const totalMin = Math.round(secs / 60);
  if (totalMin < 1) return Math.round(secs) + 's';
  if (totalMin < 60) return totalMin + 'm';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export function formatCount(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  if (n < 1_000_000) return Math.round(n / 1000) + 'k';
  return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
}
const initials = (name: unknown) => {
  const w = String(name ?? '').replace(/^@/, '').trim().split(/[\s._-]+/).filter(Boolean);
  return (w.length > 1 ? w[0][0] + w[1][0] : (w[0] || '?').slice(0, 2)).toUpperCase();
};

/* ---------- Local storage & client XML fallback ---------- */

function defaultLocal() {
  return {
    notifications: { channel: 'browser', browserEnabled: false, agentCadence: 'daily', feedUrl: '' },
    prefs: { mode: 'edition', compact: true, sort: 'curated', hop: 'all', kind: 'all', author: '', theme: 'system' },
    cache: null as any
  };
}

function sanitizeNotifications(raw: any, fallback: ReturnType<typeof defaultLocal>['notifications']) {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  return {
    channel: raw.channel === 'agent' ? 'agent' : 'browser',
    browserEnabled: typeof raw.browserEnabled === 'boolean' ? raw.browserEnabled : Boolean(raw.channel === 'browser' && raw.frequency && raw.frequency !== 'off'),
    agentCadence: raw.agentCadence === 'weekly' || raw.frequency === 'weekly' ? 'weekly' : 'daily',
    feedUrl: typeof raw.feedUrl === 'string' ? raw.feedUrl.trim() : fallback.feedUrl
  };
}

function loadLocal() {
  const base = defaultLocal();
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return base;
    const rawPrefs = raw.prefs && typeof raw.prefs === 'object' ? raw.prefs : {};
    return {
      notifications: sanitizeNotifications(raw.notifications, base.notifications),
      prefs: { ...base.prefs, ...rawPrefs, theme: ['system', 'light', 'dark'].includes(rawPrefs.theme) ? rawPrefs.theme : 'system' },
      cache: raw.cache && typeof raw.cache === 'object' ? raw.cache : null
    };
  } catch { return base; }
}

function saveLocal(local: ReturnType<typeof defaultLocal>) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(local)); }
  catch { try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...local, cache: null })); } catch {} }
}

function loadDraftStorage() {
  try { const raw = JSON.parse(localStorage.getItem(DRAFT_STORAGE_KEY) || 'null'); return raw && typeof raw === 'object' ? raw : null; }
  catch { return null; }
}

function saveDraftStorage(record: any) {
  try { if (!record) localStorage.removeItem(DRAFT_STORAGE_KEY); else localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(record)); }
  catch {}
}

const xmlEsc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function buildClientOurSpaceXml({ name = 'MurphyLand', siteUrl = '', feedUri = '', tasteText = '', following = [] as string[], items = [] as any[] } = {}): string {
  const safeLink = safeUrl(siteUrl || feedUri) !== '#' ? safeUrl(siteUrl || feedUri) : 'https://example.com/';
  const followXml = [...new Set(following.filter(u => safeUrl(u) !== '#'))].map(u => `    <ourspace:following>${xmlEsc(u)}</ourspace:following>`).join('\n');
  const tasteXml = tasteText ? `    <ourspace:taste>${xmlEsc(tasteText)}</ourspace:taste>` : '';
  const itemXml = items.slice(0, 30).map(i => [
    '    <item>',
    `      <title>${xmlEsc(i.title)}</title>`,
    `      <link>${xmlEsc(safeUrl(i.itemUri) !== '#' ? safeUrl(i.itemUri) : safeLink)}</link>`,
    i.publishedAt ? `      <pubDate>${xmlEsc(new Date(i.publishedAt).toUTCString())}</pubDate>` : '',
    i.body ? `      <description>${xmlEsc(i.body)}</description>` : '',
    i.sourceLabel ? `      <category>${xmlEsc(i.sourceLabel)}</category>` : '',
    '    </item>'
  ].filter(Boolean).join('\n')).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<rss version="2.0" xmlns:ourspace="${GITHUB_URL}">`,
    '  <channel>',
    `    <title>${xmlEsc(name)}</title>`,
    `    <link>${xmlEsc(safeLink)}</link>`,
    `    <description>${xmlEsc(name + ' OurSpace feed')}</description>`,
    tasteXml, followXml, itemXml, '  </channel>', '</rss>', ''
  ].filter(line => line !== '').join('\n');
}

/* ---------- Entry & Why rendering ---------- */

export function renderAvatarMarkup(person: any, { meId = '', localLogo = '', displayName = 'You', brokenImages = new Set<string>() } = {}, sizeClass = ''): string {
  const isMe = (meId && person?.id === meId) || person?.hop === 0;
  const src = safeUrl(isMe ? localLogo : person?.avatar, true);
  const name = isMe ? displayName : (person?.name || person?.handle || '?');
  const color = /^#[0-9a-f]{3,8}$/i.test(person?.color || '') ? person.color : '#476b91';
  const hasImg = src !== '#' && !brokenImages.has(src);
  return `<span class="avatar ${sizeClass}" style="--av:${color}" aria-hidden="true">${
    hasImg
      ? `<img src="${esc(src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-fb="avatar" data-name="${esc(name)}">`
      : `<span>${esc(initials(name))}</span>`
  }</span>`;
}

function resolveItemHop(item: any, { meId = '', peopleById = new Map<string, any>() } = {}) {
  const author = item?.author || {};
  const person = (author.id && peopleById.get(author.id)) || null;
  const rawHop = item?.blame?.hop ?? person?.hop ?? author?.hop;
  const isMe = Boolean((meId && author.id === meId) || rawHop === 0);
  return { isMe, hop: isMe ? 0 : rawHop, person };
}

export function renderWhyHtml(item: any, { meId = '', displayName = 'You', peopleById = new Map<string, any>() } = {}): string {
  const blame = item?.blame || {};
  const factors = Array.isArray(blame.factors) ? blame.factors : [];
  const path = Array.isArray(blame.path) ? blame.path.filter((n: any) => n && typeof n === 'object') : [];
  const author = item?.author || {};
  const { hop: resolvedHop, person: graphPerson } = resolveItemHop(item, { meId, peopleById });
  const person = graphPerson || author;
  const hop = resolvedHop ?? 2;
  const isFollowed = typeof author.followed === 'boolean' ? author.followed : Boolean(person.followed);
  const authorName = author.name || author.handle || 'author';

  let lastPathFeedHref = '#';
  const pathHtml = path.length
    ? `<ol class="why-chain" aria-label="Provenance path">${path.map((node: any, idx: number) => {
        const nodeName = Boolean(node?.id && meId && node.id === meId)
          ? (displayName || node?.name || node?.id || 'Unknown')
          : (node?.name || node?.id || 'Unknown');
        const feedHref = safeUrl(node?.feedUri);
        if (idx === path.length - 1) lastPathFeedHref = feedHref;
        const label = feedHref !== '#'
          ? `<a class="why-node-link" href="${esc(feedHref)}" target="_blank" rel="noopener noreferrer" title="${esc(feedHref)}">${esc(nodeName)}</a>`
          : `<span class="why-node-name">${esc(nodeName)}</span>`;
        return `<li class="why-step">${idx > 0 ? '<span class="why-arrow" aria-hidden="true">→</span> ' : ''}${label}</li>`;
      }).join(' ')}</ol>`
    : '';

  const sourceFeedHref = [blame.sourceFeedUri, item?.sourceUri].map(u => safeUrl(u)).find(u => u !== '#') || '#';
  const sourceFeedLabel = sourceFeedHref !== '#' ? formatUriLabel(sourceFeedHref) : '';
  const sourceFeedHtml = sourceFeedHref !== '#' && sourceFeedLabel && sourceFeedHref !== lastPathFeedHref
    ? `<p class="why-source"><span class="why-source-lbl">Source feed:</span><a class="why-uri" href="${esc(sourceFeedHref)}" target="_blank" rel="noopener noreferrer" title="${esc(sourceFeedHref)}">${esc(sourceFeedLabel)}</a></p>`
    : '';

  const actionBtns: string[] = [];
  if (hop !== 0 && author.id) {
    if (person.muted) {
      actionBtns.push(`<button type="button" class="why-act" data-act="unmute" data-pid="${esc(author.id)}">Unmute ${esc(authorName)}</button>`);
    } else {
      actionBtns.push(isFollowed
        ? `<button type="button" class="why-act" data-act="unfollow" data-pid="${esc(author.id)}">Unfollow ${esc(authorName)}</button>`
        : `<button type="button" class="why-act is-primary" data-act="follow" data-pid="${esc(author.id)}">Follow ${esc(authorName)}</button>`);
      if (hop === 2 && blame.intermediaryId && blame.intermediaryId !== author.id && blame.intermediaryId !== meId) {
        const intermediary = peopleById.get(blame.intermediaryId);
        if (intermediary?.followed && !intermediary.muted) {
          const interName = intermediary.name || path.find((n: any) => n?.id === blame.intermediaryId)?.name || blame.intermediaryId;
          actionBtns.push(`<button type="button" class="why-act" data-act="unfollow" data-pid="${esc(intermediary.id)}">Unfollow ${esc(interName)}</button>`);
        }
      }
      actionBtns.push(`<button type="button" class="why-act is-danger" data-act="mute" data-pid="${esc(author.id)}" title="Mute ${esc(authorName)}" aria-label="Mute ${esc(authorName)}">Mute</button>`);
    }
  }

  return `
      <div class="why-panel">
        ${pathHtml}
        ${blame.summary ? `<p class="why-summary">${esc(blame.summary)}</p>` : ''}
        ${sourceFeedHtml}
        ${factors.length ? `<ul class="why-factors">${factors.map((f: any) =>
          `<li><span>${esc(f.label)}</span><span class="why-delta ${f.delta > 0 ? 'is-pos' : f.delta < 0 ? 'is-neg' : ''}">${esc(signed(f.delta))}</span></li>`
        ).join('')}</ul>` : ''}
        ${actionBtns.length ? `<div class="why-actions">${actionBtns.join('<span class="meta-sep" aria-hidden="true">·</span>')}</div>` : ''}
      </div>`;
}

const ARROW_UP = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 12.5V3.5M4 7.5 8 3.5l4 4"/></svg>';
const ARROW_DOWN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.5v9M4 8.5l4 4 4-4"/></svg>';

const SPINNER_SPOKES = Array.from({ length: 12 }, (_, i) =>
  `<rect x="12.9" y="2.2" width="2.2" height="5.4" rx="1.1" transform="rotate(${i * 30} 14 14)" style="--spoke:${i}"/>`
).join('');

export function renderFeedSpinner({ label = 'Loading more posts', active = true, gradId = 'igSpinGrad' } = {}): string {
  const id = esc(gradId);
  return `<div class="feed-loader${active ? ' is-active' : ''}" role="status" aria-live="polite" aria-label="${esc(label)}"><svg class="ig-spinner" viewBox="0 0 28 28" aria-hidden="true"><defs><linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="2" y1="2" x2="26" y2="26"><stop offset="0%" class="ig-stop-a"/><stop offset="55%" class="ig-stop-b"/><stop offset="100%" class="ig-stop-c"/></linearGradient></defs><g fill="url(#${id})">${SPINNER_SPOKES}</g></svg><span class="sr-only">${esc(label)}</span></div>`;
}

export function renderItemHtml(item: any, _index = 0, {
  meId = '', localLogo = '', displayName = 'You', peopleById = new Map<string, any>(),
  openWhy = false, brokenImages = new Set<string>(), enterIndex = -1
} = {}): string {
  const author = item?.author || {};
  const { isMe, hop } = resolveItemHop(item, { meId, peopleById });
  const authorLabel = isMe ? (displayName || author.name || author.handle || 'You') : (author.name || author.handle || 'Unknown');
  const href = safeUrl(item?.itemUri);
  const imgUrl = safeUrl(item?.media?.image);
  const hasImg = imgUrl !== '#' && !brokenImages.has(imgUrl);
  const when = timeAgo(item?.publishedAt);
  const parsedTime = Date.parse(item?.publishedAt);
  const fullDate = Number.isFinite(parsedTime) ? dateFull.format(new Date(parsedTime)) : '';
  const kindLabel = KIND_LABEL[item?.kind] || item?.kind || '';
  const venue = item?.media?.venue || '';
  const rating = item?.media?.rating || '';
  const durationLabel = formatDurationLabel(item?.media?.duration);
  const audioUrl = safeUrl(item?.media?.audio);
  const hasAudio = audioUrl !== '#' && /^https?:\/\//i.test(audioUrl);
  const titleText = String(item?.title ?? '');
  const body = item?.body && item.body.trim() !== titleText.trim() ? item.body.trim() : '';
  const also = Array.isArray(item?.media?.alsoOn) ? item.media.alsoOn.filter((l: any) => safeUrl(l.itemUri) !== '#') : [];

  const originHref = [item?.sourceUri, item?.blame?.sourceFeedUri].map(u => safeUrl(u)).find(u => u !== '#') || '#';
  const originLabel = originHref !== '#' ? formatUriLabel(originHref) : '';
  const originHtml = originHref !== '#' && originLabel
    ? `<a class="entry-origin" href="${esc(originHref)}" target="_blank" rel="noopener noreferrer" title="${esc(originHref)}">${esc(originLabel)}</a>`
    : '';

  const avatarHtml = renderAvatarMarkup({ ...author, hop }, { meId, localLogo, displayName, brokenImages }, 'av-sm');
  const showSourceLabel = item?.sourceLabel && item.sourceLabel.trim().toLowerCase() !== authorLabel.trim().toLowerCase();
  const metaParts = [
    `<button type="button" class="byline-author" data-act="poster" data-pid="${esc(author.id)}">${avatarHtml}<span class="byline-name">${esc(authorLabel)}</span></button>`,
    showSourceLabel ? `<span class="meta-item meta-source"><span class="meta-sep">·</span><span class="meta-source-txt">${esc(item.sourceLabel)}</span></span>` : '',
    when ? `<span class="meta-item meta-time"><span class="meta-sep">·</span><time datetime="${esc(item.publishedAt || '')}" title="${esc(fullDate)}">${esc(when)}</time></span>` : '',
    originHtml ? `<span class="meta-item meta-origin"><span class="meta-sep">·</span>${originHtml}</span>` : ''
  ].filter(Boolean).join('');

  const hopMeta = hop === 0
    ? { label: 'Mine', title: 'From your own feed' }
    : hop === 1
      ? { label: '1st', title: 'Direct follow (1st degree)' }
      : hop === 2
        ? { label: '2nd', title: '2nd-degree connection' }
        : null;
  const tagParts = [
    rating ? `<span class="meta-rating">${esc(rating)}</span>` : '',
    durationLabel ? `<span class="meta-dur">${esc(durationLabel)}</span>` : '',
    kindLabel && kindLabel !== 'Posts' ? `<span class="meta-kind">${esc(kindLabel)}</span>` : '',
    hopMeta ? `<span class="meta-hop meta-hop-${hop}" title="${hopMeta.title}">${hopMeta.label}</span>` : ''
  ].filter(Boolean).join('');

  const eng = item?.media?.engagement || {};
  const hnLink = also.find((l: any) => /^https?:\/\/news\.ycombinator\.com\/item\?id=/i.test(safeUrl(l.itemUri)));
  const statsParts: string[] = [];
  const points = Number(eng.points);
  const views = Number(eng.views);
  const likes = Number(eng.likes);
  const comments = Number(eng.comments);
  const replies = Number(eng.replies);
  const citations = Number(eng.citations);
  if (Number.isFinite(points) && points > 0) statsParts.push(`${formatCount(points)} ${points === 1 ? 'pt' : 'pts'}`);
  if (Number.isFinite(views) && views > 0) statsParts.push(`${formatCount(views)} views`);
  if (Number.isFinite(likes) && likes > 0 && !(Number.isFinite(points) && points > 0)) {
    statsParts.push(`${formatCount(likes)} ${likes === 1 ? 'like' : 'likes'}`);
  }
  let consumedHnLink = false;
  if (Number.isFinite(comments) && comments > 0) {
    const lbl = `${formatCount(comments)} ${comments === 1 ? 'comment' : 'comments'}`;
    if (hnLink) {
      statsParts.push(`<a class="stat-link" href="${esc(safeUrl(hnLink.itemUri))}" target="_blank" rel="noopener noreferrer">${lbl} ↗</a>`);
      consumedHnLink = true;
    } else {
      statsParts.push(lbl);
    }
  } else if (Number.isFinite(replies) && replies > 0) {
    statsParts.push(`${formatCount(replies)} ${replies === 1 ? 'reply' : 'replies'}`);
  }
  if (Number.isFinite(citations) && citations > 0) statsParts.push(`${formatCount(citations)} cited`);
  const statsHtml = statsParts.length ? `<span class="entry-stats">${statsParts.join(' · ')}</span>` : '';

  const remainingAlso = consumedHnLink ? also.filter((l: any) => l !== hnLink) : also;
  const alsoHtml = remainingAlso.length
    ? `<span class="also-links">${remainingAlso.map((l: any) => {
        const u = safeUrl(l.itemUri);
        const isHn = /^https?:\/\/news\.ycombinator\.com\/item\?id=/i.test(u);
        const isCom = isHn || /^comments$/i.test(String(l.label || '').trim());
        return `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(isHn ? 'HN comments' : isCom ? 'Comments' : `Also on ${l.label || 'source'}`)} ↗</a>`;
      }).join(' ')}</span>`
    : '';

  const formattedTitle = formatInlineText(titleText, { linkify: false, maxLen: 34 });
  const formattedBody = body ? formatInlineText(body, { linkify: true, maxLen: 34 }) : '';
  const thumbInner = `<img src="${esc(imgUrl)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-fb="media">`;
  const thumbHtml = hasImg
    ? (href !== '#' ? `<a class="entry-thumb" href="${esc(href)}" target="_blank" rel="noopener noreferrer" tabindex="-1">${thumbInner}</a>` : `<span class="entry-thumb">${thumbInner}</span>`)
    : '';

  const enterClass = enterIndex >= 0 ? ' is-entering' : '';
  const enterStyle = enterIndex >= 0 ? ` style="--enter-i:${Math.min(enterIndex, 6)}"` : '';
  return `
      <article class="entry${hasImg ? ' has-img' : ''}${enterClass}"${enterStyle} data-id="${esc(item?.id)}">
        <header class="entry-head">
          <div class="entry-meta">${metaParts}</div>
          ${tagParts ? `<div class="entry-tags">${tagParts}</div>` : ''}
        </header>
        <div class="entry-main">
          <div class="entry-copy">
            <h3 class="entry-title">${href !== '#' ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${formattedTitle}</a>` : formattedTitle}</h3>
            ${venue ? `<p class="entry-venue">${esc(venue)}</p>` : ''}
            ${formattedBody ? `<p class="entry-body">${formattedBody}</p>` : ''}
            ${hasAudio ? `<div class="entry-audio"><audio controls preload="none" src="${esc(audioUrl)}"></audio></div>` : ''}
          </div>
          ${thumbHtml}
        </div>
        <div class="entry-foot">
          <div class="entry-votes">
            <div class="vote-pair" role="group" aria-label="Vote">
              <button type="button" class="vote-btn${item?.vote === 1 ? ' is-up' : ''}" data-act="vote" data-v="1" aria-pressed="${item?.vote === 1}" aria-label="Upvote" title="More like this">${ARROW_UP}</button>
              <button type="button" class="vote-btn${item?.vote === -1 ? ' is-down' : ''}" data-act="vote" data-v="-1" aria-pressed="${item?.vote === -1}" aria-label="Downvote" title="Less like this">${ARROW_DOWN}</button>
            </div>
            <button type="button" class="why-btn${openWhy ? ' is-open' : ''}" data-act="why" aria-expanded="${openWhy}" aria-label="Score breakdown: ${esc(signed(item?.score))}" title="Score breakdown"><span>${esc(signed(item?.score))}</span><svg class="why-chev" viewBox="0 0 12 8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 1.5 6 6l4.5-4.5"/></svg></button>
          </div>
          ${(statsHtml || alsoHtml) ? `<div class="entry-links">${statsHtml}${alsoHtml}</div>` : ''}
        </div>
        ${openWhy ? renderWhyHtml(item, { meId, displayName, peopleById }) : ''}
      </article>`;
}

/* ---------- Main reader controller ---------- */

const PREV_SHOWN_KEY = 'murphyland.prevShown.v1';

function nextFeedSeed(): number {
  return 1 + Math.floor(Math.random() * 1_000_000_000);
}

function loadPrevShown(): string[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(PREV_SHOWN_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((s: unknown): s is string => typeof s === 'string' && s.length > 0).slice(0, 15) : [];
  } catch { return []; }
}

function savePrevShown(ids: string[]) {
  try {
    sessionStorage.setItem(PREV_SHOWN_KEY, JSON.stringify(ids.slice(0, 15)));
  } catch {}
}

export function bootReader({ brandName = 'Murphy land' } = {}) {
  const $ = (id: string) => document.getElementById(id) as any;
  const local = loadLocal();
  const darkMedia = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const pageMode = (document.querySelector('meta[name="ourspace-mode"]') as HTMLMetaElement | null)?.content === 'static' ? 'static' : 'server';
  const initialEdition = (() => {
    try { const q = new URLSearchParams(location.search).get('edition') || ''; return /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : null; }
    catch { return null; }
  })();

  let staticEngine: ReturnType<typeof createStaticEngine> | null = null;
  let bundleRepo = { ...DEFAULT_REPO };
  let bundleBuiltAt = '';

  const state: any = {
    mode: local.prefs.mode === 'endless' ? 'endless' : 'edition',
    compact: local.prefs.compact !== false,
    sort: local.prefs.sort === 'chronological' ? 'chronological' : 'curated',
    hop: ['all', '0', '1', '2'].includes(local.prefs.hop) ? local.prefs.hop : 'all',
    kind: VALID_KINDS.has(local.prefs.kind) ? local.prefs.kind : 'all',
    author: typeof local.prefs.author === 'string' ? local.prefs.author : '',
    theme: ['system', 'light', 'dark'].includes(local.prefs.theme) ? local.prefs.theme : 'system',
    discoveryPerFollow: DEFAULT_DISCOVERY_PER_FOLLOW,
    editionDate: initialEdition,
    editionDates: [] as string[],
    todayDate: localDateKey(),
    statusError: '',
    items: [] as any[],
    kindCounts: null as Record<string, number> | null,
    rawOffset: 0, total: 0, hasMore: false, loading: false, loadingMore: false, seq: 0, offline: false,
    tasteText: '', me: null, people: [] as any[], peopleById: new Map<string, any>(), model: {}, semanticModel: null as string | null,
    openWhy: new Set<string>(), sheetTab: 'follows', followsView: 'following', peopleFilter: '',
    lastLuckyId: '', lastLuckyBucket: '', lastLuckyAuthorId: '', recentLuckyKeys: [] as string[], luckyPool: null as any,
    feedSeed: nextFeedSeed(), prevShownIds: loadPrevShown(),
    rerankDirty: false, resetArmed: false, resetTimer: 0, brokenImages: new Set<string>(),
    admin: loadAdminSession(), adminCommitting: false, adminConflict: false,
    adminMessage: '', adminMessageIsError: false, adminLastCommit: null, serverDirty: false
  };

  const persistPrefs = () => {
    local.prefs = { mode: state.mode, compact: Boolean(state.compact), sort: state.sort, hop: state.hop, kind: state.kind, author: state.author, theme: state.theme };
    saveLocal(local);
  };

  let staticInitPromise: Promise<ReturnType<typeof createStaticEngine>> | null = null;
  const sessionStartMs = Date.now();
  let userSignals = loadUserSignals();
  const sessionImpressed = new Set<string>();
  let pendingOpen: { id: string; at: number } | null = null;

  async function ensureStaticEngine() {
    if (staticEngine) return staticEngine;
    if (!staticInitPromise) {
      staticInitPromise = (async () => {
        const modelFetch = fetch('./data/m2v.bin')
          .then(r => (r.ok ? r.arrayBuffer() : null))
          .then(buf => (buf ? decodeModel2VecBinary(buf) : null))
          .catch(() => null);
        const res = await fetch('./data/bundle.json', { cache: 'no-cache' });
        if (!res.ok) throw new Error('Could not load feed bundle.');
        const bundle = await res.json();
        bundleBuiltAt = String(bundle.builtAt || '');
        if (bundle.repo && typeof bundle.repo === 'object') {
          try {
            bundleRepo = validateRepoConfig({
              owner: bundle.repo.owner || DEFAULT_REPO.owner,
              repo: bundle.repo.name || bundle.repo.repo || DEFAULT_REPO.repo,
              branch: bundle.repo.branch || DEFAULT_REPO.branch,
              statePath: bundle.repo.statePath || DEFAULT_REPO.statePath
            });
          } catch {}
        }
        const savedDraft = loadDraftStorage();
        let initialDraft = null;
        if (savedDraft?.state) {
          const bundleCaughtUp = statesEqual(bundle.baseState, savedDraft.state, bundle.defaultTaste)
            || (bundleBuiltAt && savedDraft.committedAt && bundleBuiltAt > savedDraft.committedAt);
          if (savedDraft.committed && bundleCaughtUp) saveDraftStorage(null);
          else initialDraft = savedDraft.state;
        }
        // Wait briefly for blink-8M so cached/fast connections get semantic ranking before splash dismisses
        const quickModel = await Promise.race([
          modelFetch,
          new Promise<null>(resolve => setTimeout(() => resolve(null), 1200))
        ]);
        const engine = createStaticEngine(bundle, {
          initialDraft,
          getSignals: () => userSignals,
          sessionStartMs,
          semanticModel: quickModel,
          fetchEdition: async date => {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid edition date.');
            const r = await fetch(`./data/editions/${date}.json`, { cache: 'no-cache' });
            if (!r.ok) throw new Error('Edition not found.');
            return r.json();
          }
        });
        if (quickModel) state.semanticModel = 'blink-8M';
        else {
          void modelFetch.then(lateModel => {
            if (!lateModel) return;
            engine.setSemanticModel(lateModel);
            state.semanticModel = 'blink-8M';
            // Keep the already-rendered feed stable; apply semantic ranking on next filter/refresh/reload
            if (state.sort === 'curated' && !state.editionDate) state.rerankDirty = true;
            if (!$('sheet')?.hidden && state.sheetTab === 'taste') renderSheet();
          });
        }
        if (savedDraft?.committed && initialDraft) engine.markCommitted(initialDraft);
        const cachedLive = loadLiveCache();
        if (cachedLive && cachedLive.items.length && Date.now() - cachedLive.fetchedAt < 30 * 60_000) {
          engine.mergeLiveItems(cachedLive.items, new Date(cachedLive.fetchedAt).toISOString());
        }
        staticEngine = engine;
        return engine;
      })();
    }
    return staticInitPromise;
  }

  function persistStaticDraft(committed = false) {
    if (!staticEngine) return;
    if (!staticEngine.getDiff().dirty && !committed) { saveDraftStorage(null); return; }
    saveDraftStorage({
      builtAt: bundleBuiltAt, committed,
      committedAt: committed ? new Date().toISOString() : null,
      state: staticEngine.exportState()
    });
  }

  async function api(path: string, body?: any): Promise<any> {
    if (pageMode === 'static') {
      const engine = await ensureStaticEngine();
      if (path === '/api/editions') return engine.editions();
      if (path === '/api/graph') return engine.graph();
      if (path === '/api/lucky') return engine.lucky();
      if (path.startsWith('/api/feed')) return engine.feed(new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : ''));
      const mutations: Record<string, (b: any) => any> = {
        '/api/vote': b => engine.vote(b),
        '/api/taste': b => engine.taste(b),
        '/api/settings': b => engine.settings(b),
        '/api/follow': b => engine.follow(b),
        '/api/unfollow': b => engine.unfollow(b),
        '/api/import-twitter': b => engine.importTwitter(b)
      };
      if (mutations[path]) {
        const res = mutations[path](body || {});
        persistStaticDraft(false);
        renderAdminControls();
        return res;
      }
      throw new Error('Unsupported action in static mode.');
    }

    const opts: RequestInit = body === undefined
      ? { headers: { Accept: 'application/json' } }
      : { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    let res: Response;
    try { res = await fetch(path, opts); } catch { throw new Error('Local server is offline.'); }
    let data: any = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || data?.ok === false) throw new Error(data?.error || `Request failed (${res.status}).`);
    if (body !== undefined && ['/api/vote', '/api/taste', '/api/settings', '/api/follow', '/api/unfollow', '/api/import-twitter'].includes(path)) {
      state.serverDirty = true;
      renderAdminControls();
    }
    return data && typeof data === 'object' ? data : {};
  }

  function currentDiff() {
    if (pageMode === 'static' && staticEngine) return staticEngine.getDiff();
    return {
      dirty: state.serverDirty, totalChanges: state.serverDirty ? 1 : 0,
      tasteChanged: state.serverDirty, limitChanged: false, voteChangeCount: 0, followChangeCount: 0,
      summary: state.serverDirty ? ['Local changes ready to push to GitHub'] : [],
      commitMessage: 'Update state from Murphy land'
    };
  }

  const SUN_SVG = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="10" cy="10" r="3.6"/><path d="M10 2.2v2M10 15.8v2M2.2 10h2M15.8 10h2M4.5 4.5l1.4 1.4M14.1 14.1l1.4 1.4M15.5 4.5l-1.4 1.4M5.9 14.1l-1.4 1.4"/></svg>';
  const MOON_SVG = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16.2 12.6A6.8 6.8 0 0 1 7.4 3.8a6.8 6.8 0 1 0 8.8 8.8Z"/></svg>';

  function applyTheme() {
    const effective = resolveTheme(state.theme, Boolean(darkMedia?.matches));
    if (state.theme === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = state.theme;
    const btn = $('themeBtn');
    if (btn) {
      btn.innerHTML = effective === 'dark' ? SUN_SVG : MOON_SVG;
      const label = effective === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
      btn.setAttribute('aria-label', label);
      btn.title = label + (state.theme === 'system' ? ' (following system)' : '');
      btn.setAttribute('aria-pressed', String(effective === 'dark'));
    }
  }

  function flashButton(btn: any, label: string, ms = 1600) {
    if (!btn) return;
    if (!btn.dataset.origText) btn.dataset.origText = btn.textContent;
    clearTimeout(Number(btn.dataset.flashTimer || 0));
    btn.textContent = label;
    btn.dataset.flashTimer = String(setTimeout(() => { btn.textContent = btn.dataset.origText || label; delete btn.dataset.flashTimer; }, ms));
  }

  function reportError(message?: string) {
    const text = message || 'Something went wrong.';
    for (const id of ['adminModal', 'sheet']) {
      const el = $(id);
      if (el && !el.hidden) {
        if (id === 'adminModal') { state.adminMessage = text; state.adminMessageIsError = true; }
        const msgEl = el.querySelector('.form-msg');
        if (msgEl) { msgEl.textContent = text; msgEl.classList.add('is-error'); return; }
      }
    }
    state.statusError = text;
    const status = $('feedStatus');
    if (status) { status.textContent = text; status.classList.add('is-error'); }
  }

  const run = <A extends any[]>(fn: (...args: A) => any) => (...args: A) => {
    try {
      const r = fn(...args);
      if (r && typeof r.catch === 'function') r.catch((err: any) => reportError(err?.message));
    } catch (err: any) { reportError(err?.message); }
  };

  const displayName = () => state.me?.name || 'You';
  const ownLogo = () => {
    const mePerson = state.me?.id ? state.peopleById.get(state.me.id) : null;
    return mePerson && typeof mePerson.avatar === 'string' && mePerson.avatar.trim() ? mePerson.avatar : DEFAULT_LOGO;
  };

  function renderBrandLogo() {
    const img = $('brandLogo');
    if (!img) return;
    const url = safeUrl(ownLogo(), true);
    const src = url !== '#' && !state.brokenImages.has(url) ? url : DEFAULT_LOGO;
    if (img.getAttribute('src') !== src) img.src = src;
    if (!img.dataset.boundError) {
      img.dataset.boundError = '1';
      img.addEventListener('error', () => {
        if (img.getAttribute('src') !== DEFAULT_LOGO) { state.brokenImages.add(img.getAttribute('src') || ''); img.src = DEFAULT_LOGO; }
      });
    }
  }

  const avatarMarkup = (person: any, sizeClass = '') => renderAvatarMarkup(person, {
    meId: state.me?.id || '', localLogo: ownLogo(), displayName: displayName(), brokenImages: state.brokenImages
  }, sizeClass);

  async function copyToClipboard(text: string) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
  }

  /* ---------- Admin Mode ---------- */

  function renderAdminControls() {
    const btn = $('sheetTasteCommitBtn');
    if (!btn || !state.admin) return;
    const diff = currentDiff();
    btn.disabled = state.adminCommitting;
    btn.textContent = state.adminCommitting
      ? 'Committing…'
      : (diff.totalChanges > 0 ? `Commit changes (${diff.totalChanges})` : 'Commit changes');
  }

  async function commitAdminChanges(opts?: string | { message?: string; force?: boolean }) {
    if (!state.admin) { openAdminModal(); return; }
    if (state.adminCommitting) return;
    const customMessage = typeof opts === 'string' ? opts : opts?.message;
    const force = Boolean(typeof opts === 'object' && opts?.force);
    state.adminCommitting = true; state.adminConflict = false; state.adminMessage = ''; state.adminMessageIsError = false;
    renderAdminControls();
    if (!$('adminModal')?.hidden) renderAdminModal();

    try {
      let stateObj: any, expectedBaseState: any = null, commitMessage = customMessage;
      if (pageMode === 'static') {
        const engine = await ensureStaticEngine();
        const diff = engine.getDiff();
        stateObj = engine.exportState();
        expectedBaseState = engine.exportBaseState();
        commitMessage ||= diff.commitMessage;
      } else {
        stateObj = (await api('/api/state')).state;
        commitMessage ||= 'Update state from Murphy land';
      }
      const result = await commitStateToGitHub({
        token: state.admin.token, owner: state.admin.owner, repo: state.admin.repo,
        branch: state.admin.branch, statePath: state.admin.statePath,
        stateObj, expectedBaseState, force, message: commitMessage
      });
      if (pageMode === 'static' && staticEngine) { staticEngine.markCommitted(stateObj); persistStaticDraft(true); }
      else state.serverDirty = false;
      state.adminConflict = false;
      state.adminLastCommit = result.alreadySynced ? null : result;
      state.adminMessage = result.alreadySynced
        ? `Already synced with ${state.admin.owner}/${state.admin.repo}.`
        : `Committed ${result.shortSha || 'update'} to ${state.admin.owner}/${state.admin.repo}. GitHub Actions will rebuild ml.murfalo.com shortly.`;
      state.adminMessageIsError = false;
      return result;
    } catch (err: any) {
      state.adminConflict = err?.code === 'CONFLICT';
      state.adminMessage = err?.message || 'Commit failed.';
      state.adminMessageIsError = true;
      if (state.adminConflict && $('adminModal')?.hidden) openAdminModal();
      throw err;
    } finally {
      state.adminCommitting = false;
      renderAdminControls();
      if (!$('adminModal')?.hidden) renderAdminModal();
      if (!$('sheet')?.hidden) renderSheet();
    }
  }

  function renderAdminModal() {
    const body = $('adminBody');
    if (!body) return;
    const defaultSlug = `${bundleRepo.owner}/${bundleRepo.repo}`;
    if (!state.admin) {
      body.innerHTML = `
        <form id="adminLoginForm" class="stack-md">
          <p class="hint">Sign in with a fine-grained GitHub Personal Access Token to commit taste, vote, follow, and discovery-limit updates directly to GitHub in one click.</p>
          <p class="hint">Recommended scope: <strong>Repository access → ${esc(defaultSlug)} only</strong>, with <strong>Contents: Read and write</strong> (<a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener noreferrer">create token ↗</a>).</p>
          <div>
            <label class="field-lbl" for="adminTokenInput">GitHub personal access token</label>
            <input id="adminTokenInput" type="password" placeholder="github_pat_…" required autocomplete="off" spellcheck="false">
          </div>
          <label class="check-row">
            <input id="adminRememberInput" type="checkbox">
            <span>Remember token on this device (otherwise cleared when tab closes)</span>
          </label>
          <details class="extra-opts">
            <summary>Repository settings</summary>
            <div class="stack-sm">
              <div><label class="field-lbl" for="adminRepoInput">Repository (owner/repo)</label><input id="adminRepoInput" type="text" value="${esc(defaultSlug)}" autocomplete="off" spellcheck="false"></div>
              <div class="input-row">
                <div><label class="field-lbl" for="adminBranchInput">Branch</label><input id="adminBranchInput" type="text" value="${esc(bundleRepo.branch)}" autocomplete="off" spellcheck="false"></div>
                <div><label class="field-lbl" for="adminPathInput">State file</label><input id="adminPathInput" type="text" value="${esc(bundleRepo.statePath)}" autocomplete="off" spellcheck="false"></div>
              </div>
            </div>
          </details>
          <div class="row-gap">
            <button type="submit" class="btn-solid" id="adminLoginBtn">Enable admin mode</button>
            <span id="adminMsg" class="form-msg${state.adminMessageIsError ? ' is-error' : ''}" role="status">${esc(state.adminMessage)}</span>
          </div>
        </form>`;
      $('adminLoginForm')?.addEventListener('submit', run(async (e: Event) => {
        e.preventDefault();
        const tokenInput = $('adminTokenInput');
        const token = tokenInput?.value.trim() || '';
        const remember = Boolean($('adminRememberInput')?.checked);
        const repoSlug = $('adminRepoInput')?.value.trim() || defaultSlug;
        const branch = $('adminBranchInput')?.value.trim() || bundleRepo.branch;
        const statePath = $('adminPathInput')?.value.trim() || bundleRepo.statePath;
        const btn = $('adminLoginBtn'), msg = $('adminMsg');
        if (btn) { btn.disabled = true; btn.textContent = 'Verifying…'; }
        if (msg) { msg.classList.remove('is-error'); msg.textContent = 'Checking repository access…'; }
        try {
          const { owner, repo } = parseRepoSlug(repoSlug, bundleRepo);
          const verified = await verifyGitHubToken({ token, owner, repo, branch, statePath });
          state.admin = saveAdminSession({ token, owner: verified.owner, repo: verified.repo, branch: verified.branch, statePath: verified.statePath }, { remember });
          if (tokenInput) tokenInput.value = '';
          state.adminMessage = `Connected to ${verified.owner}/${verified.repo}.`; state.adminMessageIsError = false;
          renderAdminControls(); renderAdminModal();
        } catch (err: any) {
          state.adminMessage = err.message; state.adminMessageIsError = true;
          if (msg) { msg.classList.add('is-error'); msg.textContent = err.message; }
        } finally { if (btn) { btn.disabled = false; btn.textContent = 'Enable admin mode'; } }
      }));
      return;
    }

    const diff = currentDiff();
    const last = state.adminLastCommit;
    body.innerHTML = `
      <div class="stack-md">
        <div class="agent-card">
          <div class="agent-card-head"><span>Connected to <strong>${esc(state.admin.owner)}/${esc(state.admin.repo)}</strong> (<code>${esc(state.admin.branch)}</code> · <code>${esc(state.admin.statePath)}</code>)</span></div>
          <p class="hint">Token storage: ${state.admin.remember ? 'This device (localStorage)' : 'This tab only (sessionStorage)'}.</p>
        </div>
        ${diff.dirty
          ? `<div class="stack-sm"><span class="field-lbl">Pending changes</span><ul class="admin-summary-list">${diff.summary.map((line: string) => `<li>${esc(line)}</li>`).join('')}</ul></div>`
          : '<p class="hint">Everything is synced with GitHub. Edit Taste, vote ↑/↓, or update Follows to stage new changes.</p>'}
        <div class="row-gap">
          <button type="button" class="btn-solid" id="adminModalCommitBtn" ${state.adminCommitting || (!diff.dirty && pageMode === 'static') ? 'disabled' : ''}>${state.adminCommitting ? 'Committing…' : 'Commit changes to GitHub'}</button>
          ${state.adminConflict ? `<button type="button" class="mini-btn is-danger" id="adminForceCommitBtn" ${state.adminCommitting ? 'disabled' : ''}>Overwrite remote state</button>` : ''}
          ${diff.dirty && pageMode === 'static' ? '<button type="button" class="btn-outline" id="adminDiscardBtn">Discard local changes</button>' : ''}
          <button type="button" class="mini-btn is-danger" id="adminSignOutBtn">Sign out</button>
        </div>
        <p id="adminMsg" class="form-msg${state.adminMessageIsError ? ' is-error' : ''}" role="status">${esc(state.adminMessage)}</p>
        ${last && !state.adminMessageIsError ? `<p class="hint"><a href="${esc(safeUrl(last.commitUrl))}" target="_blank" rel="noopener noreferrer">View commit ${esc(last.shortSha || '')} ↗</a> · <a href="${esc(safeUrl(last.actionsUrl))}" target="_blank" rel="noopener noreferrer">View deploy workflow ↗</a></p>` : ''}
      </div>`;
    $('adminModalCommitBtn')?.addEventListener('click', run(() => commitAdminChanges()));
    $('adminForceCommitBtn')?.addEventListener('click', run(() => commitAdminChanges({ force: true })));
    $('adminDiscardBtn')?.addEventListener('click', run(async () => {
      if (staticEngine) { staticEngine.discardDraft(); saveDraftStorage(null); }
      state.adminConflict = false; state.adminMessage = 'Local changes discarded.'; state.adminMessageIsError = false;
      renderAdminControls(); await reloadAll(); renderAdminModal();
    }));
    $('adminSignOutBtn')?.addEventListener('click', () => {
      clearAdminSession();
      state.admin = null; state.adminConflict = false; state.adminLastCommit = null; state.adminMessage = ''; state.adminMessageIsError = false;
      renderAdminControls(); closeAdminModal(); if (!$('sheet')?.hidden) renderSheet();
    });
  }

  function openAdminModal() {
    closeSheet();
    const modal = $('adminModal'), backdrop = $('sheetBackdrop');
    renderAdminModal();
    if (modal) modal.hidden = false;
    if (backdrop) backdrop.hidden = false;
    document.body.classList.add('sheet-open');
    (modal?.querySelector('input[type="password"]') || modal)?.focus();
  }

  function closeAdminModal() {
    const modal = $('adminModal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    if ($('sheet')?.hidden && $('sheetBackdrop')) $('sheetBackdrop').hidden = true;
    if ($('sheet')?.hidden) document.body.classList.remove('sheet-open');
  }

  const mutedPeople = () => state.people.filter((p: any) => p.muted && p.hop !== 0);
  function renderMutedTriggers() {
    const navMuted = $('navMutedBtn');
    const count = mutedPeople().length;
    if (navMuted) { navMuted.hidden = count === 0; navMuted.textContent = `Muted (${count})`; }
  }

  /* ---------- Edition date nav ---------- */

  const activeTimeline = () => editionTimeline(state.editionDates, state.todayDate);

  function syncEditionUrl() {
    try {
      const url = new URL(location.href);
      if (state.editionDate) url.searchParams.set('edition', state.editionDate);
      else url.searchParams.delete('edition');
      history.replaceState(history.state, '', url.pathname + url.search + url.hash);
    } catch {}
  }

  function renderEditionNav() {
    const tl = activeTimeline();
    const latest = tl.at(-1) || state.todayDate;
    const shownDate = state.editionDate || latest;
    const dateEl = $('editionDate');
    if (dateEl) { dateEl.textContent = formatEditionDate(shownDate); dateEl.dateTime = shownDate; }
    const prevBtn = $('prevEditionBtn'), nextBtn = $('nextEditionBtn'), todayBtn = $('todayEditionBtn');
    const idx = tl.indexOf(shownDate);
    const hasPrev = idx > 0, hasNext = idx >= 0 && idx < tl.length - 1;
    if (prevBtn) { prevBtn.disabled = !hasPrev; prevBtn.title = hasPrev ? `View ${formatEditionDate(tl[idx - 1], 'med')}` : 'No earlier editions yet'; }
    if (nextBtn) { nextBtn.disabled = !hasNext; nextBtn.title = hasNext ? `View ${formatEditionDate(tl[idx + 1], 'med')}` : 'Viewing the latest edition'; }
    if (todayBtn) todayBtn.hidden = state.editionDate === null;
    const refreshBtn = $('liveRefreshBtn');
    if (refreshBtn) refreshBtn.hidden = state.editionDate !== null;
  }

  function goToEdition(date: string | null) {
    const tl = activeTimeline();
    const latest = tl.at(-1) || state.todayDate;
    state.editionDate = date && tl.includes(date) && date !== latest ? date : null;
    state.openWhy.clear(); state.rerankDirty = false; state.statusError = '';
    syncEditionUrl(); renderEditionNav();
    return loadFeed();
  }

  function stepEdition(delta: number) {
    const tl = activeTimeline();
    if (tl.length <= 1) return;
    const idx = tl.indexOf(state.editionDate || tl.at(-1)!);
    const nextIdx = idx + (delta < 0 ? -1 : 1);
    if (idx < 0 || nextIdx < 0 || nextIdx >= tl.length) return;
    return goToEdition(tl[nextIdx]);
  }

  /* ---------- Mobile touch-drag click guard ---------- */
  const TOUCH_DRAG_PX = 12;
  const TOUCH_SCROLL_PX = 4;
  let touchActive = false;
  let touchMoved = false;
  let touchStartX = 0, touchStartY = 0;
  let touchScrollX = 0, touchScrollY = 0;
  let lastTouchAt = 0;
  let suppressClickUntil = 0;
  const isRecentTouch = () => Date.now() - lastTouchAt < 700;

  /* ---------- Custom dropdown pickers ---------- */

  const openPickers = new Set<any>();
  let hopPickerCtrl: any = null, kindPickerCtrl: any = null, posterPickerCtrl: any = null, sortPickerCtrl: any = null;

  function mountPicker({ wrapId, inputId, clearId = '', search = false, getOptions, getValue, onSelect }: any) {
    const wrap = $(wrapId), input = $(inputId);
    if (!wrap || !input) return null;
    const clearBtn = clearId ? $(clearId) : null;
    const listId = input.getAttribute('aria-controls') || (inputId + '-opts');
    const ul = document.createElement('ul');
    ul.id = listId; ul.className = 'opts'; ul.setAttribute('role', 'listbox'); ul.hidden = true;
    document.body.append(ul);

    let open = false, at = -1, typed = '', items: any[] = [], hovered = -1, blurTimer: any = 0;

    const currentLabel = () => {
      const val = getValue();
      const opts = getOptions('');
      return opts.find((o: any) => o.value === val)?.text ?? (val || opts[0]?.text || '');
    };
    const syncField = () => {
      const val = getValue(), label = currentLabel();
      input.placeholder = label;
      if (!open || !search) input.value = label;
      if (clearBtn) { const showClear = !open && Boolean(val); clearBtn.hidden = !showClear; wrap.classList.toggle('has-clear', showClear); }
    };
    const place = () => {
      const b = input.getBoundingClientRect();
      const vw = window.innerWidth, vh = window.innerHeight, maxW = Math.min(360, vw - 24);
      ul.style.minWidth = Math.max(b.width, search ? 210 : b.width) + 'px';
      ul.style.maxWidth = maxW + 'px';
      ul.style.fontSize = getComputedStyle(input).fontSize;
      const estW = Math.min(maxW, Math.max(ul.offsetWidth || 0, b.width, search ? 210 : b.width));
      ul.style.left = Math.max(12, Math.min(b.left, vw - estW - 12)) + 'px';
      const DROP_MAX_H = 400;
      const belowSpace = vh - b.bottom - 14, aboveSpace = b.top - 14, h = Math.min(ul.scrollHeight || 260, DROP_MAX_H);
      if (belowSpace < Math.min(h, 160) && aboveSpace > belowSpace) {
        ul.style.top = Math.max(12, b.top - Math.min(h, aboveSpace) - 6) + 'px';
        ul.style.maxHeight = Math.min(DROP_MAX_H, aboveSpace) + 'px';
      } else {
        ul.style.top = (b.bottom + 6) + 'px';
        ul.style.maxHeight = Math.min(DROP_MAX_H, Math.max(120, belowSpace)) + 'px';
      }
    };
    const updateActive = (scroll: boolean) => {
      const rows = ul.querySelectorAll('li[data-idx]');
      rows.forEach((li, idx) => {
        const on = idx === at;
        li.classList.toggle('on', on);
        if (on) { input.setAttribute('aria-activedescendant', li.id); if (scroll) li.scrollIntoView({ block: 'nearest' }); }
      });
      if (at < 0 || !rows[at]) input.removeAttribute('aria-activedescendant');
    };
    const renderList = (query = '') => {
      items = getOptions(search ? query : '');
      const curVal = getValue();
      hovered = -1;
      if (!items.length) {
        at = -1;
        ul.innerHTML = '<li class="opts-empty" role="option" aria-disabled="true">No matching posters</li>';
        input.removeAttribute('aria-activedescendant');
        place(); return;
      }
      at = search && query.trim() ? 0 : Math.max(0, items.findIndex((o: any) => o.value === curVal));
      ul.innerHTML = items.map((opt: any, idx: number) => {
        const sel = opt.value === curVal;
        const mainHtml = opt.indices?.length ? highlightFuzzy(opt.text, opt.indices) : esc(opt.text);
        const noteHtml = opt.note ? `<small>${opt.noteIndices?.length ? highlightFuzzy(opt.note, opt.noteIndices) : esc(opt.note)}</small>` : '';
        return `<li id="${esc(listId)}-${idx}" role="option" data-idx="${idx}" class="${idx === at ? 'on' : ''}${sel ? ' sel' : ''}" aria-selected="${sel}"><span class="opt-main">${mainHtml}</span>${noteHtml}</li>`;
      }).join('');
      place(); updateActive(true);
    };
    const close = () => {
      if (!open) return;
      open = false; typed = ''; wrap.classList.remove('open');
      input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant');
      ul.hidden = true; openPickers.delete(ctrl); syncField();
    };
    const show = (query = '') => {
      for (const other of [...openPickers]) if (other !== ctrl) other.close();
      open = true; typed = query; wrap.classList.add('open');
      input.setAttribute('aria-expanded', 'true');
      if (clearBtn) { clearBtn.hidden = true; wrap.classList.remove('has-clear'); }
      if (search) input.value = typed;
      ul.hidden = false; openPickers.add(ctrl); renderList(typed);
    };
    const pick = (idx: number) => {
      const opt = items[idx];
      if (!opt) return;
      close();
      if (opt.value !== getValue()) onSelect(opt.value); else syncField();
    };

    let touchInList = false;
    input.addEventListener('mousedown', (e: MouseEvent) => {
      if (isRecentTouch()) return;
      clearTimeout(blurTimer);
      if (open && search && typed) return;
      e.preventDefault();
    });
    input.addEventListener('click', () => {
      clearTimeout(blurTimer);
      if (open && search && typed) return;
      input.focus();
      if (open) close(); else show('');
    });
    if (search) input.addEventListener('input', () => { const q = input.value; if (!open) show(q); else { typed = q; renderList(typed); } });
    input.addEventListener('keydown', (e: KeyboardEvent) => {
      if (!open) {
        if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) { e.preventDefault(); show(''); }
        else if (search && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) input.select();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!items.length) return;
        at = (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        hovered = -1; updateActive(true);
      } else if (e.key === 'Enter' || (e.key === ' ' && !search)) {
        e.preventDefault(); if (at >= 0) pick(at); else close();
      } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === 'Tab') close();
    });
    input.addEventListener('blur', () => { blurTimer = setTimeout(() => { if (document.activeElement !== input && !touchInList) close(); }, 140); });
    ul.addEventListener('touchstart', () => { touchInList = true; clearTimeout(blurTimer); }, { passive: true });
    ul.addEventListener('touchend', () => { setTimeout(() => { touchInList = false; }, 220); }, { passive: true });
    ul.addEventListener('touchcancel', () => { touchInList = false; }, { passive: true });
    ul.addEventListener('mousedown', (e: MouseEvent) => { if (!isRecentTouch()) e.preventDefault(); });
    ul.addEventListener('click', (e: MouseEvent) => {
      clearTimeout(blurTimer);
      const li = (e.target as Element).closest('li[data-idx]') as HTMLElement | null;
      if (li) pick(Number(li.dataset.idx));
    });
    ul.addEventListener('mousemove', (e: MouseEvent) => {
      if (isRecentTouch()) return;
      const li = (e.target as Element).closest('li[data-idx]') as HTMLElement | null;
      if (!li) return;
      const idx = Number(li.dataset.idx);
      if (idx !== hovered) { hovered = at = idx; updateActive(false); }
    });
    const clearSelection = () => { close(); if (getValue()) onSelect(''); else syncField(); };
    clearBtn?.addEventListener('mousedown', (e: MouseEvent) => { if (!isRecentTouch()) { e.preventDefault(); e.stopPropagation(); } });
    clearBtn?.addEventListener('click', (e: MouseEvent) => { e.preventDefault(); e.stopPropagation(); clearSelection(); });

    const ctrl = { sync: () => { if (open) renderList(typed); else syncField(); }, close, isOpen: () => open, contains: (node: Node) => wrap.contains(node) || ul.contains(node) };
    syncField();
    return ctrl;
  }

  /* ---------- Controls & feed ---------- */

  function syncControls() {
    const endlessEl = $('endlessToggle') as HTMLInputElement | null;
    if (endlessEl) endlessEl.checked = state.mode === 'endless';
    const compactEl = $('compactToggle') as HTMLInputElement | null;
    if (compactEl) compactEl.checked = Boolean(state.compact);
    $('feedList')?.classList.toggle('is-compact', Boolean(state.compact));
    hopPickerCtrl?.sync(); kindPickerCtrl?.sync(); posterPickerCtrl?.sync(); sortPickerCtrl?.sync();

    const filterCount = (state.author ? 1 : 0) + (state.hop !== 'all' ? 1 : 0) + (state.kind !== 'all' ? 1 : 0) + (state.sort !== 'curated' ? 1 : 0);
    const filtersBtn = $('filtersToggleBtn'), filtersLbl = $('filtersToggleLabel');
    if (filtersBtn) filtersBtn.classList.toggle('is-active', filterCount > 0);
    if (filtersLbl) filtersLbl.textContent = filterCount > 0 ? `Filters (${filterCount})` : 'Filters';

    const activeBar = $('activeFilterBar');
    if (activeBar) {
      const chips: Array<{ key: string; label: string }> = [];
      if (state.author) chips.push({ key: 'author', label: 'Poster: ' + (state.peopleById.get(state.author)?.name || state.author) });
      if (state.hop !== 'all') chips.push({ key: 'hop', label: 'Reach: ' + ({ 0: 'Mine', 1: '1st', 2: '2nd' }[state.hop as string] || state.hop) });
      if (state.kind !== 'all') chips.push({ key: 'kind', label: 'Type: ' + (KIND_LABEL[state.kind] || state.kind) });
      activeBar.hidden = chips.length === 0;
      const chipWrap = $('activeFilterChips');
      if (chipWrap) {
        chipWrap.innerHTML = chips.map(c =>
          `<span class="filter-chip">${esc(c.label)} <button type="button" data-act="drop-filter" data-key="${c.key}" aria-label="Clear ${esc(c.label)}">×</button></span>`
        ).join('') + (chips.length > 1 ? ' <button type="button" class="link-btn" data-act="clear-filters">Clear all</button>' : '');
      }
    }
  }

  const MIN_EDITION_APPEND_MS = 220;
  const MIN_BOOT_SPLASH_MS = 180;
  const prefersReducedMotion = () =>
    typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  function itemRenderOpts(item: any, enterIndex = -1) {
    return {
      meId: state.me?.id || '', localLogo: ownLogo(), displayName: displayName(),
      peopleById: state.peopleById, openWhy: state.openWhy.has(item.id),
      brokenImages: state.brokenImages, enterIndex
    };
  }

  function renderFeedStatus() {
    const status = $('feedStatus');
    if (!status) return;
    if (state.statusError) { status.textContent = state.statusError; status.classList.add('is-error'); }
    else {
      status.classList.remove('is-error');
      status.textContent = state.editionDate
        ? `${state.items.length} of ${state.total} · ${formatEditionDate(state.editionDate, 'med')}`
        : `${state.items.length} of ${state.total}` + (state.offline ? ' · Offline cache' : '');
    }
  }

  let sentinelRaf = 0;
  function renderFeedFooter() {
    const footer = $('feedFooter');
    if (!footer) return;
    footer.hidden = !state.items.length;
    if (!state.items.length) { if (io) io.disconnect(); return; }
    if (state.mode === 'edition') {
      if (io) io.disconnect();
      if (!state.hasMore) {
        footer.innerHTML = `<p class="end-note">All ${state.items.length} items shown.</p>`;
      } else if (state.loadingMore) {
        if (!footer.querySelector('.feed-loader')) {
          footer.innerHTML = renderFeedSpinner({ label: 'Loading more posts', active: true, gradId: 'igSpinFooter' });
        } else {
          footer.querySelector('.feed-loader')?.classList.add('is-active');
        }
      } else {
        footer.innerHTML = '<button type="button" class="btn-outline" id="loadMoreBtn">Load more</button>';
        $('loadMoreBtn')?.addEventListener('click', run((e: Event) => {
          (e.currentTarget as HTMLElement | null)?.blur?.();
          return loadFeed({ append: true });
        }));
      }
      return;
    }
    if (!state.hasMore) {
      if (io) io.disconnect();
      footer.innerHTML = `<p class="end-note">End of feed (${state.items.length} items).</p>`;
      return;
    }
    const canAutoScroll = 'IntersectionObserver' in window && !state.statusError;
    if (canAutoScroll) {
      const existingLoader = footer.querySelector('#scrollSentinel .feed-loader');
      if (existingLoader) {
        existingLoader.classList.toggle('is-active', Boolean(state.loadingMore));
      } else {
        footer.innerHTML = `<div id="scrollSentinel" class="scroll-sentinel">${renderFeedSpinner({ label: 'Loading more posts', active: Boolean(state.loadingMore), gradId: 'igSpinFooter' })}</div>`;
      }
      if (!state.loadingMore) {
        cancelAnimationFrame(sentinelRaf);
        sentinelRaf = requestAnimationFrame(() => {
          observeSentinel();
          maybePreloadMore();
        });
      } else if (io) {
        io.disconnect();
      }
    } else {
      if (io) io.disconnect();
      footer.innerHTML = state.loadingMore
        ? renderFeedSpinner({ label: 'Loading more posts', active: true, gradId: 'igSpinFooter' })
        : `<button type="button" class="btn-outline" id="loadMoreBtn">${state.statusError ? 'Retry loading more' : 'Load more'}</button>`;
      $('loadMoreBtn')?.addEventListener('click', run(() => loadFeed({ append: true })));
    }
  }

  function patchFeedItem(itemId: string): boolean {
    const listEl = $('feedList');
    if (!listEl) return false;
    const idx = state.items.findIndex((i: any) => i.id === itemId);
    if (idx < 0) return false;
    const existing = [...listEl.children].find((el: Element) => (el as HTMLElement).dataset?.id === itemId) as HTMLElement | undefined;
    if (!existing) return false;
    const tpl = document.createElement('template');
    tpl.innerHTML = renderItemHtml(state.items[idx], idx, itemRenderOpts(state.items[idx])).trim();
    const nextEl = tpl.content.firstElementChild as HTMLElement | null;
    if (!nextEl) return false;
    existing.replaceWith(nextEl);
    impressionItems.set(state.items[idx].id, state.items[idx]);
    observeCardImpression(nextEl);
    return true;
  }

  function appendFeedItems(prevItems: any[]) {
    const listEl = $('feedList');
    if (!listEl) return;
    const existingCards = [...listEl.children].filter((el: Element) => el.classList.contains('entry')) as HTMLElement[];
    if (!existingCards.length || existingCards.length !== prevItems.length || state.items.length < prevItems.length) {
      renderFeed();
      return;
    }
    let anchorCard: HTMLElement | null = existingCards[existingCards.length - 1] || null;
    const anchorTopBefore = anchorCard ? anchorCard.getBoundingClientRect().top : null;
    let patchedAbove = false;
    for (let i = 0; i < prevItems.length; i++) {
      const nextItem = state.items[i];
      if (nextItem !== prevItems[i]) {
        const tpl = document.createElement('template');
        tpl.innerHTML = renderItemHtml(nextItem, i, itemRenderOpts(nextItem)).trim();
        const nextEl = tpl.content.firstElementChild as HTMLElement | null;
        if (nextEl) {
          existingCards[i].replaceWith(nextEl);
          if (existingCards[i] === anchorCard) anchorCard = nextEl;
          patchedAbove = true;
          impressionItems.set(nextItem.id, nextItem);
          observeCardImpression(nextEl);
        }
      }
    }
    const added = state.items.slice(prevItems.length);
    if (added.length) {
      const html = added.map((item: any, idx: number) =>
        renderItemHtml(item, prevItems.length + idx, itemRenderOpts(item, idx))
      ).join('');
      const beforeCount = listEl.children.length;
      listEl.insertAdjacentHTML('beforeend', html);
      for (let i = beforeCount; i < listEl.children.length; i++) {
        const card = listEl.children[i] as HTMLElement;
        const item = added[i - beforeCount];
        if (item) impressionItems.set(item.id, item);
        observeCardImpression(card);
      }
    }
    renderFeedStatus();
    renderFeedFooter();
    if (patchedAbove && typeof window !== 'undefined' && anchorCard && anchorTopBefore !== null) {
      const drift = anchorCard.getBoundingClientRect().top - anchorTopBefore;
      if (Math.abs(drift) > 0.5) window.scrollBy({ top: drift, left: 0, behavior: 'instant' as ScrollBehavior });
    }
  }

  function renderFeed() {
    const listEl = $('feedList');
    if (!listEl) return;
    if (state.loading && !state.items.length) {
      listEl.innerHTML = `<div class="feed-empty-loader">${renderFeedSpinner({ label: 'Loading feed', active: true, gradId: 'igSpinInit' })}</div>`;
    } else if (!state.items.length) {
      listEl.innerHTML = '<div class="feed-empty"><p>Nothing matches these filters.</p><button type="button" class="link-btn" data-act="clear-filters">Reset filters</button></div>';
    } else {
      listEl.innerHTML = state.items.map((item: any, idx: number) =>
        renderItemHtml(item, idx, itemRenderOpts(item))
      ).join('');
    }
    renderFeedStatus();
    renderFeedFooter();
    observeImpressions();
  }

  function maybePreloadMore() {
    if (typeof window === 'undefined' || state.mode !== 'endless' || !state.hasMore || state.loadingMore || state.loading || state.statusError) return;
    const remaining = document.documentElement.scrollHeight - (window.scrollY + window.innerHeight);
    if (remaining < 1600) void run(() => loadFeed({ append: true }))();
  }

  let io: IntersectionObserver | null = null;
  function observeSentinel() {
    if (io) io.disconnect();
    const el = $('scrollSentinel');
    if (!el || state.mode !== 'endless' || !state.hasMore || state.loadingMore || state.loading || state.statusError || !('IntersectionObserver' in window)) return;
    io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting) && !state.loadingMore && !state.loading) run(() => loadFeed({ append: true }))();
    }, { rootMargin: '1500px', threshold: 0 });
    io.observe(el);
  }

  let impIo: IntersectionObserver | null = null;
  let impressionItems = new Map<string, any>();
  const impTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let hasInteracted = false;
  function cancelImpressionTimers() {
    for (const t of impTimers.values()) clearTimeout(t);
    impTimers.clear();
  }
  function observeCardImpression(card: HTMLElement) {
    if (!impIo || !userSignals.enabled || state.editionDate) return;
    const id = card.dataset.id || '';
    if (id && !sessionImpressed.has(id)) impIo.observe(card);
  }
  function observeImpressions() {
    if (impIo) { impIo.disconnect(); impIo = null; }
    cancelImpressionTimers();
    if (!userSignals.enabled || state.editionDate || !('IntersectionObserver' in window)) return;
    const listEl = $('feedList');
    if (!listEl) return;
    impressionItems = new Map<string, any>(state.items.map((i: any) => [i.id, i]));
    impIo = new IntersectionObserver(entries => {
      if (document.visibilityState !== 'visible' || !hasInteracted) return;
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.id || '';
        if (!id || sessionImpressed.has(id)) continue;
        if (entry.isIntersecting && entry.intersectionRatio >= 0.65) {
          if (!impTimers.has(id)) {
            impTimers.set(id, setTimeout(() => {
              impTimers.delete(id);
              if (!userSignals.enabled || !hasInteracted || document.visibilityState !== 'visible' || sessionImpressed.has(id)) return;
              const item = impressionItems.get(id);
              if (!item) return;
              sessionImpressed.add(id);
              const { hop } = resolveItemHop(item, { meId: state.me?.id || '', peopleById: state.peopleById });
              const authorId = item.author?.id ?? item.authorId ?? '';
              if (recordItemImpression(userSignals, id, featuresFor({ ...item, authorId, tags: item.tags ?? [] }, hop ?? 2))) {
                saveUserSignals(userSignals);
              }
            }, 2500));
          }
        } else if (impTimers.has(id)) {
          clearTimeout(impTimers.get(id)!);
          impTimers.delete(id);
        }
      }
    }, { threshold: 0.65 });
    for (const card of listEl.querySelectorAll('.entry[data-id]')) {
      observeCardImpression(card as HTMLElement);
    }
  }

  /* ---------- Sheet panels: Follows, Taste, Notify, About ---------- */

  function renderPersonRowHtml(p: any): string {
    const via = (p.discoveredVia || []).map((id: string) => state.peopleById.get(id)?.name || id).join(', ');
    const pageHref = personPageUrl(p);
    const pageLabel = pageHref ? formatUriLabel(pageHref, 30) : '';
    return `
      <li class="person-row">
        <div class="person-info">
          ${avatarMarkup(p, 'av-md')}
          <div>
            <button type="button" class="person-name" data-act="poster-close" data-pid="${esc(p.id)}">${esc(p.name)}</button>
            <span class="person-sub">${pageLabel ? `<a href="${esc(pageHref)}" target="_blank" rel="noopener noreferrer">${esc(pageLabel)}</a>` : esc(p.handle || '')}${via ? ` · via ${esc(via)}` : ''}</span>
          </div>
        </div>
        <div class="person-btns">
          ${p.muted
            ? `<button type="button" class="mini-btn is-primary" data-act="unmute" data-pid="${esc(p.id)}">Unmute</button>`
            : `${p.followed ? `<button type="button" class="mini-btn" data-act="unfollow" data-pid="${esc(p.id)}">Unfollow</button>` : `<button type="button" class="mini-btn is-primary" data-act="follow" data-pid="${esc(p.id)}">Follow</button>`}
               <button type="button" class="mini-btn is-danger" data-act="mute" data-pid="${esc(p.id)}">Mute</button>`}
        </div>
      </li>`;
  }

  function renderFollowsListsHtml(): string {
    const muted = mutedPeople();
    const q = state.peopleFilter.toLowerCase();
    const match = (p: any) => !q || [p.name, p.handle, p.bio, p.siteUrl, ...(p.sources || []).map((s: any) => s.uri)].join(' ').toLowerCase().includes(q);
    const following = state.people.filter((p: any) => p.hop === 1 && !p.muted && match(p));
    const second = state.people.filter((p: any) => p.hop === 2 && !p.muted && match(p));
    const mutedMatched = muted.filter(match);
    const otherMatched = q ? state.people.filter((p: any) => p.hop == null && !p.muted && match(p)) : [];

    const groups: Record<string, any[]> = { following, second, muted: mutedMatched };
    if (!['following', 'second', 'muted'].includes(state.followsView)) state.followsView = 'following';
    if (state.followsView === 'muted' && muted.length === 0) state.followsView = 'following';
    const list = groups[state.followsView] || [];
    const emptyText: Record<string, string> = { following: 'No matching follows.', second: 'No 2nd-degree connections yet.', muted: 'Nobody muted.' };

    return `
      <div class="follows-seg" id="followsViewGroup" role="group" aria-label="Filter list">
        <button type="button" data-fview="following" class="${state.followsView === 'following' ? 'is-active' : ''}">Following (${following.length})</button>
        <button type="button" data-fview="second" class="${state.followsView === 'second' ? 'is-active' : ''}">2nd degree (${second.length})</button>
        ${muted.length ? `<button type="button" data-fview="muted" class="is-warn${state.followsView === 'muted' ? ' is-active' : ''}">Muted (${muted.length})</button>` : ''}
      </div>
      <ul class="person-list">${list.length ? list.map(renderPersonRowHtml).join('') : `<li class="empty-li">${emptyText[state.followsView]}</li>`}</ul>
      ${otherMatched.length ? `<div class="group-block"><h4>Inactive matches (${otherMatched.length})</h4><ul class="person-list">${otherMatched.map(renderPersonRowHtml).join('')}</ul></div>` : ''}`;
  }

  function renderFollowsPanel(): string {
    const feedUrl = local.notifications.feedUrl || state.me?.feedUri || 'https://yourdomain.com/rss.xml';
    const followAgentPrompt = `Help me maintain my OurSpace follows in ${feedUrl}. Find the public RSS/Atom, YouTube, Bluesky, or OpenAlex feeds for the people I want to follow and add them under <ourspace:following>.`;
    const exportHref = pageMode === 'static' ? './rss.xml' : '/api/export/rss.xml';
    return `
      <form id="quickFollowForm" class="quick-form">
        <label class="field-lbl" for="quickFollowInput">Follow a person, organization, or feed</label>
        <div class="input-row">
          <input id="quickFollowInput" type="text" placeholder="Site, RSS, YouTube, Apple Podcasts, or @handle" required autocomplete="off" spellcheck="false">
          <button type="submit" class="btn-solid" id="quickFollowBtn">Follow</button>
        </div>
        <p id="followMsg" class="form-msg" role="status"></p>
      </form>

      <form id="discoveryLimitForm" class="discovery-bar">
        <div class="discovery-head">
          <label class="field-lbl lbl-inline" for="discoveryLimitInput">2nd-degree per follow</label>
          <div class="discovery-controls">
            <input id="discoveryLimitInput" type="number" min="0" max="${MAX_DISCOVERY_PER_FOLLOW}" step="1" value="${esc(clampDiscoveryLimit(state.discoveryPerFollow))}">
            <button type="submit" class="mini-btn is-primary" id="discoveryLimitBtn">Save</button>
          </div>
        </div>
        <p class="hint">Max 2nd-degree accounts pulled per direct follow’s Bluesky list or blogroll (0–${MAX_DISCOVERY_PER_FOLLOW}).</p>
        <p id="discoveryLimitMsg" class="form-msg" role="status"></p>
      </form>

      <div class="agent-card">
        <div class="agent-card-head">
          <span>Tedious? Ask your agent to manage follows.</span>
          <button type="button" class="mini-btn" id="copyFollowPromptBtn" data-prompt="${esc(followAgentPrompt)}">Copy prompt</button>
        </div>
      </div>

      <div class="filter-people"><input id="peopleFilterInput" type="search" value="${esc(state.peopleFilter)}" placeholder="Filter follows…" autocomplete="off"></div>
      <div id="followsLists" class="stack-sm">${renderFollowsListsHtml()}</div>

      <details class="extra-opts">
        <summary>Import, export &amp; advanced</summary>
        <div class="stack-sm">
          <input id="quickBlogrollInput" type="url" placeholder="Optional OPML / blogroll URL (when adding a feed above)">
          <textarea id="bulkHandlesInput" rows="3" placeholder="Paste multiple @handles or profile URLs, one per line"></textarea>
          <div class="row-gap">
            <button type="button" class="btn-outline" id="bulkImportBtn">Import handles</button>
            <label class="btn-outline file-lbl">Import YouTube CSV<input type="file" id="importYoutubeCsvInput" accept=".csv,text/csv" hidden></label>
            <a class="btn-outline" href="${esc(exportHref)}" download="rss.xml" data-export-xml>Export rss.xml</a>
            <button type="button" class="btn-outline" id="exportJsonBtn">Save backup (.json)</button>
            <label class="btn-outline file-lbl">Import backup<input type="file" id="importJsonInput" accept="application/json" hidden></label>
          </div>
          <p id="extraMsg" class="form-msg" role="status"></p>
        </div>
      </details>`;
  }

  function renderTastePanel(): string {
    const m = state.model || {};
    const pos = Array.isArray(m.topPositive) ? m.topPositive : [];
    const neg = Array.isArray(m.topNegative) ? m.topNegative : [];
    const muted = mutedPeople();
    const diff = currentDiff();
    const labelOf = (f: string) => {
      const [type, val = ''] = String(f || '').split(':');
      if (type === 'author') return 'Author: ' + (state.peopleById.get(val)?.name || val);
      if (type === 'kind') return 'Type: ' + (KIND_LABEL[val] || val);
      if (type === 'format') return 'Format: ' + val;
      if (type === 'domain') return 'Site: ' + val;
      if (type === 'bi') return 'Topic: ' + val.replace(/_/g, ' ');
      if (type === 'hop') return 'Reach: ' + ({ 0: 'Mine', 1: '1st', 2: '2nd' }[val] || val);
      return `${type[0]?.toUpperCase() || ''}${type.slice(1)}: ${val}`;
    };
    const weightsHtml = (entries: any[]) => entries.length
      ? `<ul class="weight-ul">${entries.slice(0, 6).map(e => `<li><span>${esc(labelOf(e.feature))}</span><span>${esc(signed(e.weight))}</span></li>`).join('')}</ul>`
      : '<p class="hint">None yet.</p>';
    const trackedCount = Object.keys(userSignals.items || {}).length;
    const implicitNote = Number(m.implicitSignals || 0) ? ` · ${Number(m.implicitSignals)} private signals` : '';

    return `
      <form id="sheetTasteForm" class="stack-md">
        <label class="field-lbl" for="sheetTasteInput">What you want to see</label>
        <textarea id="sheetTasteInput" rows="4" placeholder="Plain words: what you want more of, and what you want less of.">${esc(state.tasteText)}</textarea>
        <div class="row-gap">
          <button type="submit" class="btn-solid" id="sheetTasteSaveBtn">Save taste</button>
          ${state.admin ? `<button type="button" class="btn-outline" id="sheetTasteCommitBtn" ${state.adminCommitting ? 'disabled' : ''}>${state.adminCommitting ? 'Committing…' : (diff.totalChanges > 0 ? `Commit changes (${diff.totalChanges})` : 'Commit changes')}</button>` : ''}
          ${!state.admin && pageMode === 'static' && diff.dirty ? '<button type="button" class="mini-btn" id="resetLocalDraftBtn">Reset local edits</button>' : ''}
          <span id="sheetTasteMsg" class="form-msg" role="status"></span>
        </div>
      </form>
      ${muted.length ? `
        <section class="muted-box">
          <h4>Muted posters (${muted.length})</h4>
          <ul class="person-list">${muted.map((p: any) => `
            <li class="person-row">
              <div class="person-info">${avatarMarkup(p, 'av-sm')}<span>${esc(p.name || p.handle)}</span></div>
              <button type="button" class="mini-btn is-primary" data-act="unmute" data-pid="${esc(p.id)}">Unmute</button>
            </li>`).join('')}</ul>
        </section>` : ''}
      <section class="group-block stack-sm">
        <h4>Learned from votes &amp; reading (${Number(m.upvotes || 0)} up · ${Number(m.downvotes || 0)} down${implicitNote})</h4>
        ${state.rerankDirty && state.sort === 'curated' ? `
          <div class="rerank-bar">
            <span>Votes updated.</span>
            <button type="button" id="sheetRerankBtn" class="link-btn">Re-rank now</button>
          </div>` : ''}
        <div class="weights-grid"><div><h5>More of</h5>${weightsHtml(pos)}</div><div><h5>Less of</h5>${weightsHtml(neg)}</div></div>
        ${state.semanticModel ? `<p class="hint">Semantic ranking: <code>${esc(state.semanticModel)}</code> (256-D Model2Vec, runs locally)</p>` : ''}
        <label class="check-row">
          <input type="checkbox" id="signalsEnabledCheck" ${userSignals.enabled ? 'checked' : ''}>
          <span>Learn from opens, read time &amp; plays (private to this browser)</span>
        </label>
        <div class="row-gap">
          <button type="button" class="mini-btn" id="clearSignalsBtn" ${trackedCount ? '' : 'disabled'}>Clear reading history${trackedCount ? ` (${trackedCount})` : ''}</button>
          <button type="button" class="mini-btn is-danger" id="resetVotesBtn">${state.resetArmed ? 'Click again to clear all votes' : 'Reset votes'}</button>
          <span id="votesMsg" class="form-msg" role="status"></span>
        </div>
      </section>`;
  }

  const buildAgentDigestPrompt = (feedUrl: string, cadence: string) =>
    `Hey agent, my OurSpace feed is at ${feedUrl || state.me?.feedUri || 'https://yourdomain.com/rss.xml'}. Please check the feeds in <ourspace:following> ${cadence === 'weekly' ? 'once a week' : 'once a day'} and send me a concise digest ranked by <ourspace:taste>.`;

  function renderNotifyPanel(): string {
    const n = local.notifications;
    const mode = n.channel === 'agent' ? 'agent' : 'browser';
    const feedUrl = n.feedUrl || state.me?.feedUri || '';
    const perm = 'Notification' in window ? Notification.permission : 'unsupported';
    const browserOn = Boolean(n.browserEnabled && perm === 'granted');
    return `
      <div class="stack-md">
        <div class="notify-seg" id="notifyModeGroup" role="group" aria-label="Notification method">
          <button type="button" data-nmode="browser" class="${mode === 'browser' ? 'is-active' : ''}" aria-pressed="${mode === 'browser'}">Browser notifications</button>
          <button type="button" data-nmode="agent" class="${mode === 'agent' ? 'is-active' : ''}" aria-pressed="${mode === 'agent'}">Agent digest</button>
        </div>
        ${mode === 'browser' ? `
          <div class="stack-md">
            <p class="hint">Get a desktop alert when a new daily edition is loaded.</p>
            <div class="row-gap">
              ${browserOn
                ? '<button type="button" class="btn-outline" id="disableBrowserNotifyBtn">Turn off</button><button type="button" class="btn-solid" id="testNotifyBtn">Send test alert</button>'
                : '<button type="button" class="btn-solid" id="enableBrowserNotifyBtn">Enable browser notifications</button>'}
            </div>
            <p class="hint">Status: <strong>${browserOn ? 'Enabled' : perm === 'denied' ? 'Blocked in browser settings' : perm === 'unsupported' ? 'Not supported in this browser' : 'Off'}</strong>.</p>
            <p id="notifyMsg" class="form-msg" role="status"></p>
          </div>
        ` : `
          <div class="stack-md">
            <div><label class="field-lbl" for="notifyFeedUrl">Feed URL</label><input id="notifyFeedUrl" type="url" value="${esc(feedUrl)}" placeholder="https://yourdomain.com/rss.xml"></div>
            <div class="row-gap">
              <span class="field-lbl lbl-inline">Cadence</span>
              <div class="inline-seg" id="agentCadenceGroup" role="group" aria-label="Cadence">
                <button type="button" data-cadence="daily" class="${n.agentCadence !== 'weekly' ? 'is-active' : ''}" aria-pressed="${n.agentCadence !== 'weekly'}">Daily</button>
                <button type="button" data-cadence="weekly" class="${n.agentCadence === 'weekly' ? 'is-active' : ''}" aria-pressed="${n.agentCadence === 'weekly'}">Weekly</button>
              </div>
            </div>
            <pre class="code-box" id="agentPromptBox">${esc(buildAgentDigestPrompt(feedUrl, n.agentCadence))}</pre>
            <div class="row-gap"><button type="button" class="btn-solid" id="copyPromptBtn">Copy prompt</button></div>
          </div>`}
      </div>`;
  }

  function renderAboutPanel(): string {
    return `
      <div class="stack-md about-copy">
        <p>The slopocalypse and its consequences have been a disaster for the human race. But in the age of AI agents and free static hosting, there's never been an easier time to take back control over our algorithms.</p>
        <p>Murphy land is a small, statically hosted reader built on RSS and Atom that uses OPML blogrolls, Bluesky follow lists, and <a href="https://murfalo.com/activity/ourspace/" target="_blank" rel="noopener noreferrer">OurSpace</a> RSS tags (<code>ourspace:following</code> &amp; <code>ourspace:taste</code>) to curate content and creators according to my own tastes. Feel free to browse, or ask your agent to <a href="${GITHUB_URL}" target="_blank" rel="noopener noreferrer">fork &amp; customize your own feed</a>.</p>
      </div>`;
  }

  function renderSheet() {
    const body = $('sheetBody');
    if (!body) return;
    for (const tab of document.querySelectorAll<HTMLElement>('#sheetTabs [data-tab]')) {
      const active = tab.dataset.tab === state.sheetTab;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
    }
    const views: Record<string, () => string> = { follows: renderFollowsPanel, taste: renderTastePanel, notify: renderNotifyPanel, about: renderAboutPanel };
    body.innerHTML = (views[state.sheetTab] || renderFollowsPanel)();
    bindSheetInner();
  }

  function openSheet(tab = 'follows') {
    closeAdminModal();
    state.sheetTab = tab; state.resetArmed = false;
    renderSheet();
    const sheet = $('sheet'), backdrop = $('sheetBackdrop');
    if (sheet) sheet.hidden = false;
    if (backdrop) backdrop.hidden = false;
    document.body.classList.add('sheet-open');
    sheet?.focus();
  }

  function closeSheet() {
    const sheet = $('sheet');
    if (!sheet || sheet.hidden) return;
    sheet.hidden = true;
    if ($('adminModal')?.hidden && $('sheetBackdrop')) $('sheetBackdrop').hidden = true;
    if ($('adminModal')?.hidden) document.body.classList.remove('sheet-open');
    clearTimeout(state.resetTimer);
    state.resetArmed = false;
  }

  function bindFollowsViewToggle() {
    $('followsViewGroup')?.addEventListener('click', (e: MouseEvent) => {
      const b = (e.target as Element).closest('button[data-fview]') as HTMLElement | null;
      if (!b || b.dataset.fview === state.followsView) return;
      state.followsView = b.dataset.fview;
      const lists = $('followsLists');
      if (lists) { lists.innerHTML = renderFollowsListsHtml(); bindFollowsViewToggle(); }
    });
  }

  function bindSheetInner() {
    bindFollowsViewToggle();

    $('discoveryLimitForm')?.addEventListener('submit', run(async (e: Event) => {
      e.preventDefault();
      const input = $('discoveryLimitInput');
      const msg = $('discoveryLimitMsg');
      const btn = $('discoveryLimitBtn');
      const raw = parseDiscoveryLimit(input?.value);
      if (raw === null) {
        if (msg) { msg.classList.add('is-error'); msg.textContent = `Enter a whole number from 0 to ${MAX_DISCOVERY_PER_FOLLOW}.`; }
        return;
      }
      const prev = clampDiscoveryLimit(state.discoveryPerFollow);
      if (btn) btn.disabled = true;
      if (msg) { msg.classList.remove('is-error'); msg.textContent = 'Saving…'; }
      try {
        await api('/api/settings', { discoveryPerFollow: raw });
        state.discoveryPerFollow = raw;
        let refreshErr = '';
        if (pageMode === 'server' && raw > prev) {
          if (msg) msg.textContent = `Saved (${raw}/follow). Discovering 2nd-degree feeds…`;
          try {
            const r = await api('/api/refresh', { missingOnly: true });
            if (!r?.skipped && !r?.refreshedSources && r?.errors?.length) refreshErr = r.errors[0].error || 'Could not refresh 2nd-degree feeds.';
          } catch (err: any) { refreshErr = err?.message || 'Could not refresh 2nd-degree feeds.'; }
        }
        await reloadAll();
        renderSheet();
        const afterMsg = $('discoveryLimitMsg');
        if (afterMsg) {
          const publishedLimit = pageMode === 'static' && staticEngine
            ? clampDiscoveryLimit(staticEngine.exportBaseState().discoveryPerFollow)
            : prev;
          if (refreshErr) {
            afterMsg.classList.add('is-error');
            afterMsg.textContent = `Saved (${raw}/follow), but discovery failed: ${refreshErr}`;
          } else {
            afterMsg.classList.remove('is-error');
            afterMsg.textContent = pageMode === 'static' && raw > publishedLimit
              ? `Saved (${raw}/follow). Commit in Admin Mode so GitHub Actions fetches more 2nd-degree follows.`
              : `Saved (${raw}/follow).`;
          }
        }
      } catch (err: any) {
        if (msg) { msg.classList.add('is-error'); msg.textContent = err.message; }
      } finally { if (btn) btn.disabled = false; }
    }));

    $('quickFollowForm')?.addEventListener('submit', run(async (e: Event) => {
      e.preventDefault();
      const raw = $('quickFollowInput').value.trim();
      const blogroll = $('quickBlogrollInput')?.value.trim() || '';
      const msg = $('followMsg');
      if (!raw) return;
      msg.classList.remove('is-error'); msg.textContent = 'Looking up…';
      try {
        const isUrl = /^https?:\/\/|^[\w-]+\.[\w.-]+\//i.test(raw) && !/^https?:\/\/(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\//i.test(raw);
        if (isUrl || /^UC[\w-]{22}$/.test(raw)) {
          const payload: any = { uri: /^https?:\/\/|^UC/i.test(raw) ? raw : 'https://' + raw };
          if (blogroll) payload.blogrollUrl = blogroll;
          const res = await api('/api/follow', payload);
          $('quickFollowInput').value = '';
          if ($('quickBlogrollInput')) $('quickBlogrollInput').value = '';
          await reloadAll(); renderSheet();
          if ($('followMsg')) $('followMsg').textContent = res.note && pageMode === 'static' ? res.note : `Followed ${res.person?.name || 'feed'}.`;
        } else {
          const res = await api('/api/import-twitter', { rawText: raw });
          if (res.added?.length) {
            $('quickFollowInput').value = '';
            const names = res.added.map((p: any) => p.name).join(', ');
            await reloadAll(); renderSheet();
            if ($('followMsg')) $('followMsg').textContent = `Followed ${names}.` + (res.notes?.length ? ' ' + res.notes.join(' ') : '');
          } else msg.textContent = (res.notes || ['Could not find a public feed for that handle.']).join(' ');
        }
      } catch (err: any) { msg.classList.add('is-error'); msg.textContent = err.message; }
    }));

    $('copyFollowPromptBtn')?.addEventListener('click', run(async (e: Event) => {
      const btn = e.currentTarget as HTMLElement;
      await copyToClipboard(btn.dataset.prompt || '');
      flashButton(btn, 'Copied');
    }));

    $('bulkImportBtn')?.addEventListener('click', run(async () => {
      const rawText = $('bulkHandlesInput')?.value.trim();
      const msg = $('extraMsg') || $('followMsg');
      if (!rawText) return;
      msg.classList.remove('is-error'); msg.textContent = 'Importing…';
      try {
        const res = await api('/api/import-twitter', { rawText });
        const summary = (res.added?.length ? `Added ${res.added.length}. ` : '') + (res.notes || []).join(' ');
        if (res.added?.length) {
          $('bulkHandlesInput').value = '';
          await reloadAll(); renderSheet();
          if ($('followMsg')) $('followMsg').textContent = summary;
        } else msg.textContent = summary;
      } catch (err: any) { msg.classList.add('is-error'); msg.textContent = err.message; }
    }));

    $('peopleFilterInput')?.addEventListener('input', (e: Event) => {
      state.peopleFilter = (e.target as HTMLInputElement).value;
      const lists = $('followsLists');
      if (lists) { lists.innerHTML = renderFollowsListsHtml(); bindFollowsViewToggle(); }
    });

    $('exportJsonBtn')?.addEventListener('click', (e: Event) => {
      const backup = {
        exportedAt: new Date().toISOString(),
        notifications: local.notifications,
        tasteText: state.tasteText,
        discoveryPerFollow: state.discoveryPerFollow,
        following: state.people.filter((p: any) => p.hop === 1 && !p.muted).map((p: any) => ({ id: p.id, name: p.name, handle: p.handle, sources: p.sources.map((s: any) => s.uri) })),
        muted: mutedPeople().map((p: any) => p.id)
      };
      downloadText('murphyland-backup.json', JSON.stringify(backup, null, 2), 'application/json');
      flashButton(e.currentTarget, 'Saved');
    });

    $('importYoutubeCsvInput')?.addEventListener('change', run(async (e: Event) => {
      const input = e.target as HTMLInputElement;
      const file = input.files?.[0];
      if (!file) return;
      try {
        const channels = parseYouTubeSubscriptionsCsv(await file.text());
        if (!channels.length) throw new Error('No YouTube channels found. Export subscriptions.csv from Google Takeout.');
        const existingUris = new Set(state.people.filter((p: any) => p.hop === 1 && !p.muted).flatMap((p: any) => (p.sources || []).map((s: any) => s.uri)));
        let added = 0, skipped = 0, failed = 0;
        for (const ch of channels) {
          if (existingUris.has(ch.feedUri)) { skipped++; continue; }
          try { await api('/api/follow', { uri: ch.feedUri, name: ch.title }); added++; existingUris.add(ch.feedUri); }
          catch { failed++; }
        }
        await reloadAll(); renderSheet();
        const msg = $('extraMsg') || $('followMsg');
        if (msg) {
          msg.classList.remove('is-error');
          msg.textContent = `Imported ${added} YouTube channel${added === 1 ? '' : 's'}${skipped ? ` (${skipped} already followed)` : ''}${failed ? ` (${failed} skipped)` : ''}.`;
        }
      } finally { input.value = ''; }
    }));

    $('importJsonInput')?.addEventListener('change', run(async (e: Event) => {
      const input = e.target as HTMLInputElement;
      const file = input.files?.[0];
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Backup file must be a JSON object.');
        if (data.notifications && typeof data.notifications === 'object') local.notifications = sanitizeNotifications(data.notifications, local.notifications);
        saveLocal(local);
        let synced = 0, failed = 0;
        if (typeof data.tasteText === 'string') { try { await api('/api/taste', { tasteText: data.tasteText }); synced++; } catch { failed++; } }
        if (Number.isInteger(data.discoveryPerFollow)) { try { await api('/api/settings', { discoveryPerFollow: data.discoveryPerFollow }); synced++; } catch { failed++; } }
        if (Array.isArray(data.following)) {
          for (const f of data.following) {
            const uris = Array.isArray(f?.sources) ? f.sources.filter((u: unknown) => typeof u === 'string' && safeUrl(u) !== '#') : [];
            if (f?.id && state.peopleById.has(f.id)) { try { await api('/api/follow', { personId: f.id }); synced++; } catch { failed++; } }
            else for (const uri of uris) {
              try { await api('/api/follow', { uri, name: typeof f.name === 'string' ? f.name : undefined, handle: typeof f.handle === 'string' ? f.handle : undefined }); synced++; }
              catch { failed++; }
            }
          }
        }
        if (Array.isArray(data.muted) && data.muted.length) {
          await loadGraph();
          for (const pid of data.muted) if (typeof pid === 'string' && state.peopleById.has(pid)) {
            try { await api('/api/unfollow', { personId: pid, action: 'mute' }); synced++; } catch { failed++; }
          }
        }
        await reloadAll(); renderSheet();
        const msg = $('followMsg');
        if (msg) {
          if (failed && !synced) { msg.classList.add('is-error'); msg.textContent = 'Saved local settings, but could not sync follows.'; }
          else msg.textContent = failed ? `Imported backup (${synced} synced, ${failed} skipped).` : 'Imported backup.';
        }
      } finally { input.value = ''; }
    }));

    $('sheetTasteForm')?.addEventListener('submit', run(async (e: Event) => {
      e.preventDefault();
      await saveTaste($('sheetTasteInput').value.trim());
      if (!$('sheet')?.hidden && state.sheetTab === 'taste') renderSheet();
      if ($('sheetTasteMsg')) { $('sheetTasteMsg').classList.remove('is-error'); $('sheetTasteMsg').textContent = 'Saved.'; }
    }));

    $('sheetTasteCommitBtn')?.addEventListener('click', run(async () => {
      const text = $('sheetTasteInput')?.value.trim() ?? state.tasteText;
      if (text !== state.tasteText) await saveTaste(text);
      const res = await commitAdminChanges();
      if (res && $('sheetTasteMsg')) {
        $('sheetTasteMsg').classList.remove('is-error');
        $('sheetTasteMsg').textContent = res.alreadySynced ? 'Already synced with GitHub.' : `Committed ${res.shortSha || ''} to GitHub.`;
      }
    }));

    $('resetLocalDraftBtn')?.addEventListener('click', run(async () => {
      if (staticEngine) { staticEngine.discardDraft(); saveDraftStorage(null); }
      await reloadAll(); renderSheet();
      if ($('sheetTasteMsg')) $('sheetTasteMsg').textContent = 'Reset to published defaults.';
    }));

    $('sheetRerankBtn')?.addEventListener('click', run(async () => {
      state.rerankDirty = false;
      await loadFeed(); renderSheet();
      if ($('votesMsg')) $('votesMsg').textContent = 'Feed re-ranked.';
    }));

    $('signalsEnabledCheck')?.addEventListener('change', run(async (e: Event) => {
      userSignals.enabled = (e.target as HTMLInputElement).checked;
      saveUserSignals(userSignals);
      if (userSignals.enabled) observeImpressions();
      else { if (impIo) impIo.disconnect(); for (const t of impTimers.values()) clearTimeout(t); impTimers.clear(); }
      await reloadAll(); renderSheet();
    }));

    $('clearSignalsBtn')?.addEventListener('click', run(async () => {
      userSignals = clearUserSignals(undefined, userSignals.enabled);
      sessionImpressed.clear();
      pendingOpen = null;
      await reloadAll(); renderSheet();
      if ($('votesMsg')) $('votesMsg').textContent = 'Cleared browser reading history.';
    }));

    $('resetVotesBtn')?.addEventListener('click', run(async () => {
      if (!state.resetArmed) {
        state.resetArmed = true; renderSheet();
        clearTimeout(state.resetTimer);
        state.resetTimer = setTimeout(() => { state.resetArmed = false; if (state.sheetTab === 'taste') renderSheet(); }, 5000);
        return;
      }
      clearTimeout(state.resetTimer); state.resetArmed = false;
      const res = await api('/api/taste', { resetVotes: true });
      state.model = res.modelSummary || {}; state.rerankDirty = false;
      await loadFeed(); renderSheet();
      if ($('votesMsg')) $('votesMsg').textContent = 'Votes cleared.';
    }));

    $('notifyModeGroup')?.addEventListener('click', (e: MouseEvent) => {
      const b = (e.target as Element).closest('button[data-nmode]') as HTMLElement | null;
      if (!b) return;
      local.notifications.channel = b.dataset.nmode === 'agent' ? 'agent' : 'browser';
      saveLocal(local); renderSheet();
    });
    $('agentCadenceGroup')?.addEventListener('click', (e: MouseEvent) => {
      const b = (e.target as Element).closest('button[data-cadence]') as HTMLElement | null;
      if (!b) return;
      local.notifications.agentCadence = b.dataset.cadence === 'weekly' ? 'weekly' : 'daily';
      saveLocal(local); renderSheet();
    });
    $('notifyFeedUrl')?.addEventListener('input', (e: Event) => {
      local.notifications.feedUrl = (e.target as HTMLInputElement).value.trim();
      saveLocal(local);
      const box = $('agentPromptBox');
      if (box) box.textContent = buildAgentDigestPrompt(local.notifications.feedUrl, local.notifications.agentCadence);
    });
    $('enableBrowserNotifyBtn')?.addEventListener('click', run(async () => {
      if (!('Notification' in window)) throw new Error('This browser does not support notifications.');
      const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
      if (perm !== 'granted') { renderSheet(); throw new Error('Browser notification permission was denied.'); }
      local.notifications.channel = 'browser'; local.notifications.browserEnabled = true; saveLocal(local);
      const top = state.items[0];
      new Notification(`${brandName} notifications enabled`, { body: top ? `${top.author?.name}: ${top.title}` : 'Your daily edition is ready.' });
      renderSheet();
    }));
    $('disableBrowserNotifyBtn')?.addEventListener('click', () => { local.notifications.browserEnabled = false; saveLocal(local); renderSheet(); });
    $('testNotifyBtn')?.addEventListener('click', run(async (e: Event) => {
      if (!('Notification' in window) || Notification.permission !== 'granted') throw new Error('Enable browser notifications first.');
      const top = state.items[0];
      new Notification(`${brandName} digest`, { body: top ? `${top.author?.name}: ${top.title}` : 'Your daily edition is ready.' });
      flashButton(e.currentTarget, 'Sent');
    }));
    $('copyPromptBtn')?.addEventListener('click', run(async (e: Event) => {
      await copyToClipboard($('agentPromptBox')?.textContent || '');
      flashButton(e.currentTarget, 'Copied');
    }));
  }

  function downloadText(filename: string, content: string, type: string) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type }));
    a.download = filename; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /* ---------- Actions & data loading ---------- */

  function triggerFeelingLucky() {
    const pool = (pageMode === 'static' && staticEngine)
      ? staticEngine.lucky()
      : (state.luckyPool?.candidates?.length
          ? state.luckyPool
          : buildLuckyPool(
              state.items.length ? state.items : (local.cache?.feed?.items || []),
              state.people,
              parseTaste(state.tasteText)
            ));
    const pick = pickLuckyTarget(pool, {
      excludeKeys: state.recentLuckyKeys,
      lastKey: state.recentLuckyKeys.at(-1) || '',
      lastBucket: state.lastLuckyBucket,
      lastAuthorId: state.lastLuckyAuthorId
    });
    if (!pick) { reportError('No taste picks or connections loaded yet.'); return; }
    state.recentLuckyKeys = [...state.recentLuckyKeys.filter((k: string) => k !== pick.key), pick.key].slice(-15);
    state.lastLuckyId = pick.authorId || pick.key;
    state.lastLuckyBucket = pick.bucket;
    state.lastLuckyAuthorId = pick.authorId || '';
    if (pick.itemId && userSignals.enabled) {
      recordItemOpen(userSignals, pick.itemId);
      saveUserSignals(userSignals);
      pendingOpen = { id: pick.itemId, at: Date.now() };
    }
    window.open(pick.url, '_blank', 'noopener,noreferrer');
  }

  async function saveTaste(text: string) {
    const res = await api('/api/taste', { tasteText: text });
    state.tasteText = typeof res.tasteText === 'string' ? res.tasteText : text;
    if (res.modelSummary) state.model = res.modelSummary;
    if (pageMode !== 'static') void loadLuckyPool();
    if (state.sort === 'curated') await loadFeed();
  }

  const SLATE_FACTOR_RE = /^(?:Feed diversity|Feed variety|Rhythm|Topic variety) · /;

  function applyRescoredItem(item: any, next: { score: number; blame: any }) {
    const slateFactors = (item.blame?.factors || []).filter((f: any) => SLATE_FACTOR_RE.test(String(f?.label || '')));
    const slateAdj = slateFactors.reduce((sum: number, f: any) => sum + (Number(f?.delta) || 0), 0);
    item.score = Math.round((next.score + slateAdj) * 100) / 100;
    item.blame = slateFactors.length
      ? { ...next.blame, factors: [...(next.blame?.factors || []), ...slateFactors] }
      : next.blame;
  }

  async function castVote(itemId: string, value: number) {
    const item = state.items.find((i: any) => i.id === itemId);
    if (!item) return;
    const prev = item.vote || 0, next = prev === value ? 0 : value;
    item.vote = next; if (!patchFeedItem(itemId)) renderFeed();
    const useShuffle = !state.editionDate && state.sort === 'curated' && !state.author;
    const payload: Record<string, any> = {
      itemId,
      vote: next,
      visibleIds: state.editionDate ? [itemId] : state.items.slice(0, 60).map((i: any) => i.id).filter(Boolean)
    };
    if (useShuffle) {
      if (state.feedSeed) payload.seed = state.feedSeed;
      if (state.prevShownIds.length) payload.seen = state.prevShownIds;
    }
    try {
      const res = await api('/api/vote', payload);
      state.model = res.modelSummary || state.model;
      if (!state.editionDate && state.sort === 'curated' && !state.author) {
        if (prev === 0 && next !== 0) state.rawOffset = Math.max(0, state.rawOffset - 1);
        else if (prev !== 0 && next === 0) state.rawOffset += 1;
      }
      state.rerankDirty = state.sort === 'curated' && !state.editionDate;
      if (pageMode !== 'static') void loadLuckyPool();
      const updated = res.updated && typeof res.updated === 'object' ? res.updated : null;
      let patchedVoted = false;
      if (updated) {
        for (const row of state.items) {
          const fresh = updated[row.id];
          if (!fresh || typeof fresh.score !== 'number' || !fresh.blame) continue;
          const prevScore = row.score;
          const prevFactors = row.blame?.factors?.length ?? 0;
          applyRescoredItem(row, fresh);
          if (row.id === itemId) {
            patchedVoted = patchFeedItem(row.id);
          } else if (row.score !== prevScore || state.openWhy.has(row.id) || (row.blame?.factors?.length ?? 0) !== prevFactors) {
            patchFeedItem(row.id);
          }
        }
      }
      if (!patchedVoted && !patchFeedItem(itemId)) renderFeed();
    } catch (err) { item.vote = prev; if (!patchFeedItem(itemId)) renderFeed(); throw err; }
  }

  async function graphAction(action: string, personId: string) {
    if (action === 'follow') await api('/api/follow', { personId });
    else await api('/api/unfollow', { personId, action });
    if ((action === 'mute' || action === 'unfollow') && state.author === personId) { state.author = ''; persistPrefs(); }
    await reloadAll();
    if (!$('sheet')?.hidden) renderSheet();
  }

  async function exportOurSpaceXml(triggerEl: any = null) {
    const buildDynamic = () => buildClientOurSpaceXml({
      name: displayName(),
      siteUrl: state.peopleById.get(state.me?.id)?.siteUrl || '',
      feedUri: local.notifications.feedUrl || state.me?.feedUri || '',
      tasteText: state.tasteText,
      following: state.people.filter((p: any) => p.hop === 1 && !p.muted).flatMap((p: any) => (p.sources || []).map((s: any) => s.uri)),
      items: pageMode === 'static' && staticEngine
        ? staticEngine.ownItems()
        : (local.cache?.feed?.items || state.items).filter((i: any) => i.blame?.hop === 0 || i.author?.id === state.me?.id)
    });
    if (pageMode === 'static' && staticEngine?.getDiff().dirty) {
      downloadText('rss.xml', buildDynamic(), 'application/xml'); flashButton(triggerEl, 'Exported'); return;
    }
    try {
      const res = await fetch(pageMode === 'static' ? './rss.xml' : '/api/export/rss.xml');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      downloadText('rss.xml', await res.text(), 'application/xml');
    } catch { downloadText('rss.xml', buildDynamic(), 'application/xml'); }
    flashButton(triggerEl, 'Exported');
  }

  function rotateFeedWindow() {
    if (state.items.length && !state.editionDate && state.sort === 'curated' && !state.author) {
      state.prevShownIds = state.items.slice(0, PAGE_SIZE).map((i: any) => i.id).filter(Boolean);
      savePrevShown(state.prevShownIds);
    }
    state.feedSeed = nextFeedSeed();
  }

  function resetHome() {
    closeSheet(); closeAdminModal();
    for (const p of [...openPickers]) p.close();
    rotateFeedWindow();
    state.mode = 'edition'; state.sort = 'curated'; state.hop = 'all'; state.kind = 'all'; state.author = '';
    state.editionDate = null; state.openWhy.clear(); state.rerankDirty = false; state.statusError = '';
    persistPrefs(); syncEditionUrl(); renderEditionNav(); syncControls();
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'auto' });
    return loadFeed();
  }

  async function loadEditions() {
    try {
      const data = await api('/api/editions');
      if (Array.isArray(data.dates)) state.editionDates = data.dates;
      if (typeof data.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.today)) state.todayDate = data.today;
    } catch {}
    const tl = activeTimeline(), latest = tl.at(-1);
    if (state.editionDate && (!tl.includes(state.editionDate) || state.editionDate === latest)) {
      state.editionDate = null; syncEditionUrl();
    }
    renderEditionNav();
  }

  async function loadGraph() {
    try {
      const data = await api('/api/graph');
      state.offline = false;
      state.me = data.me || null;
      state.people = Array.isArray(data.people) ? data.people : [];
      state.peopleById = new Map(state.people.map((p: any) => [p.id, p]));
      state.tasteText = data.me?.tasteText ?? state.tasteText;
      state.discoveryPerFollow = clampDiscoveryLimit(data.settings?.discoveryPerFollow, state.discoveryPerFollow);
      state.model = data.modelSummary || {};
      if (data.semanticModel !== undefined) state.semanticModel = data.semanticModel || null;
      local.cache = { ...(local.cache || {}), graph: data };
      saveLocal(local);
    } catch {
      if (local.cache?.graph) {
        const data = local.cache.graph;
        state.offline = true; state.me = data.me || null;
        state.people = Array.isArray(data.people) ? data.people : [];
        state.peopleById = new Map(state.people.map((p: any) => [p.id, p]));
        state.tasteText = data.me?.tasteText ?? '';
        state.discoveryPerFollow = clampDiscoveryLimit(data.settings?.discoveryPerFollow, state.discoveryPerFollow);
        state.model = data.modelSummary || {};
      }
    }
    renderBrandLogo(); posterPickerCtrl?.sync(); renderMutedTriggers(); renderAdminControls(); syncControls();
    if (!state.loading && state.items.length) renderFeed();
  }

  function filterOfflineItems(rawItems: any[]) {
    const scoped = dedupeItems(rawItems || []).filter((item: any) => {
      const { hop } = resolveItemHop(item, { meId: state.me?.id || '', peopleById: state.peopleById });
      if (state.sort === 'curated' && !state.author && item.vote) return false;
      if (state.hop !== 'all' && String(hop) !== state.hop) return false;
      if (state.author && item.author?.id !== state.author) return false;
      return true;
    });
    state.kindCounts = countFeedKinds(scoped);
    const filtered = state.kind === 'all' ? scoped : scoped.filter((item: any) => matchesKindFilter(item, [state.kind]));
    return state.sort === 'chronological'
      ? filtered.sort((a: any, b: any) => (b.publishedAt || '').localeCompare(a.publishedAt || ''))
      : filtered.sort((a: any, b: any) => (Number(b.score) || 0) - (Number(a.score) || 0));
  }

  async function loadFeed({ append = false } = {}) {
    if (append && (state.loadingMore || state.loading || !state.hasMore)) return;
    const seq = ++state.seq;
    state.statusError = '';
    const prevItems = append ? state.items.slice() : [];
    const startedAt = append ? Date.now() : 0;
    if (append) {
      state.loadingMore = true;
      renderFeedStatus();
      renderFeedFooter();
    } else {
      state.loading = true;
      state.loadingMore = false;
      state.rerankDirty = false;
      renderFeed();
    }
    const offset = append ? state.rawOffset : 0;
    const params = new URLSearchParams({ sort: state.sort, limit: String(PAGE_SIZE), offset: String(offset), hop: state.hop, kind: state.kind });
    if (state.author) params.set('author', state.author);
    if (state.editionDate) params.set('edition', state.editionDate);
    else if (state.sort === 'curated' && !state.author) {
      if (state.feedSeed) params.set('seed', String(state.feedSeed));
      if (state.prevShownIds.length) params.set('seen', state.prevShownIds.join(','));
    }
    try {
      const data = await api('/api/feed?' + params.toString());
      if (seq !== state.seq) return;
      if (append && state.mode === 'edition' && !prefersReducedMotion()) {
        const remaining = MIN_EDITION_APPEND_MS - (Date.now() - startedAt);
        if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
        if (seq !== state.seq) return;
      }
      state.offline = false;
      const incoming = Array.isArray(data.items) ? data.items : [];
      state.rawOffset = offset + incoming.length;
      state.items = dedupeItems(append ? [...state.items, ...incoming] : incoming);
      state.total = Number(data.total ?? state.items.length);
      state.hasMore = Boolean(data.hasMore);
      if (data.kindCounts && typeof data.kindCounts === 'object') {
        state.kindCounts = data.kindCounts;
        kindPickerCtrl?.sync();
      }
      if (!state.editionDate && typeof data.tasteText === 'string') state.tasteText = data.tasteText;
      if (!state.editionDate && state.hop === 'all' && state.kind === 'all' && !state.author) {
        if (!append && state.sort === 'curated' && state.items.length) {
          savePrevShown(state.items.slice(0, PAGE_SIZE).map((i: any) => i.id).filter(Boolean));
        }
        const cachedItems = dedupeItems([...(append ? (local.cache?.feed?.items || []) : []), ...state.items]).slice(0, 120);
        local.cache = { ...(local.cache || {}), feed: { ...data, items: cachedItems } };
        saveLocal(local);
      }
    } catch (err: any) {
      if (seq !== state.seq) return;
      if (!append && !state.editionDate && local.cache?.feed) {
        state.offline = true;
        const matched = filterOfflineItems(local.cache.feed.items);
        state.items = state.mode === 'edition' ? matched.slice(0, PAGE_SIZE) : matched;
        state.rawOffset = state.items.length; state.total = matched.length; state.hasMore = state.items.length < matched.length;
      } else state.statusError = err.message;
    } finally {
      if (seq === state.seq) {
        state.loading = false;
        state.loadingMore = false;
        if (append) appendFeedItems(prevItems);
        else renderFeed();
      }
    }
  }

  let liveRefreshing = false;
  async function refreshLiveFeeds({ force = false } = {}) {
    if (liveRefreshing || state.editionDate) return;
    const btn = $('liveRefreshBtn');
    if (pageMode !== 'static') {
      if (!force) return;
      liveRefreshing = true;
      if (btn) { btn.classList.add('is-spinning'); btn.disabled = true; }
      try {
        rotateFeedWindow();
        await api('/api/refresh', {});
        await reloadAll();
      } finally {
        liveRefreshing = false;
        if (btn) { btn.classList.remove('is-spinning'); btn.disabled = false; }
      }
      return;
    }
    const cached = loadLiveCache();
    if (!force && cached && Date.now() - cached.fetchedAt < LIVE_CACHE_TTL_MS) return;
    liveRefreshing = true;
    if (btn) { btn.classList.add('is-spinning'); btn.disabled = true; }
    let refreshedFeed = false;
    try {
      if (force) rotateFeedWindow();
      const engine = await ensureStaticEngine();
      const { graph, items } = engine.liveContext();
      const res = await fetchLiveFeeds(graph, items);
      if (res.items.length) {
        const merged = engine.mergeLiveItems(res.items, res.fetchedAt);
        saveLiveCache({ fetchedAt: Date.now(), items: res.items, refreshedSources: res.refreshedSources });
        if (btn) {
          btn.title = force
            ? `Live updated (${res.refreshedSources} sources · ${merged.added} new)`
            : `Live cache ready (${merged.added} new — click to refresh)`;
        }
        // Never reorder the visible feed out from under the reader on background boot refresh
        if (force) { await loadFeed(); refreshedFeed = true; }
      }
    } catch {
      // Live refresh is best-effort; cached bundle remains visible
    } finally {
      if (force && !refreshedFeed) await loadFeed();
      liveRefreshing = false;
      if (btn) { btn.classList.remove('is-spinning'); btn.disabled = false; }
    }
  }

  async function loadLuckyPool() {
    if (pageMode === 'static') {
      if (staticEngine) state.luckyPool = staticEngine.lucky();
      return;
    }
    try {
      const data = await api('/api/lucky');
      if (data && Array.isArray(data.candidates)) {
        state.luckyPool = data;
        local.cache = { ...(local.cache || {}), lucky: data };
        saveLocal(local);
      }
    } catch {
      if (!state.luckyPool && local.cache?.lucky) state.luckyPool = local.cache.lucky;
    }
  }

  function scheduleLuckyWarmup() {
    if (pageMode === 'static') {
      const warm = () => { if (staticEngine) state.luckyPool = staticEngine.lucky(); };
      if (typeof (globalThis as any).requestIdleCallback === 'function') (globalThis as any).requestIdleCallback(warm, { timeout: 1500 });
      else setTimeout(warm, 200);
    } else {
      void loadLuckyPool();
    }
  }

  const reloadAll = () => Promise.all([loadGraph(), loadFeed()]).then(res => { scheduleLuckyWarmup(); return res; });
  const applyFilterChange = () => { state.statusError = ''; persistPrefs(); syncControls(); return loadFeed(); };

  function bindEvents() {
    renderEditionNav(); renderAdminControls();
    document.addEventListener('keydown', createKonamiDetector(() => openAdminModal()));

    $('closeAdminBtn')?.addEventListener('click', closeAdminModal);
    $('prevEditionBtn')?.addEventListener('click', run(() => stepEdition(-1)));
    $('nextEditionBtn')?.addEventListener('click', run(() => stepEdition(1)));
    $('todayEditionBtn')?.addEventListener('click', run(() => goToEdition(null)));
    $('brandHome')?.addEventListener('click', run((e: MouseEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault(); return resetHome();
    }));

    hopPickerCtrl = mountPicker({
      wrapId: 'hopPick', inputId: 'hopPicker',
      getOptions: () => [{ value: 'all', text: 'All reach' }, { value: '1', text: '1st' }, { value: '2', text: '2nd' }, { value: '0', text: 'Mine' }],
      getValue: () => state.hop, onSelect: (v: string) => { state.hop = v || 'all'; run(applyFilterChange)(); }
    });
    kindPickerCtrl = mountPicker({
      wrapId: 'kindPick', inputId: 'kindPicker',
      getOptions: () => KINDS
        .filter(([value]) => value === 'all' || value === state.kind || !state.kindCounts || (state.kindCounts[value] ?? 0) > 0)
        .map(([value, text]) => ({ value, text: value === 'all' ? 'All types' : text })),
      getValue: () => state.kind, onSelect: (v: string) => { state.kind = v || 'all'; run(applyFilterChange)(); }
    });
    posterPickerCtrl = mountPicker({
      wrapId: 'posterPick', inputId: 'posterPicker', clearId: 'posterClearBtn', search: true,
      getOptions: (q: string) => filterPostersFzf(q, state.people, { displayName: displayName() }),
      getValue: () => state.author, onSelect: (v: string) => { state.author = v || ''; run(applyFilterChange)(); }
    });
    sortPickerCtrl = mountPicker({
      wrapId: 'sortPick', inputId: 'sortPicker',
      getOptions: () => [{ value: 'curated', text: 'Curated' }, { value: 'chronological', text: 'Chronological' }],
      getValue: () => state.sort, onSelect: (v: string) => { state.sort = v === 'chronological' ? 'chronological' : 'curated'; run(applyFilterChange)(); }
    });

    window.addEventListener('resize', () => { for (const p of [...openPickers]) p.close(); });
    window.addEventListener('scroll', e => { for (const p of [...openPickers]) if (!(e.target instanceof Node && p.contains(e.target))) p.close(); }, true);

    $('themeBtn')?.addEventListener('click', () => { state.theme = nextTheme(state.theme, Boolean(darkMedia?.matches)); persistPrefs(); applyTheme(); });
    darkMedia?.addEventListener?.('change', applyTheme);
    $('luckyBtn')?.addEventListener('click', triggerFeelingLucky);

    $('endlessToggle')?.addEventListener('change', run((e: Event) => {
      state.mode = (e.target as HTMLInputElement).checked ? 'endless' : 'edition';
      persistPrefs(); syncControls();
      if (state.mode === 'edition' && state.items.length > PAGE_SIZE) return loadFeed();
      renderFeedFooter();
    }));

    $('compactToggle')?.addEventListener('change', (e: Event) => {
      state.compact = (e.target as HTMLInputElement).checked;
      persistPrefs(); syncControls();
    });

    $('liveRefreshBtn')?.addEventListener('click', run(() => refreshLiveFeeds({ force: true })));

    $('filtersToggleBtn')?.addEventListener('click', () => {
      const meta = $('feedMeta'), btn = $('filtersToggleBtn');
      if (!meta || !btn) return;
      const open = meta.classList.toggle('filters-open');
      btn.setAttribute('aria-expanded', String(open));
    });

    $('closeSheetBtn')?.addEventListener('click', closeSheet);
    $('sheetBackdrop')?.addEventListener('click', () => { closeSheet(); closeAdminModal(); });
    $('sheetTabs')?.addEventListener('click', (e: MouseEvent) => {
      const tab = (e.target as Element).closest('[data-tab]') as HTMLElement | null;
      if (!tab) return;
      state.sheetTab = tab.dataset.tab; renderSheet();
    });

    const finishPendingDwell = () => {
      if (!pendingOpen || !userSignals.enabled) { pendingOpen = null; return; }
      const dwellSec = Math.round((Date.now() - pendingOpen.at) / 1000);
      if (dwellSec >= 2) {
        recordItemDwell(userSignals, pendingOpen.id, dwellSec);
        saveUserSignals(userSignals);
      }
      pendingOpen = null;
    };
    const markInteracted = () => {
      if (hasInteracted) return;
      hasInteracted = true;
      observeImpressions();
    };
    window.addEventListener('scroll', () => {
      if (window.scrollY > 80) markInteracted();
      maybePreloadMore();
    }, { passive: true });
    document.addEventListener('pointerdown', markInteracted, { passive: true, once: true });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') finishPendingDwell();
      else cancelImpressionTimers();
    });
    window.addEventListener('focus', finishPendingDwell);

    document.addEventListener('play', (e: Event) => {
      const el = e.target as Element | null;
      if (!el || el.tagName !== 'AUDIO' || !userSignals.enabled || state.editionDate) return;
      const cardId = (el.closest('#feedList .entry[data-id]') as HTMLElement | null)?.dataset.id || '';
      const item = state.items.find((i: any) => i.id === cardId);
      if (!item) return;
      const { hop } = resolveItemHop(item, { meId: state.me?.id || '', peopleById: state.peopleById });
      const authorId = item.author?.id ?? item.authorId ?? '';
      recordItemOpen(userSignals, cardId, featuresFor({ ...item, authorId, tags: item.tags ?? [] }, hop ?? 2));
      recordItemDwell(userSignals, cardId, 95);
      saveUserSignals(userSignals);
    }, true);

    document.addEventListener('touchstart', (e: TouchEvent) => {
      lastTouchAt = Date.now();
      touchActive = true;
      if (e.touches.length !== 1) { touchMoved = true; return; }
      const t = e.touches[0];
      touchMoved = false;
      suppressClickUntil = 0;
      touchStartX = t.clientX;
      touchStartY = t.clientY;
      touchScrollX = window.scrollX;
      touchScrollY = window.scrollY;
    }, { capture: true, passive: true });
    document.addEventListener('touchmove', (e: TouchEvent) => {
      if (!touchActive || touchMoved) return;
      if (e.touches.length !== 1) { touchMoved = true; return; }
      const t = e.touches[0];
      if (
        Math.hypot(t.clientX - touchStartX, t.clientY - touchStartY) > TOUCH_DRAG_PX
        || Math.abs(window.scrollX - touchScrollX) > TOUCH_SCROLL_PX
        || Math.abs(window.scrollY - touchScrollY) > TOUCH_SCROLL_PX
      ) {
        touchMoved = true;
      }
    }, { capture: true, passive: true });
    document.addEventListener('touchend', (e: TouchEvent) => {
      lastTouchAt = Date.now();
      if (e.touches.length > 0) return;
      if (
        touchMoved
        || Math.abs(window.scrollX - touchScrollX) > TOUCH_SCROLL_PX
        || Math.abs(window.scrollY - touchScrollY) > TOUCH_SCROLL_PX
      ) {
        suppressClickUntil = Date.now() + 500;
      }
      touchActive = false;
      touchMoved = false;
    }, { capture: true, passive: true });
    document.addEventListener('touchcancel', () => {
      lastTouchAt = Date.now();
      suppressClickUntil = Date.now() + 500;
      touchActive = false;
      touchMoved = false;
    }, { capture: true, passive: true });
    document.addEventListener('scroll', (e: Event) => {
      if (!touchActive) return;
      const t = e.target;
      const isDoc = t === document || t === document.documentElement || t === document.body;
      if (!isDoc || Math.abs(window.scrollX - touchScrollX) > TOUCH_SCROLL_PX || Math.abs(window.scrollY - touchScrollY) > TOUCH_SCROLL_PX) {
        touchMoved = true;
      }
    }, { capture: true, passive: true });
    document.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.pointerType === 'mouse') suppressClickUntil = 0;
    }, { capture: true, passive: true });
    document.addEventListener('click', (e: MouseEvent) => {
      if (!e.isTrusted || e.detail === 0) return;
      if (touchMoved || (isRecentTouch() && Date.now() < suppressClickUntil)) {
        const el = e.target as Element | null;
        if (el?.closest('audio')) return;
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);

    document.addEventListener('click', run((e: MouseEvent) => {
      const target = e.target as Element;
      for (const p of [...openPickers]) if (!p.contains(target)) p.close();
      if (isRecentTouch()) {
        const tappedCard = target.closest('#feedList .entry') as HTMLElement | null;
        if (tappedCard) {
          tappedCard.classList.add('is-tapped');
          setTimeout(() => tappedCard.classList.remove('is-tapped'), 240);
        }
      }
      const exportXml = target.closest('[data-export-xml]');
      if (exportXml) { e.preventDefault(); return exportOurSpaceXml(exportXml); }
      const cardLink = target.closest('#feedList .entry[data-id] a[href]') as HTMLAnchorElement | null;
      if (cardLink && !cardLink.closest('.why-panel') && !cardLink.classList.contains('entry-origin') && userSignals.enabled && !state.editionDate) {
        const cardId = (cardLink.closest('.entry[data-id]') as HTMLElement | null)?.dataset.id || '';
        const item = state.items.find((i: any) => i.id === cardId);
        if (item) {
          const { hop } = resolveItemHop(item, { meId: state.me?.id || '', peopleById: state.peopleById });
          const authorId = item.author?.id ?? item.authorId ?? '';
          recordItemOpen(userSignals, cardId, featuresFor({ ...item, authorId, tags: item.tags ?? [] }, hop ?? 2));
          saveUserSignals(userSignals);
          pendingOpen = { id: cardId, at: Date.now() };
        }
      }
      const opener = target.closest('[data-open]') as HTMLElement | null;
      if (opener) {
        if (opener.id === 'navMutedBtn') state.followsView = 'muted';
        else if (opener.dataset.open === 'follows') state.followsView = 'following';
        openSheet(opener.dataset.open); return;
      }
      const act = target.closest('[data-act]') as HTMLElement | null;
      if (!act) return;
      const type = act.dataset.act || '';
      const entryId = (act.closest('[data-id]') as HTMLElement | null)?.dataset.id || '';
      const pid = act.dataset.pid || '';
      if (type === 'vote') return castVote(entryId, Number(act.dataset.v));
      if (type === 'why') {
        const opening = !state.openWhy.has(entryId);
        if (opening) state.openWhy.add(entryId); else state.openWhy.delete(entryId);
        const card = act.closest('.entry[data-id]') as HTMLElement | null;
        const item = state.items.find((i: any) => i.id === entryId);
        if (card && item) {
          act.classList.toggle('is-open', opening);
          act.setAttribute('aria-expanded', String(opening));
          card.querySelector('.why-panel')?.remove();
          if (opening) {
            card.insertAdjacentHTML('beforeend', renderWhyHtml(item, { meId: state.me?.id || '', displayName: displayName(), peopleById: state.peopleById }));
          }
        } else if (!patchFeedItem(entryId)) {
          renderFeed();
        }
      }
      else if (type === 'poster' || type === 'poster-close') { state.author = state.author === pid ? '' : pid; if (type === 'poster-close') closeSheet(); return applyFilterChange(); }
      else if (type === 'drop-filter') {
        if (act.dataset.key === 'author') state.author = '';
        else if (act.dataset.key === 'hop') state.hop = 'all';
        else if (act.dataset.key === 'kind') state.kind = 'all';
        return applyFilterChange();
      } else if (type === 'clear-filters') { state.author = ''; state.hop = 'all'; state.kind = 'all'; return applyFilterChange(); }
      else if (['follow', 'unfollow', 'mute', 'unmute'].includes(type)) return graphAction(type, pid);
    }));

    $('feedList')?.addEventListener('animationend', (e: AnimationEvent) => {
      const card = e.target as HTMLElement | null;
      if (card?.classList?.contains('is-entering')) {
        card.classList.remove('is-entering');
        card.style.removeProperty('--enter-i');
      }
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeSheet(); closeAdminModal(); } });
    document.addEventListener('error', e => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement) || !img.dataset.fb) return;
      state.brokenImages.add(img.getAttribute('src') || '');
      if (img.dataset.fb === 'media') {
        const thumb = img.closest('.entry-thumb') as HTMLElement | null;
        if (thumb) {
          const card = thumb.closest('.entry') as HTMLElement | null;
          const aboveViewport = Boolean(card && card.getBoundingClientRect().bottom < 0);
          const beforeH = aboveViewport && card ? card.getBoundingClientRect().height : 0;
          thumb.remove();
          if (aboveViewport && card) {
            const delta = card.getBoundingClientRect().height - beforeH;
            if (Math.abs(delta) > 0.5) window.scrollBy({ top: delta, left: 0, behavior: 'instant' as ScrollBehavior });
          }
        }
      }
      else {
        const span = document.createElement('span');
        span.textContent = initials(img.dataset.name || img.closest('.entry')?.querySelector('.byline-author')?.textContent || '?');
        img.replaceWith(span);
      }
    }, true);
  }

  const bootStartedAt = Date.now();
  const splashImg = $('bootSplash')?.querySelector('img') as HTMLImageElement | null;
  if (splashImg) splashImg.src = ownLogo();
  let splashDismissed = false;
  function dismissBootSplash() {
    if (splashDismissed) return;
    splashDismissed = true;
    const splash = $('bootSplash') as HTMLElement | null;
    const reveal = () => {
      document.documentElement.classList.remove('is-booting');
      if (!splash) return;
      if (prefersReducedMotion()) { splash.hidden = true; return; }
      splash.classList.add('is-leaving');
      const done = () => { splash.hidden = true; splash.classList.remove('is-leaving'); };
      splash.addEventListener('transitionend', done, { once: true });
      setTimeout(done, 320);
    };
    const remaining = prefersReducedMotion() ? 0 : Math.max(0, MIN_BOOT_SPLASH_MS - (Date.now() - bootStartedAt));
    if (remaining > 0) setTimeout(() => requestAnimationFrame(reveal), remaining);
    else requestAnimationFrame(reveal);
  }

  applyTheme(); bindEvents(); syncControls();
  run(async () => {
    try {
      await loadEditions();
      await reloadAll();
    } finally {
      dismissBootSplash();
    }
    if (pageMode === 'static' && !state.editionDate) void refreshLiveFeeds({ force: false });
  })();
}

if (typeof document !== 'undefined') {
  bootReader({ brandName: 'Murphy land' });
}

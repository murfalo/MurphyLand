// SSRF-safe HTTP fetchers, platform feed adapters, live Bluesky/OPML discovery, and Twitter handle resolver.
import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { clampDiscoveryLimit, DEFAULT_DISCOVERY_PER_FOLLOW, isPaperFeedUri, type Person, type RawItem, type Source } from '../web/rank.ts';
import { handleDirectory } from './people.ts';
import { attributes, blogrollLink, excerpt, parseFeed, parseOpml, plainText, webUrl, type ParsedFeed } from './xml.ts';

export const rootDir = resolve(import.meta.dirname, '..');
export const kinds = ['post', 'paper', 'film', 'music', 'anime', 'book', 'video', 'podcast', 'code'] as const;
export const digest = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 20);

export interface FetchOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string, opts: { all: true }) => Promise<Array<{ address: string; family: number }>>;
  timeoutMs?: number;
  accept?: string;
  documents?: Map<string, Promise<{ text: string; url: string }>>;
  detectAdapter?: boolean;
  blueskyLookup?: boolean;
  perFollow?: number;
}

const sourceKinds = new Map(Object.entries({
  Blog: 'post', AOTY: 'music', StoryGraph: 'book', Letterboxd: 'film', MyAnimeList: 'anime',
  'Google Scholar': 'paper', PDB: 'paper', Podcast: 'podcast', GitHub: 'code', Bluesky: 'post'
}).map(([name, kind]) => [name.toLowerCase(), kind]));

/* ---------- SSRF protection ---------- */

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function parseIpv6Hextets(raw: string): number[] | null {
  const ip = raw.toLowerCase();
  let working = ip;
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    const parts = ip.slice(lastColon + 1).split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    working = ip.slice(0, lastColon + 1) + ((parts[0] << 8) | parts[1]).toString(16) + ':' + ((parts[2] << 8) | parts[3]).toString(16);
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const full = [...left, ...Array(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const nums = full.map(h => parseInt(h, 16));
  return nums.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff) ? null : nums;
}

const ipv4FromHextets = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

export function isPrivateIp(rawIp: unknown): boolean {
  const ip = String(rawIp ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').split('%', 1)[0];
  const ver = isIP(ip);
  if (ver === 4) return isPrivateIpv4(ip);
  if (ver !== 6) return false;
  const h = parseIpv6Hextets(ip);
  if (!h) return true;
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    if (h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
    return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
  }
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
  if (h[0] === 0x2002) return isPrivateIpv4(ipv4FromHextets(h[1], h[2]));
  if (h[0] === 0x2001 && (h[1] === 0 || h[1] === 0x0db8)) return true;
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  if (h[0] === 0x0064 && h[1] === 0xff9b) return true;
  if ((h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0 || (h[0] & 0xff00) === 0xff00) return true;
  return false;
}

export function isPublicHost(rawHostname: unknown): boolean {
  const host = String(rawHostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return false;
  if (host === 'localhost' || /\.(?:localhost|local|internal|home\.arpa)$/i.test(host)) return false;
  if (isIP(host)) return !isPrivateIp(host);
  return true;
}

async function assertPublicUrl(uri: string, { fetchImpl = fetch, lookupImpl }: FetchOptions = {}): Promise<string> {
  const normalized = webUrl(uri);
  if (!normalized) throw new Error('A public HTTP or HTTPS URL is required');
  const parsed = new URL(normalized);
  if (!isPublicHost(parsed.hostname)) throw new Error('Private or local network addresses are not allowed');
  const shouldLookup = typeof lookupImpl === 'function' || fetchImpl === fetch;
  if (shouldLookup && !isIP(parsed.hostname.replace(/^\[|\]$/g, ''))) {
    const resolver = lookupImpl ?? (dnsLookup as unknown as NonNullable<FetchOptions['lookupImpl']>);
    let records: Array<{ address: string; family: number }>;
    try { records = await resolver(parsed.hostname, { all: true }); }
    catch { throw new Error('Could not resolve host ' + parsed.hostname); }
    if (!Array.isArray(records) || !records.length) throw new Error('Could not resolve host ' + parsed.hostname);
    for (const rec of records) {
      if (isPrivateIp(rec?.address)) throw new Error('Private or local network addresses are not allowed');
    }
  }
  return normalized;
}

function decodeBody(body: Buffer, encoding: string): string {
  try { return new TextDecoder(encoding).decode(body); }
  catch { return new TextDecoder('utf-8').decode(body); }
}

async function download(
  uri: string,
  { fetchImpl = fetch, lookupImpl, timeoutMs = 15_000, accept = 'application/atom+xml, application/rss+xml, application/xml, text/html, */*' }: FetchOptions = {}
): Promise<{ text: string; url: string }> {
  let current = await assertPublicUrl(uri, { fetchImpl, lookupImpl });
  let response!: Response;
  for (let redirects = 0; redirects <= 5; redirects++) {
    response = await fetchImpl(current, {
      headers: { 'User-Agent': 'MurphyLand/1.0 (personal feed reader)', Accept: accept },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers?.get?.('location');
      await response.body?.cancel();
      if (!location) throw new Error('Redirect without Location header');
      if (redirects === 5) throw new Error('Too many redirects');
      const next = webUrl(location, current);
      if (!next) throw new Error('Redirect target must be an HTTP or HTTPS URL');
      current = await assertPublicUrl(next, { fetchImpl, lookupImpl });
      continue;
    }
    break;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('HTTP ' + response.status + ' from ' + new URL(current).hostname);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) throw new Error('Source exceeds 16 MiB');
    chunks.push(Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks);
  const encoding = /charset=["']?([\w-]+)/i.exec(response.headers.get('content-type') ?? '')?.[1]
    || /<\?xml[^>]*encoding=["']([\w-]+)/i.exec(body.subarray(0, 256).toString())?.[1] || 'utf-8';
  return { text: decodeBody(body, encoding), url: response.url || current };
}

export function documentAt(uri: string, options: FetchOptions = {}): Promise<{ text: string; url: string }> {
  if (!options.documents) return download(uri, options);
  if (!options.documents.has(uri)) options.documents.set(uri, download(uri, options));
  return options.documents.get(uri)!;
}

/* ---------- Platform adapters ---------- */

const channelId = /^UC[\w-]{22}$/;
const youtubeHost = (host: string) => /^(?:(?:www|m)\.)?youtube\.com$/i.test(host);
const youtubeFeed = (id: string) => 'https://www.youtube.com/feeds/videos.xml?channel_id=' + id;
const inputUrl = (input: unknown) => {
  const s = String(input).trim();
  return webUrl(/^(?:(?:www|m)\.)?(?:youtube\.com|scholar\.google\.com|podcasts\.apple\.com)\//i.test(s) ? 'https://' + s : s);
};

export function applePodcastId(input: unknown): string {
  const s = String(input ?? '').trim();
  if (!s) return '';
  const url = webUrl(/^podcasts\.apple\.com\//i.test(s) ? 'https://' + s : s);
  if (!url) return '';
  const u = new URL(url);
  if (!/^(?:podcasts|itunes)\.apple\.com$/i.test(u.hostname)) return '';
  return /\/id(\d{5,15})(?:\/|$)/i.exec(u.pathname)?.[1] || '';
}

export async function resolveApplePodcastFeed(
  input: string,
  options: FetchOptions = {}
): Promise<{ feedUri: string; title: string; artist: string; siteUrl: string }> {
  const id = /^\d{5,15}$/.test(String(input).trim()) ? String(input).trim() : applePodcastId(input);
  if (!id) throw new Error('Expected an Apple Podcasts URL with an id (for example podcasts.apple.com/podcast/id...)');
  const lookupUrl = 'https://itunes.apple.com/lookup?id=' + encodeURIComponent(id) + '&entity=podcast';
  const { text } = await documentAt(lookupUrl, { ...options, accept: 'application/json' });
  let payload: any;
  try { payload = JSON.parse(text); } catch { throw new Error('Apple Podcasts lookup returned unreadable JSON'); }
  const match = (Array.isArray(payload?.results) ? payload.results : []).find((r: any) => webUrl(r?.feedUrl));
  const feedUri = webUrl(match?.feedUrl);
  if (!feedUri) throw new Error('No public RSS feed found for this Apple Podcast.');
  return {
    feedUri,
    title: plainText(match?.collectionName || match?.trackName || ''),
    artist: plainText(match?.artistName || ''),
    siteUrl: webUrl(match?.collectionViewUrl) || 'https://podcasts.apple.com/podcast/id' + id
  };
}

const PODCAST_FEED_RE = /(?:omnycontent\.com\/d\/playlist\/|feeds\.(?:megaphone\.fm|simplecast\.com|transistor\.fm|buzzsprout\.com|acast\.com|captivate\.fm|fireside\.fm|libsyn\.com|npr\.org|redcircle\.com|podiant\.co)\/|anchor\.fm\/s\/[^/]+\/podcast\/rss|\/podcast\.rss(?:[?#]|$)|\.rss(?:[?#]|$))/i;

function podcastLinksInHtml(html: string, docUrl: string): { appleUrl: string; rssUrls: string[] } {
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const base = webUrl(attributes(markup.match(/<base\b[^>]*>/i)?.[0] ?? '').href, docUrl) || docUrl;
  let appleUrl = '';
  const rssUrls: string[] = [];
  const seenRss = new Set<string>();
  for (const [tag] of markup.matchAll(/<a\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const href = webUrl(attributes(tag).href, base);
    if (!href) continue;
    if (!appleUrl && applePodcastId(href)) { appleUrl = href; continue; }
    if (PODCAST_FEED_RE.test(href) && !seenRss.has(href)) {
      seenRss.add(href);
      rssUrls.push(href);
    }
  }
  if (!appleUrl) {
    const rawApple = /https?:\/\/podcasts\.apple\.com\/[^\s"'<>]+\/id\d{5,15}/i.exec(html)?.[0];
    if (rawApple && applePodcastId(rawApple)) appleUrl = webUrl(rawApple);
  }
  return { appleUrl, rssUrls: rssUrls.slice(0, 3) };
}

export async function resolveYouTubeFeed(input: string, options: FetchOptions = {}): Promise<string> {
  const value = String(input).trim();
  if (channelId.test(value)) return youtubeFeed(value);
  const uri = value.startsWith('@') || value.startsWith('/channel/') ? 'https://www.youtube.com/' + value.replace(/^\//, '') : inputUrl(value);
  if (!uri) throw new Error('Expected a YouTube channel URL, handle, or channel ID');
  const url = new URL(uri);
  if (!youtubeHost(url.hostname)) throw new Error('Expected a youtube.com channel');
  const id = url.searchParams.get('channel_id') || /^\/channel\/([^/]+)/.exec(url.pathname)?.[1] || '';
  if (channelId.test(id)) return youtubeFeed(id);
  if (!/^\/(?:@[^/]+|(?:c|user)\/[^/]+)\/?$/.test(url.pathname)) throw new Error('Expected a YouTube channel or @handle URL');
  const { text } = await documentAt(url.href, options);
  for (const [link] of text.matchAll(/<(?:link|meta)\b[^>]*>/gi)) {
    const attrs = attributes(link);
    if (attrs.itemprop?.toLowerCase() === 'channelid' && channelId.test(attrs.content ?? '')) return youtubeFeed(attrs.content);
    if (attrs.rel?.toLowerCase() !== 'canonical') continue;
    const canonical = webUrl(attrs.href, uri);
    const match = canonical && /^\/channel\/(UC[\w-]{22})(?:\/|$)/.exec(new URL(canonical).pathname);
    if (match && youtubeHost(new URL(canonical).hostname)) return youtubeFeed(match[1]);
  }
  const metadataId = /"externalId"\s*:\s*"(UC[\w-]{22})"/.exec(text)?.[1] || /"channelId"\s*:\s*"(UC[\w-]{22})"/.exec(text)?.[1];
  if (metadataId) return youtubeFeed(metadataId);
  throw new Error('No public YouTube channel ID found. Supply the channel RSS URL or /channel/UC… address.');
}

const isScholar = (url: URL) => url.hostname === 'scholar.google.com' && url.pathname === '/citations' && Boolean(url.searchParams.get('user'));
const isGwernIndex = (url: URL) => /^(?:www\.)?gwern\.net$/i.test(url.hostname) && /^\/blog\/index\.md$/i.test(url.pathname);
function openAlexAuthorId(url: URL): string {
  if (/^(?:www\.)?openalex\.org$/i.test(url.hostname)) return /^\/(?:authors\/)?(A\d+)\/?$/i.exec(url.pathname)?.[1]?.toUpperCase() || '';
  if (/^api\.openalex\.org$/i.test(url.hostname) && /^\/works\/?$/i.test(url.pathname)) {
    return /author\.id:(A\d+)/i.exec(url.searchParams.get('filter') ?? '')?.[1]?.toUpperCase() || '';
  }
  return '';
}

export function guessSource(uri: string): Source {
  const url = new URL(uri);
  if (isScholar(url)) return { uri, kind: 'paper', label: 'Google Scholar', adapter: 'scholar' };
  const openAlexId = openAlexAuthorId(url);
  if (openAlexId) {
    return {
      uri: 'https://api.openalex.org/works?filter=author.id:' + openAlexId + ',type:article|preprint&sort=publication_date:desc&per-page=15',
      kind: 'paper', label: 'OpenAlex', adapter: 'openalex'
    };
  }
  if (isPaperFeedUri(uri)) return { uri, kind: 'paper', label: url.hostname.replace(/^www\./, ''), adapter: 'rss' };
  if (isGwernIndex(url)) return { uri, kind: 'post', label: 'Gwern Blog', adapter: 'gwern' };
  if (youtubeHost(url.hostname) && url.searchParams.has('channel_id')) return { uri, kind: 'video', label: 'YouTube', adapter: 'youtube' };
  const ourspace = /\/ourspace\.xml$/i.test(url.pathname);
  return { uri, kind: 'post', label: ourspace ? 'OurSpace XML' : url.hostname, adapter: ourspace ? 'ourspace' : 'rss' };
}

function alternateFeedLink(html: string, docUrl: string): string {
  const prefix = html.slice(0, 8192);
  if (!/<(?:!doctype\s+html|html|head|link)\b/i.test(prefix) || /<(?:[\w.-]+:)?(?:rss|feed)\b/i.test(prefix)) return '';
  const head = html.split(/<\/head>/i, 1)[0];
  const base = webUrl(attributes(head.match(/<base\b[^>]*>/i)?.[0] ?? '').href, docUrl) || docUrl;
  const alternate = [...head.matchAll(/<link\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)].map(([tag]) => attributes(tag))
    .find(a => a.rel?.toLowerCase().split(/\s+/).includes('alternate') && /^application\/(?:rss|atom)\+xml(?:\s*;|$)/i.test(a.type ?? '') && webUrl(a.href, base));
  return alternate ? webUrl(alternate.href, base) : '';
}

export async function discoverFeedUrl(input: string, options: FetchOptions = {}): Promise<Source> {
  const value = String(input).trim();
  const uri = inputUrl(value);
  if (channelId.test(value) || value.startsWith('@') || value.startsWith('/channel/') || (uri && youtubeHost(new URL(uri).hostname))) {
    return guessSource(await resolveYouTubeFeed(value, options));
  }
  if (!uri) throw new Error('Enter an HTTP or HTTPS feed or site URL');
  const parsedUrl = new URL(uri);
  if (isScholar(parsedUrl) || openAlexAuthorId(parsedUrl) || isGwernIndex(parsedUrl)) return guessSource(uri);
  if (applePodcastId(uri)) {
    const resolved = await resolveApplePodcastFeed(uri, options);
    const doc = await documentAt(resolved.feedUri, options);
    const parsed = parseFeed(doc.text, doc.url);
    return { uri: resolved.feedUri, adapter: parsed.adapter, kind: 'podcast', label: parsed.title || resolved.title || 'Podcast' };
  }
  let document = await documentAt(uri, options);
  let sourceUri = uri;
  const prefix = document.text.slice(0, 8192);
  if (/<(?:!doctype\s+html|html|head|link)\b/i.test(prefix) && !/<(?:[\w.-]+:)?(?:rss|feed)\b/i.test(prefix)) {
    const alternate = alternateFeedLink(document.text, document.url);
    let resolvedDoc: { text: string; url: string } | null = null;
    if (alternate) {
      if (youtubeHost(new URL(alternate).hostname) || isScholar(new URL(alternate))) return guessSource(alternate);
      try { resolvedDoc = await documentAt(alternate, options); sourceUri = alternate; } catch {}
    }
    if (!resolvedDoc) {
      const { appleUrl, rssUrls } = podcastLinksInHtml(document.text, document.url);
      if (appleUrl) {
        try {
          const resolved = await resolveApplePodcastFeed(appleUrl, options);
          resolvedDoc = await documentAt(resolved.feedUri, options);
          sourceUri = resolved.feedUri;
        } catch {}
      }
      if (!resolvedDoc) {
        for (const candidate of rssUrls) {
          try { resolvedDoc = await documentAt(candidate, options); sourceUri = candidate; break; } catch {}
        }
      }
    }
    if (!resolvedDoc) throw new Error('This page advertises no RSS or Atom feed. Supply a direct feed URL.');
    document = resolvedDoc;
  }
  const parsed = parseFeed(document.text, document.url);
  return {
    uri: sourceUri, adapter: parsed.adapter, kind: parsed.isPodcast ? 'podcast' : 'post',
    label: parsed.adapter === 'ourspace' ? 'OurSpace XML' : parsed.title || new URL(sourceUri).hostname
  };
}

const identify = (authorId: string, key: string) => digest(authorId + '\n' + key);

export function normalizeFeed(parsed: ParsedFeed, source: Source, authorId: string): RawItem[] {
  const ourspace = parsed.adapter === 'ourspace' || source.adapter === 'ourspace';
  return parsed.items.flatMap(entry => {
    const { videoId } = entry;
    const youtube = typeof videoId === 'string' && /^[\w-]{1,64}$/.test(videoId);
    const sharedSiversLink = authorId === 'derek-sivers' && /\/d\/?$/.test(entry.link);
    const itemUri = (sharedSiversLink && webUrl(entry.id)) || entry.link || (youtube ? 'https://www.youtube.com/watch?v=' + videoId : '') || (entry.audio ? parsed.siteUrl || entry.audio : '');
    if (!itemUri) return [];
    const category = ourspace ? entry.categories.find(tag => sourceKinds.has(tag.toLowerCase())) : undefined;
    const rawBody = plainText((youtube && entry.mediaDescription) || entry.description || entry.content || entry.mediaDescription || entry.title);
    const commentsOnly = Boolean(entry.comments) && /^comments$/i.test(rawBody);
    const body = commentsOnly ? '' : rawBody;
    const title = entry.title || excerpt(body || rawBody, 90) || 'Untitled entry';
    const bookNote = authorId === 'derek-sivers' && (/\/book(?:\/|$)/.test(new URL(itemUri).pathname) || /\bbook (?:notes?|review)\b/i.test([title, ...entry.categories].join(' ')));
    const isVideoItem = youtube && (!source.kind || source.kind === 'post');
    const isPodcastItem = Boolean(entry.audio) && (!source.kind || source.kind === 'post');
    const isPaperItem = isPaperFeedUri(source.uri) && (!source.kind || source.kind === 'post');
    const kind = (category && sourceKinds.get(category.toLowerCase()))
      || (bookNote && 'book')
      || (isPaperItem && 'paper')
      || (isVideoItem && 'video')
      || (isPodcastItem && 'podcast')
      || source.kind || 'post';
    const media: RawItem['media'] = {};
    const image = youtube ? 'https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg' : (entry.image || (entry.audio ? parsed.logo : ''));
    if (image) media.image = image;
    if (entry.audio) media.audio = entry.audio;
    if (entry.duration) media.duration = entry.duration;
    if (entry.rating) media.rating = entry.rating + '/5';
    if (entry.views !== undefined || entry.likes !== undefined || entry.commentsCount !== undefined) {
      media.engagement = {
        ...(entry.views !== undefined ? { views: entry.views } : {}),
        ...(entry.likes !== undefined ? { likes: entry.likes } : {}),
        ...(entry.commentsCount !== undefined ? { comments: entry.commentsCount } : {})
      };
    }
    if (commentsOnly && entry.comments !== itemUri) {
      const commentLabel = /news\.ycombinator\.com$/i.test(new URL(entry.comments).hostname) ? 'Hacker News' : 'Comments';
      media.alsoOn = [{ label: commentLabel, itemUri: entry.comments }];
    }
    if (category?.toLowerCase() === 'aoty') {
      const rating = /\brated\s+(\d{1,3}(?:\.\d+)?)/i.exec(body);
      if (rating) media.rating = rating[1] + '/100';
    }
    if (category && /^(?:storygraph|google scholar|pdb)$/i.test(category) && body) media.venue = body.replace(/^by\s+/i, '');
    const key = entry.id && !/^[a-z][a-z\d+.-]*:/i.test(entry.id) ? source.uri + '\n' + entry.id : entry.id || itemUri;
    return [{
      id: identify(authorId, key), authorId, title, body: excerpt(body), itemUri,
      sourceUri: source.uri, sourceLabel: category || source.label, adapter: ourspace ? 'ourspace' : source.adapter,
      kind, publishedAt: entry.publishedAt, tags: entry.categories, media, live: true
    }];
  });
}

const elements = (html: string, name: string) =>
  [...html.matchAll(new RegExp('<' + name + '\\b([^>]*)>([\\s\\S]*?)<\\/' + name + '\\s*>', 'gi'))]
    .map(([, raw, content]) => ({ attrs: attributes(raw), content }));
const hasClass = (el: { attrs: Record<string, string> }, name: string) => (el.attrs.class ?? '').split(/\s+/).includes(name);

export function parseScholar(html: string, source: Source, authorId: string): RawItem[] {
  const papers: RawItem[] = [];
  for (const row of elements(html, 'tr').filter(el => hasClass(el, 'gsc_a_tr'))) {
    const paper = elements(row.content, 'a').find(el => hasClass(el, 'gsc_a_at'));
    const itemUri = paper && webUrl(paper.attrs.href, source.uri);
    if (!paper || !itemUri) continue;
    const lines = elements(row.content, 'div').filter(el => hasClass(el, 'gs_gray')).map(el => plainText(el.content).replace(/\s+,/g, ','));
    const yearCell = elements(row.content, 'td').find(el => hasClass(el, 'gsc_a_y'));
    const year = /\b(?:19|20)\d{2}\b/.exec(plainText(yearCell?.content ?? ''))?.[0]
      || /class=["'][^"']*gsc_a_h[^"']*["'][^>]*>\s*((?:19|20)\d{2})</i.exec(row.content)?.[1];
    const citation = new URL(itemUri).searchParams.get('citation_for_view') || itemUri;
    const title = plainText(paper.content);
    const venue = lines[1];
    const citedNum = Number(plainText(elements(row.content, 'a').find(el => hasClass(el, 'gsc_a_ac'))?.content ?? ''));
    const media: RawItem['media'] = {
      ...(venue ? { venue } : {}),
      ...(Number.isFinite(citedNum) && citedNum > 0 ? { engagement: { citations: Math.round(citedNum) } } : {})
    };
    papers.push({
      id: identify(authorId, citation), authorId, kind: 'paper', title, body: excerpt(lines.filter(Boolean).join(' · ') || title),
      itemUri, sourceUri: source.uri, sourceLabel: source.label, adapter: 'scholar',
      publishedAt: year ? year + '-01-01T00:00:00.000Z' : null, tags: ['Google Scholar'], media, live: true
    });
  }
  if (!papers.length) throw new Error('Google Scholar returned no readable publication rows');
  return papers;
}

function openAlexAbstract(index: Record<string, number[]> | undefined): string {
  if (!index || typeof index !== 'object') return '';
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) if (Number.isInteger(pos) && pos >= 0 && pos < 120) words[pos] = word;
  }
  return words.filter(Boolean).join(' ');
}

export function parseOpenAlex(jsonText: string | Record<string, unknown>, source: Source, authorId: string): RawItem[] {
  let payload: any;
  try { payload = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText; }
  catch { throw new Error('OpenAlex returned unreadable JSON'); }
  const works = Array.isArray(payload?.results) ? payload.results : [];
  const papers: RawItem[] = [];
  for (const w of works) {
    const title = plainText(w?.display_name || w?.title || '');
    const itemUri = webUrl(w?.doi) || webUrl(w?.primary_location?.landing_page_url) || webUrl(w?.id);
    if (!title || !itemUri) continue;
    const venue = plainText(w?.primary_location?.source?.display_name || '');
    if (/^(?:zenodo|code ocean)\b/i.test(venue)) continue;
    const authors = (Array.isArray(w?.authorships) ? w.authorships : []).map((a: any) => a?.author?.display_name).filter(Boolean);
    const credit = authors.length > 6 ? authors.slice(0, 5).join(', ') + ' et al.' : authors.join(', ');
    const abstract = plainText(openAlexAbstract(w?.abstract_inverted_index));
    const body = excerpt(abstract || [credit, venue].filter(Boolean).join(' · ') || title);
    const publishedAt = /^\d{4}-\d{2}-\d{2}$/.test(w?.publication_date ?? '')
      ? w.publication_date + 'T00:00:00.000Z'
      : (w?.publication_year ? String(w.publication_year) + '-01-01T00:00:00.000Z' : null);
    const tags = (Array.isArray(w?.topics) ? w.topics : []).slice(0, 3).map((t: any) => t?.display_name).filter(Boolean);
    const cited = Number(w?.cited_by_count);
    const media: RawItem['media'] = {
      ...(venue ? { venue } : {}),
      ...(Number.isFinite(cited) && cited > 0 ? { engagement: { citations: Math.round(cited) } } : {})
    };
    papers.push({
      id: identify(authorId, w.id || w.doi || itemUri), authorId, kind: 'paper', title, body,
      itemUri, sourceUri: source.uri, sourceLabel: source.label || 'OpenAlex', adapter: 'openalex',
      publishedAt, tags: tags.length ? tags : ['OpenAlex'], media, live: true
    });
  }
  if (!papers.length) throw new Error('OpenAlex returned no readable publications');
  return papers;
}

export function parseGwernBlogIndex(markdown: string, source: Source, authorId: string): RawItem[] {
  const entries: RawItem[] = [];
  const pattern = /\[\s*(?:`([^`]+)`(?:\{=html\})?|([^\]]+))\s*\]\(([^)\s]+)\)\{#(\d{4}-\d{2}-\d{2})\b/g;
  for (const match of String(markdown ?? '').matchAll(pattern)) {
    const title = plainText(match[1] ?? match[2] ?? '');
    const itemUri = webUrl(match[3], 'https://gwern.net/');
    if (!title || !itemUri) continue;
    entries.push({
      id: identify(authorId, itemUri), authorId, kind: source.kind || 'post', title, body: '',
      itemUri, sourceUri: source.uri, sourceLabel: source.label || 'Gwern Blog', adapter: 'gwern',
      publishedAt: match[4] + 'T00:00:00.000Z', tags: ['Gwern'], media: {}, live: true
    });
  }
  if (!entries.length) throw new Error('Gwern blog index returned no readable entries');
  return entries;
}

export async function fetchSource(source: Source, authorId: string, options: FetchOptions = {}) {
  if (source.adapter === 'scholar') {
    const url = new URL(source.uri);
    url.searchParams.set('hl', 'en');
    url.searchParams.set('sortby', 'pubdate');
    url.searchParams.set('pagesize', '100');
    const { text } = await documentAt(url.href, options);
    return { items: parseScholar(text, source, authorId), metadata: { adapter: 'scholar' } as Record<string, any> };
  }
  if (source.adapter === 'openalex') {
    const { text } = await documentAt(source.uri, { ...options, accept: 'application/json' });
    return { items: parseOpenAlex(text, source, authorId), metadata: { adapter: 'openalex' } as Record<string, any> };
  }
  if (source.adapter === 'gwern') {
    const { text } = await documentAt(source.uri, { ...options, accept: 'text/markdown, text/plain, */*' });
    return { items: parseGwernBlogIndex(text, source, authorId), metadata: { adapter: 'gwern', title: 'Gwern Blog', siteUrl: 'https://gwern.net/' } as Record<string, any> };
  }
  let document: { text: string; url: string } | undefined;
  let effectiveAdapter = source.adapter;
  let effectiveKind = source.kind;
  if (source.adapter === 'rss') {
    const parsedUri = webUrl(source.uri) ? new URL(source.uri) : null;
    if (parsedUri && youtubeHost(parsedUri.hostname) && !parsedUri.searchParams.has('channel_id')) {
      const feedUrl = await resolveYouTubeFeed(source.uri, options);
      document = await documentAt(feedUrl, options);
      effectiveAdapter = 'youtube';
      if (!effectiveKind || effectiveKind === 'post') effectiveKind = 'video';
    } else if (applePodcastId(source.uri)) {
      const resolved = await resolveApplePodcastFeed(source.uri, options);
      document = await documentAt(resolved.feedUri, options);
      if (!effectiveKind || effectiveKind === 'post') effectiveKind = 'podcast';
    }
  }
  document ??= await documentAt(source.uri, options);
  if (source.adapter === 'rss') {
    const prefix = document.text.slice(0, 8192);
    if (/<(?:!doctype\s+html|html|head|link)\b/i.test(prefix) && !/<(?:[\w.-]+:)?(?:rss|feed)\b/i.test(prefix)) {
      const alt = alternateFeedLink(document.text, document.url);
      let nextDoc: { text: string; url: string } | null = null;
      if (alt) { try { nextDoc = await documentAt(alt, options); } catch {} }
      if (!nextDoc) {
        const { appleUrl, rssUrls } = podcastLinksInHtml(document.text, document.url);
        if (appleUrl) {
          try {
            const resolved = await resolveApplePodcastFeed(appleUrl, options);
            nextDoc = await documentAt(resolved.feedUri, options);
            if (!effectiveKind || effectiveKind === 'post') effectiveKind = 'podcast';
          } catch {}
        }
        if (!nextDoc) {
          for (const candidate of rssUrls) {
            try { nextDoc = await documentAt(candidate, options); break; } catch {}
          }
        }
      }
      if (nextDoc) document = nextDoc;
    }
  }
  const parsed = parseFeed(document.text, document.url);
  if (parsed.isPodcast && (!effectiveKind || effectiveKind === 'post')) effectiveKind = 'podcast';
  const adapter = parsed.adapter === 'ourspace' || (options.detectAdapter && effectiveAdapter === 'rss') ? parsed.adapter : effectiveAdapter;
  const metadata = {
    adapter, title: parsed.title, siteUrl: parsed.siteUrl, ...(parsed.logo && { logo: parsed.logo }),
    identities: parsed.identities, following: parsed.following, tasteText: parsed.tasteText
  };
  const items = normalizeFeed(parsed, { ...source, kind: effectiveKind, adapter }, authorId);
  await enrichHackerNewsEngagement(items, options);
  return { items, metadata };
}

function hackerNewsItemId(item: RawItem): string {
  const candidates = [
    ...(Array.isArray(item.media?.alsoOn) ? item.media.alsoOn.map(l => l.itemUri) : []),
    item.itemUri
  ];
  for (const uri of candidates) {
    const m = /^https?:\/\/news\.ycombinator\.com\/item\?id=(\d+)/i.exec(String(uri ?? ''));
    if (m) return m[1];
  }
  return '';
}

export async function enrichHackerNewsEngagement(items: RawItem[], options: FetchOptions = {}): Promise<void> {
  if (options.blueskyLookup === false) return;
  const targets = items.map(item => ({ item, hnId: hackerNewsItemId(item) })).filter(t => t.hnId).slice(0, 15);
  if (!targets.length) return;
  const opts: FetchOptions = { ...options, accept: 'application/json', timeoutMs: Math.min(options.timeoutMs ?? 3000, 3000) };
  await Promise.allSettled(targets.map(async ({ item, hnId }) => {
    const { text } = await documentAt('https://hacker-news.firebaseio.com/v0/item/' + hnId + '.json', opts);
    const data: any = JSON.parse(text);
    const points = Number(data?.score);
    const comments = Number(data?.descendants);
    if (!Number.isFinite(points) && !Number.isFinite(comments)) return;
    item.media ??= {};
    item.media.engagement = {
      ...(item.media.engagement ?? {}),
      ...(Number.isFinite(points) && points >= 0 ? { points: Math.round(points) } : {}),
      ...(Number.isFinite(comments) && comments >= 0 ? { comments: Math.round(comments) } : {})
    };
  }));
}

/* ---------- Live Bluesky & OPML discovery ---------- */

export interface DiscoveryInput {
  fromId: string;
  method: 'bluesky' | 'opml';
  uri: string;
  originUri?: string;
}

export interface DiscoveryCandidate {
  handle?: string;
  did?: string;
  name: string;
  bio?: string;
  siteUrl: string;
  source: Source;
}

function canonicalDiscoveryUri(method: string, uri?: string): string {
  if (method !== 'bluesky' || !uri || !URL.canParse(uri)) return uri ?? '';
  const url = new URL(uri);
  url.searchParams.delete('limit');
  return url.href;
}

export const discoveryKey = ({ method, fromId, uri, originUri }: { method: string; fromId: string; uri?: string; originUri?: string }): string =>
  method + ' ' + fromId + ' ' + canonicalDiscoveryUri(method, originUri ?? uri);

const validHandle = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value);

const profileUrl = (handle: string) => 'https://bsky.app/profile/' + handle;

function publisherDomain(uri?: string): string {
  if (!uri || !URL.canParse(uri)) return '';
  const url = new URL(uri);
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (url.pathname !== '/' && ['bsky.app', 'github.com', 'youtube.com', 'scholar.google.com'].includes(host)) return '';
  return host;
}

export function blueskyHandle(uri: string): string {
  const match = /^https:\/\/bsky\.app\/profile\/([^/?#]+)\/rss\/?(?:[?#].*)?$/i.exec(uri);
  return match?.[1] && validHandle(match[1]) ? match[1].toLowerCase() : '';
}

export function blueskyPostKey(uri: string): string {
  return /^https:\/\/bsky\.app\/profile\/[^/?#]+\/post\/([^/?#]+)/i.exec(String(uri ?? ''))?.[1] ?? '';
}

export function blueskyCandidateLimit(perFollow = DEFAULT_DISCOVERY_PER_FOLLOW): number {
  return Math.min(100, Math.max(24, clampDiscoveryLimit(perFollow) * 4));
}

export async function fetchBlueskyProfiles(handles: string[], options: FetchOptions = {}) {
  if (options.blueskyLookup === false) return null;
  const unique = [...new Set(handles.map(h => String(h ?? '').toLowerCase()).filter(validHandle))].slice(0, 101);
  if (!unique.length) return null;
  const map = new Map<string, { followsCount: number | null; followersCount: number | null; postsCount: number | null }>();
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += 25) chunks.push(unique.slice(i, i + 25));
  await Promise.all(chunks.map(async batch => {
    const qs = batch.map(h => 'actors=' + encodeURIComponent(h)).join('&');
    const uri = 'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfiles?' + qs;
    try {
      const { text } = await documentAt(uri, { ...options, accept: 'application/json', timeoutMs: Math.min(options.timeoutMs ?? 4000, 4000) });
      const { profiles } = JSON.parse(text);
      if (!Array.isArray(profiles)) return;
      for (const p of profiles) {
        const h = typeof p?.handle === 'string' ? p.handle.toLowerCase() : '';
        if (!h) continue;
        map.set(h, {
          followsCount: Number.isFinite(p.followsCount) ? p.followsCount : null,
          followersCount: Number.isFinite(p.followersCount) ? p.followersCount : null,
          postsCount: Number.isFinite(p.postsCount) ? p.postsCount : null
        });
      }
    } catch {}
  }));
  return map.size ? map : null;
}

export async function fetchBlueskyEngagement(handle: string, options: FetchOptions = {}) {
  if (options.blueskyLookup === false || !validHandle(handle)) return null;
  const uri = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=' + encodeURIComponent(handle.toLowerCase()) + '&limit=20&filter=posts_no_replies';
  try {
    const { text } = await documentAt(uri, { ...options, accept: 'application/json', timeoutMs: Math.min(options.timeoutMs ?? 4000, 4000) });
    const { feed } = JSON.parse(text);
    if (!Array.isArray(feed)) return null;
    const map = new Map<string, { likes: number; reposts: number; replies: number; quotes: number; hasExternal: boolean; isQuote: boolean }>();
    for (const entry of feed) {
      if (entry?.reason) continue;
      const post = entry?.post;
      const rkey = typeof post?.uri === 'string' ? post.uri.split('/').pop() : '';
      if (!rkey) continue;
      const embed = post.embed;
      const embedType = String(embed?.$type ?? '');
      const hasExternal = Boolean(embed?.external?.uri || embed?.media?.external?.uri);
      const isQuote = Boolean(embed?.record || embedType.includes('record'));
      map.set(rkey, {
        likes: Number.isFinite(post.likeCount) ? post.likeCount : 0,
        reposts: Number.isFinite(post.repostCount) ? post.repostCount : 0,
        replies: Number.isFinite(post.replyCount) ? post.replyCount : 0,
        quotes: Number.isFinite(post.quoteCount) ? post.quoteCount : 0,
        hasExternal,
        isQuote
      });
    }
    return map;
  } catch {
    return null;
  }
}

const BIO_SKIP_HOSTS = new Set([
  'bsky.app', 'bsky.social', 'x.com', 'twitter.com', 'instagram.com', 'facebook.com', 'linkedin.com',
  'tiktok.com', 'threads.net', 'patreon.com', 'ko-fi.com', 'buymeacoffee.com', 'amazon.com', 'amzn.to',
  'bookshop.org', 'penguinrandomhouse.com', 'linktr.ee', 'bio.link', 'beacons.ai', 'carrd.co', 't.co',
  'bit.ly', 'tinyurl.com', 'discord.gg', 'discord.com', 'twitch.tv', 'spotify.com', 'open.spotify.com',
  'music.apple.com', 'podcasts.apple.com', 'github.com', 'gofundme.com', 'venmo.com', 'paypal.me',
  'paypal.com', 'etsy.com', 'shopify.com', 'gumroad.com', 'reddit.com', 'mastodon.social'
]);

const BIO_URL_RE = /\b(?:https?:\/\/[^\s<>)"'\]]+|(?:www\.)?(?:youtube\.com\/(?:@[\w.-]+|channel\/UC[\w-]{20,26}|c\/[\w.-]+)|[a-z0-9-]+\.substack\.com(?:\/[^\s<>)"'\]]*)?))/gi;

export function extractBioFeedCandidates(bio = '', handle = ''): string[] {
  const candidates: Array<{ url: string; priority: number }> = [];
  const seen = new Set<string>();
  const add = (raw: string, basePriority: number) => {
    const cleaned = String(raw || '').trim().replace(/[.,;:!?)\]]+$/, '');
    if (!cleaned) return;
    const withProto = /^https?:\/\//i.test(cleaned) ? cleaned : 'https://' + cleaned;
    const valid = webUrl(withProto);
    if (!valid) return;
    let u: URL;
    try { u = new URL(valid); } catch { return; }
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!host || !host.includes('.') || host.endsWith('.bsky.social') || BIO_SKIP_HOSTS.has(host)) return;
    if (/(?:^|\.)(?:amazonaws|cloudfront|google|apple|microsoft|meta)\./i.test(host)) return;
    const isYt = youtubeHost(host) && /^\/(?:@[\w.-]+|channel\/UC[\w-]{20,26}|c\/[\w.-]+)/i.test(u.pathname);
    const isSubstack = host.endsWith('.substack.com');
    const normalized = isSubstack ? u.origin + '/feed' : isYt ? u.origin + u.pathname : u.origin + (u.pathname.length > 1 && u.pathname.length < 40 && !/\.[a-z0-9]{2,5}$/i.test(u.pathname) ? u.pathname : '/');
    const key = isYt ? normalized.toLowerCase() : host;
    if (seen.has(key)) return;
    seen.add(key);
    const priority = isYt ? 0 : isSubstack ? 1 : basePriority;
    candidates.push({ url: normalized, priority });
  };
  for (const match of String(bio || '').matchAll(BIO_URL_RE)) add(match[0], 2);
  const cleanHandle = String(handle || '').toLowerCase().replace(/^@/, '');
  if (validHandle(cleanHandle) && !cleanHandle.endsWith('.bsky.social')) {
    add('https://' + cleanHandle + '/', 3);
  }
  return candidates.sort((a, b) => a.priority - b.priority).slice(0, 2).map(c => c.url);
}

export async function discoverPrimaryFeedFromBluesky(
  { bio = '', handle = '' }: { bio?: string; handle?: string },
  options: FetchOptions = {}
): Promise<{ source: Source; siteUrl: string } | null> {
  if (options.blueskyLookup === false) return null;
  const urls = extractBioFeedCandidates(bio, handle);
  if (!urls.length) return null;
  const probeOpts: FetchOptions = { ...options, timeoutMs: Math.min(options.timeoutMs ?? 2800, 2800) };
  for (const url of urls) {
    try {
      const source = await discoverFeedUrl(url, probeOpts);
      if (blueskyHandle(source.uri)) continue;
      const siteUrl = source.adapter === 'youtube'
        ? 'https://www.youtube.com/channel/' + (new URL(source.uri).searchParams.get('channel_id') || '')
        : new URL(url).origin + '/';
      return { source, siteUrl };
    } catch {}
  }
  return null;
}

export function discoveryInputs(person: Person, perFollow = DEFAULT_DISCOVERY_PER_FOLLOW): DiscoveryInput[] {
  const bskyLimit = blueskyCandidateLimit(perFollow);
  const actors = new Set(person.sources.map(s => blueskyHandle(s.uri)).filter(Boolean));
  const inputs: DiscoveryInput[] = [...actors].map(actor => ({
    fromId: person.id,
    method: 'bluesky',
    uri: 'https://public.api.bsky.app/xrpc/app.bsky.graph.getFollows?actor=' + encodeURIComponent(actor) + '&limit=' + bskyLimit
  }));
  if (person.id !== 'murfalo' && webUrl(person.blogrollUrl)) {
    inputs.push({ fromId: person.id, method: 'opml', uri: webUrl(person.blogrollUrl) });
  }
  return inputs;
}

export async function readDiscoveryList(input: DiscoveryInput, options: FetchOptions = {}): Promise<DiscoveryCandidate[]> {
  const perFollow = clampDiscoveryLimit(options.perFollow ?? DEFAULT_DISCOVERY_PER_FOLLOW);
  if (input.method === 'bluesky') {
    const { text } = await documentAt(input.uri, { ...options, accept: 'application/json' });
    const { follows } = JSON.parse(text);
    if (!Array.isArray(follows)) throw new Error('Bluesky returned an unreadable follow list');
    return follows.slice(0, blueskyCandidateLimit(perFollow)).filter((p: any) => validHandle(p?.handle)).map((p: any) => {
      const handle = p.handle.toLowerCase();
      const siteUrl = profileUrl(handle);
      return {
        handle, did: typeof p.did === 'string' ? p.did : '', name: plainText(p.displayName || '') || handle,
        bio: plainText(p.description || ''), siteUrl, source: { kind: 'post', label: 'Bluesky', uri: siteUrl + '/rss', adapter: 'rss' }
      };
    });
  }
  let doc = await documentAt(input.uri, options);
  if (!/<opml\b/i.test(doc.text.slice(0, 8192)) || /<(?:!doctype\s+html|html)\b/i.test(doc.text.slice(0, 1024))) {
    const linked = blogrollLink(doc.text, doc.url);
    if (!linked || linked === doc.url) throw new Error('The blogroll page has no OPML link');
    doc = await documentAt(linked, options);
  }
  const opmlPool = Math.max(12, perFollow * 3);
  return parseOpml(doc.text, doc.url).slice(0, opmlPool).map(({ xmlUrl, htmlUrl, title }) => {
    const source = guessSource(xmlUrl);
    return { name: title, siteUrl: htmlUrl, source: { ...source, label: title || source.label } };
  });
}

export function matchDiscovery(people: Map<string, Person>, target: DiscoveryCandidate): Person | undefined {
  const known = [...people.values()];
  const exact = known.find(p => p.sources.some(s => webUrl(s.uri) === target.source.uri));
  if (exact || !target.handle) return exact;
  const handle = target.handle;
  return known.find(p => target.did && target.did === p.blueskyDid)
    ?? known.find(p => p.sources.some(s => blueskyHandle(s.uri) === handle))
    ?? known.find(p => publisherDomain(p.siteUrl) === handle.replace(/^www\./, '') || p.handle.toLowerCase() === '@' + handle)
    ?? known.find(p => !p.sources.some(s => blueskyHandle(s.uri)) && handle === p.handle.slice(1).toLowerCase() + '.bsky.social');
}

/* ---------- Twitter / handle import ---------- */

const username = /^@?([a-z\d_]{1,32})$/i;
const cleanHandle = (value: unknown) => username.exec(String(value ?? ''))?.[1].toLowerCase() ?? '';
const xHost = (host: string) => /^(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com$/i.test(host);
const xRoutes = new Set(['intent', 'i', 'home', 'search', 'settings', 'explore', 'share', 'messages', 'notifications', 'following']);

function handleFromProfile(url: URL): string {
  const handle = cleanHandle(url.pathname.split('/')[1]);
  return xRoutes.has(handle) ? '' : handle;
}

function mirrorHandle(url: URL): string {
  return cleanHandle(/\/twitter\/user\/([^/]+)/i.exec(url.pathname)?.[1] || /^\/([^/]+)\/rss\/?$/i.exec(url.pathname)?.[1]);
}

export function feedPerson(source: Source, name?: string, handle?: string, siteUrl?: string): Person {
  const url = new URL(source.uri);
  if (!siteUrl && source.adapter === 'scholar') siteUrl = source.uri;
  if (!siteUrl && source.adapter === 'youtube') siteUrl = 'https://www.youtube.com/channel/' + url.searchParams.get('channel_id');
  if (!siteUrl && source.adapter === 'openalex') {
    const id = /author\.id:(A\d+)/i.exec(url.searchParams.get('filter') ?? '')?.[1];
    if (id) siteUrl = 'https://openalex.org/authors/' + id.toUpperCase();
  }
  if (!siteUrl && /^bsky\.app$/i.test(url.hostname)) {
    const m = /^\/profile\/([^/]+)/i.exec(url.pathname);
    if (m) siteUrl = 'https://bsky.app/profile/' + m[1];
  }
  const displayName = name?.trim() || url.hostname;
  const initials = displayName.split(/\s+/).slice(0, 2).map(word => Array.from(word)[0] ?? '').join('').toUpperCase();
  return {
    id: 'feed-' + digest(source.uri), name: displayName,
    handle: '@' + (handle?.replace(/^@/, '') || url.hostname), siteUrl: siteUrl || url.origin + '/',
    bio: 'Public feed from ' + url.hostname + '.', avatar: initials,
    color: '#' + digest(source.uri).slice(0, 6), follows: [], followed: false, sources: [source]
  };
}

export function parseTwitterInput({ handles = [], rawText = '' }: { handles?: string[]; rawText?: string } = {}) {
  const entries = new Map<string, { handle: string; uri: string }>();
  const notes: string[] = [];
  let idOnly = false;
  const add = (handle: string, uri = '') => { if (handle || uri) entries.set(handle + ' ' + uri, { handle, uri }); };
  function line(row: string) {
    const tokens = row.trim().split(/\s+/).filter(Boolean);
    let pending = '';
    for (const token of tokens) {
      const value = token.replace(/[)\].;]+$/, '');
      const uri = webUrl(/^(?:www\.)?(?:x|twitter)\.com\//i.test(value) ? 'https://' + value : value);
      if (uri) {
        const url = new URL(uri);
        if (!xHost(url.hostname)) { add(pending || mirrorHandle(url), uri); pending = ''; continue; }
        const found = handleFromProfile(url);
        if (!found) { if (url.searchParams.has('user_id')) idOnly = true; continue; }
        if (pending && pending !== found) add(pending);
        pending = found;
      } else {
        const handle = cleanHandle(value);
        if (handle) { if (pending) add(pending); pending = handle; }
      }
    }
    if (pending) add(pending);
  }
  function walk(value: any) {
    if (typeof value === 'string') { for (const row of value.split(/[,\n\r]+/)) line(row); return; }
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (!value || typeof value !== 'object') return;
    const handle = cleanHandle(value.screen_name ?? value.screenName ?? value.username ?? value.handle);
    if (handle) add(handle, webUrl(value.feedUri ?? value.rss) || '');
    if (!handle && (value.accountId || value.account_id || value.user_id)) idOnly = true;
    for (const [k, v] of Object.entries(value)) {
      if (v && typeof v === 'object') walk(v);
      else if (typeof v === 'string' && /^(?:userLink|profileUrl|following|handles?|rawText)$/i.test(k) && k !== 'handle') walk(v);
      else if (k === 'url' && typeof v === 'string' && webUrl(v) && xHost(new URL(webUrl(v)).hostname)) line(v);
    }
  }
  walk(handles);
  const raw = rawText.trim().replace(/^window\.YTD\.[\w.]+\s*=\s*/, '').replace(/;\s*$/, '');
  if (/^[\[{]/.test(raw)) {
    try { walk(JSON.parse(raw)); } catch { throw Object.assign(new Error('Invalid Twitter import JSON'), { status: 400 }); }
  } else { walk(raw); }
  if (idOnly) notes.push('This export contains numeric account IDs. Paste the visible @handles or their profile URLs to resolve them.');
  return { entries: [...entries.values()], notes };
}

export async function resolveTwitterEntry(
  { handle, uri }: { handle: string; uri: string },
  people: Map<string, Person>,
  options: FetchOptions = {}
): Promise<{ person?: Person; source?: Source; note?: string }> {
  const list = [...people.values()];
  const known = list.find(p => p.handle.replace(/^@/, '').toLowerCase() === handle || p.id === handle);
  const match = known ?? handleDirectory.get(handle);
  if (uri) {
    const url = new URL(uri);
    const bridge = Boolean(mirrorHandle(url)) || /(?:^|\.)(?:rsshub|nitter)\./i.test(url.hostname);
    const source = bridge ? { uri, kind: 'post', label: 'RSS bridge', adapter: 'rss' } : await discoverFeedUrl(uri, options);
    const owner = match ?? list.find(p => p.sources.some(s => s.uri === source.uri));
    return { person: owner ?? feedPerson(source, handle || source.label, handle), source };
  }
  if (match) return { person: match };
  if (options.blueskyLookup !== false && /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/.test(handle)) {
    const profile = 'https://bsky.app/profile/' + handle + '.bsky.social';
    const source: Source = { uri: profile + '/rss', adapter: 'rss', kind: 'post', label: 'Bluesky' };
    try {
      const { items, metadata } = await fetchSource(source, handle, { ...options, timeoutMs: Math.min(options.timeoutMs ?? 2500, 2500) });
      if (items.length) {
        return {
          person: feedPerson(source, metadata.title || handle, handle, profile),
          note: 'Matched @' + handle + ' to a public Bluesky feed with the same handle. Check the profile to confirm identity.'
        };
      }
    } catch {}
  }
  return { note: '@' + handle + ' could not be resolved. X blocks unauthenticated scraping. Attach a blog RSS, YouTube, Google Scholar, or RSSHub URL after the handle.' };
}

// RSS, Atom, OPML, and HTML parsing + OurSpace XML export (zero external deps).
import type { RawItem } from '../web/rank.ts';

export const OURSPACE_NS = 'https://github.com/murfalo/MurphyLand';
const LEGACY_OURSPACE_NS = 'https://github.com/murfalo/OurSpace';

const namespaces = new Map<string, string>([
  [OURSPACE_NS, 'ourspace'], [LEGACY_OURSPACE_NS, 'ourspace'],
  ['http://www.w3.org/2005/Atom', 'atom'],
  ['http://search.yahoo.com/mrss/', 'media'], ['http://www.youtube.com/xml/schemas/2015', 'yt'],
  ['http://www.itunes.com/dtds/podcast-1.0.dtd', 'itunes'],
  ['http://purl.org/rss/1.0/modules/slash/', 'slash'], ['http://purl.org/syndication/thread/1.0', 'thr'],
  ['http://purl.org/rss/1.0/modules/content/', 'content'], ['http://purl.org/dc/elements/1.1/', 'dc']
]);

// Common HTML/XML named character references (numeric &#...; and &#x...; handle everything else).
const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', shy: '\u00ad',
  mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', sbquo: '‚', bdquo: '„', bull: '•', middot: '·', prime: '′', Prime: '″',
  copy: '©', reg: '®', trade: '™', sect: '§', para: '¶', deg: '°', plusmn: '±', times: '×', divide: '÷',
  minus: '−', frac12: '½', frac14: '¼', frac34: '¾', euro: '€', pound: '£', yen: '¥', cent: '¢',
  larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔', lArr: '⇐', rArr: '⇒',
  le: '≤', ge: '≥', ne: '≠', approx: '≈', infin: '∞', sum: '∑', prod: '∏', radic: '√',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', theta: 'θ', lambda: 'λ',
  mu: 'μ', pi: 'π', sigma: 'σ', tau: 'τ', phi: 'φ', psi: 'ψ', omega: 'ω',
  Alpha: 'Α', Beta: 'Β', Gamma: 'Γ', Delta: 'Δ', Lambda: 'Λ', Pi: 'Π', Sigma: 'Σ', Omega: 'Ω',
  aacute: 'á', agrave: 'à', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ', ccedil: 'ç',
  eacute: 'é', egrave: 'è', ecirc: 'ê', euml: 'ë', iacute: 'í', igrave: 'ì', icirc: 'î', iuml: 'ï',
  ntilde: 'ñ', oacute: 'ó', ograve: 'ò', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø',
  uacute: 'ú', ugrave: 'ù', ucirc: 'û', uuml: 'ü', yacute: 'ý', yuml: 'ÿ', szlig: 'ß',
  Aacute: 'Á', Agrave: 'À', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å', AElig: 'Æ', Ccedil: 'Ç',
  Eacute: 'É', Egrave: 'È', Ecirc: 'Ê', Euml: 'Ë', Iacute: 'Í', Igrave: 'Ì', Icirc: 'Î', Iuml: 'Ï',
  Ntilde: 'Ñ', Oacute: 'Ó', Ograve: 'Ò', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', Oslash: 'Ø',
  Uacute: 'Ú', Ugrave: 'Ù', Ucirc: 'Û', Uuml: 'Ü', hearts: '♥', spades: '♠', clubs: '♣', diams: '♦',
  ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwj: '\u200d', zwnj: '\u200c'
};

export function decodeEntities(value = ''): string {
  let result = String(value);
  for (let i = 0; i < 6 && result.includes('&'); i++) {
    const next = result.replace(/&(#x[\da-f]+|#\d+|[a-z]\w*);/gi, (original, key: string) => {
      if (key[0] !== '#') return Object.hasOwn(ENTITIES, key) ? ENTITIES[key] : original;
      const n = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
    });
    if (result === next) break;
    result = next;
  }
  return result;
}

const XML_ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

export function escapeXml(value = ''): string {
  return String(value)
    .replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '')
    .replace(/[&<>"']/g, ch => XML_ESC[ch]);
}

export function plainText(html = ''): string {
  return decodeEntities(html)
    .replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/?(?:p|div|br|li|ul|ol|h[1-6]|blockquote|tr|td|figure|section)\b[^>]*>/gi, ' ')
    .replace(/<\/?[a-z][\w:.-]*(?:\s+(?:"[^"]*"|'[^']*'|[^'">])*)?\s*\/?>/gi, '')
    .replace(/\s+/gu, ' ').trim();
}

export function excerpt(text: string, limit = 340): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const head = chars.slice(0, limit - 1).join('');
  const boundary = head.search(/\s+\S*$/u);
  return (boundary > 0 ? head.slice(0, boundary) : head).trimEnd() + '…';
}

export function webUrl(value: unknown, base?: string): string {
  if (!value || !String(value).trim()) return '';
  try {
    const url = new URL(String(value).trim(), base || undefined);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch {
    return '';
  }
}

export function attributes(markup: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null);
  for (const match of markup.matchAll(/([^\s"'=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+))/g)) {
    attrs[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4]);
  }
  return attrs;
}

interface XmlNode {
  tag: string;
  name: string;
  attrs: Record<string, string>;
  ns: Record<string, string>;
  base: string;
  parts: Array<string | XmlNode>;
}

function parseTree(xml: string, base: string): XmlNode {
  const doc: XmlNode = { tag: '', name: '', attrs: {}, ns: {}, base, parts: [] };
  const stack: XmlNode[] = [doc];
  const tokens = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE\b(?:[^>"'\[]|"[^"]*"|'[^']*'|\[[\s\S]*?\])*>|<\/?[\w:.-]+(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+|</gi;
  for (const [raw, cdata] of xml.matchAll(tokens)) {
    const parent = stack.at(-1)!;
    if (cdata !== undefined || raw[0] !== '<') {
      if (stack.length > 1) parent.parts.push(cdata ?? raw);
      continue;
    }
    if (raw.startsWith('<?') || raw.startsWith('<!')) continue;
    if (raw.startsWith('</')) {
      if (parent.tag !== raw.slice(2, -1).trim().toLowerCase()) throw new Error('Mismatched XML element');
      stack.pop();
      continue;
    }
    const tag = /^<([\w:.-]+)/.exec(raw)?.[1].toLowerCase();
    if (!tag || stack.length > 192) throw new Error('Invalid XML markup or nesting');
    const attrs = attributes(raw);
    let ns = parent.ns;
    for (const key of Object.keys(attrs)) {
      if (key === 'xmlns' || key.startsWith('xmlns:')) {
        if (ns === parent.ns) ns = { ...ns };
        ns[key.slice(6)] = attrs[key];
      }
    }
    const split = tag.lastIndexOf(':');
    const prefix = split < 0 ? '' : tag.slice(0, split);
    const local = tag.slice(split + 1);
    const canonical = namespaces.get(ns[prefix]) ?? prefix;
    const name = canonical ? canonical + ':' + local : local;
    const node: XmlNode = { tag, name, attrs, ns, base: webUrl(attrs['xml:base'], parent.base) || parent.base, parts: [] };
    parent.parts.push(node);
    if (!raw.endsWith('/>')) stack.push(node);
  }
  if (stack.length !== 1 || doc.parts.length !== 1 || typeof doc.parts[0] === 'string') {
    throw new Error('Incomplete XML document');
  }
  return doc.parts[0];
}

const children = (node: XmlNode | undefined, ...names: string[]): XmlNode[] =>
  (node?.parts.filter((p): p is XmlNode => typeof p === 'object' && names.includes(p.name)) ?? []);
const child = (node: XmlNode | undefined, ...names: string[]): XmlNode | undefined => children(node, ...names)[0];

export function parseOpml(xml: string, base = ''): Array<{ xmlUrl: string; htmlUrl: string; title: string }> {
  const root = parseTree(xml.trim(), base);
  const body = child(root, 'body');
  if (root.name !== 'opml' || !body) throw new Error('Expected an OPML blogroll with a body');
  const entries = new Map<string, { xmlUrl: string; htmlUrl: string; title: string }>();
  function walk(parent: XmlNode) {
    for (const node of children(parent, 'outline')) {
      const { xmlurl, htmlurl, text, title } = node.attrs;
      const xmlUrl = webUrl(xmlurl, node.base);
      if (xmlUrl && !entries.has(xmlUrl)) {
        entries.set(xmlUrl, { xmlUrl, htmlUrl: webUrl(htmlurl, node.base), title: plainText(title || text || '') });
      }
      walk(node);
    }
  }
  walk(body);
  return [...entries.values()];
}

export function blogrollLink(html: string, base: string): string {
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const pageBase = webUrl(attributes(markup.match(/<base\b[^>]*>/i)?.[0] ?? '').href, base) || base;
  let file = '';
  for (const [tag] of markup.matchAll(/<(?:link|a)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const a = attributes(tag);
    const href = webUrl(a.href, pageBase);
    if (!href) continue;
    if (a.rel?.toLowerCase().split(/\s+/).includes('blogroll') || /^(?:text|application)\/(?:x-)?opml(?:\+xml)?(?:;|$)/i.test(a.type ?? '')) return href;
    if (!file) {
      const { pathname, searchParams } = new URL(href);
      if ([pathname, ...searchParams.values()].some(part => /\.opml(?:\.xml)?$/i.test(part))) file = href;
    }
  }
  return file;
}

function inner(node: XmlNode | undefined): string {
  return node?.parts.map(p => {
    if (typeof p === 'string') return p;
    const attrs = Object.entries(p.attrs).map(([k, v]) => ' ' + k + '="' + escapeXml(v) + '"').join('');
    return '<' + p.tag + attrs + '>' + inner(p) + '</' + p.tag + '>';
  }).join('') ?? '';
}

const field = (node: XmlNode | undefined, ...names: string[]) => inner(child(node, ...names));
const clean = (node: XmlNode | undefined, ...names: string[]) => plainText(field(node, ...names));
const href = (node: XmlNode | undefined) => (node ? webUrl(node.attrs.href ?? decodeEntities(inner(node)), node.base) : '');
const atomLinks = (node: XmlNode) => children(node, 'atom:link', 'link').filter(n => n.attrs.href);
const rel = (n: XmlNode, value: string) => (n.attrs.rel ?? 'alternate').toLowerCase().split(/\s+/).includes(value);

function imageFrom(node: XmlNode, html: string): string {
  for (const parent of [node, ...children(node, 'media:group')]) {
    for (const asset of children(parent, 'media:thumbnail', 'media:content', 'itunes:image', 'enclosure', 'atom:link')) {
      const a = asset.attrs;
      const isImage = asset.name === 'media:thumbnail' || asset.name === 'itunes:image' || a.medium === 'image' || /^image\//i.test(a.type ?? '')
        || (asset.name === 'media:content' && !a.type && !a.medium && !/\.(?:mp[34]|m4a|aac|ogg|opus|wav|webm)(?:[?#]|$)/i.test(a.url ?? ''));
      if (isImage && (asset.name !== 'atom:link' || rel(asset, 'enclosure'))) {
        const url = webUrl(a.url ?? a.href, asset.base);
        if (url) return url;
      }
    }
  }
  for (const [tag] of decodeEntities(html).matchAll(/<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const url = webUrl(attributes(tag).src, node.base);
    if (url) return url;
  }
  return '';
}

function audioFrom(node: XmlNode): string {
  for (const parent of [node, ...children(node, 'media:group')]) {
    for (const asset of children(parent, 'enclosure', 'media:content', 'atom:link')) {
      if (asset.name === 'atom:link' && !rel(asset, 'enclosure')) continue;
      const a = asset.attrs;
      const raw = a.url ?? a.href ?? '';
      const isAudio = /^audio\//i.test(a.type ?? '') || a.medium === 'audio'
        || /\.(?:mp3|m4a|aac|ogg|opus|wav)(?:[?#]|$)/i.test(raw);
      if (isAudio) {
        const url = webUrl(raw, asset.base);
        if (url) return url;
      }
    }
  }
  return '';
}

export interface ParsedEntry {
  id: string;
  link: string;
  comments: string;
  title: string;
  description: string;
  content: string;
  mediaDescription: string;
  publishedAt: string | null;
  categories: string[];
  image: string;
  audio: string;
  videoId: string;
  duration: string;
  rating: string;
  views?: number;
  likes?: number;
  commentsCount?: number;
}

export interface ParsedFeed {
  adapter: 'ourspace' | 'atom' | 'rss';
  title: string;
  siteUrl: string;
  logo: string;
  isPodcast: boolean;
  following: string[];
  tasteText: string;
  identities: string[];
  items: ParsedEntry[];
}

function parseEntry(node: XmlNode): ParsedEntry {
  const group = child(node, 'media:group');
  const description = field(node, 'description', 'atom:summary', 'summary');
  const content = field(node, 'content:encoded', 'atom:content', 'content');
  const mediaDescription = field(group, 'media:description') || field(node, 'media:description');
  const id = decodeEntities(field(node, 'guid', 'atom:id', 'id')).trim();
  const link = href(atomLinks(node).find(n => rel(n, 'alternate'))) || href(child(node, 'link')) || webUrl(id);
  const comments = href(child(node, 'comments')) || '';
  const dates = ['pubdate', 'atom:published', 'published', 'dc:date', 'atom:updated', 'updated'];
  const date = dates.map(name => Date.parse(clean(node, name))).find(Number.isFinite);
  const community = child(group, 'media:community') ?? child(node, 'media:community');
  const parseCount = (raw?: string): number | undefined => {
    const s = String(raw ?? '').trim();
    if (!/^\d+$/.test(s)) return undefined;
    const n = Number(s);
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  };
  const views = parseCount(child(community, 'media:statistics')?.attrs.views);
  const likes = parseCount(child(community, 'media:starrating')?.attrs.count);
  const commentsCount = parseCount(clean(node, 'slash:comments', 'thr:total'));
  return {
    id, link, comments, title: clean(node, 'title', 'atom:title', 'media:title') || clean(group, 'media:title'),
    description, content, mediaDescription,
    publishedAt: date === undefined ? null : new Date(date).toISOString(),
    categories: [...new Set(children(node, 'category', 'atom:category').map(n => n.attrs.term || plainText(inner(n))).filter(Boolean))],
    image: imageFrom(node, description + ' ' + content), audio: audioFrom(node), videoId: clean(node, 'yt:videoid'),
    duration: clean(node, 'itunes:duration') || child(group, 'media:content')?.attrs.duration || '',
    rating: clean(node, 'letterboxd:memberrating'),
    ...(views !== undefined ? { views } : {}),
    ...(likes !== undefined ? { likes } : {}),
    ...(commentsCount !== undefined ? { commentsCount } : {})
  };
}

function channelLogo(channel: XmlNode, fallbackBase = ''): string {
  const base = channel.base || fallbackBase;
  const candidates = [
    child(channel, 'ourspace:logo'),
    child(child(channel, 'image'), 'url'),
    child(channel, 'logo', 'atom:logo'),
    child(channel, 'icon', 'atom:icon'),
    child(channel, 'itunes:image')
  ].filter((n): n is XmlNode => Boolean(n));
  for (const node of candidates) {
    const url = webUrl(node.attrs.url ?? node.attrs.href ?? decodeEntities(inner(node)).trim(), node.base || base);
    if (url) return url;
  }
  const desc = field(channel, 'description', 'subtitle', 'atom:subtitle');
  for (const [tag] of decodeEntities(desc).matchAll(/<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
    const url = webUrl(attributes(tag).src, base);
    if (url) return url;
  }
  return '';
}

export function parseFeed(xml: string, base = ''): ParsedFeed {
  const root = parseTree(xml.trim(), base);
  const atom = root.name === 'atom:feed' || root.name === 'feed';
  const channel = atom ? root : child(root, 'channel');
  if (!channel || (!atom && root.name !== 'rss')) throw new Error('Expected an RSS or Atom feed');
  const follows = children(channel, 'ourspace:following');
  const taste = child(channel, 'ourspace:taste');
  const links = atomLinks(channel);
  const nsVals = Object.values(channel.ns);
  const ourspace = Boolean(taste || follows.length || nsVals.includes(OURSPACE_NS) || nsVals.includes(LEGACY_OURSPACE_NS));
  const siteUrl = href(links.find(n => rel(n, 'alternate'))) || href(child(channel, 'link')) || '';
  const items = children(channel, 'item', 'entry', 'atom:entry').map(parseEntry);
  const audioItems = items.filter(i => Boolean(i.audio)).length;
  const isPodcast = items.length > 0
    ? audioItems * 2 >= items.length
    : Boolean(child(channel, 'itunes:category', 'itunes:type'));
  return {
    adapter: ourspace ? 'ourspace' : atom ? 'atom' : 'rss',
    title: clean(channel, 'title', 'atom:title'), siteUrl,
    logo: channelLogo(channel, siteUrl),
    isPodcast,
    following: [...new Set(follows.map(n => webUrl(decodeEntities(inner(n)), n.base)).filter(Boolean))],
    tasteText: decodeEntities(inner(taste)).trim(),
    identities: [...new Set(links.filter(n => rel(n, 'me')).map(href).filter(Boolean))],
    items
  };
}

export function exportOurSpaceXml({
  me,
  following = [],
  tasteText = me.tasteText ?? '',
  identities = [],
  items = []
}: {
  me: { name: string; siteUrl: string; bio?: string; feedUri: string; tasteText?: string };
  following?: string[];
  tasteText?: string;
  identities?: string[];
  items?: RawItem[];
}): string {
  const element = (tag: string, value: string) => '<' + tag + '>' + escapeXml(value) + '</' + tag + '>';
  const entries = items.map(item => [
    '    <item>', element('title', item.title), element('link', item.itemUri), element('guid', item.itemUri),
    item.publishedAt && element('pubDate', new Date(item.publishedAt).toUTCString()),
    ...new Set([...(item.tags ?? []), item.sourceLabel].filter(Boolean).map(tag => element('category', tag))),
    element('description', item.body),
    item.media?.image && '<media:thumbnail url="' + escapeXml(item.media.image) + '" />', '</item>'
  ].filter(Boolean).join('\n      '));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/" xmlns:ourspace="' + OURSPACE_NS + '">',
    '  <channel>', '    ' + element('title', me.name), '    ' + element('link', me.siteUrl),
    '    ' + element('description', me.bio || me.name + ' on MurphyLand'), '    <language>en</language>',
    '    <atom:link rel="self" type="application/rss+xml" href="' + escapeXml(me.feedUri) + '" />',
    ...identities.map(uri => '    <atom:link rel="me" href="' + escapeXml(uri) + '" />'),
    ...new Set(following.map(uri => '    ' + element('ourspace:following', uri))),
    '    ' + element('ourspace:taste', tasteText), ...entries, '  </channel>', '</rss>', ''
  ].join('\n');
}

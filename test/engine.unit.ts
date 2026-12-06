import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServer } from '../server.ts';
import {
  applePodcastId, blueskyHandle, discoverFeedUrl, discoverPrimaryFeedFromBluesky, discoveryInputs,
  enrichHackerNewsEngagement, extractBioFeedCandidates, fetchSource, guessSource, isPrivateIp, isPublicHost,
  matchDiscovery, normalizeFeed, parseGwernBlogIndex, parseOpenAlex, parseScholar, parseTwitterInput,
  readDiscoveryList, resolveApplePodcastFeed, resolveTwitterEntry, resolveYouTubeFeed
} from '../engine/fetch.ts';
import { defaultSeed, handleDirectory } from '../engine/people.ts';
import { cacheKey, computeGraph, createStore, provenance, refreshFeeds } from '../engine/refresh.ts';
import { createEngine, runRefresh, transpileTs } from '../engine/service.ts';
import { blogrollLink, decodeEntities, excerpt, exportOurSpaceXml, parseFeed, parseOpml, plainText } from '../engine/xml.ts';
import {
  clampDiscoveryLimit, classifyFormat, countFeedKinds, dedupeItems, diversifyCurated, featuresFor, matchesKindFilter, modelSummary,
  parseDiscoveryLimit, parseTaste, scoreItem, trainBandit, trainModel, type RawItem, type UserSignals
} from '../web/rank.ts';

const base = 'https://press.example/feed.xml';
const rss = (body: string) => '<rss version="2.0"><channel><title>Press</title>' + body + '</channel></rss>';
const atom = (body: string) => '<feed xmlns="http://www.w3.org/2005/Atom"><title>Journal</title>' + body + '</feed>';

function mockNet(map: Record<string, string>) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, opts?: RequestInit) => {
    const key = String(url);
    calls.push(key);
    assert.ok(opts?.signal instanceof AbortSignal);
    if (!Object.hasOwn(map, key)) return new Response('', { status: 404 });
    return new Response(map[key]);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test('XML/RSS/Atom/OPML parsing, entity decoding, excerpts, and dual-namespace OurSpace export', () => {
  assert.equal(decodeEntities('&#38;#39; &amp;lt; &#x1F642; &nbsp; &mdash; &ntilde;&rarr;&lambda;'), "' < 🙂 \u00a0 — ñ→λ");
  assert.equal(plainText('&#60;p&#62;An &amp;amp; B&#60;/p&#62;<script>junk</script><p>C&#39;s</p>'), "An & B C's");
  assert.equal(excerpt('short words then another', 14), 'short words…');

  const entry = '<item><title><![CDATA[A <em>little</em> news]]></title><guid>urn:1</guid><link>/story</link>' +
    '<description><![CDATA[<p>One &amp; two.</p><img src="/cover.jpg">]]></description>' +
    '<category>Blog</category><pubDate>Mon, 02 Jan 2023 08:00:00 GMT</pubDate></item>';
  const legacyXml = '<rss xmlns:o="https://github.com/murfalo/OurSpace" xmlns:a="http://www.w3.org/2005/Atom"><channel>' +
    '<o:taste>More books</o:taste><o:following>https://peer.example/rss</o:following><a:link rel="me" href="/me"/>' + entry + '</channel></rss>';
  const parsed = parseFeed(legacyXml, base);
  assert.equal(parsed.adapter, 'ourspace');
  assert.deepEqual(parsed.following, ['https://peer.example/rss']);
  assert.deepEqual(parsed.identities, ['https://press.example/me']);

  const [item] = normalizeFeed(parsed, { uri: base, kind: 'post', label: 'Press', adapter: 'rss' }, 'murfalo');
  assert.equal(item.title, 'A little news');
  assert.equal(item.itemUri, 'https://press.example/story');
  assert.equal(item.media.image, 'https://press.example/cover.jpg');

  const exported = exportOurSpaceXml({ me: { name: 'M & M', siteUrl: 'https://press.example/', feedUri: base }, ...parsed, items: [item], tasteText: 'Books < film & art' });
  const round = parseFeed(exported, base);
  assert.equal(round.adapter, 'ourspace');
  assert.equal(round.tasteText, 'Books < film & art');
  assert.deepEqual(round.following, ['https://peer.example/rss']);

  const opml = '<opml><body xml:base="/feeds/"><outline text="Folder"><outline text="R &amp; D" xmlUrl="rss" htmlUrl="../j"/><outline xmlUrl="rss"/></outline></body></opml>';
  assert.deepEqual(parseOpml(opml, 'https://press.example/list.opml'), [{ xmlUrl: 'https://press.example/feeds/rss', htmlUrl: 'https://press.example/j', title: 'R & D' }]);
  assert.equal(blogrollLink('<html><base href="/f/"><script>"<a href=bad.opml>"</script><link rel="blogroll" href="subs.opml"></html>', 'https://press.example/p'), 'https://press.example/f/subs.opml');
  assert.throws(() => parseFeed('<html>not xml</html>'), /RSS or Atom/);
});

test('platform adapters parse YouTube, Scholar, OpenAlex, Gwern, HTML alternates, and Sivers notes', async () => {
  const ch = 'UCXUPKJO5MZQN11PqgIvyuvQ';
  const yt = 'https://www.youtube.com/feeds/videos.xml?channel_id=' + ch;
  assert.equal(await resolveYouTubeFeed(ch), yt);
  assert.equal(await resolveYouTubeFeed('youtube.com/@maker', mockNet({ 'https://youtube.com/@maker': `<link rel="canonical" href="/channel/${ch}">` })), yt);

  const scholarSrc = { uri: 'https://scholar.google.com/citations?user=abc', adapter: 'scholar', label: 'Google Scholar', kind: 'paper' };
  const [paper] = parseScholar('<table><tr class="gsc_a_tr"><td><a class="gsc_a_at" href="/citations?citation_for_view=abc:1">Paper</a><div class="gs_gray">A. Author</div><div class="gs_gray">Nature</div></td><td class="gsc_a_y">2025</td></tr></table>', scholarSrc, 'sci');
  assert.equal(paper.media.venue, 'Nature');
  assert.equal(paper.publishedAt, '2025-01-01T00:00:00.000Z');

  const oaSrc = { uri: 'https://api.openalex.org/works?filter=author.id:A1', adapter: 'openalex', label: 'OpenAlex', kind: 'paper' };
  const oa = parseOpenAlex({
    results: [
      { id: 'https://openalex.org/W1', display_name: 'Protein Design', doi: 'https://doi.org/10.1/x', publication_date: '2026-05-01', primary_location: { source: { display_name: 'Science' } }, abstract_inverted_index: { Novel: [0], fold: [1] } },
      { id: 'https://openalex.org/W2', display_name: 'Dataset', doi: 'https://doi.org/10.1/z', primary_location: { source: { display_name: 'Zenodo' } } }
    ]
  }, oaSrc, 'baker');
  assert.equal(oa.length, 1);
  assert.equal(oa[0].body, 'Novel fold');

  const gw = parseGwernBlogIndex('- [`Test &amp; Note`{=html}](/blog/2026/test){#2026-03-01 .link}', { uri: 'https://gwern.net/blog/index.md', adapter: 'gwern', label: 'Gwern', kind: 'post' }, 'gwern');
  assert.equal(gw[0].title, 'Test & Note');
  assert.equal(gw[0].itemUri, 'https://gwern.net/blog/2026/test');

  const net = mockNet({
    'https://site.example/': '<html><head><link rel="alternate" type="application/atom+xml" href="/atom.xml"></head></html>',
    'https://site.example/atom.xml': atom('<entry><title>Book Notes</title><link href="https://sive.rs/book/Test"/></entry>')
  });
  const discovered = await discoverFeedUrl('https://site.example/', net);
  assert.equal(discovered.adapter, 'atom');
  const [sivers] = normalizeFeed(parseFeed(atom('<entry><title>Notes</title><link href="https://sive.rs/book/X"/></entry>')), { uri: base, kind: 'post', label: 'Sivers', adapter: 'atom' }, 'derek-sivers');
  assert.equal(sivers.kind, 'book');
});

test('SSRF protection blocks private IPv4/IPv6/IMDS, DNS rebinding, private redirects, redirect loops, localPath abuse, and bogus charsets', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '2002:7f00:0001::', '64:ff9b::1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const pub of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111']) assert.equal(isPrivateIp(pub), false, pub);
  for (const bad of ['localhost', 'a.local', 'metadata.google.internal', '169.254.169.254', '[::1]']) assert.equal(isPublicHost(bad), false, bad);

  let called = 0;
  const neverFetch = (async () => { called++; return new Response(''); }) as typeof fetch;
  await assert.rejects(discoverFeedUrl('http://169.254.169.254/latest', { fetchImpl: neverFetch }), /Private or local/);
  await assert.rejects(discoverFeedUrl('https://evil.example/rss', { fetchImpl: neverFetch, lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }] }), /Private or local/);
  await assert.rejects(discoverFeedUrl('https://dead.example/rss', { fetchImpl: neverFetch, lookupImpl: async () => { throw new Error('ENOTFOUND'); } }), /Could not resolve/);
  assert.equal(called, 0);

  await assert.rejects(
    fetchSource({ uri: 'https://pub.example/feed', adapter: 'rss', kind: 'post', label: 'Pub' }, 'pub', {
      fetchImpl: (async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })) as typeof fetch
    }),
    /Private or local/
  );
  await assert.rejects(
    fetchSource({ uri: 'https://loop.example/0', adapter: 'rss', kind: 'post', label: 'Loop' }, 'loop', {
      fetchImpl: (async (u) => new Response(null, { status: 302, headers: { location: String(u) + '1' } })) as typeof fetch
    }),
    /Too many redirects/
  );

  // localPath must never read local files (even for owner); bogus charset falls back to UTF-8
  let hitNet = false;
  const res = await fetchSource({ uri: 'https://ok.example/rss', adapter: 'ourspace', kind: 'post', label: 'OK', localPath: '/etc/passwd' } as any, 'murfalo', {
    fetchImpl: (async () => {
      hitNet = true;
      return new Response(rss('<item><title>OK</title><link>https://ok.example/1</link></item>'), { headers: { 'content-type': 'application/xml; charset=bogus-charset' } });
    }) as typeof fetch
  });
  assert.equal(hitNet, true);
  assert.equal(res.items[0].title, 'OK');
});

test('dedupeItems merges same-author cross-source syndication and keeps distinct items separate', () => {
  const native: RawItem = { id: 'a', authorId: 'simon', title: 'SQLite Tricks', body: 'Deep dive into SQLite.', itemUri: 'https://simon.example/sqlite', sourceUri: 'https://simon.example/atom', sourceLabel: 'Weblog', adapter: 'atom', kind: 'post', publishedAt: '2026-11-28T10:00:00Z', tags: ['sqlite'], media: { image: 'https://simon.example/img.png' } };
  const bsky: RawItem = { id: 'b', authorId: 'simon', title: 'SQLite Tricks https://simon.example/sqlite?utm_source=bsky', body: 'Check out https://simon.example/sqlite', itemUri: 'https://bsky.app/profile/simon/post/1', sourceUri: 'https://bsky.app/profile/simon/rss', sourceLabel: 'Bluesky', adapter: 'rss', kind: 'post', publishedAt: '2026-11-28T11:00:00Z', tags: ['social'], media: {} };
  const other: RawItem = { id: 'c', authorId: 'simon', title: 'Another Post', body: 'Unrelated.', itemUri: 'https://simon.example/other', sourceUri: 'https://simon.example/atom', sourceLabel: 'Weblog', adapter: 'atom', kind: 'post', publishedAt: '2026-11-28T12:00:00Z', tags: [], media: {} };

  const out = dedupeItems([bsky, native, other]);
  assert.equal(out.length, 2);
  const merged = out.find(i => i.id === 'a')!;
  assert.equal(merged.media.alsoOn?.[0]?.label, 'Bluesky');
  assert.ok(merged.tags.includes('sqlite') && merged.tags.includes('social'));
});

test('ranker parses taste clauses, trains + undoes votes exactly, scores consensus, and diversifies authors', () => {
  const priors = parseTaste('I like papers and film reviews. Less routine commit logs and crypto.');
  assert.ok(priors['kind:paper'] > 0 && priors['kind:film'] > 0);
  assert.ok(priors['keyword:commit'] < 0 && priors['keyword:crypto'] < 0);

  // Explicit "avoid" vetoes outweigh freshness, expand common topics (politics -> trump), and match hyphenated title tokens
  const avoidPriors = parseTaste('I like essays, biology, and AI. Avoid politics and crypto.');
  assert.ok(avoidPriors['keyword:crypto'] <= -2 && avoidPriors['keyword:trump'] <= -2 && avoidPriors['keyword:protein'] > 0 && avoidPriors['keyword:llm'] > 0);
  const vetoGraph = computeGraph(defaultSeed(), {}, { sources: {}, items: [] });
  const vetoNow = Date.parse('2026-11-28T12:00:00Z');
  const avoidedPost = scoreItem({
    id: 'av1', authorId: 'karpathy', title: 'Another Trump-linked crypto company',
    body: 'Longform analysis mentioning AI and blockchain markets in detail with substantive commentary.',
    itemUri: 'https://k/crypto', sourceUri: 'https://k/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post',
    publishedAt: '2026-11-28T11:00:00Z', tags: [], media: {}
  }, vetoGraph, { priors: avoidPriors, weights: new Map(), now: vetoNow });
  const cleanPost = scoreItem({
    id: 'cl1', authorId: 'karpathy', title: 'Notes on neural scaling',
    body: 'Longform analysis of training dynamics and open benchmarks with substantive commentary.',
    itemUri: 'https://k/clean', sourceUri: 'https://k/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post',
    publishedAt: '2026-11-27T11:00:00Z', tags: [], media: {}
  }, vetoGraph, { priors: avoidPriors, weights: new Map(), now: vetoNow });
  assert.ok(avoidedPost.blame.factors.some(f => f.label === 'Avoided keyword · trump' && f.delta <= -3));
  assert.ok(avoidedPost.blame.factors.some(f => f.label === 'Avoided keyword · crypto' && f.delta <= -1.5));
  assert.ok(avoidedPost.score < cleanPost.score - 3);

  const f1 = featuresFor({ id: '1', authorId: 'a', title: 'Protein design', body: '', itemUri: 'https://a/1', sourceUri: 'https://a/rss', sourceLabel: 'A', adapter: 'rss', kind: 'paper', publishedAt: null, tags: [], media: {} }, 1);
  const f2 = featuresFor({ id: '2', authorId: 'b', title: 'Release v1.2', body: '', itemUri: 'https://b/1', sourceUri: 'https://b/rss', sourceLabel: 'B', adapter: 'rss', kind: 'code', publishedAt: null, tags: [], media: {} }, 2);
  const w1 = trainModel({ '1': 1 }, { '1': f1, '2': f2 });
  const w2 = trainModel({ '1': 1, '2': -1 }, { '1': f1, '2': f2 });
  const summary = modelSummary(w2, { votes: { '1': 1, '2': -1 } });
  assert.equal(summary.upvotes, 1);
  assert.equal(summary.downvotes, 1);
  assert.deepEqual([...trainModel({ '1': 1 }, { '1': f1 })], [...w1]);

  const graph = computeGraph(defaultSeed(), {}, { sources: {}, items: [] });
  const now = Date.parse('2026-11-28T12:00:00Z');
  const a1 = scoreItem({ id: 'a1', authorId: 'karpathy', title: 'Essay 1', body: 'A sufficiently long written summary to receive the written summary bonus.', itemUri: 'https://k/1', sourceUri: 'https://k/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post', publishedAt: '2026-11-28T00:00:00Z', tags: [], media: {} }, graph, { priors, weights: w1, now });
  const a2 = scoreItem({ id: 'a2', authorId: 'karpathy', title: 'Essay 2', body: 'A sufficiently long written summary to receive the written summary bonus.', itemUri: 'https://k/2', sourceUri: 'https://k/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post', publishedAt: '2026-11-27T00:00:00Z', tags: [], media: {} }, graph, { priors, weights: w1, now });
  const b1 = scoreItem({ id: 'b1', authorId: 'gwern', title: 'Essay B', body: 'A sufficiently long written summary to receive the written summary bonus.', itemUri: 'https://g/1', sourceUri: 'https://g/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post', publishedAt: '2026-11-26T00:00:00Z', tags: [], media: {} }, graph, { priors, weights: w1, now });
  // Score matches cents-exact sum of displayed factors
  const centsSum = a1.blame.factors.reduce((s, f) => s + Math.round(f.delta * 100), 0) / 100;
  assert.equal(a1.score, centsSum);
  const diversified = diversifyCurated([a1, a2, b1]);
  assert.equal(diversified[0].id, 'a1');
  assert.equal(diversified[1].id, 'b1');
});

test('graph provenance priority, live discovery matching, and configurable discoveryPerFollow capping + expansion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ml-discovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(blueskyHandle('https://bsky.app/profile/molly.wiki/rss'), 'molly.wiki');
  assert.equal(blueskyHandle('http://bsky.app/profile/molly.wiki/rss'), '');
  const seed = defaultSeed();
  const baseGraph = computeGraph(seed, {}, { sources: {}, items: [] });
  assert.equal(matchDiscovery(baseGraph.people, { handle: 'molly.wiki', name: 'Molly', siteUrl: '', source: { uri: 'https://bsky.app/profile/molly.wiki/rss', kind: 'post', label: 'Bluesky', adapter: 'rss' } })?.id, 'molly-white');

  // Build isolated graph: murfalo -> tim (with 6 Bluesky follows + already-followed bob) + bob
  const me = { ...seed.people[0], sources: [{ kind: 'post', label: 'Own', uri: 'https://me.example/rss', adapter: 'rss' }], follows: ['tim', 'bob'] };
  const tim = { id: 'tim', name: 'Tim', handle: '@tim', bio: '', avatar: 'T', color: '#333', siteUrl: 'https://tim.example/', followed: true, hop: 1 as const, follows: [], sources: [{ kind: 'post', label: 'Bluesky', uri: 'https://bsky.app/profile/tim.example/rss', adapter: 'rss' }] };
  const bob = { id: 'bob', name: 'Bob', handle: '@bob', bio: '', avatar: 'B', color: '#444', siteUrl: 'https://bob.example/', followed: true, hop: 1 as const, follows: [], sources: [{ kind: 'post', label: 'Bluesky', uri: 'https://bsky.app/profile/bob.example/rss', adapter: 'rss' }] };
  const store = createStore({ dataDir: dir, seedGraph: { people: [me, tim, bob] } });

  const bskyFollows = [
    { handle: 'bob.example', displayName: 'Bob', did: 'did:plc:bob' },
    ...Array.from({ length: 6 }, (_, i) => ({ handle: `friend${i + 1}.example`, displayName: `Friend ${i + 1}`, did: `did:plc:f${i + 1}` }))
  ];
  const fetchImpl = (async (u: string | URL | Request) => {
    const uri = String(u);
    if (uri === 'https://me.example/rss') return new Response(rss('<item><title>Me</title><link>https://me.example/1</link></item>'));
    if (uri === 'https://bsky.app/profile/tim.example/rss') return new Response(rss('<item><title>Tim</title><link>https://bsky.app/profile/tim.example/post/1</link></item>'));
    if (uri === 'https://bsky.app/profile/bob.example/rss') return new Response(rss('<item><title>Bob</title><link>https://bsky.app/profile/bob.example/post/1</link></item>'));
    if (uri.startsWith('https://public.api.bsky.app/xrpc/app.bsky.graph.getFollows?actor=tim.example')) return Response.json({ follows: bskyFollows });
    if (uri.startsWith('https://public.api.bsky.app/xrpc/app.bsky.graph.getFollows?actor=bob.example')) return Response.json({ follows: [] });
    if (uri.startsWith('https://public.api.bsky.app/xrpc/app.bsky.actor.getProfiles?')) {
      return Response.json({ profiles: [{ handle: 'tim.example', followsCount: 20 }, { handle: 'bob.example', followsCount: 0 }, ...bskyFollows.map(f => ({ handle: f.handle, followersCount: 100, postsCount: 10 }))] });
    }
    const m = /^https:\/\/bsky\.app\/profile\/(friend\d+\.example)\/rss$/.exec(uri);
    if (m) return new Response(rss(`<item><title>Post from ${m[1]}</title><link>https://bsky.app/profile/${m[1]}/post/1</link></item>`));
    return new Response('', { status: 404 });
  }) as typeof fetch;

  // Coercion safety: null/empty/boolean must NOT silently coerce to 0 or 1
  assert.equal(clampDiscoveryLimit(null), 10);
  assert.equal(clampDiscoveryLimit(''), 10);
  assert.equal(clampDiscoveryLimit(false), 10);
  assert.equal(clampDiscoveryLimit(true), 10);
  for (const bad of ['', '  ', null, undefined, false, true, [], -1, 1.5, 51, '10.5']) {
    assert.equal(parseDiscoveryLimit(bad), null, String(bad));
  }
  assert.equal(parseDiscoveryLimit('0'), 0);
  assert.equal(parseDiscoveryLimit('25'), 25);

  // Start with discoveryPerFollow = 2 -> already-followed bob must NOT steal one of Tim's 2nd-degree slots
  await store.change('state', s => { s.discoveryPerFollow = 2; });
  await refreshFeeds(store, { fetchImpl });
  const eng = createEngine({ store, dataDir: dir, fetchImpl });
  assert.equal(eng.graph().people.filter(p => p.hop === 2).length, 2);

  // Lowering to 1 immediately caps hop-2 count; refreshing another person must NOT wipe Tim's cached edges
  await eng.settings({ discoveryPerFollow: 1 });
  assert.equal(eng.graph().people.filter(p => p.hop === 2).length, 1);
  await refreshFeeds(store, { fetchImpl, personId: 'bob' });
  await eng.settings({ discoveryPerFollow: 2 });
  assert.equal(eng.graph().people.filter(p => p.hop === 2).length, 2);

  // Lowering to 0 disables live Bluesky 2nd-degree edges immediately
  await eng.settings({ discoveryPerFollow: 0 });
  assert.equal(eng.graph().people.filter(p => p.hop === 2).length, 0);

  // Raising to 5 causes runRefresh({ missingOnly: true }) to re-scan and pull 5 real 2nd-degree follows
  await eng.settings({ discoveryPerFollow: 5 });
  const expanded = await runRefresh({ store, missingOnly: true, fetchImpl });
  assert.equal(expanded.skipped, false);
  assert.equal(eng.graph().people.filter(p => p.hop === 2).length, 5);

  // Subsequent --missing-only skips cleanly with zero extra work
  const noop = await runRefresh({ store, missingOnly: true, fetchImpl });
  assert.equal(noop.skipped, true);

  // Verify discoveryInputs scales candidate limit with perFollow
  assert.ok(discoveryInputs(tim, 15)[0].uri.includes('limit=60'));
  // Verify edge provenance priority
  const g2 = computeGraph({ people: [me, tim, bob] }, store.read('state'), store.read('cache'));
  const p2 = g2.people.get(eng.graph().people.find(p => p.hop === 2)!.id)!;
  assert.match(provenance(p2, g2, p2.sources[0].uri).summary, /discovered live via Bluesky/);
  assert.equal(provenance(g2.me, g2, g2.me.sources[0].uri).summary, 'From your own feed');
});

test('Twitter handle parser & resolver handle URLs, YTD JSON, ID-only exports, directory, and bridges', async () => {
  const parsed = parseTwitterInput({ rawText: 'window.YTD.following.part0 = [{"following":{"accountId":"123"}},{"screen_name":"karpathy"}];' });
  assert.equal(parsed.entries[0].handle, 'karpathy');
  assert.ok(parsed.notes.some(n => /numeric account IDs/.test(n)));
  assert.equal(handleDirectory.get('fchollet')?.id, 'francois-chollet');
  const resolved = await resolveTwitterEntry({ handle: 'fchollet', uri: '' }, new Map(), { blueskyLookup: false });
  assert.equal(resolved.person?.id, 'francois-chollet');
  const bridge = await resolveTwitterEntry({ handle: 'someone', uri: 'https://rsshub.example/twitter/user/someone' }, new Map(), { blueskyLookup: false });
  assert.equal(bridge.source?.label, 'RSS bridge');
});

test('HTTP server serves stripped TypeScript web assets, security headers, API CRUD, settings, and daily editions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ml-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seed = defaultSeed();
  const me = { ...seed.people[0], sources: [{ kind: 'post', label: 'Own', uri: 'https://me.example/rss', adapter: 'ourspace' }], follows: ['tim-oreilly'] };
  const tim = { ...seed.people.find(p => p.id === 'tim-oreilly')!, sources: [{ kind: 'post', label: 'Radar', uri: 'https://tim.example/rss', adapter: 'rss' }], follows: [] };
  const net = mockNet({
    'https://me.example/rss': rss('<item><title>My Post</title><link>https://me.example/1</link><pubDate>2026-11-28T10:00:00Z</pubDate></item>'),
    'https://tim.example/rss': rss('<item><title>Tim Post</title><link>https://tim.example/1</link><pubDate>2026-11-28T11:00:00Z</pubDate></item>'),
    'https://new.example/rss': rss('<item><title>New Post</title><link>https://new.example/1</link><pubDate>2026-11-28T12:00:00Z</pubDate></item>')
  });

  const server = createServer({ dataDir: dir, seedGraph: { people: [me, tim] }, fetchImpl: net.fetchImpl, blueskyLookup: false, now: Date.parse('2026-11-28T16:00:00Z') });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>(r => server.close(() => r())));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Static HTML + on-the-fly TS->JS serving + security headers + path traversal rejection
  const home = await fetch(baseUrl + '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  const appJs = await fetch(baseUrl + '/app.js');
  assert.equal(appJs.status, 200);
  assert.match(appJs.headers.get('content-type') || '', /javascript/);
  const appCode = await appJs.text();
  assert.ok(appCode.includes("from './rank.js'") && !appCode.includes("from './rank.ts'"));
  // Raw encoded traversal and non-web files must be rejected
  assert.equal((await fetch(baseUrl + '/..%2fpackage.json')).status, 400);
  assert.equal((await fetch(baseUrl + '/app.ts')).status, 404);
  assert.equal((await fetch(baseUrl + '/v2', { redirect: 'manual' })).status, 302);

  // Refresh, feed, vote, taste, settings, follow, mute, edition snapshot, XML export
  const post = (p: string, b: unknown) => fetch(baseUrl + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await (await post('/api/refresh', {})).json()).refreshedSources, 2);

  const feed = await (await fetch(baseUrl + '/api/feed?sort=curated&limit=10')).json();
  assert.equal(feed.total, 2);

  const lucky = await (await fetch(baseUrl + '/api/lucky')).json();
  assert.ok(Array.isArray(lucky.candidates) && lucky.candidates.length >= 2);
  assert.ok(lucky.candidates.some((c: any) => c.bucket === 'blog'));
  assert.ok(lucky.candidates.some((c: any) => c.bucket === 'creator'));
  assert.ok(!lucky.candidates.some((c: any) => c.hop === 0));

  const beforeScore = feed.items[0].score;
  const voted = await (await post('/api/vote', { itemId: feed.items[0].id, vote: 1 })).json();
  assert.equal(voted.modelSummary.upvotes, 1);
  assert.ok(voted.updated[feed.items[0].id].score > beforeScore);
  assert.ok(voted.updated[feed.items[0].id].blame.factors.some((f: any) => f.type === 'trained'));
  const feedAfterVote = await (await fetch(baseUrl + '/api/feed?sort=curated&limit=10')).json();
  assert.equal(feedAfterVote.total, 1);
  assert.ok(!feedAfterVote.items.some((i: any) => i.id === feed.items[0].id));
  const chronoAfterVote = await (await fetch(baseUrl + '/api/feed?sort=chronological&limit=10')).json();
  assert.equal(chronoAfterVote.total, 2);

  const setRes = await (await post('/api/settings', { discoveryPerFollow: 18 })).json();
  assert.equal(setRes.discoveryPerFollow, 18);
  assert.equal((await (await fetch(baseUrl + '/api/graph')).json()).settings.discoveryPerFollow, 18);
  for (const bad of [999, -1, '', null, false, true, []]) {
    assert.equal((await post('/api/settings', { discoveryPerFollow: bad })).status, 400);
  }
  assert.equal((await (await post('/api/refresh', { missingOnly: true })).json()).skipped, true);

  // transpileTs rewrites static + dynamic imports without corrupting strings/comments/regexes
  const rewritten = transpileTs(`import { a } from './rank.ts';\nconst s = "import x from './stay.ts'";\nconst re = /['"\`]/;\nconst load = () => import('./lazy.ts');\n`);
  assert.ok(rewritten.includes("from './rank.js'"));
  assert.ok(rewritten.includes(`"import x from './stay.ts'"`));
  assert.ok(rewritten.includes("import('./lazy.js')"));

  const followed = await (await post('/api/follow', { uri: 'https://new.example/rss', name: 'New' })).json();
  assert.equal(followed.fetchedCount, 1);
  assert.equal((await post('/api/unfollow', { personId: followed.person.id, action: 'mute' })).status, 200);

  const savedEd = await (await post('/api/editions', { date: '2026-11-28' })).json();
  assert.equal(savedEd.date, '2026-11-28');
  assert.deepEqual((await (await fetch(baseUrl + '/api/editions')).json()).dates, ['2026-11-28']);
  assert.equal((await (await fetch(baseUrl + '/api/feed?edition=2026-11-28')).json()).editionDate, '2026-11-28');

  const xmlRes = await fetch(baseUrl + '/api/export/rss.xml');
  assert.equal(xmlRes.status, 200);
  assert.match(await xmlRes.text(), /<rss version="2\.0"/);
});

test('joy & wellness recommender: formats, guards, prior-edition cooldown, implicit bandit, MMR slate, and bio feed harvesting', async () => {
  const mkItem = (overrides: Partial<RawItem>): RawItem => ({
    id: 'it-1', authorId: 'karpathy', title: 'Deep essay on neural scaling',
    body: 'A thoughtful longform exploration of training dynamics, scaling laws, and architecture trade-offs across modern models.',
    itemUri: 'https://karpathy.example/post-1', sourceUri: 'https://karpathy.example/rss',
    sourceLabel: 'Blog', adapter: 'rss', kind: 'post',
    publishedAt: '2026-11-29T10:00:00Z', tags: ['ai', 'scaling'], media: {},
    ...overrides
  });

  // Format classification: short vs full video vs micro vs paper vs review vs longform
  assert.equal(classifyFormat(mkItem({ adapter: 'youtube', kind: 'video', itemUri: 'https://www.youtube.com/shorts/abc123' })), 'short');
  assert.equal(classifyFormat(mkItem({ adapter: 'youtube', kind: 'video', title: 'Quick clip #shorts', itemUri: 'https://www.youtube.com/watch?v=abc' })), 'short');
  assert.equal(classifyFormat(mkItem({ adapter: 'youtube', kind: 'video', itemUri: 'https://www.youtube.com/watch?v=abc', title: 'Full 40-minute video essay' })), 'video');
  assert.equal(classifyFormat(mkItem({ sourceLabel: 'Bluesky', sourceUri: 'https://bsky.app/profile/a.bsky.social/rss' })), 'micro');
  assert.equal(classifyFormat(mkItem({ adapter: 'openalex', kind: 'paper' })), 'paper');
  assert.equal(classifyFormat(mkItem({ sourceLabel: 'Letterboxd', kind: 'film' })), 'review');
  assert.equal(classifyFormat(mkItem({})), 'longform');

  // Generic format nouns do not leak into raw keyword:* matches, and github activity is penalized
  const priors = parseTaste('I like papers, films, and posts. Less github activity and commit logs.');
  assert.ok(priors['kind:paper'] > 0 && priors['kind:film'] > 0 && priors['kind:post'] > 0);
  assert.equal(priors['keyword:paper'], undefined);
  assert.equal(priors['keyword:film'], undefined);
  assert.equal(priors['keyword:post'], undefined);
  assert.ok(priors['keyword:github activity'] < 0);

  const graph = computeGraph(defaultSeed(), {}, { sources: {}, items: [] });
  const now = Date.parse('2026-11-29T12:00:00Z');
  const emptyWeights = new Map<string, number>();

  const ghStar = scoreItem(mkItem({ id: 'gh1', authorId: 'murfalo', title: 'murfalo starred murfalo/MurphyLand', body: '', kind: 'code', sourceLabel: 'GitHub' }), graph, { priors, weights: emptyWeights, now });
  assert.ok(ghStar.blame.factors.some(f => f.label === 'Routine activity · github activity' && f.delta < 0));

  // Wellness guards: YouTube Short vs full video, ratioed skeet, linkless quote-dunk, shouting/FUD wire headline
  const ytShort = scoreItem(mkItem({ id: 'yts', adapter: 'youtube', kind: 'video', itemUri: 'https://www.youtube.com/shorts/xyz', title: 'would?' }), graph, { priors, weights: emptyWeights, now });
  const ytFull = scoreItem(mkItem({ id: 'ytf', adapter: 'youtube', kind: 'video', itemUri: 'https://www.youtube.com/watch?v=xyz', title: 'A deep dive into cinema' }), graph, { priors, weights: emptyWeights, now });
  assert.ok(ytShort.blame.factors.some(f => f.type === 'wellness' && /short-form/i.test(f.label) && f.delta < 0));
  assert.ok(ytFull.blame.factors.some(f => f.label === 'Full video / essay' && f.delta > 0));
  assert.ok(ytFull.score > ytShort.score + 1.5);

  const ratioedSkeet = scoreItem(mkItem({
    id: 'bs1', sourceLabel: 'Bluesky', sourceUri: 'https://bsky.app/profile/k/rss',
    title: 'Hot take that got ratioed', body: 'Hot take that got ratioed badly by everyone online.',
    media: { engagement: { likes: 12, reposts: 1, replies: 30, quotes: 4, hasExternal: false, isQuote: true } }
  }), graph, { priors, weights: emptyWeights, now });
  assert.ok(ratioedSkeet.blame.factors.some(f => f.type === 'wellness' && /reply-to-like/i.test(f.label)));
  assert.ok(ratioedSkeet.blame.factors.some(f => f.type === 'wellness' && /quote-post/i.test(f.label)));

  const fudHeadline = scoreItem(mkItem({
    id: 'hn1', sourceLabel: 'Hacker News', title: 'EVERYONE IS PANICKING: TOTAL COLLAPSE OF TECH INDUSTRY', body: ''
  }), graph, { priors, weights: emptyWeights, now });
  assert.ok(fudHeadline.blame.factors.some(f => /all-caps/i.test(f.label) && f.delta < 0));
  assert.ok(fudHeadline.blame.factors.some(f => /outrage\/FUD/i.test(f.label) && f.delta < 0));

  // Prior-edition cooldown + private browser cooldown (never yanks items opened in current session)
  const freshEssay = mkItem({ id: 'e1' });
  const scoredFresh = scoreItem(freshEssay, graph, { priors, weights: emptyWeights, now });
  const scoredRepeat = scoreItem(freshEssay, graph, { priors, weights: emptyWeights, now, priorEditions: { e1: 1 } });
  assert.ok(scoredRepeat.blame.factors.some(f => f.label === 'Featured yesterday' && f.delta === -2.2));
  assert.ok(scoredRepeat.score < scoredFresh.score - 2);

  const oldOpenSignals: UserSignals = { enabled: true, items: { e1: { opens: 1, dwellSec: 120, impressions: 1, lastOpenAt: now - 3_600_000, lastSeenAt: now - 3_600_000 } } };
  const currentSessionSignals: UserSignals = { enabled: true, items: { e1: { opens: 1, dwellSec: 120, impressions: 1, lastOpenAt: now + 1000, lastSeenAt: now + 1000 } } };
  const recentGlanceSignals: UserSignals = { enabled: true, items: { e1: { opens: 0, impressions: 1, lastSeenAt: now - 5 * 60_000 } } };
  const olderGlanceSignals: UserSignals = { enabled: true, items: { e1: { opens: 0, impressions: 1, lastSeenAt: now - 45 * 60_000 } } };
  const scoredOpenedEarlier = scoreItem(freshEssay, graph, { priors, weights: emptyWeights, now, signals: oldOpenSignals, sessionStartMs: now });
  const scoredOpenedNow = scoreItem(freshEssay, graph, { priors, weights: emptyWeights, now, signals: currentSessionSignals, sessionStartMs: now });
  const scoredRecentGlance = scoreItem(freshEssay, graph, { priors, weights: emptyWeights, now, signals: recentGlanceSignals, sessionStartMs: now });
  const scoredOlderGlance = scoreItem(freshEssay, graph, { priors, weights: emptyWeights, now, signals: olderGlanceSignals, sessionStartMs: now });
  assert.ok(scoredOpenedEarlier.blame.factors.some(f => f.label === 'Already opened' && f.delta === -2.4));
  assert.ok(!scoredOpenedNow.blame.factors.some(f => f.label === 'Already opened'));
  assert.ok(!scoredRecentGlance.blame.factors.some(f => /Seen/.test(f.label)), 'Refreshing within 30m never penalizes seen cards');
  assert.ok(scoredOlderGlance.blame.factors.some(f => f.label === 'Seen earlier' && f.delta === -0.35));

  // Contextual bandit: deep dwell positive, bounce neutral, passive skips NEVER train negative weights
  const fDeep = featuresFor(mkItem({ id: 'd1', title: 'Protein folding enzymes', tags: ['biology'] }), 1);
  const fBounce = featuresFor(mkItem({ id: 'd2', title: 'Quick clickbait bounce', tags: ['gossip'] }), 1);
  const fSkip = featuresFor(mkItem({ id: 'd3', authorId: 'gwern', title: 'Glanced past crypto essay', tags: ['crypto'] }), 2);
  const bandit = trainBandit({}, { d1: fDeep, d2: fBounce, d3: fSkip }, {
    enabled: true,
    items: {
      d1: { opens: 1, dwellSec: 150, impressions: 1, lastOpenAt: now - 1000, features: fDeep },
      d2: { opens: 1, dwellSec: 5, impressions: 1, lastOpenAt: now - 1000, features: fBounce },
      d3: { opens: 0, impressions: 4, lastSeenAt: now - 3_600_000, features: fSkip }
    }
  }, now);
  assert.equal(bandit.implicitCount, 1); // only deep dwell trains; bounce and passive skips never punish taste
  assert.ok((bandit.weights.get('word:protein') ?? 0) > 0);
  assert.equal(bandit.weights.get('word:crypto'), undefined);
  assert.ok((bandit.exposure.get('author:karpathy') ?? 0) > 0);
  assert.equal(bandit.exposure.get('author:gwern'), undefined);
  const singleVoteBandit = trainBandit({ d1: 1 }, { d1: fDeep }, null, now);
  const singleNorm = Math.sqrt(new Set(fDeep).size);
  const singleDot = [...new Set(fDeep)].reduce((s, f) => s + (singleVoteBandit.weights.get(f) ?? 0) / singleNorm, 0);
  assert.ok(singleDot > 0.5 && singleDot < 1.5, `Bayesian shrinkage keeps 1-vote prediction bounded (got ${singleDot.toFixed(2)})`);

  // Greedy slate: topic MMR deduplication + wellness micro pacing + exact centsSum invariant
  const nearA = scoreItem(mkItem({ id: 't1', authorId: 'karpathy', publishedAt: '2026-11-29T11:30:00Z', title: 'Protein design enzymes breakthrough', body: 'A detailed deep essay on protein design enzymes and lab results.' }), graph, { priors, weights: emptyWeights, now });
  const nearB = scoreItem(mkItem({ id: 't2', authorId: 'gwern', publishedAt: '2026-11-29T04:00:00Z', title: 'Protein design enzymes update', body: 'Another essay covering protein design enzymes and folding.' }), graph, { priors, weights: emptyWeights, now });
  const distinct = scoreItem(mkItem({ id: 't3', authorId: 'tim-oreilly', publishedAt: '2026-11-29T00:00:00Z', title: 'Open web architecture guide', body: 'Longform analysis of federated RSS protocols and syndication.' }), graph, { priors, weights: emptyWeights, now });
  assert.ok(nearA.score > nearB.score && nearB.score > distinct.score);
  const slate = diversifyCurated([nearA, nearB, distinct]);
  assert.equal(slate[0].id, 't1');
  assert.equal(slate[1].id, 't3'); // MMR separates near-duplicate topic t2 even though t2 scored higher than t3
  assert.ok(slate[2].blame.factors.some(f => /Topic variety/.test(f.label)));
  for (const s of slate) {
    const cents = s.blame.factors.reduce((sum, f) => sum + Math.round(f.delta * 100), 0) / 100;
    assert.equal(s.score, cents);
  }

  // Bluesky bio & custom-domain primary feed harvesting
  const candidates = extractBioFeedCandidates(
    'Writing at https://writer.substack.com and videos on youtube.com/@coolcreator — also on bsky.app and linktr.ee/nope',
    'writer.example.org'
  );
  assert.deepEqual(candidates, ['https://youtube.com/@coolcreator', 'https://writer.substack.com/feed']);
  assert.deepEqual(extractBioFeedCandidates('Essayist on bsky.app', 'writer.example.org'), ['https://writer.example.org/']);

  const bioNet = mockNet({
    'https://writer.example.org/': '<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>',
    'https://writer.example.org/feed.xml': rss('<item><title>Bio Blog Post</title><link>https://writer.example.org/p1</link></item>')
  });
  const harvested = await discoverPrimaryFeedFromBluesky({ bio: 'Essayist', handle: 'writer.example.org' }, bioNet);
  assert.equal(harvested?.source.uri, 'https://writer.example.org/feed.xml');
  assert.equal(harvested?.siteUrl, 'https://writer.example.org/');

  // Podcast RSS parsing, Apple Podcasts lookup, Pushkin-style HTML auto-discovery, and podcast ranking
  assert.equal(applePodcastId('https://podcasts.apple.com/us/podcast/the-happiness-lab/id1474245040'), '1474245040');
  const podRss = '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Happy Pod</title><link>https://pod.example/</link>' +
    '<itunes:image href="https://pod.example/show.jpg"/><item><title>Episode One</title><guid>ep-1</guid><pubDate>2026-11-28T08:00:00Z</pubDate>' +
    '<description>Science of joy.</description><enclosure url="https://cdn.pod.example/ep1.mp3" type="audio/mpeg" length="12345"/><itunes:duration>2360</itunes:duration></item></channel></rss>';
  const podNet = mockNet({
    'https://show.example/podcast': '<html><body><a href="https://feeds.megaphone.fm/stale-404">RSS</a><a href="https://podcasts.apple.com/podcast/id1474245040">Apple</a></body></html>',
    'https://itunes.apple.com/lookup?id=1474245040&entity=podcast': JSON.stringify({ results: [{ collectionName: 'Happy Pod', artistName: 'Host', feedUrl: 'https://cdn.pod.example/podcast.rss' }] }),
    'https://cdn.pod.example/podcast.rss': podRss
  });
  const resolvedApple = await resolveApplePodcastFeed('https://podcasts.apple.com/podcast/id1474245040', podNet);
  assert.equal(resolvedApple.feedUri, 'https://cdn.pod.example/podcast.rss');
  const discoveredPod = await discoverFeedUrl('https://show.example/podcast', podNet);
  assert.equal(discoveredPod.uri, 'https://cdn.pod.example/podcast.rss');
  assert.equal(discoveredPod.kind, 'podcast');
  const fetchedPod = await fetchSource({ uri: 'https://podcasts.apple.com/podcast/id1474245040', adapter: 'rss', kind: 'post', label: 'Podcast' }, 'the-happiness-lab', podNet);
  assert.equal(fetchedPod.items[0].kind, 'podcast');
  assert.equal(fetchedPod.items[0].media.audio, 'https://cdn.pod.example/ep1.mp3');
  assert.equal(fetchedPod.items[0].media.duration, '2360');
  assert.equal(fetchedPod.items[0].media.image, 'https://pod.example/show.jpg');
  assert.equal(classifyFormat(fetchedPod.items[0]), 'podcast');
  const podPriors = parseTaste('I like podcasts.');
  assert.ok(podPriors['kind:podcast'] > 0 && podPriors['keyword:podcast'] === undefined);
  const scoredPod = scoreItem(fetchedPod.items[0], graph, { priors: podPriors, weights: emptyWeights, now });
  assert.ok(scoredPod.blame.factors.some(f => f.label === 'Podcast episode' && f.delta === 0.7));

  // Newsletters with <itunes:*> headers or sparse audio enclosures must not promote plain text posts to podcast
  const itunesBlogRss = '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Text Substack</title>' +
    '<itunes:author>Writer</itunes:author><itunes:category text="Technology"/>' +
    '<item><title>Essay 1</title><link>https://sub.example/1</link><description>Text only.</description></item>' +
    '<item><title>Essay 2</title><link>https://sub.example/2</link><description>Also text.</description></item></channel></rss>';
  const parsedBlog = parseFeed(itunesBlogRss, 'https://sub.example/feed');
  assert.equal(parsedBlog.isPodcast, false);
  const fetchedBlog = await fetchSource(
    { uri: 'https://sub.example/feed', adapter: 'rss', kind: 'post', label: 'Substack' }, 'writer',
    mockNet({ 'https://sub.example/feed': itunesBlogRss })
  );
  assert.deepEqual(fetchedBlog.items.map(i => i.kind), ['post', 'post']);

  const hybridRss = '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>Hybrid</title>' +
    '<itunes:author>Host</itunes:author>' +
    '<item><title>Text A</title><link>https://hyb.example/a</link></item>' +
    '<item><title>Text B</title><link>https://hyb.example/b</link></item>' +
    '<item><title>Text C</title><link>https://hyb.example/c</link></item>' +
    '<item><title>Audio Ep</title><link>https://hyb.example/ep</link><enclosure url="https://hyb.example/ep.mp3" type="audio/mpeg" length="99"/></item></channel></rss>';
  const fetchedHybrid = await fetchSource(
    { uri: 'https://hyb.example/feed', adapter: 'rss', kind: 'post', label: 'Hybrid' }, 'host',
    mockNet({ 'https://hyb.example/feed': hybridRss })
  );
  assert.deepEqual(fetchedHybrid.items.map(i => i.kind), ['post', 'post', 'post', 'podcast']);

  assert.equal(guessSource('https://paperswelove.org/papers_feed.xml').kind, 'paper');
  assert.equal(guessSource('https://export.arxiv.org/rss/cs.AI').kind, 'paper');
  const stalePod = { kind: 'podcast', adapter: 'rss', sourceUri: 'https://sub.example/feed', media: {} };
  const ytTopic = { kind: 'film', adapter: 'youtube', sourceUri: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1', media: {} };
  const pwlItem = { kind: 'post', adapter: 'atom', sourceUri: 'https://paperswelove.org/papers_feed.xml', media: {} };
  const realPod = { kind: 'podcast', adapter: 'rss', sourceUri: 'https://pod.example/rss', media: { audio: 'https://pod.example/1.mp3' } };
  assert.equal(matchesKindFilter(stalePod, ['podcast']), false);
  assert.equal(matchesKindFilter(stalePod, ['post']), true);
  assert.equal(matchesKindFilter(ytTopic, ['video']), true);
  assert.equal(matchesKindFilter(pwlItem, ['paper']), true);
  assert.deepEqual(countFeedKinds([stalePod, ytTopic, pwlItem, realPod]), { post: 1, paper: 1, video: 1, podcast: 1 });

  // Multi-source link aggregators (distinct external domains) get a gentler repeat ramp than single-voice authors,
  // while still blocking back-to-back stacking and penalizing repeated target domains
  const aggItems = [
    mkItem({ id: 'hn-1', authorId: 'hacker-news', sourceLabel: 'Hacker News', itemUri: 'https://alpha.example/a', title: 'Alpha hardware design', body: '', publishedAt: '2026-11-29T11:50:00Z' }),
    mkItem({ id: 'hn-2', authorId: 'hacker-news', sourceLabel: 'Hacker News', itemUri: 'https://beta.example/b', title: 'Beta compiler trick', body: '', publishedAt: '2026-11-29T11:45:00Z' }),
    mkItem({ id: 'hn-3', authorId: 'hacker-news', sourceLabel: 'Hacker News', itemUri: 'https://gamma.example/c', title: 'Gamma graphics demo', body: '', publishedAt: '2026-11-29T11:40:00Z' }),
    mkItem({ id: 'hn-4', authorId: 'hacker-news', sourceLabel: 'Hacker News', itemUri: 'https://delta.example/d', title: 'Delta kernel note', body: '', publishedAt: '2026-11-29T11:35:00Z' }),
    mkItem({ id: 'hn-5', authorId: 'hacker-news', sourceLabel: 'Hacker News', itemUri: 'https://alpha.example/second', title: 'Second story on alpha domain', body: '', publishedAt: '2026-11-29T11:30:00Z' }),
    mkItem({ id: 'solo-1', authorId: 'karpathy', itemUri: 'https://karpathy.example/1', title: 'Solo voice essay', body: 'A deep longform essay on neural network training.', publishedAt: '2026-11-29T10:00:00Z' }),
    mkItem({ id: 'solo-2', authorId: 'gwern', itemUri: 'https://gwern.example/1', title: 'Second solo essay', body: 'A deep longform investigation of statistics and craft.', publishedAt: '2026-11-26T09:00:00Z' })
  ].map(it => scoreItem(it, graph, { priors, weights: emptyWeights, now }));
  const aggSlate = diversifyCurated(aggItems, { balanceKinds: false });
  const hnSecond = aggSlate.find(i => i.author.id === 'hacker-news' && i.blame.factors.some(f => f.label.startsWith('Feed diversity · #2')));
  assert.ok(hnSecond, 'aggregator keeps gentle #2 penalty');
  assert.equal(hnSecond!.blame.factors.find(f => f.label.startsWith('Feed diversity · #2'))!.delta, -0.25);
  const dupHost = aggSlate.find(i => i.id === 'hn-5')!;
  assert.ok(dupHost.blame.factors.some(f => f.label === 'Domain diversity · #2 from alpha.example' && f.delta === -1.2));

  // Vote / comment / view / citation count extraction across YouTube, RSS slash:comments, Scholar, OpenAlex, and HN
  const ytXml = '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"><title>YT</title>' +
    '<entry><yt:videoId>vid12345678</yt:videoId><title>Video</title><link rel="alternate" href="https://www.youtube.com/watch?v=vid12345678"/>' +
    '<media:group><media:community><media:starRating count="71061" average="5.0"/><media:statistics views="3007536"/></media:community></media:group></entry></feed>';
  const [ytItem] = normalizeFeed(parseFeed(ytXml), { uri: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC1', kind: 'video', label: 'YouTube', adapter: 'youtube' }, 'karpathy');
  assert.equal(ytItem.media.engagement?.views, 3007536);
  assert.equal(ytItem.media.engagement?.likes, 71061);

  const slashRss = '<rss version="2.0" xmlns:slash="http://purl.org/rss/1.0/modules/slash/"><channel><title>Blog</title><item><title>Post</title><link>https://b.example/1</link><slash:comments>27</slash:comments></item><item><title>Plain</title><link>https://b.example/2</link></item></channel></rss>';
  const [slashItem, plainItem] = normalizeFeed(parseFeed(slashRss), { uri: 'https://b.example/rss', kind: 'post', label: 'Blog', adapter: 'rss' }, 'karpathy');
  assert.equal(slashItem.media.engagement?.comments, 27);
  assert.equal(slashItem.media.engagement?.views, undefined);
  assert.equal(plainItem.media.engagement, undefined);

  const [oaCited] = parseOpenAlex({
    results: [{ id: 'https://openalex.org/W9', display_name: 'Cited Paper', doi: 'https://doi.org/10.1/c', publication_date: '2026-05-01', cited_by_count: 18, primary_location: { source: { display_name: 'Nature' } } }]
  }, { uri: 'https://api.openalex.org/works?filter=author.id:A1', adapter: 'openalex', label: 'OpenAlex', kind: 'paper' }, 'david-baker');
  assert.equal(oaCited.media.engagement?.citations, 18);

  const [schCited] = parseScholar('<table><tr class="gsc_a_tr"><td><a class="gsc_a_at" href="/citations?citation_for_view=abc:1">Paper</a><div class="gs_gray">Auth</div><div class="gs_gray">Cell</div></td><td class="gsc_a_c"><a class="gsc_a_ac">42</a></td><td class="gsc_a_y">2025</td></tr></table>', { uri: 'https://scholar.google.com/citations?user=abc', adapter: 'scholar', label: 'Google Scholar', kind: 'paper' }, 'sci');
  assert.equal(schCited.media.engagement?.citations, 42);

  const hnItem = mkItem({ id: 'hn-api', authorId: 'hacker-news', media: { alsoOn: [{ label: 'Hacker News', itemUri: 'https://news.ycombinator.com/item?id=50693649' }] } });
  await enrichHackerNewsEngagement([hnItem], mockNet({ 'https://hacker-news.firebaseio.com/v0/item/50693649.json': JSON.stringify({ score: 106, descendants: 49 }) }));
  assert.equal(hnItem.media.engagement?.points, 106);
  assert.equal(hnItem.media.engagement?.comments, 49);
});

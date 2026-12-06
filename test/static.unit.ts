import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { defaultSeed } from '../engine/people.ts';
import { createStore, refreshFeeds } from '../engine/refresh.ts';
import { buildStaticSite, createEngine, runRefresh } from '../engine/service.ts';
import { parseFeed } from '../engine/xml.ts';
import {
  buildClientOurSpaceXml, buildLuckyPool, editionTimeline, filterPostersFzf, formatCount, formatDurationLabel, formatInlineText,
  formatUriLabel, highlightFuzzy, KINDS, nextTheme, personPageUrl, pickLuckyConnection, pickLuckyTarget, renderFeedSpinner, renderItemHtml,
  renderWhyHtml, resolveTheme, safeUrl
} from '../web/app.ts';
import {
  base64ToUtf8, clearAdminSession, clearUserSignals, commitStateToGitHub, createKonamiDetector, createStaticEngine,
  diffStates, fetchLiveFeeds, GITHUB_API_BASE, loadAdminSession, loadLiveCache, loadUserSignals, parseLiveRssXml,
  parseRepoSlug, parseYouTubeSubscriptionsCsv, recordItemDwell, recordItemImpression, recordItemOpen,
  saveAdminSession, saveLiveCache, saveUserSignals, statesEqual, utf8ToBase64, validateRepoConfig, verifyGitHubToken
} from '../web/client.ts';
import { buildSemanticContext, cosineSim, decodeModel2VecBinary, encodeModel2VecBinary, extractTastePhrases } from '../web/embed.ts';
import { parseTaste, scoreItem, type Person, type ScoredItem } from '../web/rank.ts';

const execFileAsync = promisify(execFile);

test('static builder emits valid JS, strict CSP, and achieves exact parity with Node engine including discoveryPerFollow', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ml-static-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const outDir = join(dir, 'dist');
  const now = Date.parse('2026-11-28T16:00:00Z');

  const seed = defaultSeed();
  const me = { ...seed.people[0], sources: [{ kind: 'post', label: 'OurSpace XML', uri: 'https://me.example/rss.xml', adapter: 'ourspace' }], follows: ['tim-oreilly'] };
  const tim = { ...seed.people.find(p => p.id === 'tim-oreilly')!, sources: [{ kind: 'post', label: 'Radar', uri: 'https://tim.example/rss.xml', adapter: 'rss' }], follows: ['molly-white'] };
  const molly = { ...seed.people.find(p => p.id === 'molly-white')!, blogrollUrl: undefined, sources: [{ kind: 'post', label: 'Citation Needed', uri: 'https://molly.example/rss.xml', adapter: 'rss' }], follows: [] };

  const pages = new Map([
    ['https://me.example/rss.xml', '<rss version="2.0" xmlns:ourspace="https://github.com/murfalo/MurphyLand"><channel><title>murfalo</title><link>https://murfalo.com/</link><ourspace:taste>I like essays. Avoid commit logs.</ourspace:taste><item><title>My essay</title><link>https://me.example/p1</link><pubDate>2026-11-28T10:00:00Z</pubDate><description>A written summary of structural biology research with enough length for bonus.</description></item></channel></rss>'],
    ['https://tim.example/rss.xml', '<rss version="2.0"><channel><title>Tim</title><item><title>Open web</title><link>https://tim.example/p1</link><pubDate>2026-11-27T10:00:00Z</pubDate><description>Detailed essay about open web standards and RSS syndication ecosystems.</description></item></channel></rss>'],
    ['https://molly.example/rss.xml', '<rss version="2.0"><channel><title>Molly</title><item><title>Accountability</title><link>https://molly.example/p1</link><pubDate>2026-11-26T10:00:00Z</pubDate><description>Long investigation into public infrastructure accountability and tech policy.</description></item></channel></rss>']
  ]);

  const seedGraph = { people: [me, tim, molly] };
  const store = createStore({ dataDir, seedGraph });
  await refreshFeeds(store, {
    fetchImpl: (async (uri: string | URL | Request) => pages.has(String(uri)) ? new Response(pages.get(String(uri))) : new Response('', { status: 404 })) as typeof fetch,
    blueskyLookup: false
  });
  const nodeEngine = createEngine({ store, dataDir, now });
  nodeEngine.saveEdition({ date: '2026-11-27' });
  nodeEngine.saveEdition({ date: '2026-11-28' });

  const built = await buildStaticSite({ dataDir, outDir, seedGraph, cname: 'ml.murfalo.com', now });
  assert.equal(built.cname, 'ml.murfalo.com');
  assert.deepEqual(built.editions, ['2026-11-27', '2026-11-28']);

  // Verify every emitted JS file parses cleanly as valid JS
  for (const jsFile of ['app.js', 'rank.js', 'client.js', 'embed.js', 'theme.js']) {
    await execFileAsync(process.execPath, ['--check', join(outDir, jsFile)]);
  }
  const builtHtml = await readFile(join(outDir, 'index.html'), 'utf8');
  assert.ok(builtHtml.includes('<meta name="ourspace-mode" content="static">'));
  assert.ok(builtHtml.includes("script-src 'self'"));
  assert.equal((await readFile(join(outDir, 'CNAME'), 'utf8')).trim(), 'ml.murfalo.com');
  const hackerSpaceXml = await readFile(join(outDir, 'HackerSpace.xml'), 'utf8');
  const hackerSpace = parseFeed(hackerSpaceXml, 'https://ml.murfalo.com/HackerSpace.xml');
  assert.equal(hackerSpace.adapter, 'ourspace');
  assert.equal(hackerSpace.title, 'HackerSpace');
  assert.equal(hackerSpace.items.length, 0);
  assert.ok(hackerSpace.following.length >= 50);
  assert.ok(hackerSpace.tasteText.length > 0);
  assert.equal(new Set(hackerSpace.following).size, hackerSpace.following.length);
  assert.deepEqual(KINDS.map(([k]) => k), ['all', 'post', 'paper', 'video', 'podcast']);

  const bundle = JSON.parse(await readFile(join(outDir, 'data/bundle.json'), 'utf8'));
  assert.equal(bundle.repo.name, 'MurphyLand');
  assert.equal(Object.keys(bundle.priorEditions || {}).length, 2); // 2026-11-27 snapshot excludes future 2026-11-28 item
  const staticEngine = createStaticEngine(bundle, {
    now,
    fetchEdition: async date => JSON.parse(await readFile(join(outDir, `data/editions/${date}.json`), 'utf8'))
  });

  // Exact feed parity between Node engine and Static browser engine (including prior-edition cooldowns)
  const nodeFeed = nodeEngine.feed(new URLSearchParams({ sort: 'curated', limit: '20' }));
  const staticFeed = await staticEngine.feed(new URLSearchParams({ sort: 'curated', limit: '20' }));
  assert.ok(staticFeed.items.some(i => i.blame.factors.some(f => f.label === 'Featured yesterday')));
  assert.deepEqual(
    staticFeed.items.map(i => [i.id, i.score, i.blame.hop, i.blame.intermediaryId, i.blame.factors]),
    nodeFeed.items.map(i => [i.id, i.score, i.blame.hop, i.blame.intermediaryId, i.blame.factors])
  );
  // Exact Feeling Lucky pool parity between Node engine and Static browser engine
  assert.deepEqual(staticEngine.lucky(), nodeEngine.lucky());
  assert.ok(staticEngine.lucky().candidates.some(c => c.bucket === 'blog' && c.url === 'https://tim.example/p1'));
  assert.ok(staticEngine.lucky().candidates.some(c => c.bucket === 'creator' && c.authorId === 'molly-white'));
  assert.ok(!staticEngine.lucky().candidates.some(c => c.url === 'https://me.example/p1')); // excludes hop 0

  // Archived edition + mutations + exact undo + discoveryPerFollow diff
  assert.equal((await staticEngine.feed(new URLSearchParams({ edition: '2026-11-28' }))).total, 3);
  await assert.rejects(staticEngine.feed(new URLSearchParams({ edition: '2026-11-26' })), /Edition not found/);

  const firstId = staticFeed.items[0].id;
  staticEngine.vote({ itemId: firstId, vote: 1 });
  assert.equal(staticEngine.getDiff().dirty, true);
  // Voted items leave the curated feed on refresh, while remaining visible in chronological / poster views
  const afterVoteCurated = await staticEngine.feed(new URLSearchParams({ sort: 'curated', limit: '20' }));
  assert.ok(!afterVoteCurated.items.some(i => i.id === firstId));
  const afterVoteChrono = await staticEngine.feed(new URLSearchParams({ sort: 'chronological', limit: '20' }));
  assert.ok(afterVoteChrono.items.some(i => i.id === firstId && i.vote === 1));
  const afterVoteAuthor = await staticEngine.feed(new URLSearchParams({ sort: 'curated', author: staticFeed.items[0].author.id, limit: '20' }));
  assert.ok(afterVoteAuthor.items.some(i => i.id === firstId && i.vote === 1));
  staticEngine.vote({ itemId: firstId, vote: 0 });
  assert.equal(staticEngine.getDiff().dirty, false);
  const afterUnvoteCurated = await staticEngine.feed(new URLSearchParams({ sort: 'curated', limit: '20' }));
  assert.ok(afterUnvoteCurated.items.some(i => i.id === firstId));

  staticEngine.settings({ discoveryPerFollow: 25 });
  const diffLim = staticEngine.getDiff();
  assert.equal(diffLim.limitChanged, true);
  assert.ok(diffLim.summary.some(s => s.includes('25/follow')));
  for (const bad of ['', null, false, true, -1, 1.5, 999]) {
    assert.throws(() => staticEngine.settings({ discoveryPerFollow: bad }), /0 and 50/);
  }
  staticEngine.settings({ discoveryPerFollow: 10 });
  assert.equal(staticEngine.getDiff().dirty, false);

  // Unfollowing seed person + exact undo
  staticEngine.unfollow({ personId: 'tim-oreilly', action: 'unfollow' });
  assert.equal(staticEngine.getDiff().dirty, true);
  staticEngine.follow({ personId: 'tim-oreilly' });
  assert.equal(staticEngine.getDiff().dirty, false);

  // Mute intermediary hides 2nd-hop; promoting restores at hop 1
  staticEngine.unfollow({ personId: 'tim-oreilly', action: 'mute' });
  assert.equal((await staticEngine.feed(new URLSearchParams({ hop: '2' }))).total, 0);
  staticEngine.follow({ personId: 'molly-white' });
  assert.equal((await staticEngine.feed(new URLSearchParams({ author: 'molly-white' }))).items[0].blame.hop, 1);
  assert.equal(statesEqual(bundle.baseState, bundle.baseState, bundle.defaultTaste), true);
  staticEngine.discardDraft();
  assert.equal(staticEngine.getDiff().dirty, false);
});

test('staged static HTML and YouTube @handle resolve automatically during --missing-only refresh', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ml-staged-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const me = { ...defaultSeed().people[0], sources: [{ kind: 'post', label: 'Own', uri: 'https://me.example/rss.xml', adapter: 'rss' }], follows: [] };
  const store = createStore({ dataDir: dir, seedGraph: { people: [me] } });
  const pages = new Map([
    ['https://me.example/rss.xml', '<rss version="2.0"><channel><title>Me</title><item><title>Own</title><link>https://me.example/1</link></item></channel></rss>'],
    ['https://blog.example/', '<!doctype html><html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>'],
    ['https://blog.example/feed.xml', '<rss version="2.0"><channel><title>Blog</title><item><title>HTML Post</title><link>https://blog.example/p1</link></item></channel></rss>'],
    ['https://www.youtube.com/@creator', '<html><head><meta itemprop="channelId" content="UC_x5XG1OV2P6uZZ5FSM9Ttw"></head></html>'],
    ['https://www.youtube.com/feeds/videos.xml?channel_id=UC_x5XG1OV2P6uZZ5FSM9Ttw', '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015"><title>Creator</title><entry><yt:videoId>abc12345</yt:videoId><title>YT Video</title><link rel="alternate" href="https://www.youtube.com/watch?v=abc12345"/></entry></feed>']
  ]);
  await store.change('state', s => {
    s.people.push(
      { id: 'feed-html', name: 'blog.example', handle: '@blog', bio: '', avatar: 'BE', color: '#112233', siteUrl: 'https://blog.example/', followed: false, follows: [], sources: [{ kind: 'post', label: 'blog', uri: 'https://blog.example/', adapter: 'rss' }] },
      { id: 'feed-yt', name: 'yt', handle: '@yt', bio: '', avatar: 'YT', color: '#445566', siteUrl: 'https://www.youtube.com/', followed: false, follows: [], sources: [{ kind: 'post', label: 'yt', uri: 'https://www.youtube.com/@creator', adapter: 'rss' }] }
    );
    s.overrides['feed-html'] = { followed: true, muted: false };
    s.overrides['feed-yt'] = { followed: true, muted: false };
  });
  const res = await runRefresh({
    store, missingOnly: true,
    fetchImpl: (async (u: string | URL | Request) => pages.has(String(u)) ? new Response(pages.get(String(u))) : new Response('', { status: 404 })) as typeof fetch
  });
  assert.equal(res.errors.length, 0);
  const items = store.read('cache').items;
  assert.ok(items.some(i => i.title === 'HTML Post'));
  assert.ok(items.some(i => i.title === 'YT Video' && i.kind === 'video'));
});

test('Konami detector and GitHub admin client validate inputs, pin API origin, detect conflicts, and store tokens safely', async () => {
  let triggers = 0;
  const onKey = createKonamiDetector(() => { triggers++; });
  const seq = ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'b', 'a', 'Enter'];
  seq.slice(0, -1).forEach(k => onKey({ key: k }));
  onKey({ key: 'Enter', target: { tagName: 'INPUT' } });
  assert.equal(triggers, 0);
  let prevented = false;
  ['ArrowUp', ...seq].forEach(k => onKey({ key: k, preventDefault: () => { prevented = true; } }));
  assert.equal(triggers, 1);
  assert.equal(prevented, true);

  assert.deepEqual(parseRepoSlug('murfalo/MurphyLand'), { owner: 'murfalo', repo: 'MurphyLand' });
  assert.throws(() => validateRepoConfig({ owner: '../bad', repo: 'MurphyLand' }), /Invalid GitHub owner/);
  assert.throws(() => validateRepoConfig({ owner: 'murfalo', repo: 'MurphyLand', statePath: '.github/workflows/x.yml' }), /safe relative \.json/);
  assert.equal(base64ToUtf8(utf8ToBase64('More papers 📚 — less commits!')), 'More papers 📚 — less commits!');

  const token = 'github_pat_TEST_SECRET_VALUE';
  await assert.rejects(
    verifyGitHubToken({
      token, owner: 'murfalo', repo: 'MurphyLand',
      fetchImpl: (async (u: string | URL | Request) => {
        assert.ok(String(u).startsWith(GITHUB_API_BASE + '/repos/murfalo/MurphyLand'));
        return new Response(JSON.stringify({ permissions: { push: false } }), { status: 200 });
      }) as typeof fetch
    }),
    (err: any) => /read access/.test(err.message) && !err.message.includes(token)
  );

  const baseState = { tasteText: 'Base', discoveryPerFollow: 10, votes: {}, voteFeatures: {}, people: [], overrides: {} };
  const remoteChanged = { ...baseState, tasteText: 'Remote' };
  const localEdited = { ...baseState, tasteText: 'Local' };
  let puts = 0;
  const conflictFetch = (async (_u: string | URL | Request, init?: RequestInit) => {
    if ((init?.method || 'GET') === 'GET') {
      return new Response(JSON.stringify({ sha: 'sha1', content: utf8ToBase64(JSON.stringify(remoteChanged)) }), { status: 200 });
    }
    puts++;
    return new Response(JSON.stringify({ commit: { sha: 'abcdef123456' } }), { status: 200 });
  }) as typeof fetch;

  await assert.rejects(
    commitStateToGitHub({ token, owner: 'murfalo', repo: 'MurphyLand', stateObj: localEdited, expectedBaseState: baseState, fetchImpl: conflictFetch }),
    (err: any) => err.code === 'CONFLICT'
  );
  assert.equal(puts, 0);

  const synced = await commitStateToGitHub({ token, owner: 'murfalo', repo: 'MurphyLand', stateObj: remoteChanged, expectedBaseState: baseState, fetchImpl: conflictFetch });
  assert.equal(synced.alreadySynced, true);
  assert.equal(puts, 0);

  const forced = await commitStateToGitHub({ token, owner: 'murfalo', repo: 'MurphyLand', stateObj: localEdited, expectedBaseState: baseState, force: true, fetchImpl: conflictFetch });
  assert.equal(forced.shortSha, 'abcdef1');
  assert.equal(puts, 1);

  // Storage defaults to sessionStorage only; remember=true uses localStorage; pre-rename OurSpace session auto-migrates
  const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); }, size: () => m.size }; };
  const sess = mem(), pers = mem();
  saveAdminSession({ token, owner: 'murfalo', repo: 'MurphyLand' }, { remember: false, session: sess, persistent: pers });
  assert.equal(sess.size(), 1); assert.equal(pers.size(), 0);
  assert.equal(loadAdminSession({ session: sess, persistent: pers })?.remember, false);
  clearAdminSession({ session: sess, persistent: pers });
  assert.equal(loadAdminSession({ session: sess, persistent: pers }), null);

  pers.setItem('ourspace.admin.v1', JSON.stringify({ token, owner: 'murfalo', repo: 'OurSpace', branch: 'main', statePath: 'data/state.json' }));
  const migrated = loadAdminSession({ session: sess, persistent: pers });
  assert.equal(migrated?.repo, 'MurphyLand');
  assert.equal(JSON.parse(pers.getItem('ourspace.admin.v1')!).repo, 'MurphyLand');

  assert.equal(diffStates(baseState, { ...baseState, discoveryPerFollow: 20 }).limitChanged, true);
});

test('UI helpers enforce URL safety, compact links, fzf posters, Feeling Lucky, themes, editions, and Folio markup', async () => {
  for (const bad of ['javascript:alert(1)', 'https://example.com/\nfoo', '/foo/../bar', '/%2e%2e/x', '//evil.example/a', 'https://u:p@evil.example/a', 'data:image/svg+xml;base64,PHN2Zz4=']) {
    assert.equal(safeUrl(bad, true), '#', bad);
  }
  assert.equal(safeUrl('./murfalo.png'), './murfalo.png');
  assert.equal(formatDurationLabel('2360'), '39m');
  assert.equal(formatDurationLabel('01:12:00'), '1h 12m');
  assert.equal(formatDurationLabel('PT45M'), '45m');
  assert.equal(formatCount(999), '999');
  assert.equal(formatCount(1420), '1.4k');
  assert.equal(formatCount(84200), '84k');
  assert.equal(formatCount(3007536), '3M');
  assert.equal(formatUriLabel('https://www.omnycontent.com/d/playlist/a/b/c/podcast.rss'), 'omnycontent.com/podcast.rss');
  assert.equal(formatUriLabel('https://api.openalex.org/works?filter=author.id:A5053192926&per-page=15'), 'openalex.org/A5053192926');
  assert.ok(formatInlineText('Read https://example.com/a', { linkify: true }).includes('<a class="body-link"'));

  const people = [
    { id: 'murfalo', name: 'murfalo', handle: '@murfalo', hop: 0, siteUrl: 'https://murfalo.com/' },
    { id: 'simon', name: 'Simon Willison', handle: '@simonw', hop: 1, muted: false, siteUrl: 'https://simonwillison.net/' },
    { id: 'muted', name: 'Muted', handle: '@m', hop: 1, muted: true, siteUrl: 'https://m.example/' },
    { id: 'molly', name: 'Molly White', handle: '@molly0xfff', hop: 2, muted: false, siteUrl: 'https://mollywhite.net/' }
  ];
  assert.equal(pickLuckyConnection(people, { excludeId: 'simon', random: () => 0 })?.person.id, 'molly');
  assert.equal(personPageUrl({ siteUrl: '', sources: [{ uri: 'https://www.youtube.com/feeds/videos.xml?channel_id=../../evil' }] }), 'https://www.youtube.com/channel/..%2F..%2Fevil');
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(nextTheme('system', true), 'light');

  const fzf = filterPostersFzf('sw', people);
  assert.equal(fzf[0].value, 'simon');
  assert.ok(highlightFuzzy('Simon Willison', fzf[0].indices).includes('<mark>'));
  assert.deepEqual(editionTimeline(['2026-11-28', 'bad', '2026-11-27']), ['2026-11-27', '2026-11-28']);
  assert.ok(buildClientOurSpaceXml({ name: 'murfalo', following: ['https://a.example/rss'] }).includes('<ourspace:following>'));

  const card = renderItemHtml({
    id: 'x1', title: 'Test Post', body: 'Summary', itemUri: 'https://molly.example/1', sourceUri: 'https://molly.example/rss',
    sourceLabel: 'Blog', kind: 'post', publishedAt: '2026-11-28T00:00:00Z', vote: 0, score: 1.5,
    author: { id: 'molly', name: 'Molly White', handle: '@molly0xfff', followed: false },
    blame: { hop: 2, summary: 'Because you follow Simon', intermediaryId: 'simon', path: [{ id: 'murfalo', name: 'murfalo', feedUri: 'https://murfalo.com/rss.xml' }, { id: 'simon', name: 'Simon', feedUri: 'https://simon.net/atom' }, { id: 'molly', name: 'Molly', feedUri: 'https://molly.example/rss' }], factors: [{ label: 'Direct', delta: 1.5, type: 'graph' }] }
  }, 0, { openWhy: true, peopleById: new Map([['simon', { id: 'simon', name: 'Simon Willison', followed: true, muted: false }]]) });
  assert.ok(card.includes('entry-origin') && card.includes('why-panel') && card.includes('Unfollow Simon Willison') && !card.includes('Open ↗'));
  assert.ok(!card.includes('Why ·'));
  assert.ok(card.includes('aria-label="Score breakdown:'));
  assert.ok(card.includes('class="meta-hop meta-hop-2"') && card.includes('>2nd</span>'));

  // Compact single-line provenance chain: semantic <ol>/<li class="why-step">, linked names, spaced copyable text, no inline .why-uri bloat
  const chainMatch = /<ol class="why-chain"[^>]*>([\s\S]*?)<\/ol>/.exec(card);
  assert.ok(chainMatch);
  const chainHtml = chainMatch ? chainMatch[1] : '';
  assert.equal((chainHtml.match(/<li class="why-step"/g) || []).length, 3);
  assert.equal((chainHtml.match(/class="why-arrow"/g) || []).length, 2);
  assert.ok(chainHtml.includes('class="why-node-link" href="https://simon.net/atom"'));
  assert.ok(!chainHtml.includes('why-uri'));
  assert.equal(chainHtml.replace(/<[^>]+>/g, ''), 'murfalo → Simon → Molly');
  assert.ok(!card.includes('why-source')); // sourceUri === last path feedUri

  // Distinct source feed still renders .why-source; unsafe/missing feedUri falls back to plain .why-node-name; null path entries ignored
  const whyMultiFeed = renderWhyHtml({
    sourceUri: 'https://bsky.app/profile/molly.bsky.social/rss',
    author: { id: 'molly', name: 'Molly' },
    blame: {
      hop: 2,
      sourceFeedUri: 'https://bsky.app/profile/molly.bsky.social/rss',
      path: [
        { id: 'murfalo', name: 'murfalo', feedUri: 'javascript:alert(1)' },
        null,
        { id: 'simon', name: 'Simon' },
        { id: 'molly', name: 'Molly', feedUri: 'https://molly.example/rss' }
      ],
      factors: []
    }
  });
  assert.ok(whyMultiFeed.includes('Follow Molly'));
  assert.equal((whyMultiFeed.match(/<li class="why-step"/g) || []).length, 3);
  assert.ok(whyMultiFeed.includes('<span class="why-node-name">murfalo</span>'));
  assert.ok(whyMultiFeed.includes('<span class="why-node-name">Simon</span>'));
  assert.ok(!whyMultiFeed.includes('javascript:alert'));
  assert.ok(whyMultiFeed.includes('why-source') && whyMultiFeed.includes('bsky.app/@molly'));

  // Consistent Mine / 1st / 2nd reach badges + Why panel parity including fallback resolution and unknown-hop omission
  const mineCard = renderItemHtml({
    id: 'm0', title: 'Own Post', itemUri: 'https://murfalo.com/1', kind: 'post',
    author: { id: 'murfalo', name: 'murfalo' }, blame: { hop: 0 }
  }, 0, { meId: 'murfalo', displayName: 'murfalo', openWhy: true, enterIndex: 9 });
  assert.ok(mineCard.includes('class="meta-hop meta-hop-0"') && mineCard.includes('>Mine</span>'));
  assert.ok(mineCard.includes('is-entering') && mineCard.includes('--enter-i:6'));
  assert.ok(!mineCard.includes('why-actions'));

  const spinnerActive = renderFeedSpinner({ label: 'Loading more posts', active: true, gradId: 'igSpinFooter' });
  const spinnerIdle = renderFeedSpinner({ active: false, gradId: 'igSpinFooter' });
  assert.ok(spinnerActive.includes('feed-loader is-active') && (spinnerActive.match(/<rect /g) || []).length === 12);
  assert.ok(spinnerActive.includes('gradientUnits="userSpaceOnUse"') && spinnerIdle.includes('class="feed-loader"'));

  const firstCard = renderItemHtml({
    id: 'm1', title: 'First Post', itemUri: 'https://simon.net/1', kind: 'post',
    author: { id: 'simon', name: 'Simon Willison' }, blame: { hop: 1 }
  });
  assert.ok(firstCard.includes('class="meta-hop meta-hop-1"') && firstCard.includes('>1st</span>'));

  const inferredMine = renderItemHtml({
    id: 'm0b', title: 'Own Without Blame', itemUri: 'https://murfalo.com/2', kind: 'post',
    author: { id: 'murfalo', name: 'murfalo' }
  }, 0, { meId: 'murfalo', displayName: 'murfalo', openWhy: true });
  assert.ok(inferredMine.includes('class="meta-hop meta-hop-0"') && inferredMine.includes('>Mine</span>'));
  assert.ok(!inferredMine.includes('Follow murfalo') && !inferredMine.includes('why-actions'));

  const inferredFirst = renderItemHtml({
    id: 'm1b', title: 'First From Graph', itemUri: 'https://simon.net/2', kind: 'post',
    author: { id: 'simon', name: 'Simon Willison' }
  }, 0, { peopleById: new Map([['simon', { id: 'simon', name: 'Simon Willison', hop: 1 }]]) });
  assert.ok(inferredFirst.includes('class="meta-hop meta-hop-1"') && inferredFirst.includes('>1st</span>'));

  const authorHopOnly = renderItemHtml({
    id: 'm1c', title: 'First From Author Field', itemUri: 'https://simon.net/3', kind: 'post',
    author: { id: 'simon', name: 'Simon Willison', hop: 1 }
  });
  assert.ok(authorHopOnly.includes('class="meta-hop meta-hop-1"') && authorHopOnly.includes('>1st</span>'));

  const unknownHop = renderItemHtml({
    id: 'mX', title: 'Orphan', itemUri: 'https://x.example/1', kind: 'post',
    author: { id: 'ghost', name: 'Ghost' }, blame: { hop: 3 }
  });
  assert.ok(!unknownHop.includes('meta-hop'));

  // Podcast card renders Podcasts badge, formatted duration pill, and safe inline audio player (rejecting javascript: audio)
  const podCard = renderItemHtml({
    id: 'pod1', title: 'Joy Episode', body: 'How to build daily joy.', itemUri: 'https://omny.fm/shows/hl/ep1',
    sourceUri: 'https://www.omnycontent.com/d/playlist/a/b/c/podcast.rss', sourceLabel: 'Podcast', kind: 'podcast',
    publishedAt: '2026-11-28T08:00:00Z', vote: 0, score: 3.8,
    media: { audio: 'https://cdn.example/ep1.mp3', duration: '2360' },
    author: { id: 'the-happiness-lab', name: 'The Happiness Lab' }, blame: { hop: 1 }
  });
  assert.ok(podCard.includes('<span class="meta-dur">39m</span>'));
  assert.ok(podCard.includes('<span class="meta-kind">Podcasts</span>'));
  assert.ok(podCard.includes('<audio controls preload="none" src="https://cdn.example/ep1.mp3"></audio>'));
  const badPodCard = renderItemHtml({
    id: 'podBad', title: 'Bad Audio', itemUri: 'https://example.com/1', kind: 'podcast',
    media: { audio: 'javascript:alert(1)' }, author: { id: 'a', name: 'A' }, blame: { hop: 1 }
  });
  assert.ok(!badPodCard.includes('<audio'));

  // Engagement stats render compactly on cards (HN pts + linked comments without duplicate HN comments link, YouTube views/likes, citations)
  const hnCard = renderItemHtml({
    id: 'hn1', title: 'Domes', itemUri: 'https://domes.example/', kind: 'post',
    media: { engagement: { points: 106, comments: 49 }, alsoOn: [{ label: 'Hacker News', itemUri: 'https://news.ycombinator.com/item?id=50693649' }] },
    author: { id: 'hacker-news', name: 'Hacker News' }, blame: { hop: 1 }
  });
  assert.ok(hnCard.includes('106 pts') && hnCard.includes('49 comments ↗') && !hnCard.includes('HN comments'));
  const ytCard = renderItemHtml({
    id: 'yt1', title: 'Video Essay', itemUri: 'https://www.youtube.com/watch?v=abc', kind: 'video',
    media: { engagement: { views: 3007536, likes: 71061 } },
    author: { id: 'karpathy', name: 'Karpathy' }, blame: { hop: 1 }
  });
  assert.ok(ytCard.includes('3M views') && ytCard.includes('71k likes'));

  // Contracts: index.html CSP, single CSS file (no @import), defined CSS tokens and dark-theme value parity, SHA-pinned workflows
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8');
  const css = await readFile(new URL('../web/styles.css', import.meta.url), 'utf8');
  assert.ok(html.includes('Murphy land') && html.includes('./theme.js') && html.includes('id="compactToggle"') && html.includes("script-src 'self'") && html.includes("media-src 'self' https:"));
  assert.ok(css.includes('.feed-list.is-compact'));
  assert.ok(!css.includes('@import'));

  const lightCss = css.slice(0, css.indexOf('@media (prefers-color-scheme: dark)'));
  const mediaDarkCss = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'), css.indexOf(':root[data-theme="dark"]'));
  const explicitDarkCss = css.slice(css.indexOf(':root[data-theme="dark"]'), css.indexOf('*, *::before'));
  const tokensIn = (block: string) => Object.fromEntries(
    [...block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)].map(m => [m[1], m[2].trim().replace(/\s+/g, ' ')])
  );
  const lightVars = tokensIn(lightCss);
  const mediaDarkVars = tokensIn(mediaDarkCss);
  const explicitDarkVars = tokensIn(explicitDarkCss);
  for (const m of css.matchAll(/var\(\s*(--[a-z0-9-]+)\s*\)/gi)) {
    assert.ok(Object.hasOwn(lightVars, m[1]), `Undefined CSS token without fallback: ${m[1]}`);
  }
  for (const tok of ['--p700', '--pink-tint', '--pink-border', '--up-border', '--up-bg', '--chip', '--b200', '--b700', '--green', '--line-hover']) {
    assert.ok(Object.hasOwn(lightVars, tok) && Object.hasOwn(mediaDarkVars, tok) && Object.hasOwn(explicitDarkVars, tok), `Missing theme token ${tok}`);
  }
  assert.deepEqual(mediaDarkVars, explicitDarkVars);

  const daily = await readFile(new URL('../.github/workflows/daily.yml', import.meta.url), 'utf8');
  const ci = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  for (const [name, content] of [['daily.yml', daily], ['ci.yml', ci]]) {
    const uses = [...content.matchAll(/uses:\s*([^\s#]+)/g)].map(m => m[1]);
    assert.ok(uses.length > 0, name);
    for (const ref of uses) assert.match(ref, /@[0-9a-f]{40}$/, `${name}: ${ref}`);
  }
  assert.ok(daily.includes('node engine/service.ts --refresh --missing-only'));
  assert.ok(daily.includes('ref: ${{ needs.refresh.outputs.sha || github.sha }}'));
  assert.ok(daily.includes('persist-credentials: false') && ci.includes('persist-credentials: false'));
});

test('private browser UserSignals, YouTube Takeout CSV importer, and static personalization stay strictly local', async () => {
  // YouTube Takeout subscriptions.csv parsing (BOM, quoted commas, deduplication)
  const csv = [
    '\uFEFFChannel Id,Channel Url,Channel Title',
    'UCXUPKJO5MZQN11PqgIvyuvQ,http://www.youtube.com/channel/UCXUPKJO5MZQN11PqgIvyuvQ,"Andrej Karpathy, AI"',
    'UCXUPKJO5MZQN11PqgIvyuvQ,http://www.youtube.com/channel/UCXUPKJO5MZQN11PqgIvyuvQ,"Andrej Karpathy, AI"',
    'UC_x5XG1OV2P6uZZ5FSM9Ttw,https://www.youtube.com/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw,Google for Developers',
    'invalid,https://example.com,Not A Channel'
  ].join('\r\n');
  const channels = parseYouTubeSubscriptionsCsv(csv);
  assert.equal(channels.length, 2);
  assert.equal(channels[0].title, 'Andrej Karpathy, AI');
  assert.equal(channels[0].feedUri, 'https://www.youtube.com/feeds/videos.xml?channel_id=UCXUPKJO5MZQN11PqgIvyuvQ');
  assert.equal(channels[1].channelId, 'UC_x5XG1OV2P6uZZ5FSM9Ttw');

  // Private localStorage signal helpers: open, dwell (capped at 2700s), impressions, clear
  const mem = (() => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); } };
  })();
  const t0 = Date.parse('2026-11-29T10:00:00Z');
  const sig = loadUserSignals(mem);
  assert.equal(sig.enabled, true);
  recordItemOpen(sig, 'it-a', ['kind:post', 'author:tim', 'word:essay'], t0);
  recordItemDwell(sig, 'it-a', 9999, t0 + 10_000);
  assert.equal(recordItemImpression(sig, 'it-b', ['kind:post', 'author:molly'], t0), true);
  assert.equal(recordItemImpression(sig, 'it-b', ['kind:post', 'author:molly'], t0 + 60_000), false); // 30m reload dedupe
  assert.equal(recordItemImpression(sig, 'it-b', ['kind:post', 'author:molly'], t0 + 35 * 60_000), true);
  saveUserSignals(sig, mem);
  const reloaded = loadUserSignals(mem);
  assert.equal(reloaded.items['it-a'].opens, 1);
  assert.equal(reloaded.items['it-a'].dwellSec, 2700);
  assert.equal(reloaded.items['it-b'].impressions, 2);

  // Static engine applies private browser signals without dirtying committable GitHub state
  const now = Date.parse('2026-11-29T12:00:00Z');
  const bundle = {
    meId: 'murfalo',
    defaultTaste: 'I like essays.',
    baseState: { tasteText: 'I like essays.', discoveryPerFollow: 10, votes: {}, voteFeatures: {}, people: [], overrides: {} },
    people: [
      { id: 'murfalo', name: 'murfalo', handle: '@murfalo', bio: '', avatar: 'M', color: '#111', siteUrl: 'https://murfalo.com/', followed: true, follows: ['tim'], sources: [] },
      { id: 'tim', name: 'Tim', handle: '@tim', bio: '', avatar: 'T', color: '#222', siteUrl: 'https://tim.example/', followed: true, follows: [], sources: [{ kind: 'post', label: 'Blog', uri: 'https://tim.example/rss', adapter: 'rss' }] }
    ],
    edges: [],
    items: [
      { id: 'it-a', authorId: 'tim', title: 'Opened earlier essay', body: 'Detailed essay that the reader already opened earlier today.', itemUri: 'https://tim.example/1', sourceUri: 'https://tim.example/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post', publishedAt: '2026-11-29T09:00:00Z', tags: [], media: {}, live: true },
      { id: 'it-c', authorId: 'tim', title: 'Fresh unread essay', body: 'Another detailed essay from the same author that has not been opened yet.', itemUri: 'https://tim.example/2', sourceUri: 'https://tim.example/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post', publishedAt: '2026-11-29T08:00:00Z', tags: [], media: {}, live: true }
    ]
  };
  const eng = createStaticEngine(bundle, { now, sessionStartMs: now, getSignals: () => reloaded });
  const feed = await eng.feed(new URLSearchParams({ sort: 'curated', limit: '10' }));
  assert.equal(feed.items[0].id, 'it-c'); // unread ranks ahead of already-opened
  assert.ok(feed.items[1].blame.factors.some(f => f.label === 'Already opened'));
  assert.equal(eng.getDiff().dirty, false); // private signals never pollute GitHub state!
  assert.equal('signals' in eng.exportState(), false);

  const cleared = clearUserSignals(mem, true);
  assert.deepEqual(cleared.items, {});
  assert.equal(Object.keys(loadUserSignals(mem).items).length, 0);

  // Browser live feed fetcher: HN Firebase + Bluesky AppView + CORS RSS + ID adoption + silent skip on CORS error
  const parsedXml = parseLiveRssXml(
    '<rss version="2.0" xmlns:slash="http://purl.org/rss/1.0/modules/slash/"><channel><item><title><![CDATA[Fresh &amp; Live]]></title><link>https://tim.example/new</link><pubDate>Sun, 29 Nov 2026 11:30:00 GMT</pubDate><description>Live essay body.</description><slash:comments>9</slash:comments></item></channel></rss>',
    { uri: 'https://tim.example/rss', kind: 'post', label: 'Blog', adapter: 'rss' },
    'tim'
  );
  assert.equal(parsedXml.length, 1);
  assert.equal(parsedXml[0].title, 'Fresh & Live');
  assert.equal(parsedXml[0].media.engagement?.comments, 9);

  const liveBundle = {
    meId: 'murfalo',
    defaultTaste: 'I like posts.',
    baseState: { tasteText: 'I like posts.', discoveryPerFollow: 10, votes: {}, voteFeatures: {}, people: [], overrides: {} },
    people: [
      { id: 'murfalo', name: 'murfalo', handle: '@murfalo', bio: '', avatar: 'M', color: '#111', siteUrl: 'https://murfalo.com/', followed: true, follows: ['hn', 'tim'], sources: [] },
      { id: 'hn', name: 'Hacker News', handle: '@hn', bio: '', avatar: 'HN', color: '#f60', siteUrl: 'https://news.ycombinator.com/', followed: true, follows: [], sources: [{ kind: 'post', label: 'Hacker News', uri: 'https://news.ycombinator.com/rss', adapter: 'rss' }] },
      { id: 'tim', name: 'Tim', handle: '@tim', bio: '', avatar: 'T', color: '#222', siteUrl: 'https://tim.example/', followed: true, follows: [], sources: [
        { kind: 'post', label: 'Bluesky', uri: 'https://bsky.app/profile/tim.example/rss', adapter: 'rss' },
        { kind: 'post', label: 'Blog', uri: 'https://tim.example/rss', adapter: 'rss' }
      ] }
    ],
    edges: [],
    items: [
      { id: 'bundle-hn-1', authorId: 'hn', title: 'Old HN Title', body: '', itemUri: 'https://story.example/1', sourceUri: 'https://news.ycombinator.com/rss', sourceLabel: 'Hacker News', adapter: 'rss', kind: 'post', publishedAt: '2026-11-29T10:00:00Z', tags: [], media: { engagement: { points: 50, comments: 10 } }, live: true }
    ]
  };
  const liveEng = createStaticEngine(liveBundle, { now });
  const mockLiveFetch = (async (u: string | URL | Request) => {
    const url = String(u);
    if (url.endsWith('/topstories.json')) return Response.json([101, 102]);
    if (url.endsWith('/item/101.json')) return Response.json({ id: 101, type: 'story', title: 'Updated HN Story', url: 'https://story.example/1', time: Math.floor(now / 1000) - 3600, score: 312, descendants: 84 });
    if (url.endsWith('/item/102.json')) return Response.json({ id: 102, type: 'story', title: 'Brand New HN Story', url: 'https://story.example/2', time: Math.floor(now / 1000) - 600, score: 140, descendants: 25 });
    if (url.includes('app.bsky.feed.getAuthorFeed')) return Response.json({ feed: [{ post: { uri: 'at://did:plc:1/app.bsky.feed.post/abc123', record: { text: 'Live Bluesky post right now!', createdAt: '2026-11-29T11:55:00Z' }, likeCount: 44, repostCount: 5, replyCount: 3, quoteCount: 1 } }] });
    if (url === 'https://tim.example/rss') throw new TypeError('CORS blocked');
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const liveCtx = liveEng.liveContext();
  const fetched = await fetchLiveFeeds(liveCtx.graph, liveCtx.items, { fetchImpl: mockLiveFetch });
  assert.equal(fetched.refreshedSources, 2); // HN + Bluesky succeeded; CORS-blocked blog skipped silently
  const updatedHn = fetched.items.find(i => i.itemUri === 'https://story.example/1')!;
  assert.equal(updatedHn.id, 'bundle-hn-1'); // adopts existing bundle ID!
  assert.equal(updatedHn.media.engagement?.points, 312);
  const mergeRes = liveEng.mergeLiveItems(fetched.items, fetched.fetchedAt);
  assert.equal(mergeRes.updated, 1);
  assert.equal(mergeRes.added, 2);
  const liveFeed = await liveEng.feed(new URLSearchParams({ sort: 'chronological', limit: '10' }));
  assert.equal(liveFeed.total, 3);
  assert.equal(liveFeed.items.find(i => i.id === 'bundle-hn-1')?.media.engagement?.points, 312);
  assert.ok(liveFeed.items.some(i => i.title === 'Brand New HN Story'));
  assert.ok(liveFeed.items.some(i => i.title.includes('Live Bluesky post')));
  // Voting on a brand-new live item works seamlessly
  liveEng.vote({ itemId: liveFeed.items.find(i => i.title === 'Brand New HN Story')!.id, vote: 1 });
  saveLiveCache({ fetchedAt: now, items: fetched.items, refreshedSources: fetched.refreshedSources }, mem);
  assert.equal(loadLiveCache(mem)?.items.length, 3);
});

test('taste-informed Feeling Lucky mixes YouTube videos, blogs, Bluesky posts, and creators with wellness guards and anti-repeat', () => {
  const people: Person[] = [
    { id: 'me', name: 'Me', handle: '@me', bio: '', avatar: 'M', color: '#111', siteUrl: 'https://me.example/', hop: 0, followed: true, muted: false, sources: [] },
    { id: 'yt-creator', name: 'Film Essayist', handle: '@essay', bio: '', avatar: 'FE', color: '#222', siteUrl: 'https://youtube.com/@essay', hop: 1, followed: true, muted: false, sources: [] },
    { id: 'blogger', name: 'Deep Blogger', handle: '@blog', bio: '', avatar: 'DB', color: '#333', siteUrl: 'https://blog.example/', hop: 1, followed: true, muted: false, sources: [] },
    { id: 'bsky-user', name: 'Thoughtful Poster', handle: '@bsky', bio: '', avatar: 'TP', color: '#444', siteUrl: 'https://bsky.app/profile/tp.bsky.social', hop: 2, followed: false, muted: false, sources: [] },
    { id: 'muted-user', name: 'Muted', handle: '@muted', bio: '', avatar: 'X', color: '#555', siteUrl: 'https://muted.example/', hop: 1, followed: true, muted: true, sources: [] }
  ];

  const mkScored = (over: Partial<ScoredItem> & { id: string; authorId: string; hop: 0 | 1 | 2; score: number }): ScoredItem => {
    const p = people.find(x => x.id === over.authorId)!;
    return {
      id: over.id,
      title: over.title ?? over.id,
      body: over.body ?? 'Longform written summary with enough detail.',
      itemUri: over.itemUri ?? `https://example.com/${over.id}`,
      sourceUri: over.sourceUri ?? `https://example.com/${over.authorId}/rss`,
      sourceLabel: over.sourceLabel ?? 'Blog',
      adapter: over.adapter ?? 'rss',
      kind: over.kind ?? 'post',
      publishedAt: over.publishedAt ?? '2026-11-29T12:00:00Z',
      tags: over.tags ?? [],
      media: over.media ?? {},
      author: { id: p.id, name: p.name, handle: p.handle, siteUrl: p.siteUrl, avatar: p.avatar, color: p.color, followed: Boolean(p.followed) },
      vote: over.vote ?? 0,
      score: over.score,
      blame: {
        hop: over.hop, summary: '', discoveryMethod: null, intermediaryId: null, sourceFeedUri: '', path: [],
        factors: over.blame?.factors ?? [{ label: 'Direct follow', delta: over.score, type: 'graph' }]
      }
    };
  };

  const items: ScoredItem[] = [
    mkScored({ id: 'self-post', authorId: 'me', hop: 0, score: 5, itemUri: 'https://me.example/own' }),
    mkScored({ id: 'muted-post', authorId: 'muted-user', hop: 1, score: 5, itemUri: 'https://muted.example/p1' }),
    mkScored({ id: 'downvoted-blog', authorId: 'blogger', hop: 1, score: 4, vote: -1, itemUri: 'https://blog.example/bad' }),
    mkScored({
      id: 'yt-high', authorId: 'yt-creator', hop: 1, score: 3.5, kind: 'film', adapter: 'youtube', sourceLabel: 'YouTube',
      itemUri: 'https://www.youtube.com/watch?v=AAAAAAAAAAA',
      blame: { hop: 1, summary: '', discoveryMethod: null, intermediaryId: null, sourceFeedUri: '', path: [], factors: [{ label: 'Taste for film', delta: 1.35, type: 'taste' }, { label: 'Full video', delta: 0.75, type: 'quality' }] }
    }),
    mkScored({
      id: 'yt-low', authorId: 'yt-creator', hop: 1, score: 0.4, kind: 'video', adapter: 'youtube', sourceLabel: 'YouTube',
      itemUri: 'https://www.youtube.com/watch?v=BBBBBBBBBBB',
      blame: { hop: 1, summary: '', discoveryMethod: null, intermediaryId: null, sourceFeedUri: '', path: [], factors: [{ label: 'Freshness', delta: 0.4, type: 'recency' }] }
    }),
    mkScored({
      id: 'yt-short', authorId: 'yt-creator', hop: 1, score: 3, kind: 'video', adapter: 'youtube', sourceLabel: 'YouTube',
      itemUri: 'https://www.youtube.com/shorts/CCCCCCCCCCC'
    }),
    mkScored({
      id: 'blog-substack', authorId: 'blogger', hop: 1, score: 3.2, kind: 'book', adapter: 'rss', sourceLabel: 'Substack',
      itemUri: 'https://blog.example/essay-1',
      blame: { hop: 1, summary: '', discoveryMethod: null, intermediaryId: null, sourceFeedUri: '', path: [], factors: [{ label: 'Taste for book', delta: 1.35, type: 'taste' }, { label: 'Substantive writing', delta: 0.45, type: 'quality' }] }
    }),
    mkScored({
      id: 'bsky-clean', authorId: 'bsky-user', hop: 2, score: 2.2, kind: 'post', adapter: 'rss', sourceLabel: 'Bluesky',
      sourceUri: 'https://bsky.app/profile/tp.bsky.social/rss',
      itemUri: 'https://bsky.app/profile/tp.bsky.social/post/good1',
      blame: { hop: 2, summary: '', discoveryMethod: 'bluesky', intermediaryId: 'blogger', sourceFeedUri: '', path: [], factors: [{ label: 'Shares a link', delta: 0.2, type: 'quality' }, { label: 'Taste keyword · science', delta: 0.9, type: 'taste' }] }
    }),
    mkScored({
      id: 'bsky-outrage', authorId: 'bsky-user', hop: 2, score: 1.5, kind: 'post', adapter: 'rss', sourceLabel: 'Bluesky',
      sourceUri: 'https://bsky.app/profile/tp.bsky.social/rss',
      itemUri: 'https://bsky.app/profile/tp.bsky.social/post/bad1',
      blame: { hop: 2, summary: '', discoveryMethod: 'bluesky', intermediaryId: 'blogger', sourceFeedUri: '', path: [], factors: [{ label: 'Wellness · outrage/FUD framing', delta: -0.55, type: 'wellness' }] }
    })
  ];

  const pool = buildLuckyPool(items, people, parseTaste('I like film essays and science blogs.'));
  const keys = new Set(pool.candidates.map(c => c.key));
  assert.ok(keys.has('item:yt-high') && keys.has('item:yt-low'));
  assert.ok(keys.has('item:blog-substack'));
  assert.ok(keys.has('item:bsky-clean'));
  assert.ok(keys.has('person:yt-creator') && keys.has('person:blogger') && keys.has('person:bsky-user'));
  // Excludes self, muted, downvoted, Shorts, and wellness-flagged Bluesky posts
  assert.ok(!keys.has('item:self-post') && !keys.has('person:me'));
  assert.ok(!keys.has('item:muted-post') && !keys.has('person:muted-user'));
  assert.ok(!keys.has('item:downvoted-blog'));
  assert.ok(!keys.has('item:yt-short'));
  assert.ok(!keys.has('item:bsky-outrage'));

  // Taste-matched video gets substantially higher sampling weight than low-taste video
  const ytHigh = pool.candidates.find(c => c.key === 'item:yt-high')!;
  const ytLow = pool.candidates.find(c => c.key === 'item:yt-low')!;
  assert.equal(ytHigh.bucket, 'video');
  assert.ok(ytHigh.weight > ytLow.weight * 2);

  // Negative taste prior for videos reduces video bucket weight
  const noVideoPool = buildLuckyPool(items, people, parseTaste("I don't like YouTube videos."));
  assert.ok(noVideoPool.bucketWeights.video < pool.bucketWeights.video * 0.5);

  // Sampling hits all 4 buckets and respects anti-repeat exclusions
  const seenBuckets = new Set<string>();
  const recent: string[] = [];
  let lastBucket: any = '';
  let lastAuthor = '';
  for (let i = 0; i < 6; i++) {
    const pick = pickLuckyTarget(pool, {
      excludeKeys: recent,
      lastKey: recent.at(-1) || '',
      lastBucket,
      lastAuthorId: lastAuthor,
      random: () => (i * 0.23) % 1
    });
    assert.ok(pick);
    assert.ok(!recent.includes(pick.key));
    recent.push(pick.key);
    seenBuckets.add(pick.bucket);
    lastBucket = pick.bucket;
    lastAuthor = pick.authorId;
  }
  assert.ok(seenBuckets.has('video') && seenBuckets.has('blog') && seenBuckets.has('bluesky') && seenBuckets.has('creator'));

  // Falls back cleanly to creator-only pool when no items exist
  const creatorOnly = buildLuckyPool([], people);
  const cPick = pickLuckyTarget(creatorOnly, { random: () => 0 });
  assert.equal(cPick?.bucket, 'creator');
});

test('Model2Vec int4/int8 binary codec, WordPiece tokenizer, semantic taste avoidance, and multi-interest vote matching', () => {
  // Synthetic 4-D semantic space: dim0=politics, dim1=biology, dim2=ai, dim3=music
  const tokens = ['[PAD]', '[UNK]', 'politics', 'trump', 'senate', 'biology', 'protein', 'enzyme', 'ai', 'llm', 'music', 'album', '##s', 'general'];
  const dim = 4;
  const f32 = new Float32Array(tokens.length * dim);
  const set = (tok: string, v: [number, number, number, number]) => {
    const idx = tokens.indexOf(tok);
    for (let j = 0; j < dim; j++) f32[idx * dim + j] = v[j];
  };
  set('politics', [1, 0, 0, 0]);
  set('trump', [0.95, 0, 0, 0]);
  set('senate', [0.9, 0, 0, 0]);
  set('biology', [0, 1, 0, 0]);
  set('protein', [0, 0.95, 0, 0]);
  set('enzyme', [0, 0.9, 0, 0]);
  set('ai', [0, 0, 1, 0]);
  set('llm', [0, 0, 0.95, 0]);
  set('music', [0, 0, 0, 1]);
  set('album', [0, 0, 0, 0.95]);
  set('##s', [0.01, 0.01, 0.01, 0.01]);
  set('general', [0.1, 0.1, 0.1, 0.1]);

  for (const bits of [4, 8] as const) {
    const bin = encodeModel2VecBinary(tokens, f32, dim, bits);
    const model = decodeModel2VecBinary(bin);
    assert.equal(model.dim, 4);
    assert.equal(model.vocabSize, tokens.length);
    assert.equal(model.bits, bits);
    // WordPiece subword split ("proteins" -> "protein" + "##s")
    assert.equal(model.tokenize('proteins').length, 2);
    assert.ok(cosineSim(model.embed('politics'), model.embed('trump senate')) > 0.95);
    assert.ok(cosineSim(model.embed('biology'), model.embed('protein enzyme')) > 0.95);
    assert.ok(cosineSim(model.embed('politics'), model.embed('protein enzyme')) < 0.1);
  }

  const phrases = extractTastePhrases('I like technical essays, biology, and AI. Avoid politics and drama.');
  assert.deepEqual(phrases.positive, ['technical essays', 'biology', 'AI']);
  assert.deepEqual(phrases.negative.map(n => [n.text, n.strong]), [['politics', true], ['drama', true]]);

  const model = decodeModel2VecBinary(encodeModel2VecBinary(tokens, f32, dim, 4));
  const people: Person[] = [
    { id: 'me', name: 'Me', handle: '@me', bio: '', avatar: 'M', color: '#111', siteUrl: 'https://me.example/', hop: 0, followed: true, muted: false, sources: [] },
    { id: 'a1', name: 'Author', handle: '@a', bio: '', avatar: 'A', color: '#222', siteUrl: 'https://a.example/', hop: 1, followed: true, muted: false, sources: [] }
  ];
  const graph = { me: people[0], people: new Map(people.map(p => [p.id, p])) };
  const now = Date.parse('2026-12-01T12:00:00Z');
  const rawItems = [
    { id: 'liked-music', authorId: 'a1', title: 'Album breakdown', body: 'album music', itemUri: 'https://a.example/m1', sourceUri: 'https://a.example/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post', publishedAt: '2026-12-01T08:00:00Z', tags: [], media: {} },
    { id: 'new-music', authorId: 'a1', title: 'New album', body: 'music album', itemUri: 'https://a.example/m2', sourceUri: 'https://a.example/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post', publishedAt: '2026-12-01T09:00:00Z', tags: [], media: {} },
    { id: 'pol-post', authorId: 'a1', title: 'Trump senate update', body: 'senate trump', itemUri: 'https://a.example/p1', sourceUri: 'https://a.example/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post', publishedAt: '2026-12-01T11:00:00Z', tags: [], media: {} },
    { id: 'bio-post', authorId: 'a1', title: 'Enzyme design', body: 'protein enzyme', itemUri: 'https://a.example/b1', sourceUri: 'https://a.example/rss', sourceLabel: 'Blog', adapter: 'rss', kind: 'post', publishedAt: '2026-12-01T09:00:00Z', tags: [], media: {} }
  ];
  const tasteText = 'I like biology. Avoid politics.';
  const sem = buildSemanticContext(model, rawItems, { tasteText, votes: { 'liked-music': 1 } });
  const priors = parseTaste(tasteText);
  const scoredPol = scoreItem(rawItems[2], graph, { priors, weights: new Map(), now, semantic: sem });
  const scoredBio = scoreItem(rawItems[3], graph, { priors, weights: new Map(), now, semantic: sem });
  const scoredMusic = scoreItem(rawItems[1], graph, { priors, weights: new Map(), now, semantic: sem });

  assert.ok(scoredPol.blame.factors.some(f => f.label === 'Semantic avoid · politics' && f.delta <= -3));
  assert.ok(scoredBio.blame.factors.some(f => f.label === 'Semantic taste · biology' && f.delta >= 1));
  assert.ok(scoredMusic.blame.factors.some(f => f.label === 'Semantic match · similar to likes' && f.delta >= 1));
  assert.ok(scoredBio.score > scoredPol.score + 4);
});

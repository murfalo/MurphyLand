// Starting profiles, sources, follow graph, and handle directory for MurphyLand.
import type { Adapter, Kind, Person, Source } from '../web/rank.ts';

const feed = (label: string, uri: string, adapter: Adapter = 'rss', kind: Kind = 'post'): Source =>
  ({ kind, label, uri, adapter });
const youtube = (id: string, kind: Kind = 'video'): Source =>
  feed('YouTube', 'https://www.youtube.com/feeds/videos.xml?channel_id=' + id, 'youtube', kind);
const scholar = (id: string): Source =>
  feed('Google Scholar', 'https://scholar.google.com/citations?user=' + id, 'scholar', 'paper');
const openalex = (id: string): Source =>
  feed('OpenAlex', 'https://api.openalex.org/works?filter=author.id:' + id + ',type:article|preprint&sort=publication_date:desc&per-page=15', 'openalex', 'paper');
const bluesky = (handle: string): Source =>
  feed('Bluesky', 'https://bsky.app/profile/' + handle + '/rss');

function person(
  id: string, name: string, handle: string, siteUrl: string, avatar: string, color: string,
  bio: string, sources: Source[], follows: string[] = []
): Person {
  return { id, name, handle: '@' + handle, bio, avatar, color, siteUrl, sources, follows };
}

const me = person('murfalo', 'murfalo', 'murfalo', 'https://murfalo.com/', './murfalo.webp', '#bb4554',
  'Personal posts, records on repeat, books, and structural biology.', [
    feed('OurSpace XML', 'https://murfalo.com/rss.xml', 'ourspace'),
    feed('Letterboxd', 'https://letterboxd.com/murfalo/rss/', 'rss', 'film'),
    feed('MyAnimeList', 'https://myanimelist.net/rss.php?type=rw&u=murfalo', 'rss', 'anime'),
    bluesky('murfalo.bsky.social'),
    feed('GitHub', 'https://github.com/murfalo.atom', 'atom', 'code')
  ]);

const direct: Person[] = [
  person('karpathy', 'Andrej Karpathy', 'karpathy', 'https://karpathy.ai/', 'AK', '#4771aa',
    'Neural networks, language models, and building them from first principles.', [
      feed('Bear Blog', 'https://karpathy.bearblog.dev/feed/', 'atom'),
      youtube('UCXUPKJO5MZQN11PqgIvyuvQ'), scholar('l8WuQJgAAAAJ')
    ], ['lilian-weng', 'ethan-mollick', 'gwern']),
  person('tim-oreilly', "Tim O'Reilly", 'timoreilly', 'https://www.oreilly.com/', 'TO', '#ad4535',
    'Technology publishing, open source, and the public interest.', [
      feed('O’Reilly Radar', 'https://www.oreilly.com/radar/feed/'), bluesky('timoreilly.bsky.social')
    ], ['simon-willison', 'ethan-mollick', 'molly-white']),
  person('simon-willison', 'Simon Willison', 'simonw', 'https://simonwillison.net/', 'SW', '#28756d',
    'Field notes on software, data tools, and language models.', [
      feed('Weblog', 'https://simonwillison.net/atom/entries/', 'atom'), bluesky('simonwillison.net')
    ], ['julia-evans', 'maggie-appleton']),
  person('gwern', 'Gwern Branwen', 'gwern', 'https://gwern.net/', 'GB', '#765589',
    'Essays and investigations into statistics, technology, and culture.', [
      feed('Gwern Blog', 'https://gwern.net/blog/index.md', 'gwern')
    ], ['lilian-weng', 'hazel']),
  person('david-baker', 'David Baker', 'davidbaker', 'https://www.bakerlab.org/', 'DB', '#446e83',
    'Structural biology and computational protein design at the Baker Lab.', [
      openalex('A5053192926')
    ], ['michael-levin', 'chris-sander']),
  person('michael-levin', 'Michael Levin', 'drmichaellevin', 'https://thoughtforms.life/', 'ML', '#7b6940',
    'Developmental biology, bioelectricity, and cognition across scales.', [
      feed('Thoughtforms', 'https://thoughtforms.life/feed/')
    ], ['lilian-weng']),
  person('contrapoints', 'ContraPoints (Natalie Wynn)', 'contrapoints', 'https://www.contrapoints.com/', 'NW', '#8c3f72',
    'Long-form video essays on philosophy, politics, and culture.', [
      youtube('UCNvsIonJdJ5E4EXMa65VYpA'), bluesky('contrapoints.bsky.social')
    ], ['jenny-nicholson', 'philosophy-tube']),
  person('carolyn-bertozzi', 'Carolyn Bertozzi', 'bertozzilab', 'https://bertozzigroup.stanford.edu/', 'CB', '#346a72',
    'Nobel laureate, bioorthogonal chemist, and glycobiologist at Stanford.', [
      scholar('spPztUEAAAAJ')
    ], ['david-baker']),
  person('debora-marks', 'Debora Marks', 'deboramarks', 'https://www.deboramarkslab.com/', 'DM', '#6a4c7d',
    'Computational biology, evolutionary couplings, and protein design at Harvard Medical School.', [
      openalex('A5022191527')
    ], ['chris-sander', 'david-baker']),
  person('philosophy-tube', 'Abigail Thorn (Philosophy Tube)', 'philosophytube', 'https://www.youtube.com/@PhilosophyTube', 'AT', '#8b3a5c',
    'Theatrical video essays on philosophy, culture, and politics.', [
      youtube('UC2PA-AKmVpU6NKCGtZq_rKQ')
    ], ['alexander-avila', 'contrapoints']),
  person('hunter-harris', 'Hunter Harris', 'hunterharris', 'https://hunterharris.substack.com/', 'HH', '#a44a3f',
    'Hung Up: film criticism, celebrity culture, and sharp essays.', [
      feed('Hung Up', 'https://hunterharris.substack.com/feed', 'rss', 'film')
    ], ['mina-le']),
  person('roxane-gay', 'Roxane Gay', 'roxanegay', 'https://audacity.substack.com/', 'RG', '#7a3b4e',
    'The Audacity: essays on books, culture, and writing.', [
      feed('The Audacity', 'https://audacity.substack.com/feed', 'rss', 'book'),
      bluesky('roxanegay.bsky.social')
    ], ['matt-baume']),
  person('trixie-mattel', 'Trixie Mattel', 'trixiemattel', 'https://www.youtube.com/@trixie', 'TM', '#c24d7a',
    'Drag icon, musician, and comedy videos.', [
      youtube('UC0biFgrMdkv1hFAFLVePODQ'),
      bluesky('trixiemattel.bsky.social')
    ], ['fantano', 'hazel', 'matt-baume']),
  person('hacker-news', 'Hacker News', 'hackernews', 'https://news.ycombinator.com/', 'HN', '#e0661e',
    'Community-curated links on software, science, and startups from Y Combinator.', [
      feed('Hacker News', 'https://news.ycombinator.com/rss')
    ], []),
  person('hackerspace', 'HackerSpace', 'hackerspace', 'https://hackertube.org/', 'HS', '#ff6600',
    'Curated OurSpace XML follow graph of active HackerTube creators, lecture channels, and companion blogs.', [
      feed('OurSpace XML', 'https://ml.murfalo.com/HackerSpace.xml', 'ourspace')
    ], []),
  person('the-happiness-lab', 'The Happiness Lab (Dr. Laurie Santos)', 'happinesslab',
    'https://www.pushkin.fm/podcasts/the-happiness-lab-with-dr-laurie-santos', 'HL', '#d4862a',
    'Science-backed strategies for happiness, resilience, and mental wellness from Yale professor Dr. Laurie Santos.', [
      feed('Podcast', 'https://www.omnycontent.com/d/playlist/e73c998e-6e60-432f-8610-ae210140c5b1/96c5c41e-0bc8-4661-b184-ae32006cd726/d623ef0b-3fee-4c26-b815-ae32006cd739/podcast.rss', 'rss', 'podcast')
    ], [])
];

const discoveries: Person[] = [
  person('lilian-weng', 'Lilian Weng', 'lilianweng', 'https://lilianweng.github.io/', 'LW', '#8d4771',
    'Illustrated research notes on machine learning.', [feed('Lil’Log', 'https://lilianweng.github.io/index.xml')]),
  person('ethan-mollick', 'Ethan Mollick', 'emollick', 'https://www.oneusefulthing.org/', 'EM', '#386f60',
    'Experiments in using AI for work and education.', [feed('One Useful Thing', 'https://www.oneusefulthing.org/feed')]),
  person('julia-evans', 'Julia Evans', 'b0rk', 'https://jvns.ca/', 'JE', '#874a90',
    'Zines and hands-on explanations of everyday computer systems.', [feed('Julia’s blog', 'https://jvns.ca/atom.xml', 'atom')]),
  person('maggie-appleton', 'Maggie Appleton', 'mappletons', 'https://maggieappleton.com/', 'MA', '#986347',
    'A digital garden of visual essays on programming and design.', [feed('Digital garden', 'https://maggieappleton.com/rss.xml')]),
  person('jenny-nicholson', 'Jenny Nicholson', 'jennynicholson', 'https://www.youtube.com/@JennyNicholson', 'JN', '#925c82',
    'Video essays on movies, fandom, and theme parks.', [youtube('UC7-E5xhZBZdW-8d7V80mzfg', 'film')]),
  { ...person('molly-white', 'Molly White', 'molly0xfff', 'https://www.mollywhite.net/', 'MW', '#495fa1',
    'Independent reporting on technology, cryptocurrency, and accountability.',
    [feed('Citation Needed', 'https://www.citationneeded.news/rss/'), bluesky('molly.wiki')]),
    blogrollUrl: 'https://www.mollywhite.net/blogs.opml.xml' },
  person('chris-sander', 'Chris Sander', 'chrissander', 'https://www.sanderlab.org/', 'CS', '#3d5f78',
    'Computational biology, structural genomics, and cancer systems biology at HMS & Dana-Farber.', [openalex('A5008166270')]),
  person('fantano', 'Anthony Fantano (theneedledrop)', 'theneedledrop', 'https://theneedledrop.com/', 'AF', '#a45c12',
    'Album reviews and conversations about recorded music.', [youtube('UCt7fwAhXDy3oNFTAzF2o8Pw', 'music')]),
  person('hazel', 'Hazel', 'hhhazel', 'https://www.youtube.com/@hhhazel', 'HZ', '#7c4d8a',
    'Video essays on anime, horror movies, and strange corners of internet culture.', [youtube('UCjNErCQgCndSOl6t33m1-nQ', 'anime')]),
  person('mina-le', 'Mina Le', 'minale', 'https://www.youtube.com/@gremlita', 'ML', '#a85a64',
    'Fashion history, film, and pop culture commentary.', [youtube('UCoOss5XiPpnLHGmLrBvNkJg', 'film')]),
  person('alexander-avila', 'Alexander Avila', 'alexanderavila', 'https://www.youtube.com/@alexander_avila', 'AA', '#53629e',
    'Queer media criticism, pop culture, and internet essays.', [youtube('UC2ME6cK8jWnRSWyUdV0yWJw')]),
  person('matt-baume', 'Matt Baume', 'mattbaume', 'https://www.youtube.com/@MattBaume', 'MB', '#3f6d6c',
    'Queer film and television history.', [youtube('UCnSFwk_mZPnUuh0m7Z6T-4g', 'film'), bluesky('mattbaume.bsky.social')])
];

const directoryOnly: Person[] = [
  person('derek-sivers', 'Derek Sivers', 'sivers', 'https://sive.rs/', 'DS', '#886136',
    'Short essays, book notes, and experiments in how to live.', [feed('Essays & book notes', 'https://sive.rs/en.atom', 'atom')]),
  person('3blue1brown', 'Grant Sanderson (3Blue1Brown)', '3blue1brown', 'https://www.3blue1brown.com/', 'GS', '#366085',
    'Visual explanations of mathematics through animation.', [youtube('UCYO_jab_esuFRV4b17AJtAw')]),
  person('every-frame-a-painting', 'Every Frame a Painting', 'everyframe', 'https://www.youtube.com/@everyframeapainting', 'EF', '#52667e',
    'Tony Zhou and Taylor Ramos on the choices behind a film.', [youtube('UCjFqcJQXGZ6T6sxyFB-5i6A', 'film')]),
  person('robin-sloan', 'Robin Sloan', 'robinsloan', 'https://www.robinsloan.com/', 'RS', '#4b744c',
    'Fiction and dispatches from the intersection of books and computers.', [feed('Robin Sloan', 'https://www.robinsloan.com/feed.xml', 'rss', 'book')]),
  person('cory-doctorow', 'Cory Doctorow', 'doctorow', 'https://pluralistic.net/', 'CD', '#a24543',
    'Daily writing on digital rights, competition, and culture.', [feed('Pluralistic', 'https://pluralistic.net/feed/')]),
  person('craig-mod', 'Craig Mod', 'craigmod', 'https://craigmod.com/', 'CM', '#47734b',
    'Dispatches on walking, Japan, and the making of books.', [feed('Craig Mod', 'https://craigmod.com/index.xml', 'rss', 'book')]),
  person('austin-kleon', 'Austin Kleon', 'austinkleon', 'https://austinkleon.com/', 'AK', '#9c6320',
    'Notes on art, notebooks, and a working creative life.', [feed('Austin Kleon', 'https://austinkleon.com/feed/')]),
  person('veritasium', 'Veritasium', 'veritasium', 'https://www.veritasium.com/', 'VE', '#326d94',
    'Science films built around experiments and surprising questions.', [youtube('UCHnyfMqiRRG1u-2MsSQLbXA')]),
  person('welch-labs', 'Welch Labs', 'welchlabs', 'https://www.welchlabs.com/', 'WL', '#5758a0',
    'Visual explorations of mathematics, computing, and engineering.', [youtube('UConVfxXodg78Tzh5nNu85Ew')]),
  person('sakugablog', 'Sakugablog', 'sakugablog', 'https://blog.sakugabooru.com/', 'SB', '#9e5772',
    'Writing on animation craft and the people behind Japanese anime.', [feed('Sakuga Blog', 'https://blog.sakugabooru.com/feed/', 'rss', 'anime')]),
  person('khadija-mbowe', 'Khadija Mbowe', 'khadijambowe', 'https://www.youtube.com/@KhadijaMbowe', 'KM', '#9c4e6b',
    'Essays on culture, identity, and media.', [youtube('UCbuf70y__Wh3MRxZcbj778Q')]),
  person('broey-deschanel', 'Broey Deschanel', 'broeydeschanel', 'https://www.youtube.com/@BroeyDeschanel', 'BD', '#5e5a8c',
    'Video essays on film and television.', [youtube('UCl8W0iKeGjXnGYwOxV8BUOg', 'film')]),
  person('angela-collier', 'Angela Collier', 'acollierastro', 'https://www.youtube.com/@acollierastro', 'AC', '#3c6b82',
    'Physics, science communication, and academia.', [youtube('UCtscFf8VayggrDYjOwDke_Q')]),
  person('todd-in-the-shadows', 'Todd in the Shadows', 'shadowtodd', 'https://www.youtube.com/@ToddintheShadows', 'TS', '#4c5870',
    'Pop music reviews and music history.', [youtube('UCaTSjmqzOO-P8HmtVW3t7sA', 'music')]),
  person('paul-graham', 'Paul Graham', 'paulg', 'https://paulgraham.com/', 'PG', '#774f38',
    'Essays on startups, programming, and writing.', [feed('Essays (public RSS mirror)', 'https://filipesilva.github.io/paulgraham-rss/feed.rss')]),
  person('francois-chollet', 'François Chollet', 'fchollet', 'https://fchollet.com/', 'FC', '#527390',
    'Writing on AI, technology, and society.', [feed('Sparks in the Wind', 'https://fchollet.substack.com/feed')]),
  person('yann-lecun', 'Yann LeCun', 'ylecun', 'https://yann.lecun.com/', 'YL', '#80618d',
    'Research publications on machine learning.', [scholar('WLN3QrAAAAAJ')]),
  person('dan-abramov', 'Dan Abramov', 'dan_abramov', 'https://overreacted.io/', 'DA', '#935168',
    'Essays on programming and user interfaces.', [feed('overreacted', 'https://overreacted.io/rss.xml')]),
  person('swyx', 'Shawn Wang', 'swyx', 'https://www.swyx.io/', 'SW', '#53699c',
    'Writing on developer tools and AI engineering.', [feed('swyx', 'https://www.swyx.io/rss.xml')]),
  person('patrick-mckenzie', 'Patrick McKenzie', 'patio11', 'https://www.kalzumeus.com/', 'PM', '#4e7762',
    'Essays on software businesses and finance.', [feed('Kalzumeus', 'https://www.kalzumeus.com/feed/articles/')]),
  person('ben-thompson', 'Ben Thompson', 'stratechery', 'https://stratechery.com/', 'BT', '#945333',
    'Analysis of technology strategy and business.', [feed('Stratechery', 'https://stratechery.com/feed/')])
];

export function defaultSeed(): { people: Person[] } {
  const people: Person[] = [
    { ...me, follows: direct.map(p => p.id), followed: true, hop: 0 },
    ...direct.map(p => ({ ...p, followed: true, hop: 1 as const })),
    ...discoveries.map(p => ({ ...p, followed: false, hop: 2 as const }))
  ];
  return structuredClone({ people });
}

export const handleDirectory = new Map<string, Person>(
  [...direct, ...discoveries, ...directoryOnly].map(p => [p.handle.slice(1), p])
);
handleDirectory.set('everyframeapainting', directoryOnly.find(p => p.id === 'every-frame-a-painting')!);
handleDirectory.set('hn', direct.find(p => p.id === 'hacker-news')!);
handleDirectory.set('ycombinator', direct.find(p => p.id === 'hacker-news')!);
handleDirectory.set('mvrfalo', me);

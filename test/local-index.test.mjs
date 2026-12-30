import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { PassThrough } from 'node:stream'
import { createLocalIndexServer } from '../server/local-index.mjs'
import { importSeed, extractTarStream, openSeedStore, buildAnswersIndex, buildWorkMenusIndex } from '../server/seed-store.mjs'
import extension from '../sources/release-index.js'
import client from '../sources/release-index.js?app' // the same once more: the app beside the one the server searches with

const HEX = (c) => c.repeat(40)

function makeTarBuffer (entries) {
  const blocks = []
  for (const { name, data } of entries) {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, Math.min(100, name.length), 'utf8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
    header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'ascii')
    header.write('        ', 148, 8, 'ascii')
    header[156] = 0x30 // '0' regular file
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    blocks.push(header, body)
    const pad = (512 - (body.length % 512)) % 512
    if (pad) blocks.push(Buffer.alloc(pad, 0))
  }
  blocks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(blocks)
}

test('local pre-builder server: pre-builds to disk, serves cached episode in milliseconds, exposes /site.json and /health.json', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-local-idx-'))
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <item>
      <title>[SubsPlease] Sousou no Frieren - 01 (1080p) [11111111].mkv</title>
      <pubDate>Fri, 29 Sep 2023 14:00:00 +0000</pubDate>
      <torznab:attr name="infohash" value="${HEX('a')}" />
      <torznab:attr name="size" value="1450000000" />
      <torznab:attr name="seeders" value="120" />
      <torznab:attr name="trusted" value="yes" />
    </item>
  </channel>
</rss>`

  const origFetch = globalThis.fetch
  let feedCalls = 0
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://feed.example.test/')) {
      feedCalls++
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/rss+xml' } })
    }
    return origFetch(url, init)
  }

  const app = createLocalIndexServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: tmp,
    seedDir: path.join(tmp, 'seed'),
    seedUrl: '',
    sourcesUrl: '',
    feedUrls: 'https://feed.example.test/api?q={query}',
    refreshMinutes: 0,
    useAnizip: false,
    log: () => {},
    resolveMedia: async (id) => ({
      id,
      episodes: 28,
      format: 'TV',
      status: 'FINISHED',
      title: { romaji: 'Sousou no Frieren', english: "Frieren: Beyond Journey's End", userPreferred: 'Sousou no Frieren' },
      synonyms: [],
      relations: { edges: [] }
    })
  })

  const { port } = await app.start()
  const base = `http://127.0.0.1:${port}`
  try {
    // 1. Pre-build ahead of time
    const built = await app.buildEpisode(154587, 1)
    assert.ok(built, 'pre-built episode saved')
    assert.equal(feedCalls > 0, true, 'fetched feed once during pre-build')
    const callsAfterPrebuild = feedCalls

    // 2. Subsequent HTTP read hits cache with zero upstream calls in milliseconds
    const t0 = performance.now()
    const res = await origFetch(`${base}/anime/anilist/154587/1.rank.json`)
    const elapsedMs = performance.now() - t0
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-local-cache'), 'hit')
    const body = await res.json()
    assert.equal(body.sections.recommended[0].hash, HEX('a'))
    assert.equal(body.sections.recommended[0].cardType, 'best')
    assert.equal(feedCalls, callsAfterPrebuild, 'served from pre-built cache with zero upstream fetches')
    assert.ok(elapsedMs < 1000, `cached read was fast (${elapsedMs.toFixed(1)} ms)`)

    // 3. /site.json & /health.json
    const site = await (await origFetch(`${base}/site.json`)).json()
    assert.equal(site.features.rank, true)
    const health = await (await origFetch(`${base}/health.json`)).json()
    assert.equal(health.ok, true)
    assert.equal(health.cachedFiles, 1)
  } finally {
    globalThis.fetch = origFetch
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('seed importer & local-index: downloads .tar.zst, verifies SHA-256, indexes byte offsets, serves episodes in <50 ms', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-seed-test-'))
  const seedDir = path.join(tmp, 'seed')
  const hWinner = HEX('f')
  const hAlt = HEX('e')
  const line = JSON.stringify({
    at: '2026-11-27T00:00:00.000Z',
    anilistId: 1,
    episode: 1,
    rows: [
      { btih: hAlt, name: '[Alt] Cowboy Bebop - 01 [1080p].mkv', size: 800_000_000, seeders: 12, nyaa: 1001 },
      { btih: hWinner, name: '[Judas] Cowboy Bebop - 01 [BD 1080p].mkv', size: 1_200_000_000, seeders: 95, seadex: true, seadexBest: true, trusted: true, nyaa: 1002 }
    ],
    answer: { v: 3, pick: { winner: { hash: hWinner } } }
  }) + '\n'

  const tarBuf = makeTarBuffer([{ name: 'live/serve/live/episode-answers.jsonl', data: line }])
  const zstBuf = zlib.zstdCompressSync(tarBuf)
  const sha256 = crypto.createHash('sha256').update(zstBuf).digest('hex')

  const mockFetch = async (url) => {
    if (String(url).endsWith('/seed.json')) {
      return new Response(JSON.stringify({ sha256, generatedAt: '2026-11-27T02:00:00.000Z' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (String(url).endsWith('/seed.tar.zst')) {
      return new Response(zstBuf, { status: 200, headers: { 'content-type': 'application/zstd' } })
    }
    if (String(url).endsWith('/sources.json')) {
      return new Response(JSON.stringify({ trackers: ['http://tracker.example.test:7777/announce'], sources: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error('Unexpected network call: ' + url)
  }

  const imported = await importSeed({
    seedUrl: 'https://seed.example.test/seed.tar.zst',
    seedMetaUrl: 'https://seed.example.test/seed.json',
    seedDir,
    fetchImpl: mockFetch,
    log: () => {}
  })
  assert.equal(imported.skipped, false)
  assert.equal(imported.sha256, sha256)
  assert.equal(imported.episodesIndexed, 1)

  // Re-running import with matching SHA-256 skips download cleanly
  const second = await importSeed({
    seedUrl: 'https://seed.example.test/seed.tar.zst',
    seedMetaUrl: 'https://seed.example.test/seed.json',
    seedDir,
    fetchImpl: mockFetch,
    log: () => {}
  })
  assert.equal(second.alreadyUpToDate, true)

  const app = createLocalIndexServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: path.join(tmp, 'cache'),
    seedDir,
    seedUrl: '',
    sourcesUrl: 'https://seed.example.test/sources.json',
    feedUrls: '',
    refreshMinutes: 0,
    fetch: mockFetch,
    log: () => {}
  })
  const { port } = await app.start()
  try {
    const site = await (await fetch(`http://127.0.0.1:${port}/site.json`)).json()
    assert.ok(site.trackers.includes('http://tracker.example.test:7777/announce'), '/site.json forwards trackers from sources.json')

    const res = await fetch(`http://127.0.0.1:${port}/anime/anilist/1/1.rank.json`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-local-cache'), 'seed')
    const body = await res.json()
    assert.equal(body.sections.recommended.length, 2)
    assert.equal(body.sections.recommended[0].hash, hWinner, 'winner from seed leads recommended')
    assert.equal(body.sections.recommended[0].seadexBest, true)
    assert.equal(body.sections.recommended[0].crown, 'curatedBest', 'curated winner gets Curated Best crown without colliding Best badge')
    assert.ok(body.sections.recommended[0].labels.some((l) => l.text === 'Curated Best'), 'curated winner has Curated Best chip')
    assert.equal(body.sections.recommended[1].cardType, 'best', 'top non-curated row gets Best badge (R259)')
    assert.equal(body.sections.recommended[0].groupName, 'Judas', 'seeded row formatted with real groupName')
    assert.ok(body.sections.recommended[0].terms.some((t) => t.text === '1080p'), 'seeded row formatted with resolution chip')
    assert.ok(body.sections.recommended[0].link.includes(encodeURIComponent('http://tracker.example.test:7777/announce')), 'seeded magnet link includes manifest trackers')

    // Streaming endpoint returns instant done on seed hit
    const streamRes = await fetch(`http://127.0.0.1:${port}/rank/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anilistId: 1, episode: 1 })
    })
    assert.equal(streamRes.status, 200)
    const lines = (await streamRes.text()).trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(lines.at(-1).type, 'done')
    assert.equal(lines.at(-1).list.sections.recommended[0].hash, hWinner)

    const health = await (await fetch(`http://127.0.0.1:${port}/health.json`)).json()
    assert.equal(health.seedReady, true)
    assert.equal(health.seedEpisodes, 1)
    assert.equal(health.seedHits, 1)
  } finally {
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('lossless offline catch-up: backfills paginated AiringSchedule episodes after 48h downtime, persists cursor, and refreshes stale 48h v2s', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-catchup-test-'))
  const nowMs = Date.now()
  const nowSec = Math.floor(nowMs / 1000)
  const cursorBefore = nowSec - 48 * 3600

  // Simulate PC that shut down 48 hours ago
  fs.writeFileSync(path.join(tmp, 'catchup-state.json'), JSON.stringify({ lastCatchupAt: cursorBefore, caughtUpTotal: 0 }))

  const mediaA = {
    id: 20001,
    episodes: 12,
    format: 'TV',
    status: 'RELEASING',
    genres: ['Action'],
    title: { romaji: 'Missed Show Alpha', english: 'Missed Show Alpha', userPreferred: 'Missed Show Alpha' },
    synonyms: [],
    relations: { edges: [] }
  }
  const mediaB = {
    id: 20002,
    episodes: 12,
    format: 'TV',
    status: 'RELEASING',
    genres: ['Comedy'],
    title: { romaji: 'Obscure Show Beta', english: 'Obscure Show Beta', userPreferred: 'Obscure Show Beta' },
    synonyms: [],
    relations: { edges: [] }
  }

  const origFetch = globalThis.fetch
  const anilistPages = []
  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u === 'https://graphql.anilist.co') {
      const body = JSON.parse(init?.body || '{}')
      const page = body?.variables?.page || 1
      anilistPages.push(page)
      if (page === 1) {
        return new Response(JSON.stringify({
          data: {
            Page: {
              pageInfo: { hasNextPage: true },
              airingSchedules: [
                { airingAt: nowSec - 36 * 3600, episode: 4, media: mediaA },
                { airingAt: nowSec - 20 * 3600, episode: 5, media: mediaA }
              ]
            }
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        data: {
          Page: {
            pageInfo: { hasNextPage: false },
            airingSchedules: [
              { airingAt: nowSec - 4 * 3600, episode: 9, media: mediaB }
            ]
          }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (u.startsWith('https://feed.example.test/')) {
      const q = decodeURIComponent(u)
      const xml = q.includes('Alpha')
        ? `<rss><channel>
            <item><title>[SubsPlease] Missed Show Alpha - 04 (1080p).mkv</title><torznab:attr name="infohash" value="${HEX('1')}" /><torznab:attr name="seeders" value="50" /><torznab:attr name="size" value="1200000000" /></item>
            <item><title>[SubsPlease] Missed Show Alpha - 05 (1080p).mkv</title><torznab:attr name="infohash" value="${HEX('2')}" /><torznab:attr name="seeders" value="60" /><torznab:attr name="size" value="1200000000" /></item>
          </channel></rss>`
        : `<rss><channel>
            <item><title>[Erai-raws] Obscure Show Beta - 09 (1080p).mkv</title><torznab:attr name="infohash" value="${HEX('3')}" /><torznab:attr name="seeders" value="30" /><torznab:attr name="size" value="1100000000" /></item>
          </channel></rss>`
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } })
    }
    return origFetch(url, init)
  }

  globalThis.fetch = mockFetch
  const app = createLocalIndexServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: tmp,
    seedDir: path.join(tmp, 'seed'),
    seedUrl: '',
    sourcesUrl: '',
    feedUrls: 'https://feed.example.test/rss?q={query}',
    refreshMinutes: 0,
    useAnizip: false,
    enableUsenet: false,
    yieldMs: 0,
    now: () => nowMs,
    fetch: mockFetch,
    log: () => {}
  })

  try {
    // 1. First catch-up after 48h offline builds ALL 3 missed episodes across 2 pages (including multi-ep drop 4 & 5)
    const r1 = await app.catchupSweep()
    assert.deepEqual(anilistPages, [1, 2], 'paginated through all AiringSchedule pages')
    assert.equal(r1.discovered, 3)
    assert.equal(r1.built, 3, 'built every missed episode including multi-episode drop and obscure show')
    assert.ok(fs.existsSync(path.join(tmp, 'anilist', '20001', '4.rank.json.gz')))
    assert.ok(fs.existsSync(path.join(tmp, 'anilist', '20001', '5.rank.json.gz')))
    assert.ok(fs.existsSync(path.join(tmp, 'anilist', '20002', '9.rank.json.gz')))

    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'catchup-state.json'), 'utf8'))
    assert.equal(saved.lastCatchupAt, nowSec, 'advanced and persisted catchup cursor to now')
    assert.equal(saved.caughtUpTotal, 3)

    // 2. Immediate repeat sweep skips all 3 fresh files (0 redundant builds)
    const r2 = await app.catchupSweep()
    assert.equal(r2.built, 0, 'skips already-fresh episodes')

    // 3. Age one episode from the last 48h by 7 hours -> recheck window rebuilds it to catch late v2/fansubs
    const ep9File = path.join(tmp, 'anilist', '20002', '9.rank.json.gz')
    const oldTime = new Date(nowMs - 7 * 3600_000)
    fs.utimesSync(ep9File, oldTime, oldTime)
    const r3 = await app.catchupSweep()
    assert.equal(r3.built, 1, 're-checks stale episode inside 48h window for late v2/fansubs')
  } finally {
    globalThis.fetch = origFetch
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('seed-store surfaces Archive.org WebSeed, AnimeTosho Usenet NZB, ACGNX possible, and YouTube external rows', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-alt-'))
  try {
    const ansDir = path.join(tmp, 'live', 'serve', 'live')
    fs.mkdirSync(ansDir, { recursive: true })
    const ansFile = path.join(ansDir, 'episode-answers.jsonl')
    const idxFile = path.join(tmp, 'answers.idx.json')
    const lines = [
      JSON.stringify({
        at: '2026-12-17T00:00:00.000Z',
        anilistId: 176,
        episode: 1,
        rows: [
          {
            btih: 'c49e9bdd6e56997472fb7af65328304a6ac99c2e',
            name: 'Triangle Heart ~Sweet Songs Forever~ (complete OVA)',
            host: 'archive_org',
            kind: 'torrent',
            seeders: 1,
            size: 315132305,
            link: 'magnet:?xt=urn:btih:c49e9bdd6e56997472fb7af65328304a6ac99c2e&ws=https%3A%2F%2Farchive.org%2Fdownload%2Ftriangle-heart%2Ftriangle-heart_archive.torrent',
            webSeedUrl: 'https://archive.org/download/triangle-heart/triangle-heart_archive.torrent',
            pageUrl: 'https://archive.org/details/triangle-heart'
          },
          {
            btih: 'b4099387b70be1f0a9494796faf214acc8420c73',
            name: 'Triangle Heart OVA [Usenet NZB]',
            host: 'animetosho',
            kind: 'nzb',
            nzbUrl: 'https://feed.animetosho.net/nzb/701607',
            size: 302910,
            pageUrl: 'https://animetosho.org/view/701607'
          },
          {
            btih: 'f86bc9b50359459a7d85f5da71fb63fcc249f98d',
            name: '[老番]Triangle Heart ~Sweet Songs Forever~',
            host: 'acgnx',
            kind: 'torrent',
            seeders: null,
            pageUrl: 'https://share.acgnx.se/show-f86bc9b50359459a7d85f5da71fb63fcc249f98d.html'
          }
        ]
      }),
      JSON.stringify({
        at: '2026-12-17T00:00:00.000Z',
        anilistId: 656,
        episode: 1,
        rows: [
          {
            btih: '',
            name: 'Air in Summer 02 BD 1080p',
            host: 'youtube',
            kind: 'external',
            link: 'https://www.youtube.com/watch?v=sQyQVrztMnE',
            externalUrl: 'https://www.youtube.com/watch?v=sQyQVrztMnE',
            pageUrl: 'https://www.youtube.com/watch?v=sQyQVrztMnE'
          }
        ]
      })
    ]
    fs.writeFileSync(ansFile, lines.join('\n') + '\n')
    await buildAnswersIndex(ansFile, idxFile)

    const store = openSeedStore(tmp)
    const p176 = store.getRankPayload(176, 1)
    assert.equal(p176.sections.recommended.length, 1)
    assert.equal(p176.sections.recommended[0].host, 'archive_org')
    assert.ok(p176.sections.recommended[0].webSeedUrl.includes('archive.org'))
    assert.equal(p176.sections.usenet.length, 1)
    assert.equal(p176.sections.usenet[0].kind, 'nzb')
    assert.equal(p176.sections.usenet[0].nzbUrl, 'https://feed.animetosho.net/nzb/701607')
    assert.equal(p176.sections.possible.length, 1)
    assert.equal(p176.sections.possible[0].host, 'acgnx')

    const p656 = store.getRankPayload(656, 1)
    assert.equal(p656.sections.recommended.length, 0)
    assert.equal(p656.sections.external.length, 1)
    assert.equal(p656.sections.external[0].kind, 'external')
    assert.equal(p656.sections.external[0].externalUrl, 'https://www.youtube.com/watch?v=sQyQVrztMnE')
    assert.equal(p656.autoplay, null, 'never auto-plays external watch links as torrent streams')
    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('seed-store & local-index: loads bonuses.json, attaches bonuses to rank payload, and serves GET /anime/anilist/:id/bonuses.json', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-bonuses-test-'))
  try {
    const seedDir = path.join(tmp, 'seed')
    const ansFile = path.join(seedDir, 'live', 'serve', 'live', 'episode-answers.jsonl')
    const idxFile = path.join(seedDir, 'answers.idx.json')
    const bonusesFile = path.join(seedDir, 'bonuses.json')
    fs.mkdirSync(path.dirname(ansFile), { recursive: true })
    const hWin = HEX('a')
    const hBonus = HEX('b')
    fs.writeFileSync(ansFile, JSON.stringify({
      at: '2026-12-17T00:00:00.000Z',
      anilistId: 1,
      episode: 1,
      rows: [{ btih: hWin, name: '[SeaDex] Cowboy Bebop - 01 [BD 1080p].mkv', seeders: 42, size: 700000000 }]
    }) + '\n')
    await buildAnswersIndex(ansFile, idxFile)
    fs.writeFileSync(bonusesFile, JSON.stringify({
      generatedAt: '2026-12-17T00:00:00.000Z',
      workCount: 1,
      entries: {
        1: {
          bd: [{ tier: 1, site: 'nyaa', btih: hBonus, name: '[DB] Cowboy Bebop+Extras [BD]', cats: ['ncop_nced', 'sp_extra'], bytes: 858000000 }],
          ost: { btih: HEX('c'), name: 'Cowboy Bebop OST [FLAC]', size: 1200000000, cat: '2_1' }
        }
      }
    }))

    const store = openSeedStore(seedDir)
    assert.equal(store.bonusesCount, 1)
    const p = store.getRankPayload(1, 1)
    assert.ok(p.bonuses, 'rank payload includes bonuses object')
    assert.equal(p.bonuses.bd[0].btih, hBonus)
    assert.deepEqual(p.bonuses.bd[0].cats, ['ncop_nced', 'sp_extra'])
    assert.equal(store.getBonuses(999999), null)
    store.close()

    const app = createLocalIndexServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: path.join(tmp, 'cache'),
      seedDir,
      seedUrl: '',
      sourcesUrl: '',
      feedUrls: '',
      refreshMinutes: 0,
      log: () => {}
    })
    const { port } = await app.start()
    try {
      const rOk = await fetch(`http://127.0.0.1:${port}/anime/anilist/1/bonuses.json`)
      assert.equal(rOk.status, 200)
      const body = await rOk.json()
      assert.equal(body.anilistId, 1)
      assert.equal(body.bonuses.bd[0].btih, hBonus)
      assert.equal(body.bonuses.ost.cat, '2_1')

      const rMiss = await fetch(`http://127.0.0.1:${port}/anime/anilist/999999/bonuses.json`)
      assert.equal(rMiss.status, 404)
    } finally {
      await app.stop()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('seed-store & importSeed: extracts work-menus.jsonl, serves ALL >10 uncapped releases across all real buckets with pre-baked terms', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-workmenus-test-'))
  try {
    const seedDir = path.join(tmp, 'seed')
    const hWin = HEX('1')
    const ep1Line = JSON.stringify({
      at: '2026-12-19T00:00:00.000Z',
      anilistId: 16498,
      episode: 1,
      rows: [{
        btih: hWin,
        name: '[ZeroBuild] Attack on Titan S1 (BD 1080p HEVC Opus) [Dual Audio]',
        displayName: 'Attack on Titan S1',
        size: 100_000_000_000,
        seeders: 78,
        seadex: true,
        seadexBest: true,
        trusted: true,
        terms: [{ text: '1080p', kind: 'resolution', chip: '#4ade80' }, { text: 'HEVC', kind: 'video', chip: '#94a3b8' }]
      }],
      answer: { v: 3, pick: { winner: { hash: hWin } } }
    })
    const ep2Line = JSON.stringify({
      at: '2026-12-19T00:00:00.000Z',
      anilistId: 16498,
      episode: 2,
      rows: [{
        btih: hWin,
        name: '[ZeroBuild] Attack on Titan S1 (BD 1080p HEVC Opus) [Dual Audio]',
        displayName: 'Attack on Titan S1',
        size: 100_000_000_000,
        seeders: 78,
        seadex: true,
        seadexBest: true,
        trusted: true,
        terms: [{ text: '1080p', kind: 'resolution', chip: '#4ade80' }]
      }]
    })
    const recRows = []
    for (let i = 1; i <= 14; i++) {
      const h = i.toString(16).padStart(40, '0')
      recRows.push({
        btih: i === 1 ? hWin : h,
        kind: 'torrent',
        name: `[Grp${i}] Attack on Titan S1 (01-25) [BD 1080p HEVC]`,
        displayName: `Attack on Titan S1 (01-25) #${i}`,
        group: `Grp${i}`,
        size: 20_000_000_000 + i * 1_000_000_000,
        seeders: 60 - i,
        isBatch: i !== 14, // row #14 is single-ep Ep 1 only!
        ...(i === 14 ? { episodeNumber: 1 } : {}),
        ladderSection: i === 1 ? 'seadex' : (i <= 4 ? 'fansub' : 'rest'),
        seadex: i === 1,
        seadexBest: i === 1,
        terms: [{ text: '1080p', kind: 'resolution', chip: '#4ade80' }, { text: 'Blu-ray', kind: 'source', chip: '#94a3b8' }]
      })
    }
    const workMenuLine = JSON.stringify({
      anilistId: 16498,
      episodes: 25,
      isAdult: false,
      resolution: { relaxed: false, matched: 14, wanted: '1080' },
      hiddenRevisions: 0,
      sections: {
        recommended: recRows,
        foreign: [{ btih: HEX('b'), kind: 'torrent', name: '[FR] AoT VOSTFR', displayName: 'AoT VOSTFR', seeders: 8, isBatch: true, language: { foreign: true, label: 'French' }, terms: [{ text: '1080p', kind: 'resolution', chip: '#4ade80' }] }],
        possible: [{ btih: HEX('c'), kind: 'torrent', name: '[ACGNX] AoT', displayName: 'AoT', host: 'acgnx', site: 'acgnx', seeders: null, isBatch: true, possibleReason: 'unconfirmed_acgnx', terms: [{ text: '1080p', kind: 'resolution', chip: '#4ade80' }] }],
        unseeded: [{ btih: HEX('d'), kind: 'torrent', name: '[Dead] AoT', displayName: 'AoT Dead', seeders: 0, isBatch: true, terms: [{ text: '1080p', kind: 'resolution', chip: '#4ade80' }] }],
        usenet: [{ btih: '', kind: 'nzb', name: 'AoT [AnimeTosho NZB]', displayName: 'AoT NZB', host: 'animetosho', nzbUrl: 'https://feed.animetosho.net/nzb/999', isBatch: true, terms: [{ text: '1080p', kind: 'resolution', chip: '#4ade80' }] }],
        external: [{ btih: '', kind: 'external', name: 'AoT Trailer', displayName: 'AoT Trailer', host: 'youtube', externalUrl: 'https://youtube.com/watch?v=abc', isBatch: true, terms: [{ text: 'AVC', kind: 'video', chip: '#94a3b8' }] }]
      }
    })

    const tarBuf = makeTarBuffer([
      { name: 'live/serve/live/episode-answers.jsonl', data: `${ep1Line}\n${ep2Line}\n` },
      { name: 'work-menus.jsonl', data: `${workMenuLine}\n` }
    ])
    const zstBuf = zlib.zstdCompressSync(tarBuf)
    const sha256 = crypto.createHash('sha256').update(zstBuf).digest('hex')
    const mockFetch = async (url) => {
      if (String(url).endsWith('/seed.json')) return new Response(JSON.stringify({ sha256 }), { status: 200 })
      if (String(url).endsWith('/seed.tar.zst')) return new Response(zstBuf, { status: 200 })
      throw new Error('Unexpected fetch ' + url)
    }

    const imp = await importSeed({ seedUrl: 'https://example.test/seed.tar.zst', seedMetaUrl: 'https://example.test/seed.json', seedDir, fetchImpl: mockFetch, log: () => {} })
    assert.equal(imp.workMenusIndexed, 1)

    const store = openSeedStore(seedDir)
    assert.equal(store.workMenusCount, 1)

    const p1 = store.getRankPayload(16498, 1)
    assert.equal(p1.sections.recommended.length, 14, 'NO Top-10 truncation on Ep 1 (all 14 recommended releases served)')
    assert.equal(p1.sections.foreign.length, 1)
    assert.equal(p1.sections.foreign[0].language.label, 'French')
    assert.equal(p1.sections.possible.length, 1)
    assert.equal(p1.sections.unseeded.length, 1)
    assert.equal(p1.sections.usenet.length, 1)
    assert.equal(p1.sections.external.length, 1)
    assert.ok(p1.sections.recommended.every((r) => Array.isArray(r.terms) && r.terms.length > 0), 'ZERO empty terms arrays')
    assert.equal(p1.sections.recommended[0].displayName, 'Attack on Titan S1 (01-25) #1')

    const p2 = store.getRankPayload(16498, 2)
    assert.equal(p2.sections.recommended.length, 13, 'Ep 2 includes all 13 batch releases and excludes Ep-1-only single-ep row #14')
    assert.equal(p2.sections.foreign.length, 1)
    assert.equal(p2.sections.unseeded.length, 1)
    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Round-2 regressions: Ep 1 single-ep guard, baked crown/order parity, disjoint buckets, rawDisc externalPlayerOnly fast-path, and SFW adult/Sukebei guard', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-r2-reg-'))
  try {
    const seedDir = path.join(tmp, 'seed')
    fs.mkdirSync(seedDir, { recursive: true })
    const hCurated = HEX('a')
    const hLadderBest = HEX('b')
    const hEpOnly = HEX('c')
    const hEp87Leak = HEX('d')
    const hRawDisc = HEX('e')
    const hRuEng = HEX('f')
    const hPossible = HEX('1')
    const hSukebei = HEX('2')

    const ep1Line = JSON.stringify({
      at: '2026-12-19T00:00:00.000Z',
      anilistId: 16498,
      episode: 1,
      rows: [
        { btih: hEpOnly, name: '[SubsPlease] Attack on Titan - 01 (1080p).mkv', size: 1.4e9, seeders: 40, terms: [{ text: '1080p', kind: 'resolution' }] },
        { btih: hSukebei, name: '[Kingmenu] Adult Leak 01.mp4', host: 'sukebei', adult: true, size: 500e6, seeders: 10, terms: [{ text: '720p', kind: 'resolution' }] },
        { btih: HEX('8'), name: '[UnknownSingle] Attack on Titan Unparseable Single', size: 800e6, seeders: 10, isBatch: false, terms: [{ text: '1080p', kind: 'resolution' }] }
      ],
      answer: { v: 3, pick: { winner: { hash: hCurated } } }
    })

    const workMenuLine = JSON.stringify({
      anilistId: 16498,
      episodes: 25,
      isAdult: false,
      resolution: { relaxed: false, matched: 5, wanted: '1080' },
      hiddenRevisions: 0,
      sections: {
        recommended: [
          { btih: hCurated, kind: 'torrent', name: '[ZeroBuild] Attack on Titan (BD 1080p)', displayName: 'Attack on Titan', group: 'ZeroBuild', size: 90e9, seeders: 70, isBatch: true, seadex: true, seadexBest: true, crown: 'curatedBest', ladderSection: 'seadex', terms: [{ text: '1080p', kind: 'resolution' }] },
          { btih: hLadderBest, kind: 'torrent', name: '[MTBB] Attack on Titan (BD 1080p)', displayName: 'Attack on Titan', group: 'MTBB', size: 80e9, seeders: 65, isBatch: true, crown: 'best', ladderSection: 'fansub', terms: [{ text: '1080p', kind: 'resolution' }] },
          { btih: hRawDisc, kind: 'torrent', name: '[BDMV][USA] Attack on Titan Complete', displayName: 'Attack on Titan Complete', group: 'USA', size: 178e9, seeders: 12, isBatch: true, rawDisc: true, ladderSection: 'disc', terms: [{ text: '1080p', kind: 'resolution' }, { text: 'BDMV', kind: 'source' }] },
          { btih: hRuEng, kind: 'torrent', name: '[RuEng] Attack on Titan (01-25) [Dual Audio ENG]', displayName: 'Attack on Titan', host: 'rutracker', size: 40e9, seeders: 20, isBatch: true, ladderSection: 'rest', terms: [{ text: '1080p', kind: 'resolution' }] },
          { btih: hEp87Leak, kind: 'torrent', name: '[Lycan] Attack on Titan - 87 - Dawn [1080p].mkv', displayName: 'Attack on Titan - 87', group: 'Lycan', size: 1.3e9, seeders: 15, isBatch: false, episodeNumber: 87, ladderSection: 'rest', terms: [{ text: '1080p', kind: 'resolution' }] },
          { btih: HEX('9'), kind: 'torrent', name: '[Koi-Raws] Attack on Titan - 13 「タイトル」 (BS11 1920x1080).mp4', displayName: 'Attack on Titan - 13', group: 'Koi-Raws', size: 800e6, seeders: 10, isBatch: false, ladderSection: 'rest', terms: [{ text: '1080p', kind: 'resolution' }] }
        ],
        foreign: [],
        possible: [
          { btih: hPossible, kind: 'torrent', name: '[ACGNX] Attack on Titan (01-25) [1080p]', displayName: 'Attack on Titan', host: 'acgnx', size: 30e9, seeders: 0, isBatch: true, possibleReason: 'unconfirmed_acgnx', terms: [{ text: '1080p', kind: 'resolution' }] }
        ],
        unseeded: [],
        usenet: [],
        external: []
      }
    })

    const answersPath = path.join(seedDir, 'live', 'serve', 'live', 'episode-answers.jsonl')
    fs.mkdirSync(path.dirname(answersPath), { recursive: true })
    fs.writeFileSync(answersPath, ep1Line + '\n', 'utf8')
    fs.writeFileSync(path.join(seedDir, 'work-menus.jsonl'), workMenuLine + '\n', 'utf8')
    await buildAnswersIndex(answersPath, path.join(seedDir, 'answers.idx.json'))
    await buildWorkMenusIndex(path.join(seedDir, 'work-menus.jsonl'), path.join(seedDir, 'work-menus.idx.json'))

    const store = openSeedStore(seedDir)
    const payload = store.getRankPayload(16498, 1)

    // 1. Ep 87, Koi-Raws Ep 13, and unparsed isBatch:false single-ep rows MUST ALL be excluded from Ep 1 on multi-ep work
    assert.equal(payload.sections.recommended.some(r => r.hash === hEp87Leak), false, 'Ep 87 single-ep row MUST NOT leak into Ep 1')
    assert.equal(payload.sections.recommended.some(r => r.hash === HEX('9')), false, 'Koi-Raws Ep 13 MUST NOT leak into Ep 1')
    assert.equal(payload.sections.recommended.some(r => r.hash === HEX('8')), false, 'Unparsed isBatch:false row MUST NOT leak into Ep 1 on multi-ep work')

    // 2. Baked ladder order & Best crown MUST match baked work-menu (zero split-brain!)
    assert.equal(payload.sections.recommended[0].hash, hCurated)
    assert.equal(payload.sections.recommended[0].crown, 'curatedBest')
    assert.equal(payload.sections.recommended[1].hash, hLadderBest)
    assert.equal(payload.sections.recommended[1].crown, 'best')
    assert.equal(payload.sections.recommended[1].cardType, 'best')
    assert.equal(payload.sections.recommended.filter(r => r.crown === 'best').length, 1)

    // 3. Baked recommended rutracker Dual-Audio ENG row MUST stay in recommended (not hijacked to foreign)
    assert.equal(payload.sections.recommended.some(r => r.hash === hRuEng), true)
    assert.equal(payload.sections.foreign.some(r => r.hash === hRuEng), false)

    // 4. Possible vs Unseeded MUST be strictly disjoint (no duplicate row across buckets)
    assert.equal(payload.sections.possible.some(r => r.hash === hPossible), true)
    assert.equal(payload.sections.unseeded.some(r => r.hash === hPossible), false)

    // 5. Sukebei / adult row MUST be blocked on SFW work
    const allHashes = Object.values(payload.sections).flat().map(r => r.hash)
    assert.equal(allHashes.includes(hSukebei), false, 'adult/Sukebei row blocked on SFW work')

    // 6. Fast path in formatSeededRankPayload MUST preserve externalPlayerOnly on rawDisc BDMV rows
    const rawFromStore = payload.sections.recommended.find(r => r.hash === hRawDisc)
    assert.equal(rawFromStore.externalPlayerOnly, true)
    assert.equal(rawFromStore.externalPlayerReason, 'raw_disc')

    // Also verify built bundle's formatSeedPayload fast-path when pre-baked terms are present without externalPlayerOnly pre-set
    const fastFormatted = await extension.formatSeedPayload({
      ...payload,
      sections: {
        ...payload.sections,
        recommended: payload.sections.recommended.map(r => r.hash === hRawDisc
          ? { ...r, externalPlayerOnly: undefined, externalPlayerReason: undefined }
          : r
        )
      }
    }, { media: { id: 16498, episodes: 25 }, episode: 1 })
    const fastRaw = fastFormatted.sections.recommended.find(r => r.hash === hRawDisc)
    assert.equal(fastRaw.externalPlayerOnly, true, 'fastFormatPrebaked preserves externalPlayerOnly on BDMV')
    assert.equal(fastRaw.externalPlayerReason, 'raw_disc')

    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('a box is no episode, and an episode number left empty is none', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-box-'))
  try {
    const row = (c, name, extra) => ({ btih: HEX(c), kind: 'torrent', name, seeders: 9, size: 9e9, terms: [], ...extra })
    const answers = path.join(tmp, 'live/serve/live/episode-answers.jsonl')
    fs.mkdirSync(path.dirname(answers), { recursive: true })
    fs.writeFileSync(answers, JSON.stringify({ anilistId: 7, episode: 1, rows: [row('a', '[G] Test Show BD BOX 02 [1080p]'), row('b', '[G] Test Show - 05 [1080p]', { episodeNumber: null }), row('c', '[G] Test Show - 01 [1080p]', { isBatch: false, episodeNumber: null }), row('d', '[G] Test Show Disc 03 [1080p]')] }) + '\n')
    fs.writeFileSync(path.join(tmp, 'work-menus.jsonl'), JSON.stringify({ anilistId: 7, episodes: 12, sections: { recommended: [] } }) + '\n')
    await buildAnswersIndex(answers, path.join(tmp, 'answers.idx.json'))
    await buildWorkMenusIndex(path.join(tmp, 'work-menus.jsonl'), path.join(tmp, 'work-menus.idx.json'))
    const store = openSeedStore(tmp)
    assert.equal(store.getRankPayload(7, 1).sections.recommended.map((r) => r.hash[0]).sort().join(''), 'acd')
    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('a pack with too few files is a possible match behind them, unless it was proved there', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-few-'))
  try {
    const row = (c, name, extra) => ({ btih: HEX(c), kind: 'torrent', name, seeders: 9, size: 9e9, isBatch: true, terms: [], ...extra })
    const answers = path.join(tmp, 'live/serve/live/episode-answers.jsonl')
    fs.mkdirSync(path.dirname(answers), { recursive: true })
    fs.writeFileSync(answers, JSON.stringify({ anilistId: 7, episode: 45, rows: [row('a', '[G] Show pt. 1', { receipt: { pipeline: 'shiru' } })] }) + '\n')
    fs.writeFileSync(path.join(tmp, 'work-menus.jsonl'), JSON.stringify({ anilistId: 7, episodes: 50, sections: { recommended: [row('a', '[G] Show pt. 1', { sureTo: 17, crown: 'best' }), row('b', '[G] Show [BD]'), row('c', '[G] Show Vol.3', { sureFrom: 3, sureTo: 9 }), row('d', '[G] Show [DVD]', { sureTo: 30, sureGaps: [18, 20] })] } }) + '\n')
    await buildAnswersIndex(answers, path.join(tmp, 'answers.idx.json'))
    await buildWorkMenusIndex(path.join(tmp, 'work-menus.jsonl'), path.join(tmp, 'work-menus.idx.json'))
    const store = openSeedStore(tmp)
    const at = (ep) => { const { sections: s, autoplay } = store.getRankPayload(7, ep); return [s.recommended.map((r) => r.hash[0]).sort().join(''), s.possible.map((r) => r.hash[0]).join(''), Boolean(autoplay?.includes(HEX('a')))] }
    assert.deepEqual([at(17).slice(0, 2), at(18), at(45).slice(0, 2)], [['abd', 'c'], ['b', 'acd', false], ['ab', 'cd']])
    assert.deepEqual([2, 3, 9, 10].map((ep) => at(ep)[1]), ['c', '', '', 'c'])
    assert.deepEqual([19, 20, 21].map((ep) => at(ep)[0]), ['bd', 'b', 'bd'], 'what its files leave out')
    const [doubted] = store.getRankPayload(7, 18).sections.possible
    assert.deepEqual([doubted.crown, doubted.rejectReason], [null, 'name_unconfirmed'])
    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('what the answer of an episode doubts is no surer in the menu, and what it proves is not marked as possible', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-doubt-'))
  try {
    const row = (c, extra) => ({ btih: HEX(c), kind: 'torrent', name: `[G] Show ${c}`, seeders: 9, size: 9e9, isBatch: true, terms: [], ...extra })
    const answers = path.join(tmp, 'live/serve/live/episode-answers.jsonl'), menus = path.join(tmp, 'work-menus.jsonl')
    fs.mkdirSync(path.dirname(answers), { recursive: true })
    fs.writeFileSync(answers, JSON.stringify({ anilistId: 7, episode: 1, rows: [row('b', { receipt: { pipeline: 'shiru' }, ladderSection: 'possible' }), row('c')], possible: [row('a', { possibleReason: 'name_unconfirmed' }), row('c', { possibleReason: 'name_unconfirmed' })] }) + '\n')
    fs.writeFileSync(menus, JSON.stringify({ anilistId: 7, episodes: 12, sections: { recommended: [row('a'), row('c')], usenet: [row('a', { kind: 'nzb', nzbUrl: 'https://feed.example/nzb/a' })], possible: [row('b', { possibleReason: 'name_unconfirmed', ladderSection: 'possible' }), row('b', { kind: 'nzb', nzbUrl: 'https://feed.example/nzb/b', possibleReason: 'name_unconfirmed', ladderSection: 'possible' })] } }) + '\n')
    await buildAnswersIndex(answers, path.join(tmp, 'answers.idx.json'))
    await buildWorkMenusIndex(menus, path.join(tmp, 'work-menus.idx.json'))
    const store = openSeedStore(tmp)
    const { sections } = store.getRankPayload(7, 1)
    assert.deepEqual([sections.recommended.map((r) => r.hash[0]).sort(), sections.possible.map((r) => r.hash[0]), sections.usenet.map((r) => r.hash[0])], [['b', 'c'], ['a', 'a'], ['b']], 'and the Usenet post of the same files goes with its torrent')
    assert.notEqual(sections.recommended.find((r) => r.hash[0] === 'b').ladderSection, 'possible')
    assert.deepEqual(store.getRankPayload(7, 2).sections.recommended.map((r) => r.hash[0]).sort(), ['a', 'c'], 'of another episode the menu is as sure as before')
    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('what is proved for an episode leads before what the menu took for one file, and single files nobody proved', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-lead-'))
  try {
    const row = (c, extra) => ({ btih: HEX(c), kind: 'torrent', name: `[G] Show ${c}`, seeders: 9, size: 9e9, isBatch: true, terms: [], ...extra }), proved = (c, extra) => row(c, { receipt: { pipeline: 'shiru' }, isBatch: undefined, ...extra })
    const single = (ep) => row('d', { isBatch: false, episodeNumber: ep, seeders: null })
    const answers = path.join(tmp, 'live/serve/live/episode-answers.jsonl'), menus = path.join(tmp, 'work-menus.jsonl')
    fs.mkdirSync(path.dirname(answers), { recursive: true })
    fs.writeFileSync(answers, [{ episode: 1, rows: [proved('a', { type: 'best', crown: 'best' })] }, { episode: 2, rows: [proved('b'), single(2)] }, { episode: 3, rows: [proved('e'), single(3)] }].map((x) => JSON.stringify({ anilistId: 7, ...x })).join('\n') + '\n')
    fs.writeFileSync(menus, JSON.stringify({ anilistId: 7, episodes: 12, sections: { recommended: [row('c', { wasSingle: true, type: 'best', crown: 'best' }), row('b'), row('f'), row('e', { wasSingle: true })], possible: [row('a', { possibleReason: 'name_unconfirmed' })] } }) + '\n')
    await buildAnswersIndex(answers, path.join(tmp, 'answers.idx.json'))
    await buildWorkMenusIndex(menus, path.join(tmp, 'work-menus.idx.json'))
    const store = openSeedStore(tmp)
    const at = (ep) => { const l = store.getRankPayload(7, ep).sections.recommended; return [l.map((r) => r.hash[0]).join(''), l.filter((r) => r.crown === 'best').map((r) => r.hash[0]).join('')] }
    assert.deepEqual([at(1), at(2), at(3)], [['acbfe', 'a'], ['bdcfe', 'b'], ['edcbf', 'e']])
    assert.deepEqual(at(4), ['cbfe', 'c'], 'where nothing is proved the ladder stays as it is')
    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('one verdict for a torrent and its Usenet post, also where the menu has only one of them', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-twin-'))
  try {
    const row = (c, extra) => ({ btih: HEX(c), kind: 'torrent', name: `[G] Show ${c}`, seeders: 9, size: 9e9, isBatch: true, terms: [], ...extra }), nzb = (c, extra) => row(c, { kind: 'nzb', nzbUrl: `https://feed.example/nzb/${c}`, ...extra })
    const doubt = { possibleReason: 'name_unconfirmed' }
    const answers = path.join(tmp, 'live/serve/live/episode-answers.jsonl'), menus = path.join(tmp, 'work-menus.jsonl')
    fs.mkdirSync(path.dirname(answers), { recursive: true })
    fs.writeFileSync(answers, JSON.stringify({ anilistId: 7, episode: 1, rows: [nzb('a', { receipt: { pipeline: 'shiru' } }), nzb('c')], possible: [row('b', doubt)] }) + '\n')
    fs.writeFileSync(menus, JSON.stringify({ anilistId: 7, episodes: 12, sections: { recommended: [], usenet: [nzb('b')], possible: [row('a', doubt), row('c', doubt)] } }) + '\n')
    await buildAnswersIndex(answers, path.join(tmp, 'answers.idx.json'))
    await buildWorkMenusIndex(menus, path.join(tmp, 'work-menus.idx.json'))
    const store = openSeedStore(tmp)
    const { sections: s } = store.getRankPayload(7, 1)
    assert.deepEqual([[...s.recommended, ...s.usenet].map((r) => r.hash[0]), s.possible.map((r) => r.hash[0]).sort()], [['a', 'a'], ['b', 'b', 'c', 'c']], 'a proof makes both sure, a doubt neither')
    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('a batch of a part of the season is offered only for its episodes, and an unconfirmed name only as a possible match', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-parts-'))
  try {
    const row = (c, name, extra) => ({ btih: HEX(c), kind: 'torrent', name, seeders: 9, size: 9e9, isBatch: true, terms: [{ text: '1080p', kind: 'resolution' }], ...extra })
    const answers = path.join(tmp, 'live/serve/live/episode-answers.jsonl')
    fs.mkdirSync(path.dirname(answers), { recursive: true })
    fs.writeFileSync(answers, JSON.stringify({ anilistId: 7, episode: 14, rows: [], possible: [
      row('e', '[X] Other Show - 14', { isBatch: false, possibleReason: 'name_unconfirmed' }),
      { btih: HEX('f'), kind: 'nzb', nzbUrl: 'https://feed.example/nzb/1', name: 'Other', possibleReason: 'name_unconfirmed' }] }) + '\n' + JSON.stringify({ anilistId: 13, episode: 1, rows: [], possible: [row('8', '[X] Second - 24 [1080p].mkv', { isBatch: false, episodeNumber: 12, possibleReason: 'name_unconfirmed' }), row('0', '[X] Second [1080p]', { possibleReason: 'name_unconfirmed' })] }) + '\n' + JSON.stringify({ anilistId: 8, episode: 1, rows: [], possible: [row('d', '[X] Show (Season 1)', { possibleReason: 'name_unconfirmed' }), row('4', '[X] Show - 14 [1080p].mkv', { isBatch: false, possibleReason: 'name_unconfirmed' })] }) + '\n' +
      JSON.stringify({ anilistId: 10, episode: 1, rows: [row('5', '[X] Delta - 13 [1080p].mkv', { isBatch: false, receipt: { pipeline: 'shiru' } }), row('6', '[Y] Delta - 13 [720p].mkv', { isBatch: false, episodeNumber: 1 }), row('8', '[Z] Delta - 07 [720p].mkv', { isBatch: false })] }) + '\n' +
      JSON.stringify({ anilistId: 9, episode: 2, rows: [row('9', '[X] Gamma', { receipt: { pipeline: 'shiru' } })] }) + '\n' + JSON.stringify({ anilistId: 9, episode: 3, rows: [row('9', '[X] Gamma', { isBatch: false, episodeNumber: 3 })] }) + '\n')
    const menus = path.join(tmp, 'work-menus.jsonl')
    fs.writeFileSync(menus, JSON.stringify({ anilistId: 7, episodes: 26, sections: { recommended: [
      row('a', '[G] Show - 01 ~ 13', { episodeRange: [1, 13] }), row('b', '[G] Show - 14 ~ 26', { episodeRange: [14, 26] }), row('c', '[G] Show [BD]')] } }) + '\n' + JSON.stringify({ anilistId: 10, episodes: 12, sections: { possible: [row('3', '[X] Delta - 07 [1080p].mkv', { isBatch: false, episodeNumber: 7, possibleReason: 'name_unconfirmed' }), row('7', '[X] Delta - 14 [1080p].mkv', { isBatch: false, possibleReason: 'name_unconfirmed' })] } }) + '\n' + JSON.stringify({ anilistId: 11, episodes: null, sections: { possible: [row('1', '[X] Long - 1100 [1080p].mkv', { isBatch: false, episodeNumber: 1100, possibleReason: 'name_unconfirmed' }), row('2', '[X] Long - 01 [1080p].mkv', { isBatch: false, possibleReason: 'name_unconfirmed', ladderRole: 'fansub_best', sectionLabel: 'Fansub' })] } }) + '\n' + JSON.stringify({ anilistId: 12, episodes: 12, sections: { possible: [row('8', '[X] Second - 24 [1080p].mkv', { isBatch: false, possibleReason: 'name_unconfirmed' })] } }) + '\n' + JSON.stringify({ anilistId: 9, episodes: 12, sections: { possible: [row('9', '[X] Gamma', { possibleReason: 'name_unconfirmed' })] } }) + '\n')
    await buildAnswersIndex(answers, path.join(tmp, 'answers.idx.json'))
    await buildWorkMenusIndex(menus, path.join(tmp, 'work-menus.idx.json'))
    const store = openSeedStore(tmp)
    const at = (ep) => store.getRankPayload(7, ep).sections.recommended.map((r) => r.hash[0]).join('')
    assert.deepEqual([1, 13, 14, 26].map(at), ['ac', 'ac', 'bc', 'bc'])
    const p = store.getRankPayload(7, 14)
    assert.deepEqual([p.sections.possible.map((r) => r.hash?.[0] || r.kind), p.sections.usenet.length], [['e', 'f'], 0])
    assert.ok(p.autoplay?.includes(HEX('b')), 'a possible match never plays by itself')
    const counted = store.getRankPayload(10, 1).sections
    assert.deepEqual([counted.recommended.map((r) => r.hash[0]).sort(), counted.possible.map((r) => r.hash[0])], [['5', '6'], ['7']], 'episode 1 as number 13 of a series, proved or counted on; a possible one from the menu')
    const only = store.getRankPayload(8, 1)
    assert.deepEqual([only.sections.possible.length, only.sections.recommended.length, only.autoplay], [2, 0, null], 'also one numbered on from an earlier season')
    assert.deepEqual([only.sections.possible[0].type, only.sections.possible[0].cardType, only.sections.possible[0].crown], ['alt', 'default', null], 'and wears no crown')
    const shown = await extension.formatSeedPayload(only, { media: { id: 8, episodes: 1 }, episode: 1 })
    assert.equal(shown.sections.possible[0].labels.some((l) => l.text === 'Best'), false)
    assert.deepEqual([1, 2].map((ep) => store.getRankPayload(11, ep)?.sections.possible.length ?? 0), [1, 0], 'a menu without an episode count shows no later episode under the first')
    assert.deepEqual(store.getRankPayload(13, 1).sections.possible.map((r) => r.hash[0]), ['0'], 'one found to be episode 12 is not offered for the first')
    const plain = store.getRankPayload(11, 1).sections.possible[0]
    assert.deepEqual([plain.ladderRole, plain.sectionLabel, plain.ladderSection], [null, null, 'possible'], 'and no label of a better section')
    const proved = store.getRankPayload(9, 2).sections
    assert.deepEqual([proved.possible.length, proved.recommended.map((r) => r.hash[0])], [0, ['9']], 'unsure for the work, proved for this episode')
    const placed = store.getRankPayload(9, 3).sections
    assert.deepEqual([placed.possible.length, placed.recommended.map((r) => r.hash[0])], [0, ['9']], 'or placed on it by its number')
    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('possible matches come last where all are listed together', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-raw-'))
  const answers = path.join(dir, 'live/serve/live/episode-answers.jsonl')
  fs.mkdirSync(path.dirname(answers), { recursive: true })
  fs.writeFileSync(answers, JSON.stringify({ anilistId: 1, episode: 1, rows: [{ btih: HEX('b'), kind: 'torrent', name: '[G] Show - 01', seeders: 0 }], possible: [{ btih: HEX('a'), kind: 'torrent', name: '[G] Other - 01', seeders: 9, possibleReason: 'name_unconfirmed' }] }) + '\n')
  fs.writeFileSync(path.join(dir, 'seed-meta.json'), JSON.stringify(await buildAnswersIndex(answers, path.join(dir, 'answers.idx.json'))))
  const store = openSeedStore(dir)
  const s = store.getRankPayload(1, 1).sections
  assert.deepEqual([s.possible.length, s.unseeded.length, s.raw.map((r) => r.hash[0])], [1, 1, ['b', 'a']])
  store.close()
  // … and as the server gives them out, also with one that was found live
  const app = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data'), seedDir: dir, seedUrl: '', sourcesUrl: 'https://sources.example.test/x.json', feedUrls: '', refreshMinutes: 0, log: () => {} })
  assert.deepEqual(JSON.parse((await app.readCached(1, 1)).json).sections.raw.map((r) => r.hash[0]), ['b', 'a'])
  const [p, u] = [{ key: 'p', hash: HEX('c') }, { key: 'u', hash: HEX('d') }]
  assert.deepEqual(JSON.parse(app.writeCached(2, 1, { sections: { recommended: [], possible: [p], unseeded: [u], raw: [p, u] } }).json).sections.raw.map((r) => r.key), ['u', 'p'], 'a live answer too')
  const [nameless, outside] = [{ title: 'Possible', hash: '' }, { title: 'External', hash: '' }]
  assert.deepEqual(JSON.parse(app.writeCached(3, 1, { sections: { recommended: [], external: [outside], possible: [nameless], raw: [nameless, outside] } }).json).sections.raw.map((r) => r.title), ['External', 'Possible'], 'rows without a hash too')
  fs.writeFileSync(answers, JSON.stringify({ anilistId: 1, episode: 1, rows: [], possible: [{ btih: HEX('a'), kind: 'torrent', name: '[G] Other - 01', seeders: 9 }] }) + '\n')
  await buildAnswersIndex(answers, path.join(dir, 'answers.idx.json'))
  const other = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: path.join(dir, 'data2'), seedDir: dir, seedUrl: '', sourcesUrl: 'https://sources.example.test/x.json', feedUrls: '', refreshMinutes: 0, log: () => {} })
  other.writeCached(1, 1, { sections: { possible: [{ hash: HEX('c'), key: 'c', title: 'found live' }], raw: [] } })
  const both = JSON.parse((await other.readCached(1, 1)).json).sections
  assert.deepEqual([both.possible, both.raw].map((l) => l.map((r) => (r.hash || r.btih)[0])), [['a', 'c'], ['a', 'c']])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a download that is no archive is not read to its end', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-seed-page-'))
  let cancelled = false
  const body = new ReadableStream({ async pull (c) { await new Promise((resolve) => setTimeout(resolve, 5)); if (!cancelled) c.enqueue(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])) }, cancel () { cancelled = true } })
  await assert.rejects(importSeed({ seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: '', seedDir: tmp, log: () => {}, fetchImpl: async () => new Response(body, { status: 200 }) }))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(cancelled, true)
  assert.equal(fs.readdirSync(tmp).some((f) => f.startsWith('.incoming')), false)
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('an import beside a server that has the seed open replaces it, and one that fails half way puts it back', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-seed-beside-'))
  const seedDir = path.join(tmp, 's')
  const bring = (c) => importSeed({ seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: '', seedDir, force: true, log: () => {}, fetchImpl: async () => new Response(zlib.zstdCompressSync(makeTarBuffer([
    { name: 'live/serve/live/episode-answers.jsonl', data: JSON.stringify({ anilistId: 1, episode: 1, rows: [{ btih: HEX(c), name: `[${c}] Show - 01`, seeders: 3 }] }) + '\n' }])), { status: 200 }) })
  const top = () => { const s = openSeedStore(seedDir); const h = s.getRankPayload(1, 1)?.sections.recommended[0]?.hash?.[0]; s.close(); return h }
  await bring('a')
  const running = openSeedStore(seedDir)
  await bring('b')
  assert.deepEqual([running.getRankPayload(1, 1).sections.recommended[0].hash[0], top()], ['a', 'b'])
  running.close()
  const rename = fs.renameSync
  // Whichever file cannot be moved, aside or into its place, and whichever cannot be moved back at first: nothing of the old seed is lost
  for (let k = 1, done = false; !done; k++) {
    for (const back of [false, true]) {
      let n = 0
      fs.renameSync = (from, to) => { if (++n === k || (back && n === k + 1)) throw new Error('EPERM'); return rename(from, to) }
      try { await bring('c'); done = true } catch (e) { assert.match(e.message, /EPERM/) } finally { fs.renameSync = rename }
      if (done) break
      assert.equal(top(), 'b', `rename ${k}`)
      await bring('b')
    }
    assert.ok(k < 20)
  }
  await bring('b')
  fs.renameSync = (from, to) => { if (String(from).includes('.incoming') && String(to).endsWith('answers.idx.json')) throw new Error('disk full'); return rename(from, to) }
  try { await assert.rejects(bring('c'), /disk full/) } finally { fs.renameSync = rename }
  assert.equal(top(), 'b')
  assert.deepEqual(fs.readdirSync(seedDir).filter((f) => /\.old$|^\.incoming/.test(f)), [])
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('an import that was killed between two files leaves a whole seed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-seed-killed-'))
  const answers = path.join(dir, 'live/serve/live/episode-answers.jsonl')
  fs.mkdirSync(path.dirname(answers), { recursive: true })
  const line = (c, more = '') => JSON.stringify({ anilistId: 1, episode: 1, rows: [{ btih: HEX(c), name: `[G${more}] Show - 01`, seeders: 3 }] }) + '\n'
  fs.writeFileSync(answers, line('a'))
  const idx = await buildAnswersIndex(answers, path.join(dir, 'answers.idx.json'))
  fs.writeFileSync(path.join(dir, 'seed-meta.json'), JSON.stringify(idx))
  for (const f of [answers, path.join(dir, 'answers.idx.json'), path.join(dir, 'seed-meta.json')]) fs.renameSync(f, `${f}.old`)
  fs.writeFileSync(answers, line('b', 'roup with a longer name'))
  const store = openSeedStore(dir)
  assert.equal(store.getRankPayload(1, 1)?.sections.recommended[0].hash[0], 'a')
  store.close()
  // killed later, with the new ones in place: only the old ones are left to clear
  for (const f of [answers, path.join(dir, 'answers.idx.json')]) fs.copyFileSync(f, `${f}.old`)
  fs.writeFileSync(path.join(dir, 'bonuses.json.old'), '{}') // the new seed has none: the old one's do not come back
  openSeedStore(dir).close()
  assert.deepEqual([fs.existsSync(`${answers}.old`), fs.existsSync(answers), fs.readdirSync(dir).filter((f) => /^bonuses/.test(f))], [false, true, []])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a published seed that answers nothing, or far less, is not taken over', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-empty-'))
  const line = (ep) => JSON.stringify({ anilistId: 1, episode: ep, rows: [{ btih: HEX('a'), name: `[a] Show - ${ep}`, seeders: 3 }] }) + '\n'
  const bring = (data) => importSeed({ seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: '', seedDir: dir, force: true, log: () => {}, fetchImpl: async () => new Response(zlib.zstdCompressSync(makeTarBuffer([{ name: 'live/serve/live/episode-answers.jsonl', data }])), { status: 200 }) })
  const many = (n) => Array.from({ length: n }, (_, i) => line(i + 1)).join('')
  await bring(many(1000))
  for (const data of ['', 'garbage\n', many(499)]) await assert.rejects(bring(data), /not taken over/)
  const store = openSeedStore(dir)
  assert.equal(store.getRankPayload(1, 900).sections.recommended.length, 1)
  store.close()
  assert.equal(fs.readdirSync(dir).some((f) => f.startsWith('.incoming') || f.endsWith('.old')), false)
  assert.equal((await bring(many(600))).withRows, 600)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('what only the new seed brought does not stay beside the old one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-added-'))
  const bring = (c, more = []) => importSeed({ seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: '', seedDir: dir, force: true, log: () => {}, fetchImpl: async () => new Response(zlib.zstdCompressSync(makeTarBuffer([
    { name: 'live/serve/live/episode-answers.jsonl', data: JSON.stringify({ anilistId: 1, episode: 1, rows: [{ btih: HEX(c), name: `[${c}] Show - 01`, seeders: 3 }] }) + '\n' }, ...more])), { status: 200 }) })
  await bring('a')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['answers.idx.json', 'btih.idx.json', 'live', 'recent.idx.json', 'seed-meta.json'])
  // Stopped where the new files stand and the meta file does not, with no more done to any file: as if killed there
  const { writeFileSync, renameSync, rmSync } = fs
  const dead = () => { throw new Error('killed') }
  fs.writeFileSync = (f, ...more) => { if (!String(f).endsWith('seed-meta.json')) return writeFileSync(f, ...more); Object.assign(fs, { renameSync: dead, rmSync: dead }); dead() }
  try { await assert.rejects(bring('b', [{ name: 'bonuses.json', data: JSON.stringify({ entries: { ost: { name: 'New' } } }) }])) } finally { Object.assign(fs, { writeFileSync, renameSync, rmSync }) }
  for (const f of fs.readdirSync(dir)) if (f.startsWith('.incoming')) fs.rmSync(path.join(dir, f), { recursive: true, force: true })
  // The very first import, killed there: nothing half stands as a seed
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-first-'))
  fs.cpSync(dir, fresh, { recursive: true, filter: (f) => !f.endsWith('.old') })
  fs.writeFileSync(path.join(fresh, '.swap-added.json'), JSON.stringify({ pid: 4194300, added: ['live/serve/live/episode-answers.jsonl', 'bonuses.json', 'btih.idx.json', 'recent.idx.json', 'answers.idx.json'] }))
  const none = openSeedStore(fresh)
  assert.deepEqual([none.ready, fs.readdirSync(fresh).filter((f) => f !== 'live'), fs.existsSync(path.join(fresh, 'live/serve/live/episode-answers.jsonl'))], [false, [], false])
  fs.rmSync(fresh, { recursive: true, force: true })
  assert.deepEqual([fs.existsSync(path.join(dir, 'bonuses.json')), fs.existsSync(path.join(dir, 'seed-meta.json'))], [true, false], 'the state a kill leaves')
  const store = openSeedStore(dir)
  assert.equal(store.getRankPayload(1, 1).sections.recommended[0].hash[0], 'a')
  fs.renameSync(path.join(dir, 'seed-meta.json'), path.join(dir, 'x'))
  store.reload()
  assert.equal(store.meta, null, 'nothing of a meta file that is gone')
  store.close()
  fs.renameSync(path.join(dir, 'x'), path.join(dir, 'seed-meta.json'))
  assert.deepEqual(fs.readdirSync(dir).sort(), ['answers.idx.json', 'btih.idx.json', 'live', 'recent.idx.json', 'seed-meta.json'])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an import after a killed one starts from the whole old seed, and two do not mix', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-twice-'))
  const answers = path.join(dir, 'live/serve/live/episode-answers.jsonl')
  const line = (c, name) => JSON.stringify({ anilistId: 1, episode: 1, rows: [{ btih: HEX(c), name, seeders: 3 }] }) + '\n'
  const bring = (c, name) => importSeed({ seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: '', seedDir: dir, force: true, log: () => {}, fetchImpl: async () => new Response(zlib.zstdCompressSync(makeTarBuffer([{ name: 'live/serve/live/episode-answers.jsonl', data: line(c, name) }])), { status: 200 }) })
  const top = () => { const s = openSeedStore(dir); const h = s.getRankPayload(1, 1)?.sections.recommended[0]?.hash?.[0]; s.close(); return h }
  const files = [answers, path.join(dir, 'answers.idx.json'), path.join(dir, 'seed-meta.json')]
  await bring('a', '[a] Show - 01')
  // Killed with the new answers in place; the next one stops half way
  for (const f of files) fs.renameSync(f, `${f}.old`)
  fs.writeFileSync(answers, line('b', '[b] Show - 01 with a much longer name'))
  const rename = fs.renameSync
  fs.renameSync = (from, to) => { if (String(from).includes('.incoming') && String(to).endsWith('answers.idx.json')) throw new Error('disk full'); return rename(from, to) }
  try { await assert.rejects(bring('c', '[c] Show - 01')) } finally { fs.renameSync = rename }
  assert.equal(top(), 'a')
  // Killed while the next one was still downloading, which then stops half way itself
  const kill = () => { for (const f of files) fs.renameSync(f, `${f}.old`); fs.writeFileSync(answers, line('b', '[b] Show - 01 with a much longer name')); fs.writeFileSync(path.join(dir, 'bonuses.json'), '{}'); fs.writeFileSync(path.join(dir, '.swap-added.json'), JSON.stringify({ pid: 4194300, added: ['bonuses.json'] })) }
  const data = zlib.zstdCompressSync(makeTarBuffer([{ name: 'live/serve/live/episode-answers.jsonl', data: line('c', '[c] Show - 01') }]))
  fs.renameSync = (from, to) => { if (String(from).includes('.incoming') && String(to).endsWith('answers.idx.json')) throw new Error('disk full'); return rename(from, to) }
  try { await assert.rejects(importSeed({ seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: '', seedDir: dir, force: true, log: () => {}, fetchImpl: async () => { kill(); return new Response(data) } }), /disk full/) } finally { fs.renameSync = rename }
  assert.deepEqual([top(), fs.existsSync(path.join(dir, 'bonuses.json'))], ['a', false])
  // Killed the same way long ago, its number another program's by now
  for (const f of files) fs.renameSync(f, `${f}.old`)
  fs.mkdirSync(path.join(dir, `.incoming.${process.ppid}`))
  fs.writeFileSync(path.join(dir, '.swap-added.json'), JSON.stringify({ pid: process.ppid, added: [] }))
  for (const f of [`.incoming.${process.ppid}`, '.swap-added.json']) fs.utimesSync(path.join(dir, f), new Date(Date.now() - 7200_000), new Date(Date.now() - 7200_000))
  assert.equal(top(), 'a')
  fs.rmSync(path.join(dir, `.incoming.${process.ppid}`), { recursive: true })
  // Another process is at it (this one's parent stands in for it), and then no more
  const marker = path.join(dir, '.swap-added.json')
  fs.writeFileSync(marker, JSON.stringify({ pid: process.ppid, added: [] }))
  await assert.rejects(bring('c', '[c] Show - 01'), /another import/)
  assert.deepEqual([top(), fs.existsSync(marker)], ['a', true])
  const long = new Date(Date.now() - 3600_000)
  fs.utimesSync(marker, long, long) // the number of one killed an hour ago is another program's by now
  await bring('c', '[c] Show - 01')
  assert.deepEqual([top(), fs.existsSync(marker)], ['c', false])
  // A dataset build that was killed between two files is undone from what it wrote down
  fs.renameSync(answers, `${answers}.old.7`)
  fs.writeFileSync(answers, line('d', '[d] Show - 01 of a build'))
  fs.writeFileSync(path.join(dir, 'bonuses.json'), '{}')
  fs.writeFileSync(path.join(dir, '.swap.json'), JSON.stringify([[answers, `${answers}.old.7`], [path.join(dir, 'bonuses.json'), null], [files[1], `${files[1]}.old.7`], [files[2], `${files[2]}.old.7`]].map((m) => m.map((f) => f && f.replace(dir, 'Z:\\\\made\\\\there')))) + '\nbegun') // (the builder has the folder elsewhere)
  fs.writeFileSync(path.join(dir, '.build.pid'), String(process.pid))
  top()
  assert.equal(fs.existsSync(path.join(dir, '.swap.json')), true, 'not while it runs')
  await assert.rejects(bring('e', '[e] Show - 01'), /dataset build is at work/)
  fs.writeFileSync(path.join(dir, '.build.pid'), '4194300') // its process is not to be seen from here (a container)
  top()
  assert.equal(fs.existsSync(path.join(dir, '.swap.json')), true, 'nor where only its mark is fresh')
  fs.utimesSync(path.join(dir, '.build.pid'), long, long)
  const reader = fs.openSync(answers, 'r') // (Windows replaces no file that somebody has open)
  assert.equal(top(), 'c')
  fs.closeSync(reader)
  assert.deepEqual(['.swap.json', 'bonuses.json'].map((f) => fs.existsSync(path.join(dir, f))), [false, false])
  // One that cannot be undone is not opened: the index of one seed finds nothing in the answers of another
  fs.writeFileSync(path.join(dir, '.swap.json'), JSON.stringify([['/elsewhere/answers.idx.json', null]]) + '\nbegun')
  const half = openSeedStore(dir)
  assert.equal(half.ready, false)
  half.close()
  fs.rmSync(path.join(dir, '.swap.json'))
  assert.equal(top(), 'c')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('an episode with only possible matches is looked up live, and keeps them if that finds nothing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-thin-'))
  const answers = path.join(tmp, 's/live/serve/live/episode-answers.jsonl')
  fs.mkdirSync(path.dirname(answers), { recursive: true })
  fs.writeFileSync(answers, JSON.stringify({ anilistId: 1, episode: 1, rows: [], possible: [{ btih: HEX('a'), kind: 'torrent', name: '[G] Other - 01', seeders: 3, possibleReason: 'name_unconfirmed' }] }) + '\n')
  const idx = await buildAnswersIndex(answers, path.join(tmp, 's/answers.idx.json'))
  fs.writeFileSync(path.join(tmp, 's/seed-meta.json'), JSON.stringify({ sha256: 'x', ...idx }))
  let asked = 0
  let clock = 1_700_000_000_000
  const make = (sourcesUrl) => createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: path.join(tmp, sourcesUrl), seedDir: path.join(tmp, 's'), seedUrl: '', sourcesUrl: sourcesUrl === 'off' ? 'off' : 'https://sources.example.test/x.json', feedUrls: '', refreshMinutes: 0, now: () => clock, log: () => {},
    fetch: async (u) => { if (/anilist/.test(String(u))) asked++; return new Response('{}', { status: 503 }) } })
  for (const [sources, live] of [['off', false], ['on', true]]) {
    asked = 0
    const app = make(sources)
    const { port } = await app.start()
    const res = await fetch(`http://127.0.0.1:${port}/anime/anilist/1/1.rank.json`)
    assert.deepEqual([res.status, (await res.json()).sections.possible.length, asked > 0], [200, 1, live], sources)
    const before = asked
    for (const more of ['', '?cachedOnly=1']) assert.equal((await fetch(`http://127.0.0.1:${port}/anime/anilist/1/1.rank.json${more}`)).status, 200)
    assert.equal(asked, before, 'asked once, not for every visitor')
    clock += 3600_000
    await fetch(`http://127.0.0.1:${port}/anime/anilist/1/1.rank.json`)
    assert.equal(asked > before, live, 'and again after a while')
    await app.stop()
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('the app shows the possible matches at once, and the surer answer of a live lookup as soon as it is there', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-due-'))
  const answers = path.join(tmp, 's/live/serve/live/episode-answers.jsonl')
  fs.mkdirSync(path.dirname(answers), { recursive: true })
  fs.writeFileSync(answers, [1, 2].map((episode) => JSON.stringify({ anilistId: 1, episode, rows: [], possible: [{ btih: HEX('a'), kind: 'torrent', name: '[G] Other - 01', seeders: 3, possibleReason: 'name_unconfirmed' }] }) + '\n').join(''))
  fs.writeFileSync(path.join(tmp, 's/seed-meta.json'), JSON.stringify({ sha256: 'x', ...await buildAnswersIndex(answers, path.join(tmp, 's/answers.idx.json')) }))
  const { list } = extension
  const { settings } = client
  let asked = 0
  extension.list = async ({ episode }) => { asked++; return { sections: { recommended: episode === 1 ? [{ key: HEX('b'), hash: HEX('b'), kind: 'torrent', title: '[S] Show - 01', seeders: 9 }] : [], possible: [] } } }
  const app = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: path.join(tmp, 'd'), seedDir: path.join(tmp, 's'), seedUrl: '', sourcesUrl: 'https://sources.example.test/x.json', feedUrls: '', refreshMinutes: 0, log: () => {}, resolveMedia: async () => ({ id: 1, title: { romaji: 'Show' }, episodes: 2 }) })
  try {
    const { port } = await app.start()
    const url = `http://127.0.0.1:${port}`
    app.writeCached(1, 3, { sections: { recommended: [], possible: [] } })
    app.writeCached(1, 2, { sections: { recommended: [], possible: [] } }) // a lookup that found nothing: phones get what a reader gets, the seed's possible ones
    await new Promise((resolve) => setTimeout(resolve, 80))
    const delta = (await (await fetch(`${url}/sync/delta.ndjson?since=0`)).text()).trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type === 'ep')
    assert.deepEqual(delta.map((l) => [l.ep, l.payload.sections.possible.length]).sort(), [[2, 1], [3, 0]])
    for (const ep of [2, 3]) fs.rmSync(path.join(tmp, `d/anilist/1/${ep}.rank.json.gz`))
    const read = async (ep) => { const r = await fetch(`${url}/anime/anilist/1/${ep}.rank.json?cachedOnly=1`); await r.arrayBuffer(); return [r.status, r.headers.get('x-local-stale'), r.headers.get('cache-control')] }
    assert.deepEqual([await read(1), await read(1), asked], [[200, '1', 'no-store'], [200, '1', 'no-store'], 0], 'reading alone asks no site')
    client.settings = { indexUrl: url }
    const partial = []
    const search = async (episode) => { const s = (await client.list({ anilistId: 1, episode, media: { id: 1 } }, { onProgress () {}, onPartial: (l) => partial.push(l.sections) })).sections; return [s.recommended.length, (s.possible || []).length] }
    assert.deepEqual([await search(1), partial[0].possible.length, partial[0].recommended.length, asked], [[1, 0], 1, 0, 1])
    assert.deepEqual([await search(2), await search(2), asked], [[0, 1], [0, 1], 2], 'nothing better: they stay, and it is not asked for again')
    assert.deepEqual([await read(1), await read(2)], [[200, null, 'public, max-age=60'], [200, null, 'public, max-age=60']])
  } finally {
    Object.assign(extension, { list })
    client.settings = settings
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('what a live lookup found as possible hides no surer answer of a later seed, and is asked again after a while', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-weak-'))
  const row = (c, more) => ({ btih: HEX(c), hash: HEX(c), kind: 'torrent', name: `[G] Show ${c} - 01`, seeders: 3, ...more })
  const seed = async (dir, answer) => {
    const answers = path.join(tmp, dir, 'live/serve/live/episode-answers.jsonl')
    fs.mkdirSync(path.dirname(answers), { recursive: true })
    fs.writeFileSync(answers, JSON.stringify({ anilistId: 1, episode: 1, rows: [], ...answer }) + '\n')
    fs.writeFileSync(path.join(tmp, dir, 'seed-meta.json'), JSON.stringify({ sha256: dir, ...await buildAnswersIndex(answers, path.join(tmp, dir, 'answers.idx.json')) }))
  }
  await seed('s1', { possible: [row('a', { possibleReason: 'name_unconfirmed' })] })
  await seed('s2', { rows: [row('c')] })
  let clock = Date.now()
  let asked = 0
  let live = () => ({ possible: [row('b')] })
  const make = (dir) => createLocalIndexServer({
    host: '127.0.0.1', port: 0, dataDir: path.join(tmp, 'data'), seedDir: path.join(tmp, dir), seedUrl: '', sourcesUrl: 'https://sources.example.test/x.json', feedUrls: '', refreshMinutes: 0, now: () => clock, log: () => {},
    resolveMedia: async () => ({ id: 1, title: { romaji: 'Show' }, episodes: 1 })
  })
  const list = extension.list
  extension.list = async () => { asked++; return { sections: { recommended: [], ...live() } } }
  const apps = []
  const start = async (dir) => { const app = make(dir); apps.push(app); return Object.assign(app, await app.start()) }
  const ask = async ({ port }) => { const s = (await (await fetch(`http://127.0.0.1:${port}/anime/anilist/1/1.rank.json`)).json()).sections; return [s.recommended, s.possible].map((l) => (l || []).map((r) => (r.hash || r.btih)[0]).join('')) }
  try {
    const one = await start('s1')
    assert.deepEqual([await ask(one), await ask(one), asked], [['', 'ab'], ['', 'ab'], 1])
    const again = await start('s1') // also after a restart it stands for its half hour, and no longer
    assert.deepEqual([await ask(again), asked], [['', 'ab'], 1])
    const two = await start('s2')
    assert.equal((await ask(two))[0], 'c', 'the seed has a sure one now')
    clock += 3600_000
    live = () => ({ recommended: [row('d')] })
    assert.deepEqual([await ask(again), asked], [['d', ''], 2])
    live = () => ({ possible: [row('b')] })
    await again.buildEpisode(1, 1, { fresh: true })
    assert.deepEqual([await ask(again), asked], [['d', ''], 3], 'a weaker answer replaces no sure one')
    // A seed that no longer has the possible match: only what was found live stays
    await seed('s3', {})
    fs.rmSync(path.join(tmp, 'data'), { recursive: true })
    const first = await start('s1')
    assert.deepEqual(await ask(first), ['', 'ab'])
    const third = await start('s3')
    assert.deepEqual(await ask(third), ['', 'b'])
    clock += 3600_000
    live = () => ({ possible: [] })
    assert.deepEqual([await ask(third), await ask(first)], [['', ''], ['', 'a']])
  } finally {
    extension.list = list
    for (const app of apps) await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('the sweeps ask no more often for an episode with only possible matches than for others', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-sweep-'))
  const answers = path.join(tmp, 's/live/serve/live/episode-answers.jsonl')
  fs.mkdirSync(path.dirname(answers), { recursive: true })
  fs.writeFileSync(answers, JSON.stringify({ anilistId: 1, episode: 1, rows: [], possible: [{ btih: HEX('a'), kind: 'torrent', name: '[G] Other - 01', seeders: 3, possibleReason: 'name_unconfirmed' }] }) + '\n')
  fs.writeFileSync(path.join(tmp, 's/seed-meta.json'), JSON.stringify({ sha256: 'x', ...await buildAnswersIndex(answers, path.join(tmp, 's/answers.idx.json')) }))
  let clock = Date.now()
  let asked = 0
  const list = extension.list
  extension.list = async () => { asked++; return { sections: { recommended: [], possible: [] } } }
  const media = { id: 1, title: { romaji: 'Show' }, episodes: 12, nextAiringEpisode: { episode: 2 } }
  const app = createLocalIndexServer({
    host: '127.0.0.1', port: 0, dataDir: path.join(tmp, 'data'), seedDir: path.join(tmp, 's'), seedUrl: '', sourcesUrl: 'https://sources.example.test/x.json', feedUrls: '', refreshMinutes: 0, prebuildAiring: true, catchupEnabled: true, yieldMs: 0, now: () => clock, log: () => {},
    resolveMedia: async () => media,
    fetch: async (u, o) => new Response(JSON.stringify({ data: { Page: { pageInfo: { hasNextPage: false }, airingSchedules: /airingSchedules/.test(String(o?.body)) ? [{ episode: 1, airingAt: Math.floor(clock / 1000) - 3600, media }] : [], media: [media] } } }), { status: 200 })
  })
  try {
    const seen = []
    for (let i = 0; i < 5; i++, clock += 15 * 60_000) { await app.catchupSweep(); seen.push(asked) }
    assert.deepEqual(seen, [1, 1, 1, 1, 1])
    asked = 0
    await app.prebuildSweep()
    assert.equal(asked, 0, 'just asked')
    assert.equal(JSON.parse((await app.readCached(1, 1, { thin: true })).json).sections.possible.length, 1, 'and they are still shown')
  } finally {
    extension.list = list
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('nor for one that only the seed has', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-sweep2-'))
  const answers = path.join(tmp, 's/live/serve/live/episode-answers.jsonl')
  fs.mkdirSync(path.dirname(answers), { recursive: true })
  fs.writeFileSync(answers, JSON.stringify({ anilistId: 1, episode: 1, rows: [{ btih: HEX('a'), kind: 'torrent', name: '[G] Show - 01', seeders: 3 }] }) + '\n')
  fs.writeFileSync(path.join(tmp, 's/seed-meta.json'), JSON.stringify({ sha256: 'x', ...await buildAnswersIndex(answers, path.join(tmp, 's/answers.idx.json')) }))
  const list = extension.list
  let asked = 0
  extension.list = async () => { asked++; return { sections: { recommended: [], possible: [] } } }
  const media = { id: 1, title: { romaji: 'Show' }, episodes: 12, nextAiringEpisode: { episode: 2 } }
  try {
    for (const [sweep, catchupEnabled] of [['catchupSweep', true], ['prebuildSweep', false]]) {
      let clock = Date.now()
      const aired = Math.floor(clock / 1000) - 3600
      asked = 0
      const app = createLocalIndexServer({
        host: '127.0.0.1', port: 0, dataDir: path.join(tmp, sweep), seedDir: path.join(tmp, 's'), seedUrl: '', sourcesUrl: 'https://sources.example.test/x.json', feedUrls: '', refreshMinutes: 0, prebuildAiring: true, catchupEnabled, yieldMs: 0, now: () => clock, log: () => {},
        resolveMedia: async () => media,
        fetch: async (u, o) => new Response(JSON.stringify({ data: { Page: { pageInfo: { hasNextPage: false }, airingSchedules: /airingSchedules/.test(String(o?.body)) ? [{ episode: 1, airingAt: aired, media }] : [], media: [media] } } }), { status: 200 })
      })
      const seen = []
      for (const minutes of [0, 10, 10, 20, 330]) { clock += minutes * 60_000; await app[sweep](); seen.push(asked) }
      assert.deepEqual(seen, catchupEnabled ? [1, 1, 1, 1, 2] : [1, 1, 1, 2, 3], `${sweep}: the catch-up looks again after six hours`)
    }
  } finally {
    extension.list = list
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('a newer seed replaces the one in use; one that breaks off or does not match leaves it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-seed-refresh-'))
  const seedDir = path.join(tmp, 'seed')
  const pack = (c) => {
    const name = `[${c}] Cowboy Bebop - 01 [1080p].mkv`
    const row = { btih: HEX(c), kind: 'torrent', name, size: 8e8, seeders: 12 }
    const buf = zlib.zstdCompressSync(makeTarBuffer([
      { name: 'live/serve/live/episode-answers.jsonl', data: JSON.stringify({ at: '2026-11-27T00:00:00.000Z', anilistId: 1, episode: 1, rows: [row] }) + '\n' },
      { name: 'work-menus.jsonl', data: JSON.stringify({ anilistId: 1, episodes: 26, sections: { recommended: [row] } }) + '\n' }]))
    return { buf, sha256: crypto.createHash('sha256').update(buf).digest('hex') }
  }
  let remote = pack('a')
  let downloads = 0
  const mockFetch = async (url) => {
    if (String(url).endsWith('/seed.json')) return new Response(JSON.stringify({ sha256: remote.sha256, generatedAt: '2026-12-21T00:00:00.000Z' }), { status: 200 })
    if (String(url).endsWith('/seed.tar.zst')) { downloads++; return new Response(remote.buf, { status: 200 }) }
    throw new Error('Unexpected network call: ' + url)
  }
  const at = { seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: 'https://seed.example.test/seed.json', seedDir, log: () => {} }
  await importSeed({ ...at, fetchImpl: mockFetch })
  const app = createLocalIndexServer({ ...at, host: '127.0.0.1', port: 0, dataDir: path.join(tmp, 'cache'), sourcesUrl: 'off', feedUrls: '', refreshMinutes: 0, fetch: mockFetch })
  const { port } = await app.start()
  const top = async () => (await (await fetch(`http://127.0.0.1:${port}/anime/anilist/1/1.rank.json`)).json()).sections.recommended.map((r) => r.hash[0]).join('')
  try {
    assert.equal(await top(), 'a')
    assert.equal(await app.refreshSeed(), false, 'the same seed is not downloaded again')
    assert.equal(downloads, 1)
    const other = path.join(tmp, 'other')
    remote = pack('c')
    await importSeed({ ...at, seedDir: other, fetchImpl: mockFetch })
    if (process.platform !== 'win32') { // an open file cannot be replaced there
      fs.cpSync(other, seedDir, { recursive: true })
      assert.equal(await app.refreshSeed(), true, 'rebuilt in the folder of a running index')
      assert.equal(await top(), 'c')
    }
    remote = pack('a')
    await importSeed({ ...at, seedDir: other, force: true, fetchImpl: mockFetch })
    if (process.platform !== 'win32') { fs.cpSync(other, seedDir, { recursive: true }); await app.refreshSeed() }
    downloads = 1
    const metaFile = path.join(seedDir, 'seed-meta.json')
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
    fs.writeFileSync(metaFile, JSON.stringify({ ...meta, sha256: 'built here', builtHere: true, generatedAt: '2026-12-24T00:00:00.000Z' }))
    await app.refreshSeed()
    assert.deepEqual([downloads, await top()], [1, 'a'], 'a seed built here and not published yet is not replaced by an older one')
    fs.writeFileSync(metaFile, JSON.stringify({ ...meta, generatedAt: '2999-01-01T00:00:00.000Z' }))
    const good = pack('b')
    remote = { buf: good.buf.subarray(0, good.buf.length - 9), sha256: good.sha256 }
    assert.equal(await app.refreshSeed(), false, 'broken off')
    assert.equal(await top(), 'a')
    remote = { buf: good.buf, sha256: '0'.repeat(64) }
    assert.equal(await app.refreshSeed(), false, 'not what the publisher says')
    await assert.rejects(importSeed({ ...at, seedMetaUrl: '', force: true, fetchImpl: async () => new Response(good.buf, { headers: { 'content-length': String(good.buf.length + 100) } }) }), /broke off/)
    assert.equal(fs.readdirSync(seedDir).some((f) => f.startsWith('.incoming')), false, 'a failed import leaves nothing behind')
    assert.equal(await top(), 'a')
    remote = good
    assert.equal(await app.refreshSeed(), true)
    assert.equal(await top(), 'b')
    assert.equal(fs.readdirSync(seedDir).some((f) => f.startsWith('.incoming')), false)
    assert.equal(JSON.parse(fs.readFileSync(path.join(seedDir, 'seed-meta.json'), 'utf8')).sha256, good.sha256)
  } finally {
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('an archive that breaks off is an error, also while the disk is slower than the download', { timeout: 20000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-tar-'))
  const tar = makeTarBuffer([{ name: 'live/serve/live/episode-answers.jsonl', data: Buffer.alloc(20_000_000, 120) }])
  try {
    const broken = new PassThrough({ highWaterMark: 64_000_000 })
    broken.write(tar.subarray(0, 8_000_000)) // more than a write stream takes at once
    const waiting = extractTarStream(broken, path.join(tmp, 'a'))
    setImmediate(() => broken.destroy(new Error('network reset')))
    await assert.rejects(waiting, /network reset|broke off/)
    const short = new PassThrough({ highWaterMark: 64_000_000 })
    short.end(tar.subarray(0, 8_000_000))
    await assert.rejects(extractTarStream(short, path.join(tmp, 'b')), /middle of a file/)
    const two = makeTarBuffer([{ name: 'live/serve/live/episode-answers.jsonl', data: 'x\n' }, { name: 'work-menus.jsonl', data: 'y\n' }])
    const between = new PassThrough()
    between.end(two.subarray(0, 1024))
    await assert.rejects(extractTarStream(between, path.join(tmp, 'd')), /has no end/)
    const whole = new PassThrough({ highWaterMark: 64_000_000 })
    whole.end(tar)
    assert.deepEqual(await extractTarStream(whole, path.join(tmp, 'c')), ['live/serve/live/episode-answers.jsonl'])
    assert.equal(fs.statSync(path.join(tmp, 'c/live/serve/live/episode-answers.jsonl')).size, 20_000_000)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('the delta for phones comes in bounded batches and loses nothing between them', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-delta-'))
  const app = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: tmp, seedDir: path.join(tmp, 'seed'), seedUrl: '', sourcesUrl: 'off', feedUrls: '', refreshMinutes: 0, deltaMaxBytes: 3000, log: () => {} })
  for (let ep = 1; ep <= 30; ep++) {
    app.writeCached(5, ep, ep === 1 ? { pad: 'x'.repeat(9000) } : { sections: { recommended: [{ title: '字'.repeat(300) }] } }) // the first one is no list, and the limit counts bytes
    const at = new Date(1_700_000_000_000 + (ep < 4 ? ep * 1000 : 9000)) // most at the same moment, as after a restore
    fs.utimesSync(path.join(tmp, 'anilist/5', `${ep}.rank.json.gz`), at, at)
  }
  const { port } = await app.start()
  try {
    const got = []
    let since = 0
    let asked = 0
    for (let more = true; more; asked++) {
      const lines = (await (await fetch(`http://127.0.0.1:${port}/sync/delta.ndjson?since=${since}`)).text()).trim().split('\n').map((l) => JSON.parse(l))
      const done = lines.pop()
      assert.ok(lines.length <= 4, `a batch is bounded: ${lines.length}`)
      got.push(...lines.map((l) => l.ep))
      since = done.nextSince
      more = done.hasMore
      assert.ok(asked < 30, 'it gets on')
    }
    assert.deepEqual(got, Array.from({ length: 29 }, (_, i) => i + 2))
    const few = (await (await fetch(`http://127.0.0.1:${port}/sync/delta.ndjson?since=1700000008000&limit=2`)).text()).trim().split('\n')
    assert.equal(few.length, 3, 'the limit holds within one moment')
    // One of the first batch is written again before the second: the others of that moment still come
    const first = few.map((l) => JSON.parse(l))
    const seen = first.slice(0, 2).map((l) => l.ep)
    app.writeCached(5, seen[0], { sections: { recommended: [{ title: 'newer' }] } })
    await new Promise((resolve) => setTimeout(resolve, 80))
    for (let at = first[2].nextSince, more = true; more;) {
      const lines = (await (await fetch(`http://127.0.0.1:${port}/sync/delta.ndjson?since=${at}&limit=2`)).text()).trim().split('\n').map((l) => JSON.parse(l))
      const done = lines.pop()
      seen.push(...lines.map((l) => l.ep))
      at = done.nextSince
      more = done.hasMore
    }
    assert.deepEqual([...new Set(seen)].sort((a, b) => a - b), Array.from({ length: 27 }, (_, i) => i + 4))
    assert.ok(asked > 1)
  } finally {
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('files on one step of the delta come together, over the limit too', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-delta-'))
  const app = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: tmp, seedDir: path.join(tmp, 'seed'), seedUrl: '', sourcesUrl: 'off', feedUrls: '', refreshMinutes: 0, log: () => {} })
  const at = new Date(1_700_000_000_000)
  for (const [id, ep] of [[1, 32], [2, 1], [3, 5]]) { // the first two share a step: 1 * 31 + 32 = 2 * 31 + 1
    app.writeCached(id, ep, { sections: { recommended: [{ title: `${id}` }] } })
    fs.utimesSync(path.join(tmp, 'anilist', String(id), `${ep}.rank.json.gz`), at, at)
  }
  const { port } = await app.start()
  try {
    const seen = []
    for (let since = 0, more = true; more && seen.length < 5;) {
      const lines = (await (await fetch(`http://127.0.0.1:${port}/sync/delta.ndjson?since=${since}&limit=1`)).text()).trim().split('\n').map((l) => JSON.parse(l))
      seen.push(lines.filter((l) => l.type === 'ep').map((l) => `${l.id}:${l.ep}`))
      const done = lines.at(-1)
      since = done.nextSince
      more = done.hasMore
    }
    assert.deepEqual(seen, [['1:32', '2:1'], ['3:5']])
  } finally {
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('the delta leaves the last moments for the next request, and sees every later write', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-moment-'))
  let clock = 1_700_000_009_000
  const app = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: tmp, seedDir: path.join(tmp, 'seed'), seedUrl: '', sourcesUrl: 'off', feedUrls: '', refreshMinutes: 0, now: () => clock, log: () => {} })
  const put = (id, ms) => { app.writeCached(id, 1, { sections: {} }); fs.utimesSync(path.join(tmp, `anilist/${id}/1.rank.json.gz`), ms / 1000, ms / 1000); fs.utimesSync(path.join(tmp, `anilist/${id}`), ms / 1000, ms / 1000) }
  put(100, clock - 3)
  const { port } = await app.start()
  const ask = async (since) => { const l = (await (await fetch(`http://127.0.0.1:${port}/sync/delta.ndjson?since=${since}`)).text()).trim().split('\n').map((x) => JSON.parse(x)); return [l.slice(0, -1).map((x) => x.id), l.at(-1).nextSince] }
  try {
    const [none, since] = await ask(0)
    assert.deepEqual(none, [])
    put(5, clock - 3)
    clock += 10_000
    const [both, next] = await ask(since)
    assert.deepEqual(both.sort(), [100, 5])
    await ask(next)
    put(100, clock - 100)
    assert.deepEqual((await ask(next))[0], [100], 'a folder read before is read again after a write')
  } finally {
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('a folder that changed a moment ago is not remembered: the clock of a disk has ticks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-tick-'))
  const clock = 1_700_000_009_000
  const app = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: tmp, seedDir: path.join(tmp, 'seed'), seedUrl: '', sourcesUrl: 'off', feedUrls: '', refreshMinutes: 0, now: () => clock, log: () => {} })
  const put = (ep) => { app.writeCached(1, ep, { sections: {} }); for (const f of [`anilist/1/${ep}.rank.json.gz`, 'anilist/1']) fs.utimesSync(path.join(tmp, f), (clock - 1000) / 1000, (clock - 1000) / 1000) }
  put(1)
  const { port } = await app.start()
  const ask = async () => (await (await fetch(`http://127.0.0.1:${port}/sync/delta.ndjson?since=0`)).text()).trim().split('\n').map((x) => JSON.parse(x)).filter((x) => x.ep).map((x) => x.ep)
  assert.deepEqual(await ask(), [1])
  put(2) // in the same tick: the folder looks as before
  assert.deepEqual((await ask()).sort(), [1, 2])
  await app.stop()
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('a newer seed is found by itself: soon after the start, and then again and again', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-daily-'))
  let version = 'a'
  const archive = () => zlib.zstdCompressSync(makeTarBuffer([{ name: 'live/serve/live/episode-answers.jsonl', data: JSON.stringify({ anilistId: 1, episode: 1, rows: [{ btih: HEX(version), name: `[${version}] Show - 01`, seeders: 3 }] }) + '\n' }]))
  const fetchImpl = async (u) => /seed\.json/.test(String(u)) ? new Response(JSON.stringify({ sha256: crypto.createHash('sha256').update(archive()).digest('hex') })) : new Response(archive())
  await importSeed({ seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: 'https://seed.example.test/seed.json', seedDir: path.join(tmp, 's'), fetchImpl, log: () => {} })
  for (const [first, hours, next] of [[20, 24, 'b'], [3600_000, 0.05 / 3600, 'c']]) { // the first check, then the regular one
    version = next
    const app = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: path.join(tmp, 'd'), seedDir: path.join(tmp, 's'), seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: 'https://seed.example.test/seed.json', seedFirstCheckMs: first, seedCheckHours: hours, sourcesUrl: 'off', feedUrls: '', refreshMinutes: 0, fetch: fetchImpl, log: () => {} })
    await app.start()
    let got = null
    for (let i = 0; i < 200 && got !== next; i++) { await new Promise((resolve) => setTimeout(resolve, 25)); const seen = await app.readCached(1, 1); got = seen && JSON.parse(seen.json).sections.recommended[0]?.hash?.[0] }
    await app.stop()
    assert.equal(got, next)
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('a server stopped while a seed comes in opens nothing again', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-seed-stop-'))
  const answers = path.join(tmp, 's/live/serve/live/episode-answers.jsonl')
  fs.mkdirSync(path.dirname(answers), { recursive: true })
  fs.writeFileSync(answers, [1, 2].map((episode) => JSON.stringify({ anilistId: 1, episode, rows: [{ btih: HEX(String(episode)), name: `[G] Show - 0${episode}`, seeders: 3 }] }) + '\n').join(''))
  const idx = await buildAnswersIndex(answers, path.join(tmp, 's/answers.idx.json'))
  fs.writeFileSync(path.join(tmp, 's/seed-meta.json'), JSON.stringify({ sha256: 'x', ...idx }))
  let fail
  const app = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: path.join(tmp, 'c'), seedDir: path.join(tmp, 's'), seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: 'https://seed.example.test/seed.json',
    sourcesUrl: 'off', feedUrls: '', refreshMinutes: 0, log: () => {}, fetch: (u) => String(u).endsWith('.zst') ? new Promise((resolve, reject) => { fail = reject }) : Promise.resolve(new Response(JSON.stringify({ sha256: 'y' }), { status: 200 })) })
  assert.ok(await app.readCached(1, 1))
  const refresh = app.refreshSeed()
  for (let i = 0; i < 100 && !fail; i++) await new Promise((resolve) => setTimeout(resolve, 20))
  await app.stop()
  fail(new Error('aborted'))
  await refresh
  assert.equal(await app.readCached(1, 2), null)
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('a server stopped before a good seed is there does not open it', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-seed-late-'))
  const buf = zlib.zstdCompressSync(makeTarBuffer([{ name: 'live/serve/live/episode-answers.jsonl', data: JSON.stringify({ anilistId: 1, episode: 1, rows: [{ btih: HEX('a'), name: '[G] Show - 01', seeders: 3 }] }) + '\n' }]))
  let give
  const app = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: path.join(tmp, 'c'), seedDir: path.join(tmp, 's'), seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: '',
    sourcesUrl: 'off', feedUrls: '', refreshMinutes: 0, log: () => {}, fetch: () => new Promise((resolve) => { give = () => resolve(new Response(buf, { status: 200 })) }) })
  const refresh = app.refreshSeed()
  for (let i = 0; i < 100 && !give; i++) await new Promise((resolve) => setTimeout(resolve, 20))
  await app.stop()
  give()
  assert.equal(await refresh, false)
  assert.equal(await app.readCached(1, 1), null)
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('a first seed that cannot be had is asked for again soon, and a long check interval is no flood', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-seed-retry-'))
  let asked = 0
  const app = createLocalIndexServer({ host: '127.0.0.1', port: 0, dataDir: path.join(tmp, 'c'), seedDir: path.join(tmp, 's'), seedUrl: 'https://seed.example.test/seed.tar.zst', seedMetaUrl: 'https://seed.example.test/seed.json',
    seedCheckHours: 720, seedRetryMs: 150, sourcesUrl: 'off', feedUrls: '', refreshMinutes: 0, log: () => {}, fetch: async (u) => { if (String(u).endsWith('.zst')) asked++; return new Response('', { status: 503 }) } })
  await app.start()
  try {
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.ok(asked >= 2 && asked <= 4, `${asked} attempts in 0.7 s: after 0.15 s, 0.3 s, 0.6 s`)
  } finally {
    await app.stop()
  }
  const then = asked
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(asked, then, 'a stopped server asks no more')
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('GET /releases/{btih} resolves seeded work menus, seeded episodes, live cached episodes, and 404s unknown hashes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-btih-lookup-'))
  const workHash = HEX('1')
  const epHash = HEX('2')
  const liveHash = HEX('3')
  const missHash = HEX('9')

  const workMenusLine = JSON.stringify({
    anilistId: 16498,
    episodes: 25,
    sections: {
      recommended: [{
        btih: workHash,
        name: '[ZeroBuild] Attack on Titan Season 1 (BD 1080p HEVC)',
        displayName: 'Attack on Titan Season 1',
        group: 'ZeroBuild',
        isBatch: true,
        episodesCovered: 25,
        size: 107700108828,
        nyaa: 1840030,
        seadex: true,
        terms: [{ text: '1080p', kind: 'resolution' }]
      }]
    }
  })
  const epLine = JSON.stringify({
    anilistId: 154587,
    episode: 5,
    rows: [{
      btih: epHash,
      name: '[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCDEF12].mkv',
      displayName: 'Sousou no Frieren - 05',
      group: 'SubsPlease',
      isBatch: false,
      episodesCovered: 1,
      size: 1450000000,
      nyaa: 1730001
    }]
  })
  const tarBuf = zlib.zstdCompressSync(makeTarBuffer([
    { name: 'work-menus.jsonl', data: workMenusLine + '\n' },
    { name: 'live/serve/live/episode-answers.jsonl', data: epLine + '\n' }
  ]))
  const sha = crypto.createHash('sha256').update(tarBuf).digest('hex')
  const fetchImpl = async (u) => /seed\.json/.test(String(u))
    ? new Response(JSON.stringify({ sha256: sha }), { status: 200 })
    : new Response(tarBuf, { status: 200 })

  const seedDir = path.join(tmp, 'seed')
  const imported = await importSeed({
    seedUrl: 'https://seed.example.test/seed.tar.zst',
    seedMetaUrl: 'https://seed.example.test/seed.json',
    seedDir,
    fetchImpl,
    log: () => {}
  })
  assert.equal(imported.hashesIndexed, 2)

  const app = createLocalIndexServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: path.join(tmp, 'cache'),
    seedDir,
    seedUrl: '',
    sourcesUrl: 'off',
    feedUrls: '',
    refreshMinutes: 0,
    log: () => {}
  })
  const { port } = await app.start()
  const base = `http://127.0.0.1:${port}`
  try {
    // 1. Work-menu batch hit
    const r1 = await fetch(`${base}/releases/${workHash.toUpperCase()}`)
    assert.equal(r1.status, 200)
    const b1 = await r1.json()
    assert.equal(b1.btih, workHash)
    assert.equal(b1.anilistId, 16498)
    assert.equal(b1.isBatch, true)
    assert.equal(b1.episodesCovered, 25)
    assert.equal(b1.group, 'ZeroBuild')
    assert.equal(b1.displayName, 'Attack on Titan Season 1')
    assert.equal(b1.resolution, '1080p')
    assert.equal(b1.seadex, true)

    // 2. Single-episode seed hit
    const r2 = await fetch(`${base}/releases/${epHash}`)
    assert.equal(r2.status, 200)
    const b2 = await r2.json()
    assert.equal(b2.btih, epHash)
    assert.equal(b2.anilistId, 154587)
    assert.equal(b2.episode, 5)
    assert.equal(b2.isBatch, false)
    assert.equal(b2.group, 'SubsPlease')
    assert.equal(b2.displayName, 'Sousou no Frieren - 05')
    assert.equal(b2.resolution, '1080p')

    // 3. Live cached release hit (added after seed)
    app.writeCached(200001, 12, {
      sections: {
        recommended: [{
          hash: liveHash,
          title: '[Erai-raws] Live Airing Show - 12 [1080p].mkv',
          displayName: 'Live Airing Show - 12',
          group: 'Erai-raws',
          size: 900000000
        }]
      }
    })
    const r3 = await fetch(`${base}/releases/${liveHash}`)
    assert.equal(r3.status, 200)
    const b3 = await r3.json()
    assert.equal(b3.anilistId, 200001)
    assert.equal(b3.episode, 12)
    assert.equal(b3.group, 'Erai-raws')
    assert.equal(b3.source, 'cache')

    // 4. Unknown hash -> 404
    const r4 = await fetch(`${base}/releases/${missHash}`)
    assert.equal(r4.status, 404)

    // 5. /site.json advertises release endpoint
    const site = await (await fetch(`${base}/site.json`)).json()
    assert.equal(site.endpoints.release, '/releases/{btih}')
  } finally {
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

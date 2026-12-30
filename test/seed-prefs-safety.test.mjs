import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalIndexServer } from '../server/local-index.mjs'
import { buildAnswersIndex, buildWorkMenusIndex } from '../server/seed-store.mjs'
import { applyViewerPrefs } from '../server/apply-prefs.mjs'
import { anitomyPure } from '../src/parse-title.js'
import { matchCandidatesLocally } from '../sources/release-index.js'

globalThis.__shiruAnitomyscript = anitomyPure

const HEX = (c) => c.repeat(40)

test('ep > 1 single-answer seed without batch menu triggers live lookup, while ep 1 and batched ep > 1 serve from seed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-thin-ep2-'))
  const seedDir = path.join(tmp, 'seed')
  const ansPath = path.join(seedDir, 'live', 'serve', 'live', 'episode-answers.jsonl')
  const menusPath = path.join(seedDir, 'work-menus.jsonl')
  fs.mkdirSync(path.dirname(ansPath), { recursive: true })

  // Ongoing show 206949: work-menu has ep-1 singles + foreign batch only (no recommended batch)
  const hEp1A = HEX('1')
  const hEp1B = HEX('2')
  const hEp2Seed = HEX('3')
  const hBatched = HEX('4')
  const hForeignBatch = HEX('5')

  const ansLines = [
    JSON.stringify({
      at: '2026-12-20T00:00:00.000Z',
      anilistId: 206949,
      episode: 1,
      rows: [{ btih: hEp1A, name: '[Erai-raws] Kyouran Reijou Nia Liston - 01 [1080p].mkv', size: 950_000_000, seeders: 100, trusted: true }]
    }),
    JSON.stringify({
      at: '2026-12-20T00:00:00.000Z',
      anilistId: 206949,
      episode: 2,
      rows: [{ btih: hEp2Seed, name: '[Erai-raws] Kyouran Reijou Nia Liston - 02 [1080p].mkv', size: 950_000_000, seeders: 120, trusted: true }]
    }),
    // Completed batched show 300001
    JSON.stringify({
      at: '2026-12-20T00:00:00.000Z',
      anilistId: 300001,
      episode: 2,
      rows: [{ btih: hBatched, name: '[Judas] Batched Show (01-12) [1080p][Batch]', size: 4_800_000_000, seeders: 80, trusted: true, isBatch: true, episodesCovered: 12 }]
    })
  ].join('\n') + '\n'
  fs.writeFileSync(ansPath, ansLines)

  const menuLines = [
    JSON.stringify({
      anilistId: 206949,
      episodes: 25,
      isAdult: false,
      sections: {
        recommended: [
          { btih: hEp1A, name: '[Erai-raws] Kyouran Reijou Nia Liston - 01 [1080p].mkv', isBatch: false, episodeNumber: 1, seeders: 100, trusted: true },
          { btih: hEp1B, name: '[SubsPlease] Kyouran Reijou Nia Liston - 01 (1080p).mkv', isBatch: false, episodeNumber: 1, seeders: 400, trusted: true }
        ],
        foreign: [
          { btih: hForeignBatch, name: 'Nia Liston [1-12] [RUS] [1080p]', isBatch: true, episodeRange: [1, 12], seeders: 3 }
        ]
      }
    }),
    JSON.stringify({
      anilistId: 300001,
      episodes: 12,
      isAdult: false,
      sections: {
        recommended: [
          { btih: hBatched, name: '[Judas] Batched Show (01-12) [1080p][Batch]', isBatch: true, episodeRange: [1, 12], episodesCovered: 12, seeders: 80, trusted: true }
        ]
      }
    })
  ].join('\n') + '\n'
  fs.writeFileSync(menusPath, menuLines)
  await buildAnswersIndex(ansPath, path.join(seedDir, 'answers.idx.json'))
  await buildWorkMenusIndex(menusPath, path.join(seedDir, 'work-menus.idx.json'))

  const hLiveSp = HEX('a')
  const hLiveErai = HEX('b')
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <item>
      <title>[SubsPlease] Kyouran Reijou Nia Liston - 02 (1080p) [69FFB377].mkv</title>
      <pubDate>Tue, 13 Oct 2026 12:30:00 +0000</pubDate>
      <torznab:attr name="infohash" value="${hLiveSp}" />
      <torznab:attr name="size" value="1400000000" />
      <torznab:attr name="seeders" value="532" />
      <torznab:attr name="trusted" value="yes" />
    </item>
    <item>
      <title>[Erai-raws] Kyouran Reijou Nia Liston - 02 [1080p HIDIVE WEB-DL AVC AAC][309E4DAC].mkv</title>
      <pubDate>Tue, 13 Oct 2026 12:57:20 +0000</pubDate>
      <torznab:attr name="infohash" value="${hLiveErai}" />
      <torznab:attr name="size" value="985137152" />
      <torznab:attr name="seeders" value="218" />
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
    dataDir: path.join(tmp, 'cache'),
    seedDir,
    seedUrl: '',
    sourcesUrl: '',
    feedUrls: 'https://feed.example.test/api?q={query}',
    refreshMinutes: 0,
    useAnizip: false,
    seederRefreshEnabled: false,
    log: () => {},
    resolveMedia: async (id) => ({
      id,
      episodes: 25,
      format: 'TV',
      status: 'RELEASING',
      title: { romaji: 'Kyouran Reijou Nia Liston', english: 'Nia Liston: The Merciless Maiden', userPreferred: 'Kyouran Reijou Nia Liston' },
      synonyms: [],
      relations: { edges: [] }
    })
  })

  const { port } = await app.start()
  const base = `http://127.0.0.1:${port}`
  try {
    // 1. Ep 1 of 206949 has full menu in work-menus.jsonl -> instant seed hit, 0 feed calls
    const ep1Res = await origFetch(`${base}/rank`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anilistId: 206949, episode: 1 })
    })
    assert.equal(ep1Res.status, 200)
    assert.equal(ep1Res.headers.get('x-local-cache'), 'seed')
    const ep1Body = await ep1Res.json()
    assert.equal(ep1Body.sections.recommended.length, 2)
    assert.equal(feedCalls, 0)

    // 2. Ep 2 of completed batched show 300001 -> instant seed hit, 0 feed calls
    const batRes = await origFetch(`${base}/rank`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anilistId: 300001, episode: 2 })
    })
    assert.equal(batRes.status, 200)
    assert.equal(batRes.headers.get('x-local-cache'), 'seed')
    assert.equal(feedCalls, 0)

    // 3. Ep 2 of ongoing/unbatched 206949 -> thin 1-row seed triggers live lookup and returns BOTH SubsPlease and Erai-raws
    const ep2Res = await origFetch(`${base}/rank`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anilistId: 206949, episode: 2 })
    })
    assert.equal(ep2Res.status, 200)
    const ep2Body = await ep2Res.json()
    assert.ok(feedCalls > 0, 'ep 2 single-answer seed triggered live feed search')
    assert.equal(ep2Body.sections.recommended.length, 2, 'live lookup returned both SubsPlease and Erai-raws')
    const hashes = new Set(ep2Body.sections.recommended.map((r) => r.hash))
    assert.ok(hashes.has(hLiveSp) && hashes.has(hLiveErai))
    assert.equal(ep2Body.seedSingleOnly, undefined, 'internal flag never leaks in response')
  } finally {
    globalThis.fetch = origFetch
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('local-matcher screens dangerous executable filenames out of recommended and marks dangerousFiles', async () => {
  const media = {
    id: 154587,
    episodes: 28,
    format: 'TV',
    status: 'FINISHED',
    title: { romaji: 'Sousou no Frieren', english: "Frieren: Beyond Journey's End", userPreferred: 'Sousou no Frieren' },
    synonyms: [],
    relations: { edges: [] }
  }
  const candidates = [
    {
      title: '[SubsPlease] Sousou no Frieren - 01 (1080p) [11111111].mkv.exe',
      infoHash: HEX('d'),
      size: 1_200_000_000,
      seeders: 500,
      trusted: true,
      host: 'nyaa',
      category: '1_2',
      pubDate: 'Fri, 29 Sep 2023 14:00:00 +0000'
    },
    {
      title: '[Erai-raws] Sousou no Frieren - 01 [1080p].mkv',
      infoHash: HEX('c'),
      size: 1_100_000_000,
      seeders: 80,
      trusted: true,
      host: 'nyaa',
      category: '1_2',
      pubDate: 'Fri, 29 Sep 2023 14:05:00 +0000'
    }
  ]

  const ranked = await matchCandidatesLocally(
    { anilistId: 154587, episode: 1, media, resolution: '1080' },
    candidates,
    { useAnizip: false, verifyViewFiles: false }
  )
  assert.equal(ranked.sections.recommended.length, 1)
  assert.equal(ranked.sections.recommended[0].hash, HEX('c'))
  assert.deepEqual(ranked.sections.recommended[0].dangerousFiles, [])
  const unsafe = ranked.sections.possible.find((r) => r.hash === HEX('d'))
  assert.ok(unsafe, 'disguised .mkv.exe moved to possible')
  assert.equal(unsafe.possibleReason, 'unsafe_torrent')
  assert.ok(unsafe.dangerousFiles.length > 0)
})

test('applyViewerPrefs honors resolution, blacklist, trustedGroups, untrustedDownloads, allowRemake, groups ladder, preferDubs, language, adult, and lastUsed', () => {
  const basePayload = {
    anilistId: 100,
    episode: 2,
    sections: {
      recommended: [
        { key: '1', hash: HEX('1'), title: '[SubsPlease] Show - 02 (1080p).mkv', group: 'SubsPlease', trusted: true, seeders: 200, size: 1_400_000_000, terms: [{ text: '1080p', kind: 'resolution' }], labels: [{ text: 'Best', cls: 'chip-good' }] },
        { key: '2', hash: HEX('2'), title: '[Judas] Show - 02 [1080p HEVC].mkv', group: 'Judas', trusted: false, remake: true, seeders: 150, size: 280_000_000, terms: [{ text: '1080p', kind: 'resolution' }], labels: [] },
        { key: '3', hash: HEX('3'), title: '[ToonsHub] Show - 02 (720p Dual-Audio).mkv', group: 'ToonsHub', trusted: false, dub: true, seeders: 90, size: 420_000_000, terms: [{ text: '720p', kind: 'resolution' }, { text: 'Dual Audio' }], labels: [] },
        { key: '4', hash: HEX('4'), title: '[BadGrp] Show - 02 (1080p).mkv', group: 'BadGrp', trusted: true, seeders: 50, size: 900_000_000, terms: [{ text: '1080p', kind: 'resolution' }], labels: [] },
        { key: '5', hash: HEX('5'), title: '[AdultGrp] Show - 02 (1080p).mkv', group: 'AdultGrp', trusted: true, adult: true, seeders: 40, size: 900_000_000, terms: [{ text: '1080p', kind: 'resolution' }], labels: [] }
      ],
      unconfirmed: [],
      usenet: [],
      external: [],
      private: [],
      foreign: [
        { key: '6', hash: HEX('6'), title: '[PolSub] Show - 02 [1080p][PL].mkv', group: 'PolSub', trusted: false, seeders: 25, size: 800_000_000, language: { foreign: true, label: 'Polish' }, terms: [{ text: '1080p', kind: 'resolution' }], labels: [] }
      ],
      possible: [],
      unseeded: [],
      raw: []
    }
  }

  // Blacklist + hide adult + disallow remakes + untrusted never + trustedGroups
  const r1 = applyViewerPrefs(basePayload, {
    adult: 'none',
    blacklist: ['BadGrp'],
    allowRemake: false,
    trustedGroups: ['ToonsHub'],
    untrustedDownloads: 'never',
    resolution: '720',
    preferDubs: true
  })
  const rec1 = r1.sections.recommended.map((r) => r.group)
  assert.deepEqual(rec1, ['ToonsHub', 'SubsPlease'], '720p + trustedGroups + preferDubs promotes ToonsHub; BadGrp/AdultGrp/remake filtered')
  assert.equal(r1.sections.recommended[0].cardType, 'best')
  assert.equal(r1.resolution.wanted, '720')
  assert.equal(r1.resolution.matched, 1)
  assert.equal(r1.resolution.relaxed, true)

  // Subtitle language promotion from foreign
  const r2 = applyViewerPrefs(basePayload, {
    subtitleLanguage: 'pol',
    untrustedDownloads: 'allow'
  })
  assert.equal(r2.sections.recommended[0].group, 'PolSub', 'Polish subtitle preference promotes Polish foreign release to top')
  assert.equal(r2.sections.foreign.length, 0)

  // Last used + groups ladder
  const r3 = applyViewerPrefs(basePayload, {
    groups: ['Judas', 'SubsPlease'],
    groupPriority: 'ladder',
    untrustedDownloads: 'allow',
    lastUsed: { group: 'Judas' }
  })
  assert.equal(r3.sections.recommended[0].group, 'Judas')
  assert.equal(r3.sections.recommended[0].crown, 'lastUsed')
  assert.ok(r3.sections.recommended[0].labels.some((l) => l.text === 'Last used'))
})

test('episode-menus.jsonl serves full multi-release ep > 1 seed hits without live lookup', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-epmenu-'))
  const seedDir = path.join(tmp, 'seed')
  const ansPath = path.join(seedDir, 'live', 'serve', 'live', 'episode-answers.jsonl')
  const epMenusPath = path.join(seedDir, 'episode-menus.jsonl')
  fs.mkdirSync(path.dirname(ansPath), { recursive: true })

  const hA = HEX('1')
  const hB = HEX('2')
  const hC = HEX('3')
  fs.writeFileSync(ansPath, JSON.stringify({
    at: '2026-12-20T00:00:00.000Z',
    anilistId: 206949,
    episode: 2,
    rows: [{ btih: hA, name: '[Erai-raws] Kyouran Reijou Nia Liston - 02 [1080p].mkv', size: 950_000_000, seeders: 120, trusted: true }]
  }) + '\n')
  await buildAnswersIndex(ansPath, path.join(seedDir, 'answers.idx.json'))

  const epLine = JSON.stringify({
    anilistId: 206949,
    episode: 2,
    sections: {
      recommended: [
        { btih: hB, name: '[SubsPlease] Kyouran Reijou Nia Liston - 02 (1080p).mkv', size: 1_400_000_000, seeders: 500, trusted: true, group: 'SubsPlease', isBatch: false, episodeNumber: 2 },
        { btih: hC, name: '[Chihiro] Kyouran Reijou Nia Liston - 02 [1080p].mkv', size: 650_000_000, seeders: 60, trusted: true, group: 'Chihiro', isBatch: false, episodeNumber: 2 }
      ]
    }
  }) + '\n'
  fs.writeFileSync(epMenusPath, epLine)
  fs.writeFileSync(path.join(seedDir, 'episode-menus.idx.json'), JSON.stringify({ '206949:2': [0, Buffer.byteLength(epLine) - 1] }))

  let feedCalls = 0
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://feed.example.test/')) { feedCalls++; return new Response('', { status: 500 }) }
    return origFetch(url, init)
  }

  const app = createLocalIndexServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: path.join(tmp, 'cache'),
    seedDir,
    seedUrl: '',
    sourcesUrl: '',
    feedUrls: 'https://feed.example.test/api?q={query}',
    refreshMinutes: 0,
    useAnizip: false,
    seederRefreshEnabled: false,
    log: () => {}
  })
  const { port } = await app.start()
  try {
    const res = await origFetch(`http://127.0.0.1:${port}/rank`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ anilistId: 206949, episode: 2 })
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-local-cache'), 'seed')
    assert.equal(feedCalls, 0, 'served directly from episode-menus seed with 0 live feed calls')
    const body = await res.json()
    assert.equal(body.sections.recommended.length, 3, 'winner + 2 recovered single-ep releases merged')
  } finally {
    globalThis.fetch = origFetch
    await app.stop()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

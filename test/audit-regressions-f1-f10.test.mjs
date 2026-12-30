import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { buildAnswersIndex, buildWorkMenusIndex, openSeedStore } from '../server/seed-store.mjs'
import { applyViewerPrefs } from '../server/apply-prefs.mjs'
import { createLocalIndexServer } from '../server/local-index.mjs'
import extension from '../sources/release-index.js'
import {
  detectGroupLanguage,
  detectReleaseLanguage,
  statedReleaseLanguage
} from '../src/matcher/common/modules/anime/releaseLanguage.js'

test('F1 & P2: seed-store stamps delivery.verdict=verified ONLY on episode-verified non-possible rows and preserves isBatch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-f1-'))
  try {
    const answersPath = path.join(dir, 'live', 'serve', 'live', 'episode-answers.jsonl')
    const workMenusPath = path.join(dir, 'work-menus.jsonl')
    fs.mkdirSync(path.dirname(answersPath), { recursive: true })

    const btihBatch = '1'.repeat(40)
    const btihSingle = '2'.repeat(40)
    const btihMenuFixed = '3'.repeat(40)
    const btihPossible = '4'.repeat(40)
    fs.writeFileSync(workMenusPath, JSON.stringify({
      anilistId: 1001,
      episodes: 12,
      sections: {
        recommended: [
          {
            btih: btihBatch,
            name: '[MTBB] Sample Show (01-12) [BD 1080p]',
            site: 'nyaa',
            seeders: 20,
            size: 12_000_000_000,
            isBatch: true,
            episodesCovered: 12
          },
          {
            btih: btihMenuFixed,
            name: '[Group] Sample Show Fixed Menu Pack (01-12) [1080p]',
            site: 'nyaa',
            seeders: 15,
            size: 10_000_000_000,
            isBatch: true,
            episodesCovered: 12,
            selectedFiles: [{ index: 0, path: 'Sample Show/Sample Show - 01.mkv' }]
          }
        ],
        possible: [
          {
            btih: btihPossible,
            name: '[Other] Unconfirmed Show Pack [1080p]',
            site: 'nyaa',
            seeders: 5,
            isBatch: true,
            possibleReason: 'name_unconfirmed',
            selectedFiles: [{ index: 3, path: 'Other/04.mkv' }]
          }
        ]
      }
    }) + '\n')
    fs.writeFileSync(answersPath, JSON.stringify({
      anilistId: 1001,
      episode: 4,
      rows: [
        {
          btih: btihBatch,
          name: '[MTBB] Sample Show (01-12) [BD 1080p]',
          site: 'nyaa',
          seeders: 20,
          size: 12_000_000_000,
          isBatch: true,
          episodesCovered: 12,
          selectedFiles: [{ index: 3, path: 'Sample Show/Sample Show - 04.mkv' }]
        },
        {
          btih: btihSingle,
          name: '[SubsPlease] Sample Show - 04 (1080p).mkv',
          site: 'nyaa',
          seeders: 50,
          size: 1_400_000_000,
          isBatch: false,
          episodesCovered: 1
        }
      ],
      possible: [
        {
          btih: btihPossible,
          name: '[Other] Unconfirmed Show Pack [1080p]',
          site: 'nyaa',
          seeders: 5,
          isBatch: true,
          possibleReason: 'name_unconfirmed',
          selectedFiles: [{ index: 3, path: 'Other/04.mkv' }]
        }
      ]
    }) + '\n')

    await buildAnswersIndex(answersPath, path.join(dir, 'answers.idx.json'))
    await buildWorkMenusIndex(workMenusPath, path.join(dir, 'work-menus.idx.json'))

    const store = openSeedStore(dir)
    const payload = store.getRankPayload(1001, 4)
    const batchRow = payload.sections.recommended.find((r) => r.hash === btihBatch)
    const singleRow = payload.sections.recommended.find((r) => r.hash === btihSingle)
    const menuFixedRow = payload.sections.recommended.find((r) => r.hash === btihMenuFixed)
    const possibleRow = payload.sections.possible.find((r) => r.hash === btihPossible)
    assert.ok(batchRow && singleRow && menuFixedRow && possibleRow)

    // Episode-4 verified answer gets verdict: 'verified'
    assert.equal(batchRow.isBatch, true)
    assert.equal(batchRow.delivery?.verdict, 'verified')
    assert.deepEqual(batchRow.delivery?.selectedFiles, [{ index: 3, path: 'Sample Show/Sample Show - 04.mkv' }])
    assert.deepEqual(batchRow.delivery?.wantedEpisodes, [4])

    // Single row without selectedFiles has isBatch: false and no delivery
    assert.equal(singleRow.isBatch, false)
    assert.equal(singleRow.delivery, undefined)

    // Work-menu fixed selectedFiles on unrelated episode 4 must NOT get verdict: 'verified'
    assert.equal(menuFixedRow.delivery?.verdict, undefined, 'menu-level selectedFiles on unrelated episode must not be marked verified')

    // Possible row must NEVER get verdict: 'verified'
    assert.equal(possibleRow.delivery?.verdict, undefined, 'possible rows must never be marked verified')
    store.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('F2: applyViewerPrefs recognizes WxH resolutions (1920x1080, _1440x1080, 1280x720, 3840x2160) without false relaxed banners', () => {
  const payload = {
    anilistId: 18753,
    episode: 1,
    sections: {
      recommended: [
        {
          key: 'torrent:' + 'a'.repeat(40),
          hash: 'a'.repeat(40),
          kind: 'torrent',
          title: '[Beatrice-Raws] Yahari Ore no Seishun Love Come wa Machigatteiru. OVA [BDRip 1920x1080 HEVC TrueHD]',
          seeders: 30,
          terms: [{ text: '1920x1080', kind: 'resolution' }]
        },
        {
          key: 'torrent:' + 'b'.repeat(40),
          hash: 'b'.repeat(40),
          kind: 'torrent',
          title: '[VCB-Studio] Sample [Ma10p_1440x1080]',
          seeders: 15,
          terms: []
        }
      ],
      foreign: [],
      possible: [],
      unseeded: [],
      usenet: [],
      external: []
    },
    resolution: { wanted: '1080', matched: 0, relaxed: true }
  }

  const out1080 = applyViewerPrefs(payload, { resolution: '1080' })
  assert.equal(out1080.resolution.wanted, '1080')
  assert.equal(out1080.resolution.matched, 2)
  assert.equal(out1080.resolution.relaxed, false)

  const hd720Payload = {
    ...payload,
    sections: {
      ...payload.sections,
      recommended: [{
        key: 'torrent:' + 'c'.repeat(40),
        hash: 'c'.repeat(40),
        kind: 'torrent',
        title: '[Group] Show [BDRip 1280x720 x264]',
        seeders: 12,
        terms: []
      }]
    }
  }
  const out720 = applyViewerPrefs(hd720Payload, { resolution: '720' })
  assert.equal(out720.resolution.matched, 1)
  assert.equal(out720.resolution.relaxed, false)
})

test('F5 & P1 #1 (synced shiru-extensions releaseLanguage.js): English markers, Spanish "en" negatives, [NO EN SUBS], and group FPs', () => {
  const shouldBeEnglish = [
    'A.New.Dawn.2026.1080p.VOSTFR.{SUB.EN.JAP}.BluRay.DDP5.1.x264-Kitsune',
    '[ToonsHub] PSYREN S01E01 1080p WEB-DL (PSYЯEN, Multi-Subs)',
    '[Group] Lucky Star [VOSTA] [1080p]',
    '[Group] Show - 01 [VOSTENG] [1080p]',
    'Lost in Starlight (2025) 1080p NF WEB-DL {MULTI.SUBS}',
    'Tokyo Godfathers (2003) 1080p BluRay {EN.ESP.SUBS}',
    '[Group] Jujutsu Kaisen [JP-EN] [1080p]',
    '[Group] Show [CHT_CHS_JA_EN] [1080p]',
    '[Group] Show [VF.EN.BD-Remux] [1080p]',
    '[Group] Show VOST-FR-EN [1080p]',
    '[Group] Show MULTi (EN ID MS TH ZH-S/CHS ZH-T/CHT) [1080p]',
    '[Group] Show (with EN, DE dubs and EN, FR, DE subs)',
    '[Group] Show [M-SUB] [1080p]',
    '[Group] Show - 01 [1080p] [EN subs]',
    '[Group] Show - 01 enSub [1080p]',
    '[Group] Show - 01 [ENsub] [1080p]',
    '[MeruMeruSubs] Rockman Irregular Hunter X - The Day of Sigma v2 [Dual-Audio] [En-Fr Sub]',
    '[Thunder] No Game No Life 01 - 06 [720p] [En Sub]',
    '[Zero-Raws] Kanon - 06-10 (BD 1920x1080 H.264 5.1+2ch[En+Jp subs])',
    '[AMF & LAV] Kampfer _01_ [LT-Jp audio] [LT-En subs] mkv',
    '[Free-Arab-FS]_Midori_no_Hibi_EP_02_v4_(ar-en_sub)_dvdrip_10bit',
    '[LoliHouse] Show - 01 [1080p][简繁英内封字幕]',
    '[LoliHouse] Show - 01 [1080p][英语内封字幕]',
    '[LoliHouse] Tensei Shitara Slime Datta Ken - 39 [WebRip 1080p][简繁英内封]',
    '[LoliHouse] Mobile Suit Gundam SEED [01-50][BDRip][原盘英字内封][Fin]',
    '[DBD-Raws][Throne of Elves][1080P][BDRip][中英德内封][MKV]',
    '[Group] Show - 01 [中英外挂]'
  ]
  for (const title of shouldBeEnglish) {
    assert.equal(detectReleaseLanguage(title), null, `detectReleaseLanguage(${title})`)
    assert.equal(statedReleaseLanguage(title, { category: '1_2' }), null, `statedReleaseLanguage 1_2(${title})`)
  }

  // Round 3 CJK negatives: audio-only [日英双语] beside Chinese subs and titles containing 英国 MUST stay Chinese!
  assert.equal(detectReleaseLanguage('[DBD-Raws] Show [1080P][日英双语][简繁外挂]'), 'zh')
  assert.equal(statedReleaseLanguage('[DBD-Raws] Show [1080P][日英双语][简繁外挂]', { category: '1_2' }), 'zh')
  assert.equal(detectReleaseLanguage('[LoliHouse] 英国恋物语艾玛 - 01 [1080p][简繁内封]'), 'zh')
  assert.equal(statedReleaseLanguage('[LoliHouse] 英国恋物语艾玛 - 01 [1080p][简繁内封]', { category: '1_2' }), 'zh')

  // Round 2 Blocker #1: French-only ADN Multi Subs MUST remain French in BOTH detectors!
  const adnOnePiece = 'One Piece EP1173 1080p SUBFRENCH 720p ADN WEB-DL (VOSTFR, Multi Subs)'
  assert.equal(detectReleaseLanguage(adnOnePiece), 'fr')
  assert.equal(statedReleaseLanguage(adnOnePiece, { category: '1_2' }), 'fr')

  // P1 #1 & Round 2 Blocker #2 negative cases: Spanish "Subs en español", "Sub en castellano", "[SUBS-EN-ESPAÑOL]", "[NO EN SUBS]" must stay foreign!
  assert.equal(detectReleaseLanguage('[KKF] Toradora! 18-19 [1280x720] Subs en español'), 'es')
  assert.equal(statedReleaseLanguage('[KKF] Toradora! 18-19 [1280x720] Subs en español', { category: '1_2' }), 'es')
  assert.equal(detectReleaseLanguage('[Group] Show - 01 Sub en castellano [720p]'), 'es')
  assert.equal(statedReleaseLanguage('[Group] Show - 01 Sub en castellano [720p]', { category: '1_2' }), 'es')
  assert.equal(detectReleaseLanguage('[Group] Show - 01 Subs EN Español [720p]'), 'es')
  assert.equal(statedReleaseLanguage('[Group] Show - 01 Subs EN Español [720p]', { category: '1_2' }), 'es')
  assert.equal(detectReleaseLanguage('[Group] Show - 01 [SUBS-EN-ESPAÑOL]'), 'es')
  assert.equal(statedReleaseLanguage('[Group] Show - 01 [SUBS-EN-ESPAÑOL]', { category: '1_2' }), 'es')
  assert.equal(statedReleaseLanguage('[Group] SHOW - 01 SUBS EN ESPAÑOL [1080p]', { category: '1_2' }), 'es')
  assert.equal(detectReleaseLanguage('[Group] Show - 01 [NO EN SUBS] [VOSTFR]'), 'fr')
  assert.equal(statedReleaseLanguage('[Group] Show - 01 [NO EN SUBS] [VOSTFR]', { category: '1_2' }), 'fr')
  assert.equal(statedReleaseLanguage('[Group] Show - 01 (Without English Subs) [Sub ITA]', { category: '1_2' }), 'it')

  // Group-name false positives fixed
  assert.equal(detectGroupLanguage('[Aventurierii Spaţiului] Show - 01 [1080p]'), null)
  assert.equal(detectGroupLanguage('[De.us] Show - 01 [1080p]'), null)
  assert.equal(detectGroupLanguage('[WPP_De_Puku] Show - 01 [1080p]'), null)
  assert.equal(detectGroupLanguage('[SpA&Zsp] Show - 01 [1080p]'), null)

  // True foreign rows stay foreign
  assert.equal(statedReleaseLanguage('Beauty Water (2020) iNTERNAL VOSTFR 1080p BluRay', { category: '1_2' }), 'fr')
  assert.equal(statedReleaseLanguage('Cutey Honey Flash - Complete Series (Dual Audio - Jpn,Ger)', { category: '1_2' }), 'de')
  assert.equal(detectReleaseLanguage('[Group] Show - 01 [Субтитры]'), 'ru')
})

test('F6: local-index + bundled fastFormatPrebaked attaches possible badge object on pre-baked possible rows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-f6-'))
  let app = null
  try {
    const seedDir = path.join(dir, 'seed')
    const dataDir = path.join(dir, 'data')
    const answersPath = path.join(seedDir, 'live', 'serve', 'live', 'episode-answers.jsonl')
    const workMenusPath = path.join(seedDir, 'work-menus.jsonl')
    fs.mkdirSync(path.dirname(answersPath), { recursive: true })

    fs.writeFileSync(workMenusPath, JSON.stringify({
      anilistId: 186181,
      sections: {
        recommended: [],
        external: [{
          kind: 'external',
          name: 'Sample [Archive.org]',
          displayName: 'Sample [Archive.org]',
          site: 'archive_org',
          externalUrl: 'https://archive.org/download/x/1.mkv',
          terms: [{ text: '480p', kind: 'resolution' }]
        }],
        possible: [{
          btih: 'd'.repeat(40),
          name: '[SubsPlease] Dive in Wonderland (1080p)',
          displayName: 'Dive in Wonderland',
          site: 'nyaa',
          seeders: 45,
          possibleReason: 'name_unconfirmed',
          terms: [{ text: '1080p', kind: 'resolution' }]
        }]
      }
    }) + '\n')
    fs.writeFileSync(answersPath, JSON.stringify({
      anilistId: 186181,
      episode: 1,
      rows: [],
      possible: [{
        btih: 'd'.repeat(40),
        name: '[SubsPlease] Dive in Wonderland (1080p)',
        displayName: 'Dive in Wonderland',
        site: 'nyaa',
        seeders: 45,
        possibleReason: 'name_unconfirmed',
        terms: [{ text: '1080p', kind: 'resolution' }]
      }]
    }) + '\n')
    await buildAnswersIndex(answersPath, path.join(seedDir, 'answers.idx.json'))
    await buildWorkMenusIndex(workMenusPath, path.join(seedDir, 'work-menus.idx.json'))

    app = createLocalIndexServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      seedDir,
      refreshMinutes: 0,
      seedCheckHours: 0,
      seederRefresh: false,
      log: () => {}
    })
    const { port } = await app.start()
    const payload = await new Promise((resolve, reject) => {
      const data = JSON.stringify({ anilistId: 186181, episode: 1 })
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/rank',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }
      }, (res) => {
        let raw = ''
        res.on('data', (c) => { raw += c })
        res.on('end', () => resolve(JSON.parse(raw)))
      })
      req.on('error', reject)
      req.end(data)
    })
    assert.equal(payload.sections.possible.length, 1)
    assert.ok(payload.sections.possible[0].possible?.badge, 'possible.badge must be populated on pre-baked possible rows')
    assert.equal(payload.sections.external.length, 1)
  } finally {
    if (app) await app.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('F9 & P1 #5: POST /rank & /rank/stream block fake media cache poisoning, coalesce bogus resolutions, enforce fresh cooldown, and use shorter emptyThinMs', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-f9-'))
  let listCalls = 0
  let observedTitles = []
  let fakeNow = 1_000_000
  let app = null
  const origList = extension.list
  try {
    extension.list = async ({ anilistId, episode, titles }, opts = {}) => {
      listCalls++
      observedTitles.push(titles)
      await new Promise((r) => setTimeout(r, 30))
      if (anilistId === 88888) {
        // Newly-aired completely empty episode on first call, populated on second call
        return {
          anilistId,
          episode,
          sections: {
            recommended: listCalls >= 2
              ? [{
                  key: 'torrent:' + 'e'.repeat(40),
                  hash: 'e'.repeat(40),
                  kind: 'torrent',
                  title: '[SubsPlease] Newly Aired - 01 (1080p)',
                  seeders: 40,
                  terms: [{ text: '1080p', kind: 'resolution' }]
                }]
              : [],
            foreign: [],
            possible: [],
            unseeded: [],
            usenet: [],
            external: []
          }
        }
      }
      return {
        anilistId,
        episode,
        sections: {
          recommended: [{
            key: `torrent:${String(listCalls).repeat(40)}`,
            hash: String(listCalls).repeat(40),
            kind: 'torrent',
            title: `[SubsPlease] ${titles?.[0] || 'Unknown'} - 01 (1080p) [call ${listCalls} fresh=${Boolean(opts.fresh)}]`,
            seeders: 25 + listCalls,
            terms: [{ text: '1080p', kind: 'resolution' }]
          }],
          foreign: [],
          possible: [],
          unseeded: [],
          usenet: [],
          external: []
        }
      }
    }
    app = createLocalIndexServer({
      port: 0,
      host: '127.0.0.1',
      dataDir,
      seedDir: path.join(dataDir, 'no-seed'),
      feedUrls: 'https://nyaa.si/?page=rss',
      refreshMinutes: 0,
      seedCheckHours: 0,
      seederRefresh: false,
      freshCooldownMs: 60_000,
      maxConcurrentFresh: 2,
      thinMs: 30 * 60_000,
      emptyThinMs: 5 * 60_000,
      now: () => fakeNow,
      log: () => {},
      fetch: async () => new Response(JSON.stringify({
        data: { Media: { id: 99999, episodes: 12, format: 'TV', title: { romaji: 'Real Authoritative Show', english: 'Real Authoritative Show' }, synonyms: [] } }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const { port } = await app.start()
    const postJson = (reqPath, body) => new Promise((resolve, reject) => {
      const data = JSON.stringify(body)
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }
      }, (res) => {
        let raw = ''
        res.on('data', (c) => { raw += c })
        res.on('end', () => resolve({ status: res.statusCode, raw, json: reqPath === '/rank' ? JSON.parse(raw) : null }))
      })
      req.on('error', reject)
      req.end(data)
    })

    // 1. 10 concurrent requests with bogus made-up resolutions coalesce to ONE build (no resolution fan-out DoS!)
    const bogusReqs = Array.from({ length: 10 }, (_, i) => postJson('/rank', {
      anilistId: 99999,
      episode: 1,
      prefs: { resolution: `bogus_${i}p` }
    }))
    const bogusRes = await Promise.all(bogusReqs)
    assert.ok(bogusRes.every((r) => r.status === 200))
    assert.equal(listCalls, 1, '10 bogus-resolution requests must coalesce to 1 build')

    // 2. Hostile `fresh: true` with fake `query.media` MUST ignore fake media (cannot poison cache!)
    const poison = await postJson('/rank', {
      anilistId: 99999,
      episode: 1,
      fresh: true,
      query: { media: { id: 99999, title: { romaji: 'POISONED FAKE SHOW' }, synonyms: [] } }
    })
    assert.equal(poison.status, 200)
    assert.equal(listCalls, 2, 'first fresh:true after normal build runs fresh')
    assert.ok(!poison.json.sections.recommended[0].title.includes('POISONED'), 'client query.media must not poison rank title')
    assert.ok(observedTitles.every((ts) => !ts.includes('POISONED FAKE SHOW')), 'ext.list never sees hostile query.media')

    // 3. Immediate second `fresh: true` within cooldown serves cached without spawning another live lookup!
    const throttled = await postJson('/rank', { anilistId: 99999, episode: 1, fresh: true })
    assert.equal(throttled.status, 200)
    assert.equal(listCalls, 2, 'second fresh:true within cooldown must be served from cache')

    // 4. After cooldown elapses, `fresh: true` works again, and `/rank/stream` also ignores fake `query.media`
    fakeNow += 61_000
    const streamed = await postJson('/rank/stream', {
      anilistId: 99999,
      episode: 1,
      fresh: true,
      query: { media: { id: 99999, title: { romaji: 'STREAM POISON' }, synonyms: [] } }
    })
    assert.equal(streamed.status, 200)
    assert.equal(listCalls, 3)
    assert.ok(!streamed.raw.includes('STREAM POISON'), '/rank/stream must ignore hostile query.media too')

    // 5. P2 emptyThinMs: completely empty cached episode re-fetches after 5m (< 30m thinMs)
    listCalls = 0
    const empty1 = await postJson('/rank', { anilistId: 88888, episode: 1 })
    assert.equal(empty1.status, 200)
    assert.equal(empty1.json.sections.recommended.length, 0)
    assert.equal(listCalls, 1)
    // Advance fakeNow by 6 minutes (> 5m emptyThinMs, < 30m thinMs) and backdate cached file mtime
    const cachedPath = path.join(dataDir, 'anilist', '88888', '1.rank.json.gz')
    const beforeAdvance = new Date(fakeNow)
    fs.utimesSync(cachedPath, beforeAdvance, beforeAdvance)
    fakeNow += 6 * 60_000
    const empty2 = await postJson('/rank', { anilistId: 88888, episode: 1 })
    assert.equal(empty2.status, 200)
    assert.equal(listCalls, 2, 'completely empty episode must re-query after emptyThinMs (5m) rather than waiting 30m')
    assert.equal(empty2.json.sections.recommended.length, 1)
  } finally {
    extension.list = origList
    if (app) await app.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

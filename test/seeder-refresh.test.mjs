import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalIndexServer } from '../server/local-index.mjs'
import { buildAnswersIndex } from '../server/seed-store.mjs'
import {
  NYAA_HTTP_BATCH_SIZE,
  SUKEBEI_HTTP_BATCH_SIZE,
  HTTP_TRACKERS,
  scrapeHttpTrackerBatch,
  ttlForRelease,
  isPrematureZero,
  createSeederRefresher
} from '../server/seeder-refresh.mjs'
import { parseFeedXml } from '../src/feeds.js'

const HEX = (c) => c.repeat(40)

test('HTTP scrape batch sizes stay <= 20 so nyaa.tracker.wf never rejects with HTTP 505', async () => {
  assert.ok(NYAA_HTTP_BATCH_SIZE <= 20)
  assert.ok(SUKEBEI_HTTP_BATCH_SIZE <= 20)
  for (const t of HTTP_TRACKERS) assert.ok(t.batchSize <= 20)
  const over = Array.from({ length: 21 }, (_, i) => i.toString(16).padStart(40, '0'))
  await assert.rejects(() => scrapeHttpTrackerBatch('http://nyaa.tracker.wf:7777/scrape', over, {
    fetchImpl: async () => { throw new Error('must not fetch') }
  }), /exceeds max 20/)
})

test('parseFeedXml converts premature <15m post-upload seeders: 0 to null while keeping older 0s', () => {
  const freshPub = new Date(Date.now() - 2 * 60_000).toUTCString()
  const oldPub = 'Fri, 29 Sep 2023 14:00:00 +0000'
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:nyaa="https://nyaa.si/xmlns/nyaa">
  <channel>
    <item>
      <title>[ToonsHub] Pandorobo S01E11 1080p</title>
      <pubDate>${freshPub}</pubDate>
      <nyaa:infoHash>${HEX('a')}</nyaa:infoHash>
      <nyaa:seeders>0</nyaa:seeders>
      <nyaa:size>416 MiB</nyaa:size>
    </item>
    <item>
      <title>[Old] Dead Torrent - 01</title>
      <pubDate>${oldPub}</pubDate>
      <nyaa:infoHash>${HEX('b')}</nyaa:infoHash>
      <nyaa:seeders>0</nyaa:seeders>
      <nyaa:size>416 MiB</nyaa:size>
    </item>
  </channel>
</rss>`
  const items = parseFeedXml(xml, 'https://nyaa.si/?page=rss', 'nyaa')
  assert.equal(items.length, 2)
  assert.equal(items[0].seeders, null, 'brand-new upload with 0 seeders is unknown (null), not dead')
  assert.equal(items[1].seeders, 0, 'old torrent with 0 seeders stays 0')
})

test('ttlForRelease and isPrematureZero obey age bands and 15m upload window', () => {
  const nowMs = Date.parse('2026-12-29T02:00:00Z')
  assert.equal(ttlForRelease({ uploaded: '2026-12-29T01:00:00Z', seeders: 20, nowMs }), 15 * 60_000)
  assert.equal(ttlForRelease({ uploaded: '2026-12-28T14:00:00Z', seeders: 20, nowMs }), 60 * 60_000)
  assert.equal(ttlForRelease({ uploaded: '2026-12-26T00:00:00Z', seeders: 20, nowMs }), 24 * 60 * 60_000)
  assert.equal(ttlForRelease({ uploaded: '2025-01-01T00:00:00Z', seeders: 0, nowMs }), 24 * 60 * 60_000, '0-seeder rows rechecked at least daily')
  assert.equal(isPrematureZero(0, '2026-12-29T01:55:00Z', nowMs), true)
  assert.equal(isPrematureZero(0, '2026-12-29T01:30:00Z', nowMs), false)
  assert.equal(isPrematureZero(5, '2026-12-29T01:55:00Z', nowMs), false)
})

test('local-index overlays live scraped seeders onto seed-backed episodes and exposes /releases/{btih}/seeders', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-seeder-live-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const seedDir = path.join(tmp, 'seed')
  const answersPath = path.join(seedDir, 'live/serve/live/episode-answers.jsonl')
  fs.mkdirSync(path.dirname(answersPath), { recursive: true })
  const h = HEX('3')
  fs.writeFileSync(answersPath, JSON.stringify({
    at: '2026-12-20T07:07:30.672Z',
    anilistId: 194207,
    episode: 11,
    rows: [{
      btih: h,
      name: '[ToonsHub] Pandorobo S01E11 1080p AMZN WEB-DL DDP2.0 H.264 (Japanese Sub)',
      size: 436207616,
      nyaa: 2197333,
      uploaded: '2026-12-14T06:55:12.000Z',
      seeders: 0
    }]
  }) + '\n')
  await buildAnswersIndex(answersPath, path.join(seedDir, 'answers.idx.json'))

  let scrapeCalls = 0
  const app = createLocalIndexServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: path.join(tmp, 'cache'),
    seedDir,
    seedUrl: '',
    sourcesUrl: '',
    feedUrls: '',
    refreshMinutes: 0,
    seederRefresh: true,
    seederDebounceMs: 10,
    seederScraper: async (items) => {
      scrapeCalls++
      const m = new Map()
      for (const it of items) {
        if (it.btih === h) m.set(h, { seeders: 12, downloads: 322, sources: ['nyaa.tracker.wf'] })
      }
      return m
    },
    log: () => {}
  })
  const { port } = await app.start()
  t.after(() => app.stop())
  const base = `http://127.0.0.1:${port}`

  // 1. First read serves immediately from seed (non-blocking) and enqueues stale hash
  const r1 = await fetch(`${base}/anime/anilist/194207/11.json`)
  assert.equal(r1.status, 200)
  const b1 = await r1.json()
  assert.equal(b1.sections.unseeded[0].hash, h)

  // Wait for debounced background scrape to complete
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(scrapeCalls, 1)

  // 2. Second read overlays live 12 seeders (and evicts stale mem cache)
  const r2 = await fetch(`${base}/anime/anilist/194207/11.json`)
  assert.equal(r2.status, 200)
  const b2 = await r2.json()
  assert.equal(b2.sections.unseeded[0].seeders, 12, 'live scraped seeder count overlaid onto seed response')
  assert.equal(b2.sections.unseeded[0].downloads, 322)

  // 3. /releases/{btih}/seeders returns the live scraped count & /site.json advertises features.seeders=true
  const rs = await (await fetch(`${base}/releases/${h}/seeders`)).json()
  assert.equal(rs.seeders, 12)
  assert.equal(rs.downloads, 322)
  const site = await (await fetch(`${base}/site.json`)).json()
  assert.equal(site.features.seeders, true)

  // 4. Cache persists to disk for restart resilience
  app.seederRefresher.stop()
  const reloaded = createSeederRefresher({
    cacheFile: path.join(tmp, 'cache', 'seeder-cache.json'),
    enabled: true
  })
  assert.equal(reloaded.get(h)?.seeders, 12)
  reloaded.stop()
})

/**
 * Lightweight self-hosted local pre-builder & HTTP server for Shiru / shiru-extensions.
 *
 * Pre-builds ranked episode files ahead of time onto local disk + in-memory LRU so Shiru
 * gets millisecond responses (< 5 ms) when configured with `http://127.0.0.1:8787`.
 *
 * Environment variables:
 *   HOST               Bind host (default: 127.0.0.1)
 *   PORT               Bind port (default: 8787)
 *   DATA_DIR           Disk cache directory (default: ./data/cache)
 *   FEED_URLS          Comma-separated RSS 2.0 / Torznab 1.3 / JSON feed templates
 *   ANILIST_USER       Optional AniList username whose CURRENT/PLANNING list to pre-build
 *   WATCH_ANILIST_IDS  Optional comma-separated AniList IDs to pre-build ahead of time
 *   PREBUILD_AIRING    Set "1" (default) to pre-build currently airing episodes from AniList
 *   PREBUILD_LIMIT     Max airing shows to pre-build per sweep (default: 25)
 *   SEED_CHECK_HOURS   How often a newer seed is looked for (default: 24, 0 = only when there is none)
 *   REFRESH_MINUTES    Background pre-build interval in minutes (default: 15, 0 = off)
 *   SITE_NAME          Display brand in /site.json (default: Local Pre-Built Index)
 *   SITE_TRACKERS      Optional comma-separated tracker URLs advertised in /site.json
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import ext from '../sources/release-index.js'
import { anitomyPure, extractGroupPure } from '../src/parse-title.js'
import { openSeedStore, importSeed, DEFAULT_SEED_URL, DEFAULT_SEED_META_URL } from './seed-store.mjs'
import { createSeederRefresher } from './seeder-refresh.mjs'
import { applyViewerPrefs, hasActiveViewerPrefs } from './apply-prefs.mjs'

const DEFAULT_SOURCES_URL = 'https://pixeldrain.com/api/filesystem/qkW71xWE/sources.json'
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const ANILIST_ENDPOINT = 'https://graphql.anilist.co'
const ANILIST_MEDIA_QUERY = `query ($id: Int) {
  Media(id: $id, type: ANIME) {
    id idMal episodes duration format status
    title { romaji english native userPreferred }
    synonyms
    nextAiringEpisode { episode airingAt }
    relations { edges { relationType node { id format episodes title { romaji english native userPreferred } } } }
  }
}`
const ANILIST_AIRING_QUERY = `query ($perPage: Int) {
  Page(page: 1, perPage: $perPage) {
    media(type: ANIME, status: RELEASING, sort: POPULARITY_DESC) {
      id idMal episodes duration format status
      title { romaji english native userPreferred }
      synonyms
      nextAiringEpisode { episode airingAt }
      relations { edges { relationType node { id format episodes title { romaji english native userPreferred } } } }
    }
  }
}`
const ANILIST_USER_LIST_QUERY = `query ($userName: String) {
  MediaListCollection(userName: $userName, type: ANIME, status_in: [CURRENT, REPEATING]) {
    lists {
      entries {
        progress
        media {
          id idMal episodes duration format status
          title { romaji english native userPreferred }
          synonyms
          nextAiringEpisode { episode airingAt }
          relations { edges { relationType node { id format episodes title { romaji english native userPreferred } } } }
        }
      }
    }
  }
}`
const ANILIST_AIRING_SCHEDULE_QUERY = `query ($page: Int, $perPage: Int, $from: Int, $to: Int) {
  Page(page: $page, perPage: $perPage) {
    pageInfo { hasNextPage }
    airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: TIME) {
      airingAt
      episode
      media {
        id idMal episodes duration format status genres
        title { romaji english native userPreferred }
        synonyms
        nextAiringEpisode { episode airingAt }
        relations { edges { relationType node { id format episodes title { romaji english native userPreferred } } } }
      }
    }
  }
}`

async function queryAniList (query, variables, fetchImpl = fetch) {
  const res = await fetchImpl(ANILIST_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query, variables })
  })
  if (!res.ok) throw new Error(`AniList HTTP ${res.status}`)
  const body = await res.json()
  return body?.data || null
}

/**
 * Create a self-hostable local pre-builder HTTP server.
 * @param {object} [opts]
 */
export function createLocalIndexServer (opts = {}) {
  const host = opts.host ?? process.env.HOST ?? '127.0.0.1'
  const port = Number(opts.port ?? process.env.PORT ?? 8787)
  const dataDir = path.resolve(opts.dataDir ?? process.env.DATA_DIR ?? path.join(ROOT, 'data/cache'))
  const seedDir = path.resolve(opts.seedDir ?? process.env.SEED_DIR ?? path.join(ROOT, 'data/seed'))
  const rawSeedUrl = opts.seedUrl !== undefined ? opts.seedUrl : (process.env.SEED_URL ?? DEFAULT_SEED_URL)
  const seedUrl = /^(?:off|none|false|0)$/i.test(String(rawSeedUrl || '').trim()) ? '' : String(rawSeedUrl || '').trim()
  const seedMetaUrl = opts.seedMetaUrl !== undefined ? opts.seedMetaUrl : (process.env.SEED_META_URL ?? (seedUrl === DEFAULT_SEED_URL ? DEFAULT_SEED_META_URL : ''))
  const feedUrls = String(opts.feedUrls ?? process.env.FEED_URLS ?? '').trim()
  const rawSourcesUrl = opts.sourcesUrl !== undefined ? opts.sourcesUrl : (process.env.SOURCES_URL ?? DEFAULT_SOURCES_URL)
  const sourcesUrl = /^(?:off|none|false|0)$/i.test(String(rawSourcesUrl || '').trim()) ? '' : String(rawSourcesUrl || '').trim()
  const hasSources = !!(feedUrls || sourcesUrl)
  const siteName = String(opts.siteName ?? process.env.SITE_NAME ?? 'Local Pre-Built Index').trim()
  const staticTrackers = String(opts.trackers ?? process.env.SITE_TRACKERS ?? '')
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter((s) => /^(?:udp|https?|wss?):\/\/[^\s]{3,240}$/i.test(s))
  let manifestTrackers = []
  let manifestTrackersAt = 0

  async function refreshManifestTrackers () {
    if (!sourcesUrl) return manifestTrackers
    if (Date.now() - manifestTrackersAt < 15 * 60_000 && manifestTrackers.length) return manifestTrackers
    try {
      const res = await fetchImpl(sourcesUrl, { signal: AbortSignal.timeout(8000) })
      if (res.ok) {
        const body = await res.json()
        if (Array.isArray(body?.trackers)) {
          manifestTrackers = body.trackers
            .map((s) => String(s || '').trim())
            .filter((s) => /^(?:udp|https?|wss?):\/\/[^\s]{3,240}$/i.test(s))
          manifestTrackersAt = Date.now()
        }
      }
    } catch {}
    return manifestTrackers
  }

  function effectiveTrackers () {
    const seen = new Set(staticTrackers)
    return [...staticTrackers, ...manifestTrackers.filter((t) => !seen.has(t))]
  }
  const anilistUser = String(opts.anilistUser ?? process.env.ANILIST_USER ?? '').trim()
  const watchIds = String(opts.watchIds ?? process.env.WATCH_ANILIST_IDS ?? '')
    .split(/[\s,]+/)
    .map((n) => Number(n))
    .filter((n) => Number.isSafeInteger(n) && n > 0)
  const prebuildAiring = (opts.prebuildAiring ?? process.env.PREBUILD_AIRING ?? '1') !== '0'
  const prebuildLimit = Math.max(1, Math.min(100, Number(opts.prebuildLimit ?? process.env.PREBUILD_LIMIT ?? 25) || 25))
  const refreshMinutes = Math.max(0, Number(opts.refreshMinutes ?? process.env.REFRESH_MINUTES ?? 15) || 0)
  const deltaMaxBytes = Math.max(1, Number(opts.deltaMaxBytes ?? 8 * 1024 * 1024))
  const seedCheckHours = Math.min(500, Math.max(0, Number(opts.seedCheckHours ?? (process.env.SEED_CHECK_HOURS || 24)) || 0)) // a timer holds 596 hours at most
  const seedRetryMs = opts.seedRetryMs ?? 10 * 60_000
  const catchupEnabled = (opts.catchupEnabled ?? process.env.CATCHUP_ENABLED ?? '1') !== '0'
  const catchupMaxDays = Math.max(1, Math.min(90, Number(opts.catchupMaxDays ?? process.env.CATCHUP_MAX_DAYS ?? 30) || 30))
  const recheckWindowHours = Math.max(0, Math.min(168, Number(opts.recheckWindowHours ?? process.env.RECHECK_WINDOW_HOURS ?? 48) || 48))
  const recheckMinAgeHours = Math.max(1, Math.min(48, Number(opts.recheckMinAgeHours ?? process.env.RECHECK_MIN_AGE_HOURS ?? 6) || 6))
  const catchupMaxPages = Math.max(1, Math.min(100, Number(opts.catchupMaxPages ?? process.env.CATCHUP_MAX_PAGES ?? 40) || 40))
  const yieldMs = opts.yieldMs !== undefined ? Math.max(0, Number(opts.yieldMs) || 0) : 200
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now
  const useAnizip = (opts.useAnizip ?? process.env.USE_ANIZIP ?? '1') !== '0'
  const enableUsenet = (opts.enableUsenet ?? process.env.ENABLE_USENET ?? '1') !== '0'
  const amenzbApiKey = String(opts.amenzbApiKey ?? process.env.AMENZB_API_KEY ?? '').trim()
  const fetchImpl = opts.fetch || fetch
  const log = opts.log || ((...a) => console.log(`[local-index ${new Date().toISOString()}]`, ...a))

  ext.anitomyscript = opts.anitomyscript || anitomyPure
  ext.settings = { indexUrl: '', sourcesUrl, feedUrls, useAnizip, enableUsenet, amenzbApiKey }

  fs.mkdirSync(path.join(dataDir, 'anilist'), { recursive: true })
  const seedStore = openSeedStore(seedDir)
  let seedImporting = false

  // Live tracker seeder refresher (enabled by default in production; off when a mocked fetch is injected without explicit opt-in)
  const seederRefreshEnabled = opts.seederRefresh !== undefined
    ? Boolean(opts.seederRefresh)
    : (opts.seederScraper ? true : (opts.fetch ? false : (process.env.SEEDER_REFRESH ?? '1') !== '0'))
  let seederRefresher = null

  const catchupStatePath = path.join(dataDir, 'catchup-state.json')
  function loadCatchupState () {
    try {
      if (fs.existsSync(catchupStatePath)) {
        const parsed = JSON.parse(fs.readFileSync(catchupStatePath, 'utf8'))
        if (parsed && typeof parsed === 'object') {
          return {
            lastCatchupAt: Number(parsed.lastCatchupAt) || 0,
            lastCatchupRunAt: parsed.lastCatchupRunAt || null,
            caughtUpTotal: Number(parsed.caughtUpTotal) || 0
          }
        }
      }
    } catch {}
    return { lastCatchupAt: 0, lastCatchupRunAt: null, caughtUpTotal: 0 }
  }
  function saveCatchupState (state) {
    try {
      const tmp = `${catchupStatePath}.tmp.${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n')
      fs.renameSync(tmp, catchupStatePath)
    } catch {}
  }
  const catchupState = loadCatchupState()
  let catchupRunning = false
  let catchupPending = 0

  /** Hot in-memory cache of serialized gzipped + plain JSON responses for sub-millisecond reads. */
  const mem = new Map()
  seederRefresher = createSeederRefresher({
    cacheFile: path.join(dataDir, 'seeder-cache.json'),
    enabled: seederRefreshEnabled,
    fetchImpl,
    scrapeImpl: opts.seederScraper || null,
    debounceMs: opts.seederDebounceMs ?? 250,
    now: nowFn,
    log,
    onUpdated: (updatedHashes) => {
      if (updatedHashes?.length) mem.clear()
    }
  })
  const mediaCache = new Map()
  const inflight = new Map()
  const queue = []
  let queueRunning = false
  let prebuildTimer = null
  let stopped = false
  let seedTimer = null
  let seedSoon = null
  let seedFailures = 0
  const stats = {
    startedAt: new Date().toISOString(),
    cachedFiles: 0,
    seedEpisodes: seedStore.count,
    builtCount: 0,
    memHits: 0,
    diskHits: 0,
    seedHits: 0,
    misses: 0,
    lastPrebuildAt: null,
    lastPrebuildBuilt: 0,
    lastError: null
  }

  function rankFilePath (id, ep) {
    return path.join(dataDir, 'anilist', String(id), `${ep}.rank.json.gz`)
  }

  const ALLOWED_RESOLUTIONS = new Set(['2160', '1440', '1080', '720', '480', ''])
  function normalizeResolution (raw) {
    if (raw === '') return ''
    const s = String(raw ?? '1080').trim().replace(/p$/i, '')
    return ALLOWED_RESOLUTIONS.has(s) ? s : '1080'
  }

  const thinUntil = new Map() // episode -> until when its possible matches stand without another lookup
  const thinMs = opts.thinMs ?? 30 * 60_000
  const emptyThinMs = opts.emptyThinMs ?? (opts.thinMs !== undefined ? thinMs : 5 * 60_000)
  const freshCooldownMs = opts.freshCooldownMs ?? 60_000
  const maxConcurrentFresh = Math.max(1, Number(opts.maxConcurrentFresh ?? 4) || 4)
  const lastFreshAt = new Map() // `${id}:${ep}` -> timestamp of last accepted fresh lookup
  let activeFreshBuilds = 0
  const lookedAt = new Map() // episode only the seed has -> when a live lookup last found nothing better: there is no file whose age says so
  const SURE = ['recommended', 'foreign', 'unseeded', 'usenet', 'external']
  const holdsMore = (payload) => SURE.some((k) => payload?.sections?.[k]?.length)
  /** Possible matches lead no list, also not the one of all sections together. */
  function possibleLast (payload) {
    const { possible, raw } = payload?.sections || {}
    if (!possible?.length || !Array.isArray(raw)) return payload
    const idOf = (r) => r.key || r.hash || r
    const last = new Set(possible.map(idOf))
    return { ...payload, sections: { ...payload.sections, raw: [...raw.filter((r) => !last.has(idOf(r))), ...possible] } }
  }
  function backfillMissingGroups (payload) {
    const secs = payload?.sections
    if (!secs || typeof secs !== 'object') return false
    let changed = false
    for (const arr of Object.values(secs)) {
      if (!Array.isArray(arr)) continue
      for (const r of arr) {
        if (!r || typeof r !== 'object') continue
        if (r.group || r.groupName) continue
        const inferred = extractGroupPure(r.title || '')
        if (inferred) {
          r.group = inferred
          r.groupName = inferred
          if (r.groupCategory === 'noName') r.groupCategory = 'known'
          changed = true
        }
      }
    }
    return changed
  }
  function withLiveSeeders (entry, { enqueueStale = true } = {}) {
    if (!entry) return entry
    let payload
    try { payload = JSON.parse(entry.json) } catch { return entry }
    let changed = backfillMissingGroups(payload)
    if (seederRefresher) {
      const ov = seederRefresher.overlayPayload(payload, { enqueueStale })
      if (ov?.changed) changed = true
    }
    if (!changed) return entry
    const json = JSON.stringify(payload)
    const gz = zlib.gzipSync(Buffer.from(json, 'utf8'))
    return { ...entry, json, gz }
  }

  /** `thin`: also an answer of possible matches only, which a live lookup may better (where there are sources to ask). */
  async function readCached (id, ep, { thin = false } = {}) {
    const key = `${id}:${ep}`
    if (thinUntil.get(key) > nowFn()) thin = true // just asked, and nothing better was found
    const hit = mem.get(key)
    if (hit) {
      stats.memHits++
      return withLiveSeeders(hit)
    }
    const file = rankFilePath(id, ep)
    let weak = null // an earlier lookup that found nothing sure: a seed with more goes before it, and after a while it is asked again
    if (fs.existsSync(file)) {
      try {
        const gz = fs.readFileSync(file)
        const json = zlib.gunzipSync(gz).toString('utf8')
        const at = fs.statSync(file).mtime
        const entry = withLiveSeeders({ json, gz, builtAt: at.toISOString(), cacheSource: 'hit' })
        const payload = JSON.parse(entry.json)
        if (holdsMore(payload)) {
          mem.set(key, entry)
          if (mem.size > 500) mem.delete(mem.keys().next().value)
          stats.diskHits++
          return entry
        }
        const possibleRows = payload?.sections?.possible || []
        const ttl = possibleRows.length > 0 ? thinMs : emptyThinMs
        weak = { entry, possible: possibleRows, young: nowFn() - at < ttl }
      } catch {}
    }
    if (seedStore.ready) {
      const rawPayload = seedStore.getRankPayload(id, ep, { trackers: effectiveTrackers() })
      // Ep > 1 with only 1 single-episode AutoGrab pick and zero batch menu in work-menus.jsonl is a thin seed:
      // when live sources are configured, prefer a live lookup (falling back to the seed via `keepThin` if live finds nothing better).
      const isSinglePickThin = rawPayload?.seedSingleOnly === true && hasSources
      const sure = holdsMore(rawPayload) && !isSinglePickThin
      if (rawPayload && (sure || thin || !hasSources || weak?.young)) {
        let formatted = rawPayload
        if (typeof ext.formatSeedPayload === 'function') {
          try {
            formatted = await ext.formatSeedPayload(rawPayload, {
              episode: ep,
              trackers: effectiveTrackers()
            })
          } catch {}
        }
        if (!sure && weak?.possible.length) { // beside what the live lookup found: a file with both would keep what a later seed no longer has
          const own = formatted.sections.possible || []
          const has = new Set(own.map((r) => r.key || r.hash))
          formatted = { ...formatted, sections: { ...formatted.sections, possible: [...own, ...weak.possible.filter((r) => !has.has(r.key || r.hash))] } }
        }
        formatted = possibleLast(formatted)
        const { seedSingleOnly: _dropSeedSingleOnly, ...cleanFormatted } = formatted
        const wrapped = { ...cleanFormatted, anilistId: id, episode: ep, builtAt: formatted.seededAt || new Date().toISOString() }
        seederRefresher?.overlayPayload(wrapped, { enqueueStale: true })
        const json = JSON.stringify(wrapped)
        const gz = zlib.gzipSync(Buffer.from(json, 'utf8'))
        const entry = { json, gz, builtAt: wrapped.builtAt, cacheSource: 'seed' }
        if (sure || !(thin || weak)) { // else asked for again next time
          mem.set(key, entry)
          if (mem.size > 500) mem.delete(mem.keys().next().value)
        }
        stats.seedHits++
        return entry
      }
    }
    if (weak && (thin || !hasSources || weak.young)) {
      stats.diskHits++
      return weak.entry
    }
    stats.misses++
    return null
  }

  /** The possible matches of the seed, which stand for a while: each request would else ask the sources again. */
  async function keepThin (id, ep) {
    const known = await readCached(id, ep, { thin: true })
    if (known) {
      if (thinUntil.size > 5000) thinUntil.clear()
      let isEmpty = false
      try {
        const parsed = JSON.parse(known.json)
        isEmpty = !holdsMore(parsed) && !(parsed?.sections?.possible?.length > 0)
      } catch {}
      thinUntil.set(`${id}:${ep}`, nowFn() + (isEmpty ? emptyThinMs : thinMs))
    }
    return known
  }

  function writeCached (id, ep, payload) {
    payload = possibleLast(payload)
    const wrapped = {
      ...payload,
      anilistId: id,
      episode: ep,
      builtAt: new Date().toISOString()
    }
    const json = JSON.stringify(wrapped)
    const gz = zlib.gzipSync(Buffer.from(json, 'utf8'))
    const file = rankFilePath(id, ep)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp.${process.pid}`
    fs.writeFileSync(tmp, gz)
    fs.renameSync(tmp, file)
    const entry = { json, gz, builtAt: wrapped.builtAt }
    if (holdsMore(payload)) mem.set(`${id}:${ep}`, entry) // (else read with the seed beside it)
    if (mem.size > 500) mem.delete(mem.keys().next().value)
    indexLiveReleases(id, ep, wrapped)
    stats.builtCount++
    writeLatestSnapshot(id, ep, wrapped)
    return entry
  }

  const liveReleaseByHash = new Map()
  const LIVE_HASH_MAX = 25000
  function indexLiveReleases (id, ep, payload) {
    const secs = payload?.sections
    if (!secs || typeof secs !== 'object') return
    for (const bucket of ['recommended', 'foreign', 'unseeded', 'possible']) {
      const list = secs[bucket]
      if (!Array.isArray(list)) continue
      for (const r of list) {
        const h = String(r?.hash || r?.btih || '').trim().toLowerCase()
        if (!/^[0-9a-f]{40}$/.test(h)) continue
        const name = String(r.title || r.name || '')
        const displayName = String(r.displayName || name)
        const group = String(r.group || /^\[([^\]]+)\]/.exec(name)?.[1] || '')
        const isBatch = Boolean(r.isBatch || Number(r.episodesCovered) > 1)
        const resTerm = Array.isArray(r.terms) ? r.terms.find((t) => t?.kind === 'resolution' && t?.text) : null
        const resM = resTerm ? String(resTerm.text) : (/\b(2160p|1080p|720p|540p|480p|4k)\b/i.exec(name)?.[1]?.toLowerCase() || null)
        if (liveReleaseByHash.size >= LIVE_HASH_MAX && !liveReleaseByHash.has(h)) {
          liveReleaseByHash.delete(liveReleaseByHash.keys().next().value)
        }
        liveReleaseByHash.set(h, {
          btih: h,
          anilistId: Number(id),
          episode: isBatch ? null : Number(ep),
          episodesCovered: Number(r.episodesCovered) > 0 ? Number(r.episodesCovered) : 1,
          isBatch,
          name,
          displayName,
          group,
          resolution: resM,
          nyaa: Number(r.nyaa) > 0 ? Number(r.nyaa) : null,
          size: Number(r.size) > 0 ? Number(r.size) : null,
          seadex: Boolean(r.seadex || r.seadexBest),
          source: 'cache'
        })
      }
    }
  }

  async function hydrateLiveHashIndex () {
    const root = path.join(dataDir, 'anilist')
    if (!fs.existsSync(root)) return
    let turn = performance.now()
    const yieldTurn = async () => {
      if (performance.now() - turn < 15) return
      await new Promise((resolve) => setImmediate(resolve))
      turn = performance.now()
    }
    try {
      for (const d of await fs.promises.readdir(root, { withFileTypes: true })) {
        if (stopped) return
        await yieldTurn()
        if (!d.isDirectory()) continue
        const id = Number(d.name)
        if (!Number.isSafeInteger(id) || id <= 0) continue
        const dirPath = path.join(root, d.name)
        let files
        try { files = await fs.promises.readdir(dirPath) } catch { continue }
        for (const f of files) {
          if (stopped) return
          const epM = /^(\d+)\.rank\.json\.gz$/.exec(f)
          if (!epM) continue
          await yieldTurn()
          try {
            const raw = zlib.gunzipSync(fs.readFileSync(path.join(dirPath, f)), { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8')
            indexLiveReleases(id, Number(epM[1]), JSON.parse(raw))
          } catch {}
        }
      }
    } catch {}
  }

  /** Imports the published seed when it is another one than ours (or we have none), and serves it from then on. */
  async function refreshSeed () {
    if (!seedUrl || seedImporting) return false
    seedImporting = true
    try {
      // Windows cannot replace a file that is open; elsewhere the old seed answers until the new one is loaded
      const beforeSwap = process.platform === 'win32' ? () => seedStore.close() : null
      const r = await importSeed({ seedUrl, seedMetaUrl, seedDir, fetchImpl, log, beforeSwap, force: !seedStore.ready })
      if (stopped || (r.skipped && seedStore.ready && (!r.sha256 || r.sha256 === seedStore.meta?.sha256))) return false // (else rebuilt in this very folder)
      if (!seedStore.reload()) throw new Error('the imported seed cannot be opened')
      mem.clear() // answers made from the old seed
      stats.seedEpisodes = seedStore.count
      seedFailures = 0
      log(`seed hot-loaded: ${seedStore.count} episodes ready for millisecond lookups`)
      hydrateRecentEventsFromSeed()
      return true
    } catch (err) {
      stats.lastError = `seed import: ${String(err?.message || err)}`
      log(stats.lastError)
      if (!seedStore.ready && !stopped) seedStore.reload()
      if (!seedStore.ready && !stopped) { // nothing to serve from: not only tomorrow
        clearTimeout(seedSoon)
        seedSoon = setTimeout(refreshSeed, Math.min(seedRetryMs * 2 ** seedFailures++, 24 * 3600_000)) // a broken archive is not fetched again and again
        seedSoon.unref()
      }
      return false
    } finally {
      seedImporting = false
    }
  }

  const recentEvents = []
  const HEX40_RE = /^[0-9a-f]{40}$/i
  function parseValidUploadMs (iso, nowMs = Date.now()) {
    if (typeof iso !== 'string' || !iso) return 0
    const ts = Date.parse(iso)
    if (!Number.isFinite(ts) || ts <= 0 || ts > nowMs + 3600_000) return 0
    return ts
  }
  function extractTopRes (top) {
    if (!top) return ''
    if (Array.isArray(top.terms)) {
      const rt = top.terms.find((t) => t && typeof t === 'object' && t.kind === 'resolution' && t.text)
      if (rt) return String(rt.text)
    }
    const m = /\b(2160|1080|720|576|540|480)p\b/i.exec(String(top.title || ''))
    return m ? `${m[1]}p` : ''
  }
  function summarizeRecentRow (r) {
    if (!r || typeof r !== 'object') return null
    const hash = String(r.hash || '').toLowerCase()
    const grp = String(r.group || r.groupName || extractGroupPure(r.title || '') || '').trim()
    const epsCov = Number(r.episodesCovered) > 0 ? Math.floor(Number(r.episodesCovered)) : 1
    const isBatch = Boolean(r.isBatch || r.type === 'batch' || epsCov > 1)
    const sz = Number(r.size) > 0 ? Math.floor(Number(r.size)) : null
    const perEp = (r.packSize && Number(r.packSize.perEpisode) > 0)
      ? Math.floor(Number(r.packSize.perEpisode))
      : (isBatch && sz ? Math.round(sz / epsCov) : null)
    const terms = Array.isArray(r.terms)
      ? r.terms.slice(0, 12).map((t) => {
          if (typeof t === 'string') return { text: t }
          if (!t || typeof t !== 'object' || !t.text) return null
          const out = { text: String(t.text).slice(0, 40) }
          if (t.kind) out.kind = String(t.kind).slice(0, 24)
          if (typeof t.chip === 'string' && /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(t.chip.trim())) out.chip = t.chip.trim()
          return out
        }).filter(Boolean)
      : []
    const labels = Array.isArray(r.labels)
      ? r.labels.slice(0, 6).map((l) => {
          if (typeof l === 'string') return { text: l.slice(0, 40) }
          if (!l || typeof l !== 'object' || !l.text) return null
          return { text: String(l.text).slice(0, 40), cls: String(l.cls || '').slice(0, 64), title: String(l.title || '').slice(0, 120) }
        }).filter(Boolean)
      : []
    const delivery = (r.delivery && r.delivery.verdict === 'verified' && Array.isArray(r.delivery.selectedFiles) && r.delivery.selectedFiles.length)
      ? {
          verdict: 'verified',
          selectedFiles: r.delivery.selectedFiles.slice(0, 8).map((f) => {
            if (typeof f === 'string') return { path: f.slice(0, 320) }
            return (f && typeof f.path === 'string') ? { index: Number(f.index) || 0, path: f.path.slice(0, 320) } : null
          }).filter(Boolean)
        }
      : null
    const dangerousFiles = Array.isArray(r.dangerousFiles) ? r.dangerousFiles.slice(0, 6).map((x) => String(x).slice(0, 120)) : []
    return {
      hash: HEX40_RE.test(hash) ? hash : '',
      kind: r.kind === 'nzb' ? 'nzb' : 'torrent',
      title: String(r.title || r.displayName || '').slice(0, 260),
      displayName: String(r.displayName || r.title || '').slice(0, 220),
      group: grp.slice(0, 64),
      resolution: extractTopRes(r),
      uploaded: typeof r.uploaded === 'string' ? r.uploaded : null,
      size: sz,
      perEpisodeSize: perEp,
      episodesCovered: epsCov,
      isBatch,
      seeders: Number.isSafeInteger(r.seeders) ? r.seeders : null,
      showSeeders: r.showSeeders !== false && r.kind !== 'nzb',
      terms,
      labels,
      seadex: r.seadex === true,
      seadexBest: r.seadexBest === true,
      remake: r.remake === true,
      dub: r.dub === true,
      fansub: r.fansub === true,
      adult: r.adult === true || String(r.host || '').toLowerCase() === 'sukebei',
      dangerousFiles,
      delivery
    }
  }
  function makeRecentEvent (id, ep, body, fallbackIso = '') {
    if (!body || typeof body !== 'object') return null
    backfillMissingGroups(body)
    seederRefresher?.overlayPayload(body, { enqueueStale: false })
    const rec = Array.isArray(body?.sections?.recommended) ? body.sections.recommended : []
    const nowMs = Date.now()
    const eligible = rec.filter((r) => {
      if (!r || typeof r !== 'object') return false
      if (r.private === true || r.kind === 'nzb' || r.kind === 'external') return false
      if (!HEX40_RE.test(String(r.hash || ''))) return false
      return parseValidUploadMs(r.uploaded, nowMs) > 0
    })
    if (!eligible.length) return null
    let newest = eligible[0]
    let newestTs = parseValidUploadMs(newest.uploaded, nowMs)
    for (let i = 1; i < eligible.length; i++) {
      const ts = parseValidUploadMs(eligible[i].uploaded, nowMs)
      if (ts > newestTs) { newest = eligible[i]; newestTs = ts }
    }
    const lead = eligible.find((r) => (newestTs - parseValidUploadMs(r.uploaded, nowMs)) <= 24 * 3600_000) || newest
    const leadSum = summarizeRecentRow(lead)
    const newestSum = (newest && newest.hash !== lead.hash) ? summarizeRecentRow(newest) : null
    const allGroups = []
    const seenG = new Set()
    for (const r of rec) {
      const g = String(r?.group || r?.groupName || extractGroupPure(r?.title || '') || '').trim()
      if (!g) continue
      const k = g.toLowerCase()
      if (seenG.has(k)) continue
      seenG.add(k)
      allGroups.push(g)
    }
    const leadGrpLow = (leadSum?.group || '').toLowerCase()
    const otherGroups = allGroups.filter((g) => g.toLowerCase() !== leadGrpLow).slice(0, 6)
    const uploadedAt = leadSum?.uploaded || newestSum?.uploaded || null
    const indexedAt = body?.builtAt || fallbackIso || new Date().toISOString()
    return {
      anilistId: id,
      episode: ep,
      uploadedAt,
      indexedAt,
      at: uploadedAt || indexedAt,
      builtAt: indexedAt,
      count: body?.sections?.raw?.length || rec.length,
      recommendedCount: rec.length,
      groupCount: allGroups.length,
      otherGroups,
      topTitle: leadSum?.title || null,
      lead: leadSum,
      newest: newestSum,
      release: leadSum
    }
  }
  function sortAndTrimRecentEvents () {
    const nowMs = Date.now()
    recentEvents.sort((a, b) => {
      const ta = parseValidUploadMs(a?.uploadedAt || a?.lead?.uploaded, nowMs)
      const tb = parseValidUploadMs(b?.uploadedAt || b?.lead?.uploaded, nowMs)
      if (tb !== ta) return tb - ta
      return String(b?.indexedAt || b?.at || '').localeCompare(String(a?.indexedAt || a?.at || ''))
    })
    const cutoff48h = nowMs - 48 * 3600_000
    let keep = 1000
    while (keep < recentEvents.length && parseValidUploadMs(recentEvents[keep]?.uploadedAt || recentEvents[keep]?.lead?.uploaded, nowMs) >= cutoff48h) {
      keep++
    }
    if (recentEvents.length > keep) recentEvents.length = keep
  }
  function writeLatestSnapshot (id, ep, body) {
    const ev = makeRecentEvent(id, ep, body)
    if (!ev) return
    const idx = recentEvents.findIndex((x) => x.anilistId === id && x.episode === ep)
    if (idx >= 0) recentEvents.splice(idx, 1)
    recentEvents.unshift(ev)
    sortAndTrimRecentEvents()
  }
  function hydrateRecentEventsFromDisk () {
    const root = path.join(dataDir, 'anilist')
    if (!fs.existsSync(root)) return
    const entries = []
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const aid = Number(d.name)
      if (!Number.isSafeInteger(aid) || aid <= 0) continue
      const dir = path.join(root, d.name)
      for (const f of fs.readdirSync(dir)) {
        const m = /^(\d+)\.rank\.json\.gz$/.exec(f)
        if (!m) continue
        const ep = Number(m[1])
        if (!Number.isSafeInteger(ep) || ep <= 0) continue
        const fp = path.join(dir, f)
        try {
          const st = fs.statSync(fp)
          entries.push({ aid, ep, fp, mtimeMs: st.mtimeMs })
        } catch {}
      }
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const it of entries.slice(0, 600)) {
      try {
        const body = JSON.parse(zlib.gunzipSync(fs.readFileSync(it.fp)).toString('utf8'))
        const ev = makeRecentEvent(it.aid, it.ep, body, new Date(it.mtimeMs).toISOString())
        if (ev) recentEvents.push(ev)
      } catch {}
    }
    sortAndTrimRecentEvents()
  }
  function hydrateRecentEventsFromSeed () {
    if (!seedStore.ready) return 0
    const entries = seedStore.recentEntries
    if (!Array.isArray(entries) || !entries.length) return 0
    const existing = new Set(recentEvents.map((x) => `${x.anilistId}:${x.episode}`))
    const trackers = effectiveTrackers()
    let added = 0
    for (const row of entries.slice(0, 1200)) {
      const aid = Number(row?.[0])
      const ep = Number(row?.[1])
      if (!Number.isSafeInteger(aid) || aid <= 0 || !Number.isSafeInteger(ep) || ep <= 0) continue
      const k = `${aid}:${ep}`
      if (existing.has(k)) continue
      try {
        const body = seedStore.getRankPayload(aid, ep, { trackers })
        if (!body) continue
        const ev = makeRecentEvent(aid, ep, body, body.seededAt || null)
        if (ev) {
          recentEvents.push(ev)
          existing.add(k)
          added++
        }
      } catch {}
    }
    if (added > 0) sortAndTrimRecentEvents()
    return added
  }
  hydrateRecentEventsFromDisk()
  if (seedStore.ready && seedStore.recentCount > 0) {
    hydrateRecentEventsFromSeed()
  }

  // The cached files of each work. A write changes its folder, so only folders changed since the last look are read again
  const folders = new Map()
  function cachedFiles (dir, moment) {
    let at; let names
    try {
      at = fs.statSync(dir).mtimeMs
      if (folders.get(dir)?.at === at) return folders.get(dir).files
      names = fs.readdirSync(dir)
    } catch { // gone meanwhile
      folders.delete(dir)
      return []
    }
    const files = []
    for (const f of names) {
      const ep = Number(/^(\d+)\.rank\.json\.gz$/.exec(f)?.[1])
      if (!Number.isSafeInteger(ep) || ep <= 0) continue
      const file = path.join(dir, f)
      try { files.push({ ep, mtimeMs: Math.floor(fs.statSync(file).mtimeMs), file }) } catch {}
    }
    if (at < moment - 5000) folders.set(dir, { at, files }) // a folder that just changed may change again within the same tick of the disk's clock
    else folders.delete(dir)
    return files
  }

  function countDiskFiles () {
    let n = 0
    const root = path.join(dataDir, 'anilist')
    if (!fs.existsSync(root)) return 0
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      for (const f of fs.readdirSync(path.join(root, d.name))) {
        if (f.endsWith('.rank.json.gz')) n++
      }
    }
    return n
  }
  stats.cachedFiles = countDiskFiles()

  async function resolveMedia (id) {
    const hit = mediaCache.get(id)
    if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.media
    if (typeof opts.resolveMedia === 'function') {
      const m = await opts.resolveMedia(id)
      if (m) mediaCache.set(id, { media: m, at: Date.now() })
      return m
    }
    const data = await queryAniList(ANILIST_MEDIA_QUERY, { id }, fetchImpl)
    const m = data?.Media || null
    if (m) mediaCache.set(id, { media: m, at: Date.now() })
    return m
  }

  const inflightSubs = new Map()

  async function buildEpisode (id, ep, { media = null, resolution = '1080', fresh = false, onProgress = null, onPartial = null } = {}) {
    const safeRes = normalizeResolution(resolution)
    const key = `${id}:${ep}:${safeRes}`
    if (!fresh) {
      const existing = await readCached(id, ep)
      if (existing) return existing
    }
    if (onProgress || onPartial) {
      let subs = inflightSubs.get(key)
      if (!subs) {
        subs = new Set()
        inflightSubs.set(key, subs)
      }
      subs.add({ onProgress, onPartial })
    }
    if (inflight.has(key)) return inflight.get(key)
    const notify = (kind, payload) => {
      const subs = inflightSubs.get(key)
      if (!subs) return
      for (const s of subs) {
        try {
          if (kind === 'progress' && typeof s.onProgress === 'function') s.onProgress(payload)
          if (kind === 'partial' && typeof s.onPartial === 'function') s.onPartial(payload)
        } catch {}
      }
    }
    const job = (async () => {
      if (!hasSources) return null
      notify('progress', { progress: 0.06, stage: 'Loading episode info…' })
      const m = media || await resolveMedia(id)
      if (!m) return null
      const titles = [m.title?.romaji, m.title?.english, ...(m.synonyms || [])].filter(Boolean)
      const payload = await ext.list({
        anilistId: id,
        episode: ep,
        episodeCount: m.episodes || undefined,
        resolution: safeRes,
        titles,
        media: m
      }, {
        fresh,
        onProgress: (evt) => notify('progress', evt),
        onPartial: (list) => notify('partial', list)
      })
      if (!payload || !payload.sections) return null
      const known = holdsMore(payload) ? null : await keepThin(id, ep)
      if (known && holdsMore(JSON.parse(known.json))) { // a weaker answer replaces no sure one
        try { fs.utimesSync(rankFilePath(id, ep), new Date(), new Date()) } catch { // (where it is a file: just looked at)
          lookedAt.delete(`${id}:${ep}`)
          lookedAt.set(`${id}:${ep}`, nowFn())
          if (lookedAt.size > 5000) lookedAt.delete(lookedAt.keys().next().value)
        }
        return known
      }
      const saved = writeCached(id, ep, payload) // also when it is empty: the sweeps go by its age
      stats.cachedFiles = countDiskFiles()
      return holdsMore(payload) ? saved : await keepThin(id, ep) ?? saved
    })().then(async (found) => found ?? await keepThin(id, ep), async (err) => {
      const known = await keepThin(id, ep)
      if (known) return known
      throw err
    }).finally(() => {
      inflight.delete(key)
      inflightSubs.delete(key)
    })
    inflight.set(key, job)
    return job
  }

  function enqueue (id, ep, media = null) {
    const prefix = `${id}:${ep}:`
    if (queue.some((q) => q.id === id && q.ep === ep) || [...inflight.keys()].some((k) => k === `${id}:${ep}` || k.startsWith(prefix))) return false
    queue.push({ id, ep, media })
    drainQueue()
    return true
  }

  async function drainQueue () {
    if (queueRunning) return
    queueRunning = true
    try {
      while (queue.length) {
        const item = queue.shift()
        try {
          await buildEpisode(item.id, item.ep, { media: item.media })
        } catch (err) {
          stats.lastError = String(err?.message || err)
        }
      }
    } finally {
      queueRunning = false
    }
  }

  /**
   * Lossless offline catch-up via AniList's paginated AiringSchedule API.
   * Resumes from `catchup-state.json` (or `seed.json`'s `generatedAt` on first boot), builds every
   * missed episode chronologically, checkpoints per episode so mid-catchup shutdowns never lose
   * progress, and re-checks episodes from the last `RECHECK_WINDOW_HOURS` (default 48h) to catch
   * delayed fansubs/v2s once their cached file is older than `RECHECK_MIN_AGE_HOURS` (default 6h).
   */
  async function catchupSweep () {
    if (!hasSources) return { built: 0, discovered: 0, skipped: 'no SOURCES_URL or FEED_URLS configured' }
    if (!catchupEnabled) return { built: 0, discovered: 0, skipped: 'catchup disabled' }
    if (catchupRunning) return { built: 0, discovered: 0, skipped: 'already running' }

    catchupRunning = true
    catchupPending = 0
    let built = 0
    let discovered = 0
    let discoveryOk = true

    try {
      const nowMs = nowFn()
      const nowSec = Math.floor(nowMs / 1000)
      const floorSec = nowSec - catchupMaxDays * 86400

      // Determine starting cursor: saved cursor -> seed timestamp -> 48h default
      let cursorSec = Number(catchupState.lastCatchupAt) || 0
      if (!cursorSec) {
        const seedTs = seedStore.meta?.generatedAt ? Math.floor(Date.parse(seedStore.meta.generatedAt) / 1000) : 0
        cursorSec = seedTs > 0 ? Math.max(floorSec, Math.min(seedTs, nowSec)) : (nowSec - 48 * 3600)
      } else if (cursorSec < floorSec) {
        cursorSec = floorSec
      }

      const overlapSec = 6 * 3600
      const recheckFromSec = recheckWindowHours > 0 ? (nowSec - recheckWindowHours * 3600) : nowSec
      const fromSec = Math.max(floorSec, Math.min(cursorSec - overlapSec, recheckFromSec))

      /** @type {Array<{ id: number, ep: number, airingAt: number, media: any }>} */
      const scheduled = []
      const seen = new Set()

      for (let page = 1; page <= catchupMaxPages; page++) {
        try {
          const data = await queryAniList(
            ANILIST_AIRING_SCHEDULE_QUERY,
            { page, perPage: 50, from: fromSec, to: nowSec },
            fetchImpl
          )
          const pageObj = data?.Page
          const rows = Array.isArray(pageObj?.airingSchedules) ? pageObj.airingSchedules : []
          for (const row of rows) {
            const m = row?.media
            const id = Number(m?.id)
            const ep = Number(row?.episode)
            const airingAt = Number(row?.airingAt) || 0
            if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(ep) || ep <= 0) continue
            const k = `${id}:${ep}`
            if (seen.has(k)) continue
            seen.add(k)
            scheduled.push({ id, ep, airingAt, media: m })
          }
          if (!pageObj?.pageInfo?.hasNextPage || rows.length === 0) break
          if (yieldMs > 0) await new Promise((r) => setTimeout(r, Math.max(yieldMs, 350)))
        } catch (err) {
          discoveryOk = false
          stats.lastError = `catchup discovery: ${String(err?.message || err)}`
          log(stats.lastError)
          break
        }
      }

      discovered = scheduled.length
      catchupPending = scheduled.length
      const minFreshMs = Math.max(15, refreshMinutes || 15) * 60_000
      const recheckMinAgeMs = recheckMinAgeHours * 3600_000

      for (const item of scheduled) {
        catchupPending = Math.max(0, catchupPending - 1)
        const file = rankFilePath(item.id, item.ep)
        const looked = fs.existsSync(file) ? fs.statSync(file).mtimeMs : lookedAt.get(`${item.id}:${item.ep}`)
        const exists = looked !== undefined
        const ageMs = exists ? nowFn() - looked : Infinity
        const isNewSinceCursor = item.airingAt > cursorSec
        const inRecheckWindow = item.airingAt >= recheckFromSec

        let shouldBuild = false
        if (!exists) {
          shouldBuild = true
        } else if (isNewSinceCursor && ageMs >= minFreshMs) {
          shouldBuild = true
        } else if (inRecheckWindow && ageMs >= recheckMinAgeMs) {
          shouldBuild = true
        }

        if (thinUntil.get(`${item.id}:${item.ep}`) > nowFn()) shouldBuild = false // just asked, and nothing better was found

        if (shouldBuild) {
          try {
            const res = await buildEpisode(item.id, item.ep, { media: item.media, fresh: true })
            if (res) {
              built++
              catchupState.caughtUpTotal++
            }
          } catch (err) {
            stats.lastError = `catchup ${item.id}:${item.ep}: ${String(err?.message || err)}`
          }
          if (yieldMs > 0) await new Promise((r) => setTimeout(r, yieldMs))
        }

        // Advance and checkpoint cursor per episode so mid-catchup shutdowns resume losslessly.
        if (item.airingAt > catchupState.lastCatchupAt) {
          catchupState.lastCatchupAt = item.airingAt
          saveCatchupState(catchupState)
        }
      }

      if (discoveryOk && nowSec > catchupState.lastCatchupAt) {
        catchupState.lastCatchupAt = nowSec
      }
      catchupState.lastCatchupRunAt = new Date(nowFn()).toISOString()
      saveCatchupState(catchupState)
      stats.cachedFiles = countDiskFiles()
      if (built) log(`lossless catch-up complete: ${built}/${discovered} episode(s) built (cursor: ${new Date(catchupState.lastCatchupAt * 1000).toISOString()})`)
      return { built, discovered, lastCatchupAt: catchupState.lastCatchupAt }
    } finally {
      catchupRunning = false
      catchupPending = 0
    }
  }

  /** Pre-build currently airing episodes (with lossless offline catch-up) and watched AniList shows. */
  async function prebuildSweep () {
    if (!hasSources) return { built: 0, skipped: 'no SOURCES_URL or FEED_URLS configured' }
    let built = 0
    if (prebuildAiring && catchupEnabled) {
      const cu = await catchupSweep()
      built += Number(cu?.built) || 0
    }
    const targets = new Map()
    const addTarget = (media, ep) => {
      const id = Number(media?.id)
      const n = Number(ep)
      if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(n) || n <= 0) return
      if (!targets.has(`${id}:${n}`)) targets.set(`${id}:${n}`, { id, ep: n, media })
    }

    try {
      if (anilistUser) {
        const data = await queryAniList(ANILIST_USER_LIST_QUERY, { userName: anilistUser }, fetchImpl)
        for (const list of data?.MediaListCollection?.lists || []) {
          for (const entry of list?.entries || []) {
            const m = entry?.media
            if (!m) continue
            const nextEp = (Number(entry.progress) || 0) + 1
            addTarget(m, nextEp)
          }
        }
      }
      if (prebuildAiring) {
        const data = await queryAniList(ANILIST_AIRING_QUERY, { perPage: prebuildLimit }, fetchImpl)
        for (const m of data?.Page?.media || []) {
          const latestAired = m?.nextAiringEpisode?.episode ? Math.max(1, m.nextAiringEpisode.episode - 1) : 1
          addTarget(m, latestAired)
        }
      }
      for (const id of watchIds) {
        const m = await resolveMedia(id).catch(() => null)
        if (!m) continue
        const latestAired = m?.nextAiringEpisode?.episode ? Math.max(1, m.nextAiringEpisode.episode - 1) : 1
        addTarget(m, latestAired)
      }
    } catch (err) {
      stats.lastError = String(err?.message || err)
      log('prebuild discovery error:', stats.lastError)
    }

    for (const t of targets.values()) {
      try {
        // Skip episodes already freshly cached on disk so restarts don't block the event loop unnecessarily.
        if (thinUntil.get(`${t.id}:${t.ep}`) > nowFn()) continue
        const file = rankFilePath(t.id, t.ep)
        const minRefreshMs = Math.max(15, refreshMinutes || 15) * 60_000
        if (fs.existsSync(file)) {
          const ageMs = Date.now() - fs.statSync(file).mtimeMs
          if (ageMs < minRefreshMs) continue
        }
        const res = await buildEpisode(t.id, t.ep, { media: t.media, fresh: true })
        if (res) built++
        await new Promise((r) => setTimeout(r, 200))
      } catch (err) {
        stats.lastError = String(err?.message || err)
      }
    }
    stats.lastPrebuildAt = new Date().toISOString()
    stats.lastPrebuildBuilt = built
    stats.cachedFiles = countDiskFiles()
    if (built) log(`prebuild sweep complete: ${built} episode(s) ready on disk`)
    return { built }
  }

  function sendJson (req, res, status, obj, extraHeaders = {}) {
    const body = typeof obj === 'string' ? obj : JSON.stringify(obj)
    const wantsGz = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      'x-content-type-options': 'nosniff',
      ...extraHeaders
    }
    if (wantsGz && body.length > 512) {
      headers['content-encoding'] = 'gzip'
      res.writeHead(status, headers)
      return res.end(zlib.gzipSync(Buffer.from(body, 'utf8')))
    }
    res.writeHead(status, headers)
    return res.end(body)
  }

  /** `stale`: a live lookup may have a better answer. */
  function sendCached (req, res, entry, stale = false) {
    const wantsGz = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': stale ? 'no-store' : 'public, max-age=60',
      'x-content-type-options': 'nosniff',
      'x-local-cache': entry.cacheSource || 'hit',
      ...(stale ? { 'x-local-stale': '1', 'access-control-expose-headers': 'x-local-stale' } : {})
    }
    if (wantsGz) {
      headers['content-encoding'] = 'gzip'
      res.writeHead(200, headers)
      return res.end(entry.gz)
    }
    res.writeHead(200, headers)
    return res.end(entry.json)
  }

  function applyPrefsToEntry (id, entry, prefs) {
    if (!entry || !hasActiveViewerPrefs(prefs)) return entry
    try {
      const parsed = JSON.parse(entry.json)
      const media = mediaCache.get(id)?.media || null
      const menu = seedStore?.ready ? seedStore.readWorkMenu?.(id) : null
      const shaped = applyViewerPrefs(parsed, prefs, {
        duration: Number(media?.duration) || 24,
        isAdultMedia: Boolean(media?.isAdult || menu?.isAdult)
      })
      const json = JSON.stringify(shaped)
      const gz = zlib.gzipSync(Buffer.from(json, 'utf8'))
      return { ...entry, json, gz }
    } catch {
      return entry
    }
  }

  async function readBody (req) {
    const chunks = []
    let bytes = 0
    for await (const chunk of req) {
      bytes += chunk.length
      if (bytes > 65536) throw new Error('body too large')
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
      const parts = url.pathname.split('/').filter(Boolean)

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type'
        })
        return res.end()
      }

      if (req.method === 'GET' && parts.length === 1 && (parts[0] === 'health.json' || parts[0] === 'healthz')) {
        return sendJson(req, res, 200, {
          ok: true,
          mode: 'local-prebuilder',
          feedConfigured: hasSources,
          sourcesUrl: sourcesUrl || null,
          seedReady: seedStore.ready,
          seedImporting,
          seederRefresh: seederRefresher.stats(),
          catchup: {
            enabled: catchupEnabled,
            running: catchupRunning,
            pending: catchupPending,
            lastCatchupAt: catchupState.lastCatchupAt ? new Date(catchupState.lastCatchupAt * 1000).toISOString() : null,
            lastCatchupRunAt: catchupState.lastCatchupRunAt,
            caughtUpTotal: catchupState.caughtUpTotal
          },
          ...stats,
          seedEpisodes: seedStore.count,
          seedEpisodeMenus: seedStore.episodeMenusCount,
          seedHashes: seedStore.hashesCount
        })
      }

      if (req.method === 'GET' && parts.length === 1 && parts[0] === 'site.json') {
        await refreshManifestTrackers()
        const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http'
        const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || `${host}:${port}`).split(',')[0].trim()
        const origin = `${proto}://${reqHost}`
        return sendJson(req, res, 200, {
          brand: { name: siteName, origin },
          features: {
            releases: true,
            listFiles: false,
            rank: true,
            rankStream: true,
            requests: true,
            recent: true,
            stats: false,
            openapi: false,
            rss: false,
            torznab: false,
            mirrors: false,
            seeders: seederRefresher.enabled,
            existence: false,
            nzb: false,
            delays: false,
            syoboi: false
          },
          endpoints: {
            rank: '/rank',
            rankStream: '/rank/stream',
            requests: '/requests',
            latest: '/latest.json',
            health: '/health.json',
            episode: '/anime/anilist/{id}/{ep}.json',
            release: '/releases/{btih}'
          },
          trackers: effectiveTrackers(),
          copy: {}
        })
      }

      if (req.method === 'GET' && parts.length === 1 && parts[0] === 'index.json') {
        const indexPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../index.json')
        if (fs.existsSync(indexPath)) {
          const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http'
          const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || `${host}:${port}`).split(',')[0].trim()
          const origin = `${proto}://${reqHost}`
          const manifest = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
          const rewritten = manifest.map((entry) => ({
            ...entry,
            update: origin,
            settings: Array.isArray(entry.settings)
              ? entry.settings.map((s) => (s?.key === 'indexUrl' ? { ...s, default: origin, placeholder: origin } : s))
              : entry.settings
          }))
          return sendJson(req, res, 200, rewritten)
        }
      }

      if (req.method === 'GET' && parts.length === 2 && parts[0] === 'sources' && parts[1] === 'release-index.js') {
        const bundlePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../sources/release-index.js')
        if (fs.existsSync(bundlePath)) {
          const js = fs.readFileSync(bundlePath)
          res.writeHead(200, {
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': 'no-cache',
            'access-control-allow-origin': '*',
            'content-length': js.length
          })
          return res.end(js)
        }
      }

      if (req.method === 'GET' && parts.length === 1 && parts[0] === 'latest.json') {
        if (seederRefresher && typeof seederRefresher.get === 'function') {
          for (const ev of recentEvents) {
            for (const key of ['lead', 'newest']) {
              const row = ev?.[key]
              if (row?.hash) {
                const live = seederRefresher.get(row.hash)
                if (live && Number.isSafeInteger(live.seeders)) row.seeders = live.seeders
              }
            }
          }
        }
        return sendJson(req, res, 200, { updatedAt: stats.lastPrebuildAt || stats.startedAt, events: recentEvents })
      }

      // Additive delta sync stream for clients maintaining an emergency local fallback cache:
      // GET /sync/delta.ndjson?since=<epochMs>&limit=<n>
      if (req.method === 'GET' && parts.length === 2 && parts[0] === 'sync' && parts[1] === 'delta.ndjson') {
        const sinceRaw = Number(url.searchParams.get('since') || 0)
        const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0
        const limitRaw = Number(url.searchParams.get('limit') || 250)
        const limit = Math.max(1, Math.min(500, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 250))
        const root = path.join(dataDir, 'anilist')
        const items = []
        const moment = Math.floor(nowFn())
        let turn = performance.now()
        const letOthers = async () => { // thousands of folders are no reason for a viewer to wait
          if (performance.now() - turn < 15) return
          await new Promise((resolve) => setImmediate(resolve))
          turn = performance.now()
        }
        if (fs.existsSync(root)) {
          for (const d of await fs.promises.readdir(root, { withFileTypes: true })) {
            await letOthers()
            if (!d.isDirectory()) continue
            const id = Number(d.name)
            if (!Number.isSafeInteger(id) || id <= 0) continue
            for (const { ep, mtimeMs, file } of cachedFiles(path.join(root, d.name), moment)) {
              // The last moments may still get more files (a disk's clock lags a little): they come with the next request
              if (mtimeMs >= Math.floor(since) && mtimeMs <= moment - 50) items.push({ id, ep, mtimeMs, at: mtimeMs + ((id * 31 + ep) % 4095 + 1) / 4096, file })
            }
          }
        }
        // A file's cursor lies between its moment and the next one (a double holds 4096 steps of a millisecond here) and depends on nothing but
        // the file: a batch can end within a moment, and what others do meanwhile moves nobody. The few files on one step (of 10,000 restored in one
        // moment, 2 or 3) come together, also over the limit
        items.sort((a, b) => (a.at - b.at) || (a.id - b.id) || (a.ep - b.ep))
        const lines = []
        let nextSince = since
        let hasMore = false
        let bytes = 0
        for (const it of items) {
          if (it.at <= since) continue
          if ((lines.length >= limit || bytes >= deltaMaxBytes) && it.at > nextSince) { hasMore = true; break }
          nextSince = it.at // also when it cannot be read: passed over, never waited on
          await letOthers()
          try {
            const raw = zlib.gunzipSync(fs.readFileSync(it.file), { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8')
            let payload = JSON.parse(raw)
            if (!payload || !payload.sections) continue
            const known = holdsMore(payload) ? null : await readCached(it.id, it.ep, { thin: true }) // what the seed has beside it, as a reader gets it
            if (known) payload = JSON.parse(known.json)
            bytes += Buffer.byteLength(known?.json || raw)
            lines.push(JSON.stringify({ type: 'ep', id: it.id, ep: it.ep, mtimeMs: it.mtimeMs, payload }))
          } catch {}
        }
        lines.push(JSON.stringify({
          type: 'done',
          serverTime: Date.now(),
          since,
          nextSince,
          hasMore,
          count: lines.length
        }))
        const bodyBuf = Buffer.from(lines.join('\n') + '\n', 'utf8')
        const wantsGz = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))
        const headers = {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
          'x-content-type-options': 'nosniff'
        }
        if (wantsGz && bodyBuf.length > 512) {
          headers['content-encoding'] = 'gzip'
          res.writeHead(200, headers)
          return res.end(await new Promise((resolve, reject) => zlib.gzip(bodyBuf, (e, b) => e ? reject(e) : resolve(b))))
        }
        res.writeHead(200, headers)
        return res.end(bodyBuf)
      }

      // Release metadata lookup by torrent infohash (btih): GET /releases/{btih}
      if (req.method === 'GET' && parts.length === 2 && parts[0] === 'releases' && /^[0-9a-f]{40}$/i.test(parts[1])) {
        const btih = parts[1].toLowerCase()
        const hit = liveReleaseByHash.get(btih) || seedStore?.lookupReleaseByHash?.(btih) || null
        if (!hit) {
          return sendJson(req, res, 404, { error: 'release not indexed', btih })
        }
        const mediaEntry = mediaCache.get(Number(hit.anilistId))?.media
        const animeTitle = mediaEntry?.title?.english || mediaEntry?.title?.romaji || mediaEntry?.title?.userPreferred || null
        return sendJson(req, res, 200, animeTitle ? { ...hit, animeTitle } : hit)
      }

      // Live/cached seeder count for a single release hash: GET /releases/{btih}/seeders
      if (req.method === 'GET' && parts.length === 3 && parts[0] === 'releases' && parts[2] === 'seeders' && /^[0-9a-f]{40}$/i.test(parts[1])) {
        const btih = parts[1].toLowerCase()
        const hit = seederRefresher.get(btih)
        if (!hit) {
          seederRefresher.enqueue([{ btih }])
          return sendJson(req, res, 404, { error: 'no cached seeder count yet', btih, queued: seederRefresher.enabled })
        }
        return sendJson(req, res, 200, { btih, seeders: hit.seeders, downloads: hit.downloads, checkedAt: hit.at, sources: hit.sources })
      }

      // Fast Blu-ray bonus / subtitle / audio / OST companion lookup: GET /anime/anilist/{id}/bonuses.json
      if (req.method === 'GET' && parts[0] === 'anime' && parts[1] === 'anilist' && parts.length === 4 && parts[3] === 'bonuses.json') {
        const id = Number(parts[2])
        if (Number.isSafeInteger(id) && id > 0) {
          const bonuses = seedStore?.getBonuses?.(id) || null
          return sendJson(req, res, bonuses ? 200 : 404, bonuses ? { anilistId: id, bonuses } : { error: 'no bonuses indexed', anilistId: id })
        }
      }

      // Fast pre-built episode read: GET /anime/anilist/{id}/{ep}.rank.json or .json
      if (req.method === 'GET' && parts[0] === 'anime' && parts[1] === 'anilist' && parts.length === 4) {
        const id = Number(parts[2])
        const m = /^(\d+)\.(rank\.json|json)$/.exec(parts[3])
        if (Number.isSafeInteger(id) && id > 0 && m) {
          const ep = Number(m[1])
          const cached = await readCached(id, ep)
          if (cached) return sendCached(req, res, cached)
          if (url.searchParams.get('cachedOnly') === '1') {
            const possible = await readCached(id, ep, { thin: true })
            // Shown at once; the app asks for a live lookup itself while this says that one is due
            if (possible) return sendCached(req, res, possible, hasSources && !(thinUntil.get(`${id}:${ep}`) > nowFn()))
            return sendJson(req, res, 404, { error: 'cache miss', cachedOnly: true })
          }
          if (!hasSources) return sendJson(req, res, 404, { error: 'no cached file yet and no sources configured' })
          const built = await buildEpisode(id, ep)
          if (built) return sendCached(req, res, built)
          return sendJson(req, res, 404, { error: 'not found' })
        }
      }

      // Streaming ranked response (NDJSON): instant done on cache/seed hit, live progress + partial results on miss
      if (req.method === 'POST' && parts.length === 2 && parts[0] === 'rank' && parts[1] === 'stream') {
        const body = await readBody(req)
        const id = Number(body?.anilistId)
        const ep = Number(body?.episode) || 1
        const resolution = normalizeResolution(body?.prefs?.resolution)
        const wantFresh = body?.fresh === true
        if (!Number.isSafeInteger(id) || id <= 0) return sendJson(req, res, 400, { error: 'anilistId required' })
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'x-content-type-options': 'nosniff'
        })
        const writeLine = (obj) => {
          if (!res.writableEnded && !res.destroyed) {
            try { res.write(JSON.stringify(obj) + '\n') } catch {}
          }
        }
        const epKey = `${id}:${ep}`
        const freshLimited = wantFresh && (
          (freshCooldownMs > 0 && nowFn() - (lastFreshAt.get(epKey) || 0) < freshCooldownMs) ||
          activeFreshBuilds >= maxConcurrentFresh
        )
        const fresh = wantFresh && !freshLimited
        if (!fresh) {
          const cached = await readCached(id, ep)
          if (cached) {
            const shaped = applyPrefsToEntry(id, cached, body?.prefs)
            writeLine({ type: 'done', list: JSON.parse(shaped.json) })
            return res.end()
          }
          if (freshLimited) {
            writeLine({ type: 'error', error: 'fresh refresh rate limited; retry shortly' })
            return res.end()
          }
        }
        if (!hasSources) {
          writeLine({ type: 'error', error: 'no sources configured on local server' })
          return res.end()
        }
        if (fresh) {
          if (lastFreshAt.size > 5000) lastFreshAt.clear()
          lastFreshAt.set(epKey, nowFn())
          activeFreshBuilds++
        }
        try {
          // Never trust client-supplied `body.query.media`: always resolve authoritative metadata by `anilistId`
          // so cross-origin clients cannot poison the shared episode cache.
          const built = await buildEpisode(id, ep, {
            media: null,
            resolution,
            fresh,
            onProgress: (evt) => writeLine({ type: 'progress', ...evt }),
            onPartial: (list) => {
              const outList = hasActiveViewerPrefs(body?.prefs) ? applyViewerPrefs(list, body.prefs) : list
              writeLine({ type: 'partial', list: outList })
            }
          })
          if (built) {
            const shaped = applyPrefsToEntry(id, built, body?.prefs)
            writeLine({ type: 'done', list: JSON.parse(shaped.json) })
          } else writeLine({ type: 'error', error: 'no results' })
        } catch (err) {
          writeLine({ type: 'error', error: String(err?.message || err) })
        } finally {
          if (fresh) activeFreshBuilds = Math.max(0, activeFreshBuilds - 1)
        }
        return res.end()
      }

      // On-demand ranked response (serves from cache in <5 ms when pre-built unless `fresh: true`)
      if (req.method === 'POST' && parts.length === 1 && parts[0] === 'rank') {
        const body = await readBody(req)
        const id = Number(body?.anilistId)
        const ep = Number(body?.episode) || 1
        const resolution = normalizeResolution(body?.prefs?.resolution)
        const wantFresh = body?.fresh === true
        if (!Number.isSafeInteger(id) || id <= 0) return sendJson(req, res, 400, { error: 'anilistId required' })
        const epKey = `${id}:${ep}`
        const freshLimited = wantFresh && (
          (freshCooldownMs > 0 && nowFn() - (lastFreshAt.get(epKey) || 0) < freshCooldownMs) ||
          activeFreshBuilds >= maxConcurrentFresh
        )
        const fresh = wantFresh && !freshLimited
        if (!fresh) {
          const cached = await readCached(id, ep)
          if (cached) return sendCached(req, res, applyPrefsToEntry(id, cached, body?.prefs))
          if (freshLimited) return sendJson(req, res, 429, { error: 'fresh refresh rate limited; retry shortly' })
        }
        if (!hasSources) return sendJson(req, res, 404, { error: 'no sources configured on local server' })
        if (fresh) {
          if (lastFreshAt.size > 5000) lastFreshAt.clear()
          lastFreshAt.set(epKey, nowFn())
          activeFreshBuilds++
        }
        try {
          // Never trust client-supplied `body.query.media`: always resolve authoritative metadata by `anilistId`.
          const built = await buildEpisode(id, ep, { media: null, resolution, fresh })
          if (built) return sendCached(req, res, applyPrefsToEntry(id, built, body?.prefs))
          return sendJson(req, res, 404, { error: 'no results' })
        } finally {
          if (fresh) activeFreshBuilds = Math.max(0, activeFreshBuilds - 1)
        }
      }

      // Queue pre-build ahead of time
      if (req.method === 'POST' && parts.length === 1 && parts[0] === 'requests') {
        const body = await readBody(req)
        const id = Number(body?.anilistId)
        const ep = Number(body?.episode) || 1
        if (!Number.isSafeInteger(id) || id <= 0) return sendJson(req, res, 400, { error: 'anilistId required' })
        const cached = await readCached(id, ep)
        if (cached) return sendJson(req, res, 200, { cached: true, episode: JSON.parse(cached.json) })
        enqueue(id, ep)
        return sendJson(req, res, 202, { queued: true, retryAfterSeconds: 5, poll: `/anime/anilist/${id}/${ep}.rank.json`, queue: { position: queue.length, estimatedWaitSeconds: queue.length * 3 } })
      }

      return sendJson(req, res, 404, {
        error: 'not found',
        mode: 'local-prebuilder',
        routes: ['GET /health.json', 'GET /site.json', 'GET /latest.json', 'GET /releases/{btih}', 'GET /anime/anilist/{id}/{ep}.rank.json', 'POST /rank', 'POST /rank/stream', 'POST /requests']
      })
    } catch (err) {
      return sendJson(req, res, 500, { error: String(err?.message || err) })
    }
  })

  return {
    server,
    buildEpisode,
    catchupSweep,
    prebuildSweep,
    refreshSeed,
    readCached,
    writeCached,
    seederRefresher,
    stats,
    async start () {
      await new Promise((resolve) => server.listen(port, host, resolve))
      const addr = server.address()
      const boundPort = typeof addr === 'object' && addr ? addr.port : port
      log(`listening on http://${host}:${boundPort} (cache: ${dataDir}, seed: ${seedStore.count} eps, sources: ${hasSources ? (sourcesUrl || 'FEED_URLS') : 'not set'})`)
      if (sourcesUrl) refreshManifestTrackers().catch(() => {})
      if (seedStore.ready && !seedStore.hashesCount) {
        setTimeout(() => seedStore.ensureBtihIndex().catch(() => {}), 50).unref()
      }
      if (seedStore.ready && !seedStore.recentCount) {
        setTimeout(() => {
          seedStore.ensureRecentIndex()
            .then((n) => {
              if (n > 0) {
                const added = hydrateRecentEventsFromSeed()
                if (added > 0) log(`recent feed hydrated from seed: +${added} releases (${recentEvents.length} total)`)
              }
            })
            .catch(() => {})
        }, 150).unref()
      }
      setTimeout(() => hydrateLiveHashIndex().catch(() => {}), 100).unref()
      if (seedUrl && !seedStore.ready && !seedImporting) {
        refreshSeed()
      } else if (seedCheckHours > 0) {
        seedSoon = setTimeout(refreshSeed, opts.seedFirstCheckMs ?? 60_000)
        seedSoon.unref()
      }
      if (seedCheckHours > 0 && seedUrl && !seedMetaUrl) log('SEED_META_URL is not set: a newer seed at SEED_URL cannot be told from ours and is not fetched')
      if (seedCheckHours > 0) {
        seedTimer = setInterval(refreshSeed, seedCheckHours * 3600_000)
        seedTimer.unref()
      }
      if (refreshMinutes > 0 && hasSources) {
        setTimeout(() => prebuildSweep().catch(() => {}), 30_000).unref()
        prebuildTimer = setInterval(() => prebuildSweep().catch(() => {}), refreshMinutes * 60_000)
        prebuildTimer.unref()
      }
      return { host, port: boundPort }
    },
    async stop () {
      if (prebuildTimer) clearInterval(prebuildTimer)
      if (seedTimer) clearInterval(seedTimer)
      clearTimeout(seedSoon)
      stopped = true
      seederRefresher.stop()
      seedStore.close()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createLocalIndexServer()
  app.start().catch((err) => {
    console.error('[local-index] failed to start:', err)
    process.exit(1)
  })
}

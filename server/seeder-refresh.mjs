/**
 * Lightweight, zero-dependency live BitTorrent tracker seeder refresher for `local-index.mjs`.
 *
 * Keeps seeder counts fresh for both seed-backed and live-built episodes using:
 *   - Authoritative HTTP scrapes (`nyaa.tracker.wf`, `sukebei.tracker.wf`) strictly capped at 20 hashes/request
 *     (Nyaa rejects >= 26 hashes with HTTP 505).
 *   - Parallel public BEP-15 UDP tracker scrapes (`opentrackr`, `open.stealth.si`, `tracker.torrent.eu.org`, `open.demonii.com`).
 *   - Age-banded TTL cache persisted on disk so served responses stay sub-millisecond and non-blocking.
 */
import dgram from 'node:dgram'
import dns from 'node:dns/promises'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const HEX40 = /^[0-9a-f]{40}$/i
const PROTOCOL_ID = 0x41727101980n

export const NYAA_HTTP_BATCH_SIZE = 20
export const SUKEBEI_HTTP_BATCH_SIZE = 20
export const FRESH_UPLOAD_ZERO_WINDOW_MS = 15 * MIN

export const AUTHORITATIVE_HTTP_TRACKERS = new Set(['nyaa.tracker.wf', 'sukebei.tracker.wf'])

export const HTTP_TRACKERS = [
  { name: 'nyaa.tracker.wf', url: 'http://nyaa.tracker.wf:7777/scrape', batchSize: NYAA_HTTP_BATCH_SIZE, site: 'nyaa' },
  { name: 'sukebei.tracker.wf', url: 'http://sukebei.tracker.wf:8888/scrape', batchSize: SUKEBEI_HTTP_BATCH_SIZE, site: 'sukebei' }
]

export const UDP_TRACKERS = [
  { host: 'tracker.opentrackr.org', port: 1337, batchSize: 70 },
  { host: 'open.stealth.si', port: 80, batchSize: 70 },
  { host: 'tracker.torrent.eu.org', port: 451, batchSize: 70 },
  { host: 'open.demonii.com', port: 1337, batchSize: 37 }
]

export const SEEDER_AGE_BANDS = [
  { upTo: 3 * HOUR, every: 15 * MIN },
  { upTo: DAY, every: HOUR },
  { upTo: 7 * DAY, every: DAY },
  { upTo: 30 * DAY, every: 2 * DAY },
  { upTo: 90 * DAY, every: 7 * DAY },
  { upTo: Infinity, every: 30 * DAY }
]

export function ttlForRelease ({ uploaded = null, seeders = null, nowMs = Date.now() } = {}) {
  const upMs = typeof uploaded === 'number'
    ? (uploaded < 1e12 ? uploaded * 1000 : uploaded)
    : Date.parse(uploaded || '')
  let every = SEEDER_AGE_BANDS[SEEDER_AGE_BANDS.length - 1].every
  if (Number.isFinite(upMs) && upMs > 0) {
    const age = Math.max(0, nowMs - upMs)
    for (const band of SEEDER_AGE_BANDS) {
      if (age < band.upTo) { every = band.every; break }
    }
  }
  // Recheck dead/unknown swarms at least daily so revived torrents recover quickly.
  if (seeders === 0 || seeders == null) return Math.min(every, DAY)
  return every
}

/**
 * True when `seeders === 0` was read from an upload less than 15 minutes old,
 * before Nyaa's tracker stats have populated.
 */
export function isPrematureZero (seeders, uploaded, nowMs = Date.now()) {
  if (seeders !== 0) return false
  const upMs = typeof uploaded === 'number'
    ? (uploaded < 1e12 ? uploaded * 1000 : uploaded)
    : Date.parse(uploaded || '')
  if (!Number.isFinite(upMs) || upMs <= 0) return false
  const age = nowMs - upMs
  return age >= -5 * MIN && age < FRESH_UPLOAD_ZERO_WINDOW_MS
}

function hexToRawUrlEncoded (hex) {
  let out = ''
  for (let i = 0; i < hex.length; i += 2) out += '%' + hex.slice(i, i + 2).toUpperCase()
  return out
}

export function bdecodeScrape (buf, state = { i: 0 }) {
  const ch = buf[state.i]
  if (ch === 105) {
    state.i++
    const e = buf.indexOf(101, state.i)
    if (e < 0) throw new Error('Invalid bencode int')
    const val = Number(buf.subarray(state.i, e).toString('ascii'))
    state.i = e + 1
    return val
  }
  if (ch === 108) {
    state.i++
    const list = []
    while (buf[state.i] !== 101 && state.i < buf.length) list.push(bdecodeScrape(buf, state))
    state.i++
    return list
  }
  if (ch === 100) {
    state.i++
    const obj = new Map()
    while (buf[state.i] !== 101 && state.i < buf.length) {
      const k = bdecodeScrape(buf, state)
      const v = bdecodeScrape(buf, state)
      obj.set(k, v)
    }
    state.i++
    return obj
  }
  const colon = buf.indexOf(58, state.i)
  if (colon < 0) throw new Error('Invalid bencode string')
  const len = Number(buf.subarray(state.i, colon).toString('ascii'))
  state.i = colon + 1
  const raw = buf.subarray(state.i, state.i + len)
  state.i += len
  return raw
}

export async function scrapeHttpTrackerBatch (baseUrl, hashes, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  if (!Array.isArray(hashes) || !hashes.length) return new Map()
  if (hashes.length > NYAA_HTTP_BATCH_SIZE) {
    throw new Error(`HTTP scrape batch size ${hashes.length} exceeds max ${NYAA_HTTP_BATCH_SIZE}`)
  }
  const qs = hashes.map((h) => `info_hash=${hexToRawUrlEncoded(h)}`).join('&')
  try {
    const res = await fetchImpl(`${baseUrl}?${qs}`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': 'qBittorrent/4.6.7' }
    })
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    const decoded = bdecodeScrape(buf)
    if (!(decoded instanceof Map)) return null
    let filesMap = null
    for (const [k, v] of decoded.entries()) {
      if (Buffer.isBuffer(k) && k.toString('ascii') === 'files' && v instanceof Map) {
        filesMap = v
        break
      }
    }
    if (!filesMap) return null
    const out = new Map()
    for (const [k, v] of filesMap.entries()) {
      if (!Buffer.isBuffer(k) || k.length !== 20 || !(v instanceof Map)) continue
      const btih = k.toString('hex').toLowerCase()
      let seeders = null
      let leechers = null
      let completed = null
      for (const [fk, fv] of v.entries()) {
        const ks = Buffer.isBuffer(fk) ? fk.toString('ascii') : String(fk)
        if (ks === 'complete' && Number.isSafeInteger(fv) && fv >= 0) seeders = fv
        else if (ks === 'incomplete' && Number.isSafeInteger(fv) && fv >= 0) leechers = fv
        else if (ks === 'downloaded' && Number.isSafeInteger(fv) && fv >= 0) completed = fv
      }
      if (seeders != null) out.set(btih, { seeders, leechers: leechers ?? 0, completed: completed ?? 0 })
    }
    return out
  } catch {
    return null
  }
}

export async function scrapeUdpTrackerBatch (host, port, hashes, { batchSize = 70, timeoutMs = 3500 } = {}) {
  const results = new Map()
  if (!Array.isArray(hashes) || !hashes.length) return results
  let ip
  try {
    ip = (await dns.lookup(host, { family: 4 })).address
  } catch {
    return results
  }

  const sock = dgram.createSocket('udp4')
  sock.unref()
  const pending = new Map()
  sock.on('message', (msg) => {
    if (msg.length < 8) return
    const txId = msg.readUInt32BE(4)
    const entry = pending.get(txId)
    if (entry) {
      clearTimeout(entry.timer)
      pending.delete(txId)
      entry.resolve(msg)
    }
  })
  sock.on('error', () => {})

  const sendReq = (pkt, txId) => new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(txId); resolve(null) }, timeoutMs)
    timer.unref?.()
    pending.set(txId, { resolve, timer })
    sock.send(pkt, port, ip, (err) => {
      if (err) { clearTimeout(timer); pending.delete(txId); resolve(null) }
    })
  })

  try {
    let connId = null
    for (let attempt = 0; attempt < 2 && connId === null; attempt++) {
      const txId = crypto.randomBytes(4).readUInt32BE(0)
      const req = Buffer.alloc(16)
      req.writeBigUInt64BE(PROTOCOL_ID, 0)
      req.writeUInt32BE(0, 8)
      req.writeUInt32BE(txId, 12)
      const res = await sendReq(req, txId)
      if (res && res.length >= 16 && res.readUInt32BE(0) === 0 && res.readUInt32BE(4) === txId) {
        connId = res.readBigUInt64BE(8)
      }
    }
    if (connId === null) return results

    for (let i = 0; i < hashes.length; i += batchSize) {
      const batch = hashes.slice(i, i + batchSize)
      const txId = crypto.randomBytes(4).readUInt32BE(0)
      const req = Buffer.alloc(16 + batch.length * 20)
      req.writeBigUInt64BE(connId, 0)
      req.writeUInt32BE(2, 8)
      req.writeUInt32BE(txId, 12)
      for (let j = 0; j < batch.length; j++) Buffer.from(batch[j], 'hex').copy(req, 16 + j * 20)
      const res = await sendReq(req, txId)
      if (!res || res.length < 8 || res.readUInt32BE(0) !== 2) continue
      const n = Math.min(batch.length, Math.floor((res.length - 8) / 12))
      for (let j = 0; j < n; j++) {
        const off = 8 + j * 12
        const seeders = res.readUInt32BE(off)
        const completed = res.readUInt32BE(off + 4)
        const leechers = res.readUInt32BE(off + 8)
        results.set(batch[j], { seeders, completed, leechers })
      }
    }
  } finally {
    try { sock.close() } catch {}
  }
  return results
}

export async function defaultScrapeItems (items, { fetchImpl = fetch } = {}) {
  const byHash = new Map()
  const record = (btih, stat, source) => {
    const isAuth = AUTHORITATIVE_HTTP_TRACKERS.has(source)
    if (!isAuth && !stat.seeders && !stat.leechers && !stat.completed) return
    const prev = byHash.get(btih)
    if (!prev) {
      byHash.set(btih, { seeders: stat.seeders, leechers: stat.leechers ?? 0, downloads: stat.completed ?? 0, sources: [source] })
      return
    }
    if (stat.seeders > prev.seeders) prev.seeders = stat.seeders
    if ((stat.leechers ?? 0) > prev.leechers) prev.leechers = stat.leechers
    if ((stat.completed ?? 0) > prev.downloads) prev.downloads = stat.completed
    if (!prev.sources.includes(source)) prev.sources.push(source)
  }

  const nyaaHashes = items.filter((it) => it.host !== 'sukebei').map((it) => it.btih)
  const sukHashes = items.filter((it) => it.host === 'sukebei').map((it) => it.btih)
  const allHashes = items.map((it) => it.btih)

  const tasks = []
  for (const t of HTTP_TRACKERS) {
    const sub = t.site === 'sukebei' ? sukHashes : nyaaHashes
    if (!sub.length) continue
    tasks.push((async () => {
      for (let i = 0; i < sub.length; i += t.batchSize) {
        const map = await scrapeHttpTrackerBatch(t.url, sub.slice(i, i + t.batchSize), { fetchImpl })
        if (!map) continue
        for (const [h, st] of map.entries()) record(h, st, t.name)
      }
    })())
  }
  for (const u of UDP_TRACKERS) {
    tasks.push((async () => {
      const map = await scrapeUdpTrackerBatch(u.host, u.port, allHashes, { batchSize: u.batchSize })
      for (const [h, st] of map.entries()) record(h, st, u.host)
    })())
  }
  await Promise.allSettled(tasks)
  return byHash
}

/**
 * Create a non-blocking, disk-persisted live seeder refresher for `local-index.mjs`.
 */
export function createSeederRefresher ({
  cacheFile = null,
  enabled = true,
  fetchImpl = fetch,
  scrapeImpl = null,
  maxEntries = 100_000,
  maxQueue = 2000,
  batchPerFlush = 60,
  debounceMs = 250,
  onUpdated = null,
  now = Date.now,
  log = () => {}
} = {}) {
  const cache = new Map() // btih -> { seeders, downloads, at, sources }
  const queue = new Map() // btih -> { btih, host, uploaded, seeders }
  const attempted = new Map() // btih -> last attempt ms (prevents tight re-scrape loops when trackers don't know a hash)
  let flushTimer = null
  let saveTimer = null
  let flushing = false
  let stopped = false

  const stats = {
    enabled: Boolean(enabled),
    cached: 0,
    queued: 0,
    flushes: 0,
    scraped: 0,
    overlaid: 0,
    prematureZerosCleared: 0,
    lastAt: null,
    lastError: null
  }

  if (enabled && cacheFile && fs.existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      const entries = parsed?.byBtih && typeof parsed.byBtih === 'object' ? parsed.byBtih : parsed
      if (entries && typeof entries === 'object') {
        for (const [h, v] of Object.entries(entries)) {
          if (HEX40.test(h) && v && Number.isSafeInteger(v.seeders)) {
            cache.set(h.toLowerCase(), {
              seeders: v.seeders,
              downloads: Number.isSafeInteger(v.downloads) ? v.downloads : null,
              at: typeof v.at === 'string' ? v.at : null,
              sources: Array.isArray(v.sources) ? v.sources : []
            })
          }
        }
        stats.cached = cache.size
      }
    } catch {}
  }

  function saveNow () {
    if (!cacheFile || !enabled) return
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
      const tmp = `${cacheFile}.tmp.${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date(now()).toISOString(), byBtih: Object.fromEntries(cache) }))
      fs.renameSync(tmp, cacheFile)
    } catch {}
  }

  function scheduleSave () {
    if (!cacheFile || !enabled || stopped || saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      saveNow()
    }, 3000)
    saveTimer.unref?.()
  }

  function isStale (btih, { uploaded = null, seeders = null } = {}) {
    const h = String(btih || '').toLowerCase()
    if (!HEX40.test(h)) return false
    const nowMs = now()
    const lastAttempt = attempted.get(h) || 0
    if (lastAttempt && nowMs - lastAttempt < 10 * MIN) return false
    const hit = cache.get(h)
    if (!hit || !hit.at) return true
    const ageMs = nowMs - (Date.parse(hit.at) || 0)
    return ageMs >= ttlForRelease({ uploaded, seeders: hit.seeders ?? seeders, nowMs })
  }

  function scheduleFlush () {
    if (!enabled || stopped || flushing || flushTimer || !queue.size) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      flushNow().catch(() => {})
    }, debounceMs)
    flushTimer.unref?.()
  }

  function enqueue (items) {
    if (!enabled || stopped || !Array.isArray(items)) return 0
    let added = 0
    for (const it of items) {
      const h = String(it?.btih || it?.hash || '').toLowerCase()
      if (!HEX40.test(h)) continue
      if (queue.has(h) || queue.size >= maxQueue) continue
      if (!isStale(h, { uploaded: it.uploaded, seeders: it.seeders })) continue
      queue.set(h, { btih: h, host: String(it.host || '').toLowerCase(), uploaded: it.uploaded ?? null, seeders: it.seeders ?? null })
      added++
    }
    stats.queued = queue.size
    if (added > 0) scheduleFlush()
    return added
  }

  async function flushNow () {
    if (!enabled || stopped || flushing || !queue.size) return { scraped: 0, updated: [] }
    flushing = true
    const batch = []
    for (const [h, it] of queue) {
      batch.push(it)
      queue.delete(h)
      if (batch.length >= batchPerFlush) break
    }
    stats.queued = queue.size
    const attemptMs = now()
    for (const it of batch) {
      attempted.set(it.btih, attemptMs)
      if (attempted.size > 50_000) attempted.delete(attempted.keys().next().value)
    }

    const updated = []
    try {
      const scraper = scrapeImpl || ((list) => defaultScrapeItems(list, { fetchImpl }))
      const map = await scraper(batch)
      const atIso = new Date(now()).toISOString()
      if (map && typeof map.entries === 'function') {
        for (const [h, st] of map.entries()) {
          if (!HEX40.test(h) || !st || !Number.isSafeInteger(st.seeders)) continue
          const key = h.toLowerCase()
          const prev = cache.get(key)
          cache.delete(key)
          cache.set(key, {
            seeders: st.seeders,
            downloads: Number.isSafeInteger(st.downloads) ? st.downloads : (Number.isSafeInteger(st.completed) ? st.completed : (prev?.downloads ?? null)),
            at: atIso,
            sources: Array.isArray(st.sources) ? st.sources : []
          })
          while (cache.size > maxEntries) cache.delete(cache.keys().next().value)
          updated.push(key)
        }
      }
      stats.flushes++
      stats.scraped += updated.length
      stats.cached = cache.size
      stats.lastAt = atIso
      if (updated.length) {
        scheduleSave()
        try { onUpdated?.(updated) } catch {}
      }
      return { scraped: updated.length, updated }
    } catch (err) {
      stats.lastError = String(err?.message || err)
      log('seeder refresh error:', stats.lastError)
      return { scraped: 0, updated: [] }
    } finally {
      flushing = false
      if (queue.size > 0 && !stopped) scheduleFlush()
    }
  }

  function applyToRow (row, toQueue, nowMs) {
    if (!row || typeof row !== 'object') return false
    if (row.kind && row.kind !== 'torrent') return false
    const h = String(row.hash || row.btih || '').toLowerCase()
    if (!HEX40.test(h)) return false
    let changed = false
    const hit = cache.get(h)
    if (hit && Number.isSafeInteger(hit.seeders)) {
      if (row.seeders !== hit.seeders) {
        row.seeders = hit.seeders
        changed = true
      }
      if (row.showSeeders === false) {
        row.showSeeders = true
        changed = true
      }
      if (hit.downloads != null && (row.downloads == null || hit.downloads > row.downloads)) {
        row.downloads = hit.downloads
        changed = true
      }
      if (changed) stats.overlaid++
    } else if (isPrematureZero(row.seeders, row.uploaded, nowMs)) {
      row.seeders = null
      if ('showSeeders' in row) row.showSeeders = false
      stats.prematureZerosCleared++
      changed = true
    }
    if (enabled && isStale(h, { uploaded: row.uploaded, seeders: row.seeders })) {
      toQueue.push({ btih: h, host: row.host || row.site || '', uploaded: row.uploaded ?? null, seeders: row.seeders ?? null })
    }
    return changed
  }

  /**
   * Overlay live cached seeder counts onto a ranked payload (in-place on a parsed object)
   * and enqueue stale/unmeasured hashes for non-blocking background scraping.
   */
  function overlayPayload (payload, { enqueueStale = true } = {}) {
    if (!payload || typeof payload !== 'object') return { payload, changed: false, queued: 0 }
    const nowMs = now()
    let changed = false
    const toQueue = []
    if (payload.sections && typeof payload.sections === 'object') {
      for (const list of Object.values(payload.sections)) {
        if (!Array.isArray(list)) continue
        for (const row of list) {
          if (applyToRow(row, toQueue, nowMs)) changed = true
        }
      }
    }
    if (payload.pick && typeof payload.pick === 'object') {
      if (applyToRow(payload.pick, toQueue, nowMs)) changed = true
    }
    const queued = enqueueStale ? enqueue(toQueue) : 0
    return { payload, changed, queued }
  }

  return {
    get enabled () { return Boolean(enabled) },
    get: (btih) => cache.get(String(btih || '').toLowerCase()) || null,
    isStale,
    enqueue,
    flushNow,
    overlayPayload,
    stats: () => ({ ...stats, cached: cache.size, queued: queue.size }),
    stop () {
      stopped = true
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
      if (cache.size) saveNow()
    }
  }
}

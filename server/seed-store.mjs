/**
 * Sanitized Pixeldrain seed importer and O(1) byte-offset lookup store for `local-index.mjs`.
 * Pure Node.js 22+ (uses native `zlib.createZstdDecompress` and a streaming USTAR/PAX tar reader —
 * zero native binaries or extra npm dependencies required).
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { extractGroupPure } from '../src/parse-title.js'
import { findDangerousTorrentFiles, isDangerousTorrentFileName } from '../src/matcher/common/modules/torrentSafety.js'

export const DEFAULT_SEED_URL = 'https://pixeldrain.com/api/filesystem/qkW71xWE/seed.tar.zst'
export const DEFAULT_SEED_META_URL = 'https://pixeldrain.com/api/filesystem/qkW71xWE/seed.json'

const HEX40 = /^[0-9a-f]{40}$/i
const ANSWERS_REL = 'live/serve/live/episode-answers.jsonl'
const BONUSES_REL = 'bonuses.json'
const WORK_MENUS_REL = 'work-menus.jsonl'
const EPISODE_MENUS_REL = 'episode-menus.jsonl'
const BTIH_IDX_REL = 'btih.idx.json'
const RECENT_IDX_REL = 'recent.idx.json'
const ADDED_REL = '.swap-added.json' // while an import swaps files: those the old seed did not have

/**
 * Minimal pure-JS streaming POSIX/USTAR/GNU/PAX tar extractor.
 * Extracts only paths matching `wanted` (Set of normalized relative paths) into `outDir`.
 */
export async function extractTarStream (stream, outDir, wanted = new Set([ANSWERS_REL, BONUSES_REL, WORK_MENUS_REL])) {
  let buf = Buffer.alloc(0)
  let currentFile = null
  let remaining = 0
  let pad = 0
  let ended = false
  let nextLongName = null
  let nextPaxPath = null
  const extracted = []
  stream.once('close', () => { if (!stream.readableEnded) currentFile?.ws?.destroy(stream.errored || new Error('the download broke off')) })

  const normalizeRel = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')

  const openTarget = (rel) => {
    const dest = path.join(outDir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const tmp = `${dest}.tmp.${process.pid}`
    const ws = fs.createWriteStream(tmp)
    ws.on('error', () => {}) // told by `ws.errored` and to whoever waits
    return { rel, dest, tmp, ws }
  }

  const closeTarget = async (target) => {
    if (!target) return
    if (target.ws.destroyed) throw target.ws.errored || new Error(`cannot write ${target.rel}`)
    const finished = once(target.ws, 'finish') // rejects on an error
    target.ws.end()
    await finished
    fs.renameSync(target.tmp, target.dest)
    extracted.push(target.rel)
  }

  for await (const chunk of stream) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk

    while (buf.length > 0) {
      if (remaining > 0) {
        const take = Math.min(remaining, buf.length)
        const slice = buf.subarray(0, take)
        buf = buf.subarray(take)
        remaining -= take
        if (currentFile?.kind === 'file') {
          if (currentFile.ws.destroyed) throw currentFile.ws.errored || new Error(`cannot write ${currentFile.rel}`)
          if (!currentFile.ws.write(slice)) await once(currentFile.ws, 'drain') // rejects on an error, also when the download breaks off
        } else if (currentFile?.kind === 'meta') {
          currentFile.chunks.push(Buffer.from(slice))
        }
        if (remaining === 0) {
          if (currentFile?.kind === 'file') {
            await closeTarget(currentFile)
          } else if (currentFile?.kind === 'meta') {
            const raw = Buffer.concat(currentFile.chunks).toString('utf8')
            if (currentFile.type === 'L') {
              nextLongName = raw.replace(/\0+$/, '')
            } else if (currentFile.type === 'x') {
              const m = /\d+ path=([^\n]+)\n/.exec(raw)
              if (m) nextPaxPath = m[1]
            }
          }
          currentFile = null
        }
        continue
      }

      if (pad > 0) {
        if (buf.length < pad) break
        buf = buf.subarray(pad)
        pad = 0
        continue
      }

      if (buf.length < 512) break
      const header = buf.subarray(0, 512)
      buf = buf.subarray(512)

      // Two 512-byte zero blocks mark end-of-archive.
      let allZero = true
      for (let i = 0; i < 512; i++) {
        if (header[i] !== 0) { allZero = false; break }
      }
      if (allZero) { ended = true; continue }

      const typeByte = header[156]
      const type = typeByte === 0 ? '0' : String.fromCharCode(typeByte)
      const sizeStr = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim()
      const size = sizeStr ? parseInt(sizeStr, 8) : 0
      const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
      const prefixRaw = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
      const defaultName = prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw
      const rel = normalizeRel(nextPaxPath || nextLongName || defaultName)

      if (type === 'L' || type === 'x') {
        currentFile = { kind: 'meta', type, chunks: [] }
        remaining = size
        pad = (512 - (size % 512)) % 512
        continue
      }

      nextLongName = null
      nextPaxPath = null

      if ((type === '0' || type === '\0') && wanted.has(rel)) {
        const target = openTarget(rel)
        currentFile = { kind: 'file', ...target }
        if (size === 0) {
          await closeTarget(target)
          currentFile = null
        }
      } else {
        currentFile = null
      }
      remaining = size
      pad = (512 - (size % 512)) % 512
    }
  }
  if (remaining > 0) {
    currentFile?.ws?.destroy()
    throw new Error('the archive ends in the middle of a file')
  }
  if (!ended) throw new Error('the archive has no end') // broken off between two files

  return extracted
}

/**
 * Scan `episode-answers.jsonl` in one streaming pass and write an O(1) byte-offset index:
 * `{ "<anilistId>:<episode>": [offset, byteLength] }` (latest record with rows wins).
 */
export async function buildAnswersIndex (answersPath, indexPath) {
  const map = Object.create(null)
  const hasRows = new Set()
  let offset = 0
  let leftover = Buffer.alloc(0)
  let lines = 0

  const indexLine = (lineBuf, lineOffset) => {
    if (!lineBuf.length) return
    lines++
    // Fast header scan on the first 256 bytes avoids JSON.parse of 400 MB on startup/import.
    const head = lineBuf.subarray(0, Math.min(256, lineBuf.length)).toString('utf8')
    const idM = /"anilistId":(\d+)/.exec(head)
    const epM = /"episode":(\d+)/.exec(head)
    if (!idM || !epM) return
    const key = `${idM[1]}:${epM[1]}`
    const emptyRows = head.includes('"rows":[]')
    // Prefer a record with non-empty rows over an empty one; otherwise keep the newest line.
    if (!emptyRows || !hasRows.has(key)) {
      map[key] = [lineOffset, lineBuf.length]
      if (!emptyRows) hasRows.add(key)
    }
  }

  for await (const chunk of fs.createReadStream(answersPath, { highWaterMark: 1024 * 1024 })) {
    const combined = leftover.length ? Buffer.concat([leftover, chunk]) : chunk
    let start = 0
    while (true) {
      const nl = combined.indexOf(10, start)
      if (nl < 0) break
      let end = nl
      if (end > start && combined[end - 1] === 13) end--
      indexLine(combined.subarray(start, end), offset + start)
      start = nl + 1
    }
    offset += start
    leftover = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0)
  }
  if (leftover.length) indexLine(leftover, offset)

  const keys = Object.keys(map)
  const tmp = `${indexPath}.tmp.${process.pid}`
  fs.mkdirSync(path.dirname(indexPath), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(map))
  fs.renameSync(tmp, indexPath)
  return { lines, episodesIndexed: keys.length, withRows: hasRows.size }
}

/**
 * Scan `work-menus.jsonl` in one streaming pass and write an O(1) byte-offset index:
 * `{ "<anilistId>": [offset, byteLength] }`.
 */
export async function buildWorkMenusIndex (workMenusPath, indexPath) {
  const map = Object.create(null)
  let offset = 0
  let leftover = Buffer.alloc(0)
  let lines = 0

  const indexLine = (lineBuf, lineOffset) => {
    if (!lineBuf.length) return
    lines++
    const head = lineBuf.subarray(0, Math.min(128, lineBuf.length)).toString('utf8')
    const idM = /"anilistId":(\d+)/.exec(head)
    if (!idM) return
    map[idM[1]] = [lineOffset, lineBuf.length]
  }

  for await (const chunk of fs.createReadStream(workMenusPath, { highWaterMark: 1024 * 1024 })) {
    const combined = leftover.length ? Buffer.concat([leftover, chunk]) : chunk
    let start = 0
    while (true) {
      const nl = combined.indexOf(10, start)
      if (nl < 0) break
      let end = nl
      if (end > start && combined[end - 1] === 13) end--
      indexLine(combined.subarray(start, end), offset + start)
      start = nl + 1
    }
    offset += start
    leftover = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0)
  }
  if (leftover.length) indexLine(leftover, offset)

  const keys = Object.keys(map)
  const tmp = `${indexPath}.tmp.${process.pid}`
  fs.mkdirSync(path.dirname(indexPath), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(map))
  fs.renameSync(tmp, indexPath)
  return { lines, worksIndexed: keys.length }
}

/**
 * Scan `work-menus.jsonl` and `episode-answers.jsonl` in streaming passes and write an O(1)
 * reverse lookup map: `{ "<btih>": "w:<anilistId>" | "a:<anilistId>:<episode>" }`.
 * Work menus are scanned first so batch/work-level releases resolve with full work-menu metadata;
 * episode answers fill in single-episode hashes across episodes 1..N.
 */
export async function buildBtihIndex (answersPath, workMenusPath, indexPath) {
  const map = Object.create(null)
  const btihRe = /"(?:btih|hash)":"([0-9a-f]{40})"/gi

  const scanFile = async (filePath, keyFromHead) => {
    if (!filePath || !fs.existsSync(filePath)) return
    let leftover = Buffer.alloc(0)
    const indexLine = (lineBuf) => {
      if (!lineBuf.length) return
      const head = lineBuf.subarray(0, Math.min(256, lineBuf.length)).toString('utf8')
      const ref = keyFromHead(head)
      if (!ref) return
      const text = lineBuf.toString('utf8')
      btihRe.lastIndex = 0
      let m
      while ((m = btihRe.exec(text)) !== null) {
        const h = m[1].toLowerCase()
        if (!map[h]) map[h] = ref
      }
    }
    for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
      const combined = leftover.length ? Buffer.concat([leftover, chunk]) : chunk
      let start = 0
      while (true) {
        const nl = combined.indexOf(10, start)
        if (nl < 0) break
        let end = nl
        if (end > start && combined[end - 1] === 13) end--
        indexLine(combined.subarray(start, end))
        start = nl + 1
      }
      leftover = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0)
    }
    if (leftover.length) indexLine(leftover)
  }

  await scanFile(workMenusPath, (head) => {
    const idM = /"anilistId":(\d+)/.exec(head)
    return idM ? `w:${idM[1]}` : null
  })
  await scanFile(answersPath, (head) => {
    const idM = /"anilistId":(\d+)/.exec(head)
    const epM = /"episode":(\d+)/.exec(head)
    return (idM && epM) ? `a:${idM[1]}:${epM[1]}` : null
  })

  const keys = Object.keys(map)
  const tmp = `${indexPath}.tmp.${process.pid}`
  fs.mkdirSync(path.dirname(indexPath), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(map))
  replaceFile(tmp, indexPath)
  return { hashesIndexed: keys.length }
}

/**
 * Scan `episode-answers.jsonl` (and optionally `work-menus.jsonl`) in one streaming pass and write
 * the top `limit` most recently uploaded `(anilistId, episode)` entries: `[[anilistId, episode, uploadedMs], ...]`.
 */
export async function buildRecentIndex (answersPath, workMenusPath, indexPath, { limit = 1500 } = {}) {
  const bestByKey = new Map()
  const maxAllowedMs = Date.now() + 6 * 3600_000
  const reUp = /"uploaded":"(\d{4}-\d{2}-\d{2}T[^"]+)"/g

  const scanFile = async (filePath, isWorkMenu) => {
    if (!filePath || !fs.existsSync(filePath)) return
    let leftover = Buffer.alloc(0)
    const indexLine = (lineBuf) => {
      if (!lineBuf.length) return
      const head = lineBuf.subarray(0, Math.min(256, lineBuf.length)).toString('utf8')
      const idM = /"anilistId":(\d+)/.exec(head)
      if (!idM) return
      const aid = Number(idM[1])
      if (!Number.isSafeInteger(aid) || aid <= 0) return
      let ep = 1
      if (!isWorkMenu) {
        const epM = /"episode":(\d+)/.exec(head)
        if (!epM) return
        ep = Number(epM[1])
        if (!Number.isSafeInteger(ep) || ep <= 0) return
      }
      const text = lineBuf.toString('utf8')
      reUp.lastIndex = 0
      let bestIso = ''
      let m
      while ((m = reUp.exec(text)) !== null) {
        if (m[1] > bestIso) bestIso = m[1]
      }
      if (!bestIso) return
      const ms = Date.parse(bestIso)
      if (!Number.isFinite(ms) || ms <= 0 || ms > maxAllowedMs) return
      const k = `${aid}:${ep}`
      const prev = bestByKey.get(k)
      if (!prev || ms > prev[2]) bestByKey.set(k, [aid, ep, ms])
    }
    for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
      const combined = leftover.length ? Buffer.concat([leftover, chunk]) : chunk
      let start = 0
      while (true) {
        const nl = combined.indexOf(10, start)
        if (nl < 0) break
        let end = nl
        if (end > start && combined[end - 1] === 13) end--
        indexLine(combined.subarray(start, end))
        start = nl + 1
      }
      leftover = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0)
    }
    if (leftover.length) indexLine(leftover)
  }

  await scanFile(answersPath, false)
  if (workMenusPath) await scanFile(workMenusPath, true)

  const sorted = [...bestByKey.values()].sort((a, b) => (b[2] - a[2]) || (b[1] - a[1]) || (b[0] - a[0]))
  const out = sorted.slice(0, Math.max(1, limit))
  const tmp = `${indexPath}.tmp.${process.pid}`
  fs.mkdirSync(path.dirname(indexPath), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(out))
  replaceFile(tmp, indexPath)
  return { recentIndexed: out.length, totalDated: bestByKey.size }
}

/**
 * Download, verify, extract, and index the sanitized seed snapshot into `seedDir`.
 */
/** Where a process unpacks a seed: `pnpm run seed` beside a running server has its own. */
const incomingDir = (seedDir) => path.join(path.resolve(seedDir), `.incoming.${process.pid}`)
/** Imports the seed at `seedUrl` into `seedDir`, unless that one is there already. A failed import leaves nothing behind. */
export async function importSeed (opts = {}) {
  try {
    return await importSeedFiles(opts)
  } finally {
    try { fs.rmSync(incomingDir(opts.seedDir), { recursive: true, force: true, maxRetries: 3 }) } catch {} // the next one clears it; what went wrong before matters more
  }
}

async function importSeedFiles ({
  seedUrl = DEFAULT_SEED_URL,
  seedMetaUrl = DEFAULT_SEED_META_URL,
  seedDir,
  force = false,
  fetchImpl = fetch,
  beforeSwap = null, // called when the new files are ready, right before they take the old ones' place
  log = (...a) => console.log('[seed-import]', ...a)
} = {}) {
  const dir = path.resolve(seedDir)
  fs.mkdirSync(dir, { recursive: true })
  const metaFile = path.join(dir, 'seed-meta.json')
  const indexFile = path.join(dir, 'answers.idx.json')
  const answersFile = path.join(dir, ...ANSWERS_REL.split('/'))

  let remoteMeta = null
  if (seedMetaUrl) {
    try {
      const r = await fetchImpl(seedMetaUrl, { signal: AbortSignal.timeout(15000) })
      if (r.ok) remoteMeta = await r.json()
    } catch {}
  }

  if (!force && fs.existsSync(metaFile) && fs.existsSync(indexFile) && fs.existsSync(answersFile)) {
    try {
      const localMeta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
      if (!remoteMeta?.sha256 || localMeta?.sha256 === remoteMeta.sha256) {
        return { skipped: true, alreadyUpToDate: true, ...localMeta }
      }
      // Built here (scripts/rebuild-seed.mjs says so) and not published yet. A downloaded one always gives way: a wrong date must not keep it for good
      if (localMeta?.builtHere === true && Date.parse(localMeta.generatedAt) > Date.parse(remoteMeta.generatedAt)) {
        log(`the seed in use is newer (${localMeta.generatedAt}) than the published one (${remoteMeta.generatedAt})`)
        return { skipped: true, alreadyUpToDate: true, ...localMeta }
      }
    } catch {}
  }

  try { putBackMoved(dir) } catch {} // what a killed one left: moved aside once more, its half would replace the whole old seed
  const t0 = Date.now()
  log(`downloading seed from ${seedUrl} ...`)
  const res = await fetchImpl(seedUrl, { signal: AbortSignal.timeout(1800_000) })
  if (!res.ok || !res.body) throw new Error(`Seed download failed: HTTP ${res.status}`)

  const hash = crypto.createHash('sha256')
  let bytes = 0
  const nodeStream = Readable.fromWeb(res.body)
  nodeStream.on('data', (chunk) => {
    bytes += chunk.length
    hash.update(chunk)
  })

  // Made and checked beside the seed in use: a download that breaks off or does not match leaves that one as it is
  const next = incomingDir(dir)
  for (const f of fs.readdirSync(dir)) { // its own, and what one that was killed left
    const old = path.join(dir, f)
    if (old === next || (f.startsWith('.incoming') && Date.now() - fs.statSync(old).mtimeMs > 6 * 3600_000)) fs.rmSync(old, { recursive: true, force: true })
  }
  fs.mkdirSync(next, { recursive: true })
  const nextFile = (rel) => path.join(next, ...rel.split('/'))
  const zstd = zlib.createZstdDecompress()
  nodeStream.on('error', (e) => zstd.destroy(e))
  let extracted
  try {
    extracted = await extractTarStream(nodeStream.pipe(zstd), next, new Set([ANSWERS_REL, BONUSES_REL, WORK_MENUS_REL]))
  } finally { // what cannot be read is not downloaded to its end
    nodeStream.destroy()
    zstd.destroy()
  }
  const sha256 = hash.digest('hex')
  const size = res.headers?.get?.('content-encoding') ? 0 : Number(res.headers?.get?.('content-length'))
  if (size > 0 && size !== bytes) throw new Error(`Seed download broke off: ${bytes} of ${size} bytes`)

  if (remoteMeta?.sha256 && remoteMeta.sha256 !== sha256) {
    throw new Error(`Seed SHA-256 mismatch: expected ${remoteMeta.sha256}, got ${sha256}`)
  }
  if (!extracted.includes(ANSWERS_REL) || !fs.existsSync(nextFile(ANSWERS_REL))) {
    throw new Error(`Seed archive did not contain ${ANSWERS_REL}`)
  }

  log(`extracted ${(bytes / (1024 * 1024)).toFixed(1)} MB (${sha256.slice(0, 12)}), indexing episodes ...`)
  const idx = await buildAnswersIndex(nextFile(ANSWERS_REL), path.join(next, 'answers.idx.json'))
  // One that answers nothing, or far less than the one in use, comes from a failure where it was made: it must not reach every index within a day
  let had = 0
  try { had = Number(JSON.parse(fs.readFileSync(metaFile, 'utf8')).withRows) || 0 } catch {}
  if (!idx.withRows || (had >= 1000 && idx.withRows < had / 2)) throw new Error(`the published seed answers ${idx.withRows || 0} episodes${had ? `, the one in use ${had}` : ''}: not taken over`)
  let workMenusIndexed = 0
  if (extracted.includes(WORK_MENUS_REL)) {
    const wmIdx = await buildWorkMenusIndex(nextFile(WORK_MENUS_REL), path.join(next, 'work-menus.idx.json'))
    workMenusIndexed = wmIdx.worksIndexed
  }
  const btihIdx = await buildBtihIndex(
    nextFile(ANSWERS_REL),
    extracted.includes(WORK_MENUS_REL) ? nextFile(WORK_MENUS_REL) : '',
    path.join(next, BTIH_IDX_REL)
  )
  const recentIdx = await buildRecentIndex(
    nextFile(ANSWERS_REL),
    extracted.includes(WORK_MENUS_REL) ? nextFile(WORK_MENUS_REL) : '',
    path.join(next, RECENT_IDX_REL)
  )
  const meta = {
    seedUrl,
    sha256,
    bytes,
    generatedAt: remoteMeta?.generatedAt || null,
    importedAt: new Date().toISOString(),
    elapsedSec: Math.round((Date.now() - t0) / 1000),
    ...(workMenusIndexed ? { workMenusIndexed } : {}),
    ...(btihIdx.hashesIndexed ? { hashesIndexed: btihIdx.hashesIndexed } : {}),
    ...(recentIdx.recentIndexed ? { recentIndexed: recentIdx.recentIndexed } : {}),
    ...idx
  }
  await beforeSwap?.()
  // Without its index a seed is not opened: whatever stops this between two files, the next start imports again. The old files are only moved
  // aside until the new ones stand, also where another process has them open (Windows replaces no open file)
  const files = [...extracted, ...(workMenusIndexed ? ['work-menus.idx.json'] : []), BTIH_IDX_REL, RECENT_IDX_REL, 'answers.idx.json']
  const moved = []
  const placed = []
  // Written down first: which of them the old seed did not have, for the case that this process does not live to the end
  if (buildsNow(dir) || fs.existsSync(path.join(dir, '.swap.json'))) throw new Error('a dataset build is at work here, or was stopped half way')
  for (let i = 0; ; i++) {
    if (swapOf(dir).running) throw new Error('another import is putting its files in place')
    putBackMoved(dir) // another one may have been killed at it while this one was downloading
    if (isHalfSwapped(dir)) throw new Error('files of two seeds stand here, and could not be put back')
    const added = files.filter((rel) => !fs.existsSync(path.join(dir, ...rel.split('/'))))
    try { fs.writeFileSync(path.join(dir, ADDED_REL), JSON.stringify({ pid: process.pid, added }), { flag: 'wx' }); break } catch (e) {
      if (e.code !== 'EEXIST' || i > 2) throw e
    }
  }
  try {
    for (const rel of new Set(['seed-meta.json', 'answers.idx.json', 'work-menus.idx.json', BTIH_IDX_REL, BONUSES_REL, WORK_MENUS_REL, ...files])) {
      const to = path.join(dir, ...rel.split('/'))
      if (!fs.existsSync(to)) continue
      fs.renameSync(to, `${to}.old`)
      moved.push(to)
    }
    for (const rel of files) {
      const to = path.join(dir, ...rel.split('/'))
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.renameSync(nextFile(rel), to)
      placed.push(to)
    }
    placed.push(metaFile)
    fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n')
  } catch (e) {
    // What could not be moved is still the old one: only new files go, and one that fails keeps no other from coming back
    for (const to of placed) try { fs.rmSync(to, { force: true }) } catch {}
    let whole = true
    for (const to of moved.reverse()) { // the meta file last, and only with all the others: without it the next start puts back the rest
      if (to === metaFile && !whole) break
      try { fs.renameSync(`${to}.old`, to) } catch (err) { whole = false; log(`not put back: ${path.basename(to)}: ${err.message}`) }
    }
    if (whole) try { fs.rmSync(path.join(dir, ADDED_REL), { force: true }) } catch {}
    throw e
  }
  for (const to of moved) try { fs.rmSync(`${to}.old`, { force: true }) } catch {}
  try { fs.rmSync(path.join(dir, ADDED_REL), { force: true }) } catch {}
  log(`ready: ${idx.episodesIndexed} episodes indexed (${idx.withRows} with rows) in ${meta.elapsedSec}s`)
  return { skipped: false, ...meta }
}

function appendTrackers (link, trackers = []) {
  if (!link || !link.startsWith('magnet:') || !Array.isArray(trackers) || !trackers.length) return link
  let out = link
  for (const t of trackers) {
    const enc = encodeURIComponent(t)
    if (!out.includes(enc) && !out.includes(t)) out += `&tr=${enc}`
  }
  return out
}

const SEED_LADDER_SECTION_LABELS = Object.freeze({
  recent: 'Recent',
  seadex: 'SeaDex',
  fansub: 'Fansub',
  disc: 'Blu-ray',
  ripper: ''
})
const FOREIGN_SEED_HOSTS = new Set(['dmhy', 'mikan', 'rutracker', 'acgnx'])

function isForeignSeedRow (row) {
  if (!row || row.seadex || row.seadexBest) return false
  // Respect baked bucket & language classification from real Shiru ranker!
  if (row.bucket === 'recommended') return false
  if (row.bucket === 'foreign') return true
  if (row.language && typeof row.language === 'object' && typeof row.language.foreign === 'boolean') {
    return row.language.foreign
  }
  const cat = String(row.category || '')
  if (cat === '1_3' || cat === '1_4') return true
  const h = String(row.site || row.host || '').toLowerCase()
  return FOREIGN_SEED_HOSTS.has(h)
}

function seedRowToRankRow (row, idx, winnerHash, trackers = [], { trustBakedOrder = false, episode = null } = {}) {
  const hash = String(row?.btih || row?.hash || '').toLowerCase()
  const validHash = HEX40.test(hash) ? hash : ''
  const title = String(row?.name || row?.title || '')
  const kind = row?.kind === 'external'
    ? 'external'
    : (row?.kind === 'nzb' || (!validHash && row?.nzbUrl) ? 'nzb' : 'torrent')
  const isWinner = !trustBakedOrder && ((winnerHash && validHash && validHash === winnerHash && kind === 'torrent') ||
    (!winnerHash && idx === 0 && kind === 'torrent'))
  const isSeadex = row?.seadex === true
  const isSeadexBest = row?.seadexBest === true
  const resolvedType = row?.type === 'best' && !isSeadex
    ? 'best'
    : (isWinner && !isSeadex ? 'best' : 'alt')
  const cardType = resolvedType === 'best' && !isSeadex ? 'best' : 'default'
  const key = validHash ? `${kind}:${validHash}` : `${kind}:${String(row?.nzbUrl || row?.externalUrl || row?.pageUrl || title).toLowerCase().slice(0, 96)}`
  const synthesizedAtNzbUrl = (row?.nzb?.indexer === 'animetosho' && row?.nzb?.id)
    ? `https://feed.animetosho.net/nzb/${encodeURIComponent(String(row.nzb.id))}`
    : ''
  const rawLink = kind === 'external'
    ? String(row?.externalUrl || row?.pageUrl || row?.link || '')
    : kind === 'nzb'
      ? String(row?.nzbUrl || row?.link || synthesizedAtNzbUrl || '')
      : (row?.link || (validHash ? `magnet:?xt=urn:btih:${validHash}&dn=${encodeURIComponent(title)}${row?.webSeedUrl ? `&ws=${encodeURIComponent(row.webSeedUrl)}` : ''}` : ''))
  const link = kind === 'torrent' ? appendTrackers(rawLink, trackers) : rawLink
  const group = String(row?.group || extractGroupPure(title) || '')
  const seeders = Number.isSafeInteger(row?.seeders) ? row.seeders : null
  const downloads = Number.isSafeInteger(row?.downloads) ? row.downloads : null
  const size = Number(row?.size) > 0 ? Number(row.size) : null
  const uploaded = typeof row?.uploaded === 'string' && row.uploaded ? row.uploaded : null
  const pageUrl = row?.pageUrl || (Number.isSafeInteger(row?.nyaa) && row.nyaa > 0 ? `https://nyaa.si/view/${row.nyaa}` : '')
  const host = String(row?.host || row?.site || (row?.nyaa ? 'nyaa' : 'seed'))
  const labels = Array.isArray(row?.labels) ? [...row.labels] : []
  if (!row?.possibleReason) { // a possible match says that first
    if (host === 'archive_org' && !labels.includes('Archive.org')) labels.push('Archive.org')
    if (host === 'youtube' && !labels.includes('YouTube')) labels.push('YouTube')
  }
  const ladderSection = row?.ladderSection || null
  const ladderRole = row?.ladderRole || null
  const sectionLabel = row?.sectionLabel ?? (ladderSection ? (SEED_LADDER_SECTION_LABELS[ladderSection] || null) : null)
  const foreign = isForeignSeedRow(row)
  const rawDisc = row?.rawDisc === true
  const externalPlayerOnly = row?.externalPlayerOnly === true || rawDisc
  const externalPlayerReason = externalPlayerOnly ? (row?.externalPlayerReason || (rawDisc ? 'raw_disc' : 'external_player_only')) : null
  const selectedFiles = Array.isArray(row?.selectedFiles)
    ? row.selectedFiles
      .filter((f) => f && Number.isInteger(Number(f.index)) && Number(f.index) >= 0 && typeof f.path === 'string' && f.path)
      .map((f) => ({ index: Number(f.index), path: f.path }))
    : []
  const targetFile = typeof row?.targetFile === 'string' && row.targetFile ? row.targetFile : ''
  const wantedEpisode = Number.isInteger(Number(episode)) && Number(episode) > 0
    ? Number(episode)
    : (Number.isInteger(Number(row?.episodeNumber)) && Number(row.episodeNumber) > 0 ? Number(row.episodeNumber) : null)

  const episodesCovered = Number.isFinite(Number(row?.episodesCovered)) && Number(row.episodesCovered) > 0 ? Number(row.episodesCovered) : 1
  const isBatch = typeof row?.isBatch === 'boolean' ? row.isBatch : episodesCovered > 1

  const isVerifiedSelectedFiles = selectedFiles.length > 0 &&
    !row?.possibleReason &&
    row?.bucket !== 'possible' &&
    (row?.fromMenu !== true || row?.selectedFilesVerified === true)

  return {
    key,
    copyKey: null,
    hash: validHash,
    kind,
    title,
    displayName: (typeof row?.displayName === 'string' && row.displayName) ? row.displayName : title,
    link,
    nzbUrl: String(row?.nzbUrl || ''),
    ...(row?.webSeedUrl ? { webSeedUrl: String(row.webSeedUrl) } : {}),
    ...(row?.externalUrl ? { externalUrl: String(row.externalUrl) } : {}),
    ...(selectedFiles.length
      ? {
          selectedFiles,
          delivery: {
            ...(isVerifiedSelectedFiles ? { verdict: 'verified' } : {}),
            selectedFiles,
            ...(wantedEpisode != null ? { wantedEpisodes: [wantedEpisode] } : {})
          }
        }
      : {}),
    ...(targetFile ? { targetFile } : {}),
    pageUrl,
    host,
    size,
    isBatch,
    episodesCovered,
    seeders,
    downloads,
    uploaded,
    group,
    groupName: group,
    groupCategory: row?.groupCategory || null,
    fansub: row?.fansub === true,
    type: resolvedType,
    cardType,
    crown: row?.crown || (isSeadexBest ? 'curatedBest' : (resolvedType === 'best' && !isSeadex ? 'best' : null)),
    bucket: row?.bucket || null,
    ladderSection,
    ladderRole,
    sectionLabel,
    labels,
    terms: Array.isArray(row?.terms) ? row.terms : [],
    packSize: row?.packSize || null,
    seedTier: row?.seedTier || null,
    showSeeders: kind !== 'nzb' && seeders != null,
    totalScore: typeof row?.totalScore === 'number' ? row.totalScore : null,
    scoreBreakdown: row?.scoreBreakdown || null,
    seadex: isSeadex,
    seadexBest: isSeadexBest,
    trusted: row?.trusted === true || row?.nyaaTrusted === true,
    trustedBy: isSeadex ? 'seadex' : (row?.trusted === true ? 'tracker' : null),
    remake: row?.remake === true,
    rawDisc,
    externalPlayerOnly,
    externalPlayerReason,
    dub: row?.dub === true,
    possibleReason: row?.possibleReason || null,
    language: row?.language && typeof row.language === 'object' ? row.language : { foreign, label: null },
    adult: row?.adult === true
  }
}

/**
 * Open an indexed seed directory for sub-millisecond `(anilistId, episode)` lookups.
 */
/** An import that was killed while the files changed places: the old ones are complete beside the new, and come back. Killed after that, they go. */
const isAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code !== 'ESRCH' } }
/** What an import wrote down before it swapped files, and whether another process is still at it. */
function swapOf (dir) {
  let it = {}
  let age = 0
  try { it = JSON.parse(fs.readFileSync(path.join(dir, ADDED_REL), 'utf8')); age = Date.now() - fs.statSync(path.join(dir, ADDED_REL)).mtimeMs } catch {}
  return { added: Array.isArray(it?.added) ? it.added : [], running: age < 10 * 60_000 && Number(it?.pid) > 0 && it.pid !== process.pid && isAlive(it.pid) } // (a few renames: after that the number is another program's)
}
/** Whether a dataset build (rebuild-seed.mjs of the release index) is at work here: it writes down its process and renews that each minute. One outside this container has no process here, so what was renewed just now counts in any case. */
function buildsNow (dir) {
  try {
    const held = path.join(dir, '.build.pid')
    const pid = Number(fs.readFileSync(held, 'utf8'))
    const age = Date.now() - fs.statSync(held).mtimeMs
    return pid > 0 && (age < 3 * 60_000 || (age < 30 * 60_000 && isAlive(pid)))
  } catch { return false }
}
/** Windows replaces no file that is open, but lets it be moved aside. */
function replaceFile (from, to) {
  try { fs.renameSync(from, to) } catch (e) {
    if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e
    const gone = `${to}.tmp.${process.pid}`
    fs.renameSync(to, gone)
    fs.renameSync(from, to)
    try { fs.rmSync(gone, { force: true }) } catch {}
  }
}
/** Whether files of two seeds may stand here side by side: a swap that was begun, and neither ended nor undone. */
const isHalfSwapped = (dir) => {
  const has = (f) => fs.existsSync(path.join(dir, f))
  return has('.swap.json') || (!has('seed-meta.json') && (has('seed-meta.json.old') || has(ADDED_REL)))
}
/** A dataset build (put-in-place.mjs of the release index) that was killed while its files changed places here: undone from what it wrote down. */
function undoKilledBuild (dir) {
  const log = path.join(dir, '.swap.json')
  if (!fs.existsSync(log)) return
  if (buildsNow(dir)) return
  const [list, begun] = fs.readFileSync(log, 'utf8').split('\n')
  // The builder may know this folder by another path (a container has it elsewhere): the place of the meta file says which
  const plain = (f) => String(f).replace(/\\/g, '/')
  const all = begun ? JSON.parse(list) : []
  const root = plain(all.find(([to]) => /(?:^|[\\/])seed-meta\.json$/.test(to))?.[0] || '').replace(/seed-meta\.json$/, '')
  const here = (f) => f && path.join(dir, ...plain(f).slice(root.length).split('/'))
  if (all.length && (!root || !all.flat().every((f) => !f || (plain(f).startsWith(root) && !plain(f).slice(root.length).split('/').includes('..'))))) return
  const moves = all.map(([to, aside]) => [here(to), here(aside)])
  for (const [to, aside] of moves.reverse()) {
    if (!aside) fs.rmSync(to, { force: true })
    else if (fs.existsSync(aside)) { replaceFile(aside, to); fs.rmSync(aside, { force: true }) }
  }
  fs.rmSync(log, { force: true })
}
function putBackMoved (dir) {
  undoKilledBuild(dir)
  const { added, running } = swapOf(dir)
  if (running) return
  const all = ['work-menus.idx.json', BTIH_IDX_REL, RECENT_IDX_REL, BONUSES_REL, WORK_MENUS_REL, ANSWERS_REL, 'answers.idx.json', 'seed-meta.json'].map((rel) => path.join(dir, ...rel.split('/')))
  const meta = all[all.length - 1]
  if (fs.existsSync(meta)) {
    for (const f of [...all.map((f) => `${f}.old`), path.join(dir, ADDED_REL)]) try { fs.rmSync(f, { force: true }) } catch {} // open in another process: next time. (A file the new seed has none of does not come back)
    return
  }
  if (!fs.existsSync(`${meta}.old`) && !fs.existsSync(path.join(dir, ADDED_REL))) return // (the very first import has no old ones: what it had placed goes)
  const busy = !fs.existsSync(path.join(dir, ADDED_REL)) && fs.readdirSync(dir).some((f) => { // the import of another process that is at it right now (one that wrote down what it does was looked at above)
    const pid = Number(f.match(/^\.incoming\.(\d+)$/)?.[1])
    if (!pid || pid === process.pid) return false
    return isAlive(pid)
  })
  if (busy) return
  for (const f of all) { // what only the new one brought does not stay beside the old
    if (fs.existsSync(`${f}.old`)) replaceFile(`${f}.old`, f)
    else if (added.some((rel) => path.join(dir, ...String(rel).split('/')) === f)) fs.rmSync(f, { force: true })
  }
  fs.rmSync(path.join(dir, ADDED_REL), { force: true })
}

export function openSeedStore (seedDir) {
  const dir = path.resolve(seedDir)
  const indexFile = path.join(dir, 'answers.idx.json')
  const answersFile = path.join(dir, ...ANSWERS_REL.split('/'))
  const workMenusIndexFile = path.join(dir, 'work-menus.idx.json')
  const workMenusFile = path.join(dir, WORK_MENUS_REL)
  const episodeMenusIndexFile = path.join(dir, 'episode-menus.idx.json')
  const episodeMenusFile = path.join(dir, EPISODE_MENUS_REL)
  const btihIndexFile = path.join(dir, BTIH_IDX_REL)
  const recentIndexFile = path.join(dir, RECENT_IDX_REL)
  const metaFile = path.join(dir, 'seed-meta.json')
  const bonusesFile = path.join(dir, BONUSES_REL)

  let index = null
  let fd = null
  let workMenusIndex = null
  let workMenusFd = null
  let episodeMenusIndex = null
  let episodeMenusFd = null
  let btihIndex = null
  let btihBuildPromise = null
  let recentEntries = null
  let recentBuildPromise = null
  let meta = null
  let bonusesMap = null

  function load () {
    close()
    meta = null
    try { putBackMoved(dir) } catch {}
    if (isHalfSwapped(dir)) return false // the index of one and the answers of another would find nothing, unnoticed
    if (!fs.existsSync(indexFile) || !fs.existsSync(answersFile)) return false
    try {
      const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
      index = new Map(Object.entries(parsed))
      fd = fs.openSync(answersFile, 'r')
      if (fs.existsSync(workMenusIndexFile) && fs.existsSync(workMenusFile)) {
        try {
          const wmParsed = JSON.parse(fs.readFileSync(workMenusIndexFile, 'utf8'))
          workMenusIndex = new Map(Object.entries(wmParsed))
          workMenusFd = fs.openSync(workMenusFile, 'r')
        } catch {
          workMenusIndex = null
          if (workMenusFd != null) { try { fs.closeSync(workMenusFd) } catch {} workMenusFd = null }
        }
      }
      if (fs.existsSync(episodeMenusIndexFile) && fs.existsSync(episodeMenusFile)) {
        try {
          const emParsed = JSON.parse(fs.readFileSync(episodeMenusIndexFile, 'utf8'))
          episodeMenusIndex = new Map(Object.entries(emParsed))
          episodeMenusFd = fs.openSync(episodeMenusFile, 'r')
        } catch {
          episodeMenusIndex = null
          if (episodeMenusFd != null) { try { fs.closeSync(episodeMenusFd) } catch {} episodeMenusFd = null }
        }
      }
      if (fs.existsSync(btihIndexFile)) {
        try {
          const bParsed = JSON.parse(fs.readFileSync(btihIndexFile, 'utf8'))
          btihIndex = new Map(Object.entries(bParsed))
        } catch {
          btihIndex = null
        }
      }
      if (fs.existsSync(recentIndexFile)) {
        try {
          const rParsed = JSON.parse(fs.readFileSync(recentIndexFile, 'utf8'))
          recentEntries = Array.isArray(rParsed) ? rParsed : null
        } catch {
          recentEntries = null
        }
      }
      if (fs.existsSync(metaFile)) meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
      if (fs.existsSync(bonusesFile)) {
        try {
          const bp = JSON.parse(fs.readFileSync(bonusesFile, 'utf8'))
          bonusesMap = bp?.entries && typeof bp.entries === 'object' ? bp.entries : null
        } catch {
          bonusesMap = null
        }
      }
      return true
    } catch {
      close()
      return false
    }
  }

  function close () {
    if (fd != null) {
      try { fs.closeSync(fd) } catch {}
      fd = null
    }
    if (workMenusFd != null) {
      try { fs.closeSync(workMenusFd) } catch {}
      workMenusFd = null
    }
    if (episodeMenusFd != null) {
      try { fs.closeSync(episodeMenusFd) } catch {}
      episodeMenusFd = null
    }
    index = null
    workMenusIndex = null
    episodeMenusIndex = null
    btihIndex = null
    recentEntries = null
    bonusesMap = null
  }

  function extractResolution (terms, title) {
    if (Array.isArray(terms)) {
      const resTerm = terms.find((t) => t?.kind === 'resolution' && t?.text)
      if (resTerm) return String(resTerm.text)
    }
    const m = /\b(2160p|1080p|720p|540p|480p|4k)\b/i.exec(String(title || ''))
    return m ? m[1].toLowerCase() : null
  }

  async function ensureBtihIndex () {
    if (!index || fd == null || btihIndex) return btihIndex ? btihIndex.size : 0
    if (btihBuildPromise) return btihBuildPromise
    btihBuildPromise = (async () => {
      try {
        if (!fs.existsSync(answersFile)) return 0
        await buildBtihIndex(
          answersFile,
          fs.existsSync(workMenusFile) ? workMenusFile : '',
          btihIndexFile
        )
        if (index && fd != null && fs.existsSync(btihIndexFile)) {
          const bParsed = JSON.parse(fs.readFileSync(btihIndexFile, 'utf8'))
          btihIndex = new Map(Object.entries(bParsed))
          return btihIndex.size
        }
        return 0
      } finally {
        btihBuildPromise = null
      }
    })()
    return btihBuildPromise
  }

  async function ensureRecentIndex () {
    if (!index || fd == null || recentEntries) return recentEntries ? recentEntries.length : 0
    if (recentBuildPromise) return recentBuildPromise
    recentBuildPromise = (async () => {
      try {
        if (!fs.existsSync(answersFile)) return 0
        await buildRecentIndex(
          answersFile,
          fs.existsSync(workMenusFile) ? workMenusFile : '',
          recentIndexFile
        )
        if (index && fd != null && fs.existsSync(recentIndexFile)) {
          const rParsed = JSON.parse(fs.readFileSync(recentIndexFile, 'utf8'))
          recentEntries = Array.isArray(rParsed) ? rParsed : null
          return recentEntries ? recentEntries.length : 0
        }
        return 0
      } finally {
        recentBuildPromise = null
      }
    })()
    return recentBuildPromise
  }

  function lookupReleaseByHash (btih) {
    if (!btihIndex) return null
    const h = String(btih || '').trim().toLowerCase()
    if (!HEX40.test(h)) return null
    const ref = btihIndex.get(h)
    if (!ref) return null
    const toInfo = (row, anilistId, fallbackEp, totalWorkEps) => {
      const name = String(row.name || row.title || '')
      const displayName = String(row.displayName || name)
      const group = String(row.group || /^\[([^\]]+)\]/.exec(name)?.[1] || '')
      const isBatch = Boolean(row.isBatch || Number(row.episodesCovered) > 1)
      const epNum = Number.isSafeInteger(Number(row.episodeNumber)) && Number(row.episodeNumber) > 0
        ? Number(row.episodeNumber)
        : (isBatch ? null : (Number.isSafeInteger(fallbackEp) && fallbackEp > 0 ? fallbackEp : null))
      return {
        btih: h,
        anilistId: Number(anilistId),
        episode: epNum,
        episodesCovered: Number(row.episodesCovered) > 0 ? Number(row.episodesCovered) : (isBatch ? (Number(totalWorkEps) || null) : 1),
        isBatch,
        name,
        displayName,
        group,
        resolution: extractResolution(row.terms, name),
        nyaa: Number(row.nyaa) > 0 ? Number(row.nyaa) : null,
        size: Number(row.size) > 0 ? Number(row.size) : null,
        seadex: Boolean(row.seadex || row.seadexBest),
        source: 'seed'
      }
    }
    if (ref.startsWith('w:')) {
      const id = Number(ref.slice(2))
      const menu = readWorkMenu(id)
      if (!menu?.sections) return null
      for (const bucket of ['recommended', 'foreign', 'unseeded', 'usenet', 'external', 'possible']) {
        const list = menu.sections[bucket]
        if (!Array.isArray(list)) continue
        for (const r of list) {
          if (String(r?.btih || r?.hash || '').toLowerCase() === h) {
            return toInfo(r, id, 1, menu.episodes)
          }
        }
      }
      return null
    }
    if (ref.startsWith('a:')) {
      const segs = ref.slice(2).split(':')
      const id = Number(segs[0])
      const ep = Number(segs[1])
      const rec = readRawRecord(id, ep)
      if (!rec) return null
      for (const r of [...(Array.isArray(rec.rows) ? rec.rows : []), ...(Array.isArray(rec.possible) ? rec.possible : [])]) {
        if (String(r?.btih || r?.hash || '').toLowerCase() === h) {
          return toInfo(r, id, ep, null)
        }
      }
    }
    return null
  }

  function getBonuses (anilistId) {
    if (!bonusesMap) return null
    return bonusesMap[String(anilistId)] || null
  }

  function readRawRecord (anilistId, episode) {
    if (!index || fd == null) return null
    const loc = index.get(`${anilistId}:${episode}`)
    if (!loc) return null
    const [offset, length] = loc
    if (!(length > 0)) return null
    const buf = Buffer.allocUnsafe(length)
    const n = fs.readSync(fd, buf, 0, length, offset)
    if (n !== length) return null
    try {
      return JSON.parse(buf.toString('utf8'))
    } catch {
      return null
    }
  }

  function readWorkMenu (anilistId) {
    if (!workMenusIndex || workMenusFd == null) return null
    const loc = workMenusIndex.get(String(anilistId))
    if (!loc) return null
    const [offset, length] = loc
    if (!(length > 0)) return null
    const buf = Buffer.allocUnsafe(length)
    const n = fs.readSync(workMenusFd, buf, 0, length, offset)
    if (n !== length) return null
    try {
      return JSON.parse(buf.toString('utf8'))
    } catch {
      return null
    }
  }

  function readEpisodeMenu (anilistId, episode) {
    if (!episodeMenusIndex || episodeMenusFd == null) return null
    const loc = episodeMenusIndex.get(`${Number(anilistId)}:${Number(episode)}`)
    if (!loc) return null
    const [offset, length] = loc
    if (!(length > 0)) return null
    const buf = Buffer.allocUnsafe(length)
    const n = fs.readSync(episodeMenusFd, buf, 0, length, offset)
    if (n !== length) return null
    try {
      return JSON.parse(buf.toString('utf8'))
    } catch {
      return null
    }
  }

  function hydrateRowFromMenu (target, m) {
    if (!target || !m) return
    if (target.seeders == null && Number.isSafeInteger(m.seeders)) target.seeders = m.seeders
    if (!target.uploaded && m.uploaded) target.uploaded = m.uploaded
    if (target.downloads == null && Number.isSafeInteger(m.downloads)) target.downloads = m.downloads
    if (!target.nyaa && m.nyaa) target.nyaa = m.nyaa
    if (!target.pageUrl && m.pageUrl) target.pageUrl = m.pageUrl
    if (m.seadex) target.seadex = true
    if (m.seadexBest) target.seadexBest = true
    if (m.trusted) target.trusted = true
    if (m.ladderSection && !target.ladderSection) target.ladderSection = m.ladderSection
    if (m.ladderRole && !target.ladderRole) target.ladderRole = m.ladderRole
    if (m.sectionLabel && !target.sectionLabel) target.sectionLabel = m.sectionLabel
    if (m.groupCategory && !target.groupCategory) target.groupCategory = m.groupCategory
    if (m.fansub) target.fansub = true
    if (m.seedTier && !target.seedTier) target.seedTier = m.seedTier
    if (m.episodesCovered > 1 && !(target.episodesCovered > 1)) target.episodesCovered = m.episodesCovered
    if (m.packSize && !target.packSize) target.packSize = m.packSize
    if (typeof m.totalScore === 'number' && target.totalScore == null) target.totalScore = m.totalScore
    if (m.scoreBreakdown && !target.scoreBreakdown) target.scoreBreakdown = m.scoreBreakdown
    if (m.displayName && !target.displayName) target.displayName = m.displayName
    if (Array.isArray(m.terms) && m.terms.length && (!Array.isArray(target.terms) || !target.terms.length)) target.terms = m.terms
    if (m.language && (!target.language || !target.language.label)) target.language = m.language
    if (m.possibleReason && !target.possibleReason) target.possibleReason = m.possibleReason
    if (m.adult) target.adult = true
    if (m.dub) target.dub = true
    if (m.rawDisc) target.rawDisc = true
    if (m.crown && !target.crown) target.crown = m.crown
    if (m.type && !target.type) target.type = m.type
    if (m.cardType && !target.cardType) target.cardType = m.cardType
  }

  function getRankPayload (anilistId, episode, { trackers = [] } = {}) {
    const rec = readRawRecord(anilistId, episode)
    const menu = readWorkMenu(anilistId)
    const ep = Number(episode) || 1
    const epMenu = ep > 1 ? readEpisodeMenu(anilistId, ep) : null
    // When episode-answers.jsonl has no entry for `ep`, allow work-menus.jsonl to answer if ep === 1 or ep <= work.episodes
    const menuEligible = menu && (ep === 1 || (Number(menu.episodes) > 0 && ep <= Number(menu.episodes)))
    if (!rec && !menuEligible && !epMenu) return null

    const baseRows = Array.isArray(rec?.rows) ? rec.rows : []
    const pickRanked = Array.isArray(rec?.answer?.pick?.ranked) ? rec.answer.pick.ranked : []
    const isSfwWork = menu ? menu.isAdult === false : false
    const isBlockedAdultRow = (r) => isSfwWork && (r?.adult === true || String(r?.host || r?.site || '').toLowerCase() === 'sukebei')

const EXPLICIT_BATCH_WORD_RE = /\b(?:batch|complete|collection|full\s*series|box\s*set|(?:bd|dvd|blu-?ray)[\s-]?box|s0?\d\s*[-~–—]\s*s?0?\d|season\s*\d\s*[-~–—]\s*\d)\b/i
function hasValidEpisodeRangeSeed (s) {
  if (EXPLICIT_BATCH_WORD_RE.test(s)) return true
  const cleaned = String(s || '')
    .replace(/\b[hx]\.?26[45]\b/gi, ' ')
    .replace(/\b(?:2160|1440|1080|720|576|540|480|360)[pi]\b/gi, ' ')
    .replace(/\b\d{3,4}[x×]\d{3,4}\b/gi, ' ')
  const re = /(?:s\d{1,2}e)?(0*\d{1,4})\s*[-~–—]\s*e?(0*\d{1,4})(?!\d)/gi
  let m
  while ((m = re.exec(cleaned)) !== null) {
    const lo = Number(m[1])
    const hi = Number(m[2])
    if (lo >= 1900 && hi >= 1900) continue
    if ([264, 265].includes(lo) || [360, 480, 540, 576, 720, 1080, 2160].includes(hi)) continue
    if (hi > lo && hi - lo >= 1) {
      const before = cleaned.slice(Math.max(0, m.index - 14), m.index)
      if (/\b(?:season|part|cour|s\d{1,2})\s+$/i.test(before)) continue
      const matched = m[0]
      const loHasLeadingZero = /^0\d/.test(m[1])
      if (!loHasLeadingZero && /^[1-9]\s+-\s+0?\d{1,2}$/.test(matched) && /[a-z0-9]\s+$/i.test(before) && !/\b(?:ep|eps|episodes?|vol)\s+$/i.test(before)) {
        continue
      }
      return true
    }
  }
  return false
}
function extractSingleEpFromTitle (name) {
  const s = String(name || '').trim()
  if (!s || hasValidEpisodeRangeSeed(s)) return null
  const patterns = [
    /(?:^|[^a-z0-9])s0?[1-9]\d?e0*(\d{1,4})(?!\s*[-~–—]\s*e?\d)(?=$|[^a-z0-9])/i,
    /(?:^|[^a-z0-9])s\d{1,2}\s*[-–—]\s*episode\s*0*(\d{1,4})(?!\s*[-~–—]\s*\d)/i,
    /\bep(?:isode)?\.?\s*0*(\d{1,4})(?!\s*[-~–—]\s*\d)/i,
    /第\s*0*(\d{1,4})\s*[话話集](?!\s*[-~–—])/,
    /(?:^|\s)[-–—]\s*0*(\d{1,4})(?:v\d)?(?!\s*[-~–—]\s*\d)(?!\s*(?:st|nd|rd|th)\b)(?!\s*(?:fps|bit|k?bps|mb|gb|hz|ch)\b)(?:\s*(?:END|FINAL|FIN|QC|RAW|HDTV|WEB(?:RIP|-?DL)?|BD(?:RIP)?|DVD(?:RIP)?|VF|VOSTFR))?(?=\s*(?:[-–—]\s+\S|\||「|『|【|《|〈|\[|\(|\{|\.|_|$|\b(?:raw|audio|vostfr|vf|ita|sub(?:s)?|dub|eng|spa|ger|fre|pt-?br|hdtv|web(?:rip|-?dl)?|bd(?:rip)?|dvd(?:rip)?|hevc|avc|av1|x26[45]|h\.?26[45]|10-?bit|hi10|multi|dual|\d{3,4}p)\b))/i,
    /(?<!\b(?:part|vol|volume|season|cour|movie|film|ova|box|dis[ck]|set|bd|dvd|gundam|cyborg|s))\s0*(\d{1,3})v\d(?=\s*(?:\||「|『|【|\[|\(|\{|\.|_|$|\b(?:1080|720|480|576|x26|h\.?26|hevc|web|bd|dvd|hdtv)))/i,
    /(?<!\b(?:part|vol|volume|season|cour|movie|film|ova|box|dis[ck]|set|bd|dvd|gundam|cyborg|galaxy|eva|unit|type|model|class|mark|mk|ver|version))\s0(\d{1,3})(?:v\d)?(?=\s*(?:raw\b|\||「|『|【|\[|\(|\{|\.|_|$))/i,
    /(?<!\b(?:part|vol|volume|season|cour|movie|film|ova|box|dis[ck]|set|bd|dvd|gundam|cyborg))_0*(\d{1,4})(?:v\d)?_(?=\[|\(|raw\b|\d{3,4}p|x26|h\.?26|hevc|bd|dvd|web)/i,
    /[_\s]0*(\d{1,4})(?:v\d)?(?=[_\s]*(?:\[[0-9a-f]{8}\]|\.(?:mkv|mp4|avi|m4v|ts|wmv|flv)$))/i
  ]
  for (const re of patterns) {
    const m = s.match(re)
    if (m) {
      const n = Number(m[1])
      if (/0079/.test(m[0])) continue
      if (Number.isFinite(n) && n >= 1 && n <= 2000 && ![360, 480, 540, 576, 720, 1080, 2160].includes(n) && !(n >= 1950 && n <= 2035)) return n
    }
  }
  return null
}

function isNzbOnlySeedRow (r) {
  if (!r) return false
  if (r.kind === 'nzb') return true
  const h = String(r.btih || r.hash || '').toLowerCase()
  if (!HEX40.test(h) && r.nzbUrl) return true
  const title = String(r.name || r.title || '')
  if (r.nzbUrl && /\[AnimeTosho NZB\]/i.test(title)) return true
  if (r.nzbUrl && String(r.host || r.site || '').toLowerCase() === 'animetosho' && r.seeders == null) return true
  return false
}
    const isMultiEpWork = menu ? Number(menu.episodes || 1) > 1 : false
    const isWrongSingleEpForEp1 = (r, { fromMenu = false } = {}) => {
      if (ep !== 1 || !r || r.isBatch === true) return false
      const explicitEp = r.episodeNumber != null && r.episodeNumber !== '' && Number.isFinite(Number(r.episodeNumber)) ? Number(r.episodeNumber) : null
      const parsedEp = explicitEp ?? extractSingleEpFromTitle(r.name || r.title || '')
      if (parsedEp != null && parsedEp > 1) return true
      if (!fromMenu && r.isBatch === false && isMultiEpWork) {
        return parsedEp !== 1
      }
      return false
    }

    const menuSections = menu?.sections && typeof menu.sections === 'object' ? menu.sections : null
    const filterMenuRows = (arr, bucketName) => {
      if (!Array.isArray(arr) || !arr.length) return []
      return arr
        .filter((r) => {
          if (!r || isBlockedAdultRow(r)) return false
          // A batch of a part of the season ("01 ~ 12") says which episodes it holds
          if (Array.isArray(r.episodeRange) && (ep < r.episodeRange[0] || ep > r.episodeRange[1])) return false
          if (ep === 1) {
            // Only a possible one whose number goes past the season may be its first
            if (isWrongSingleEpForEp1(r, { fromMenu: true }) && !(bucketName === 'possible' && Number(r.episodeNumber ?? extractSingleEpFromTitle(r.name || r.title || '')) > (Number(menu.episodes) || Infinity))) return false
            return true
          }
          return r.isBatch !== false
        })
        .map((r) => ({ ...r, bucket: r.bucket || bucketName }))
    }

    const menuBucketRows = menuSections
      ? {
          recommended: filterMenuRows(menuSections.recommended, 'recommended'),
          foreign: filterMenuRows(menuSections.foreign, 'foreign'),
          possible: filterMenuRows(menuSections.possible, 'possible'),
          unseeded: filterMenuRows(menuSections.unseeded, 'unseeded'),
          usenet: filterMenuRows(menuSections.usenet, 'usenet'),
          external: filterMenuRows(menuSections.external, 'external')
        }
      : null

    const menuTotalCount = menuBucketRows
      ? Object.values(menuBucketRows).reduce((s, a) => s + a.length, 0)
      : 0

    // Releases whose name does not confirm the work (the seed keeps them apart from its answers)
    const possibleRows = Array.isArray(rec?.possible) ? rec.possible : []
    const epMenuSections = epMenu?.sections && typeof epMenu.sections === 'object' ? epMenu.sections : null
    const epMenuCount = epMenuSections
      ? Object.values(epMenuSections).reduce((s, a) => s + (Array.isArray(a) ? a.length : 0), 0)
      : 0
    if (!baseRows.length && !pickRanked.length && !menuTotalCount && !possibleRows.length && !epMenuCount) return null

    const rowDedupeKey = (r) => {
      const h = String(r?.btih || r?.hash || '').toLowerCase()
      const kind = r?.kind === 'external' ? 'external' : (isNzbOnlySeedRow(r) ? 'nzb' : 'torrent')
      if (HEX40.test(h)) return `${kind}:${h}`
      return `${kind}:${String(r?.nzbUrl || r?.externalUrl || r?.pageUrl || r?.name || r?.title || '').toLowerCase().slice(0, 120)}`
    }

    // Build unified index:
    //   When `work-menus.jsonl` is present, seed the buckets directly from the baked real Shiru modal ladder FIRST
    //   so exact ladder order, exact bucket placement, and exact R259 Best crown are preserved 100% faithfully!
    //   Then merge episode-specific rows (`rec.rows` & `rec.answer.pick.ranked`) — hydrating any extra fields
    //   onto matching rows and placing episode-only rows into their proper disjoint bucket.
    const byKey = new Map()
    const bucketLists = {
      recommended: [],
      foreign: [],
      possible: [],
      unseeded: [],
      usenet: [],
      external: []
    }

    const classifyExtraRow = (r) => {
      if (r.possibleReason) return 'possible' // whatever its kind: the name does not confirm the work
      if (isNzbOnlySeedRow(r)) return 'usenet'
      if (r.bucket && bucketLists[r.bucket]) return r.bucket
      const kind = r?.kind === 'external' ? 'external' : 'torrent'
      if (kind === 'external') return 'external'
      if (r.seeders == null && String(r.host || r.site || '').toLowerCase() === 'acgnx') return 'possible'
      if (r.seeders === 0) return 'unseeded'
      if (isForeignSeedRow(r)) return 'foreign'
      return 'recommended'
    }

    if (menuBucketRows) {
      for (const bName of ['recommended', 'foreign', 'possible', 'unseeded', 'usenet', 'external']) {
        for (const m of menuBucketRows[bName]) {
          const k = rowDedupeKey(m)
          if (byKey.has(k)) continue
          // A pack with too few files for this episode, or another volume (`sureFrom`, `sureTo`), or whose files leave it out (`sureGaps`), may hold it all the same: a possible match here
          const doubted = (Number(m.sureTo) > 0 && ep > Number(m.sureTo)) || (Number(m.sureFrom) > 0 && ep < Number(m.sureFrom)) || (Array.isArray(m.sureGaps) && m.sureGaps.includes(ep))
          const copy = { ...m, fromMenu: true, bucket: doubted ? 'possible' : bName, ...(doubted ? { possibleReason: m.possibleReason || 'name_unconfirmed' } : {}) }
          byKey.set(k, copy)
          bucketLists[copy.bucket].push(copy)
        }
      }
    }

    /** The Usenet post of a torrent, or its torrent: the same files, and so the same verdict for this episode. */
    const twinOf = (k) => byKey.get(k.startsWith('nzb:') ? k.replace('nzb:', 'torrent:') : k.replace('torrent:', 'nzb:'))
    const moveTwin = (k, proved, reason) => {
      const twin = twinOf(k)
      if (!twin || twin.receipt || byKey.get(k) === twin || twin.bucket === 'external' || (twin.bucket === 'possible') !== proved) return
      bucketLists[twin.bucket].splice(bucketLists[twin.bucket].indexOf(twin), 1)
      if (proved) { delete twin.possibleReason; twin.ladderSection = null } else twin.possibleReason = reason
      twin.bucket = classifyExtraRow({ ...twin, bucket: undefined })
      bucketLists[twin.bucket].push(twin)
    }

    /** Puts what the answer proves first for this episode before all but the releases SeaDex lists: the menu had doubted it, or had it as a single file. */
    const lead = (row) => {
      const l = bucketLists.recommended, at = l.indexOf(row)
      if (at >= 0) l.splice(at, 1)
      let to = 0
      while (to < l.length && l[to].seadexBest) to++
      l.splice(to, 0, row)
      if (!row.seadex) { row.type = 'best'; row.crown = 'best' }
    }
    /** … and before what nobody proved and the ladder of the menu has no place for: single files of this episode, and packs it had as one file (`wasSingle`). */
    const leadProved = () => {
      if (ep <= 1 || !baseRows[0]?.receipt) return
      for (const l of [bucketLists.recommended, bucketLists.foreign]) {
        const at = l.findIndex((r) => r.receipt)
        if (at < 1) continue
        const row = l[at], before = l.slice(0, at), late = before.filter((r) => !r.receipt && !r.seadexBest && (r.wasSingle || r.fromAnswer))
        if (!late.length) continue
        l.splice(0, at + 1, ...before.filter((r) => !late.includes(r)), row, ...late)
        for (const r of late) if (r.crown === 'best' || r.type === 'best') { r.crown = null; r.type = 'alt' }
        if (l === bucketLists.recommended && l[0] === row && !row.seadex) { row.type = 'best'; row.crown = 'best' }
      }
    }
    const mergeEpisodeRow = (raw, { preferFront = false } = {}) => {
      if (!raw || isBlockedAdultRow(raw)) return
      // Proved for episode 1, or only possibly it: the number may go on from an earlier season
      if (!raw?.possibleReason && !raw?.receipt && isWrongSingleEpForEp1(raw)) return
      if (!raw?.receipt && ep === 1 && raw?.isBatch === false && Number(raw?.episodeNumber) > 1) return // which one it is was found
      let normalizedRaw = isNzbOnlySeedRow(raw) ? { ...raw, kind: 'nzb' } : raw
      const k = rowDedupeKey(normalizedRaw)
      const existing = byKey.get(k)
      if (existing?.bucket === 'possible' && !normalizedRaw.possibleReason && (normalizedRaw.receipt || Number(normalizedRaw.episodeNumber) === ep)) { // proved for this episode, or placed on it by its number
        bucketLists.possible.splice(bucketLists.possible.indexOf(existing), 1)
        byKey.delete(k)
      } else if (existing && existing.bucket !== 'possible' && existing.bucket !== 'external' && normalizedRaw.possibleReason && !existing.receipt && existing.fromMenu) {
        // The menu is sure of it, and the answer for this episode is not: it knows more of the episode
        bucketLists[existing.bucket].splice(bucketLists[existing.bucket].indexOf(existing), 1)
        existing.bucket = 'possible'
        existing.possibleReason = normalizedRaw.possibleReason
        bucketLists.possible.push(existing)
        moveTwin(k, false, normalizedRaw.possibleReason)
        return
      } else if (existing) {
        delete existing.fromMenu // it is in the answer too
        if (normalizedRaw.receipt) existing.receipt ??= normalizedRaw.receipt
        if (normalizedRaw.receipt && raw === baseRows[0] && ep > 1 && existing.wasSingle && existing.bucket === 'recommended') lead(existing)
        // Hydrate delivery/metadata fields without clobbering baked ladder bucket/order/crown/seeders!
        if (!existing.file && normalizedRaw.file) existing.file = normalizedRaw.file
        if (Array.isArray(normalizedRaw.selectedFiles) && normalizedRaw.selectedFiles.length) {
          existing.selectedFiles = normalizedRaw.selectedFiles
          if (!normalizedRaw.possibleReason && existing.bucket !== 'possible') existing.selectedFilesVerified = true
        }
        if (normalizedRaw.targetFile) existing.targetFile = normalizedRaw.targetFile
        if (!existing.webSeedUrl && normalizedRaw.webSeedUrl) existing.webSeedUrl = normalizedRaw.webSeedUrl
        if (!existing.nzbUrl && normalizedRaw.nzbUrl) existing.nzbUrl = normalizedRaw.nzbUrl
        if (!existing.pageUrl && normalizedRaw.pageUrl) existing.pageUrl = normalizedRaw.pageUrl
        if (!existing.size && Number(normalizedRaw.size) > 0) existing.size = Number(normalizedRaw.size)
        if (existing.seeders == null && Number.isSafeInteger(normalizedRaw.seeders)) existing.seeders = normalizedRaw.seeders
        if (normalizedRaw.trusted === true) existing.trusted = true
        if (normalizedRaw.seadex === true && existing.crown !== 'best') existing.seadex = true
        if (normalizedRaw.seadexBest === true && existing.crown !== 'best') existing.seadexBest = true
        if (normalizedRaw.group && !existing.group) existing.group = normalizedRaw.group
        if (!existing.displayName && normalizedRaw.displayName) existing.displayName = normalizedRaw.displayName
        if ((!Array.isArray(existing.terms) || !existing.terms.length) && Array.isArray(normalizedRaw.terms) && normalizedRaw.terms.length) {
          existing.terms = normalizedRaw.terms
        }
        return
      }
      // The menu may have the other of the two alone: what it doubts, only a proof or a number of this episode makes sure
      const twin = twinOf(k), placed = Boolean(normalizedRaw.receipt) || Number(normalizedRaw.episodeNumber) === ep
      if (twin?.fromMenu && twin.bucket === 'possible' && !normalizedRaw.possibleReason && !placed) normalizedRaw = { ...normalizedRaw, possibleReason: twin.possibleReason || 'name_unconfirmed' }
      const bName = classifyExtraRow(normalizedRaw)
      const copy = { ...normalizedRaw, bucket: bName, ...(preferFront ? { fromAnswer: true } : {}), ...(bName !== 'possible' && normalizedRaw.ladderSection === 'possible' ? { ladderSection: null } : {}) }
      byKey.set(k, copy)
      if (existing && normalizedRaw.receipt && raw === baseRows[0] && bName === 'recommended') lead(copy)
      else if (preferFront && bName === 'recommended') bucketLists[bName].unshift(copy)
      else bucketLists[bName].push(copy)
      if (normalizedRaw.receipt || (twin && placed && !normalizedRaw.possibleReason)) moveTwin(k, true)
      else if (twin?.fromMenu && normalizedRaw.possibleReason) moveTwin(k, false, normalizedRaw.possibleReason)
    }

    // For Ep > 1, episode-specific single-ep rows in `baseRows` lead ahead of generic series batches;
    // for Ep 1 (when menuBucketRows exists), baked Shiru ladder order is authoritative!
    for (const r of baseRows) {
      mergeEpisodeRow(r, { preferFront: !menuBucketRows || ep > 1 })
    }
    leadProved()
    // Merge recovered per-episode multi-release menu (`episode-menus.jsonl`) alongside winner + batches!
    if (epMenuSections) {
      for (const bName of ['recommended', 'foreign', 'usenet', 'unseeded', 'possible']) {
        const arr = epMenuSections[bName]
        if (!Array.isArray(arr) || !arr.length) continue
        for (const r of arr) {
          if (!r || isBlockedAdultRow(r)) continue
          mergeEpisodeRow({ ...r, bucket: r.bucket || bName })
        }
      }
    }
    for (const r of pickRanked) {
      if (!r) continue
      const h = String(r.hash || r.btih || '').toLowerCase()
      const kind = r.kind === 'nzb' ? 'nzb' : 'torrent'
      mergeEpisodeRow({
        btih: HEX40.test(h) ? h : '',
        name: String(r.title || r.name || ''),
        displayName: r.displayName || undefined,
        terms: Array.isArray(r.terms) ? r.terms : undefined,
        group: String(r.group || ''),
        seeders: Number.isSafeInteger(r.seeders) ? r.seeders : null,
        trusted: r.trusted === true,
        seadex: r.seadex === true,
        seadexBest: r.seadexBest === true,
        kind,
        ladderSection: r.ladderSection || null,
        ...(Number.isFinite(r.episodeNumber) ? { episodeNumber: r.episodeNumber } : {}),
        size: Number(r.size) > 0 ? Number(r.size) : null
      })
    }

    for (const r of possibleRows) mergeEpisodeRow({ ...r, possibleReason: r.possibleReason || 'name_unconfirmed' })

    const winnerHash = String(rec?.answer?.pick?.winner?.hash || '').toLowerCase()
    const trustBakedOrder = Boolean(menuBucketRows && ep === 1)
    const mapBucket = (arr) => arr.map((r, i) => seedRowToRankRow(r, i, winnerHash, trackers, { trustBakedOrder, episode: ep }))

    const recommendedRaw = mapBucket(bucketLists.recommended)
    const foreign = mapBucket(bucketLists.foreign)
    // A possible match wears no crown and leads nothing
    const possible = mapBucket(bucketLists.possible).map((r) => ({ ...r, type: 'alt', cardType: 'default', crown: null, seadexBest: false, ladderSection: 'possible', ladderRole: null, sectionLabel: null, possibleMatch: true, rejectReason: r.possibleReason || r.rejectReason || null }))
    const unseeded = mapBucket(bucketLists.unseeded)
    const usenet = mapBucket(bucketLists.usenet)
    const external = mapBucket(bucketLists.external)

    // When NO work-menu is present (legacy seed), keep winnerHash -> Curated Best -> Best at head.
    // When work-menu IS present, `recommendedRaw` is ALREADY in exact Shiru `leadRecommended(arrangeLadder(...))` order!
    let recommended = recommendedRaw
    if (!trustBakedOrder && recommendedRaw.length > 1) {
      const head = []
      const rest = recommendedRaw.slice()
      const pullFirst = (pred) => {
        const idx = rest.findIndex(pred)
        if (idx >= 0) head.push(...rest.splice(idx, 1))
      }
      if (winnerHash) pullFirst((r) => r.hash === winnerHash)
      pullFirst((r) => r.seadex && r.seadexBest)
      pullFirst((r) => r.type === 'best' && !r.seadex)
      recommended = [...head, ...rest]
    }

    // Enforce R259: exactly one non-SeaDex row in `recommended` wears the Best Release crown.
    // Preserve the baked Shiru ladder's own Best crown whenever present (zero split-brain!);
    // fall back to crowning the first non-SeaDex row only when none is already crowned.
    const existingBestIdx = recommended.findIndex((r) => !r.seadex && (r.crown === 'best' || r.type === 'best'))
    const targetBestIdx = existingBestIdx >= 0 ? existingBestIdx : recommended.findIndex((r) => !r.seadex)
    for (let i = 0; i < recommended.length; i++) {
      const r = recommended[i]
      if (r.seadex) {
        if (r.type === 'best') r.type = 'alt'
        r.cardType = 'default'
        r.crown = r.seadexBest ? 'curatedBest' : null
        continue
      }
      if (i === targetBestIdx) {
        r.type = 'best'
        r.cardType = 'best'
        r.crown = 'best'
      } else {
        r.type = 'alt'
        r.cardType = 'default'
        if (r.crown === 'best') r.crown = null
      }
    }

    const raw = [...recommended, ...usenet, ...external, ...foreign, ...unseeded, ...possible]
    for (const r of raw) {
      const paths = []
      if (Array.isArray(r.dangerousFiles)) paths.push(...r.dangerousFiles)
      if (Array.isArray(r.selectedFiles)) {
        for (const f of r.selectedFiles) paths.push(typeof f === 'string' ? f : (f?.path || f?.name || ''))
      }
      if (r.file) paths.push(String(r.file))
      if (r.title && isDangerousTorrentFileName(r.title)) paths.push(String(r.title))
      r.dangerousFiles = [...new Set(findDangerousTorrentFiles(paths))]
    }
    const autoplayRow = recommended.find((r) => !r.dangerousFiles?.length) || recommended[0] || foreign[0] || null
    const hasBatchMenu = Boolean(menuBucketRows && (menuBucketRows.recommended.length > 0 || menuBucketRows.usenet.length > 0))
    const hasBatchRecommended = recommended.some((r) => r.isBatch === true || Number(r.episodesCovered) > 1)
    const hasEpMenu = Boolean(epMenuSections && ((epMenuSections.recommended?.length || 0) > 0 || (epMenuSections.usenet?.length || 0) > 0))
    const seedSingleOnly = Boolean(ep > 1 && !hasBatchMenu && !hasBatchRecommended && !hasEpMenu && recommended.length <= 1)

    return {
      source: 'seed',
      ...(seedSingleOnly ? { seedSingleOnly: true } : {}),
      anilistId,
      episode: ep,
      seededAt: rec?.at || meta?.generatedAt || null,
      sections: {
        recommended,
        unconfirmed: [],
        usenet,
        external,
        private: [],
        foreign,
        possible,
        unseeded,
        raw
      },
      autoplay: autoplayRow?.key || null,
      hiddenRevisions: Number(menu?.hiddenRevisions) || 0,
      resolution: menu?.resolution || { relaxed: false, matched: recommended.length, wanted: '1080' },
      bonuses: getBonuses(anilistId)
    }
  }

  load()

  return {
    get ready () { return !!(index && fd != null) },
    get count () { return index ? index.size : 0 },
    get workMenusCount () { return workMenusIndex ? workMenusIndex.size : 0 },
    get episodeMenusCount () { return episodeMenusIndex ? episodeMenusIndex.size : 0 },
    get hashesCount () { return btihIndex ? btihIndex.size : 0 },
    get recentCount () { return recentEntries ? recentEntries.length : 0 },
    get recentEntries () { return recentEntries || [] },
    get meta () { return meta },
    get bonusesCount () { return bonusesMap ? Object.keys(bonusesMap).length : 0 },
    reload: load,
    close,
    readRawRecord,
    readWorkMenu,
    readEpisodeMenu,
    getBonuses,
    ensureBtihIndex,
    ensureRecentIndex,
    lookupReleaseByHash,
    getRankPayload
  }
}

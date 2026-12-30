/**
 * Apply per-viewer ranking & filtering preferences (`body.prefs`) to a `RankResponse` payload.
 * Pure & non-mutating: returns a new payload without modifying cached in-memory objects.
 */

const MB = 1024 * 1024
const GB = 1024 * 1024 * 1024

const SIZE_BANDS = {
  tiny: { max: 300 * MB, target: 220 * MB },
  mini: { max: 500 * MB, target: 400 * MB },
  standard: { max: 1.5 * GB, target: 900 * MB },
  huge: { min: 1.5 * GB, target: 3.5 * GB }
}

const LANG_PATTERNS = {
  jpn: { label: 'raw', rx: /\b(?:raw|raws|jpn|japanese|jp)\b/i },
  eng: { label: 'english', rx: /\b(?:eng(?:lish)?|multi[\s._-]*subs?|dual[\s._-]*audio)\b/i },
  pol: { label: 'polish', rx: /\b(?:pol(?:ish)?|napisy\s*pl|lektor\s*pl|pl[\s._-]*sub|\bpl\b)\b/i },
  zho: { label: 'chinese', rx: /\b(?:chs|cht|zho|chi|chinese|b-?global|bahamut|简|繁|中文)\b|[\u4e00-\u9fff]{2,}/i },
  kor: { label: 'korean', rx: /\b(?:kor(?:ean)?|kr)\b|[\uac00-\ud7af]{2,}/i },
  fra: { label: 'french', rx: /\b(?:vostfr|subfrench|french|fra|fre|\bvf\b)\b/i },
  deu: { label: 'german', rx: /\b(?:ger(?:man)?|deu|ger[\s._-]*sub|ger[\s._-]*dub)\b/i },
  spa: { label: 'spanish', rx: /\b(?:spa(?:nish)?|esp(?:a[nñ]ol)?|latino|castellano|sub\.?\s*espa[nñ]ol)\b/i },
  por: { label: 'portuguese', rx: /\b(?:por(?:tuguese)?|pt[\s._-]*br|ptbr|legenda(?:do)?|dublado)\b/i },
  ita: { label: 'italian', rx: /\b(?:ita(?:lian)?|sub[\s._-]*ita)\b/i },
  rus: { label: 'russian', rx: /\b(?:rus(?:sian)?|anilibria|anidub|shiza|субтитры|озвучка)\b|[а-яё]{3,}/i }
}

function normGroup (g) {
  return String(g || '').trim().toLowerCase()
}

function rowGroup (r) {
  const g = r?.group || r?.groupName || ''
  if (g) return normGroup(g)
  const m = /^\[([^\]]+)\]/.exec(String(r?.title || ''))
  return m ? normGroup(m[1]) : ''
}

const RES_TERM_RX = /(?:^|[\s[({_,+x×-])(2160|1440|1080|720|576|540|480|360)[pi]?(?=$|[\s\])}_.,+-])/i
const RES_TITLE_RX = /(?:^|[\s[({_,+-])(2160|1440|1080|720|576|540|480|360)[pi](?=$|[\s\])}_.,+-])|(?:^|[\s[({_,+-])\d{3,4}[x×](2160|1440|1080|720|576|540|480|360)(?=$|[\s\])}_.,+-])/i

function rowResolutionLines (r) {
  if (Array.isArray(r?.terms)) {
    for (const t of r.terms) {
      const txt = typeof t === 'string' ? t : String(t?.text || '')
      const m = RES_TERM_RX.exec(txt)
      if (m) return m[1]
      if (/^4k$/i.test(txt.trim())) return '2160'
    }
  }
  const title = String(r?.title || '')
  const m = RES_TITLE_RX.exec(title)
  if (m) return m[1] || m[2]
  if (/\b4k\b/i.test(title)) return '2160'
  return ''
}

function rowPerEpBytes (r) {
  const p = Number(r?.packSize?.perEpisode)
  if (Number.isFinite(p) && p > 0) return p
  const sz = Number(r?.size)
  if (!Number.isFinite(sz) || sz <= 0) return 0
  const eps = Number(r?.episodesCovered)
  return eps > 1 ? sz / eps : sz
}

function rowIsDub (r) {
  if (r?.dub === true) return true
  const termsStr = Array.isArray(r?.terms)
    ? r.terms.map((t) => (typeof t === 'string' ? t : String(t?.text || ''))).join(' ')
    : ''
  return /\bdual[\s._-]*audio\b|\bdub(?:bed)?\b|\benglish\s+audio\b|\bdual\b/i.test(`${termsStr} ${r?.title || ''}`)
}

function rowIsAdult (r) {
  return r?.adult === true || r?.sukebei === true || String(r?.host || '').toLowerCase() === 'sukebei'
}

function rowHasDangerous (r) {
  return Array.isArray(r?.dangerousFiles) && r.dangerousFiles.length > 0
}

function rowMatchesLang (r, code) {
  const c = String(code || '').trim().toLowerCase()
  if (!c) return false
  const spec = LANG_PATTERNS[c]
  const lbl = String(r?.language?.label || '').trim().toLowerCase()
  if (spec) {
    if (lbl && (lbl === spec.label || lbl.includes(spec.label))) return true
    if (c === 'eng' && r?.language?.foreign !== true) return true
    const termsStr = Array.isArray(r?.terms)
      ? r.terms.map((t) => (typeof t === 'string' ? t : String(t?.text || ''))).join(' ')
      : ''
    return spec.rx.test(`${r?.title || ''} ${termsStr}`)
  }
  return lbl === c || new RegExp(`\\b${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(String(r?.title || ''))
}

function sizeTierScore (perEpBytes, sizePref, durationMin) {
  const band = SIZE_BANDS[sizePref]
  if (!band || !perEpBytes || perEpBytes <= 0) return 0
  const scale = Math.max(0.25, Math.min(8, (Number(durationMin) || 24) / 24))
  if (sizePref === 'huge') {
    const minB = band.min * scale
    return perEpBytes >= minB ? 2 : (perEpBytes >= minB * 0.7 ? 1 : 0)
  }
  const maxB = band.max * scale
  const targetB = band.target * scale
  if (perEpBytes <= maxB) {
    // Closer to band target within budget gets a tiny tie-break preference
    const ratio = Math.min(perEpBytes, targetB) / Math.max(perEpBytes, targetB)
    return 1 + ratio
  }
  return 0
}

export function hasActiveViewerPrefs (prefs) {
  if (!prefs || typeof prefs !== 'object') return false
  const keys = [
    'resolution', 'size', 'audioLanguage', 'subtitleLanguage',
    'preferDubs', 'groups', 'groupPriority', 'trustedGroups',
    'blacklist', 'untrustedDownloads', 'allowUntrusted',
    'allowRemake', 'adult', 'lastUsed', 'lastSelected'
  ]
  for (const k of keys) {
    const v = prefs[k]
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v) && !v.length) continue
    if (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length) continue
    return true
  }
  return false
}

function cloneRow (r) {
  return {
    ...r,
    labels: Array.isArray(r.labels) ? r.labels.map((l) => (typeof l === 'object' && l ? { ...l } : l)) : [],
    terms: Array.isArray(r.terms) ? r.terms.map((t) => (typeof t === 'object' && t ? { ...t } : t)) : []
  }
}

function updateRowLabels (r, { isBest, isLastUsed }) {
  const raw = Array.isArray(r.labels) ? r.labels : []
  const cleaned = raw.filter((l) => {
    const txt = String(typeof l === 'string' ? l : (l?.text || '')).trim().toLowerCase()
    if (!txt) return false
    if (txt === 'best' || txt === 'best release' || txt === 'last used') return false
    return true
  })
  const out = []
  if (isLastUsed) out.push({ text: 'Last used', cls: 'chip-neutral', title: 'Matches your last used group for this show' })
  if (isBest && !r.seadex) out.push({ text: 'Best', cls: 'chip-good', title: '' })
  out.push(...cleaned)
  r.labels = out
}

/**
 * Apply viewer preferences to a `RankResponse` payload.
 * Returns a fresh payload object with re-filtered, re-ranked sections, crowns, resolution status, and autoplay.
 */
export function applyViewerPrefs (payload, prefs, { duration = 24, isAdultMedia = false } = {}) {
  if (!payload || !payload.sections || !hasActiveViewerPrefs(prefs)) return payload

  const p = prefs || {}
  const hideAdult = String(p.adult || '').toLowerCase() === 'none'
  const blacklist = new Set((Array.isArray(p.blacklist) ? p.blacklist : []).map(normGroup).filter(Boolean))
  const trustedExtra = new Set((Array.isArray(p.trustedGroups) ? p.trustedGroups : []).map(normGroup).filter(Boolean))
  const prefGroups = (Array.isArray(p.groups) ? p.groups : []).map(normGroup).filter(Boolean)
  const prefGroupSet = new Set(prefGroups)
  const groupPriority = String(p.groupPriority || 'equivalent').toLowerCase() === 'ladder' ? 'ladder' : 'equivalent'
  const allowRemake = p.allowRemake !== false
  const untrustedMode = (() => {
    const uv = String(p.untrustedDownloads || '').toLowerCase()
    if (uv === 'last' || uv === 'allow' || uv === 'never') return uv
    if (p.allowUntrusted === false) return 'never'
    return 'last'
  })()
  const wantedRes = String(p.resolution || '').replace(/p$/i, '').trim()
  const sizePref = SIZE_BANDS[String(p.size || '').toLowerCase()] ? String(p.size).toLowerCase() : ''
  const audioLang = String(p.audioLanguage || '').trim().toLowerCase()
  const subLang = String(p.subtitleLanguage || '').trim().toLowerCase()
  const preferDubs = p.preferDubs === true
  const lastUsedGroup = normGroup(p.lastUsed?.group)
  const lastUsedRes = String(p.lastUsed?.resolution || '').replace(/p$/i, '').trim()
  const lastSelectedHash = String(p.lastSelected?.hash || '').trim().toLowerCase()

  const secs = payload.sections || {}
  const cloneList = (arr) => (Array.isArray(arr) ? arr.filter(Boolean).map(cloneRow) : [])

  let recommended = cloneList(secs.recommended)
  let unconfirmed = cloneList(secs.unconfirmed)
  let usenet = cloneList(secs.usenet)
  let external = cloneList(secs.external)
  let priv = cloneList(secs.private)
  let foreign = cloneList(secs.foreign)
  let possible = cloneList(secs.possible)
  let unseeded = cloneList(secs.unseeded)

  const hadAdultOnly = hideAdult && (isAdultMedia || (recommended.length > 0 && recommended.every(rowIsAdult)))

  const applyBaseFilters = (arr) => arr.filter((r) => {
    if (hideAdult && rowIsAdult(r)) return false
    const g = rowGroup(r)
    if (g && blacklist.has(g)) return false
    return true
  })

  recommended = applyBaseFilters(recommended)
  unconfirmed = applyBaseFilters(unconfirmed)
  usenet = applyBaseFilters(usenet)
  external = applyBaseFilters(external)
  priv = applyBaseFilters(priv)
  foreign = applyBaseFilters(foreign)
  possible = applyBaseFilters(possible)
  unseeded = applyBaseFilters(unseeded)

  // Apply viewer's Trusted groups
  const markTrusted = (arr) => {
    for (const r of arr) {
      const g = rowGroup(r)
      if (g && trustedExtra.has(g) && !r.trusted) {
        r.trusted = true
        r.trustedBy = 'group'
      }
    }
  }
  for (const arr of [recommended, unconfirmed, usenet, foreign, possible, unseeded]) markTrusted(arr)

  // If viewer asked for a non-English subtitle or audio language, promote matching foreign rows into recommended
  const nonEngTarget = [subLang, audioLang].filter((c) => c && c !== 'eng')
  if (nonEngTarget.length && foreign.length) {
    const promoted = []
    const keptForeign = []
    for (const r of foreign) {
      if (nonEngTarget.some((c) => rowMatchesLang(r, c))) promoted.push(r)
      else keptForeign.push(r)
    }
    if (promoted.length) {
      recommended = [...recommended, ...promoted]
      foreign = keptForeign
    }
  }

  // Filter out remakes/re-encodes from recommended when allowRemake is explicitly false
  if (!allowRemake) {
    recommended = recommended.filter((r) => r.remake !== true)
  }

  // Untrusted mode: 'never' moves untrusted rows out of recommended into possible
  if (untrustedMode === 'never') {
    const kept = []
    const demoted = []
    for (const r of recommended) {
      if (r.trusted === true || r.seadex === true) {
        kept.push(r)
      } else {
        demoted.push({
          ...r,
          type: 'alt',
          cardType: 'default',
          crown: null,
          possibleReason: r.possibleReason || 'not_trusted',
          possible: r.possible || { badge: 'Untrusted', why: 'Hidden from Recommended by your Untrusted preference.', cls: 'chip-warn' }
        })
      }
    }
    recommended = kept
    if (demoted.length) possible = [...possible, ...demoted]
  }

  // Score & stably sort recommended according to viewer preferences
  const scored = recommended.map((r, idx) => {
    const g = rowGroup(r)
    const rHash = String(r.hash || '').toLowerCase()
    const isDangerous = rowHasDangerous(r)
    const isTrusted = r.trusted === true || r.seadex === true
    const trustBucket = untrustedMode === 'last' ? (isTrusted ? 1 : 0) : 1

    const isLastSelected = Boolean(lastSelectedHash && rHash && rHash === lastSelectedHash)
    const isLastGroup = Boolean(lastUsedGroup && g && g === lastUsedGroup)
    const lastUsedMatch = isLastSelected ? 3 : (isLastGroup ? (lastUsedRes && rowResolutionLines(r) === lastUsedRes ? 2 : 1) : 0)

    let groupRank = 0
    if (g && prefGroupSet.has(g)) {
      if (groupPriority === 'ladder') {
        groupRank = prefGroups.length - prefGroups.indexOf(g)
      } else {
        groupRank = 1
      }
    }

    const resMatch = wantedRes ? (rowResolutionLines(r) === wantedRes ? 1 : 0) : 0
    const dubMatch = preferDubs && rowIsDub(r) ? 1 : 0
    const subMatch = subLang ? (rowMatchesLang(r, subLang) ? 1 : 0) : 0
    const audMatch = audioLang ? (rowMatchesLang(r, audioLang) ? 1 : 0) : 0
    const langMatch = (subMatch ? 2 : 0) + (audMatch ? 1 : 0)
    const sizeMatch = sizePref ? sizeTierScore(rowPerEpBytes(r), sizePref, duration) : 0

    return {
      r,
      idx,
      isDangerous,
      trustBucket,
      lastUsedMatch,
      groupRank,
      resMatch,
      dubMatch,
      langMatch,
      sizeMatch
    }
  })

  scored.sort((a, b) => {
    if (a.isDangerous !== b.isDangerous) return a.isDangerous ? 1 : -1
    if (a.trustBucket !== b.trustBucket) return b.trustBucket - a.trustBucket
    if (a.lastUsedMatch !== b.lastUsedMatch) return b.lastUsedMatch - a.lastUsedMatch
    if (a.resMatch !== b.resMatch) return b.resMatch - a.resMatch
    if (a.langMatch !== b.langMatch) return b.langMatch - a.langMatch
    if (a.groupRank !== b.groupRank) return b.groupRank - a.groupRank
    if (a.dubMatch !== b.dubMatch) return b.dubMatch - a.dubMatch
    if (a.sizeMatch !== b.sizeMatch) return b.sizeMatch - a.sizeMatch
    return a.idx - b.idx
  })

  recommended = scored.map((s) => s.r)

  // Recompute crowns & labels on recommended
  let bestAssigned = false
  let lastUsedAssigned = false
  for (const r of recommended) {
    const g = rowGroup(r)
    const rHash = String(r.hash || '').toLowerCase()
    const isLast = !lastUsedAssigned && !rowHasDangerous(r) && Boolean(
      (lastSelectedHash && rHash === lastSelectedHash) ||
      (lastUsedGroup && g === lastUsedGroup)
    )
    if (isLast) lastUsedAssigned = true

    let isBest = false
    if (!bestAssigned && !r.seadex && !rowHasDangerous(r)) {
      isBest = true
      bestAssigned = true
    }

    if (r.seadex) {
      r.type = 'alt'
      r.cardType = 'default'
      r.crown = isLast ? 'lastUsed' : (r.seadexBest ? 'curatedBest' : null)
    } else if (isBest) {
      r.type = 'best'
      r.cardType = 'best'
      r.crown = isLast ? 'lastUsed' : 'best'
    } else {
      r.type = 'alt'
      r.cardType = 'default'
      r.crown = isLast ? 'lastUsed' : null
    }
    updateRowLabels(r, { isBest, isLastUsed: isLast })
  }

  // Compute accurate resolution metadata for UI relaxNote
  let resMeta = payload.resolution
  if (wantedRes) {
    const matched = recommended.filter((r) => rowResolutionLines(r) === wantedRes).length
    resMeta = {
      wanted: wantedRes,
      matched,
      relaxed: matched < recommended.length
    }
  } else if (p.resolution === '') {
    resMeta = { wanted: '', matched: recommended.length, relaxed: false }
  }

  const seenKeys = new Set()
  const raw = [...recommended, ...unconfirmed, ...usenet, ...external, ...foreign, ...possible, ...priv, ...unseeded]
    .filter((r) => {
      const k = r.key || r.hash
      if (!k || seenKeys.has(k)) return false
      seenKeys.add(k)
      return true
    })

  const autoplayRow = recommended.find((r) => !rowHasDangerous(r) && r.kind !== 'nzb' && (r.seeders == null || r.seeders > 0)) ||
    recommended.find((r) => !rowHasDangerous(r)) ||
    null

  const out = {
    ...payload,
    sections: {
      recommended,
      unconfirmed,
      usenet,
      external,
      private: priv,
      foreign,
      possible,
      unseeded,
      raw
    },
    resolution: resMeta,
    autoplay: autoplayRow?.key || null
  }
  if (hadAdultOnly && !recommended.length) {
    out.pick = { ...(payload.pick || {}), reason: 'adult_blocked' }
  }
  return out
}

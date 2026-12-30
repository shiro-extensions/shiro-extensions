import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildAnswersIndex, buildWorkMenusIndex, openSeedStore } from '../server/seed-store.mjs'

test('seed-store passes through selectedFiles -> delivery.selectedFiles and targetFile on multi-file packs and Archive.org direct HTTPS rows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiru-ext-sf-'))
  try {
    const answersPath = path.join(dir, 'live', 'serve', 'live', 'episode-answers.jsonl')
    const workMenusPath = path.join(dir, 'work-menus.jsonl')
    fs.mkdirSync(path.dirname(answersPath), { recursive: true })

    const btihPack = 'a'.repeat(40)
    const btihPlain = 'b'.repeat(40)
    const exactFile = '158_20231208/#154 じいちゃんの家出だゾ.mkv'
    const aoUrl = 'https://archive.org/download/sazae-san-059-to-421/Sazae-san%20-%20249%20(1974.07.07).mkv'

    // Work menu has the pack row WITHOUT selectedFiles (as baked at work level)
    fs.writeFileSync(workMenusPath, JSON.stringify({
      anilistId: 966,
      recommended: [{
        btih: btihPack,
        name: 'Crayon Shin-chan 101 - 200 [TV RECORDINGS 1440x1080]',
        site: 'archive_org',
        host: 'archive_org',
        webSeedUrl: 'https://archive.org/download/',
        seeders: 1,
        size: 100_000_000_000
      }]
    }) + '\n')

    const records = [
      // 1. Multi-file torrent hydrated over work-menu row -> must inherit episode-specific selectedFiles & delivery
      {
        anilistId: 966,
        episode: 154,
        rows: [{
          btih: btihPack,
          name: 'Crayon Shin-chan 101 - 200 [TV RECORDINGS 1440x1080]',
          site: 'archive_org',
          host: 'archive_org',
          webSeedUrl: 'https://archive.org/download/',
          seeders: 1,
          size: 500_000_000,
          targetFile: exactFile,
          selectedFiles: [{ index: 208, path: exactFile }]
        }]
      },
      // 2. Archive.org direct HTTPS external row -> must keep kind=external, externalUrl, link, targetFile, no delivery
      {
        anilistId: 2406,
        episode: 249,
        rows: [{
          kind: 'external',
          name: 'Sazae-san - 249 (1974-07-07) [Archive.org]',
          site: 'archive_org',
          host: 'archive_org',
          externalUrl: aoUrl,
          pageUrl: 'https://archive.org/details/sazae-san-059-to-421',
          targetFile: 'Sazae-san - 249 (1974.07.07).mkv',
          size: 320_000_000
        }]
      },
      // 3. Plain single-file torrent without selectedFiles -> backwards-compatible (no delivery/selectedFiles added)
      {
        anilistId: 1,
        episode: 1,
        rows: [{
          btih: btihPlain,
          name: '[Group] Cowboy Bebop - 01 [1080p].mkv',
          site: 'nyaa',
          host: 'nyaa',
          seeders: 25,
          size: 1_200_000_000
        }]
      }
    ]
    fs.writeFileSync(answersPath, records.map((r) => JSON.stringify(r)).join('\n') + '\n')

    await buildAnswersIndex(answersPath, path.join(dir, 'answers.idx.json'))
    await buildWorkMenusIndex(workMenusPath, path.join(dir, 'work-menus.idx.json'))

    const store = openSeedStore(dir)
    assert.ok(store.ready, 'store should be ready')

    const resPack = store.getRankPayload(966, 154)
    const packRow = resPack.sections.recommended.find((r) => r.hash === btihPack)
    assert.ok(packRow, 'pack row should be in recommended')
    assert.deepEqual(packRow.selectedFiles, [{ index: 208, path: exactFile }])
    assert.deepEqual(packRow.delivery, {
      verdict: 'verified',
      selectedFiles: [{ index: 208, path: exactFile }],
      wantedEpisodes: [154]
    })
    assert.equal(packRow.targetFile, exactFile)

    const resExt = store.getRankPayload(2406, 249)
    const extRow = resExt.sections.external.find((r) => r.externalUrl === aoUrl)
    assert.ok(extRow, 'Archive.org direct HTTPS row should be in external')
    assert.equal(extRow.kind, 'external')
    assert.equal(extRow.link, aoUrl)
    assert.equal(extRow.targetFile, 'Sazae-san - 249 (1974.07.07).mkv')
    assert.equal(extRow.delivery, undefined)

    const resPlain = store.getRankPayload(1, 1)
    const plainRow = resPlain.sections.recommended.find((r) => r.hash === btihPlain)
    assert.ok(plainRow, 'plain torrent row should be in recommended')
    assert.equal(plainRow.selectedFiles, undefined)
    assert.equal(plainRow.delivery, undefined)
    assert.equal(plainRow.targetFile, undefined)
    store.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

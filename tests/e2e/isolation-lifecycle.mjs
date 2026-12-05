/**
 * Focused regression E2E for isolation / overlay-lifecycle synchronization
 * (task 68714 acceptance A1-A5). Runs against the production `dist/` build via
 * `vite preview` and drives the real t1_crop sample + real models in a
 * Chromium browser.
 *
 *   A1  mindmap -> isolate a label -> run mindmap-fast: old isolation HUD and
 *       selection are gone and the new overlay LUT is complete.
 *   A2  Native labels exported while isolated contain EVERY label, not just
 *       the isolated region.
 *   A3  Replacing the base volume hides the HUD and clears any stats-panel
 *       selected state (including the panel left in the closed <dialog>).
 *   A4  A model switch that fails before the overlay swap (WASM asset
 *       aborted) falls back to the previous segmentation with isolation reset
 *       and the full palette restored; a first-run failure leaves no overlay.
 *   A5  Isolation only touches the overlay volume (nv.volumes[1]); the base
 *       volume (nv.volumes[0]) geometry/opacity is unchanged.
 *
 * Usage:
 *   node tests/e2e/isolation-lifecycle.mjs
 * Env:
 *   BC_CHROME_PATH  explicit Chromium/Chrome executable
 *   BC_BACKEND      inference/viewer backend (default: webgl2 for headless CI)
 *   BC_PORT         preview port (default 4188)
 *
 * The full upstream suite lives in browser-suite.mjs; this file is the focused
 * lifecycle regression and is safe to run independently.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'
import { preview } from 'vite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const sampleNifti = path.join(root, 'public', 't1_crop.nii.gz')
const backend = process.env.BC_BACKEND || 'webgl2'
const port = Number(process.env.BC_PORT || 4188)

function findChrome() {
  if (process.env.BC_CHROME_PATH && fs.existsSync(process.env.BC_CHROME_PATH)) {
    return process.env.BC_CHROME_PATH
  }
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ]
  // Playwright's cached Chromium under every plausible LocalAppData root
  // (benchmark harnesses may redirect USERPROFILE/LOCALAPPDATA).
  const localRoots = [
    process.env.LOCALAPPDATA,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : null,
    'C:\\Users\\Administrator\\AppData\\Local',
  ].filter(Boolean)
  for (const local of localRoots) {
    const pwCache = path.join(local, 'ms-playwright')
    if (!fs.existsSync(pwCache)) continue
    const revs = fs
      .readdirSync(pwCache)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort()
      .reverse()
    for (const rev of revs) {
      const exe = path.join(pwCache, rev, 'chrome-win64', 'chrome.exe')
      if (fs.existsSync(exe)) candidates.unshift(exe)
    }
  }
  return candidates.find((p) => fs.existsSync(p)) || undefined
}

function parseNiftiGz(filePath) {
  const rawBuf = fs.readFileSync(filePath)
  const raw = rawBuf[0] === 0x1f && rawBuf[1] === 0x8b ? zlib.gunzipSync(rawBuf) : rawBuf
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  assert.equal(dv.getInt32(0, true), 348, 'NIfTI-1 header')
  const dims = [dv.getInt16(40, true), dv.getInt16(42, true), dv.getInt16(44, true), dv.getInt16(46, true)]
  const datatype = dv.getInt16(70, true)
  const voxOffset = Math.max(352, Math.round(dv.getFloat32(108, true)))
  const nvox = dims[1] * dims[2] * dims[3]
  const body = raw.subarray(voxOffset)
  let voxels
  if (datatype === 2) voxels = new Uint8Array(body.buffer, body.byteOffset, nvox)
  else if (datatype === 4) {
    const aligned = body.byteOffset % 2 === 0 ? body : Uint8Array.from(body)
    voxels = new Int16Array(aligned.buffer, aligned.byteOffset, nvox)
  } else throw new Error(`Unexpected NIfTI datatype ${datatype}`)
  const hist = new Array(256).fill(0)
  for (let i = 0; i < voxels.length; i++) hist[voxels[i]]++
  return { dims, datatype, labels: hist.map((count, label) => ({ label, count })).filter((x) => x.count > 0) }
}

const twoFrames = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))

async function dump(page, tag) {
  return page.evaluate((tag) => {
    const bc = window.__brainchop
    const nv = bc?.nv
    const hud = document.getElementById('isoHud')
    const lut = nv?.volumes?.[1]?.colormapLabel?.lut
    let colored = 0
    if (lut) for (let i = 0; i + 3 < lut.length; i += 4) if (lut[i + 3] > 0 && (lut[i] || lut[i + 1] || lut[i + 2])) colored++
    const panel = document.querySelector('#dialogMessage #statsPanel')
    return {
      tag,
      busy: bc?.busy,
      volumes: nv?.volumes?.length,
      segKind: bc?.seg?.kind ?? null,
      segId: bc?.seg?.entry?.id ?? null,
      iso: bc?.getIsolationState?.() ?? null,
      hudHidden: hud?.hidden ?? null,
      hudText: hud?.textContent ?? null,
      lutColored: colored,
      panelExists: !!panel,
      isoRows: panel?.querySelectorAll('.stat-row.is-isolated').length ?? null,
      activeBtns: panel?.querySelectorAll('.stat-iso.active').length ?? null,
      ariaTrue: panel?.querySelectorAll('.stat-iso[aria-pressed="true"]').length ?? null,
      dialogOpen: document.getElementById('appDialog')?.open ?? null,
      dialogTitle: document.getElementById('dialogTitle')?.textContent ?? null,
      dialogMsg: (document.getElementById('dialogMessage')?.textContent || '').replace(/\s+/g, ' ').slice(0, 200),
      baseOpacity: nv?.volumes?.[0]?.opacity,
      bgSlider: document.getElementById('opacitySlider0')?.value,
    }
  }, tag)
}

const previewServer = await preview({ root, preview: { host: '127.0.0.1', port, strictPort: false } })
const baseUrl = previewServer.resolvedUrls.local[0].replace(/\/?$/, '/')
console.log(`Preview: ${baseUrl} (backend=${backend})`)

const executablePath = findChrome()
const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'],
})
const failures = []
const check = (name, cond, detail) => {
  if (!cond) failures.push(name)
  console.log(`[${cond ? 'PASS' : 'FAIL'}] ${name}${detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`)
}

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true })
  const page = await ctx.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(e.message))

  await page.goto(`${baseUrl}?backend=${backend}&viewer=webgl2`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => window.__brainchop?.nv?.volumes?.[0]?.img?.length > 0, { timeout: 30_000 })
  await twoFrames(page)

  // ---- A1 + A2 + A5: mindmap, isolate via Stats UI, export, switch ----
  await page.evaluate(async () => { await window.__brainchop.runModelById('mindmap') })
  await twoFrames(page)
  check('mindmap segmentation ready', (await dump(page, 'mindmap')).segId === 'mindmap')

  const target = await page.evaluate(() => {
    const arr = window.__brainchop.seg.labels
    const hist = new Array(256).fill(0)
    for (const v of arr) hist[v]++
    let best = 2, bestCount = 0
    for (let i = 1; i < 256; i++) if (hist[i] > bestCount) { bestCount = hist[i]; best = i }
    return best
  })

  await page.click('#saveStatsBtn')
  await page.waitForSelector('#statsPanel')
  await page.locator(`#statsRows .stat-row[data-label="${target}"] .stat-iso`).click()
  await page.waitForFunction(() => !document.getElementById('appDialog')?.open)
  await twoFrames(page)
  await page.waitForTimeout(300)
  const isolated = await dump(page, 'isolated')
  check('A1/A5 isolation active (HUD + hook + single LUT entry)',
    isolated.hudHidden === false && isolated.lutColored === 1 && isolated.iso?.label === target, isolated)
  check('Stats panel selection follows isolation', isolated.isoRows === 1 && isolated.activeBtns === 1 && isolated.ariaTrue === 1, isolated)
  check('A5 base layer untouched by isolation', Number(isolated.baseOpacity) === 1 && isolated.bgSlider === '1', isolated)

  // A2: native export while isolated
  await page.click('#saveBtn')
  await page.waitForSelector('.save-sheet')
  const downloadPromise = page.waitForEvent('download', { timeout: 120_000 })
  await page.click('.save-opt:has-text("Native space")')
  const download = await downloadPromise
  await page.waitForFunction(() => !window.__brainchop.busy, { timeout: 120_000 })
  await page.waitForTimeout(400)
  const exported = parseNiftiGz(await download.path())
  check('A2 native export contains all labels while isolated', exported.labels.length >= 10 && exported.labels.some((l) => l.label === target),
    { filename: download.suggestedFilename(), labelCount: exported.labels.length })

  // A1: switch to mindmap-fast with isolation still active
  await page.evaluate(async () => { await window.__brainchop.runModelById('mindmap-fast') })
  await twoFrames(page)
  await page.waitForTimeout(500)
  const switched = await dump(page, 'fast')
  check('A1 new model result active', switched.segId === 'mindmap-fast' && switched.volumes === 2, switched)
  check('A1 old isolation cleared (HUD hidden + empty + hook null)',
    switched.hudHidden === true && !switched.hudText && switched.iso?.label === null && switched.iso?.tissueIndex === null, switched)
  check('A1 new overlay palette complete', switched.lutColored >= 15, { lutColored: switched.lutColored })

  // ---- A3: isolate on fast via Stats UI, replace base via openLocalFiles chain ----
  await page.click('#saveStatsBtn')
  await page.waitForSelector('#statsPanel')
  await page.locator('#statsRows .stat-row:first-child .stat-iso').click()
  await page.waitForFunction(() => !document.getElementById('appDialog')?.open)
  await twoFrames(page)
  await page.waitForTimeout(300)
  const fastIso = await dump(page, 'fast-isolated')
  check('fast isolation active for A3 setup', fastIso.hudHidden === false && fastIso.lutColored === 1 && fastIso.iso?.label !== null, fastIso)

  await page.evaluate(async (sampleUrl) => {
    const blob = await (await fetch(sampleUrl)).blob()
    const file = new File([blob], 't1_crop.nii.gz', { type: 'application/gzip' })
    await window.__brainchop.openLocalFiles([file])
  }, './t1_crop.nii.gz')
  await page.waitForFunction(
    () => window.__brainchop.nv.volumes.length === 1 && !window.__brainchop.busy && window.__brainchop.seg === null,
    { timeout: 60_000 },
  )
  await twoFrames(page)
  await page.waitForTimeout(600)
  const replaced = await dump(page, 'base-replaced')
  check('A3 HUD hidden + cleared after base replacement', replaced.hudHidden === true && !replaced.hudText, replaced)
  check('A3 isolation hook reset', replaced.iso && replaced.iso.label === null && replaced.iso.tissueIndex === null && replaced.iso.hudHidden === true, replaced.iso)
  check('A3 lingering stats panel has no residual selection',
    replaced.panelExists === true && replaced.isoRows === 0 && replaced.activeBtns === 0 && replaced.ariaTrue === 0, replaced)
  await page.click('#saveStatsBtn')
  await page.waitForTimeout(400)
  const statsEmpty = await page.evaluate(() => ({
    hasPanel: !!document.querySelector('#dialogMessage #statsPanel'),
    msg: document.getElementById('dialogMessage')?.textContent?.trim().slice(0, 80),
  }))
  check('A3 reopening Stats reports no segmentation', !statsEmpty.hasPanel && /No segmentation/i.test(statsEmpty.msg), statsEmpty)
  await page.keyboard.press('Escape').catch(() => {})
  await ctx.close()

  // ---- A4: failure fallback (abort the next model's backend WASM) ----
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
  const page2 = await ctx2.newPage()
  const errors2 = []
  page2.on('pageerror', (e) => errors2.push(e.message))
  await page2.goto(`${baseUrl}?backend=${backend}&viewer=webgl2`, { waitUntil: 'domcontentloaded' })
  await page2.waitForFunction(() => window.__brainchop?.nv?.volumes?.[0]?.img?.length > 0, { timeout: 30_000 })
  await twoFrames(page2)
  await page2.evaluate(async () => { await window.__brainchop.runModelById('mindmap') })
  await twoFrames(page2)
  await page2.evaluate(() => window.__brainchop.isolateLabel(2))
  await twoFrames(page2)
  await page2.waitForTimeout(300)
  const beforeFail = await dump(page2, 'before-fail')
  check('A4 setup: isolation active before forced failure', beforeFail.hudHidden === false && beforeFail.lutColored === 1, beforeFail)

  await ctx2.route('**/brainchop-mindmap-fast*.wasm', (route) => route.abort('failed'))
  await page2.evaluate(async () => { await window.__brainchop.runModelById('mindmap-fast') })
  await ctx2.unroute('**/brainchop-mindmap-fast*.wasm').catch(() => {})
  await twoFrames(page2)
  await page2.waitForTimeout(700)
  const afterFail = await dump(page2, 'after-fail')
  check('A4 failure modal shown', afterFail.dialogOpen === true && /Segmentation failed/i.test(afterFail.dialogTitle), afterFail)
  check('A4 previous segmentation retained as fallback', afterFail.segId === 'mindmap' && afterFail.volumes === 2, afterFail)
  check('A4 isolation reset on failure fallback (HUD + full palette + hook)',
    afterFail.hudHidden === true && !afterFail.hudText && afterFail.lutColored >= 15 &&
      afterFail.iso?.label === null && afterFail.iso?.tissueIndex === null, afterFail)
  check('A4 no uncaught page errors', errors2.length === 0, errors2.slice(0, 3))
  await ctx2.close()

  check('no uncaught page errors in main flow', pageErrors.length === 0, pageErrors.slice(0, 3))
} finally {
  await browser.close()
  await previewServer.httpServer.close()
}

if (failures.length) {
  console.error(`\nISOLATION LIFECYCLE REGRESSION: ${failures.length} FAILED -> ${failures.join('; ')}`)
  process.exit(1)
}
console.log('\nISOLATION LIFECYCLE REGRESSION: ALL CHECKS PASSED')

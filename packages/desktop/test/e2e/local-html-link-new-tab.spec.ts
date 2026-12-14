import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from 'playwright'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { launchElectron, waitForEditor, waitForMenuReady } from './helpers'

// Regression: a local `.html` link in a markdown document opens a NEW read-only
// HTML tab every time it is clicked. The markdown tab survives untouched, and
// an already-open copy of the prototype (same path) must not turn the click
// into a silent tab switch — that read as "PRD replaced by the prototype".
//
// Default case uses a synthetic fixture. Set MOMARK_REAL_PRD to the real PRD
// path to drive the exact document the bug was reported on (its prototype is
// expected next to it).

const REAL_PRD = process.env.MOMARK_REAL_PRD || ''

interface TabInfo {
  id: string
  kind: string
  pathname: string
  filename: string
}

interface EditorSnapshot {
  tabs: TabInfo[]
  currentId: string | null
  currentKind: string | null
  currentPathname: string | null
}

const readEditorState = (page: Page): Promise<EditorSnapshot> =>
  page.evaluate(() => {
    const root = document.querySelector('#app') as
      | (Element & {
          __vue_app__?: { config?: { globalProperties?: Record<string, unknown> } }
        })
      | null
    const pinia = root?.__vue_app__?.config?.globalProperties?.$pinia as
      | { _s?: Map<string, Record<string, unknown>> }
      | undefined
    const store = pinia?._s?.get('editor') as
      | {
          tabs: TabInfo[]
          currentFile: TabInfo | null
        }
      | undefined
    if (!store) throw new Error('editor store not reachable')
    return {
      tabs: store.tabs.map((t) => ({
        id: t.id,
        kind: t.kind,
        pathname: t.pathname,
        filename: t.filename
      })),
      currentId: store.currentFile?.id ?? null,
      currentKind: store.currentFile?.kind ?? null,
      currentPathname: store.currentFile?.pathname ?? null
    }
  })

const selectTab = (page: Page, tabId: string): Promise<boolean> =>
  page.evaluate((id) => {
    const root = document.querySelector('#app') as
      | (Element & {
          __vue_app__?: { config?: { globalProperties?: Record<string, unknown> } }
        })
      | null
    const pinia = root?.__vue_app__?.config?.globalProperties?.$pinia as
      | { _s?: Map<string, { UPDATE_CURRENT_FILE?: (t: unknown) => void }> }
      | undefined
    const store = pinia?._s?.get('editor')
    const tabs = (store as unknown as { tabs?: Array<{ id: string }> } | undefined)?.tabs
    const tab = tabs?.find((t) => t.id === id)
    if (!store?.UPDATE_CURRENT_FILE || !tab) return false
    store.UPDATE_CURRENT_FILE(tab)
    return true
  }, tabId)

// Click the rendered markdown link (span.mu-link) whose text matches.
const clickMarkdownLink = async (page: Page, text: string): Promise<boolean> =>
  page.evaluate((needle) => {
    const links = Array.from(document.querySelectorAll('span.mu-link'))
    const el = links.find((a) => (a.textContent ?? '').includes(needle))
    if (!el) return false
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    return true
  }, text)

interface Fixture {
  prdPath: string
  htmlName: string
  cleanup: () => void
}

const createFixture = (): Fixture => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momark-html-link-'))
  const htmlName = '通用报告页配置原型-单文件.html'
  const prdPath = path.join(dir, '【志愿通】-通用报告页配置与录题改造PRD.md')
  fs.writeFileSync(
    prdPath,
    `# 通用报告页配置与录题改造 PRD\n\n交互原型：[报告配置原型](${htmlName})（录题页在原型内打开）\n`
  )
  fs.writeFileSync(
    path.join(dir, htmlName),
    '<!doctype html><html><head><meta charset="utf-8"><title>配置原型</title></head><body><h1>原型</h1></body></html>'
  )
  return { prdPath, htmlName, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

const runScenario = async (prdPath: string, htmlName: string): Promise<void> => {
  let app: ElectronApplication | null = null
  try {
    const launched = await launchElectron([prdPath], { suppressErrorDialog: true })
    app = launched.app
    const page = launched.page
    await waitForEditor(page)
    await waitForMenuReady(app)
    await page.waitForSelector('span.mu-link', { state: 'attached', timeout: 15000 })

    const before = await readEditorState(page)
    expect(before.tabs).toHaveLength(1)
    const prdTab = before.tabs[0]
    expect(prdTab.kind).toBe('markdown')

    // First click: a new html tab opens and is selected; the PRD tab survives.
    expect(await clickMarkdownLink(page, '报告配置原型')).toBe(true)
    await page.waitForTimeout(1500)
    const afterFirst = await readEditorState(page)
    expect(afterFirst.tabs).toHaveLength(2)
    const prdAfter = afterFirst.tabs.find((t) => t.id === prdTab.id)
    expect(prdAfter?.pathname).toBe(prdTab.pathname)
    const htmlTabs1 = afterFirst.tabs.filter((t) => t.kind === 'html')
    expect(htmlTabs1).toHaveLength(1)
    expect(htmlTabs1[0].pathname.endsWith(htmlName)).toBe(true)
    expect(afterFirst.currentId).toBe(htmlTabs1[0].id)
    expect(afterFirst.currentKind).toBe('html')

    // Back to the PRD, click again: the already-open prototype must NOT turn
    // the click into a switch — a second html tab is added, PRD stays.
    expect(await selectTab(page, prdTab.id)).toBe(true)
    await page.waitForTimeout(300)
    expect(await clickMarkdownLink(page, '报告配置原型')).toBe(true)
    await page.waitForTimeout(1500)
    const afterSecond = await readEditorState(page)
    expect(afterSecond.tabs).toHaveLength(3)
    expect(afterSecond.tabs.find((t) => t.id === prdTab.id)).toBeTruthy()
    const htmlTabs2 = afterSecond.tabs.filter((t) => t.kind === 'html')
    expect(htmlTabs2).toHaveLength(2)
    expect(afterSecond.currentId).not.toBe(prdTab.id)
    expect(afterSecond.currentKind).toBe('html')
  } finally {
    if (app) await app.close()
  }
}

test.describe('Local .html link opens a new tab', () => {
  test('synthetic PRD: every click adds a read-only html tab, the md tab stays', async () => {
    const fixture = createFixture()
    try {
      await runScenario(fixture.prdPath, fixture.htmlName)
    } finally {
      fixture.cleanup()
    }
  })

  test('real reported PRD: same behavior on the 931KB single-file prototype', async () => {
    test.skip(!REAL_PRD, 'MOMARK_REAL_PRD not set')
    const htmlName = '通用报告页配置原型-单文件.html'
    expect(fs.existsSync(path.join(path.dirname(REAL_PRD), htmlName))).toBe(true)
    await runScenario(REAL_PRD, htmlName)
  })
})

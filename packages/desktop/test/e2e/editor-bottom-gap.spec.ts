import { expect, test } from '@playwright/test'
import type { ElectronApplication, Page } from 'playwright'
import { clickMenuById, launchWithMarkdown } from './helpers'

// 2026-12-02（用户实报）：
// ① 正文末尾之后还能往下滚一大段，标题轨进度要滚到最底才 100%——底部内边距
//    整段成了可滚动空白；
// ② 拖动右栏分隔线时会出现 ⅓/½ 虚线参考线，用户要求去掉（吸附本身保留）。
// 这里把两条都钉住：最后一块必须贴住视口底边、正文末尾进度即 100%，拖动中
// 不再有任何 .splitter-snaps / .sp-snap 节点。

const buildDoc = (): string => {
  const parts = ['# 文末空白回归', '']
  for (let i = 1; i <= 35; i++) {
    parts.push(`第 ${i} 段。Lorem ipsum dolor sit amet, consectetur adipiscing elit.`)
    parts.push('')
  }
  return parts.join('\n') + '\n'
}

const measureTail = (page: Page) =>
  page.evaluate(() => {
    const scroller = document.querySelector('.editor-component') as HTMLElement
    const host = scroller.querySelector('.mu-container') as HTMLElement
    const blocks = [...host.children] as HTMLElement[]
    const last = blocks[blocks.length - 1]
    const scRect = scroller.getBoundingClientRect()
    const lastBottomInContent =
      scroller.scrollTop + last.getBoundingClientRect().bottom - scRect.top
    return {
      clientHeight: scroller.clientHeight,
      scrollHeight: scroller.scrollHeight,
      lastBottomInContent,
      contentMax: lastBottomInContent - scroller.clientHeight
    }
  })

test.describe('Editor bottom gap + splitter snap guides', () => {
  let app: ElectronApplication
  let page: Page

  test.beforeAll(async () => {
    const launched = await launchWithMarkdown(buildDoc())
    app = launched.app
    page = launched.page
    await page.waitForSelector('.mu-container')
  })

  test.afterAll(async () => {
    if (app) await app.close()
  })

  test('the last block ends at the viewport bottom, not a screen above it', async () => {
    const tail = await measureTail(page)
    // 文档本身超过一屏，必须可滚动。
    expect(tail.contentMax).toBeGreaterThan(100)

    // 可滚动高度只比正文多出末段自身的 margin（8px），不能再有 140px / 100vh 内边距。
    const extra = tail.scrollHeight - tail.clientHeight - tail.contentMax
    expect(extra).toBeLessThanOrEqual(16)

    // 滚到正文末尾（不是滚动容器的绝对底部），最后一块应贴住视口底边。
    await page.evaluate(() => {
      const scroller = document.querySelector('.editor-component') as HTMLElement
      const host = scroller.querySelector('.mu-container') as HTMLElement
      const blocks = [...host.children] as HTMLElement[]
      const last = blocks[blocks.length - 1]
      const scRect = scroller.getBoundingClientRect()
      scroller.scrollTop =
        scroller.scrollTop +
        last.getBoundingClientRect().bottom -
        scRect.top -
        scroller.clientHeight
    })
    await page.waitForTimeout(200)

    const after = await page.evaluate(() => {
      const scroller = document.querySelector('.editor-component') as HTMLElement
      const host = scroller.querySelector('.mu-container') as HTMLElement
      const blocks = [...host.children] as HTMLElement[]
      const last = blocks[blocks.length - 1]
      const scRect = scroller.getBoundingClientRect()
      return {
        gap: scroller.clientHeight - (last.getBoundingClientRect().bottom - scRect.top),
        progress: document.querySelector('.hr-head-progress')?.textContent ?? ''
      }
    })
    expect(after.gap).toBeLessThanOrEqual(16)
    // 正文末尾即 100%：不再需要为了进度条再滚一段空白。
    expect(Number.parseInt(after.progress, 10)).toBeGreaterThanOrEqual(95)
  })

  test('dragging the splitter shows no snap guide lines', async () => {
    await clickMenuById(app, 'rightPanelMenuItem')
    const splitter = page.locator('.splitter')
    await splitter.waitFor({ state: 'visible', timeout: 8000 })

    const box = (await splitter.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 - 120, box.y + box.height / 2, { steps: 6 })

    // 拖动已生效（分隔线进入 drag 态），且没有任何吸附参考线被画出来。
    await expect(page.locator('.win-body.dragging-split')).toHaveCount(1)
    await expect(page.locator('.splitter-snaps')).toHaveCount(0)
    await expect(page.locator('.sp-snap')).toHaveCount(0)

    await page.mouse.up()
    await expect(page.locator('.win-body.dragging-split')).toHaveCount(0)
  })
})

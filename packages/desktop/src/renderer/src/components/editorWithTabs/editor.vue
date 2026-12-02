<template>
  <div
    ref="wrapperRef"
    class="editor-wrapper"
    :class="[{ typewriter: typewriter, focus: focus, source: sourceCode }]"
    :dir="textDirection"
  >
    <div ref="editorRef" class="editor-component" />
    <HtmlPasteChooser
      ref="htmlChooserRef"
      :visible="htmlPasteChooser.visible"
      :x="htmlPasteChooser.x"
      :y="htmlPasteChooser.y"
      :file-name="htmlPasteChooser.name"
      @choose="onHtmlPasteChoose"
      @close="closeHtmlPasteChooser"
    />
    <Teleport to="body">
      <div v-show="imageViewerVisible" class="image-viewer">
        <span class="icon-close" @click="setImageViewerVisible(false)">
          <CloseIcon />
        </span>
        <div ref="imageViewerRef" />
      </div>
    </Teleport>
    <el-dialog
      v-model="dialogTableVisible"
      :show-close="isShowClose"
      :modal="true"
      class="ag-insert-table-dialog"
      width="454px"
      center
      dir="ltr"
    >
      <template #title>
        <div class="dialog-title">
          {{ t('editor.insertTable.title') }}
        </div>
      </template>
      <el-form :model="tableChecker" :inline="true">
        <el-form-item :label="t('editor.insertTable.rows')">
          <el-input-number
            ref="rowInput"
            v-model="tableChecker.rows"
            size="mini"
            controls-position="right"
            :min="1"
            :max="30"
          />
        </el-form-item>
        <el-form-item :label="t('editor.insertTable.columns')">
          <el-input-number
            v-model="tableChecker.columns"
            size="mini"
            controls-position="right"
            :min="1"
            :max="20"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <div class="dialog-footer">
          <el-button @click="dialogTableVisible = false">
            {{ t('common.cancel') }}
          </el-button>
          <el-button type="primary" @click="handleDialogTableConfirm">
            {{ t('common.ok') }}
          </el-button>
        </div>
      </template>
    </el-dialog>
    <editor-search v-if="!sourceCode" />
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, watch, onMounted, onBeforeUnmount, nextTick, markRaw } from 'vue'
import log from 'electron-log'
import {
  Muya,
  AnnotationTool,
  CodeBlockLanguageSelector,
  EmojiSelector,
  FootnoteTool,
  ImageEditTool,
  ImagePathPicker,
  ImageResizeBar,
  ImageToolBar,
  InlineFormatToolbar,
  LinkTools,
  ParagraphFrontButton,
  ParagraphFrontMenu,
  ParagraphQuickInsertMenu,
  PreviewToolBar,
  TableChessboard,
  TableColumnToolbar,
  TableDragBar,
  TableRowColumMenu,
  wordCount as muyaWordCount,
  en,
  de,
  es,
  fr,
  ja,
  ko,
  pt,
  tr,
  zhCN,
  zhTW,
  type ILocale
} from '@muyajs/core'
import {
  exportStyledHTML,
  buildPrintHeaderFooterTemplate,
  type HeaderFooterPart
} from '@/util/exportHtml'
import { applyCursor, isIndexCursor } from '@/util/cursor'
import { inlineFramedHtmlBlocks } from '@/util/exportHtmlBlocks'
import EditorSearch from '../search/index.vue'
import HtmlPasteChooser from './HtmlPasteChooser.vue'
import { placeBubble } from '@/util/bubblePosition'
import bus from '@/bus'
import { DEFAULT_EDITOR_FONT_FAMILY, DEFAULT_CODE_FONT_FAMILY } from '@/config'
import notice from '@/services/notification'
import Printer from '@/services/printService'
import { SpellcheckerLanguageCommand } from '@/commands'
import { SpellChecker } from '@/spellchecker'
import { isOsx, animatedScrollTo } from '@/util'
import { moveImageToFolder, uploadImage } from '@/util/fileSystem'
import { guessClipboardFilePath } from '@/util/clipboard'
import { describeMissedResources, inlineHtmlDocument } from '@/util/htmlInline'
import { dataURLToFile } from '@/util/dataURLToFile'
import { getCssForOptions, getHtmlToc, type PdfCssOptions, type HtmlTocOptions } from '@/util/pdf'
import { resolveTocHeadingElement, TOP_LEVEL_HEADINGS_SELECTOR } from '@/util/tocNavigation'
import {
  createMuyaHeadingSource,
  registerHeadingSource
} from '@/components/headingRail/headingSource'
import { addCommonStyle, setEditorWidth } from '@/util/theme'
import { usePreferencesStore } from '@/store/preferences'
import { useEditorStore, adjustTrailingNewlines } from '@/store/editor'
import { useProjectStore } from '@/store/project'
import { useBrowserPanelStore } from '@/store/browserPanel'
import { openHtmlBlockSideBySide, saveHtmlBlockAsFile } from '@/util/htmlBlockActions'
import { useAnnotationStore } from '@/store/annotation'
import { useSplitStore } from '@/store/split'
import { storeToRefs } from 'pinia'
import { t } from '../../i18n'
import { SyntheticHistory, type IFileHistoryLike } from './syntheticHistory'
import { useEditorEnterMotion } from './useEditorEnterMotion'

// Importing the engine entrypoint auto-injects its editor CSS (the muya.ts
// module imports its stylesheets at load time). Desktop themes still target the
// legacy `ag-*` DOM (theme migration is a separate phase), so minor visual
// differences against the new `mu-*` DOM are expected.
import '@muyajs/core'
import '@/assets/themes/codemirror/one-dark.css'
import { Close as CloseIcon } from '@element-plus/icons-vue'
import { type InputNumberInstance } from 'element-plus'

const STANDAR_Y = 320

// Map the desktop language preference to the engine's bundled locale objects.
const MUYA_LOCALES: Record<string, ILocale> = {
  en,
  de,
  es,
  fr,
  ja,
  ko,
  pt,
  tr,
  'zh-CN': zhCN,
  'zh-TW': zhTW
}

const getMuyaLocale = (language: string): ILocale => MUYA_LOCALES[language] ?? en

// `Muya.use(...)` appends to the static `Muya.plugins` array, and every
// `init()` instantiates the full list. Registration is process-global, so guard
// it with a module-level flag — otherwise remounting this component in the same
// renderer (window reuse / HMR) would register duplicate plugins and spawn
// duplicate UI handlers. The per-plugin option closures (imageAction/jumpClick)
// only read app-singleton Pinia stores, so capturing them once is correct.
let muyaPluginsRegistered = false

// The `@muyajs/core` `Muya` surface is deliberately permissive (`[key: string]:
// any` in muya-core.d.ts); everything that crosses the editor boundary leans on
// it, so the instance handle stays `any` until the engine ships built typings.
type MuyaInstance = any

// The engine's `selection-change` / `json-change` payload. The consumed
// `@muyajs/core` declaration does not re-export this shape, so describe the
// fields the desktop reads (each is re-cast in the body); the index signature
// keeps the boundary permissive for anything not enumerated here.
interface MuyaChange {
  anchorPath?: Array<string | number>
  focusPath?: Array<string | number>
  anchorBlock?: { text?: string } | null
  focusBlock?: { text?: string } | null
  anchorBlockInfo?: { type?: string; functionType?: string } | null
  focusBlockInfo?: { type?: string; functionType?: string } | null
  affiliation?: EngineAffiliationEntry[]
  anchor?: { offset?: number } | null
  focus?: { offset?: number } | null
  cursorCoords?: { y?: number } | null
  formats?: SelectionFormatLike[]
  [key: string]: unknown
}

const props = defineProps<{
  markdown?: string
  cursor?: unknown
  textDirection: string
  platform?: string
}>()

// Get stores
const preferencesStore = usePreferencesStore()
const editorStore = useEditorStore()
const splitStore = useSplitStore()

// round10：标签切换正文回弹（6px 垂直微过冲弹簧 + 淡入，仅 transform/opacity）。
const enterMotion = useEditorEnterMotion(() => wrapperRef.value)
const projectStore = useProjectStore()
const bpStore = useBrowserPanelStore()
const annotationStore = useAnnotationStore()

// Use storeToRefs to extract reactive properties from the stores
const {
  // Preferences
  preferLooseListItem,
  autoPairBracket,
  autoPairMarkdownSyntax,
  autoPairQuote,
  bulletListMarker,
  orderListDelimiter,
  tabSize,
  listIndentation,
  frontmatterType,
  superSubScript,
  footnote,
  isGitlabCompatibilityEnabled,
  lineHeight,
  fontSize,
  codeFontSize,
  codeFontFamily,
  codeBlockLineNumbers,
  trimUnnecessaryCodeBlockEmptyLines,
  editorFontFamily,
  hideQuickInsertHint,
  hideLinkPopup,
  autoCheck,
  editorLineWidth,
  wrapCodeBlocks,
  imageInsertAction,
  imagePreferRelativeDirectory,
  imageRelativeDirectoryBase,
  imageRelativeDirectoryName,
  imageFolderPath,
  theme,
  sequenceTheme,
  hideScrollbar,
  spellcheckerEnabled,
  spellcheckerNoUnderline,
  spellcheckerLanguage,
  language,

  // Edit modes
  typewriter,
  focus,
  sourceCode
} = storeToRefs(preferencesStore)

// Editor store refs
const { currentFile, tabs } = storeToRefs(editorStore)

// 上一次引擎展示的标签 id：用于历史恢复等按标签区分的逻辑。
const lastTabId = ref<string | null>(null)

// 空文档占位提示已交由引擎（muya）渲染：空段落聚焦时显示
// 「从这里开始写作，输入 / 插入段落」（zh-CN locale 合并句），不再叠加桌面层。

// Project store refs
const { projectTree } = storeToRefs(projectStore)

// ---------------------------------------------------------------------------
// 粘贴 .html 文件的二选一气泡（内嵌到文档 / 上传图床并插入链接）
// ---------------------------------------------------------------------------
// 编辑器只在粘贴事件里发出 `muya-html-file-pasted`，此时文档尚未改动；用户在这里
// 做出选择后才真正落内容。
const htmlPasteChooser = reactive({ visible: false, x: 0, y: 0, path: '', name: '' })
const htmlChooserRef = ref<InstanceType<typeof HtmlPasteChooser> | null>(null)

const readSelectionRect = (): DOMRect | null => {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  return selection.getRangeAt(0).getBoundingClientRect()
}

// 几何全部交给 util/bubblePosition（纯函数、有单测）：
// - 锚点=光标/选区矩形；空文档里 collapsed range 给的是 0×0 的原点矩形，那不代表
//   「光标在窗口左上角」，工具会识别并退到编辑区左上角；
// - 边界=**编辑区**而不是整个窗口，所以气泡永远不会盖住标签栏/标题栏。
// 取**可见**编辑区的矩形：本组件的 ref、以及 DOM 里任何真实占位的 .editor-component
// 都算候选。只认组件 ref 是不够的——多标签下（或编辑器重挂载的瞬间）它可能量到
// 0×0，退化成「窗口左上角」，气泡就会贴到标签栏上（1.2.6 的实际表现）。
const readEditorBounds = (): DOMRect => {
  const candidates: (HTMLElement | null)[] = [
    editorRef.value,
    ...Array.from(document.querySelectorAll<HTMLElement>('.editor-component'))
  ]
  for (const el of candidates) {
    const rect = el?.getBoundingClientRect()
    if (rect && rect.width > 0 && rect.height > 0) return rect
  }
  // 连一个可见编辑区都没有（理论上不该发生）：退到窗口，至少不会 NaN。
  return new DOMRect(0, 0, window.innerWidth, window.innerHeight)
}

const showHtmlPasteChooser = async (payload: { path: string; name: string }) => {
  const anchor = readSelectionRect()
  const bounds = readEditorBounds()

  htmlPasteChooser.path = payload.path
  htmlPasteChooser.name = payload.name || payload.path.split(/[/\\]/).pop() || 'index.html'

  // 先用估算尺寸落位（不让用户看见量尺寸前的跳动），量到真实尺寸后再纠正一次：
  // 两次更新都在 Vue 的同一次刷新里落地，视觉上仍是直接出现在最终位置。
  const estimate = placeBubble({ anchor, bounds })
  htmlPasteChooser.x = estimate.x
  htmlPasteChooser.y = estimate.y
  htmlPasteChooser.visible = true

  await nextTick()

  const el = htmlChooserRef.value?.$el
  if (!(el instanceof HTMLElement)) return

  const measured = placeBubble({
    anchor,
    bounds,
    bubble: { width: el.offsetWidth, height: el.offsetHeight }
  })
  htmlPasteChooser.x = measured.x
  htmlPasteChooser.y = measured.y
}

const closeHtmlPasteChooser = () => {
  htmlPasteChooser.visible = false
}

// 「内嵌到文档」：读文件 → 内联同目录的 CSS/JS/图片 → 在光标处插入一个 HTML 块。
// 转换后 .md 自包含（单文件可带走），脚本在渲染时由沙箱 iframe 执行。
// 入口走 `mt::html::read`：与打开 .html 同一套校验（真实 .html、32MB 上限、编码探测），
// 读不了时主进程已经弹过通知。
const embedHtmlFile = async (path: string, name: string) => {
  try {
    const source = await window.electron.ipcRenderer.invoke('mt::html::read', path)
    if (!source) return
    const { html, inlined, missed } = await inlineHtmlDocument(source.html, source.pathname)
    editor.value?.insertHtmlBlock(html)

    const reasons = describeMissedResources(missed)
    const detail = [
      inlined.length ? t('editor.htmlFilePaste.inlined', { count: inlined.length }) : '',
      missed.length ? t('editor.htmlFilePaste.missed', { count: missed.length, reasons }) : ''
    ]
      .filter(Boolean)
      .join('；')

    notice.notify({
      title: t('editor.htmlFilePaste.embedDone', { name }),
      type: missed.length ? 'warning' : 'primary',
      message: detail
    })
  } catch (err) {
    notice.notify({
      title: t('editor.htmlFilePaste.embedFailed'),
      type: 'error',
      message: err as string
    })
  }
}

// 「上传图床并插入链接」：复用偏好设置里的上传服务（PicGo / 腾讯云 COS），拿到
// URL 后在光标处插入一个 Markdown 链接。
const uploadHtmlFile = async (path: string, name: string) => {
  try {
    const url = (await uploadImage(
      currentFile.value?.pathname ?? '',
      path,
      preferencesStore.$state as unknown as import('@/util/fileSystem').UploadImagePreferences
    )) as string

    // 上传服务没配好、或它按「非图片不传」处理时，`uploadImage` 会把原路径原样返回。
    // 那种值不是链接：插进文档只会得到一条指向本机文件的死链，还弹「已上传」误导人。
    // 所以只认真正的 http(s) 链接，其余一律按失败如实报出来。
    if (!url || !/^https?:\/\//i.test(url)) {
      throw new Error(`uploader returned no url: ${url || '(empty)'}`)
    }

    editor.value?.insertMarkdownLink({ text: name, url })
    notice.notify({ title: t('editor.htmlFilePaste.uploadDone'), type: 'primary', message: url })
  } catch (err) {
    notice.notify({
      title: t('editor.htmlFilePaste.uploadFailed'),
      type: 'warning',
      message: `${t('editor.htmlFilePaste.uploadFailedHint')} ${err instanceof Error ? err.message : String(err)}`
    })
  }
}

const onHtmlPasteChoose = (action: 'embed' | 'upload') => {
  const { path, name } = htmlPasteChooser
  closeHtmlPasteChooser()
  if (!path) return

  // 两个分支内部各自 try/catch 并提示，这里不需要额外兜底。
  if (action === 'embed') embedHtmlFile(path, name)
  else uploadHtmlFile(path, name)
}

// Component state
const defaultFontFamily = DEFAULT_EDITOR_FONT_FAMILY
const resolveEditorFont = (family: string): string =>
  family ? `${family}, ${defaultFontFamily}` : defaultFontFamily
const resolveCodeFont = (family: string): string => `${family}, ${DEFAULT_CODE_FONT_FAMILY}`
const selectionChange = ref<unknown>(null)
const editor = ref<MuyaInstance>(null)
const isShowClose = ref(false)
const dialogTableVisible = ref(false)
const imageViewerVisible = ref<boolean | null>(null)
const tableChecker = reactive({
  rows: 4,
  columns: 3
})

// Template refs
const wrapperRef = ref<HTMLDivElement | null>(null)
const editorRef = ref<HTMLDivElement | null>(null)
const imageViewerRef = ref<HTMLDivElement | null>(null)
const rowInput = ref<InputNumberInstance | null>(null)

// Non-reactive variables
let printer: Printer | null = null
let spellchecker: any = null
let switchLanguageCommand: SpellcheckerLanguageCommand | null = null
let imageViewer: SimpleImageViewer | null = null
// The engine has no `scroll` event; we listen on the scroll container directly.
let scrollHandler: ((e: Event) => void) | null = null
// rAF 合并句柄（见 scrollHandler）：同一帧内的多次滚动只写一次 store。
let scrollRafHandle: number | null = null
// 标题轨的几何来源（主编辑区）；卸载时注销。
let disposeHeadingSource: (() => void) | null = null

// The engine's undo/redo history (`getHistory()`) has a different shape than
// the desktop store's `tab.history` (which drives the save/dirty tracking and
// is migrated separately). We therefore keep the real engine history in a
// per-tab map here for restoration across in-session tab switches, and feed the
// store a SYNTHETIC desktop-shaped history.
const engineHistoryByTab = new Map<string, unknown>()

// The WYSIWYG caret captured the instant the user switches INTO source mode.
// Focus moves to CodeMirror while source mode is up, so by the time the tab is
// handed back (`replaceContent`) the live DOM selection no longer points into
// the muya tree. We stash the pre-source caret here and feed it to
// `replaceContent` as the rebuild boundary's restore-selection, so the first
// undo after the handoff returns the caret to where source mode was entered.
let preSourceModeSelection: unknown = null

// Per-tab monotonic save-tracking id allocator. The synthetic history entry id
// is a MONOTONIC, never-reused id keyed on the live document content (see
// `syntheticHistory.ts`), NOT the engine undo-stack depth: depth is reused
// across distinct documents at the same stack height, which falsely showed a
// divergently re-edited tab as clean (Phase G — G6). Reset whenever the engine
// reloads the document via `setContent` (which clears the engine history), so
// the reloaded content is the id-0 baseline matching the store's seeded
// `lastSavedHistoryId: 0`.
const syntheticHistoryByTab = new Map<string, SyntheticHistory>()
const getSyntheticHistory = (id: string, baselineContent: string): SyntheticHistory => {
  let tracker = syntheticHistoryByTab.get(id)
  if (!tracker) {
    tracker = new SyntheticHistory(baselineContent)
    syntheticHistoryByTab.set(id, tracker)
  }
  return tracker
}
// Re-baseline a tab's id allocator to the given content (id 0). Called after
// `setContent` reloads the document so the freshly loaded content is clean.
const resetSyntheticHistory = (id: string, baselineContent: string): void => {
  syntheticHistoryByTab.set(id, new SyntheticHistory(baselineContent))
}
const makeSyntheticHistory = (id: string, content: string): IFileHistoryLike => {
  return getSyntheticHistory(id, content).build(content)
}

// P2（按键路径）：最近一次 `json-change` 里序列化出来的 markdown，按标签存一份。
// 派生量（字数统计 / TOC）延到空闲时再算（见 `scheduleDerivedStats`），直接复用
// 这份缓存，不再为它们各跑一次全量序列化。
const lastEngineMarkdownByTab = new Map<string, string>()

// 派生量（字数 / TOC）的空闲调度句柄与待处理标签：一次按键只挂一个回调，连续
// 打字期间不断合并，用户停手后由 `requestIdleCallback`（无此 API 时退化为短
// 定时器）在帧余量里补算一次。
let derivedStatsIdle: { cancel: () => void } | null = null
let pendingDerivedStatsTabId: string | null = null

// Drop per-tab bookkeeping for tabs that no longer exist. Tab ids are unique
// over the session, so without pruning these maps (and the content -> id map
// each `SyntheticHistory` holds) would grow unbounded as tabs are opened and
// closed. Driven by a watcher on the store's live tab id set.
const pruneClosedTabState = (liveTabIds: Set<string>): void => {
  for (const id of engineHistoryByTab.keys()) {
    if (!liveTabIds.has(id)) engineHistoryByTab.delete(id)
  }
  for (const id of syntheticHistoryByTab.keys()) {
    if (!liveTabIds.has(id)) syntheticHistoryByTab.delete(id)
  }
  for (const id of lastEngineMarkdownByTab.keys()) {
    if (!liveTabIds.has(id)) lastEngineMarkdownByTab.delete(id)
  }
  for (const id of scrollAnchorByTab.keys()) {
    if (!liveTabIds.has(id)) scrollAnchorByTab.delete(id)
  }
}

// P2（按键路径）：字数统计与 TOC 只喂状态栏/大纲面板，不值得压在每次按键的同步
// 路径上（各要遍历整篇文档；TOC 还要跟 store 里的目录做一次 deep-equal）。
// 两者合流到一次空闲回调：连续打字期间只挂一个句柄（后续按键只更新待处理标签），
// 用户停手后由 `requestIdleCallback` 在帧余量里补算一次，没有该 API（jsdom 等）
// 时退化为 150ms 定时器。字数用 `json-change` 缓存下来的那份 markdown，不再重复
// 序列化；TOC 现取引擎实时目录——这时标签若已切走，目录属于别的文档，就只补字数。
const scheduleDerivedStats = (id: string): void => {
  pendingDerivedStatsTabId = id
  if (derivedStatsIdle) return
  const run = (): void => {
    derivedStatsIdle = null
    const tabId = pendingDerivedStatsTabId
    pendingDerivedStatsTabId = null
    if (!tabId) return
    const markdown = lastEngineMarkdownByTab.get(tabId)
    if (markdown === undefined) return
    const isStillCurrent = editorStore.currentFile?.id === tabId
    editorStore.PUSH_TAB_DERIVED_STATS({
      id: tabId,
      wordCount: muyaWordCount(markdown),
      toc: isStillCurrent ? editor.value?.getTOC?.() : undefined
    })
  }
  const idleHost = window as unknown as {
    requestIdleCallback?: (cb: () => void, opts: { timeout: number }) => number
    cancelIdleCallback?: (handle: number) => void
  }
  if (typeof idleHost.requestIdleCallback === 'function') {
    const handle = idleHost.requestIdleCallback(run, { timeout: 300 })
    derivedStatsIdle = { cancel: () => idleHost.cancelIdleCallback?.(handle) }
  } else {
    const handle = window.setTimeout(run, 150)
    derivedStatsIdle = { cancel: () => window.clearTimeout(handle) }
  }
}

// 大文档：屏外顶层块跳过样式/布局/绘制（样式见 assets/styles/index.css 的 .cv-offscreen）。
// 滚动时的长任务几乎全部来自「整篇文档的样式重算与布局」，屏外块跳过之后实测 2MB 文档
// 滚动长任务 17.2s → 0、帧 p50 50ms → 16.5ms（2026-10-15 性能审计 A 项）。
//
// 两个约束决定了实现方式：
//   1) 只在**文档完成首次完整布局之后**才挂（这里推到空闲帧）——那时每个块都已按真实
//      内容布局过一次，`contain-intrinsic-size: auto` 复用那份「记忆尺寸」，滚动高度与
//      各块位置保持精确；滚动位置恢复、大纲跳转、查找定位、标注卡片定位都走像素计算，
//      靠的正是这份精确性。
//   2) 阈值以下的文档不开：没有收益，而屏外块被跳过会让小文档的滚动条先粗后细。
const CV_OFFSCREEN_MIN_BLOCKS = 1500
let cvOffscreenIdle: { cancel: () => void } | null = null

const applyOffscreenSkipping = (): void => {
  const el = wrapperRef.value
  if (!el) return
  // 直接数顶层块：比读 store 里的 markdown 长度稳（首个文档由引擎构造参数装载，
  // 那一刻 store 的字段未必就位），而且这正是要门控的对象。
  const container = el.querySelector<HTMLElement>('.mu-container')
  const blocks = container ? container.children.length : 0
  if (!container || blocks < CV_OFFSCREEN_MIN_BLOCKS) {
    el.classList.remove('cv-offscreen')
    return
  }
  // 回退值取「本文档实测平均块高」：屏外块被跳过后用不到真实尺寸，回退值越接近
  // 真实平均，滚动高度就越接近真实值（滚动位置恢复 / 大纲 / 查找都按像素算）。
  // 注意：`contain-intrinsic-size: auto` 并不会复用挂上之前那次布局的尺寸（实测
  // 挂上后 scrollHeight 直接掉到 回退值×块数），所以这个值必须自己算准。
  const avg = Math.max(1, Math.round(container.scrollHeight / blocks))
  el.style.setProperty('--mu-cv-est', `${avg}px`)
  el.classList.add('cv-offscreen')
  const pending = pendingAnchorReapply
  pendingAnchorReapply = null
  const scroller = getScrollContainer()
  if (pending && scroller && currentFile.value?.id === pending.tabId) {
    restoreScrollAnchor(scroller, pending.anchor)
  }
}

// 揭示类操作（恢复滚动位置 / 大纲跳转 / 查找定位 / 光标进入视野）都按像素计算落点，
// 而屏外块被跳过时几何是估算的 → 这些操作前先摘掉 `cv-offscreen`（布局立刻回到精确
// 状态），操作落定后再挂回（滚动依旧顺滑）。摘/挂各只影响一次布局，且都发生在用户
// 主动跳转的离散时刻，不在连续滚动/打字的路径上。
let cvResumeTimer: ReturnType<typeof setTimeout> | null = null

// ── 内容锚点：滚动位置的「身份」──────────────────────────────────────────
// 屏外块被跳过后几何是估算值（见 .cv-offscreen），于是「按像素保存的 scrollTop」
// 在保存时的混合布局与恢复时的精确布局之间不可比——同一个像素可能指向不同内容
// （2026-10-15 实测：换标签回来时两次运行一次对得上、一次对不上）。
// 改为保存「顶部可见块的序号 + 视口相对偏移」，恢复时在精确布局里按该块反算。
// 注意不能存「块的内容偏移」——它同样被混合布局污染；只有视口相对量是干净的。
// cv 关闭时锚点与像素等价（精确布局下反算出的 scrollTop 就是原值），故小文档行为不变。
interface IScrollAnchor {
  index: number
  // 块顶应出现在「容器顶下方多少像素」——可为负（块顶被滚到容器顶之上）。
  topRel: number
}

const scrollAnchorByTab = new Map<string, IScrollAnchor>()
// 恢复/揭示落位后记下锚点：cv 挂回会把布局从「精确」换回「混合」，同一像素又指向别处，
// 所以挂回之后要按同一个锚点再落位一次（锚点是内容身份，两种布局下都成立）。
let pendingAnchorReapply: { tabId: string; anchor: IScrollAnchor } | null = null

/** 顶层块下标（块元素是 .mu-container 的直接子元素）。 */
const topLevelIndexOf = (host: HTMLElement, el: Element): number => {
  let node: Element | null = el
  while (node && node.parentElement !== host) node = node.parentElement
  return node ? [...host.children].indexOf(node) : -1
}

/** 记下「顶部可见块」：二分找第一个底边越过容器顶的顶层块（rect.bottom 随下标单调）。 */
const captureScrollAnchor = (container: HTMLElement, tabId: string): void => {
  if (container.scrollTop <= 0) {
    scrollAnchorByTab.delete(tabId)
    return
  }
  const host = container.querySelector<HTMLElement>('.mu-container')
  const kids = host?.children
  if (!host || !kids || !kids.length) return
  const cTop = container.getBoundingClientRect().top
  let lo = 0
  let hi = kids.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (kids[mid].getBoundingClientRect().bottom > cTop) {
      found = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  if (found < 0) return
  const topRel = kids[found].getBoundingClientRect().top - cTop
  // 块顶高于容器顶超过自身高度 → 说明它整块在视口上方，锚点没意义（交给像素路径）。
  if (topRel < -kids[found].getBoundingClientRect().height) return
  scrollAnchorByTab.set(tabId, { index: found, topRel })
}

/** 在**当前布局**下按锚点落位；返回 false 表示锚点已失效（块不存在/文档变短）。 */
const restoreScrollAnchor = (container: HTMLElement, anchor: IScrollAnchor): boolean => {
  const host = container.querySelector<HTMLElement>('.mu-container')
  const block = host?.children[anchor.index] as HTMLElement | undefined
  if (!block) return false
  const cRect = container.getBoundingClientRect()
  const blockTopInContent = container.scrollTop + (block.getBoundingClientRect().top - cRect.top)
  container.scrollTop = Math.max(0, blockTopInContent - anchor.topRel)
  return true
}

/** 异步版精确窗口：整个 Promise 期间保持精确布局（导出采集帧尺寸要用）。 */
async function withExactLayoutAsync<T>(run: () => Promise<T>): Promise<T> {
  const el = wrapperRef.value
  if (!el || !el.classList.contains('cv-offscreen')) return run()
  el.classList.remove('cv-offscreen')
  try {
    return await run()
  } finally {
    if (cvResumeTimer) clearTimeout(cvResumeTimer)
    cvResumeTimer = setTimeout(() => {
      cvResumeTimer = null
      scheduleOffscreenSkipping()
    }, 200)
  }
}
const withExactLayout = (run: () => void, settleMs = 400): void => {
  const el = wrapperRef.value
  if (!el) {
    run()
    return
  }
  const wasOn = el.classList.contains('cv-offscreen')
  el.classList.remove('cv-offscreen')
  run()
  if (!wasOn) return
  // 多次跳转时只保留最后一个截止时间：动画没落定前不要挂回（否则落点会按估算值算）。
  if (cvResumeTimer) clearTimeout(cvResumeTimer)
  cvResumeTimer = setTimeout(() => {
    cvResumeTimer = null
    scheduleOffscreenSkipping()
  }, settleMs)
}

const scheduleOffscreenSkipping = (): void => {
  cvOffscreenIdle?.cancel()
  const idleHost = window as unknown as {
    requestIdleCallback?: (cb: () => void, opts: { timeout: number }) => number
    cancelIdleCallback?: (handle: number) => void
  }
  const run = (): void => {
    cvOffscreenIdle = null
    applyOffscreenSkipping()
  }
  if (typeof idleHost.requestIdleCallback === 'function') {
    const handle = idleHost.requestIdleCallback(run, { timeout: 500 })
    cvOffscreenIdle = { cancel: () => idleHost.cancelIdleCallback?.(handle) }
  } else {
    const handle = window.setTimeout(run, 150)
    cvOffscreenIdle = { cancel: () => window.clearTimeout(handle) }
  }
}

interface SelectionFormatLike {
  type: string
  [key: string]: unknown
}

// Container `blockName` → legacy `functionType`. The engine's affiliation
// entries carry `blockName` but not the legacy `functionType` the desktop
// menu-state builder keys off for `pre`/`figure` containers (table detection +
// Format-menu disable). Re-derive it here so `createApplicationMenuState`'s
// existing `pre`/`figure` branches fire. The `code$` / `multiplemath` /
// `frontmatter` / `html` / `table` values match the legacy muyajs vocabulary
// (`createApplicationMenuState`'s `/frontmatter|html|multiplemath|code$/` test
// and `=== 'table'` check).
const CONTAINER_FUNCTION_TYPE: Record<string, string> = {
  'code-block': 'fencecode',
  frontmatter: 'frontmatter',
  table: 'table',
  'html-block': 'html',
  'math-block': 'multiplemath',
  diagram: 'diagram'
}

interface EngineAffiliationEntry {
  type: string
  blockName: string
  listType?: string
  listItemType?: string
  isLooseListItem?: boolean
  [key: string]: unknown
}

// The engine's `selection-change` payload (since #4410) carries an
// `affiliation` chain (shared-ancestor paragraph-type blocks, outermost-first)
// plus per-endpoint `anchorBlockInfo`/`focusBlockInfo` describing the content
// leaf (`type: 'span'` + `functionType`), alongside the live `anchorBlock`/
// `focusBlock` refs (which carry `.text`). The desktop's application-menu state
// builder (`createApplicationMenuState`) and the selected-text derivation in
// `SELECTION_CHANGE` were written against the legacy `{ start, end, affiliation }`
// shape, so map the new payload onto it:
//   - `start.type`/`end.type` from the leaf info (`'span'`) so the
//     `start.type === 'span'` guards fire,
//   - `start.block.functionType`/`end.block.functionType` from the leaf info so
//     code-content / table-cell detection lights up,
//   - `start.block.text`/`end.block.text` from the live block so the store can
//     still slice the selected text (`SELECTION_CHANGE` → search prefill),
//   - `affiliation` straight through (entries already carry `type` +
//     `listType`/`listItemType`/`isLooseListItem`), surfacing a derived
//     `functionType` on `pre`/`figure` containers for table / code-fence keys.
const adaptSelectionChange = (changes: MuyaChange) => {
  const anchorPath = (changes.anchorPath ?? []) as Array<string | number>
  const focusPath = (changes.focusPath ?? anchorPath) as Array<string | number>
  const anchorBlock = changes.anchorBlock as { text?: string } | null | undefined
  const focusBlock = changes.focusBlock as { text?: string } | null | undefined
  const anchorInfo = changes.anchorBlockInfo as
    | { type?: string; functionType?: string }
    | null
    | undefined
  const focusInfo = changes.focusBlockInfo as
    | { type?: string; functionType?: string }
    | null
    | undefined
  const rawAffiliation = (changes.affiliation ?? []) as EngineAffiliationEntry[]
  const affiliation = rawAffiliation.map((entry) => {
    const functionType =
      entry.type === 'pre' || entry.type === 'figure'
        ? CONTAINER_FUNCTION_TYPE[entry.blockName]
        : undefined
    return functionType ? { ...entry, functionType } : entry
  })
  return {
    start: {
      key: anchorPath.join('/'),
      offset: (changes.anchor?.offset ?? 0) as number,
      block: { text: anchorBlock?.text, functionType: anchorInfo?.functionType },
      type: anchorInfo?.type
    },
    end: {
      key: focusPath.join('/'),
      offset: (changes.focus?.offset ?? 0) as number,
      block: { text: focusBlock?.text, functionType: focusInfo?.functionType },
      type: focusInfo?.type
    },
    affiliation
  }
}

// Build a JSON-serializable cursor from the engine selection (drop the live
// block references so it survives the buffered-state round-trip). `setCursor`
// re-resolves the target blocks from `anchorPath`/`focusPath`.
const serializeCursor = (
  selection: {
    anchor?: { offset: number; path?: Array<string | number> }
    focus?: { offset: number; path?: Array<string | number> }
  } | null
) => {
  if (!selection) return null
  return {
    anchor: selection.anchor ? { offset: selection.anchor.offset } : null,
    focus: selection.focus ? { offset: selection.focus.offset } : null,
    anchorPath: selection.anchor?.path,
    focusPath: selection.focus?.path
  }
}

class SimpleImageViewer {
  container: HTMLElement
  scale: number
  translateX: number
  translateY: number
  isDragging: boolean
  startX: number
  startY: number
  img!: HTMLImageElement
  zoomBar!: HTMLDivElement
  zoomValue!: HTMLButtonElement
  _onWheel!: (e: WheelEvent) => void
  _onMousedown!: (e: MouseEvent) => void
  _onMousemove!: (e: MouseEvent) => void
  _onMouseup!: () => void

  constructor(container: HTMLElement, { url }: { url: string }) {
    this.container = container
    this.scale = 1
    this.translateX = 0
    this.translateY = 0
    this.isDragging = false
    this.startX = 0
    this.startY = 0
    this._init(url)
  }

  _init(url: string) {
    this.container.innerHTML = ''
    this.img = document.createElement('img')
    this.img.src = url
    this.img.style.cssText =
      'max-width:90vw;max-height:90vh;object-fit:contain;transform-origin:center center;user-select:none;display:block;'
    this.img.draggable = false
    this.container.appendChild(this.img)
    this._createZoomBar()
    this._bindEvents()
    this._updateTransform()
  }

  _createZoomBar() {
    const bar = document.createElement('div')
    bar.className = 'image-viewer-zoom'

    const zoomOut = document.createElement('button')
    zoomOut.type = 'button'
    zoomOut.className = 'zoom-out'
    zoomOut.textContent = '−'
    zoomOut.title = t('menu.window.zoomOut')
    zoomOut.setAttribute('aria-label', t('menu.window.zoomOut'))
    zoomOut.addEventListener('click', (e) => {
      e.stopPropagation()
      this._zoomBy(1 / 1.1)
    })

    const value = document.createElement('button')
    value.type = 'button'
    value.className = 'zoom-value'
    value.title = t('menu.window.resetZoom')
    value.setAttribute('aria-label', t('menu.window.resetZoom'))
    value.addEventListener('click', (e) => {
      e.stopPropagation()
      this._resetZoom()
    })

    const zoomIn = document.createElement('button')
    zoomIn.type = 'button'
    zoomIn.className = 'zoom-in'
    zoomIn.textContent = '+'
    zoomIn.title = t('menu.window.zoomIn')
    zoomIn.setAttribute('aria-label', t('menu.window.zoomIn'))
    zoomIn.addEventListener('click', (e) => {
      e.stopPropagation()
      this._zoomBy(1.1)
    })

    bar.append(zoomOut, value, zoomIn)
    this.zoomBar = bar
    this.zoomValue = value
    this.container.appendChild(bar)
    this._updateZoomLabel()
  }

  _isZoomBarEvent(target: EventTarget | null): boolean {
    return !!this.zoomBar && target instanceof Node && this.zoomBar.contains(target)
  }

  _zoomBy(factor: number) {
    this._setScale(this.scale * factor)
  }

  _setScale(scale: number) {
    this.scale = Math.max(0.1, Math.min(10, scale))
    this._updateTransform()
  }

  _resetZoom() {
    this.scale = 1
    this.translateX = 0
    this.translateY = 0
    this._updateTransform()
  }

  _updateZoomLabel() {
    if (this.zoomValue) {
      this.zoomValue.textContent = `${Math.round(this.scale * 100)}%`
    }
  }

  _updateTransform() {
    this.img.style.transform = `translate(${this.translateX}px,${this.translateY}px) scale(${this.scale})`
    this._updateZoomLabel()
  }

  _bindEvents() {
    this._onWheel = (e: WheelEvent) => {
      if (this._isZoomBarEvent(e.target)) {
        e.preventDefault()
        return
      }
      e.preventDefault()
      // Trackpads emit long runs of tiny wheel events; a fixed 1.1× step per
      // event made the zoom lurch. Scale with the event delta instead and cap
      // each event, so a mouse notch moves a few percent and a trackpad swipe
      // stays smooth.
      const delta = Math.max(-120, Math.min(120, e.deltaY))
      this._setScale(this.scale * Math.exp(-delta * 0.0006))
    }
    this._onMousedown = (e: MouseEvent) => {
      if (e.button !== 0 || this._isZoomBarEvent(e.target)) return
      this.isDragging = true
      this.startX = e.clientX - this.translateX
      this.startY = e.clientY - this.translateY
      this.container.style.cursor = 'grabbing'
      e.preventDefault()
    }
    this._onMousemove = (e: MouseEvent) => {
      if (!this.isDragging) return
      this.translateX = e.clientX - this.startX
      this.translateY = e.clientY - this.startY
      this._updateTransform()
    }
    this._onMouseup = () => {
      this.isDragging = false
      this.container.style.cursor = 'grab'
    }
    this.container.addEventListener('wheel', this._onWheel, { passive: false })
    this.container.addEventListener('mousedown', this._onMousedown)
    document.addEventListener('mousemove', this._onMousemove)
    document.addEventListener('mouseup', this._onMouseup)
  }

  destroy() {
    this.container.removeEventListener('wheel', this._onWheel)
    this.container.removeEventListener('mousedown', this._onMousedown)
    document.removeEventListener('mousemove', this._onMousemove)
    document.removeEventListener('mouseup', this._onMouseup)
    this.container.innerHTML = ''
  }
}

// Watchers
// Prune per-tab engine/synthetic history bookkeeping when tabs close, so the
// maps don't accumulate stale entries (and their content -> id maps) over a long
// session. Watching the id set keeps this cheap — it only fires on tab add/close.
watch(
  () => tabs.value.map((t) => t.id),
  (ids) => {
    pruneClosedTabState(new Set(ids))
  }
)

watch(typewriter, (value) => {
  if (value) {
    scrollToCursor()
  }
})

// round10：同一文档左右双开实时同步——右栏编辑器写入 tab.markdown 后，
// 左引擎若显示同一文档且内容不一致则 setContent 刷新（自身编辑时
// tab.markdown === 引擎内容，guard 跳过，光标/历史不受影响）。
// round28 / F1(P0-5)：比较基准必须统一规整。`tab.markdown` 是规整过的
// （`adjustTrailingNewlines`，trimTrailingNewline=0 的文件末尾无换行），而引擎
// `getMarkdown()` 是原始输出（总带末尾换行）——直接比字符串在 opt=0/1 的文件上
// 永不相等，于是每次按键（含左编辑器自己打字）都会 setContent 整篇：光标复位、
// 撤销历史清空、内嵌 HTML 帧重载。两边都过一遍同一个规整函数，判等才可信。
//
// P2：字符串比较本身要先把引擎内容整篇序列化出来——每键一次，正好落在这条
// watch 上（`json-change` 已经序列化过一次）。先用来源标记短路：store 里这份
// markdown 若就是引擎自己刚写回的那份（`IS_ENGINE_OWN_WRITE`，标记由 store 在
// 带 `fromEngine` 的写入里落下），这次变化必然由引擎自己产生，直接返回，一次
// 序列化都省下。右栏 docMode / 源码模式 / 磁盘重载写的值不命中，仍走下面的
// 字符串兜底比较。
//
// 换标签（打开 / 切换 / 关标签换人）时当前标签 id 变了：那份 markdown 已由
// `file-changed` / `file-loaded` 装进引擎，这里再比较就是白白整篇序列化一次——
// 文件原文与引擎规范形态（表格补齐等）不一致时还会再 setContent 一遍，并把
// handleFileChange 刚恢复的光标 / 撤销历史冲掉。只在 id 不变时同步。
watch(
  [
    () => editorStore.currentFile?.id,
    () => {
      const id = editorStore.currentFile?.id
      if (!id) return null
      return editorStore.tabs.find((t) => t.id === id)?.markdown
    }
  ],
  ([id, md], [prevId]) => {
    if (id !== prevId) return
    if (typeof md !== 'string' || !editor.value) return
    const tab = editorStore.tabs.find((t) => t.id === editorStore.currentFile?.id)
    if (!tab) return
    if (editorStore.IS_ENGINE_OWN_WRITE(tab.id, md)) return
    const opt = tab.trimTrailingNewline ?? 2
    if (
      adjustTrailingNewlines(md, opt) === adjustTrailingNewlines(editor.value.getMarkdown(), opt)
    ) {
      return
    }
    editor.value.setContent(md)
    editorStore.UPDATE_TOC(editor.value.getTOC())
  }
)

// round10：标签切换正文回弹，首次打开/从空态打开（ov == null）不播，
// 只对「已有文档 ⇄ 已有文档」的切换生效。
// round11 六调（用户拍板：内容级左右回弹、底不动）：触发从 watch 改为
// tabs.vue 点击瞬间的 CustomEvent——watch 要等 UPDATE_CURRENT_FILE 里
// flushActiveEditor 跑完（实测 ~280ms）才触发，起跳被拖晚，观感「没回弹」。
// 事件在 flush 前同步派发，起跳立即可见；动画对象 wrapper 不随 setContent
// 重建，内容替换发生在滑入过程中，切换全程连贯。
const onTabEnterMotion = (e: Event): void => {
  const direction = (e as CustomEvent<{ direction: 'left' | 'right' }>).detail?.direction ?? 'right'
  enterMotion.play(direction)
}
onMounted(() => document.addEventListener('momark:tab-enter', onTabEnterMotion))
onBeforeUnmount(() => document.removeEventListener('momark:tab-enter', onTabEnterMotion))

watch(focus, (value) => {
  if (editor.value) {
    editor.value.setFocusMode(value)
  }
})

// In source-code mode the Paragraph and Format menus operate on the hidden
// WYSIWYG engine, so grey them out. On return to WYSIWYG, re-apply the menu
// state for the CURRENT cursor context (a code block/table still disables some
// items) rather than blanket-enabling everything (#3531).
watch(sourceCode, (isSource) => {
  const windowId = window.marktext?.env?.windowId ?? -1
  if (isSource) {
    window.electron.ipcRenderer.send('mt::set-editor-format-menus-enabled', windowId, false)
    // 标注依赖所见即所得模式的选区与高亮：进源码模式即离开标注 tab（数据保留）。
    // 直接清布尔而非 SET_TAB——后者的非 annotation 分支会顺带切换 url/doc 模式。
    bpStore.annotationsTab = false
    return
  }
  nextTick(() => {
    if (selectionChange.value) {
      pushSelectionMenuState(selectionChange.value as MuyaChange)
    } else {
      window.electron.ipcRenderer.send('mt::set-editor-format-menus-enabled', windowId, true)
    }
  })
})

watch(fontSize, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ fontSize: value })
  }
})

watch(lineHeight, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ lineHeight: value })
  }
})

watch(editorFontFamily, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ editorFontFamily: resolveEditorFont(value) })
  }
})

watch(preferLooseListItem, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({
      preferLooseListItem: value
    })
  }
})

watch(tabSize, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ tabSize: value })
  }
})

watch(theme, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    // Agreement：Any black series theme needs to contain dark `word`.
    if (/dark/i.test(value)) {
      editor.value.setOptions(
        {
          mermaidTheme: 'dark',
          vegaTheme: 'dark'
        },
        true
      )
    } else {
      editor.value.setOptions(
        {
          mermaidTheme: 'default',
          vegaTheme: 'latimes'
        },
        true
      )
    }
  }
})

watch(sequenceTheme, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ sequenceTheme: value }, true)
  }
})

watch(
  () => preferencesStore.plantumlServer,
  (value, oldValue) => {
    if (value !== oldValue && editor.value) {
      editor.value.setOptions({ plantumlServer: value }, true)
    }
  }
)

watch(listIndentation, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setListIndentation(value)
  }
})

watch(frontmatterType, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ frontmatterType: value })
  }
})

watch(superSubScript, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ superSubScript: value }, true)
  }
})

watch(footnote, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ footnote: value }, true)
  }
})

// 极速模式与「启用 HTML」叠加后的实际值。引擎就地刷新 HTML 块，不整篇重渲染。
watch(
  () => preferencesStore.htmlRenderingEnabled,
  (value, oldValue) => {
    if (value !== oldValue && editor.value) {
      editor.value.setOptions({ disableHtml: !value })
    }
  }
)

watch(isGitlabCompatibilityEnabled, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ isGitlabCompatibilityEnabled: value }, true)
  }
})

watch(hideQuickInsertHint, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ hideQuickInsertHint: value })
  }
})

watch(editorLineWidth, (value, oldValue) => {
  if (value !== oldValue) {
    setEditorWidth(value)
  }
})

watch(wrapCodeBlocks, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ wrapCodeBlocks: value })
  }
})

watch(autoPairBracket, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ autoPairBracket: value })
  }
})

watch(autoPairMarkdownSyntax, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ autoPairMarkdownSyntax: value })
  }
})

watch(autoPairQuote, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ autoPairQuote: value })
  }
})

watch(trimUnnecessaryCodeBlockEmptyLines, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ trimUnnecessaryCodeBlockEmptyLines: value })
  }
})

watch(bulletListMarker, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ bulletListMarker: value })
  }
})

watch(orderListDelimiter, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ orderListDelimiter: value })
  }
})

watch(hideLinkPopup, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ hideLinkPopup: value })
  }
})

watch(autoCheck, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ autoCheck: value })
  }
})

watch(codeFontSize, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ codeFontSize: value })
    // Source-mode CodeMirror is a separate surface muya doesn't own.
    addCommonStyle({
      codeFontSize: value,
      codeFontFamily: codeFontFamily.value,
      hideScrollbar: hideScrollbar.value
    })
  }
})

watch(codeBlockLineNumbers, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ codeBlockLineNumbers: value }, true)
  }
})

watch(codeFontFamily, (value, oldValue) => {
  if (value !== oldValue && editor.value) {
    editor.value.setOptions({ codeFontFamily: resolveCodeFont(value) })
    // Source-mode CodeMirror is a separate surface muya doesn't own.
    addCommonStyle({
      codeFontSize: codeFontSize.value,
      codeFontFamily: value,
      hideScrollbar: hideScrollbar.value
    })
  }
})

watch(hideScrollbar, (value, oldValue) => {
  if (value !== oldValue) {
    addCommonStyle({
      codeFontSize: codeFontSize.value,
      codeFontFamily: codeFontFamily.value,
      hideScrollbar: value
    })
  }
})

watch(spellcheckerEnabled, (value, oldValue) => {
  if (value !== oldValue) {
    // Set Muya's spellcheck container attribute.
    editor.value.setOptions({ spellcheckEnabled: value })

    // Disable native spell checker
    if (value) {
      spellchecker.activateSpellchecker(spellcheckerLanguage.value)
    } else {
      spellchecker.deactivateSpellchecker()
    }
  }
})

watch(spellcheckerNoUnderline, (value, oldValue) => {
  if (value !== oldValue) {
    // Hide only the spelling squiggle; the native checker (and its right-click
    // suggestions) stays controlled by `spellcheckerEnabled`.
    editor.value.setOptions({ spellcheckHideMarks: value })
  }
})

watch(spellcheckerLanguage, (value, oldValue) => {
  if (value !== oldValue) {
    spellchecker.lang = value
  }
})

watch(currentFile, (value, oldValue) => {
  if (value && value !== oldValue) {
    // No scroll here: every currentFile change comes with a `file-changed`
    // whose handler restores the tab's scroll position (or reveals the caret).
    // A `scrollToCursor` from here ran first and was then overwritten by that
    // restore, but still forced a synchronous layout of the whole new document.
    // Hide float tools if needed.
    if (editor.value) {
      editor.value.hideAllFloatTools()
    }
  }
})

watch(
  sourceCode,
  (value, oldValue) => {
    if (value && value !== oldValue) {
      if (editor.value) {
        editor.value.hideAllFloatTools()
        // Compute the WYSIWYG caret as a source-markdown `{ line, ch }` index
        // cursor JUST-IN-TIME, only when entering source mode (Phase G — G7),
        // and write it to the tab before sourceCode.vue mounts (`flush: 'sync'`
        // runs this before the `v-if`-gated child reads `props.muyaIndexCursor`
        // in its onMounted). This is the inverse of the `setCursorByOffset`
        // source -> WYSIWYG path. Computing it here rather than on every
        // json-change/selection-change avoids serializing the whole document on
        // each keystroke/caret move, and guarantees a fresh (never stale) value.
        if (currentFile.value) {
          currentFile.value.muyaIndexCursor = editor.value.getCursorOffset() ?? null
        }
        // Capture the block-key caret too (same fresh selection getCursorOffset
        // reads) so the post-handoff undo can restore it — see
        // `preSourceModeSelection`.
        preSourceModeSelection = editor.value.getSelection()
      }
    }
  },
  { flush: 'sync' }
)

// Methods
// muya types the callback as (linkInfo: ILinkInfo | null) and href itself can
// be null when the rendered link has no usable href (see issue #4356).
const jumpClick = (linkInfo: { href?: string | null } | null) => {
  if (!linkInfo) return
  const { href } = linkInfo
  if (!href) return
  // 正文点击链接：http(s) 交给右栏（默认网页面板，极速模式改走系统浏览器）。
  // 锚点/相对 .md 路径仍走原通道（页内滚动 / 当前窗口打开文件）。
  if (/^https?:\/\//i.test(href)) {
    bpStore.OPEN_LINK(href)
    return
  }
  editorStore.FORMAT_LINK_CLICK({ data: { href }, dirname: window.DIRNAME })
}

interface ImagePathSuggestion {
  type: 'directory' | 'file' | string
  file: string
  [key: string]: unknown
}

const imagePathAutoComplete = async (src: string) => {
  const files = (await editorStore.ASK_FOR_IMAGE_AUTO_PATH(src)) as unknown as ImagePathSuggestion[]
  return files.map((f) => {
    const iconClass = f.type === 'directory' ? 'icon-folder' : 'icon-image'
    return Object.assign(f, { iconClass, text: f.file + (f.type === 'directory' ? '/' : '') })
  })
}

const imageAction = async (
  image: string | File,
  id: string | null,
  alt: string = ''
): Promise<string> => {
  // TODO(Refactor): Refactor this method.
  if (!currentFile.value) return ''
  const { filename, pathname: currentPathname } = currentFile.value

  // A pasted screenshot / bitmap clipboard comes in as a `data:` URL string
  // rather than a file path. `moveImageToFolder` and `uploadImage` treat any
  // string as a local path, which would silently keep the base64 inline — so
  // normalize it back into a `File` up front and let the branches below handle
  // it as binary.
  if (typeof image === 'string' && image.startsWith('data:')) {
    const file = dataURLToFile(image)
    if (file) image = file
  }

  // Figure out the current working directory.
  // Save an image relative to the file, otherwise use the project root when available.
  const isTabSavedOnDisk = !!currentPathname
  let relativeBasePath: string | null = isTabSavedOnDisk
    ? window.path.dirname(currentPathname)
    : null
  if (isTabSavedOnDisk && imageRelativeDirectoryBase.value !== 'file' && projectTree.value) {
    const { pathname: rootPath } = projectTree.value as { pathname?: string }
    if (rootPath && window.fileUtils.isChildOfDirectory(rootPath, currentPathname)) {
      // Save assets relative to root directory.
      relativeBasePath = rootPath
    }
  }

  const getResolvedImagePath = (imagePath: string) => {
    const replacement = isTabSavedOnDisk
      ? filename.replace(/\.[^/.]+$/, '') // Filename w/o extension
      : ''
    return imagePath.replace(/\${filename}/g, replacement)
  }

  const resolvedGlobalImageFolderPath = getResolvedImagePath(imageFolderPath.value)
  const resolvedImageRelativeDirectoryName = getResolvedImagePath(imageRelativeDirectoryName.value) // assets/
  const resolvedImageRelativeFullDirectoryPath = relativeBasePath
    ? window.path.join(relativeBasePath, resolvedImageRelativeDirectoryName)
    : null // /root/dir/assets
  let destImagePath = ''
  switch (imageInsertAction.value) {
    case 'upload': {
      try {
        // Pass the full preferences state object to avoid dereferencing non-existent .value
        destImagePath = (await uploadImage(
          currentPathname,
          image,
          preferencesStore.$state as unknown as import('@/util/fileSystem').UploadImagePreferences
        )) as string
      } catch (err) {
        notice.notify({
          title: 'Upload Image',
          type: 'warning',
          message: err as string
        })
        destImagePath = (await moveImageToFolder(
          currentPathname,
          image,
          resolvedGlobalImageFolderPath
        )) as string
      }
      break
    }
    case 'folder': {
      if (isTabSavedOnDisk && imagePreferRelativeDirectory.value) {
        // `image` may be a path string (paste/drag/image-selector) — pass
        // `currentPathname` so moveImageToFolder can resolve relative paths
        // via `path.dirname(pathname)` instead of crashing on `dirname(null)`.
        destImagePath = (await moveImageToFolder(
          currentPathname,
          image,
          resolvedImageRelativeFullDirectoryPath as string,
          true,
          currentPathname
        )) as string
      } else {
        destImagePath = (await moveImageToFolder(
          currentPathname,
          image,
          resolvedGlobalImageFolderPath
        )) as string
      }
      break
    }
    case 'path': {
      if (typeof image === 'string') {
        // Input is a local path.
        destImagePath = image
      } else {
        // Save and move image to image folder if input is binary.

        // Respect user preferences if tab exists on disk.
        if (isTabSavedOnDisk && imagePreferRelativeDirectory.value) {
          destImagePath = (await moveImageToFolder(
            null as unknown as string,
            image,
            resolvedImageRelativeFullDirectoryPath as string,
            true,
            currentPathname
          )) as string
        } else {
          destImagePath = (await moveImageToFolder(
            currentPathname,
            image,
            resolvedGlobalImageFolderPath
          )) as string
        }
      }
      break
    }
  }

  if (id && sourceCode.value) {
    bus.emit('image-action', {
      id,
      result: destImagePath,
      alt
    })
  }
  return destImagePath
}

// Adapt the engine's `imageAction` contract (`{ src, alt, title }`) to the
// desktop's `imageAction(image, id, alt)`. The engine handles a single inline
// image edit (no `id` round-trip / source-mode bus event), so we pass `null`
// for `id`.
const muyaImageAction = (state: { src: string; alt?: string; title?: string }): Promise<string> =>
  imageAction(state.src, null, state.alt ?? '')

const imagePathPicker = () => {
  return editorStore.ASK_FOR_IMAGE_PATH()
}

const keyup = (event: KeyboardEvent) => {
  if (event.key === 'Escape') {
    setImageViewerVisible(false)
  }
}

const setImageViewerVisible = (status: boolean) => {
  imageViewerVisible.value = status
  if (!status && imageViewer) {
    imageViewer.destroy()
    imageViewer = null
  }
}

const switchSpellcheckLanguage = (languageCode: unknown) => {
  const { isEnabled } = spellchecker

  // This method is also called from bus, so validate state before continuing.
  if (!isEnabled) {
    throw new Error(t('editor.spellcheck.disabledError'))
  }

  spellchecker
    .switchLanguage(languageCode)
    .then((langCode: string | null | undefined) => {
      if (!langCode) {
        // Unable to switch language due to missing dictionary. The spell checker is now in an invalid state.
        notice.notify({
          title: t('editor.spellcheck.title'),
          type: 'warning',
          message: t('editor.spellcheck.languageMissing', { languageCode: languageCode as string })
        })
      }
    })
    .catch((error: unknown) => {
      log.error(
        t('editor.spellcheck.errorSwitchingLanguage', { languageCode: languageCode as string })
      )
      log.error(error)

      const errMsg = (error as { message?: string } | null | undefined)?.message ?? String(error)
      notice.notify({
        title: t('editor.spellcheck.title'),
        type: 'error',
        message: t('editor.spellcheck.switchError', {
          languageCode: languageCode as string,
          error: errMsg
        })
      })
    })
}

const handleInvalidateImageCache = () => {
  if (editor.value) {
    editor.value.invalidateImageCache()
  }
}

const openSpellcheckerLanguageCommand = () => {
  if (!isOsx) {
    bus.emit('show-command-palette', switchLanguageCommand)
  }
}

const replaceMisspelling = (payload: unknown) => {
  const { word, replacement } = payload as { word: string; replacement: string }
  if (editor.value) {
    editor.value.replaceCurrentWordInlineUnsafe(word, replacement)
  }
}

/**
 * 焦点在编辑器 DOM 之外的可编辑控件上时，把撤销 / 重做就地交给该控件。
 *
 * 典型场景：标注卡片的 `textarea.mu-annotation-note`——浮层挂在 document.body
 * 下、不在编辑器容器里。卡片内部的键盘路径已按焦点分流，但菜单「编辑 → 撤销」
 * 与命令面板撤销走 bus 'undo' 直达这里，不拦就会撤到正文。编辑器自己 DOM 里的
 * 输入控件（代码块语言、图片题注等）不属于「外部」，仍归编辑器管。
 *
 * @returns true 表示按键已就地消化，调用方不要再动编辑器。
 */
const undoInFocusedControl = (command: 'undo' | 'redo'): boolean => {
  const active = document.activeElement
  if (!(active instanceof HTMLTextAreaElement) && !(active instanceof HTMLInputElement)) {
    return false
  }
  const domNode = editor.value?.domNode as HTMLElement | undefined
  if (domNode?.contains(active)) return false
  document.execCommand(command)
  return true
}

const handleUndo = () => {
  if (sourceCode.value) {
    return
  }

  if (undoInFocusedControl('undo')) {
    return
  }

  if (editor.value) {
    editor.value.undo()
  }
}

const handleRedo = () => {
  if (sourceCode.value) {
    return
  }

  if (undoInFocusedControl('redo')) {
    return
  }

  if (editor.value) {
    editor.value.redo()
  }
}

/**
 * 右栏分屏文档关闭 / 销毁时把标注焦点交还主编辑器：重挂本编辑器引擎并把
 * 面板切回当前标签的文档（否则面板会停在已关闭的右栏文档上）。
 */
const handleAnnotationFocusPrimary = () => {
  splitStore.SET_DOC_FOCUSED(false)
  const tab = editorStore.currentFile
  const instance = editor.value
  if (!tab || !instance) return
  annotationStore.FOCUS_EDITOR({
    engine: instance,
    pathname: tab.pathname,
    tabId: tab.id
  })
}

const handleSelectAll = () => {
  if (sourceCode.value) {
    return
  }

  if (editor.value && editor.value.hasFocus()) {
    editor.value.selectAll()
  } else {
    const activeElement = document.activeElement as HTMLElement | null
    const nodeName = activeElement?.nodeName
    if (nodeName === 'INPUT' || nodeName === 'TEXTAREA') {
      const selectable = activeElement as HTMLInputElement | HTMLTextAreaElement | null
      if (selectable && typeof selectable.select === 'function') {
        selectable.select()
      }
    }
  }
}

// Custom copyAsRich copyAsHtml pasteAsPlainText.
// `copyAsRich` writes the rendered HTML to `text/html` AND the plain text to
// `text/plain`, so pasting into Word/email yields formatted rich text (whereas
// `copyAsHtml` blanks `text/html` and puts the HTML source into `text/plain`).
const COPY_PASTE_METHOD_MAP: Record<string, 'copyAsRich' | 'copyAsHtml' | 'pasteAsPlainText'> = {
  copyAsRich: 'copyAsRich',
  copyAsHtml: 'copyAsHtml',
  pasteAsPlainText: 'pasteAsPlainText'
}
const handleCopyPaste = (type: unknown) => {
  if (editor.value) {
    const method = COPY_PASTE_METHOD_MAP[type as string]
    if (method) editor.value[method]()
  }
}

const insertImage = (src: unknown) => {
  if (!sourceCode.value) {
    editor.value && editor.value.insertImage({ src })
  }
}

// muya's search/replace/find return the live Search instance (circular:
// Search -> muya -> ... -> ScrollPage) and each match carries a live `block`
// reference. The store deep-clones (JSON.stringify) its payload, so extract
// only the plain { index, matches, value } the search UI needs.
const toSearchMatches = (result: unknown) => {
  const r = (result ?? {}) as {
    index?: number
    value?: string
    matches?: Array<{ start: number; end: number; match: string }>
  }
  return {
    index: r.index ?? -1,
    matches: (r.matches ?? []).map((m) => ({ start: m.start, end: m.end, match: m.match })),
    value: r.value ?? ''
  }
}

const handleSearch = (payload: unknown) => {
  const { value, opt } = payload as { value: string; opt: unknown }
  editorStore.SEARCH(toSearchMatches(editor.value.search(value, opt)))
  scrollToHighlight()
}

const handReplace = (payload: unknown) => {
  const { value, opt } = payload as { value: string; opt: unknown }
  editorStore.SEARCH(toSearchMatches(editor.value.replace(value, opt)))
}

const handleUploadedImage = (url: unknown, deletionUrl?: unknown) => {
  insertImage(url)
  editorStore.SHOW_IMAGE_DELETION_URL(deletionUrl as string)
}

// `muya.domNode` is the contenteditable + scroll container (it inherits the
// `.editor-component` class from the original mount point and `overflow:auto`).
// The legacy engine exposed the same element as `muya.container`.
const getScrollContainer = (): HTMLElement | null =>
  (editor.value?.domNode as HTMLElement | undefined) ?? null

// Viewport-relative caret rect (mirrors the engine's `Selection.getCursorCoords`
// / legacy `cursorCoords`). Used for typewriter + keep-cursor-visible scrolling
// when we are not inside a `selection-change` event (which already supplies it).
const getCursorY = (): number | null => {
  const sel = window.getSelection()
  if (!sel || !sel.rangeCount) return null
  const range = sel.getRangeAt(0).cloneRange()
  let rects = range.getClientRects()
  if (rects.length === 0 && range.startContainer) {
    const parent =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as Element)
        : range.startContainer.parentElement
    rects = parent ? parent.getClientRects() : rects
  }
  return rects.length ? rects[0].y : null
}

const scrollToCursor = (duration = 300) => {
  withExactLayout(
    () =>
      nextTick(() => {
        const container = getScrollContainer()
        if (!container) return
        const y = getCursorY()
        if (y == null) return
        animatedScrollTo(container, container.scrollTop + y - STANDAR_Y, duration)
      }),
    duration + 100
  )
}

const scrollToCords = (y: number) => {
  withExactLayout(() => scrollToCordsInner(y))
}

const scrollToCordsInner = (y: number) => {
  const container = getScrollContainer()
  if (!container) return
  // Depending on how much the user previously scrolled, sometimes the container has not fully rendered all elements.
  // Hence, container.scrollHeight < [saved scrollTop]
  // What we need to do is to temporarily add a padding to the container so that we can actually set the scrollTop without getting clamped.

  const maxScrollHeight = container.scrollHeight - container.clientHeight // max scroll height is actually calculated as such
  if (y > maxScrollHeight) {
    const editorId = container.firstElementChild as HTMLElement | null
    if (editorId) {
      // 多补 24px 余量：滚动位置按整像素落定，贴边写容易被子像素误差夹回。
      editorId.style.paddingBottom = `${y - maxScrollHeight + 24}px`
      // attach a resize observer so we know when to remove the padding when it is of the "correct" height
      resizeObserverForEditor.observe(editorId)
    }
  }
  requestAnimationFrame(() => {
    if (!container) return
    // wait for the padding to be applied (if any)
    container.style.visibility = 'visible'
    container.style.pointerEvents = 'auto'
    container.scrollTop = y
  })
}

// Smoothly scroll the editor so `anchor` sits at the standard top offset.
// Shared by the TOC, search-highlight, and any other "reveal this element"
// caller so the getBoundingClientRect + animatedScrollTo math lives once.
const scrollElementIntoView = (anchor: Element | null | undefined, duration = 300) => {
  withExactLayout(() => {
    const container = getScrollContainer()
    if (!container || !anchor) return
    const { y } = anchor.getBoundingClientRect()
    animatedScrollTo(container, container.scrollTop + y - STANDAR_Y, duration)
  }, duration + 400)
  // 动画落定后按「目标块 + STANDAR_Y 落点」记锚点：cv 挂回会把布局换回混合态、
  // 目标又会漂走，挂回时用这个锚点复位（实测不记的话 2MB 文档偏 5.8 万像素）。
  window.setTimeout(() => {
    const container = getScrollContainer()
    const tabId = currentFile.value?.id
    const host = container?.querySelector<HTMLElement>('.mu-container')
    if (!container || !host || !tabId || !anchor) return
    const index = topLevelIndexOf(host, anchor)
    if (index >= 0) pendingAnchorReapply = { tabId, anchor: { index, topRel: STANDAR_Y } }
  }, duration + 150)
}

const scrollToHighlight = () => {
  return scrollToElement('.mu-highlight')
}

/**
 * Scrolls the editor to the heading for a TOC entry. See
 * `resolveTocHeadingElement` for why the slug is resolved by document order
 * against the top-level headings only.
 * @param slug The TOC entry's slug from the `scroll-to-header` bus event.
 */
const scrollToHeader = (slug: unknown) => {
  const container = getScrollContainer()
  if (!container) return
  scrollElementIntoView(resolveTocHeadingElement(container, editorStore.listToc, slug))
}

// Scrolls to a non-heading in-document anchor target (e.g. a custom
// `<a id="...">`) resolved by `FORMAT_LINK_CLICK` via `getElementById`.
const scrollToAnchorElement = (element: unknown) => {
  if (element instanceof Element) scrollElementIntoView(element)
}

const scrollToElement = (selector: string) => {
  // Scroll to search highlight word
  scrollElementIntoView(document.querySelector(selector))
}

const handleFindAction = (action: unknown) => {
  editorStore.SEARCH(toSearchMatches(editor.value.find(action)))
  scrollToHighlight()
}

interface ExportOptions {
  type: string
  header?: unknown
  footer?: unknown
  headerFooterStyled?: unknown
  htmlTitle?: string
  pageSize?: string
  pageSizeWidth?: number
  pageSizeHeight?: number
  isLandscape?: boolean
  [key: string]: unknown
}

const handleExport = async (options: unknown) => {
  // html 标签只读、不在引擎里：没有可导出的文档。
  if (editorStore.currentFile?.kind === 'html') return
  const opts = options as ExportOptions
  const { type, headerFooterStyled, htmlTitle } = opts

  // F1(B-20)：锚点必须包住整组候选——`/^pdf|print|styledHtml|docx$/` 里 `^`/`$`
  // 只作用于首尾两项，`pdfxyz` 之类会漏过白名单。
  if (!/^(?:pdf|print|styledHtml|docx)$/.test(type)) {
    throw new Error(`Invalid type to export: "${type}".`)
  }

  const extraCss = await getCssForOptions(opts as unknown as PdfCssOptions)
  const htmlToc = getHtmlToc(editor.value.getTOC(), opts as unknown as HtmlTocOptions)
  // F1(B-5)：源码模式下 Muya 实例停在进入源码模式那一刻，`getMarkdown()` 是旧内容
  // （进入源码模式后正文由 CodeMirror 持有，见 sourceCode.vue 的 saveContent）。
  // tab.markdown 才是「当前文档内容」，也是保存/落盘的那一份，导出以它为准；
  // 先 flush 把引擎 rAF 批里最后一次编辑（#3803）落进 tab 再读。
  editorStore.flushActiveEditor()
  const markdown = editorStore.currentFile?.markdown ?? editor.value.getMarkdown()
  // 内嵌 HTML 块（块内含脚本的那些）在编辑器里是沙箱帧，导出前要换成导出物里的样子，
  // 否则那块要么空白，要么只剩一段被转义的源码文本：
  //   · HTML 导出 → live：保留成自包含的沙箱 iframe，单文件带走也能点、能交互；
  //   · PDF / 打印 / docx → image：按当前显示尺寸定格成一张图。
  // 采集内嵌帧尺寸要读活编辑器的 shell 矩形；屏外块被跳过时量到的是估算值/0，
  // 会让宽度不足的帧被丢弃 → targets 与 spans 数量不符 → 整篇退化成「原样导出」
  // （PRD 的内嵌原型在 PDF/HTML 里就丢了）。这段期间保持精确布局。
  const { markdown: exportMarkdown, frames: exportFrames } = await withExactLayoutAsync(() =>
    inlineFramedHtmlBlocks(editor.value, markdown, { live: type === 'styledHtml' })
  )
  const header = (opts.header ?? null) as HeaderFooterPart | null
  const footer = (opts.footer ?? null) as HeaderFooterPart | null

  switch (type) {
    case 'styledHtml': {
      try {
        const content = await exportStyledHTML(editor.value, exportMarkdown, {
          title: htmlTitle || '',
          printOptimization: false,
          extraCss,
          frames: exportFrames,
          toc: htmlToc,
          dir: props.textDirection
        })
        editorStore.EXPORT({ type, content })
      } catch (err) {
        log.error('Failed to export document:', err)
        notice.notify({
          title: t('editor.export.failed', { type: htmlTitle || 'html' }),
          type: 'error',
          message:
            (err as { message?: string } | null | undefined)?.message ?? t('editor.export.error')
        })
      }
      break
    }
    case 'pdf': {
      // NOTE: We need to set page size via Electron.
      try {
        const { pageSize, pageSizeWidth, pageSizeHeight, isLandscape } = opts
        const pageOptions = {
          pageSize,
          pageSizeWidth,
          pageSizeHeight,
          isLandscape
        }

        // 页眉/页脚三格：改走 printToPDF displayHeaderFooter 模板（页码/日期真实生成），
        // 文档内不再嵌入 hf-table 以免重复渲染。
        const usePrintTemplates = !!(header || footer)
        const html = await exportStyledHTML(editor.value, exportMarkdown, {
          title: '',
          printOptimization: true,
          extraCss,
          toc: htmlToc,
          header: usePrintTemplates ? null : header,
          footer: usePrintTemplates ? null : footer,
          headerFooterStyled: headerFooterStyled as boolean | undefined,
          dir: props.textDirection
        })
        printer!.renderMarkdown(html, true, props.textDirection)
        editorStore.EXPORT({
          type,
          pageOptions,
          headerTemplate: usePrintTemplates
            ? (buildPrintHeaderFooterTemplate(header as HeaderFooterPart | null, true) ?? undefined)
            : undefined,
          footerTemplate: usePrintTemplates
            ? (buildPrintHeaderFooterTemplate(footer as HeaderFooterPart | null, false) ??
              undefined)
            : undefined
        })
      } catch (err) {
        log.error('Failed to export document:', err)
        notice.notify({
          title: t('editor.export.failed', { type: 'PDF' }),
          type: 'error',
          message: t('editor.export.errorExporting', { type: htmlTitle || 'PDF' })
        })
        handlePrintServiceClearup()
      }
      break
    }
    case 'docx': {
      // docx 走 pandoc：直接把 Markdown 源码交给主进程转换，图片等相对路径
      // 资源由 pandoc 以源文档目录为 cwd 解析。
      try {
        editorStore.EXPORT({ type: 'docx', content: exportMarkdown })
      } catch (err) {
        log.error('Failed to export document:', err)
        notice.notify({
          title: t('editor.export.failed', { type: 'docx' }),
          type: 'error',
          message:
            (err as { message?: string } | null | undefined)?.message ?? t('editor.export.error')
        })
      }
      break
    }
    case 'print': {
      // NOTE: Print doesn't support page size or orientation.
      try {
        const html = await exportStyledHTML(editor.value, exportMarkdown, {
          title: '',
          printOptimization: true,
          extraCss,
          toc: htmlToc,
          header,
          footer,
          headerFooterStyled: headerFooterStyled as boolean | undefined,
          dir: props.textDirection
        })
        printer!.renderMarkdown(html, true, props.textDirection)
        editorStore.PRINT_RESPONSE()
      } catch (err) {
        log.error('Failed to export document:', err)
        notice.notify({
          title: t('editor.print.failed'),
          type: 'error',
          message: t('editor.print.error', { title: htmlTitle || '' })
        })
        handlePrintServiceClearup()
      }
      break
    }
  }
}

const handlePrintServiceClearup = () => {
  printer!.clearup()
}

// Push the current selection to the application-menu / toolbar state. Called on
// every muya selection-change, and again right after a paragraph action: a no-op
// action (e.g. "Paragraph" inside a list/quote) fires no selection-change, so the
// clicked checkbox menu item's auto-toggled OS checkmark would otherwise linger.
const pushSelectionMenuState = (changes: MuyaChange) => {
  editorStore.SELECTION_CHANGE({
    ...adaptSelectionChange(changes),
    // Read the live block tree (O(1)) rather than getState(), which deep-clones
    // the whole document — this runs on every cursor move.
    hasFrontMatter: editor.value?.editor?.scrollPage?.firstChild?.blockName === 'frontmatter'
  })
  // The active inline formats ride along on selection-change — drive the format
  // menu/toolbar state from them.
  editorStore.SELECTION_FORMATS((changes.formats ?? []) as SelectionFormatLike[])
}

const handleEditParagraph = (type: unknown) => {
  // These commands act on the hidden WYSIWYG engine, so block them in
  // source-code mode (mirrors handleUndo/handleSelectAll) — otherwise e.g. the
  // Insert Table wizard opens and writes to the invisible editor (#3531).
  if (sourceCode.value) {
    return
  }
  if (type === 'table') {
    tableChecker.rows = 4
    tableChecker.columns = 3
    dialogTableVisible.value = true
    nextTick(() => {
      rowInput.value?.focus()
    })
  } else if (editor.value) {
    editor.value.updateParagraph(type)
    // Re-sync the menu so a no-op action (e.g. "Paragraph" inside a list/quote)
    // does not leave the clicked checkbox item checked. A real conversion fires
    // its own selection-change, which resyncs again.
    if (selectionChange.value) {
      pushSelectionMenuState(selectionChange.value as MuyaChange)
    }
  }
}

// handle `duplicate`, `delete`, `create paragraph below`
const handleParagraph = (type: unknown) => {
  if (sourceCode.value) {
    return
  }
  if (editor.value) {
    switch (type) {
      case 'duplicate': {
        return editor.value.duplicate()
      }
      case 'createParagraph': {
        return editor.value.insertParagraph('after', '', true)
      }
      case 'deleteParagraph': {
        return editor.value.deleteParagraph()
      }
      default:
        console.error(`unknow paragraph edit type: ${type}`)
    }
  }
}

const handleInlineFormat = (type: unknown) => {
  if (sourceCode.value) {
    return
  }
  editor.value && editor.value.format(type)
}

const handleDialogTableConfirm = () => {
  dialogTableVisible.value = false
  editor.value && editor.value.createTable(tableChecker)
}

interface FileLoadedPayload {
  id?: string
  markdown?: string
  cursor?: unknown
}

// Content `handleFileChange` loaded via `setContent` in the current task (no
// edit can land in between). Cleared on the next microtask.
let justLoaded: { id: string; markdown: string } | null = null
const markJustLoaded = (id: string | undefined, markdown: string) => {
  if (!id) return
  justLoaded = { id, markdown }
  queueMicrotask(() => {
    justLoaded = null
  })
}
const isJustLoaded = (id: string | undefined, markdown: string) =>
  !!id && justLoaded?.id === id && justLoaded.markdown === markdown

// listen for `open-single-file` event, it will call this method only when open a new file.
const setMarkdownToEditor = (payload: unknown) => {
  const { id, markdown: newMarkdown, cursor: newCursor } = (payload ?? {}) as FileLoadedPayload
  if (editor.value) {
    lastTabId.value = id ?? null
    // `setContent` resets the document and clears the undo history; only set a
    // cursor afterwards (a freshly-opened file has no history to restore).
    // A new tab is selected via UPDATE_CURRENT_FILE, whose `file-changed` has
    // already loaded this exact content in the same task — don't parse and
    // render the whole document a second time.
    if (!isJustLoaded(id, newMarkdown ?? '')) {
      editor.value.setContent(newMarkdown ?? '')
    }
    // The freshly loaded content is this tab's clean baseline (id 0). Re-seed
    // the monotonic save-tracking allocator so undoing an edit back to this
    // content reads as clean again (matches the store's `lastSavedHistoryId: 0`).
    // Seed from the engine's OWN serialization of the loaded document (not the
    // raw payload) so it matches the markdown later emitted on `json-change`
    // — the engine may normalize trailing newlines / whitespace on round-trip.
    if (id) {
      resetSyntheticHistory(id, editor.value.getMarkdown())
    }
    if (newCursor) {
      applyCursor(editor.value, newCursor)
      // A folder-search jump carries an index cursor; a freshly opened file
      // starts scrolled to the top, so reveal the resolved caret.
      if (isIndexCursor(newCursor)) {
        scrollToCursor()
      }
    }
    // `setContent` rebuilds the block tree synchronously but fires no
    // `json-change`, so seed the TOC explicitly (otherwise it stays empty until
    // the first edit, and a file switch keeps the previous file's TOC).
    editorStore.UPDATE_TOC(editor.value.getTOC())
    // A freshly created/opened tab should be ready to type into.
    focusFreshEditor()
    // 装载完成、布局已发生 → 空闲帧里按文档大小决定是否跳过屏外块（见该函数注释）。
    scheduleOffscreenSkipping()
  }
}

interface FileChangePayload {
  id?: string
  markdown?: string
  cursor?: unknown
  renderCursor?: boolean
  history?: unknown
  scrollTop?: number
  muyaIndexCursor?: unknown
  isReload?: boolean
}

// listen for markdown change form source mode or change tabs etc
const handleFileChange = (payload: unknown) => {
  const {
    id,
    markdown: newMarkdown,
    cursor: newCursor,
    muyaIndexCursor,
    history: payloadHistory,
    scrollTop,
    isReload
  } = (payload ?? {}) as FileChangePayload
  if (!editor.value) return
  const container = getScrollContainer()
  if (!container) return

  if (typeof newMarkdown === 'string') {
    // Returning from source-code mode: the WYSIWYG engine is never unmounted
    // while source mode is up (index.vue overlays it via `v-if`), so it still
    // holds the PRE-source-mode document and undo history. Record the bulk
    // source-mode edit as a SINGLE engine undo boundary via `replaceContent`
    // (PG14 parity): the first Ctrl+Z after the handoff reverts the entire
    // source-mode change in one step, matching legacy muyajs' full-state
    // snapshot history. `replaceContent` builds a fully-invertible whole-document
    // ot-json1 op and applies undo/redo via a full block-tree rebuild (never the
    // incremental pick/drop walker), so arbitrary block-type changes round-trip
    // safely.
    //
    // Detection: only sourceCode.vue's onBeforeUnmount emits `file-changed` with
    // a source-mode index cursor AND no block-key `cursor` AND no `history`
    // (see sourceCode.vue ~L368). Every tab-switch / file-reload emitter in
    // editor.ts carries both `cursor` and `history` alongside, so requiring
    // those absent reliably isolates the WYSIWYG<-source handoff from a tab
    // activation that merely replays a tab's persisted `muyaIndexCursor`.
    const isSourceModeHandoff =
      isIndexCursor(muyaIndexCursor) && !newCursor && payloadHistory == null

    if (isSourceModeHandoff) {
      // Record the bulk source-mode edit as a single undo boundary. When the
      // document is unchanged this is a no-op (returns false) and the existing
      // history/content already match — either way the caret still needs
      // remapping below.
      editor.value.replaceContent(newMarkdown, preSourceModeSelection)
      preSourceModeSelection = null
      editorStore.UPDATE_TOC(editor.value.getTOC())
      // Map the CodeMirror `{ line, ch }` cursor onto a block-key cursor so the
      // WYSIWYG caret lands where the source-mode cursor was (PG2).
      editor.value.setCursorByOffset(muyaIndexCursor)
    } else if (isReload) {
      // External disk reload (`loadChange`): the tab is already the live engine
      // document, so record the new on-disk content as a SINGLE invertible undo
      // boundary via `replaceContent` (legacy muyajs full-state-snapshot parity)
      // — the first undo after the reload restores the pre-reload document in one
      // step. `setContent` would clear the engine history and lose that boundary;
      // restoring the per-tab engine history (the tab-switch path) would clobber
      // it too. `replaceContent` preserves the existing undo stack and pushes the
      // boundary on top.
      //
      // `replaceContent` fires a SYNCHRONOUS `json-change`, so the save-tracking
      // baseline must be seeded around it. The baseline content is the ENGINE's
      // own serialization of the reloaded document, NOT the raw payload: the
      // file on disk may not be in engine-canonical form (e.g. an external
      // writer's table padding), and seeding with the raw text would make the
      // very json-change this call fires look like brand-new content — the tab
      // was left flagged unsaved right after a reload that changed nothing
      // visible (2026-10-13). Same rule as the fresh-open path in
      // `setMarkdownToEditor`.
      editor.value.replaceContent(newMarkdown)
      if (id) {
        const engineMarkdown = editor.value.getMarkdown()
        resetSyntheticHistory(id, engineMarkdown)
        // The event fired inside `replaceContent` already marked the tab dirty
        // against the pre-reload baseline; re-report the now-current content so
        // the store re-evaluates it against the fresh baseline (id 0 → clean,
        // and `tab.markdown` is updated to the engine-canonical text).
        editorStore.LISTEN_FOR_CONTENT_CHANGE({
          id,
          markdown: engineMarkdown,
          history: makeSyntheticHistory(id, engineMarkdown),
          fromEngine: true
        })
      }
      editorStore.UPDATE_TOC(editor.value.getTOC())
      if (newCursor) {
        applyCursor(editor.value, newCursor)
      }
    } else {
      // Tab switch / programmatic content swap: `setContent` replaces the
      // document and clears history, so restore the real engine history (kept
      // per-tab) afterwards — preserves undo/redo on in-session tab switch. The
      // `history` in the payload is the synthetic desktop-shaped history used
      // for save tracking, not the engine history.
      //
      // 切换动效已移交给 tabs.vue：正文整屏滑出窗口边缘（点击标签路径）。
      // 本处只做同步换文，不再有逐行进出动画。
      editor.value.setContent(newMarkdown)
      markJustLoaded(id, newMarkdown)
      lastTabId.value = id ?? null
      // Tab switch swaps content without firing `json-change`, so re-seed the
      // TOC (otherwise returning to an open tab keeps the other tab's TOC).
      editorStore.UPDATE_TOC(editor.value.getTOC())
      if (newCursor) {
        applyCursor(editor.value, newCursor)
      } else if (isIndexCursor(muyaIndexCursor)) {
        // Source-mode handoff for a tab the engine has no history for (e.g.
        // first interaction after load): fall back to a caret-only remap. The
        // engine runs its own setContent dance internally, so restore the
        // history after.
        editor.value.setCursorByOffset(muyaIndexCursor)
      }
      const savedEngineHistory = id ? engineHistoryByTab.get(id) : undefined
      if (savedEngineHistory) {
        editor.value.setHistory(savedEngineHistory)
      }
      // First activation of a tab the save-tracking allocator has never seen:
      // seed its clean baseline from the engine's serialization now, before
      // any edit. For a tab that already has a tracker this is a no-op —
      // switching back must keep the existing content -> id map.
      if (id && !syntheticHistoryByTab.has(id)) {
        getSyntheticHistory(id, editor.value.getMarkdown())
      }
    }
  } else if (newCursor) {
    applyCursor(editor.value, newCursor)
  }

  if (typeof scrollTop === 'number') {
    container.style.visibility = 'hidden'
    container.style.pointerEvents = 'none'
    const anchor = id ? scrollAnchorByTab.get(id) : undefined
    if (anchor) {
      // 屏外块被跳过时像素不可比 → 在精确布局里按「顶部可见块 + 视口偏移」落位。
      pendingAnchorReapply = { tabId: id!, anchor }
      withExactLayout(() => {
        if (!restoreScrollAnchor(container, anchor)) {
          scrollToCordsInner(scrollTop)
        }
      })
      requestAnimationFrame(() => {
        container.style.visibility = 'visible'
        container.style.pointerEvents = 'auto'
      })
    } else {
      scrollToCords(scrollTop)
    }
  } else {
    container.style.visibility = 'visible'
    container.style.pointerEvents = 'auto'
    scrollToCursor(0)
  }

  // 换标签：新文档已布局 → 空闲帧里重新判定（大文档开启、小文档关闭）。
  scheduleOffscreenSkipping()
}

const handleInsertParagraph = (location: unknown) => {
  editor.value && editor.value.insertParagraph(location)
}

const blurEditor = () => {
  editor.value?.blur(false, true)
}

const flushActiveEditor = () => {
  editor.value?.flush()
}

const focusEditor = () => {
  editor.value?.focus()
}

// Focus a freshly opened/created tab's editor. The sibling `file-changed`
// handler (emitted first, while the store commits the tab switch) hides the
// editor and queues a `requestAnimationFrame` via `scrollToCords` to restore
// it, and focus() is a no-op while the container is `visibility:hidden`. Our
// rAF is registered after that restore rAF, so it runs once the editor is
// visible; then take DOM focus (the engine's `focus()` only sets the selection
// range — the contenteditable also needs focus or no caret blinks) and place
// the caret at the document start.
const focusFreshEditor = () => {
  requestAnimationFrame(() => {
    const ed = editor.value
    if (!ed) return
    ed.domNode.focus()
    ed.focus()
  })
}

// When a focus-trapping modal (the command palette) opens, release the editor's
// contenteditable focus first. element-plus's el-dialog restores focus to the
// previously focused element on close; restoring it into the engine's
// contenteditable while its selection is uncommitted makes the focus-trap and
// the engine's selection handling fight, freezing the renderer. Blurring up
// front removes the editor as the restore target and avoids the loop.
const handleModalOpening = () => {
  if (editor.value && editor.value.hasFocus()) {
    editor.value.blur(true, true)
  }
}

// macOS Edit → Screenshot. The main process captures the region, saves it to a
// PNG, and hands us the path. `document.execCommand('paste')` no longer fires in
// Electron 42 Chromium, so insert the saved image at the cursor through the
// engine (routing via `imageAction` → upload/folder/path).
const handleScreenShot = (filePath?: unknown) => {
  if (editor.value && typeof filePath === 'string' && filePath) {
    editor.value.pasteImage(filePath)
  }
}

const handleResetPaddingBottom = () => {
  const container = getScrollContainer()
  if (!container) return
  const firstChild = container.firstElementChild as HTMLElement | null
  if (!firstChild) return
  const newScollableHeightWithoutPadding =
    container.scrollHeight - container.clientHeight - parseFloat(firstChild.style.paddingBottom)

  if (currentFile.value && newScollableHeightWithoutPadding > currentFile.value.scrollTop) {
    // 补的 padding 挂在 firstChild（.mu-container）上，必须从同一元素清掉：
    // 清 container 会留下这块临时空白，文档变长后也永远不消失。
    firstChild.style.paddingBottom = ''
    resizeObserverForEditor.unobserve(firstChild)
  }
}

const handleLanguageChanged = (newLocale?: unknown) => {
  if (editor.value) {
    const locale = typeof newLocale === 'string' ? newLocale : language.value
    editor.value.locale(getMuyaLocale(locale))
  }
}
const resizeObserverForEditor = new ResizeObserver(handleResetPaddingBottom)

onMounted(() => {
  printer = new Printer()
  const ele = editorRef.value
  if (!ele) return

  // round10：回弹动画的打断通道——用户一旦开始输入/点选（捕获阶段），
  // 动画一帧落位终态，绝不在运动中的编辑区上打靶。
  wrapperRef.value?.addEventListener('pointerdown', enterMotion.cancel, {
    capture: true
  })
  wrapperRef.value?.addEventListener('keydown', enterMotion.cancel, {
    capture: true
  })

  // Register the engine UI plugins once per renderer process (see
  // `muyaPluginsRegistered`). The image-edit tool receives the desktop's image
  // callbacks; LinkTools receives the ctrl/cmd-click jump handler.
  if (!muyaPluginsRegistered) {
    muyaPluginsRegistered = true
    Muya.use(TableChessboard)
    Muya.use(ParagraphQuickInsertMenu)
    Muya.use(CodeBlockLanguageSelector)
    Muya.use(EmojiSelector)
    Muya.use(ImagePathPicker)
    Muya.use(ImageEditTool, {
      imageAction: muyaImageAction,
      imagePathPicker,
      imagePathAutoComplete
    })
    Muya.use(ImageResizeBar)
    Muya.use(ImageToolBar)
    Muya.use(InlineFormatToolbar)
    Muya.use(AnnotationTool)
    Muya.use(ParagraphFrontButton)
    Muya.use(ParagraphFrontMenu)
    Muya.use(PreviewToolBar)
    Muya.use(LinkTools, {
      jumpClick
    })
    Muya.use(FootnoteTool)
    Muya.use(TableColumnToolbar)
    Muya.use(TableDragBar)
    Muya.use(TableRowColumMenu)
  }

  const options: Record<string, unknown> = {
    focusMode: focus.value,
    markdown: props.markdown,
    locale: getMuyaLocale(language.value),
    preferLooseListItem: preferLooseListItem.value,
    autoPairBracket: autoPairBracket.value,
    autoPairMarkdownSyntax: autoPairMarkdownSyntax.value,
    trimUnnecessaryCodeBlockEmptyLines: trimUnnecessaryCodeBlockEmptyLines.value,
    autoPairQuote: autoPairQuote.value,
    bulletListMarker: bulletListMarker.value,
    orderListDelimiter: orderListDelimiter.value,
    tabSize: tabSize.value,
    fontSize: fontSize.value,
    lineHeight: lineHeight.value,
    editorFontFamily: resolveEditorFont(editorFontFamily.value),
    codeFontSize: codeFontSize.value,
    codeFontFamily: resolveCodeFont(codeFontFamily.value),
    wrapCodeBlocks: wrapCodeBlocks.value,
    codeBlockLineNumbers: codeBlockLineNumbers.value,
    listIndentation: listIndentation.value,
    frontmatterType: frontmatterType.value,
    superSubScript: superSubScript.value,
    footnote: footnote.value,
    disableHtml: !preferencesStore.htmlRenderingEnabled,
    isGitlabCompatibilityEnabled: isGitlabCompatibilityEnabled.value,
    hideQuickInsertHint: hideQuickInsertHint.value,
    hideLinkPopup: hideLinkPopup.value,
    autoCheck: autoCheck.value,
    sequenceTheme: sequenceTheme.value,
    plantumlServer: preferencesStore.plantumlServer,
    spellcheckEnabled: spellcheckerEnabled.value,
    spellcheckHideMarks: spellcheckerNoUnderline.value,
    // Resolve the OS clipboard to a local file path on paste (image-from-file).
    clipboardFilePath: guessClipboardFilePath,
    // Read the OS clipboard's plain text for "Paste as Plain Text" (execCommand('paste') no longer fires).
    clipboardText: () => window.electron.clipboard.readText(),
    // Image-persist callbacks read by the engine's clipboard + drag-drop handlers
    // from `muya.options.*` (distinct from the ImageEditTool plugin option above).
    // Without these, local-file drag-drop, screenshot/binary clipboard paste, and
    // copy-to-assets on a pasted image file silently no-op or insert raw paths.
    imageAction: muyaImageAction,
    getPathForFile: (file: File) => window.electron.webUtils.getPathForFile(file)
  }

  if (/dark/i.test(theme.value)) {
    Object.assign(options, {
      mermaidTheme: 'dark',
      vegaTheme: 'dark'
    })
  } else {
    Object.assign(options, {
      mermaidTheme: 'default',
      vegaTheme: 'latimes'
    })
  }

  // `markRaw` keeps Vue from wrapping the Muya instance in a reactive Proxy.
  // The engine stores live DOM nodes and block-tree references and patches the
  // DOM via snabbdom; proxying them silently breaks identity checks so the
  // document tree never renders.
  const muya = markRaw(new Muya(ele, options))
  // The new engine requires an explicit init() after construction (it builds
  // the document tree and instantiates the registered UI plugins).
  muya.init()
  editor.value = muya
  // The first document's content is set via constructor options, so no
  // `file-loaded` / `setMarkdownToEditor` runs for it — seed its TOC here.
  editorStore.UPDATE_TOC(muya.getTOC())
  // 首个文档由构造参数装载（不走 file-loaded / file-changed）→ 这里补一次屏外跳过判定。
  scheduleOffscreenSkipping()
  // 外部改动判定（store 侧）需要引擎同款规范化：磁盘原文与编辑区缓冲可能只差
  // 引擎的格式归一（表格填充等），两边都过一遍引擎管线再比才判得准。
  editorStore.SET_MARKDOWN_CANONICALIZER((md: string) => muya.canonicalizeMarkdown(md))

  // 内容标注：把引擎挂进标注 store（面板与持久化从这里取数），并接引擎事件。
  // 工具条「标注」按钮（含跨块通道）→ 展开右栏并切到标注 tab；
  // 引擎侧清单变化（增/删/改/重定位完成）→ 回读同步面板。
  annotationStore.attachEngine(muya)
  muya.on('muya-annotation-request', () => {
    annotationStore.REVEAL()
  })
  muya.on('annotation-change', () => {
    annotationStore.syncFromEngine(muya)
  })

  // HTML 块「并列查看」：块源码做成快照 html 标签放进右侧分屏，本文档留在左边。
  muya.on('muya-html-open-side-by-side', (payload: { title: string; html: string }) => {
    openHtmlBlockSideBySide(payload, editorStore.currentFile?.filename ?? '')
  })
  // 大体积 HTML 块降级卡片「另存为 .html 文件…」：默认存到当前文档同目录。
  muya.on('muya-html-save-as-file', (payload: { title: string; html: string }) => {
    saveHtmlBlockAsFile(payload, editorStore.currentFile?.pathname || null).catch((err) => {
      console.error('[html-file] save as failed', err)
    })
  })

  // 粘贴的是 .html 文件（而不是从浏览器复制的 HTML 内容）：弹一个二选一气泡，
  // 由用户决定「内嵌进文档」（单文件可带走）还是「上传图床并插入链接」。编辑器侧
  // 只负责发事件，文档在这之前没有任何改动。
  muya.on('muya-html-file-pasted', (payload: { path: string; name: string }) => {
    // 气泡只是交互增强：定位出问题不该影响粘贴流程，但要显式接住 promise。
    showHtmlPasteChooser(payload).catch((err) => {
      console.error('[html-paste] 气泡定位失败', err)
    })
  })

  // Seed the save-tracking baseline for the mount-loaded document (from the
  // engine's OWN serialization, same reason as setMarkdownToEditor). Without
  // this the allocator is created lazily on the first `json-change` — i.e.
  // after the first edit — so the pristine content never maps to id 0 and
  // undoing back to the on-disk content can never read as clean again (PG15).
  if (currentFile.value?.id) {
    getSyntheticHistory(currentFile.value.id, muya.getMarkdown())
  }

  const container = getScrollContainer()!

  // Listen for language changes and update the engine locale.
  bus.on('language-changed', handleLanguageChanged)

  // Create spell check wrapper and enable spell checking if preferred.
  spellchecker = new SpellChecker(spellcheckerEnabled.value, spellcheckerLanguage.value)

  // Register command palette entry for switching spellchecker language.
  switchLanguageCommand = new SpellcheckerLanguageCommand(spellchecker)
  setTimeout(() => bus.emit('cmd::register-command', switchLanguageCommand), 100)

  if (typewriter.value) {
    scrollToCursor()
  }

  // listen for bus events.
  bus.on('file-loaded', setMarkdownToEditor)
  bus.on('invalidate-image-cache', handleInvalidateImageCache)
  bus.on('undo', handleUndo)
  bus.on('redo', handleRedo)
  bus.on('selectAll', handleSelectAll)
  bus.on('export', handleExport)
  bus.on('print-service-clearup', handlePrintServiceClearup)
  // 右栏分屏文档关闭 / 销毁 → 标注焦点交还主编辑器
  bus.on('annotation-focus-primary', handleAnnotationFocusPrimary)
  bus.on('paragraph', handleEditParagraph)
  bus.on('format', handleInlineFormat)
  bus.on('searchValue', handleSearch)
  bus.on('replaceValue', handReplace)
  bus.on('find-action', handleFindAction)
  bus.on('insert-image', insertImage)
  bus.on('image-uploaded', handleUploadedImage)
  bus.on('file-changed', handleFileChange)
  bus.on('flush-active-editor', flushActiveEditor)
  bus.on('editor-blur', blurEditor)
  bus.on('editor-focus', focusEditor)
  bus.on('copyAsRich', handleCopyPaste)
  bus.on('copyAsHtml', handleCopyPaste)
  bus.on('pasteAsPlainText', handleCopyPaste)
  bus.on('duplicate', handleParagraph)
  bus.on('createParagraph', handleParagraph)
  bus.on('deleteParagraph', handleParagraph)
  bus.on('insertParagraph', handleInsertParagraph)
  bus.on('scroll-to-header', scrollToHeader)
  bus.on('scroll-to-anchor-element', scrollToAnchorElement)
  bus.on('screenshot-captured', handleScreenShot)
  bus.on('show-command-palette', handleModalOpening)
  bus.on('switch-spellchecker-language', switchSpellcheckLanguage)
  bus.on('open-command-spellchecker-switch-language', openSpellcheckerLanguageCommand)
  bus.on('replace-misspelling', replaceMisspelling)

  // The engine emits a low-level `json-change` ({ op, source, prevDoc, doc })
  // on every document mutation; the desktop's content-change pipeline wants the
  // derived document snapshot (markdown / cursor / history / TOC / word count),
  // so we compute it here — mirroring the legacy engine's `dispatchChange`
  // payload.
  //
  // P2（按键路径瘦身）：这条路径每个按键都跑，所以只做「必须同步」的事——
  // markdown 整篇序列化一次（哈希、引擎自写标记与 store 都复用它）、光标、合成
  // 历史。原先还挂着两笔每键开销：`getState()`（整篇块树深拷贝，store 从不读）
  // 与 `getTOC()` + 字数统计（面板用派生量，见 `scheduleDerivedStats` 移到空闲）。
  editor.value.on('json-change', () => {
    // There is a chance that this event is fired AFTER the tab is switched. If we purely rely on this.currentFile later on
    // it can cause invalid updates. Hence, we need the id to identify changes as part of each tab
    if (!currentFile.value || !editor.value) return
    const { id, kind } = currentFile.value
    if (!id || kind === 'html') return
    const markdown = editor.value.getMarkdown()
    // Stash the real engine history for in-session tab-switch restoration. The
    // synthetic save-tracking id is derived from the live document content (a
    // monotonic, never-reused id — see `syntheticHistory.ts`), NOT the engine
    // undo-stack depth, which is reused and falsely showed a divergently
    // re-edited tab as clean (Phase G — G6).
    const engineHistory = editor.value.getHistory()
    engineHistoryByTab.set(id, engineHistory)
    lastEngineMarkdownByTab.set(id, markdown)
    editorStore.LISTEN_FOR_CONTENT_CHANGE({
      id,
      markdown,
      cursor: serializeCursor(editor.value.getSelection()),
      // Synthetic, desktop-shaped history so the store's save/dirty tracking
      // keeps working (the engine history shape is incompatible).
      history: makeSyntheticHistory(id, markdown),
      // 来源标记（P2）：store 据此记下「这份 markdown 是引擎自己写的」，左右双开
      // 同步 watch 命中即跳过回灌——不跳的话每键都要再跑一次 getMarkdown() 全量
      // 序列化去比字符串。
      fromEngine: true
    })
    scheduleDerivedStats(id)
  })

  // The engine does not emit `scroll`; listen on the scroll container directly
  // so the desktop can persist each tab's scroll position.
  //
  // P2：滚动事件按帧率（60Hz+）来，每次都写 store 会顺带触发一轮 Vue 响应式
  // 更新 + `debouncedSendBufferedState()` 的定时器重置。用 rAF 合并到每帧最多一次。
  scrollHandler = () => {
    if (scrollRafHandle !== null) return
    scrollRafHandle = requestAnimationFrame(() => {
      scrollRafHandle = null
      if (currentFile.value) {
        editorStore.updateScrollPosition(currentFile.value.id, container.scrollTop)
        captureScrollAnchor(container, currentFile.value.id)
      }
    })
  }
  container.addEventListener('scroll', scrollHandler, { passive: true })

  const headingSource = createMuyaHeadingSource(container, TOP_LEVEL_HEADINGS_SELECTOR)
  const unregisterHeadingSource = registerHeadingSource(headingSource)
  disposeHeadingSource = () => {
    unregisterHeadingSource()
    headingSource.dispose()
  }

  // Clicking the hover-to-copy affordance on a heading emits `heading-copy-link`
  // with the heading's stable slug; copy the matching GitHub anchor to the
  // clipboard (resolved via `listToc.find(i => i.slug === key)`).
  editor.value.on('heading-copy-link', ({ key }: { key: string }) => {
    editorStore.copyGithubSlug(key)
  })

  editor.value.on(
    'format-click',
    ({ event, formatType, data }: { event: MouseEvent; formatType: string; data: unknown }) => {
      const ctrlOrMeta = (isOsx && event.metaKey) || (!isOsx && event.ctrlKey)
      // 链接：普通点击即可打开（用户拍板——http(s) 默认在右侧边栏网页里
      // 打开，锚点/本地 .md 路径走原通道）；muya 侧已保证编辑态链接不发出
      // 普通点击事件。图片仍保持 Cmd/Ctrl 放大查看。
      if (formatType === 'link') {
        jumpClick(data as { href?: string | null } | null)
      } else if (formatType === 'image' && ctrlOrMeta) {
        if (imageViewer) {
          imageViewer.destroy()
        }
        if (imageViewerRef.value) {
          imageViewer = new SimpleImageViewer(imageViewerRef.value, { url: data as string })
          setImageViewerVisible(true)
        }
      }
    }
  )

  editor.value.on('preview-image', ({ data }: { data: string }) => {
    if (imageViewer) {
      imageViewer.destroy()
    }
    if (imageViewerRef.value) {
      imageViewer = new SimpleImageViewer(imageViewerRef.value, { url: data })
      setImageViewerVisible(true)
    }
  })

  // The caret's identity (block path + both offsets), tracked across
  // `selection-change` events. The engine re-applies the very same caret on
  // several programmatic paths — a click landing on a block's chrome, a
  // preview-toolbar action, `focus()` after a re-render — and every one of
  // them emits `selection-change` again with the caret unmoved. Running the
  // #628/#3329 follow-up scroll for those yanks the viewport back to the
  // caret: with the caret parked in the document's first heading and the user
  // scrolled down to resize an HTML block, releasing the resize handle threw
  // the whole document back to the top. Follow the caret only when it moved.
  //
  // Seeded from the engine's live selection, because the editor places its
  // caret during `init()` — before this listener exists. Left unseeded, the
  // first event the app ever sees (a programmatic re-apply, since a click that
  // changes nothing is enough) would count as a move and scroll the view.
  const caretKeyOf = (
    path?: Array<string | number>,
    anchorOffset?: number,
    focusOffset?: number
  ): string => `${path?.join('/') ?? ''}@${anchorOffset ?? ''}-${focusOffset ?? ''}`
  const initialSelection = editor.value?.getSelection?.() as {
    anchor?: { offset?: number; path?: Array<string | number> }
    focus?: { offset?: number; path?: Array<string | number> }
  } | null
  let lastCaretKey = caretKeyOf(
    initialSelection?.anchor?.path,
    initialSelection?.anchor?.offset,
    initialSelection?.focus?.offset
  )

  editor.value.on('selection-change', (changes: MuyaChange) => {
    // round10：光标回到左编辑器 → 顶栏字数/保存状态切回左文档。
    // 标注走同一套焦点路由：只有从右栏**真正切回来**时才重挂引擎 + 切面板文档
    // ——每次光标移动都做一遍会让 attachEngine 反复 pushToEngine 整表。
    if (splitStore.docFocused) {
      splitStore.SET_DOC_FOCUSED(false)
      const tab = editorStore.currentFile
      const instance = editor.value
      if (tab && instance) {
        annotationStore.FOCUS_EDITOR({
          engine: instance,
          pathname: tab.pathname,
          tabId: tab.id
        })
      }
    }
    const y = (changes.cursorCoords?.y ?? null) as number | null
    const caretKey = caretKeyOf(changes.anchorPath, changes.anchor?.offset, changes.focus?.offset)
    const caretMoved = caretKey !== lastCaretKey
    lastCaretKey = caretKey
    if (y != null) {
      if (typewriter.value) {
        const startPosition = container.scrollTop
        const toPosition = startPosition + y - STANDAR_Y

        // Prevent micro shakes and unnecessary scrolling.
        if (Math.abs(startPosition - toPosition) > 2) {
          animatedScrollTo(container, toPosition, 100)
        }
      }

      // A caret that did not move must not scroll the view (see `lastCaretKey`).
      if (caretMoved) {
        // Used to fix #628: auto scroll cursor to visible if the cursor is too low.
        if (container.clientHeight - y < 100) {
          // editableHeight is the lowest cursor position(till to top) that editor allowed.
          const editableHeight = container.clientHeight - 100
          animatedScrollTo(container, container.scrollTop + (y - editableHeight), 0)
        } else if (y < 100) {
          // Symmetric to #628: scroll up when the cursor rises above the top edge
          // (e.g. Arrow-Up), otherwise the caret leaves the viewport (#3329).
          animatedScrollTo(container, container.scrollTop + (y - 100), 0)
        }
      }
    }

    selectionChange.value = changes
    // Persist the caret so a click/arrow-key move (which never fires
    // `json-change`) survives an in-session tab switch — `tab.cursor` is what
    // `handleFileChange` replays on re-activation. Cheap: serialized caret only.
    if (currentFile.value?.id && editor.value) {
      editorStore.PERSIST_CURSOR(currentFile.value.id, serializeCursor(editor.value.getSelection()))
    }
    pushSelectionMenuState(changes)
  })

  document.addEventListener('keyup', keyup)

  setEditorWidth(editorLineWidth.value)
})

onBeforeUnmount(() => {
  wrapperRef.value?.removeEventListener('pointerdown', enterMotion.cancel, {
    capture: true
  })
  wrapperRef.value?.removeEventListener('keydown', enterMotion.cancel, {
    capture: true
  })
  bus.off('file-loaded', setMarkdownToEditor)
  bus.off('invalidate-image-cache', handleInvalidateImageCache)
  bus.off('undo', handleUndo)
  bus.off('redo', handleRedo)
  bus.off('selectAll', handleSelectAll)
  bus.off('export', handleExport)
  bus.off('print-service-clearup', handlePrintServiceClearup)
  bus.off('annotation-focus-primary', handleAnnotationFocusPrimary)
  bus.off('paragraph', handleEditParagraph)
  bus.off('format', handleInlineFormat)
  bus.off('searchValue', handleSearch)
  bus.off('replaceValue', handReplace)
  bus.off('find-action', handleFindAction)
  bus.off('insert-image', insertImage)
  bus.off('image-uploaded', handleUploadedImage)
  bus.off('file-changed', handleFileChange)
  bus.off('flush-active-editor', flushActiveEditor)
  bus.off('editor-blur', blurEditor)
  bus.off('editor-focus', focusEditor)
  bus.off('copyAsRich', handleCopyPaste)
  bus.off('copyAsHtml', handleCopyPaste)
  bus.off('pasteAsPlainText', handleCopyPaste)
  bus.off('duplicate', handleParagraph)
  bus.off('createParagraph', handleParagraph)
  bus.off('deleteParagraph', handleParagraph)
  bus.off('insertParagraph', handleInsertParagraph)
  bus.off('scroll-to-header', scrollToHeader)
  bus.off('scroll-to-anchor-element', scrollToAnchorElement)
  bus.off('screenshot-captured', handleScreenShot)
  bus.off('show-command-palette', handleModalOpening)
  bus.off('switch-spellchecker-language', switchSpellcheckLanguage)
  bus.off('open-command-spellchecker-switch-language', openSpellcheckerLanguageCommand)
  bus.off('replace-misspelling', replaceMisspelling)
  bus.off('language-changed', handleLanguageChanged)

  document.removeEventListener('keyup', keyup)

  // Remove the manual scroll listener; engine `on(...)` listeners are torn down
  // by `destroy()` → `eventCenter.unsubscribeAll()`.
  if (scrollHandler && editor.value) {
    const container = getScrollContainer()
    container?.removeEventListener('scroll', scrollHandler)
  }
  scrollHandler = null
  disposeHeadingSource?.()
  disposeHeadingSource = null
  // 挂起中的 rAF / 空闲回调也要撤掉，避免销毁后再写 store。
  if (scrollRafHandle !== null) {
    cancelAnimationFrame(scrollRafHandle)
    scrollRafHandle = null
  }
  derivedStatsIdle?.cancel()
  derivedStatsIdle = null
  pendingDerivedStatsTabId = null

  resizeObserverForEditor.disconnect()

  if (imageViewer) {
    imageViewer.destroy()
    imageViewer = null
  }

  if (editor.value) {
    editor.value.destroy()
    editor.value = null
  }
})
</script>

<style>
/* ... existing style ... */
.editor-wrapper {
  height: 100%;
  position: relative;
  /* Contain the editor's z-indexed children (e.g. the math/diagram preview
     popups at z-index 10000) in their own stacking context so they cannot
     paint above modal dialogs rendered outside the editor. */
  isolation: isolate;
  flex: 1;
  color: var(--editorColor);
  /* round11 五调（用户拍板）：本层保持透明——画布底色由外层
     .editor-with-tabs 提供并始终静止。动画只带动 Muya 内容（字），
     「字动、底不动」，内容被父级 overflow:hidden 裁剪在编辑区内，
     无背景色块可越界，不会从侧边栏上方飞过。 */
}

.ag-insert-table-dialog {
  & .el-form--inline {
    display: flex;
    flex-wrap: nowrap;
    justify-content: space-between;
    align-items: center;
  }
  & .el-form--inline .el-form-item {
    margin-right: 0;
  }
  & .el-input-number {
    width: 100px;
    min-width: 0;
  }
  & .el-button {
    font-size: 13px;
    width: 70px;
  }
}

.editor-wrapper.source {
  position: absolute;
  z-index: -1;
  top: 0;
  left: 0;
  overflow: hidden;
  /* `z-index: -1` only hides the editor visually; `document.elementsFromPoint`
     ignores stacking, so muya's mousemove-driven float tools (front button/menu,
     table drag/column toolbars, preview toolbar) still re-trigger over the source
     editor. Drop the subtree from hit-testing too so they cannot (#4731). */
  pointer-events: none;
}

.editor-component {
  height: 100%;
  overflow: auto;
  box-sizing: border-box;
  cursor: default;
  overflow-anchor: none !important;
}

.editor-component .mu-container {
  padding-top: 20px;
  /* 文末内边距一律归零（用户实报：底部留白会整段变成可滚动空白，短文档里能占掉
     半屏，标题轨进度也要滚到底才 100%）。这里同时盖掉引擎 .mu-container 默认的
     100px 与旧引擎沿用的 100vh 滚动缓冲；打字机模式的缓冲由下方
     `.typewriter .editor-component` 自己的上下 padding 承担。 */
  padding-bottom: 0;
}

.typewriter .editor-component {
  padding-top: calc(50vh - 136px);
  padding-bottom: calc(50vh - 54px);
}

/* 空文档占位提示已交由引擎渲染，桌面侧样式移除。 */

.image-viewer {
  position: fixed;
  backdrop-filter: blur(5px);
  top: 0;
  right: 0;
  left: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.8);
  z-index: 11;
  & .icon-close {
    z-index: 1000;
    width: 30px;
    height: 30px;
    position: absolute;
    top: 50px;
    left: 50px;
    display: block;
    color: #efefef;
    & svg {
      width: 100%;
      height: 100%;
    }
  }
}

.image-viewer > div {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: grab;
  overflow: hidden;
}

.image-viewer-zoom {
  position: absolute;
  left: 50%;
  bottom: 28px;
  z-index: 10;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 3px 6px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.62);
  color: #fff;
  font-size: 12px;
  line-height: 1.4;
  user-select: none;
  cursor: default;
  transform: translateX(-50%);
  backdrop-filter: blur(6px);

  & button {
    width: 22px;
    height: 22px;
    padding: 0;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: #fff;
    font-size: 15px;
    line-height: 1;
    cursor: pointer;
  }

  & button:hover {
    background: rgba(255, 255, 255, 0.22);
  }

  & .zoom-value {
    min-width: 44px;
    padding: 0 4px;
    text-align: center;
    font-variant-numeric: tabular-nums;
  }
}
</style>

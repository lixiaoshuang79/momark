import { rename as fsRename } from 'fs-extra'
import path from 'path'
import {
  BrowserWindow,
  app,
  dialog,
  shell,
  ipcMain,
  type IpcMainEvent,
  type MenuItem
} from 'electron'
import log from 'electron-log'
import { isDirectory, isFile, exists } from 'common/filesystem'
import {
  HTML_EXTENSIONS,
  MARKDOWN_EXTENSIONS,
  ensureMarkdownExtension,
  hasHtmlExtension,
  isDangerousExecutableFile,
  isExecutableFile,
  isHtmlFile,
  isMarkdownFile,
  stripMarkdownExtension
} from 'common/filesystem/paths'
import { isAllowedExternalUrl } from '../../ipc/shell'
import { userSetting } from './marktext'
import { showTabBar } from './view'
import { COMMANDS } from '../../commands'
import type { CommandManager } from '../../commands'
import { EXTENSION_HASN, PANDOC_EXTENSIONS, URL_REG } from '../../config'
import { normalizeAndResolvePath, writeFile } from '../../filesystem'
import { readHtmlFileOrNotify, saveHtmlFile } from '../../filesystem/htmlFile'
import { writeMarkdownFile } from '../../filesystem/markdown'
import { getPath, getRecommendTitleFromMarkdownString } from '../../utils'
import pandoc from '../../utils/pandoc'
import { t } from '../../i18n'
import type { HtmlFileDocument, OpenFileOptions, UnsavedFile } from '@shared/types/files'

type Win = BrowserWindow | null | undefined

interface PageOptions {
  pageSize?: string
  pageSizeWidth?: number
  pageSizeHeight?: number
  isLandscape?: boolean
  pageMarginTop?: number
  pageMarginRight?: number
  pageMarginBottom?: number
  pageMarginLeft?: number
}

// TODO(refactor): "save" and "save as" should be moved to the editor window (editor.js) and
// the renderer should communicate only with the editor window for file relevant stuff.
// E.g. "mt::save-tabs" --> "mt::window-save-tabs$wid:<windowId>"

interface ExportPayload {
  type: string
  content?: string
  pathname?: string
  title?: string
  pageOptions?: PageOptions
  headerTemplate?: string
  footerTemplate?: string
}

interface ActiveExport {
  canceled: boolean
  cancel: () => void
}

// Per-window (webContents id) in-flight export handle — supports the renderer's
// progress view and the cancel button.
const activeExports = new Map<number, ActiveExport>()

const sendExportProgress = (win: BrowserWindow, phase: string, percent: number | null): void => {
  if (!win.isDestroyed()) {
    win.webContents.send('mt::export-progress', { phase, percent })
  }
}

const sendExportFailure = (win: BrowserWindow, message: string, canceled = false): void => {
  if (!win.isDestroyed()) {
    win.webContents.send('mt::export-failure', { message, canceled })
  }
}

const getExportExtensionFilter = (type: string): Electron.FileFilter[] | undefined => {
  if (type === 'pdf') {
    return [
      {
        name: 'Portable Document Format',
        extensions: ['pdf']
      }
    ]
  } else if (type === 'styledHtml') {
    return [
      {
        name: 'Hypertext Markup Language',
        extensions: ['html']
      }
    ]
  } else if (type === 'docx') {
    return [
      {
        name: 'Microsoft Word Document',
        extensions: ['docx']
      }
    ]
  }

  // Allow all extensions.
  return undefined
}

const getPdfPageOptions = (options?: PageOptions): Record<string, unknown> => {
  if (!options) {
    return {}
  }

  const { pageSize, pageSizeWidth, pageSizeHeight, isLandscape } = options
  if (pageSize === 'custom' && pageSizeWidth && pageSizeHeight) {
    return {
      // Note: mm to microns
      pageSize: { height: pageSizeHeight * 1000, width: pageSizeWidth * 1000 },
      landscape: !!isLandscape
    }
  } else {
    return { pageSize, landscape: !!isLandscape }
  }
}

const mmToInches = (mm: number | undefined, fallback: number): number => (mm ?? fallback) / 25.4

// Handle the export response from renderer process.
const handleResponseForExport = async (e: IpcMainEvent, payload: ExportPayload): Promise<void> => {
  const { type, content, pathname, title, pageOptions, headerTemplate, footerTemplate } = payload
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) {
    return
  }
  const windowId = win.webContents.id

  // docx 缺 pandoc：在弹保存对话框之前走明确错误通道（mt::pandoc-not-exists），
  // 并通知渲染层回到选项态，进度视图不悬挂。
  if (type === 'docx' && !pandoc.exists()) {
    noticePandocNotFoundForExport(win)
    sendExportFailure(win, t('export.canceled'), true)
    return
  }

  const extension = (EXTENSION_HASN as Record<string, string>)[type]
  const dirname = pathname ? path.dirname(pathname) : getPath('documents')
  // 标签名可能已经带扩展名（未落盘标签就叫 Untitled-1.md），先剥掉再交给 pandoc
  let nakedFilename = stripMarkdownExtension(pathname ? path.basename(pathname) : (title ?? ''))
  if (!nakedFilename) {
    nakedFilename = 'Untitled'
  }

  const exportHandle: ActiveExport = {
    canceled: false,
    cancel: () => {
      exportHandle.canceled = true
    }
  }
  // 在保存对话框弹出前注册，保证用户在对话框期间点击取消也能生效。
  activeExports.set(windowId, exportHandle)

  const defaultPath = path.join(dirname, `${nakedFilename}${extension}`)
  const { filePath, canceled: dialogCanceled } = await dialog.showSaveDialog(win, {
    defaultPath,
    filters: getExportExtensionFilter(type)
  })

  if (!filePath || dialogCanceled || exportHandle.canceled) {
    // User canceled save dialog (or clicked cancel in the progress view)
    activeExports.delete(windowId)
    if (type === 'pdf') {
      removePrintServiceFromWindow(win)
    }
    sendExportFailure(win, t('export.canceled'), true)
    return
  }

  try {
    if (type === 'pdf') {
      // Build a clickable bookmark/outline tree from the document's h1-h6
      // headings so exported PDFs have a navigation pane (#2989). The outline
      // is derived from the tagged-PDF structure tree, so generateTaggedPDF is
      // required — generateDocumentOutline alone produces no outline.
      const options: Electron.PrintToPDFOptions = {
        printBackground: true,
        generateTaggedPDF: true,
        generateDocumentOutline: true
      }
      Object.assign(options, getPdfPageOptions(pageOptions))

      // 页眉/页脚三格：走 webContents.printToPDF 的 displayHeaderFooter 模板，
      // 页码/日期由 Chromium 内建 <span class="pageNumber/date"> 真实生成。
      if (headerTemplate || footerTemplate) {
        options.displayHeaderFooter = true
        if (headerTemplate) {
          options.headerTemplate = headerTemplate
        }
        if (footerTemplate) {
          options.footerTemplate = footerTemplate
        }
        options.margins = {
          top: mmToInches(pageOptions?.pageMarginTop, 15),
          bottom: mmToInches(pageOptions?.pageMarginBottom, 15),
          left: mmToInches(pageOptions?.pageMarginLeft, 15),
          right: mmToInches(pageOptions?.pageMarginRight, 15)
        }
      }

      sendExportProgress(win, t('export.progress.renderPdf'), null)
      const data = await win.webContents.printToPDF(options)
      removePrintServiceFromWindow(win)
      if (exportHandle.canceled) {
        sendExportFailure(win, t('export.canceled'), true)
        return
      }
      await writeFile(filePath, data, extension!, 'binary')
    } else if (type === 'docx') {
      const markdown = content ?? ''
      const cwd = pathname ? path.dirname(pathname) : getPath('documents')
      sendExportProgress(win, t('export.progress.convertDocx'), null)
      const conversion = pandoc.toFile('markdown', 'docx', markdown, filePath, cwd)
      exportHandle.cancel = () => {
        exportHandle.canceled = true
        conversion.cancel()
      }
      await conversion.promise
      if (exportHandle.canceled) {
        sendExportFailure(win, t('export.canceled'), true)
        return
      }
    } else {
      if (!content) {
        throw new Error('No HTML content found.')
      }
      sendExportProgress(win, t('export.progress.writeHtml'), null)
      await writeFile(filePath, content, extension!, 'utf8')
      if (exportHandle.canceled) {
        sendExportFailure(win, t('export.canceled'), true)
        return
      }
    }
    win.webContents.send('mt::export-success', { type, filePath })
  } catch (err) {
    log.error('Error while exporting:', err)
    const ERROR_MSG =
      (err instanceof Error && err.message) || `Error happened when export ${filePath}`
    sendExportFailure(win, ERROR_MSG)
  } finally {
    activeExports.delete(windowId)
  }
}

const handleResponseForPrint = async (e: IpcMainEvent): Promise<void> => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) {
    return
  }
  win.webContents.print({ printBackground: true }, () => {
    removePrintServiceFromWindow(win)
  })
}

/**
 * F1(P0-2)：一次保存请求的语义化结果。
 *
 * 原来 `handleResponseForSave` 在「写盘失败」（被内部 catch 吞掉、只发通知）和
 * 「用户取消另存对话框」两种情况下都返回 resolved undefined，于是调用方
 * `Promise.all(...).then(() => 关窗)` 必然关窗——用户点了「保存」但磁盘满 /
 * 权限不足 / 取消另存，窗口照关，内容丢失。现在把成功/失败/取消显式区分出来，
 * 由调用方决定是否关窗。
 */
type SaveOutcome =
  | { ok: true; id: string }
  | { ok: false; id: string; filename: string; reason: 'canceled' | 'error'; message?: string }

const handleResponseForSave = async (
  e: IpcMainEvent,
  id: string,
  filename: string,
  pathname: string | undefined,
  markdown: string,
  options: UnsavedFile['options'],
  defaultPath?: string,
  // F1(P0-4)：渲染层发起保存时登记的内容版本，原样回传（`mt::tab-saved` /
  // `mt::set-pathname`），由渲染层判断「写下去的」是否还是「此刻屏幕上的」。
  version?: number
): Promise<SaveOutcome> => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) {
    return { ok: false, id, filename, reason: 'error', message: 'window is gone' }
  }
  let recommendFilename = getRecommendTitleFromMarkdownString(markdown)
  if (!recommendFilename) {
    recommendFilename = filename || 'Untitled'
  }

  // If the file doesn't exist on disk add it to the recently used documents later
  // and execute file from filesystem watcher for a short time. The file may exists
  // on disk nevertheless but is already tracked by MarkText.
  const alreadyExistOnDisk = !!pathname

  let filePath = pathname

  if (!filePath) {
    const { filePath: dialogPath, canceled } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(
        defaultPath || getPath('documents'),
        ensureMarkdownExtension(recommendFilename)
      )
    })

    if (dialogPath && !canceled) {
      filePath = dialogPath
    }
  }

  // Save dialog canceled by user - no error, but the caller must NOT close the
  // window (the document is still unsaved).
  if (!filePath) {
    return { ok: false, id, filename, reason: 'canceled' }
  }

  filePath = path.resolve(filePath)
  const extension = path.extname(filePath) || '.md'
  filePath = !filePath.endsWith(extension) ? (filePath += extension) : filePath
  // The original JS passed `win` here; writeMarkdownFile only takes 3 args
  // (the 4th was silently ignored). Drop it explicitly under strict mode.
  // The IPC `SaveOptions` has every field optional, but writeMarkdownFile
  // requires the strict `MarkdownDocumentOptions` shape — the renderer always
  // populates every field for the unsaved-file dialog payload, so the cast
  // is safe at this seam.
  return writeMarkdownFile(filePath, markdown, options as Parameters<typeof writeMarkdownFile>[2])
    .then((): SaveOutcome => {
      if (!alreadyExistOnDisk) {
        ipcMain.emit('window-add-file-path', win.id, filePath)
        ipcMain.emit('menu-add-recently-used', filePath)

        const newFilename = path.basename(filePath!)
        win.webContents.send('mt::set-pathname', {
          id,
          pathname: filePath,
          filename: newFilename,
          version
        })
      } else {
        ipcMain.emit('window-file-saved', win.id, filePath)
        win.webContents.send('mt::tab-saved', id, version)
      }
      return { ok: true, id }
    })
    .catch((err: unknown): SaveOutcome => {
      log.error('Error while saving:', err)
      const msg = err instanceof Error ? err.message : String(err)
      win.webContents.send('mt::tab-save-failure', id, msg)
      return { ok: false, id, filename, reason: 'error', message: msg }
    })
}

const showUnsavedFilesMessage = async (
  win: BrowserWindow,
  files: UnsavedFile[]
): Promise<{ needSave: boolean } | null> => {
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [t('dialog.save'), t('dialog.dontSave'), t('dialog.cancel')],
    defaultId: 0,
    message: t('dialog.saveChanges', {
      count: files.length,
      type: files.length === 1 ? t('dialog.file') : t('dialog.files'),
      files: files.map((f) => f.filename).join('\n')
    }),
    detail: t('dialog.changesWillBeLost'),
    cancelId: 2,
    noLink: true
  })

  switch (response) {
    case 0:
      return new Promise((resolve) => {
        setTimeout(() => {
          resolve({ needSave: true })
        })
      })
    case 1:
      return { needSave: false }
    default:
      return null
  }
}

const noticePandocNotFound = (win: BrowserWindow): void => {
  win.webContents.send('mt::pandoc-not-exists', {
    title: t('dialog.importWarning'),
    type: 'warning',
    message: t('dialog.installPandoc'),
    time: 10000,
    openDocs: true
  })
}

// docx 导出缺 pandoc：明确错误通道（mt::pandoc-not-exists）+ 原因 + brew 指引。
const noticePandocNotFoundForExport = (win: BrowserWindow): void => {
  win.webContents.send('mt::pandoc-not-exists', {
    title: t('dialog.pandocExportTitle'),
    type: 'warning',
    message: t('dialog.pandocExportMessage'),
    time: 10000,
    openDocs: false
  })
}

const openPandocFile = async (windowId: number, pathname: string): Promise<void> => {
  try {
    const converter = pandoc(pathname, 'markdown')
    const data = await converter()
    ipcMain.emit('app-open-markdown-by-id', windowId, data)
  } catch (err) {
    log.error('Error while converting file:', err)
  }
}

const removePrintServiceFromWindow = (win: BrowserWindow): void => {
  // remove print service content and restore GUI
  win.webContents.send('mt::print-service-clearup')
}

// --- events -----------------------------------

ipcMain.on('mt::save-tabs', (e, unsavedFiles: UnsavedFile[]) => {
  Promise.all(
    unsavedFiles.map((file) =>
      handleResponseForSave(
        e,
        file.id,
        file.filename,
        file.pathname,
        file.markdown,
        file.options,
        file.defaultPath,
        file.version
      )
    )
  )
    .then((outcomes) => {
      // F1(P0-2)：结果不再靠抛异常表达，失败/取消在这里显式记一笔（用户可见的
      // 提示由上面发送的 `mt::tab-save-failure` 承担）。
      const failed = outcomes.filter((outcome) => !outcome.ok)
      if (failed.length) {
        log.warn(
          `Save all: ${failed.length}/${outcomes.length} file(s) not saved (${failed
            .map((outcome) => `${outcome.filename}: ${outcome.reason}`)
            .join(', ')})`
        )
      }
    })
    .catch(log.error)
})

ipcMain.on('mt::save-and-close-tabs', async (e, unsavedFiles: UnsavedFile[]) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) {
    return
  }
  const userResult = await showUnsavedFilesMessage(win, unsavedFiles)
  if (!userResult) {
    return
  }

  const { needSave } = userResult
  if (needSave) {
    Promise.all(
      unsavedFiles.map((file) =>
        handleResponseForSave(
          e,
          file.id,
          file.filename,
          file.pathname,
          file.markdown,
          file.options,
          file.defaultPath,
          file.version
        )
      )
    )
      .then((outcomes) => {
        // F1(P0-2)：只关掉真的保存成功的标签（原来靠 `id != null` 过滤，写盘失败
        // 被内部 catch 吞掉后返回 undefined，恰好也能过滤掉——但「用户取消另存」
        // 与「失败」已无法区分，且没有任何提示）。失败/取消的标签保持打开，
        // 用户可再处理；提示由 `mt::tab-save-failure` 逐标签给出。
        const tabIds = outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.id)
        const failed = outcomes.filter((outcome) => !outcome.ok)
        if (failed.length) {
          log.warn(
            `Save and close: ${failed.length}/${outcomes.length} tab(s) not closed (${failed
              .map((outcome) => `${outcome.filename}: ${outcome.reason}`)
              .join(', ')})`
          )
        }
        win.webContents.send('mt::force-close-tabs-by-id', tabIds)
      })
      .catch((err: unknown) => {
        log.error('Error while save all:', err)
      })
  } else {
    const tabIds = unsavedFiles.map((f) => f.id)
    win.webContents.send('mt::force-close-tabs-by-id', tabIds)
  }
})

ipcMain.on(
  'mt::response-file-save-as',
  async (
    e: IpcMainEvent,
    id: string,
    filename: string,
    pathname: string | undefined,
    markdown: string,
    options: UnsavedFile['options'],
    defaultPath?: string,
    // F1(P0-4)：内容版本原样回传（同 handleResponseForSave）。
    version?: number
  ) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win) {
      return
    }
    let recommendFilename = getRecommendTitleFromMarkdownString(markdown)
    if (!recommendFilename) {
      recommendFilename = filename || 'Untitled'
    }

    // If the file doesn't exist on disk add it to the recently used documents later
    // and execute file from filesystem watcher for a short time. The file may exists
    // on disk nevertheless but is already tracked by MarkText.
    const alreadyExistOnDisk = !!pathname

    let { filePath, canceled } = await dialog.showSaveDialog(win, {
      defaultPath:
        pathname ||
        path.join(defaultPath || getPath('documents'), ensureMarkdownExtension(recommendFilename))
    })

    if (filePath && !canceled) {
      filePath = path.resolve(filePath)
      writeMarkdownFile(filePath, markdown, options as Parameters<typeof writeMarkdownFile>[2])
        .then(() => {
          if (!alreadyExistOnDisk) {
            ipcMain.emit('window-add-file-path', win.id, filePath)
            ipcMain.emit('menu-add-recently-used', filePath)

            const newFilename = path.basename(filePath!)
            win.webContents.send('mt::set-pathname', {
              id,
              pathname: filePath,
              filename: newFilename,
              version
            })
          } else if (pathname !== filePath) {
            // Update window file list and watcher.
            ipcMain.emit('window-change-file-path', win.id, filePath, pathname)

            const newFilename = path.basename(filePath!)
            win.webContents.send('mt::set-pathname', {
              id,
              pathname: filePath,
              filename: newFilename,
              version
            })
          } else {
            ipcMain.emit('window-file-saved', win.id, filePath)
            win.webContents.send('mt::tab-saved', id, version)
          }
        })
        .catch((err: unknown) => {
          log.error('Error while save as:', err)
          const msg = err instanceof Error ? err.message : String(err)
          win.webContents.send('mt::tab-save-failure', id, msg)
        })
    }
  }
)

ipcMain.on('mt::close-window-confirm', async (e, unsavedFiles: UnsavedFile[]) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) {
    return
  }
  const userResult = await showUnsavedFilesMessage(win, unsavedFiles)
  if (!userResult) {
    return
  }

  const { needSave } = userResult
  if (!needSave) {
    ipcMain.emit('window-close-by-id', win.id)
    return
  }

  // F1(P0-2)：逐个保存并检查结果——只有**全部成功**才关窗。写盘失败或用户取消
  // 另存对话框时保持窗口打开，并把具体文件名点出来（原来 `.then(() => close)`
  // 对 resolved undefined 也照关，保存失败＝内容丢失）。
  let outcomes: SaveOutcome[]
  try {
    outcomes = await Promise.all(
      unsavedFiles.map((file) =>
        handleResponseForSave(
          e,
          file.id,
          file.filename,
          file.pathname,
          file.markdown,
          file.options,
          file.defaultPath,
          file.version
        )
      )
    )
  } catch (err: unknown) {
    log.error('Error while saving before quit:', err)
    const msg = err instanceof Error ? err.message : String(err)
    outcomes = unsavedFiles.map((file) => ({
      ok: false,
      id: file.id,
      filename: file.filename,
      reason: 'error',
      message: msg
    }))
  }

  const failed = outcomes.filter((outcome) => !outcome.ok)
  if (failed.length === 0) {
    ipcMain.emit('window-close-by-id', win.id)
    return
  }

  const detail = failed
    .map(
      (outcome) =>
        `${outcome.filename} — ${
          outcome.reason === 'canceled'
            ? t('dialog.cancel')
            : outcome.message || t('dialog.saveFailure')
        }`
    )
    .join('\n')

  const { response } = await dialog.showMessageBox(win, {
    type: 'error',
    buttons: [t('dialog.close'), t('dialog.keepOpen')],
    // 默认「保持打开」：未保存内容还在编辑器里，误按回车不该把它丢掉。
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    message: t('dialog.saveFailure'),
    detail
  })
  if (response === 0) {
    ipcMain.emit('window-close-by-id', win.id)
  }
})

ipcMain.on('mt::response-file-save', handleResponseForSave as Parameters<typeof ipcMain.on>[1])

ipcMain.on('mt::response-export', handleResponseForExport as Parameters<typeof ipcMain.on>[1])

ipcMain.on('mt::response-print', handleResponseForPrint as Parameters<typeof ipcMain.on>[1])

ipcMain.on('mt::export-cancel', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) {
    return
  }
  const active = activeExports.get(win.webContents.id)
  if (active) {
    active.cancel()
  }
})

ipcMain.on('mt::window::drop', async (e, fileList: string[]) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) {
    return
  }
  for (const file of fileList) {
    if (isMarkdownFile(file) || isHtmlFile(file)) {
      openFileOrFolder(win, file)
      continue
    }

    // Try to import the file
    if (PANDOC_EXTENSIONS.some((ext: string) => file.endsWith(ext))) {
      const existsPandoc = pandoc.exists()
      if (!existsPandoc) {
        noticePandocNotFound(win)
      } else {
        openPandocFile(win.id, file)
      }
      break
    }
  }
})

interface RenamePayload {
  id: string
  pathname: string
  newPathname: string
}

ipcMain.on('mt::rename', async (e, { id, pathname, newPathname }: RenamePayload) => {
  if (pathname === newPathname) return
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) {
    return
  }

  const doRename = (): void => {
    fsRename(pathname, newPathname, (err: NodeJS.ErrnoException | null) => {
      if (err) {
        log.error(`mt::rename: Cannot rename "${pathname}" to "${newPathname}".\n${err.stack}`)
        return
      }

      ipcMain.emit('window-change-file-path', win.id, newPathname, pathname)
      e.sender.send('mt::set-pathname', {
        id,
        pathname: newPathname,
        filename: path.basename(newPathname)
      })
    })
  }

  if (!(await exists(newPathname))) {
    doRename()
  } else {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: [t('dialog.replace'), t('dialog.cancel')],
      defaultId: 1,
      message: t('dialog.fileExists', { filename: path.basename(newPathname) }),
      cancelId: 1,
      noLink: true
    })

    if (response === 0) {
      doRename()
    }
  }
})

ipcMain.on(
  'mt::response-file-move-to',
  async (e, { id, pathname }: { id: string; pathname: string }) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win) {
      return
    }
    const { filePath, canceled } = await dialog.showSaveDialog(win, {
      buttonLabel: 'Move to',
      nameFieldLabel: 'Filename:',
      defaultPath: pathname
    })

    if (filePath && !canceled) {
      fsRename(pathname, filePath, (err: NodeJS.ErrnoException | null) => {
        if (err) {
          log.error(`mt::rename: Cannot rename "${pathname}" to "${filePath}".\n${err.stack}`)
          return
        }

        ipcMain.emit('window-change-file-path', win.id, filePath, pathname)
        e.sender.send('mt::set-pathname', {
          id,
          pathname: filePath,
          filename: path.basename(filePath)
        })
      })
    }
  }
)

ipcMain.on('mt::ask-for-open-project-in-sidebar', async (e) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) {
    return
  }
  const { filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory']
  })

  if (filePaths && filePaths[0]) {
    const resolvedPath = normalizeAndResolvePath(filePaths[0])
    ipcMain.emit('app-open-directory-by-id', win.id, resolvedPath, true)
  }
})

interface FormatLinkPayload {
  data: { href?: string; text?: string }
  dirname?: string
}

ipcMain.on('mt::format-link-click', async (e, { data, dirname }: FormatLinkPayload) => {
  if (!data || (!data.href && !data.text)) {
    return
  }
  const win = BrowserWindow.fromWebContents(e.sender)
  if (!win) {
    return
  }

  const rawUrl = data.href || data.text!
  const urlCandidate = rawUrl.replace(/^<(.+)>$/, '$1') // Replace any <> CommonMark #489
  if (urlCandidate === rawUrl) {
    // No <> found, no spaces should be allowed
    if (/\s/.test(rawUrl)) {
      win.webContents.send('mt::show-notification', {
        title: 'Links cannot contain spaces',
        type: 'error',
        message:
          'Either URI encode: <code>My%20Link.md</code> <br> or wrap it in brackets: <br> <code><./My Link.md></code>. <br> See CommonMark #488 for details.'
      })
      return
    }
  }

  if (URL_REG.test(urlCandidate)) {
    // F1(A-11)：URL_REG 只放行 http(s)（见 main/config.ts），这里再过一遍主进程
    // 的 scheme 白名单，避免以后有人放宽 URL_REG 时把这条路也一起放开。
    if (isAllowedExternalUrl(urlCandidate)) {
      shell.openExternal(urlCandidate)
    }
    return
  } else if (/^[a-z0-9]+:\/\//i.test(urlCandidate)) {
    // Prevent other URLs.
    return
  }

  let pathname = urlCandidate
  if (dirname && !path.isAbsolute(urlCandidate)) {
    pathname = path.join(dirname, urlCandidate)
  }

  if (pathname) {
    // decodeURIComponent() CommonMark #503, allow percent encoded path names to open files. https://github.com/marktext/marktext/issues/57
    pathname = path.normalize(decodeURIComponent(pathname))
    if (isMarkdownFile(pathname) || isHtmlFile(pathname)) {
      const innerWin = BrowserWindow.fromWebContents(e.sender)
      if (innerWin) {
        // 正文里的链接 = 用户要另开一个视图：.html 目标每次点都新建只读标签，
        // 不切到已打开的同类标签（否则当前文档看起来被它顶替）。
        openFileOrFolder(innerWin, pathname, { forceNewHtmlTab: true })
      }
    } else {
      // A link in an untrusted document could point at a co-located script or
      // executable; opening it via the OS shell would run code silently (#3575).
      // F1(A-11)：除扩展名黑名单外再看可执行位——`./deploy` 这类没有扩展名的
      // 可执行文件扩展名拦不住。
      if (isDangerousExecutableFile(pathname) || isExecutableFile(pathname)) {
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning',
          buttons: [t('dialog.cancel'), t('dialog.openAnyway')],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          title: t('dialog.unsafeFileTitle'),
          message: t('dialog.unsafeFileMessage'),
          detail: t('dialog.unsafeFileDetail', { name: path.basename(pathname) })
        })
        if (response !== 1) {
          return
        }
      }
      shell.openPath(pathname)
    }
  }
})

// --- local HTML (side-by-side review) -------------

interface HtmlSaveAsPayload {
  html: string
  title: string
  docPathname: string | null
}

const sanitizeFileStem = (name: string): string =>
  name
    .replace(/[\\/:*?"<>|\n\r\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)

// 重量 HTML 块「另存为 .html」：默认存到文档同目录，文件名取页面标题；写完把写入的
// 内容交给渲染层作为标签打开（文档本身不改，用户可自行把块换成指向该文件的链接）。
ipcMain.handle(
  'mt::html::save-as',
  async (e, payload: HtmlSaveAsPayload): Promise<HtmlFileDocument | null> => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win || !payload || typeof payload.html !== 'string') {
      return null
    }
    const docDir = payload.docPathname ? path.dirname(payload.docPathname) : getPath('documents')
    const stem =
      sanitizeFileStem(payload.title || '') ||
      (payload.docPathname
        ? stripMarkdownExtension(path.basename(payload.docPathname))
        : 'prototype')
    const { filePath, canceled } = await dialog.showSaveDialog(win, {
      title: t('editor.htmlFile.saveAsTitle'),
      defaultPath: path.join(docDir, `${stem}.html`),
      filters: [{ name: 'HTML', extensions: [...HTML_EXTENSIONS] }]
    })
    if (canceled || !filePath) {
      return null
    }
    const target = hasHtmlExtension(filePath) ? filePath : `${filePath}.html`
    try {
      return await saveHtmlFile(target, payload.html)
    } catch (err) {
      log.error('[html-file] save as failed:', err)
      win.webContents.send('mt::show-notification', {
        title: t('editor.htmlFile.saveFailed'),
        type: 'error',
        message: err instanceof Error ? err.message : String(err)
      })
      return null
    }
  }
)

// html 标签「重新载入」/ 粘贴 .html 内嵌：按路径读盘（只放行真实存在的 .html）。
ipcMain.handle('mt::html::read', async (e, pathname: string): Promise<HtmlFileDocument | null> => {
  if (typeof pathname !== 'string' || !isHtmlFile(pathname)) {
    return null
  }
  return readHtmlFileOrNotify(BrowserWindow.fromWebContents(e.sender), pathname)
})

// html 标签「在浏览器打开」：只放行真实存在的 .html。
ipcMain.on('mt::html::open-externally', (_e, pathname: string) => {
  if (typeof pathname !== 'string' || !isHtmlFile(pathname)) {
    return
  }
  shell.openPath(pathname).then((error) => {
    if (error) log.error('[html-file] open externally failed:', error)
  })
})

// --- commands -------------------------------------

// 同目录抽屉「打开其他…」（feat/right-panel-redesign）：可带 defaultPath，
// 让系统打开面板从当前目录开始。只接受绝对路径的字符串，其余忽略。
ipcMain.on('mt::cmd-open-file', (e, options?: { defaultPath?: unknown }) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  const defaultPath =
    options && typeof options.defaultPath === 'string' && path.isAbsolute(options.defaultPath)
      ? options.defaultPath
      : undefined
  openFile(win, defaultPath ? { defaultPath } : undefined)
})

ipcMain.on('mt::cmd-new-editor-window', () => {
  newEditorWindow()
})

ipcMain.on('mt::cmd-open-folder', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  openFolder(win)
})

ipcMain.on('mt::cmd-close-window', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (win) {
    win.close()
  }
})

ipcMain.on('mt::cmd-import-file', (e) => {
  const win = BrowserWindow.fromWebContents(e.sender)
  if (win) {
    importFile(win)
  }
})

// --- menu -------------------------------------

export const exportFile = (win: Win, type: string): void => {
  if (win && win.webContents) {
    win.webContents.send('mt::show-export-dialog', type)
  }
}

export const importFile = async (win: BrowserWindow | null): Promise<void> => {
  if (!win) {
    return
  }
  const existsPandoc = pandoc.exists()

  if (!existsPandoc) {
    noticePandocNotFound(win)
    return
  }

  const { filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [
      {
        name: 'All Files',
        extensions: [...PANDOC_EXTENSIONS]
      }
    ]
  })

  if (filePaths && filePaths[0]) {
    openPandocFile(win.id, filePaths[0])
  }
}

export const printDocument = (win: Win): void => {
  if (win) {
    win.webContents.send('mt::show-export-dialog', 'print')
  }
}

export const openFile = async (
  win: BrowserWindow | null,
  options?: { defaultPath?: string }
): Promise<void> => {
  if (!win) {
    return
  }
  const { filePaths } = await dialog.showOpenDialog(win, {
    ...(options?.defaultPath ? { defaultPath: options.defaultPath } : {}),
    properties: ['openFile', 'multiSelections'],
    filters: [
      {
        name: 'Markdown / HTML',
        extensions: [...MARKDOWN_EXTENSIONS, ...HTML_EXTENSIONS]
      }
    ]
  })

  if (Array.isArray(filePaths) && filePaths.length > 0) {
    ipcMain.emit('app-open-files-by-id', win.id, filePaths)
  }
}

export const openFolder = async (win: BrowserWindow | null): Promise<void> => {
  if (!win) {
    return
  }
  const { filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory']
  })

  if (filePaths && filePaths[0]) {
    openFileOrFolder(win, filePaths[0])
  }
}

export const openFileOrFolder = (
  win: BrowserWindow,
  pathname: string,
  options?: OpenFileOptions
): void => {
  const resolvedPath = normalizeAndResolvePath(pathname)
  if (isFile(resolvedPath)) {
    ipcMain.emit('app-open-file-by-id', win.id, resolvedPath, options)
  } else if (isDirectory(resolvedPath)) {
    ipcMain.emit('app-open-directory-by-id', win.id, resolvedPath)
  } else {
    console.error(`[ERROR] Cannot open unknown file: "${resolvedPath}"`)
  }
}

export const newBlankTab = (win: Win): void => {
  if (win && win.webContents) {
    win.webContents.send('mt::new-untitled-tab')
    showTabBar(win)
  }
}

export const newEditorWindow = (): void => {
  ipcMain.emit('app-create-editor-window')
}

export const closeTab = (win: Win): void => {
  if (win && win.webContents) {
    win.webContents.send('mt::editor-close-tab')
  }
}

export const closeWindow = (win: Win): void => {
  if (win) {
    win.close()
  }
}

export const save = (win: Win): void => {
  if (win && win.webContents) {
    win.webContents.send('mt::editor-ask-file-save')
  }
}

export const saveAs = (win: Win): void => {
  if (win && win.webContents) {
    win.webContents.send('mt::editor-ask-file-save-as')
  }
}

export const exportPDF = (win: Win): void => {
  if (win && win.webContents) {
    exportFile(win, 'pdf')
  }
}

export const autoSave = (menuItem: MenuItem, _browserWindow: BrowserWindow | undefined): void => {
  const { checked } = menuItem
  ipcMain.emit('set-user-preference', { autoSave: checked })
}

export const moveTo = (win: Win): void => {
  if (win && win.webContents) {
    win.webContents.send('mt::editor-move-file')
  }
}

export const rename = (win: Win): void => {
  if (win && win.webContents) {
    win.webContents.send('mt::editor-rename-file')
  }
}

export const clearRecentlyUsed = (): void => {
  ipcMain.emit('menu-clear-recently-used')
}

// --- Commands -------------------------------------------------------------

export const loadFileCommands = (commandManager: CommandManager): void => {
  commandManager.add(COMMANDS.FILE_CLOSE_TAB, closeTab)
  commandManager.add(COMMANDS.FILE_CLOSE_WINDOW, closeWindow)
  commandManager.add(COMMANDS.FILE_EXPORT_FILE, exportFile)
  commandManager.add(COMMANDS.FILE_IMPORT_FILE, importFile)
  commandManager.add(COMMANDS.FILE_MOVE_FILE, moveTo)
  commandManager.add(COMMANDS.FILE_NEW_FILE, newEditorWindow)
  commandManager.add(COMMANDS.FILE_NEW_TAB, newBlankTab)
  commandManager.add(COMMANDS.FILE_OPEN_FILE, openFile)
  commandManager.add(COMMANDS.FILE_OPEN_FOLDER, openFolder)
  commandManager.add(COMMANDS.FILE_PREFERENCES, userSetting)
  commandManager.add(COMMANDS.FILE_PRINT, printDocument)
  commandManager.add(COMMANDS.FILE_QUIT, app.quit)
  commandManager.add(COMMANDS.FILE_RENAME_FILE, rename)
  commandManager.add(COMMANDS.FILE_SAVE, save)
  commandManager.add(COMMANDS.FILE_SAVE_AS, saveAs)
  commandManager.add(COMMANDS.FILE_EXPORT_FILE_PDF, exportPDF)
}

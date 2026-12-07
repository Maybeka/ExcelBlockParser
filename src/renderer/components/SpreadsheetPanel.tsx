import { useRef, useEffect, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { Button, Checkbox, Input, Spin, Tooltip, message, type InputRef } from 'antd'
import { CloseOutlined, CompressOutlined, CopyOutlined, FilterOutlined, LeftOutlined, PushpinOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons'
import { setupUniver } from '../univer/setup'
import type { IWorkbookData } from '@univerjs/core'
import { useUniver } from '../context/UniverContext'
import { DEFAULT_WORKBOOK_DISPLAY_SETTINGS, type CellRange, type ParseDiagnostic, type WorkbookDisplaySettings, type WorkbookLoadSettings } from '../types'
import { convertXlsxToWorkbookData, type ConvertedWorkbookImage, type SheetDisplaySettings, type SheetOutlineGroup, type WorkbookConversionOptions, type ConversionResult } from '../services/xlsx-converter'
import { convertStagedXlsxToWorkbookData } from '../services/xlsxStagedParser'
import { scanXlsxFormulaDependencies } from '../services/xlsxFormulaDependencies'
import { ImageSourceType, LifecycleService } from '@univerjs/core'
import { IRenderManagerService, SHEET_VIEWPORT_KEY } from '@univerjs/engine-render'
import { getBridge } from '../services/bridge'
import { applyWorksheetVisibility } from '../services/worksheetVisibility'
import { visibleCanvasRanges } from '../services/canvasRangeVisibility'
import { findMatchesInSheets, formatCellsAsTsv, type WorkbookSearchMatch } from '../services/readOnlyWorkbookTools'
import { estimateWorkbookCacheBytes, workbookCacheEvictions } from '../services/workbookCachePolicy'
import type { WorkbookLoadRequest } from '../services/workbookRuntime'
import { useI18n } from '../i18n'

interface LockedRangeInfo {
  itemId: string
  range: CellRange
  color: string
  activeSheet?: string | null
}

interface SpreadsheetPanelProps {
  activeWorkbookId: string | null
  activeSheet: string | null
  workbookBrowserMode: boolean
  workbookLoadSettings: WorkbookLoadSettings
  displaySettings: WorkbookDisplaySettings
  onDisplaySettingsChange: (settings: WorkbookDisplaySettings) => void
  activeItemIds: string[]
  activeColumnItemId: string | null
  activeColIndex: number | null
  onSelectionChange: (workbookId: string, range: CellRange | null, activeSheet: string | null) => void
  onActiveSheetChange: (workbookId: string, sheetName: string | null) => void
  loadSignal: number
  requestedWorkbook?: WorkbookLoadRequest | null
  projectLoading: boolean
  loadedWorkbookId: string | null
  openWorkbookIds: string[]
  onFileLoaded: (workbookId: string, fileName: string, filePath: string, sheetNames: string[], sheetTabColors: Record<string, string>, activeSheetName: string | null) => void
  onWorkbookDiagnostics: (workbookId: string, diagnostics: ParseDiagnostic[]) => void
  onLoadedWorkbookChange: (workbookId: string | null) => void
  onStagedSheetRequest: (workbookId: string, sheetName: string) => void
  closeSignal: number
  lockedRanges: LockedRangeInfo[]
  onOpenWorkbook: () => void
  toolbarContainer?: HTMLElement | null
  onSuccessNotice?: (text: string, duration: number) => void
  focusRange?: (sheetName: string | null, range: CellRange) => boolean
}

interface CachedWorkbook {
  unitId: string
  path: string
  sheetNames: string[]
  staged: boolean
  stagedLoadedSheetNames: string[]
  sheetSelections: Record<string, string>
  sheetDisplaySettings: Record<string, SheetDisplaySettings>
  lastUsed: number
  estimatedBytes: number
  hydrated?: HydratedWorkbook
  hydration?: Promise<void>
}

interface HydratedWorkbook {
  unitId: string
  sheetTabColors: Record<string, string>
  sheetSelections: Record<string, string>
  sheetDisplaySettings: Record<string, SheetDisplaySettings>
  diagnostics: ParseDiagnostic[]
  estimatedBytes: number
}

interface SearchMatch extends WorkbookSearchMatch {
  sheetName: string
}

function addStagedSheetPlaceholders(workbookData: IWorkbookData, sheetNames: string[]): void {
  for (const sheetName of sheetNames) {
    if (workbookData.sheets[sheetName]) continue
    workbookData.sheets[sheetName] = {
      id: sheetName,
      name: sheetName,
      rowCount: 200,
      columnCount: 50,
      cellData: {},
    }
  }
  // The staged conversion contains only the active sheet and formula
  // dependencies. Reinsert its placeholders using the original workbook
  // order so loading a later sheet never moves it to the first tab.
  workbookData.sheetOrder = [...sheetNames]
}

export function SpreadsheetPanel({ activeWorkbookId, activeSheet, workbookBrowserMode, workbookLoadSettings, displaySettings, onDisplaySettingsChange, activeItemIds, activeColumnItemId, activeColIndex, onSelectionChange, onActiveSheetChange, loadSignal, requestedWorkbook, projectLoading, loadedWorkbookId, openWorkbookIds, onFileLoaded, onWorkbookDiagnostics, onLoadedWorkbookChange, onStagedSheetRequest, lockedRanges, closeSignal, onOpenWorkbook, toolbarContainer, onSuccessNotice, focusRange }: SpreadsheetPanelProps) {
  const { locale, t } = useI18n()
  const initialLocaleRef = useRef(locale)
  const containerRef = useRef<HTMLDivElement>(null)
  const { univerAPI, setUniverAPI, setSheetNames } = useUniver()
  const univerAPIRef = useRef(univerAPI)
  univerAPIRef.current = univerAPI

  const onSelectionChangeRef = useRef(onSelectionChange)
  const onStagedSheetRequestRef = useRef(onStagedSheetRequest)
  onSelectionChangeRef.current = onSelectionChange
  onStagedSheetRequestRef.current = onStagedSheetRequest
  const onActiveSheetChangeRef = useRef(onActiveSheetChange)
  onActiveSheetChangeRef.current = onActiveSheetChange
  const focusRangeRef = useRef(focusRange)
  focusRangeRef.current = focusRange

  const refreshSheetNames = (targetWorkbook?: any) => {
    const api = univerAPIRef.current
    if (!api) return
    const wb = targetWorkbook ?? api.getActiveWorkbook()
    if (!wb) return
    const sheets: string[] = []
    const facadeSheets = wb.getSheets()
    if (facadeSheets) {
      for (const s of facadeSheets) {
        sheets.push(s.getSheetName())
      }
    }
    setSheetNames(sheets)
  }

  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hasFile, setHasFile] = useState(false)
  const [retrySignal, setRetrySignal] = useState(0)
  const [selection, setSelection] = useState<{ range: CellRange; sheetName: string } | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false)
  const [searchWholeCell, setSearchWholeCell] = useState(false)
  const [searchAllSheets, setSearchAllSheets] = useState(false)
  const [nativeFilterRevision, setNativeFilterRevision] = useState(0)
  const { showOutlines, showFrozenPanes } = displaySettings ?? DEFAULT_WORKBOOK_DISPLAY_SETTINGS
  const displayModesRef = useRef({ showOutlines, showFrozenPanes })
  displayModesRef.current = { showOutlines, showFrozenPanes }
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([])
  const [searchIndex, setSearchIndex] = useState(-1)
  const [searchRan, setSearchRan] = useState(false)
  const searchInputRef = useRef<InputRef>(null)
  const searchPanelRef = useRef<HTMLDivElement>(null)
  const searchPositionRef = useRef({ left: 16, top: 52 })
  const searchDragRef = useRef<{ pointerId: number; x: number; y: number; left: number; top: number } | null>(null)
  const searchPlacedRef = useRef(false)
  const lastSearchKeyRef = useRef('')
  const copySelectionRef = useRef<() => Promise<void>>(async () => {})
  const initializedRef = useRef(false)
  const requestedWorkbookRef = useRef<number | null>(null)
  const handledLoadSignalRef = useRef(0)
  const handledRetrySignalRef = useRef(0)
  const loadVersionRef = useRef(0)
  const selectionDisposableRef = useRef<{ dispose: () => void } | null>(null)
  const commandDisposableRef = useRef<{ dispose: () => void } | null>(null)
  const listenerUnitIdRef = useRef<string | null>(null)
  const renameObserverRef = useRef<MutationObserver | null>(null)
  const highlightDisposablesRef = useRef<Array<{ dispose: () => void }>>([])
  const workbookCacheRef = useRef<Map<string, CachedWorkbook>>(new Map())
  const cacheAccessCounterRef = useRef(0)
  const outlineCollapsedRef = useRef<Map<string, Map<string, boolean>>>(new Map())
  const applyingDisplayModesRef = useRef(false)
  const browserModeRef = useRef(workbookBrowserMode)
  // Project-driven loads are requested before the effect starts reading and
  // converting a workbook. Treat that interval as loading too, so a large
  // project workbook never flashes the generic open-workbook empty state.
  const requestedWorkbookIsCached = Boolean(
    requestedWorkbook
    && workbookCacheRef.current.get(requestedWorkbook.workbookId)?.path === requestedWorkbook.path
    && univerAPIRef.current?.getWorkbook(
      workbookCacheRef.current.get(requestedWorkbook.workbookId)?.hydrated?.unitId
      ?? workbookCacheRef.current.get(requestedWorkbook.workbookId)?.unitId
      ?? '',
    ),
  )
  const projectWorkbookLoading = !error
    && !requestedWorkbookIsCached
    && Boolean(requestedWorkbook && requestedWorkbook.workbookId !== loadedWorkbookId)
  const canvasLoading = loading || projectLoading || projectWorkbookLoading

  const outlineStateFor = (workbookId: string, sheetName: string, group: SheetOutlineGroup): boolean => {
    let workbookStates = outlineCollapsedRef.current.get(workbookId)
    if (!workbookStates) {
      workbookStates = new Map()
      outlineCollapsedRef.current.set(workbookId, workbookStates)
    }
    const key = `${sheetName}:${group.id}`
    if (!workbookStates.has(key)) workbookStates.set(key, group.initialCollapsed)
    return workbookStates.get(key) ?? group.initialCollapsed
  }

  const nativeFilterHiddenRowsFor = (sheet: any): number[] => {
    try {
      return sheet.getFilter?.()?.getFilteredOutRows?.() ?? []
    } catch {
      return []
    }
  }

  const touchCachedWorkbook = (cached: CachedWorkbook) => {
    cached.lastUsed = ++cacheAccessCounterRef.current
  }

  const disposeCachedWorkbook = (cached: CachedWorkbook) => {
    const api = univerAPIRef.current
    if (!api) return
    if (listenerUnitIdRef.current === cached.unitId || listenerUnitIdRef.current === cached.hydrated?.unitId) {
      // Disposing the current unit emits selection events with no current workbook.
      selectionDisposableRef.current?.dispose()
      commandDisposableRef.current?.dispose()
      selectionDisposableRef.current = null
      commandDisposableRef.current = null
      listenerUnitIdRef.current = null
    }
    api.disposeUnit(cached.unitId)
    if (cached.hydrated?.unitId && cached.hydrated.unitId !== cached.unitId) api.disposeUnit(cached.hydrated.unitId)
  }

  const releaseExcessCachedWorkbooks = (activeId: string) => {
    const api = univerAPIRef.current
    if (!api) return
    const evictions = workbookCacheEvictions(
      [...workbookCacheRef.current].map(([id, cached]) => ({ id, lastUsed: cached.lastUsed, estimatedBytes: cached.estimatedBytes })),
      activeId,
    )
    for (const workbookId of evictions) {
      const cached = workbookCacheRef.current.get(workbookId)
      if (!cached) continue
      disposeCachedWorkbook(cached)
      workbookCacheRef.current.delete(workbookId)
      outlineCollapsedRef.current.delete(workbookId)
    }
  }

  const applyDisplayModes = (
    workbook: any,
    settings: Record<string, SheetDisplaySettings>,
    workbookId: string,
    sheetName?: string | null,
  ) => {
    const api = univerAPIRef.current
    if (!api) return
    const displayModes = displayModesRef.current
    const activeSheet = workbook.getActiveSheet()
    const activeSheetName = activeSheet?.getSheetName() ?? null
    const activeSelection = activeSheet?.getSelection?.()?.getActiveRange?.()?.getA1Notation?.() ?? null
    let mutatedDisplayState = false
    // Univer treats row/column visibility as an edit command. Temporarily allow
    // those internal view mutations, then immediately restore our read-only
    // browser contract before returning control to the user.
    applyingDisplayModesRef.current = true
    workbook.setEditable(true)
    try {
      const targetSettings: Array<[string, SheetDisplaySettings]> = sheetName
        ? settings[sheetName] ? [[sheetName, settings[sheetName]]] : []
        : Object.entries(settings)
      for (const [targetSheetName, sheetSettings] of targetSettings) {
        const sheet = workbook.getSheetByName(targetSheetName)
        if (!sheet) continue
        try {
          if (sheetSettings.freeze) {
            if (displayModes.showFrozenPanes) sheet.setFreeze(sheetSettings.freeze)
            else sheet.cancelFreeze()
            mutatedDisplayState = true
          }

          mutatedDisplayState = applyOutlineGroups(
            api,
            workbook.getId(),
            sheet,
            sheetSettings,
            displayModes.showOutlines,
            workbookId,
            targetSheetName,
            outlineStateFor,
            nativeFilterHiddenRowsFor(sheet),
          ) || mutatedDisplayState
        } catch (error) {
          console.error('[SpreadsheetPanel] Unable to apply workbook display modes:', error)
        }
      }
    } finally {
      workbook.setEditable(false)
      applyingDisplayModesRef.current = false
    }
    if (mutatedDisplayState && activeSheetName && activeSelection && workbook.getActiveSheet()?.getSheetName() === activeSheetName) {
      try { activeSheet?.setActiveSelection(activeSheet.getRange(activeSelection)) } catch { /* an invalid or hidden range cannot be restored */ }
    }
  }

  const copySelection = async () => {
    const api = univerAPIRef.current
    const workbook = api?.getActiveWorkbook()
    const sheet = selection?.sheetName ? workbook?.getSheetByName(selection.sheetName) : workbook?.getActiveSheet()
    if (!sheet || !selection) return
    try {
      const range = sheet.getRange(selection.range.a1Notation)
      const text = formatCellsAsTsv(range.getDisplayValues?.() ?? range.getValues())
      await copyText(text)
      onSuccessNotice?.(t('workbook.copySuccess'), 1000)
    } catch {
      message.error(t('workbook.copyFailed'))
    }
  }
  copySelectionRef.current = copySelection

  const searchKey = () => [searchQuery.trim(), searchCaseSensitive, searchWholeCell, searchAllSheets].join('|')

  const focusSearchMatch = (matches: SearchMatch[], index: number) => {
    const match = matches[index]
    const workbook = univerAPIRef.current?.getActiveWorkbook()
    if (!match || !workbook) return
    const sheet = workbook.getSheetByName(match.sheetName)
    if (!sheet) return
    if (loadedWorkbookId) onActiveSheetChangeRef.current(loadedWorkbookId, match.sheetName)
    focusRangeRef.current?.(match.sheetName, match.range)
    const range = sheet.getRange(match.range.a1Notation)
    sheet.setActiveSelection?.(range)
    range.activate?.()
    setSearchIndex(index)
  }

  const runSearch = () => {
    const workbook = univerAPIRef.current?.getActiveWorkbook()
    const query = searchQuery.trim()
    if (!workbook || !query) {
      setSearchMatches([])
      setSearchIndex(-1)
      setSearchRan(false)
      lastSearchKeyRef.current = ''
      return
    }
    const sheets = (searchAllSheets ? workbook.getSheets() : [workbook.getActiveSheet()]).flatMap(sheet => {
      if (!sheet) return []
      // getMaxRows/getMaxColumns describe the full grid, not populated cells.
      // Reading that grid can allocate millions of empty values for a small
      // workbook, so search only the sheet's actual data range.
      const dataRange = sheet.getDataRange()
      const values = dataRange.getDisplayValues?.() ?? dataRange.getValues()
      return [{ name: sheet.getSheetName(), values }]
    })
    const matches = findMatchesInSheets(sheets, query, { caseSensitive: searchCaseSensitive, wholeCell: searchWholeCell })
    setSearchMatches(matches)
    setSearchRan(true)
    lastSearchKeyRef.current = searchKey()
    if (matches.length) focusSearchMatch(matches, 0)
    else setSearchIndex(-1)
  }

  const runOrAdvanceSearch = () => {
    if (searchMatches.length && lastSearchKeyRef.current === searchKey()) {
      focusSearchMatch(searchMatches, (searchIndex + 1) % searchMatches.length)
      return
    }
    runSearch()
  }

  const applySearchPosition = (left: number, top: number) => {
    const panel = searchPanelRef.current
    const next = clampFloatingPanelPosition(
      { left, top },
      { width: panel?.offsetWidth || 220, height: panel?.offsetHeight || 42 },
      { width: window.innerWidth, height: window.innerHeight },
    )
    searchPositionRef.current = next
    if (panel) {
      panel.style.left = `${next.left}px`
      panel.style.top = `${next.top}px`
    }
  }

  const beginSearchDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const panel = searchPanelRef.current
    if (!panel) return
    event.preventDefault()
    const rect = panel.getBoundingClientRect()
    searchDragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const moveSearchPanel = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = searchDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    applySearchPosition(drag.left + event.clientX - drag.x, drag.top + event.clientY - drag.y)
  }

  const endSearchDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (searchDragRef.current?.pointerId !== event.pointerId) return
    searchDragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }

  useEffect(() => {
    const onResize = () => {
      const current = searchPositionRef.current
      applySearchPosition(current.left, current.top)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const openWorkbookSearch = () => {
    setSearchOpen(true)
    window.setTimeout(() => searchInputRef.current?.focus({ preventScroll: true }), 0)
  }

  const toggleNativeFilter = () => {
    const workbook = univerAPIRef.current?.getActiveWorkbook()
    const sheet = activeSheet ? workbook?.getSheetByName(activeSheet) : workbook?.getActiveSheet()
    if (!workbook || !sheet) return
    workbook.setEditable(true)
    try {
      const filter = sheet.getFilter?.()
      if (filter) filter.remove()
      else if (selection?.sheetName === sheet.getSheetName() && selection.range.endRow > selection.range.startRow) {
        sheet.getRange(selection.range.a1Notation).createFilter?.()
      }
    } finally {
      workbook.setEditable(false)
      setNativeFilterRevision(current => current + 1)
    }
  }

  const hasNativeFilter = () => {
    const workbook = univerAPIRef.current?.getActiveWorkbook()
    const sheet = activeSheet ? workbook?.getSheetByName(activeSheet) : workbook?.getActiveSheet()
    return Boolean(sheet?.getFilter?.())
  }

  const canCreateNativeFilter = () => {
    const workbook = univerAPIRef.current?.getActiveWorkbook()
    const sheet = activeSheet ? workbook?.getSheetByName(activeSheet) : workbook?.getActiveSheet()
    return Boolean(
      sheet
      && selection?.sheetName === sheet.getSheetName()
      && selection.range.endRow > selection.range.startRow,
    )
  }

  useEffect(() => {
    const wasInBrowserMode = browserModeRef.current
    browserModeRef.current = workbookBrowserMode
    if (!wasInBrowserMode || workbookBrowserMode) return
    const workbook = univerAPIRef.current?.getActiveWorkbook()
    if (!workbook) return
    workbook.setEditable(true)
    try {
      for (const sheet of workbook.getSheets()) sheet.getFilter?.()?.remove()
    } finally {
      workbook.setEditable(false)
      setNativeFilterRevision(current => current + 1)
    }
  }, [workbookBrowserMode])

  useEffect(() => {
    if (!searchOpen) return
    if (!searchPlacedRef.current) {
      searchPlacedRef.current = true
      const origin = containerRef.current?.closest('.workspace-canvas')?.getBoundingClientRect()
      applySearchPosition((origin?.left ?? 16) + 16, (origin?.top ?? 42) + 12)
    }
    const timer = window.setTimeout(() => searchInputRef.current?.focus({ preventScroll: true }), 0)
    return () => window.clearTimeout(timer)
  }, [searchOpen])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!hasFile) return
      const target = event.target as HTMLElement | null
      if (target?.closest('[role="dialog"], .ant-modal, .ant-drawer')) return
      if (event.key === 'Escape' && searchOpen) {
        event.preventDefault()
        setSearchOpen(false)
        return
      }
      if ((!event.metaKey && !event.ctrlKey) || event.altKey) return
      const key = event.key.toLowerCase()
      if (key === 'f') {
        event.preventDefault()
        openWorkbookSearch()
        return
      }
      if (target?.closest('input, textarea')) return
      if (key === 'c' && selection) {
        event.preventDefault()
        void copySelectionRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [hasFile, searchOpen, selection])

  useEffect(() => {
    highlightDisposablesRef.current.forEach(d => { try { d.dispose() } catch { /* ignore */ } })
    highlightDisposablesRef.current = []

    const api = univerAPIRef.current
    if (!api || !hasFile || !lockedRanges.length) return

    const workbook = api.getActiveWorkbook()
    if (!workbook) return

    for (const lr of visibleCanvasRanges(lockedRanges, activeItemIds, activeSheet)) {
      const sheet = activeSheet ? workbook.getSheetByName(activeSheet) : workbook.getActiveSheet()
      if (!sheet) continue

      try {
        const frange = sheet.getRange(lr.range.a1Notation)
        const disposable = sheet.highlightRanges([frange], {
          stroke: lr.color,
          strokeWidth: 3,
          fill: 'rgba(22, 119, 255, 0.06)',
        })
        if (disposable) highlightDisposablesRef.current.push(disposable)
      } catch { /* ignore */ }
    }

    return () => {
      highlightDisposablesRef.current.forEach(d => { try { d.dispose() } catch { /* ignore */ } })
      highlightDisposablesRef.current = []
    }
  }, [activeSheet, lockedRanges, activeItemIds, hasFile, loadedWorkbookId])

  const colHighlightRef = useRef<{ dispose: () => void } | null>(null)

  useEffect(() => {
    colHighlightRef.current?.dispose()
    colHighlightRef.current = null

    if (activeColIndex == null || !hasFile || !activeColumnItemId) return

    const api = univerAPIRef.current
    if (!api) return
    const workbook = api.getActiveWorkbook()
    if (!workbook) return

    const item = [...lockedRanges].reverse().find(range => range.itemId === activeColumnItemId)
    if (!item) return
    if (item.activeSheet && item.activeSheet !== activeSheet) return

    const sheet = activeSheet ? workbook.getSheetByName(activeSheet) : workbook.getActiveSheet()
    if (!sheet) return

    try {
      const col = activeColIndex
      const r1 = item.range.startRow + 1
      const r2 = item.range.endRow + 1
      const a1 = `${colToA1(col)}${r1}:${colToA1(col)}${r2}`
      const frange = sheet.getRange(a1)
      colHighlightRef.current = sheet.highlightRanges([frange], {
        stroke: '#fa8c16',
        strokeWidth: 2,
        fill: 'rgba(250, 140, 22, 0.04)',
      })
    } catch { /* ignore */ }

    return () => {
      colHighlightRef.current?.dispose()
      colHighlightRef.current = null
    }
  }, [activeColIndex, activeColumnItemId, activeSheet, hasFile, lockedRanges])

  useEffect(() => {
    const api = univerAPIRef.current
    if (!api || !activeWorkbookId || loadedWorkbookId !== activeWorkbookId) return
    const cached = workbookCacheRef.current.get(activeWorkbookId)
    const workbook = cached ? api.getWorkbook(cached.unitId) : null
    if (workbook && cached) {
      applyDisplayModes(workbook, cached.sheetDisplaySettings, activeWorkbookId, activeSheet ?? workbook.getActiveSheet()?.getSheetName())
    }
  }, [activeWorkbookId, activeSheet, loadedWorkbookId, showOutlines, showFrozenPanes, nativeFilterRevision])

  useEffect(() => {
    if (!window.navigator.webdriver) return

    // Native smoke tests need to verify the facade's actual visibility state,
    // rather than merely asserting that the outline control changed its icon.
    ;(window as Window & {
      __excelBlockParserOutlineState?: () => Record<string, boolean>
      __excelBlockParserImageState?: () => Record<string, Array<{ id: string; source: string }>>
      __excelBlockParserStagedCacheState?: () => Record<string, { staged: boolean; hydrated: boolean; hydrating: boolean }>
    }).__excelBlockParserOutlineState = () => {
      const api = univerAPIRef.current
      const workbook = api?.getActiveWorkbook()
      if (!api || !workbook) return {}
      const cached = [...workbookCacheRef.current.values()].find(item => item.unitId === workbook.getId())
      const sheet = workbook.getActiveSheet()
      const settings = cached?.sheetDisplaySettings[sheet?.getSheetName() ?? '']
      if (!sheet || !settings) return {}
      const rawSheet = sheet.getSheet()
      const state: Record<string, boolean> = {}
      for (const index of settings.sourceHiddenRows) state[`row:${index}`] = rawSheet.getRowManager().getRow(index)?.hd === 1
      for (const index of settings.sourceHiddenColumns) state[`column:${index}`] = rawSheet.getColumnManager().getColumn(index)?.hd === 1
      for (const group of settings.outlineGroups) {
        for (let index = group.start; index <= group.end; index += 1) {
          const hidden = group.axis === 'row'
            ? rawSheet.getRowManager().getRow(index)?.hd === 1
            : rawSheet.getColumnManager().getColumn(index)?.hd === 1
          state[`${group.axis}:${index}`] = Boolean(hidden)
        }
      }
      return state
    }
    ;(window as Window & {
      __excelBlockParserImageState?: () => Record<string, Array<{ id: string; source: string }>>
    }).__excelBlockParserImageState = () => {
      const workbook = univerAPIRef.current?.getActiveWorkbook()
      if (!workbook) return {}
      return Object.fromEntries(workbook.getSheets().map((sheet: any) => [
        sheet.getSheetName(),
        sheet.getImages().map((image: any) => ({ id: image.getId(), source: image.toBuilder().getSource() })),
      ]))
    }
    ;(window as Window & {
      __excelBlockParserStagedCacheState?: () => Record<string, { staged: boolean; hydrated: boolean; hydrating: boolean }>
    }).__excelBlockParserStagedCacheState = () => Object.fromEntries(
      [...workbookCacheRef.current.entries()].map(([workbookId, cached]) => [workbookId, {
        staged: cached.staged,
        hydrated: Boolean(cached.hydrated),
        hydrating: Boolean(cached.hydration),
      }]),
    )
    ;(window as Window & {
      __excelBlockParserSelectionState?: () => { sheetName: string; a1Notation: string | null; range: unknown } | null
    }).__excelBlockParserSelectionState = () => {
      const sheet = univerAPIRef.current?.getActiveWorkbook()?.getActiveSheet()
      if (!sheet) return null
      const selection = sheet.getSelection()
      return {
        sheetName: sheet.getSheetName(),
        a1Notation: selection?.getActiveRange()?.getA1Notation() ?? null,
        range: selection?.getActiveRange()?.getRange() ?? null,
      }
    }
    ;(window as Window & {
      __excelBlockParserScrollToCell?: (sheetName: string, row: number, column: number) => boolean
    }).__excelBlockParserScrollToCell = (sheetName, row, column) => {
      const sheet = univerAPIRef.current?.getActiveWorkbook()?.getSheetByName(sheetName)
      if (!sheet) return false
      sheet.scrollToCell(Math.max(0, row), Math.max(0, column))
      return true
    }
    return () => {
      delete (window as Window & { __excelBlockParserOutlineState?: () => Record<string, boolean> }).__excelBlockParserOutlineState
      delete (window as Window & { __excelBlockParserImageState?: () => Record<string, Array<{ id: string; source: string }>> }).__excelBlockParserImageState
      delete (window as Window & { __excelBlockParserStagedCacheState?: () => Record<string, { staged: boolean; hydrated: boolean; hydrating: boolean }> }).__excelBlockParserStagedCacheState
      delete (window as Window & { __excelBlockParserSelectionState?: () => { sheetName: string; a1Notation: string | null; range: unknown } | null }).__excelBlockParserSelectionState
      delete (window as Window & { __excelBlockParserScrollToCell?: (sheetName: string, row: number, column: number) => boolean }).__excelBlockParserScrollToCell
    }
  }, [])

  const tryAttachListener = (targetWorkbook: any, sourceWorkbookId: string) => {
    try {
      selectionDisposableRef.current?.dispose()
      commandDisposableRef.current?.dispose()
      selectionDisposableRef.current = null
      commandDisposableRef.current = null
      listenerUnitIdRef.current = null
      const api = univerAPIRef.current
      if (!api) return

      const workbook = targetWorkbook ?? api.getActiveWorkbook()
      if (!workbook) return

      const disposable = workbook.onSelectionChange((selections: any[]) => {
        const currentSheet = workbook.getActiveSheet()
        const sheetName = currentSheet?.getSheetName() ?? null

        if (!selections.length || !currentSheet) {
          setSelection(null)
          onSelectionChangeRef.current(sourceWorkbookId, null, sheetName)
          return
        }
        const sel = selections[0]
        const range: CellRange = {
          startRow: sel.startRow,
          startCol: sel.startColumn,
          endRow: sel.endRow,
          endCol: sel.endColumn,
          a1Notation: `${colToA1(sel.startColumn)}${sel.startRow + 1}:${colToA1(sel.endColumn)}${sel.endRow + 1}`,
        }
        setSelection({ range, sheetName: sheetName ?? '' })
        // Univer emits a transient whole-row/whole-column selection while a
        // cached workbook becomes current. That is an engine default, not a
        // user position, and must never replace the saved active cell.
        if (sheetName && sel.startRow === sel.endRow && sel.startColumn === sel.endColumn) {
          const cached = workbookCacheRef.current.get(sourceWorkbookId)
          if (cached) cached.sheetSelections[sheetName] = `${colToA1(sel.startColumn)}${sel.startRow + 1}`
        }
        onSelectionChangeRef.current(sourceWorkbookId, range, sheetName)
      })

      selectionDisposableRef.current = disposable
      listenerUnitIdRef.current = workbook.getId()

      commandDisposableRef.current = workbook.onCommandExecuted((command: any) => {
        const commandId = (command as any)?.id?.toLowerCase() || ''
        const params = (command as any)?.params
        const outlineGroupId = params?.__excelBlockParserOutlineGroupId as string | undefined
        const visibilityChange = commandId.includes('set-specific-rows-visible') || commandId.includes('set-row-visible')
          ? { axis: 'row' as const, collapsed: false }
          : commandId.includes('set-col-visible-on-cols') || commandId.includes('set-col-visible')
            ? { axis: 'column' as const, collapsed: false }
            : commandId.includes('set-rows-hidden') || commandId.includes('set-row-hidden')
              ? { axis: 'row' as const, collapsed: true }
              : commandId.includes('set-col-hidden')
                ? { axis: 'column' as const, collapsed: true }
                : null
        const axis = visibilityChange?.axis ?? null
        if (axis && outlineGroupId && !applyingDisplayModesRef.current) {
          const sheet = params?.subUnitId ? workbook.getSheetBySheetId(params.subUnitId) : workbook.getActiveSheet()
          const sheetName = sheet?.getSheetName()
          const cached = workbookCacheRef.current.get(sourceWorkbookId)
          const ranges = Array.isArray(params?.ranges) ? params.ranges : []
          const groups = sheetName ? cached?.sheetDisplaySettings[sheetName]?.outlineGroups ?? [] : []
          for (const group of groups) {
            if (group.axis !== axis) continue
            if (outlineGroupId && group.id !== outlineGroupId) continue
            const overlaps = ranges.some((range: any) => axis === 'row'
              ? rangesOverlap(group.start, group.end, range.startRow, range.endRow)
              : rangesOverlap(group.start, group.end, range.startColumn, range.endColumn))
            if (!overlaps) continue
            outlineStateFor(sourceWorkbookId, sheetName!, group)
            outlineCollapsedRef.current.get(sourceWorkbookId)?.set(`${sheetName}:${group.id}`, visibilityChange!.collapsed)
          }
          // The native outline mutation already revealed or hid its own group.
          // Re-apply only protected hidden indexes so it cannot reveal source
          // hidden rows, an active filter, or a collapsed nested group.
          if (sheet && sheetName && cached?.sheetDisplaySettings[sheetName]) {
            const sheetSettings = cached.sheetDisplaySettings[sheetName]
            window.setTimeout(() => {
              const api = univerAPIRef.current
              if (!api || workbookCacheRef.current.get(sourceWorkbookId)?.unitId !== workbook.getId()) return
              applyingDisplayModesRef.current = true
              workbook.setEditable(true)
              try {
                const groupsForAxis = sheetSettings.outlineGroups.filter(group => group.axis === axis)
                const outlineIndexes = new Set(groupsForAxis.flatMap(group =>
                  Array.from({ length: group.end - group.start + 1 }, (_, offset) => group.start + offset),
                ))
                const sourceHidden = axis === 'row' ? sheetSettings.sourceHiddenRows : sheetSettings.sourceHiddenColumns
                const protectedIndexes = new Set<number>(sourceHidden.filter(index =>
                  !outlineIndexes.has(index),
                ))
                if (axis === 'row') nativeFilterHiddenRowsFor(sheet).forEach(row => protectedIndexes.add(row))
                if (displayModesRef.current.showOutlines) {
                  for (const group of sheetSettings.outlineGroups) {
                    if (group.axis !== axis || !outlineStateFor(sourceWorkbookId, sheetName, group)) continue
                    for (let index = group.start; index <= group.end; index += 1) protectedIndexes.add(index)
                  }
                }
                for (const [start, count] of contiguousRanges([...protectedIndexes])) {
                  applyWorksheetVisibility(api, workbook.getId(), sheet, axis, start, count, false)
                }
              } finally {
                workbook.setEditable(false)
                applyingDisplayModesRef.current = false
              }
            }, 0)
          }
        }
        if (commandId.includes('filter') && !applyingDisplayModesRef.current) {
          setNativeFilterRevision(current => current + 1)
        }
        if (commandId.includes('set-worksheet-active') || commandId.includes('set-worksheet-activate')) {
          const sheetName = workbook.getActiveSheet()?.getSheetName() ?? null
          const cached = workbookCacheRef.current.get(sourceWorkbookId)
          if (sheetName && cached?.staged && !cached.stagedLoadedSheetNames.includes(sheetName)) {
            window.setTimeout(() => onStagedSheetRequestRef.current(sourceWorkbookId, sheetName), 0)
          }
          const savedSelection = sheetName ? cached?.sheetSelections[sheetName] : null
          if (workbookLoadSettings.restoreExcelActiveCell && sheetName && savedSelection) {
            window.requestAnimationFrame(() => {
              if (workbook.getActiveSheet()?.getSheetName() !== sheetName) return
              try {
                const cell = parseExcelActiveCell(savedSelection)
                workbook.getActiveSheet()?.setActiveSelection(workbook.getActiveSheet().getRange(cell.row, cell.column))
              } catch { /* malformed Excel selection metadata is non-fatal */ }
            })
          }
          onActiveSheetChangeRef.current(sourceWorkbookId, sheetName)
        }
        if (commandId.includes('sheet') || commandId.includes('worksheet')) {
          setTimeout(() => refreshSheetNames(workbook), 50)
        }
      })

      setTimeout(() => refreshSheetNames(workbook), 50)
    } catch { /* selection listener setup failed, non-fatal */ }
  }

  useEffect(() => {
    if (initializedRef.current) return
    if (!containerRef.current) {
      setError(t('workbook.containerUnavailable'))
      return
    }
    let allowNativeCanvasViewAction: (() => void) | null = null

    try {
      initializedRef.current = true

      const { univerAPI: api, univer } = setupUniver(containerRef.current, initialLocaleRef.current)

      if (window.navigator.webdriver) {
        const shapes = (axis: 'row' | 'column') => {
          const workbook = univerAPIRef.current?.getActiveWorkbook()
          const scene = workbook && univer.__getInjector().get(IRenderManagerService).getRenderById(workbook.getId())?.scene
          return (scene?.getAllObjects() ?? []).filter((shape: any) => shape._outlineToggle && shape._unhideType === (axis === 'row' ? 0 : 1))
            .sort((a: any, b: any) => axis === 'row' ? a.left - b.left || a.top - b.top : a.top - b.top || a.left - b.left)
        }
        const target = window as Window & {
          __excelBlockParserOutlineControls?: (axis: 'row' | 'column') => unknown[]
          __excelBlockParserActivateOutlineControl?: (axis: 'row' | 'column', index: number) => boolean
          __excelBlockParserDrawingRenderState?: () => unknown
        }
        target.__excelBlockParserDrawingRenderState = () => {
          const workbook = univerAPIRef.current?.getActiveWorkbook()
          const scene = workbook && univer.__getInjector().get(IRenderManagerService).getRenderById(workbook.getId())?.scene
          const viewport = scene?.getViewport(SHEET_VIEWPORT_KEY.VIEW_MAIN)
          return {
            stage: univer.__getInjector().get(LifecycleService).stage,
            sheet: workbook?.getActiveSheet()?.getSheetName(),
            scrollX: viewport?.viewportScrollX ?? 0,
            scrollY: viewport?.viewportScrollY ?? 0,
            images: (scene?.getAllObjects() ?? []).filter((shape: any) => shape.classType === 'Image').map((shape: any) => ({
              key: shape.oKey, left: shape.left, top: shape.top, width: shape.width, height: shape.height,
              visible: shape.visible, complete: shape.getNative()?.complete,
              naturalWidth: shape.getNative()?.naturalWidth,
            })),
          }
        }
        target.__excelBlockParserOutlineControls = axis => shapes(axis).map((shape: any) => ({ left: shape.left, top: shape.top, collapsed: shape._collapsed }))
        target.__excelBlockParserActivateOutlineControl = (axis, index) => {
          const shape = shapes(axis)[index]
          if (!shape) return false
          // Use the actual native control subscription, not a replacement command.
          shape.onPointerDown$.emitEvent({} as any)
          return true
        }
      }

      // Univer's header-unhide shapes invoke their command during pointer down,
      // after its permission controller has already been installed. Briefly
      // enable the workbook for that canvas interaction, then restore the
      // browser's read-only state. The command guard below still rejects edits.
      allowNativeCanvasViewAction = () => {
        const workbook = univerAPIRef.current?.getActiveWorkbook()
        if (!workbook) return
        workbook.setEditable(true)
        window.setTimeout(() => workbook.setEditable(false), 0)
      }
      containerRef.current.addEventListener('pointerdown', allowNativeCanvasViewAction, true)

      api.addEvent(api.Event.BeforeCommandExecute, (event) => {
        const eid = event.id.toLowerCase()
        // Workbook hydration uses this Univer command to restore embedded
        // images. It is not an end-user insert operation and must pass the
        // read-only command guard below.
        if (eid === 'sheet.command.insert-sheet-image') return
        // Filters are view-only in this application. Univer still expresses
        // their setup and row visibility updates as workbook commands.
        if (eid.includes('filter')) {
          const target = (event as any).params?.unitId
            ? univerAPIRef.current?.getWorkbook((event as any).params.unitId)
            : univerAPIRef.current?.getActiveWorkbook()
          target?.setEditable(true)
          window.setTimeout(() => target?.setEditable(false), 0)
          return
        }
        // Univer's native hidden-range marker executes one of these commands.
        // Permit only that view operation while keeping all workbook edits blocked.
        if (eid.includes('set-specific-rows-visible') || eid.includes('set-row-visible') ||
            eid.includes('set-col-visible-on-cols') || eid.includes('set-col-visible') ||
            eid.includes('set-rows-hidden') || eid.includes('set-row-hidden') || eid.includes('set-col-hidden')) {
          const target = (event as any).params?.unitId
            ? univerAPIRef.current?.getWorkbook((event as any).params.unitId)
            : univerAPIRef.current?.getActiveWorkbook()
          target?.setEditable(true)
          window.setTimeout(() => target?.setEditable(false), 0)
          return
        }
        if (eid.includes('edit') || eid.includes('clear') || eid.includes('delete') ||
            eid.includes('paste') || eid.includes('set-range') || eid.includes('setcell') ||
            eid.includes('fill') || eid.includes('drag') || eid.includes('resize') ||
            eid.includes('insert') || eid.includes('auto-fill')) {
          event.cancel = true
        }
      })

      univerAPIRef.current = api
      setUniverAPI(api)

      // Prevent sheet name double-click rename: the SlideTabBar uses internal
      // click-timing (not native dblclick), so we watch for contentEditable
      // being set on the tab name span and immediately revert it
      const renameObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === 'attributes' && m.attributeName === 'contenteditable') {
            const el = m.target as HTMLElement
            if (el.closest('[data-u-comp="slide-tab-item"]') && el.getAttribute('contenteditable') === 'true') {
              requestAnimationFrame(() => {
                el.removeAttribute('contenteditable')
                el.blur()
              })
            }
          }
        }
      })
      renameObserver.observe(containerRef.current!, {
        attributes: true,
        attributeFilter: ['contenteditable'],
        subtree: true,
      })
      renameObserverRef.current = renameObserver

      // Read-only permissions on workbook loaded
      api.addEvent(api.Event.LifeCycleChanged, ({ stage }: any) => {
        if (stage === api.Enum?.LifecycleStages?.Rendered) {
          setTimeout(() => {
            const wb = univerAPIRef.current?.getActiveWorkbook()
            if (wb) {
              wb.getWorkbookPermission().setReadOnly().catch(() => {})
              wb.getWorkbookPermission().setPermissionDialogVisible(false)
            }
          }, 0)
        }
      })

      setTimeout(() => refreshSheetNames(), 100)
    } catch (err) {
      setError(t('workbook.initFailed', { message: String(err) }))
    }

    return () => {
      delete (window as Window & { __excelBlockParserOutlineControls?: unknown }).__excelBlockParserOutlineControls
      delete (window as Window & { __excelBlockParserActivateOutlineControl?: unknown }).__excelBlockParserActivateOutlineControl
      delete (window as Window & { __excelBlockParserDrawingRenderState?: unknown }).__excelBlockParserDrawingRenderState
      if (allowNativeCanvasViewAction) containerRef.current?.removeEventListener('pointerdown', allowNativeCanvasViewAction, true)
      selectionDisposableRef.current?.dispose()
      commandDisposableRef.current?.dispose()
      renameObserverRef.current?.disconnect()
      try { univerAPIRef.current?.dispose() } catch { /* teardown */ }
      initializedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (closeSignal === 0) return
    loadVersionRef.current += 1
    setLoading(false)
    const api = univerAPIRef.current
    if (!api) return
    for (const cached of workbookCacheRef.current.values()) disposeCachedWorkbook(cached)
    workbookCacheRef.current.clear()
    outlineCollapsedRef.current.clear()
    setHasFile(false)
    setSelection(null)
    setSearchOpen(false)
    setSearchMatches([])
    setSearchIndex(-1)
    setSearchRan(false)
    setNativeFilterRevision(0)
    searchPlacedRef.current = false
    setSheetNames([])
    onLoadedWorkbookChange(null)
    setError(null)
  }, [closeSignal, setSheetNames])

  useEffect(() => {
    const externalRequest = requestedWorkbook && requestedWorkbook.requestId !== requestedWorkbookRef.current
    const pickerRequest = loadSignal !== 0 && loadSignal !== handledLoadSignalRef.current
    const retryRequest = retrySignal !== 0 && retrySignal !== handledRetrySignalRef.current
    if (!externalRequest && !pickerRequest && !retryRequest) return

    const doLoad = async (sourceWorkbookId?: string, requestedPath?: string, requestedSheetName?: string | null, forceRefresh = false) => {
      const loadVersion = ++loadVersionRef.current
      const loadStartedAt = performance.now()
      let performanceStage = 'preparing'
      let performanceFileName = requestedPath?.split(/[/\\]/).pop() ?? 'workbook.xlsx'
      let deferLoadingCompletion = false
      try {
        const bridge = getBridge()
        let filePath = requestedPath
        if (!filePath) {
          const openResult = await bridge.openXlsx()
          if (openResult.status === 'cancelled') return
          if (openResult.status === 'error') throw new Error(openResult.error.message)
          filePath = openResult.value
        }
        if (!filePath || !sourceWorkbookId) return

        const api = univerAPIRef.current
        if (!api) throw new Error(t('workbook.univerUnavailable'))
        const cached = workbookCacheRef.current.get(sourceWorkbookId)
        if (!forceRefresh && cached?.path === filePath) {
          const hydrated = cached.hydrated
          const cachedWorkbook = api.getWorkbook(hydrated?.unitId ?? cached.unitId)
          if (cachedWorkbook) {
            const targetSheetName = requestedSheetName ?? cachedWorkbook.getActiveSheet()?.getSheetName() ?? null
            const targetSheet = targetSheetName ? cachedWorkbook.getSheetByName(targetSheetName) : null
            if (cached.staged && !hydrated && targetSheetName && !cached.stagedLoadedSheetNames.includes(targetSheetName)) {
              if (cached.hydration) {
                // The full workbook is already preparing in the background.
                // Keep the placeholder covered and promote that complete cache
                // instead of rebuilding a separate staged package for this tab.
                deferLoadingCompletion = true
                setLoading(true)
                const stagedUnitId = cached.unitId
                void cached.hydration.finally(() => {
                  const current = workbookCacheRef.current.get(sourceWorkbookId)
                  if (current?.unitId !== stagedUnitId) return
                  onStagedSheetRequestRef.current(sourceWorkbookId, targetSheetName)
                })
                return
              }
              // A failed background preparation retains the previous
              // per-sheet staged fallback rather than leaving a placeholder.
            } else {
              if (hydrated) {
                const stagedUnitId = cached.unitId
                cached.unitId = hydrated.unitId
                cached.staged = false
                cached.stagedLoadedSheetNames = cached.sheetNames
                cached.sheetSelections = workbookLoadSettings.restoreExcelActiveCell ? hydrated.sheetSelections : {}
                cached.sheetDisplaySettings = hydrated.sheetDisplaySettings
                cached.estimatedBytes = hydrated.estimatedBytes
                cached.hydrated = undefined
                if (targetSheetName && cachedWorkbook.getActiveSheet()?.getSheetName() !== targetSheetName) targetSheet?.activate()
                applyDisplayModes(cachedWorkbook, cached.sheetDisplaySettings, sourceWorkbookId, targetSheetName)
                onFileLoaded(sourceWorkbookId, performanceFileName, filePath, cached.sheetNames, hydrated.sheetTabColors, targetSheetName)
                onWorkbookDiagnostics(sourceWorkbookId, hydrated.diagnostics.map(diagnostic => ({ ...diagnostic, workbookId: sourceWorkbookId })))
                api.setCurrent(cached.unitId)
                api.disposeUnit(stagedUnitId)
                touchCachedWorkbook(cached)
                setHasFile(true)
                setError(null)
                setSheetNames(cached.sheetNames)
                tryAttachListener(cachedWorkbook, sourceWorkbookId)
                onLoadedWorkbookChange(sourceWorkbookId)
                return
              }
              if (targetSheetName && cachedWorkbook.getActiveSheet()?.getSheetName() !== targetSheetName) targetSheet?.activate()
              // setCurrent initializes its default range asynchronously. Keep
              // the canvas covered until that pass is complete, then restore
              // the intended single-cell selection on the current workbook.
              deferLoadingCompletion = true
              flushSync(() => setLoading(true))
              api.setCurrent(cached.unitId)
              touchCachedWorkbook(cached)
              setHasFile(true)
              setError(null)
              setSheetNames(cached.sheetNames)
              tryAttachListener(cachedWorkbook, sourceWorkbookId)
              onLoadedWorkbookChange(sourceWorkbookId)
              window.setTimeout(() => {
                if (loadVersion !== loadVersionRef.current) return
                const savedSelection = targetSheetName ? cached.sheetSelections[targetSheetName] : undefined
                if (workbookLoadSettings.restoreExcelActiveCell && savedSelection) {
                  try {
                    const selectionSheet = cachedWorkbook.getSheetByName(targetSheetName)
                    const cell = parseExcelActiveCell(savedSelection)
                    selectionSheet?.setActiveSelection(selectionSheet.getRange(cell.row, cell.column))
                  } catch { /* malformed Excel selection metadata is non-fatal */ }
                }
                window.requestAnimationFrame(() => {
                  if (loadVersion === loadVersionRef.current) setLoading(false)
                })
              }, 50)
              return
            }
          }
          workbookCacheRef.current.delete(sourceWorkbookId)
        }

        setLoading(true)
        setError(null)
        onLoadedWorkbookChange(null)

        performanceStage = 'reading'
        const readStartedAt = performance.now()
        const readResult = await withTimeout(bridge.readFile(filePath), t('workbook.readTimedOut'))
        const readMs = performance.now() - readStartedAt
        if (readResult.status === 'error') throw new Error(readResult.error.message)
        if (readResult.status === 'cancelled') return
        const arrayBuffer = readResult.value
        const fileName = filePath.split(/[/\\]/).pop() ?? 'workbook.xlsx'
        performanceFileName = fileName

        if (loadVersion !== loadVersionRef.current) return

        selectionDisposableRef.current?.dispose()
        commandDisposableRef.current?.dispose()

        performanceStage = 'converting'
        const conversionTimeout = workbookConversionTimeoutMs(arrayBuffer.byteLength)
        const conversionOptions: WorkbookConversionOptions = {
          parseImages: workbookLoadSettings.parseImages,
          parseOfficeMath: workbookLoadSettings.parseOfficeMath,
          rasterizeLegacyEquationPreview: async (preview, extension) => {
            const rasterize = bridge.rasterizeLegacyEquationPreview
            if (!rasterize) return null
            const result = await rasterize(new Uint8Array(preview), extension)
            if (result.status === 'error') throw new Error(result.error.message)
            return result.status === 'ok' ? result.value : null
          },
          convertMathTypeOLE: async (object) => {
            const convert = bridge.convertMathTypeOLE
            if (!convert) return { supported: false }
            const result = await convert(new Uint8Array(object))
            if (result.status === 'error') return {
              supported: false,
              diagnostics: [{ severity: 'error', offset: 0, construct: 'bridge', message: result.error.message }],
            }
            return result.status === 'ok' ? result.value : { supported: false }
          },
        }
        const stagedTargetSheet = requestedSheetName ?? activeSheet ?? (workbookLoadSettings.experimentalStagedLoading
          ? scanXlsxFormulaDependencies(arrayBuffer).sheetNames[0] ?? null
          : null)
        const converted = await withTimeout<{ conversion: ConversionResult; availableSheetNames: string[] | null; staged: boolean; stagedLoadedSheetNames: string[] }>(
          workbookLoadSettings.experimentalStagedLoading && stagedTargetSheet
            ? convertStagedXlsxToWorkbookData(arrayBuffer, fileName, stagedTargetSheet, conversionOptions).then(result => {
              const staged = result.plan.mode === 'staged'
              if (staged) addStagedSheetPlaceholders(result.conversion.workbookData, result.plan.graph.sheetNames)
              return {
                conversion: result.conversion,
                availableSheetNames: result.plan.graph.sheetNames,
                staged,
                stagedLoadedSheetNames: staged ? result.plan.sheetNames : result.plan.graph.sheetNames,
              }
            })
            : convertXlsxToWorkbookData(arrayBuffer, fileName, conversionOptions).then(conversion => ({ conversion, availableSheetNames: null, staged: false, stagedLoadedSheetNames: [] })),
          t('workbook.convertTimedOut', { seconds: Math.ceil(conversionTimeout / 1000) }),
          conversionTimeout,
        )
        const { workbookData, fonts, sheetTabColors, sheetDisplaySettings, activeSheetName, sheetSelections, images, diagnostics, metrics } = converted.conversion

        if (loadVersion !== loadVersionRef.current) return

        const previous = workbookCacheRef.current.get(sourceWorkbookId)
        if (previous) disposeCachedWorkbook(previous)
        outlineCollapsedRef.current.delete(sourceWorkbookId)

        performanceStage = 'creating-univer-workbook'
        const univerStartedAt = performance.now()
        const newWorkbook = api.createWorkbook(workbookData, { makeCurrent: true })
        if (!newWorkbook) throw new Error(t('workbook.createFailed'))
        const initialSheetName = requestedSheetName ?? activeSheetName ?? newWorkbook.getActiveSheet()?.getSheetName() ?? null
        if (initialSheetName && newWorkbook.getActiveSheet()?.getSheetName() !== initialSheetName) {
          newWorkbook.getSheetByName(initialSheetName)?.activate()
        }
        const initialSheet = initialSheetName ? newWorkbook.getSheetByName(initialSheetName) : null
        const initialSelections = workbookLoadSettings.restoreExcelActiveCell ? sheetSelections : {}
        const initialSelection = initialSheetName ? initialSelections[initialSheetName] : undefined
        if (initialSelection) {
          try {
            const cell = parseExcelActiveCell(initialSelection)
            initialSheet?.setActiveSelection(initialSheet.getRange(cell.row, cell.column))
          } catch { /* malformed Excel selection metadata is non-fatal */ }
        }
        await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()))
        await registerWorkbookImages(newWorkbook, images)
        if (loadVersion !== loadVersionRef.current) {
          api.disposeUnit(newWorkbook.getId())
          return
        }
        const univerMs = performance.now() - univerStartedAt

        setTimeout(() => {
          try {
            newWorkbook.getWorkbookPermission().setReadOnly().catch(() => {})
            newWorkbook.getWorkbookPermission().setPermissionDialogVisible(false)
          } catch { /* permission set may fail during init */ }
        }, 0)

        if (fonts.length > 0) {
          try { api.addFonts(fonts.map(f => ({ value: f, label: f }))) } catch { /* font may already exist */ }
        }

        const loadedSheetNames = newWorkbook.getSheets().map(sheet => sheet.getSheetName())
        const availableSheetNames = converted.availableSheetNames ?? loadedSheetNames
        const loadedActiveSheetName = newWorkbook.getActiveSheet()?.getSheetName() ?? null
        workbookCacheRef.current.set(sourceWorkbookId, {
          unitId: newWorkbook.getId(),
          path: filePath,
          sheetNames: availableSheetNames,
          staged: converted.staged,
          stagedLoadedSheetNames: converted.stagedLoadedSheetNames,
          sheetSelections: { ...initialSelections },
          sheetDisplaySettings,
          lastUsed: ++cacheAccessCounterRef.current,
          estimatedBytes: estimateWorkbookCacheBytes(arrayBuffer.byteLength, workbookData),
        })
        if (converted.staged) {
          const stagedUnitId = newWorkbook.getId()
          const hydrate = (async () => {
            // Let the first staged workbook paint before the complete parse
            // consumes the renderer thread. The complete unit remains hidden
            // until a later tab switch promotes it into the active cache.
            await new Promise<void>(resolve => window.setTimeout(resolve, 0))
            const full = await convertXlsxToWorkbookData(arrayBuffer.slice(0), fileName, conversionOptions)
            const current = workbookCacheRef.current.get(sourceWorkbookId)
            if (!current || current.unitId !== stagedUnitId) return

            const completeWorkbook = api.createWorkbook(full.workbookData, { makeCurrent: false })
            if (!completeWorkbook) throw new Error(t('workbook.createFailed'))
            try {
              await registerWorkbookImages(completeWorkbook, full.images)
              if (full.fonts.length > 0) {
                try { api.addFonts(full.fonts.map(font => ({ value: font, label: font }))) } catch { /* font may already exist */ }
              }
              try {
                completeWorkbook.getWorkbookPermission().setReadOnly().catch(() => {})
                completeWorkbook.getWorkbookPermission().setPermissionDialogVisible(false)
              } catch { /* permission setup is non-fatal */ }

              const latest = workbookCacheRef.current.get(sourceWorkbookId)
              if (!latest || latest.unitId !== stagedUnitId) {
                api.disposeUnit(completeWorkbook.getId())
                return
              }
              latest.hydrated = {
                unitId: completeWorkbook.getId(),
                sheetTabColors: full.sheetTabColors,
                sheetSelections: full.sheetSelections,
                sheetDisplaySettings: full.sheetDisplaySettings,
                diagnostics: full.diagnostics,
                estimatedBytes: estimateWorkbookCacheBytes(arrayBuffer.byteLength, full.workbookData),
              }
            } catch (error) {
              api.disposeUnit(completeWorkbook.getId())
              throw error
            }
          })()
          const cached = workbookCacheRef.current.get(sourceWorkbookId)
          if (cached?.unitId === stagedUnitId) {
            cached.hydration = hydrate.catch(() => {}).finally(() => {
              const current = workbookCacheRef.current.get(sourceWorkbookId)
              if (current?.unitId === stagedUnitId) current.hydration = undefined
            })
          }
        }
        releaseExcessCachedWorkbooks(sourceWorkbookId)
        applyDisplayModes(newWorkbook, sheetDisplaySettings, sourceWorkbookId, newWorkbook.getActiveSheet()?.getSheetName())
        // Univer can complete its first sheet skeleton after createWorkbook.
        // Reapply the view-only outline state on the next frame so a large
        // imported workbook does not require a manual refresh before its group
        // controls take effect.
        window.requestAnimationFrame(() => {
          if (loadVersion === loadVersionRef.current) applyDisplayModes(newWorkbook, sheetDisplaySettings, sourceWorkbookId, newWorkbook.getActiveSheet()?.getSheetName())
        })
        setHasFile(true)
        onFileLoaded(sourceWorkbookId, fileName, filePath, availableSheetNames, sheetTabColors, loadedActiveSheetName)
        onWorkbookDiagnostics(sourceWorkbookId, diagnostics.map(diagnostic => ({ ...diagnostic, workbookId: sourceWorkbookId })))
        onLoadedWorkbookChange(sourceWorkbookId)

        setSheetNames(availableSheetNames)
        tryAttachListener(newWorkbook, sourceWorkbookId)
        // Univer replaces the initial range during its first-sheet skeleton
        // pass. Keep the loading veil up until that pass is complete, then set
        // the saved single-cell selection before exposing the workbook.
        await new Promise<void>(resolve => window.setTimeout(resolve, 50))
        if (loadVersion !== loadVersionRef.current) return
        if (initialSelection) {
          try {
            const cell = parseExcelActiveCell(initialSelection)
            initialSheet?.setActiveSelection(initialSheet.getRange(cell.row, cell.column))
          } catch { /* malformed Excel selection metadata is non-fatal */ }
        }
        if (workbookLoadSettings.performanceLogging) {
          console.info('[Workbook performance]', {
            workbook: fileName,
            parseImages: workbookLoadSettings.parseImages,
            parseOfficeMath: workbookLoadSettings.parseOfficeMath,
            inputMiB: Number((arrayBuffer.byteLength / (1024 * 1024)).toFixed(2)),
            readMs: Math.round(readMs),
            excelJsLoadMs: Math.round(metrics.excelJsLoadMs),
            officeMathMs: Math.round(metrics.officeMathMs),
            worksheetConversionMs: Math.round(metrics.worksheetConversionMs),
            imageExtractionMs: Math.round(metrics.imageExtractionMs),
            univerMs: Math.round(univerMs),
            images: images.length,
            totalMs: Math.round(performance.now() - loadStartedAt),
          })
        }
      } catch (err) {
        if (loadVersion !== loadVersionRef.current) return
        const msg = String(err)
        if (workbookLoadSettings.performanceLogging) {
          console.info('[Workbook performance]', {
            workbook: performanceFileName,
            status: 'failed',
            stage: performanceStage,
            elapsedMs: Math.round(performance.now() - loadStartedAt),
            parseImages: workbookLoadSettings.parseImages,
            parseOfficeMath: workbookLoadSettings.parseOfficeMath,
            error: msg,
          })
        }
        console.error('[SpreadsheetPanel] Load error:', msg)
        if (err instanceof Error && err.stack) console.error(err.stack)
        setError(msg)
      } finally {
        if (!deferLoadingCompletion && loadVersion === loadVersionRef.current) setLoading(false)
      }
    }

    if (externalRequest && requestedWorkbook) {
      requestedWorkbookRef.current = requestedWorkbook.requestId
      void doLoad(requestedWorkbook.workbookId, requestedWorkbook.path, requestedWorkbook.sheetName, requestedWorkbook.refresh === true)
    } else {
      if (pickerRequest) handledLoadSignalRef.current = loadSignal
      if (retryRequest) handledRetrySignalRef.current = retrySignal
      void doLoad()
    }
  }, [activeSheet, loadSignal, retrySignal, requestedWorkbook, onFileLoaded, t, workbookLoadSettings])

  useEffect(() => {
    const api = univerAPIRef.current
    if (!api) return
    const retained = new Set(openWorkbookIds)
    for (const [workbookId, cached] of workbookCacheRef.current) {
      if (retained.has(workbookId)) continue
      disposeCachedWorkbook(cached)
      workbookCacheRef.current.delete(workbookId)
      outlineCollapsedRef.current.delete(workbookId)
    }
  }, [openWorkbookIds])

  return (
    <div style={{ width: '100%', height: '100%', position: 'relative' }}>
      <div ref={containerRef} style={{ width: '100%', height: '100%' }} />
      {hasFile && toolbarContainer && createPortal(
        <div className="workbook-readonly-tools" aria-label={t('workbook.readonlyTools')}>
          <Tooltip title={t('workbook.copySelection')}>
            <Button aria-label={t('workbook.copySelection')} aria-keyshortcuts="Control+C Meta+C" type="text" size="small" icon={<CopyOutlined />} disabled={!selection} onClick={() => void copySelection()} />
          </Tooltip>
          <Tooltip title={t('workbook.search')}>
            <Button aria-label={t('workbook.search')} aria-keyshortcuts="Control+F Meta+F" type="text" size="small" icon={<SearchOutlined />} onClick={() => setSearchOpen(current => !current)} />
          </Tooltip>
          {workbookBrowserMode && <Tooltip title={hasNativeFilter() ? t('workbook.filter') : t('workbook.filterSelectRange')}>
            <Button aria-label={t('workbook.filter')} aria-pressed={hasNativeFilter()} type="text" size="small" className={hasNativeFilter() ? 'is-active' : ''} icon={<FilterOutlined />} disabled={!hasNativeFilter() && !canCreateNativeFilter()} onClick={toggleNativeFilter} />
          </Tooltip>}
          <Tooltip title={t('workbook.showOutlines')}>
            <Button aria-label={t('workbook.showOutlines')} aria-pressed={showOutlines} type="text" size="small" className={showOutlines ? 'is-active' : ''} icon={<CompressOutlined />} onClick={() => onDisplaySettingsChange({ ...displaySettings, showOutlines: !showOutlines })} />
          </Tooltip>
          <Tooltip title={t('workbook.showFrozenPanes')}>
            <Button aria-label={t('workbook.showFrozenPanes')} aria-pressed={showFrozenPanes} type="text" size="small" className={showFrozenPanes ? 'is-active' : ''} icon={<PushpinOutlined />} onClick={() => onDisplaySettingsChange({ ...displaySettings, showFrozenPanes: !showFrozenPanes })} />
          </Tooltip>
        </div>, toolbarContainer,
      )}
      {hasFile && searchOpen && createPortal(
        <div ref={searchPanelRef} className="workbook-search" role="search" style={{ left: searchPositionRef.current.left, top: searchPositionRef.current.top }}>
          <div className="workbook-search-drag-handle" onPointerDown={beginSearchDrag} onPointerMove={moveSearchPanel} onPointerUp={endSearchDrag} onPointerCancel={endSearchDrag}>
            <span>{t('workbook.search')}</span>
            <Tooltip title={t('common.close')}>
              <Button aria-label={t('common.close')} type="text" size="small" icon={<CloseOutlined />} onPointerDown={event => event.stopPropagation()} onClick={() => setSearchOpen(false)} />
            </Tooltip>
          </div>
          <div className="workbook-search-query">
            <Input ref={searchInputRef} size="small" value={searchQuery} placeholder={t('workbook.searchPlaceholder')}
              onChange={event => setSearchQuery(event.target.value)} onPressEnter={runOrAdvanceSearch}
              suffix={<Button aria-label={t('workbook.search')} type="text" size="small" icon={<SearchOutlined />} onMouseDown={event => event.preventDefault()} onClick={runOrAdvanceSearch} />} />
            <span className="workbook-search-count">{searchMatches.length ? `${searchIndex + 1}/${searchMatches.length}` : searchRan ? t('workbook.searchNoResults') : ''}</span>
            <Button aria-label={t('workbook.searchPrevious')} type="text" size="small" icon={<LeftOutlined />} disabled={!searchMatches.length}
              onClick={() => focusSearchMatch(searchMatches, (searchIndex - 1 + searchMatches.length) % searchMatches.length)} />
            <Button aria-label={t('workbook.searchNext')} type="text" size="small" icon={<RightOutlined />} disabled={!searchMatches.length}
              onClick={() => focusSearchMatch(searchMatches, (searchIndex + 1) % searchMatches.length)} />
          </div>
          <div className="workbook-search-options">
            <Checkbox checked={searchCaseSensitive} onChange={event => setSearchCaseSensitive(event.target.checked)}>{t('workbook.searchCaseSensitive')}</Checkbox>
            <Checkbox checked={searchWholeCell} onChange={event => setSearchWholeCell(event.target.checked)}>{t('workbook.searchWholeCell')}</Checkbox>
            <Checkbox checked={searchAllSheets} onChange={event => setSearchAllSheets(event.target.checked)}>{t('workbook.searchAllSheets')}</Checkbox>
          </div>
          <div className="workbook-search-results" aria-label={t('workbook.searchResults')}>
            {searchMatches.map((match, index) => <button key={`${match.sheetName}:${match.range.a1Notation}`} className={`workbook-search-result ${index === searchIndex ? 'is-active' : ''}`} type="button" onClick={() => focusSearchMatch(searchMatches, index)}>
              <span>{match.sheetName}!{match.range.a1Notation}</span><span>{match.value || ' '}</span>
            </button>)}
          </div>
        </div>, document.body,
      )}
      {!hasFile && !error && !canvasLoading && (
        <div className="workbook-empty-state">
          <div className="workbook-empty-icon">XLSX</div>
          <strong>{t('workbook.openBegin')}</strong>
          <span>{t('workbook.openHint')}</span>
          <Button type="primary" onClick={onOpenWorkbook}>{t('workbook.open')}</Button>
        </div>
      )}
      {canvasLoading && (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10, background: 'rgba(255,255,255,0.8)' }}>
          <Spin size="large" tip={t('common.loading')} />
        </div>
      )}
      {error && (
        <div role="alert" style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center', justifyContent: 'center', color: '#cf1322', fontSize: 14, padding: 24, textAlign: 'center' }}>
          <span>{error}</span>
          <Button onClick={onOpenWorkbook}>{t('workbook.chooseAnother')}</Button>
        </div>
      )}
    </div>
  )
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.append(textarea)
  textarea.select()
  const copied = document.execCommand('copy')
  textarea.remove()
  if (!copied) throw new Error('Clipboard access was denied')
}

export function workbookConversionTimeoutMs(byteLength: number): number {
  const megabytes = Math.ceil(Math.max(0, byteLength) / (1024 * 1024))
  return Math.min(120_000, Math.max(30_000, 30_000 + megabytes * 2_000))
}

function withTimeout<T>(promise: Promise<T>, message: string, timeoutMs = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs) })
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer) })
}

async function registerWorkbookImages(workbook: any, images: ConvertedWorkbookImage[]): Promise<void> {
  const bySheet = new Map<string, ConvertedWorkbookImage[]>()
  for (const image of images) {
    const sheetImages = bySheet.get(image.sheetName) ?? []
    sheetImages.push(image)
    bySheet.set(image.sheetName, sheetImages)
  }
  for (const [sheetName, sheetImages] of bySheet) {
    const sheet = workbook.getSheetByName(sheetName)
    if (!sheet) continue
    try {
      const drawings = await Promise.all(sheetImages.map(image => sheet.newOverGridImage()
        .setSource(image.source, ImageSourceType.BASE64)
        .setColumn(image.from.column)
        .setRow(image.from.row)
        .setColumnOffset(image.from.columnOffset)
        .setRowOffset(image.from.rowOffset)
        .setWidth(image.width)
        .setHeight(image.height)
        .buildAsync()))
      sheet.insertImages(drawings)
      // The drawing facade is asynchronous. Waiting one frame lets the sheet
      // renderer observe the insert command before the workbook becomes readonly.
      await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()))
      if (sheet.getImages().length < drawings.length) {
        console.warn('[SpreadsheetPanel] Workbook image insertion was incomplete.', {
          sheet: sheetName,
          expected: drawings.length,
          inserted: sheet.getImages().length,
          sources: sheetImages.map(image => image.source.slice(0, 48)),
        })
      }
    } catch (error) {
      console.warn('[SpreadsheetPanel] Unable to render workbook images.', {
        sheet: sheetName,
        sources: sheetImages.map(image => image.source.slice(0, 48)),
        error,
      })
    }
  }
}

function clampFloatingPanelPosition(
  position: { left: number; top: number },
  panel: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  return {
    left: Math.min(Math.max(0, position.left), Math.max(0, viewport.width - panel.width)),
    top: Math.min(Math.max(0, position.top), Math.max(0, viewport.height - panel.height)),
  }
}

function colToA1(col: number): string {
  let letter = ''
  let n = col
  while (n >= 0) {
    letter = String.fromCharCode((n % 26) + 65) + letter
    n = Math.floor(n / 26) - 1
  }
  return letter
}

function parseExcelActiveCell(a1Notation: string): { row: number; column: number } {
  const match = /^\$?([A-Z]{1,3})\$?(\d+)$/i.exec(a1Notation.trim())
  if (!match) throw new Error(`Invalid active cell address: ${a1Notation}`)
  const row = Number(match[2]) - 1
  const column = [...match[1].toUpperCase()].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0) - 1
  if (row < 0 || column < 0) throw new Error(`Invalid active cell address: ${a1Notation}`)
  return { row, column }
}

function rangesOverlap(start: number, end: number, otherStart: number, otherEnd: number): boolean {
  return start <= otherEnd && otherStart <= end
}

function applyOutlineGroups(
  api: any,
  unitId: string,
  sheet: any,
  settings: SheetDisplaySettings,
  showOutlines: boolean,
  workbookId: string,
  sheetName: string,
  stateFor: (workbookId: string, sheetName: string, group: SheetOutlineGroup) => boolean,
  filterHiddenRows: number[] = [],
): boolean {
  // This metadata is consumed by the local Univer table-header patch. It keeps
  // every imported group available as a persistent native canvas control,
  // including groups that currently start expanded.
  sheet.getSheet().__excelBlockParserOutlineGroups = {
    enabled: showOutlines,
    groups: settings.outlineGroups.map(group => ({
      ...group,
      collapsed: showOutlines && stateFor(workbookId, sheetName, group),
    })),
  }
  for (const axis of ['row', 'column'] as const) {
    const groups = settings.outlineGroups.filter(group => group.axis === axis)
    const lastIndex = axis === 'row' ? settings.lastRow : settings.lastColumn
    const outlineIndexes = new Set(groups.flatMap(group =>
      Array.from({ length: group.end - group.start + 1 }, (_, offset) => group.start + offset),
    ))
    const sourceHidden = axis === 'row' ? settings.sourceHiddenRows : settings.sourceHiddenColumns
    // A disabled outline view reveals rows/columns hidden solely by an Excel
    // outline, while retaining ordinary source-hidden cells.
    const hidden = new Set<number>(sourceHidden.filter(index => !outlineIndexes.has(index)))
    for (const group of groups) {
      const collapsed = showOutlines && stateFor(workbookId, sheetName, group)
      for (let index = group.start; index <= group.end; index += 1) {
        if (collapsed) hidden.add(index)
      }
    }
    if (axis === 'row') filterHiddenRows.forEach(row => hidden.add(row))
    const requiresVisibilityUpdate = groups.length > 0 || sourceHidden.length > 0 || (axis === 'row' && filterHiddenRows.length > 0)
    if (!requiresVisibilityUpdate) continue
    if (lastIndex >= 0) applyWorksheetVisibility(api, unitId, sheet, axis, 0, lastIndex + 1, true)
    for (const [start, count] of contiguousRanges([...hidden])) {
      applyWorksheetVisibility(api, unitId, sheet, axis, start, count, false)
    }
  }
  return settings.outlineGroups.length > 0 || settings.sourceHiddenRows.length > 0 || settings.sourceHiddenColumns.length > 0 || filterHiddenRows.length > 0
}

function contiguousRanges(indexes: number[]): Array<[start: number, count: number]> {
  const ranges: Array<[number, number]> = []
  for (const index of [...new Set(indexes)].sort((a, b) => a - b)) {
    const previous = ranges.at(-1)
    if (previous && previous[0] + previous[1] === index) previous[1] += 1
    else ranges.push([index, 1])
  }
  return ranges
}

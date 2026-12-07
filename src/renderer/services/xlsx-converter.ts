import type { IWorkbookData, IWorksheetData, ICellData, IDocumentData } from '@univerjs/core'
import {
  BorderStyleTypes,
  BooleanNumber,
  CellValueType,
  HorizontalAlign,
  LocaleType,
  VerticalAlign,
  WrapStrategy,
} from '@univerjs/core'
import type { IStyleData } from '@univerjs/core'
import ExcelJS from 'exceljs'
import { DEFAULT_CELL_FONT, FORCE_DEFAULT_FONT } from '../config'
import { extractEquationDrawings, stripEmbeddedImagesFromXlsx, type LegacyEquationRasterizer, type MathTypeOleConverter } from './officeMath'
import type { ParseDiagnostic } from '../types'

type CellMatrix = Record<number, Record<number, ICellData>>
type ExcelColor = { argb?: string; theme?: number | string; indexed?: number | string; tint?: number | string; auto?: boolean | number | string }
let convertedWorkbookCounter = 0

export interface ConversionResult {
  workbookData: IWorkbookData
  fonts: string[]
  sheetTabColors: Record<string, string>
  sheetDisplaySettings: Record<string, SheetDisplaySettings>
  activeSheetName: string | null
  sheetSelections: Record<string, string>
  images: ConvertedWorkbookImage[]
  diagnostics: ParseDiagnostic[]
  metrics: WorkbookConversionMetrics
}

export interface WorkbookConversionOptions {
  parseImages?: boolean
  parseOfficeMath?: boolean
  rasterizeLegacyEquationPreview?: LegacyEquationRasterizer
  convertMathTypeOLE?: MathTypeOleConverter
}

export interface WorkbookConversionMetrics {
  excelJsLoadMs: number
  officeMathMs: number
  worksheetConversionMs: number
  imageExtractionMs: number
  totalMs: number
}

export interface ConvertedWorkbookImage {
  sheetName: string
  source: string
  from: { column: number; columnOffset: number; row: number; rowOffset: number }
  width: number
  height: number
}

export interface SheetDisplaySettings {
  freeze: { startRow: number; startColumn: number; xSplit: number; ySplit: number } | null
  lastRow: number
  lastColumn: number
  sourceHiddenRows: number[]
  sourceHiddenColumns: number[]
  outlinedHiddenRows: number[]
  outlinedHiddenColumns: number[]
  outlineGroups: SheetOutlineGroup[]
}

export interface SheetOutlineGroup {
  id: string
  axis: 'row' | 'column'
  start: number
  end: number
  level: number
  initialCollapsed: boolean
}

export function deriveOutlineGroups(
  axis: SheetOutlineGroup['axis'],
  outlineLevels: number[],
  hiddenIndexes: number[],
): SheetOutlineGroup[] {
  const hidden = new Set(hiddenIndexes)
  const maxLevel = Math.max(0, ...outlineLevels)
  const groups: SheetOutlineGroup[] = []
  for (let level = 1; level <= maxLevel; level += 1) {
    let start: number | null = null
    for (let index = 0; index <= outlineLevels.length; index += 1) {
      if (outlineLevels[index] >= level) {
        if (start === null) start = index
        continue
      }
      if (start === null) continue
      const end = index - 1
      const groupStart = start
      groups.push({
        id: `${axis}:${level}:${start}:${end}`,
        axis,
        start,
        end,
        level,
        initialCollapsed: Array.from({ length: end - groupStart + 1 }, (_, offset) => hidden.has(groupStart + offset)).every(Boolean),
      })
      start = null
    }
  }
  return groups
}

export async function convertXlsxToWorkbookData(
  arrayBuffer: ArrayBuffer,
  fileName: string,
  options: WorkbookConversionOptions = {},
): Promise<ConversionResult> {
  const startedAt = performance.now()
  const workbook = new ExcelJS.Workbook()
  const diagnostics: ParseDiagnostic[] = []
  const loadBuffer = options.parseImages === false ? stripEmbeddedImagesFromXlsx(arrayBuffer) : arrayBuffer
  await workbook.xlsx.load(loadBuffer, options.parseImages === false ? { ignoreNodes: ['drawing', 'picture'] } : undefined)
  const excelJsLoadMs = performance.now() - startedAt
  const officeMathStartedAt = performance.now()
  const officeMathDrawings = options.parseOfficeMath === false
    ? []
    : await extractEquationDrawings(arrayBuffer, workbook, options.rasterizeLegacyEquationPreview, diagnostic => {
      diagnostics.push({
        code: 'unsupported-content',
        severity: 'warning',
        message: diagnostic.message,
        sheetName: diagnostic.sheetName,
      })
    }, options.convertMathTypeOLE)
  const officeMathMs = performance.now() - officeMathStartedAt

  const sheets: Record<string, Partial<IWorksheetData>> = {}
  const sheetOrder: string[] = []
  const sheetTabColors: Record<string, string> = {}
  const sheetDisplaySettings: Record<string, SheetDisplaySettings> = {}
  const sheetSelections: Record<string, string> = {}
  const images: ConvertedWorkbookImage[] = []
  const resolveColor = createColorResolver((workbook.model as { themes?: { theme1?: string } }).themes?.theme1)
  const styleMap = new Map<string, string>()
  const styles: Record<string, IStyleData> = {}
  let styleCounter = 0
  let imageExtractionMs = 0

  function registerStyle(style: IStyleData): string {
    const key = stableStringify(style)
    const existing = styleMap.get(key)
    if (existing) return existing
    const id = `s${++styleCounter}`
    styleMap.set(key, id)
    styles[id] = style
    return id
  }

  const worksheetConversionStartedAt = performance.now()
  workbook.eachSheet((worksheet, sheetIndex) => {
    const sheetId = worksheet.name || `Sheet${sheetIndex}`
    sheetOrder.push(sheetId)
    const activeCell = worksheet.views?.find(view => view.activeCell)?.activeCell
    if (activeCell) sheetSelections[sheetId] = activeCell
    const tabColor = resolveColor(worksheet.properties.tabColor as ExcelColor | undefined)
    if (tabColor) sheetTabColors[worksheet.name || sheetId] = tabColor

    const cellData: CellMatrix = {}
    let maxRow = 0
    let maxCol = 0

    worksheet.eachRow({ includeEmpty: true }, (row, rowNumber) => {
      const rowIdx = rowNumber - 1
      if (rowIdx > maxRow) maxRow = rowIdx
      const rowData: Record<number, ICellData> = {}

      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        const colIdx = colNumber - 1
        if (colIdx > maxCol) maxCol = colIdx

        const univerCell: ICellData = {}

        if (cell.value != null) {
          if (cell.value instanceof Date) {
            univerCell.v = dateToExcelSerial(cell.value)
          } else if (typeof cell.value === 'object' && 'richText' in cell.value) {
            const richTextValue = cell.value as { richText: Array<{ text: string; font?: Partial<ExcelJS.Font> }> }
            univerCell.v = richTextValue.richText.map(segment => normalizeLineBreaks(segment.text)).join('')
            univerCell.p = convertRichTextToDocumentData(
              richTextValue.richText,
              cell.style?.font as Partial<ExcelJS.Font> | undefined,
              resolveColor,
            )
          } else if (typeof cell.value === 'object') {
            const value = normalizeExcelValue(cell.value)
            if (value !== undefined) univerCell.v = value
          } else {
            univerCell.v = typeof cell.value === 'string' ? normalizeLineBreaks(cell.value) : cell.value as number | boolean
          }
        }

        if (cell.type === ExcelJS.ValueType.Formula) {
          const formula = getFormula(cell.value)
          if (formula) univerCell.f = formula.startsWith('=') ? formula : `=${formula}`
          const result = normalizeExcelValue(cell.result)
          if (result !== undefined) univerCell.v = result
        }

        if (cell.type) {
          univerCell.t = mapCellType(cell.type, cell.value)
        }

        const cellStyle = buildCellStyle(cell, resolveColor)
        if (typeof cell.value === 'string' && hasLineBreak(cell.value) && !univerCell.p) {
          univerCell.p = convertPlainTextToDocumentData(normalizeLineBreaks(cell.value), cell.style?.font as Partial<ExcelJS.Font> | undefined, resolveColor)
          if (cellStyle) cellStyle.tb = WrapStrategy.WRAP
        }
        if (cellStyle) {
          univerCell.s = cellStyle
        }

        if (Object.keys(univerCell).length === 0) return
        rowData[colIdx] = univerCell
      })

      if (Object.keys(rowData).length > 0) {
        cellData[rowIdx] = rowData
      }
    })

    deduplicateStyles(cellData, registerStyle)

    const mergeData: Array<{ startRow: number; startColumn: number; endRow: number; endColumn: number }> = []
    if (worksheet.model?.merges) {
      for (const mergeRange of worksheet.model.merges as string[]) {
        const parts = mergeRange.split(':')
        if (parts.length !== 2) continue
        const start = excelAddressToRC(parts[0])
        const end = excelAddressToRC(parts[1])
        if (!start || !end) continue
        mergeData.push({
          startRow: start.row,
          startColumn: start.col,
          endRow: end.row,
          endColumn: end.col,
        })
      }
    }

    // Outline members can be empty; ExcelJS still records them in the sheet
    // dimensions, so do not limit this pass to cells with values.
    const lastColumn = Math.max(maxCol, worksheet.columnCount - 1)
    const lastRow = Math.max(maxRow, worksheet.rowCount - 1)
    const columnData: Record<number, { w?: number; hd?: BooleanNumber }> = {}
    const sourceHiddenColumns: number[] = []
    const outlinedHiddenColumns: number[] = []
    const columnOutlineLevels: number[] = []
    for (let c = 0; c <= lastColumn; c++) {
      const col = worksheet.getColumn(c + 1)
      columnOutlineLevels[c] = col?.outlineLevel ?? 0
      const column: { w?: number; hd?: BooleanNumber } = {}
      if (col?.width != null) {
        column.w = col.width * 8
      }
      if (col?.hidden) {
        column.hd = BooleanNumber.TRUE
        sourceHiddenColumns.push(c)
        if (col.outlineLevel > 0) outlinedHiddenColumns.push(c)
      }
      if (Object.keys(column).length > 0) {
        columnData[c] = column
      }
    }

    const rowHeights: Record<number, { h?: number; hd?: BooleanNumber }> = {}
    const sourceHiddenRows: number[] = []
    const outlinedHiddenRows: number[] = []
    const rowOutlineLevels: number[] = []
    for (let r = 0; r <= lastRow; r++) {
      const row = worksheet.getRow(r + 1)
      rowOutlineLevels[r] = row?.outlineLevel ?? 0
      const rowData: { h?: number; hd?: BooleanNumber } = {}
      if (row?.height != null) {
        rowData.h = row.height * 1.333
      }
      if (row?.hidden) {
        rowData.hd = BooleanNumber.TRUE
        sourceHiddenRows.push(r)
        if (row.outlineLevel && row.outlineLevel > 0) outlinedHiddenRows.push(r)
      }
      if (Object.keys(rowData).length > 0) {
        rowHeights[r] = rowData
      }
    }

    const frozenView = worksheet.views?.find(view => view.state === 'frozen')
    const xSplit = frozenView?.state === 'frozen' ? frozenView.xSplit ?? 0 : 0
    const ySplit = frozenView?.state === 'frozen' ? frozenView.ySplit ?? 0 : 0
    sheetDisplaySettings[sheetId] = {
      freeze: xSplit || ySplit ? { startRow: ySplit, startColumn: xSplit, xSplit, ySplit } : null,
      lastRow,
      lastColumn,
      sourceHiddenRows,
      sourceHiddenColumns,
      outlinedHiddenRows,
      outlinedHiddenColumns,
      outlineGroups: [
        ...deriveOutlineGroups('row', rowOutlineLevels, outlinedHiddenRows),
        ...deriveOutlineGroups('column', columnOutlineLevels, outlinedHiddenColumns),
      ],
    }

    sheets[sheetId] = {
      id: sheetId,
      name: worksheet.name || sheetId,
      ...(tabColor ? { tabColor } : {}),
      rowCount: lastRow + 51,
      columnCount: lastColumn + 51,
      cellData,
      ...(mergeData.length > 0 ? { mergeData } : {}),
      ...(Object.keys(columnData).length > 0 ? { columnData } : {}),
      ...(Object.keys(rowHeights).length > 0 ? { rowData: rowHeights } : {}),
    }

  })
  const worksheetConversionMs = performance.now() - worksheetConversionStartedAt

  if (options.parseImages !== false) {
    const imageExtractionStartedAt = performance.now()
    for (const worksheet of workbook.worksheets) {
      for (const image of worksheet.getImages()) {
        const source = await workbookImageToDataUri(workbook.getImage(Number(image.imageId)), options.rasterizeLegacyEquationPreview)
        const range = image.range as ExcelJS.ImageRange & { ext?: { width: number; height: number } }
        if (!source || !range?.tl) continue
        const from = anchorToImagePosition(range.tl, worksheet)
        const size = range.ext
          ? { width: range.ext.width, height: range.ext.height }
          : imageRangeSize(range, worksheet)
        if (size.width <= 0 || size.height <= 0) continue
        images.push({ sheetName: worksheet.name || String(worksheet.id), source, from, ...size })
      }
    }
    imageExtractionMs = performance.now() - imageExtractionStartedAt
  }

  const fontSet = new Set<string>()
  for (const style of Object.values(styles)) {
    if (style.ff) fontSet.add(style.ff)
  }

  return {
    workbookData: {
      // Univer keys units by ID. A timestamp alone can collide when files are
      // loaded in quick succession, causing one workbook to replace another.
      id: `workbook-${Date.now()}-${++convertedWorkbookCounter}-${Math.random().toString(36).slice(2, 8)}`,
      name: fileName,
      appVersion: '0.22.0',
      locale: LocaleType.EN_US,
      styles,
      sheetOrder,
      sheets,
    },
    fonts: [...fontSet],
    sheetTabColors,
    sheetDisplaySettings,
    activeSheetName: workbook.views?.[0]?.activeTab != null
      ? workbook.worksheets[workbook.views[0].activeTab]?.name ?? null
      : null,
    sheetSelections,
    images: [...images, ...officeMathDrawings],
    diagnostics,
    metrics: {
      excelJsLoadMs,
      officeMathMs,
      worksheetConversionMs,
      imageExtractionMs,
      totalMs: performance.now() - startedAt,
    },
  }
}

function getFormula(value: ExcelJS.CellValue): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  if ('formula' in value && typeof value.formula === 'string') return value.formula
  if ('sharedFormula' in value && typeof value.sharedFormula === 'string') return value.sharedFormula
  return undefined
}

function normalizeExcelValue(value: unknown): string | number | boolean | undefined {
  if (value == null) return undefined
  if (value instanceof Date) return dateToExcelSerial(value)
  if (typeof value === 'string') return normalizeLineBreaks(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value !== 'object') return undefined
  if ('error' in value && typeof value.error === 'string') return value.error
  if ('text' in value && typeof value.text === 'string') return normalizeLineBreaks(value.text)
  if ('result' in value) return normalizeExcelValue(value.result)
  return undefined
}

async function workbookImageToDataUri(image: ExcelJS.Image | undefined, rasterize?: LegacyEquationRasterizer): Promise<string | undefined> {
  if (!image) return undefined
  const extension = image.extension?.toLowerCase() ?? ''
  if (image.base64) {
    const source = image.base64.startsWith('data:') ? image.base64 : `data:image/${extension};base64,${image.base64}`
    if (!['emf', 'wmf'].includes(extension)) return source
  }
  // ExcelJS declares ArrayBuffer but its Node loader also returns Buffer views.
  const buffer: unknown = image.buffer
  let bytes = buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer)
    : buffer && ArrayBuffer.isView(buffer) ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) : undefined
  if (!bytes && image.base64) {
    const encoded = image.base64.includes(',') ? image.base64.slice(image.base64.indexOf(',') + 1) : image.base64
    const binary = atob(encoded)
    bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  }
  if (!bytes) return undefined
  if (!['emf', 'wmf'].includes(extension)) {
    let binary = ''
    for (let index = 0; index < bytes.length; index += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
    }
    return `data:image/${extension};base64,${btoa(binary)}`
  }
  if (!rasterize) {
    console.warn('[Workbook image] Vector image requires the Windows desktop rasterizer.', { extension })
    return undefined
  }
  const rasterized = await rasterize(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, extension)
  if (!rasterized) return undefined
  const pngBytes = new Uint8Array(rasterized)
  let binary = ''
  for (let index = 0; index < pngBytes.length; index += 0x8000) {
    binary += String.fromCharCode(...pngBytes.subarray(index, index + 0x8000))
  }
  return `data:image/png;base64,${btoa(binary)}`
}

function anchorToImagePosition(anchor: ExcelJS.Anchor, worksheet: ExcelJS.Worksheet): ConvertedWorkbookImage['from'] {
  const column = Math.max(0, Math.floor(anchor.col))
  const row = Math.max(0, Math.floor(anchor.row))
  return {
    column,
    columnOffset: Math.round((anchor.col - column) * columnPixelWidth(worksheet, column)),
    row,
    rowOffset: Math.round((anchor.row - row) * rowPixelHeight(worksheet, row)),
  }
}

function imageRangeSize(range: ExcelJS.ImageRange, worksheet: ExcelJS.Worksheet): { width: number; height: number } {
  if (!range.br) return { width: 0, height: 0 }
  const start = anchorToImagePosition(range.tl, worksheet)
  const end = anchorToImagePosition(range.br, worksheet)
  return {
    width: Math.max(0, imageAxisDistance(start.column, start.columnOffset, end.column, end.columnOffset, column => columnPixelWidth(worksheet, column))),
    height: Math.max(0, imageAxisDistance(start.row, start.rowOffset, end.row, end.rowOffset, row => rowPixelHeight(worksheet, row))),
  }
}

function imageAxisDistance(start: number, startOffset: number, end: number, endOffset: number, sizeAt: (index: number) => number): number {
  if (end < start || (end === start && endOffset <= startOffset)) return 0
  let size = -startOffset + endOffset
  for (let index = start; index < end; index += 1) size += sizeAt(index)
  return size
}

function columnPixelWidth(worksheet: ExcelJS.Worksheet, index: number): number {
  return (worksheet.getColumn(index + 1).width ?? 8.43) * 8
}

function rowPixelHeight(worksheet: ExcelJS.Worksheet, index: number): number {
  return (worksheet.getRow(index + 1).height ?? 15) * 1.333
}

function dateToExcelSerial(date: Date): number {
  const msPerDay = 86400000
  const excelEpoch = Date.UTC(1899, 11, 30)
  return (date.getTime() - excelEpoch) / msPerDay
}

function convertRichTextToDocumentData(
  richText: Array<{ text: string; font?: Partial<ExcelJS.Font> }>,
  baseFont?: Partial<ExcelJS.Font>,
  resolveColor: (color: ExcelColor | undefined) => string | undefined = color => color?.argb ? argbToRgb(color.argb) : undefined,
): IDocumentData {
  let dataStream = ''
  const textRuns: Array<{ st: number; ed: number; ts?: Record<string, unknown> }> = []

  function fontToTextStyle(font?: Partial<ExcelJS.Font>): Record<string, unknown> | undefined {
    if (!font || Object.keys(font).length === 0) return undefined
    const ts: Record<string, unknown> = {}
    if (font.bold) ts.bl = BooleanNumber.TRUE
    if (font.italic) ts.it = BooleanNumber.TRUE
    if (font.underline && font.underline !== 'none') {
      ts.ul = { s: BooleanNumber.TRUE }
    }
    if (font.strike) ts.st = { s: BooleanNumber.TRUE }
    if (font.name) ts.ff = font.name
    if (font.size) ts.fs = font.size
    const color = resolveColor(font.color as ExcelColor | undefined)
    if (color) ts.cl = { rgb: color }
    return Object.keys(ts).length > 0 ? ts : undefined
  }

  for (const segment of richText) {
    const start = dataStream.length
    dataStream += normalizeLineBreaks(segment.text)
    const end = dataStream.length

    const ts = segment.font
      ? fontToTextStyle({ ...baseFont, ...segment.font })
      : fontToTextStyle(baseFont)

    textRuns.push({ st: start, ed: end, ts })
  }

  dataStream += '\r\n'

  return {
    id: `rich-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    body: {
      dataStream,
      textRuns: textRuns.length > 0 ? (textRuns as any) : undefined,
      paragraphs: createParagraphs(dataStream),
      sectionBreaks: [{ startIndex: dataStream.length - 1 }],
    },
    documentStyle: {},
  }
}

function convertPlainTextToDocumentData(
  text: string,
  font: Partial<ExcelJS.Font> | undefined,
  resolveColor: (color: ExcelColor | undefined) => string | undefined,
): IDocumentData {
  return convertRichTextToDocumentData([{ text, font }], undefined, resolveColor)
}

function normalizeLineBreaks(value: string): string {
  // Univer represents paragraphs with \r and a document section terminator with
  // \r\n. Encoding each Excel line break as \r\n ends the cell document early.
  return value.replace(/\r\n|\r|\n/g, '\r')
}

function hasLineBreak(value: string): boolean {
  return /\r|\n/.test(value)
}

function createParagraphs(dataStream: string): Array<{ startIndex: number }> {
  const paragraphs: Array<{ startIndex: number }> = []
  for (let index = 0; index < dataStream.length; index++) {
    if (dataStream[index] === '\r') paragraphs.push({ startIndex: index })
  }
  return paragraphs
}

function excelAddressToRC(addr: string): { row: number; col: number } {
  const match = addr.match(/^([A-Z]+)(\d+)$/)
  if (!match) return { row: 0, col: 0 }
  const col = match[1].split('').reduce((acc, ch) => acc * 26 + ch.charCodeAt(0) - 64, 0) - 1
  return { row: parseInt(match[2]) - 1, col }
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return String(value)
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(',')}}`
}

function mapCellType(type: ExcelJS.ValueType, value: unknown): CellValueType | undefined {
  switch (type) {
    case ExcelJS.ValueType.String:
    case ExcelJS.ValueType.Hyperlink:
    case ExcelJS.ValueType.RichText:
      return CellValueType.STRING
    case ExcelJS.ValueType.Number:
    case ExcelJS.ValueType.Date:
      return CellValueType.NUMBER
    case ExcelJS.ValueType.Boolean:
      return CellValueType.BOOLEAN
    case ExcelJS.ValueType.Null:
    case ExcelJS.ValueType.Merge:
      return undefined
    default:
      return undefined
  }
}

function buildCellStyle(cell: ExcelJS.Cell, resolveColor: (color: ExcelColor | undefined) => string | undefined): IStyleData | undefined {
  const s = cell.style
  const style: IStyleData = {}

  if (s) {
    if (s.numFmt && s.numFmt !== 'General') {
      style.n = { pattern: s.numFmt }
    }
  }

  const font = s?.font
  if (font?.name && !FORCE_DEFAULT_FONT) {
    style.ff = font.name
  } else {
    style.ff = DEFAULT_CELL_FONT
  }
  if (font?.bold) style.bl = BooleanNumber.TRUE
  if (font?.italic) style.it = BooleanNumber.TRUE
  if (font?.underline && font.underline !== 'none') style.ul = { s: BooleanNumber.TRUE }
  if (font?.strike) style.st = { s: BooleanNumber.TRUE }
  if (font?.size) style.fs = font.size
  const fontColor = resolveColor(font?.color as ExcelColor | undefined)
  if (fontColor) style.cl = { rgb: fontColor }

  if (s) {
    const fill = s.fill
    const fillColor = resolveColor(fill && 'fgColor' in fill ? fill.fgColor as ExcelColor | undefined : undefined)
    if (fillColor) style.bg = { rgb: fillColor }

    const align = s.alignment
    if (align) {
      style.ht = mapHorizontalAlign(align.horizontal)
      style.vt = mapVerticalAlign(align.vertical)
      if (align.wrapText) style.tb = WrapStrategy.WRAP
      if (typeof align.textRotation === 'number') {
        style.tr = { a: align.textRotation, v: BooleanNumber.FALSE }
      }
    }

    const bd = buildBorder(s.border, resolveColor)
    if (bd) style.bd = bd
  }

  return Object.keys(style).length > 0 ? style : undefined
}

function argbToRgb(argb: string): string | undefined {
  const value = argb.replace(/^#/, '')
  const rgb = value.length === 8 ? value.slice(2) : value
  return /^[0-9a-f]{6}$/i.test(rgb) ? `#${rgb}` : undefined
}

const DEFAULT_THEME_COLORS = ['#FFFFFF', '#000000', '#EEECE1', '#1F497D', '#4F81BD', '#C0504D', '#9BBB59', '#8064A2', '#4BACC6', '#F79646', '#0000FF', '#800080']
const INDEXED_COLORS = [
  '#000000', '#FFFFFF', '#FF0000', '#00FF00', '#0000FF', '#FFFF00', '#FF00FF', '#00FFFF',
  '#800000', '#008000', '#000080', '#808000', '#800080', '#008080', '#C0C0C0', '#808080',
  '#9999FF', '#993366', '#FFFFCC', '#CCFFFF', '#660066', '#FF8080', '#0066CC', '#CCCCFF',
  '#000080', '#FF00FF', '#FFFF00', '#00FFFF', '#800080', '#800000', '#008080', '#0000FF',
  '#00CCFF', '#CCFFFF', '#CCFFCC', '#FFFF99', '#99CCFF', '#FF99CC', '#CC99FF', '#FFCC99',
  '#3366FF', '#33CCCC', '#99CC00', '#FFCC00', '#FF9900', '#FF6600', '#666699', '#969696',
  '#003366', '#339966', '#003300', '#333300', '#993300', '#993366', '#333399', '#333333',
]

function createColorResolver(themeXml: string | undefined): (color: ExcelColor | undefined) => string | undefined {
  const themeColors = extractThemeColors(themeXml)
  return color => {
    if (!color) return undefined
    const theme = color.theme === undefined ? undefined : Number(color.theme)
    const indexed = color.indexed === undefined ? undefined : Number(color.indexed)
    const base = color.argb
      ? argbToRgb(color.argb)
      : Number.isInteger(theme)
        ? themeColors[theme!]
        : Number.isInteger(indexed) ? INDEXED_COLORS[indexed!] : color.auto ? '#000000' : undefined
    return base ? applyTint(base, color.tint === undefined ? undefined : Number(color.tint)) : undefined
  }
}

function extractThemeColors(themeXml: string | undefined): string[] {
  if (!themeXml) return DEFAULT_THEME_COLORS
  const names = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']
  return names.map((name, index) => {
    const entry = themeXml.match(new RegExp(`<a:${name}[^>]*>([\\s\\S]*?)</a:${name}>`, 'i'))?.[1]
    const value = entry?.match(/lastClr="([0-9A-F]{6})"/i)?.[1]
      ?? entry?.match(/<a:srgbClr[^>]*\bval="([0-9A-F]{6})"/i)?.[1]
    return value ? `#${value}` : DEFAULT_THEME_COLORS[index]
  })
}

function applyTint(color: string, tint: number | undefined): string {
  if (tint === undefined || tint === 0) return color
  const channels = color.slice(1).match(/.{2}/g)?.map(value => Number.parseInt(value, 16))
  if (!channels || channels.length !== 3) return color
  const adjusted = channels.map(channel => Math.round(tint < 0 ? channel * (1 + tint) : channel + (255 - channel) * tint))
  return `#${adjusted.map(channel => channel.toString(16).padStart(2, '0')).join('')}`
}

function mapHorizontalAlign(h: string | undefined): HorizontalAlign | undefined {
  switch (h) {
    case 'left': return HorizontalAlign.LEFT
    case 'center': return HorizontalAlign.CENTER
    case 'centerContinuous': return HorizontalAlign.CENTER
    case 'right': return HorizontalAlign.RIGHT
    case 'justify': return HorizontalAlign.JUSTIFIED
    case 'distributed': return HorizontalAlign.DISTRIBUTED
    default: return undefined
  }
}

function mapVerticalAlign(v: string | undefined): VerticalAlign | undefined {
  switch (v) {
    case 'top': return VerticalAlign.TOP
    case 'middle': return VerticalAlign.MIDDLE
    case 'bottom': return VerticalAlign.BOTTOM
    default: return undefined
  }
}

function buildBorder(border: Partial<ExcelJS.Borders> | undefined, resolveColor: (color: ExcelColor | undefined) => string | undefined): IStyleData['bd'] | undefined {
  if (!border) return undefined
  const bd: NonNullable<IStyleData['bd']> = {}
  const sides: Array<[keyof typeof bd, keyof ExcelJS.Borders]> = [
    ['t', 'top'], ['b', 'bottom'], ['l', 'left'], ['r', 'right'],
  ]
  for (const [univerSide, xlsxSide] of sides) {
    const edge = border[xlsxSide]
    if (edge?.style) {
      bd[univerSide] = {
        s: EXCEL_BORDER_MAP[edge.style] ?? BorderStyleTypes.THIN,
        cl: { rgb: resolveColor(edge.color as ExcelColor | undefined) ?? '#000000' },
      }
    }
  }
  return Object.keys(bd).length > 0 ? bd : undefined
}

const EXCEL_BORDER_MAP: Record<string, BorderStyleTypes> = {
  thin: BorderStyleTypes.THIN,
  hair: BorderStyleTypes.HAIR,
  dotted: BorderStyleTypes.DOTTED,
  dashed: BorderStyleTypes.DASHED,
  dashDot: BorderStyleTypes.DASH_DOT,
  dashDotDot: BorderStyleTypes.DASH_DOT_DOT,
  double: BorderStyleTypes.DOUBLE,
  medium: BorderStyleTypes.MEDIUM,
  mediumDashed: BorderStyleTypes.MEDIUM_DASHED,
  mediumDashDot: BorderStyleTypes.MEDIUM_DASH_DOT,
  mediumDashDotDot: BorderStyleTypes.MEDIUM_DASH_DOT_DOT,
  slantDashDot: BorderStyleTypes.SLANT_DASH_DOT,
  thick: BorderStyleTypes.THICK,
}

function deduplicateStyles(
  cellData: CellMatrix,
  registerStyle: (style: IStyleData) => string,
): void {
  for (const rowKey of Object.keys(cellData)) {
    const row = cellData[Number(rowKey)]
    for (const colKey of Object.keys(row)) {
      const cell = row[Number(colKey)]
      const s = cell.s
      if (s && typeof s === 'object') {
        cell.s = registerStyle(s)
      }
    }
  }
}

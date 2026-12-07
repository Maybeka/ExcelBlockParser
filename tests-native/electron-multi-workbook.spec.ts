import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { closeElectronApp, launchElectronApp, observeProjectSave, waitForProjectSave } from './electronLaunch'

const root = process.cwd()
const salesPath = resolve(root, 'examples', 'test_data.xlsx')
const catalogPath = resolve(root, 'examples', 'multi_sheet.xlsx')

function mapping(colIndex: number, colLetter: string, key: string, type: 'string' | 'integer' | 'float') {
  return { colIndex, colLetter, suggestedKey: key, key, type, skip: false, valueMap: [] }
}

function projectFixture() {
  const block = (id: string, workbookId: string, sheet: string, columns: ReturnType<typeof mapping>[]) => ({
    id,
    label: 'records',
    workbookId,
    range: { startRow: 0, startCol: 0, endRow: 2, endCol: columns.length - 1, a1Notation: `A1:${columns.at(-1)!.colLetter}3` },
    activeSheet: sheet,
    headerRows: [0],
    collapsed: false,
    selectionLocked: false,
    columns,
    dataSnapshot: null,
  })
  return {
    version: 3,
    exportedAt: '2026-08-09T00:00:00.000Z',
    project: {
      id: 'multi-workbook-project',
      name: 'Embedded stale project name',
      workbooks: [
        { id: 'sales', name: 'test_data.xlsx', sourcePath: salesPath, sheetNames: [], activeSheetName: 'Sheet1' },
        { id: 'catalog', name: 'multi_sheet.xlsx', sourcePath: catalogPath, sheetNames: [], activeSheetName: 'Products' },
      ],
      activeWorkbookId: 'sales',
      blocks: [
        block('sales-records', 'sales', 'Sheet1', [mapping(0, 'A', 'name', 'string'), mapping(1, 'B', 'age', 'integer')]),
        block('catalog-records', 'catalog', 'Products', [mapping(0, 'A', 'id', 'string'), mapping(1, 'B', 'name', 'string'), mapping(2, 'C', 'price', 'float')]),
      ],
      regions: [{
        id: 'catalog-region', label: 'catalog_region', workbookId: 'catalog',
        range: { startRow: 0, startCol: 0, endRow: 2, endCol: 2, a1Notation: 'A1:C3' },
        activeSheet: 'Products', splitRules: [], blocks: [], collapsed: false, selectionLocked: true,
      }],
      activeBlockId: 'sales-records',
      activeRegionId: null,
      focusMode: 'always-editable',
      workbookLoadSettings: {
        parseImages: true,
        parseOfficeMath: true,
        restoreExcelActiveCell: false,
        performanceLogging: false,
        experimentalStagedLoading: true,
      },
    },
    data: {},
    blockResults: [],
  }
}

async function launch(userDataDirectory: string, importPath: string, outputPath: string): Promise<{ app: ElectronApplication; page: Page }> {
  const { app, page } = await launchElectronApp({
    ELECTRON_E2E_USER_DATA_DIR: userDataDirectory,
    ELECTRON_E2E_IMPORT_PATH: importPath,
    ELECTRON_E2E_SAVE_PATH: outputPath,
    ELECTRON_E2E_OPEN_PATHS: JSON.stringify([salesPath, catalogPath]),
  })
  await page.getByText('Excel Block Parser').waitFor()
  await page.evaluate(() => localStorage.setItem('excel-block-parser.locale', 'en-US'))
  await page.reload()
  await page.getByText('Excel Block Parser').waitFor()
  await page.evaluate(async () => (window as any).electronAPI.clearRecovery())
  return { app, page }
}

test('keeps two real workbooks isolated across open, switch, preview, and save as', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'excel-block-parser-multi-'))
  const userDataDirectory = resolve(directory, 'user-data')
  const importPath = resolve(directory, 'Multi workbook regression.json')
  const outputPath = resolve(directory, 'output.json')
  await writeFile(importPath, JSON.stringify(projectFixture()), 'utf8')

  const { app, page } = await launch(userDataDirectory, importPath, outputPath)
  try {
    await page.getByRole('button', { name: 'Open Project' }).click()
    await expect(page.getByRole('textbox', { name: 'records' })).toBeVisible()

    await expect(page.getByRole('tab', { name: 'test_data.xlsx' })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'multi_sheet.xlsx' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Workbook canvas' }).getByText('Excel Workbook', { exact: true })).toBeVisible()

    const catalogTab = page.getByRole('tab', { name: 'multi_sheet.xlsx' })
    await catalogTab.click()
    await expect(page.getByRole('tab', { name: 'Products', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect.poll(() => page.evaluate(() => (window as any).__excelBlockParserStagedCacheState?.().catalog?.hydrated ?? false)).toBe(true)
    await page.getByRole('tab', { name: 'Orders', exact: true }).click()
    await expect(page.getByRole('tab', { name: 'Orders', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect.poll(() => page.evaluate(() => (window as any).__excelBlockParserStagedCacheState?.().catalog?.staged ?? true)).toBe(false)

    await page.getByRole('button', { name: 'Show workspace navigation' }).click()
    const navigator = page.getByRole('navigation', { name: 'Workspace navigation' })
    await expect(navigator.locator('.workspace-file-name[title="Multi workbook regression"]')).toBeVisible()
    await expect(navigator.getByLabel('test_data.xlsx sheets').getByText('Sheet1', { exact: true })).toBeVisible()
    await expect(navigator.getByLabel('multi_sheet.xlsx sheets').getByText('Products', { exact: true })).toBeVisible()
    await expect(navigator.getByLabel('multi_sheet.xlsx sheets').getByText('Orders', { exact: true })).toBeVisible()

    await navigator.getByLabel('multi_sheet.xlsx sheets').getByText('Orders', { exact: true }).click()
    await expect(page.getByRole('tab', { name: 'Orders', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tab', { name: 'Products', exact: true })).toBeVisible()
    const sheetTabOrder = await page.getByRole('tab').allTextContents()
    expect(sheetTabOrder.indexOf('Products')).toBeLessThan(sheetTabOrder.indexOf('Orders'))
    await page.getByRole('tab', { name: 'Products', exact: true }).click()
    await expect(page.getByRole('tab', { name: 'Products', exact: true })).toHaveAttribute('aria-selected', 'true')

    const catalogNode = navigator.locator('.workspace-workbook-node').filter({ hasText: 'multi_sheet.xlsx' })
    await catalogNode.getByRole('button', { name: 'Collapse sheets' }).click()
    await expect(navigator.locator('.workspace-workbook-sheets[aria-label="multi_sheet.xlsx sheets"]')).toBeHidden()
    await catalogNode.getByRole('button', { name: 'Expand sheets' }).click()
    await expect(navigator.locator('.workspace-workbook-sheets[aria-label="multi_sheet.xlsx sheets"]')).toBeVisible()

    const salesTab = page.getByRole('tab', { name: 'test_data.xlsx' })
    await salesTab.click()
    await expect(salesTab).toHaveAttribute('aria-selected', 'true')
    await catalogTab.click()
    await expect(catalogTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tab', { name: 'Orders', exact: true })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Workbook canvas' }).getByText('Excel Workbook', { exact: true })).toBeVisible()
    await salesTab.click()
    await expect(salesTab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tab', { name: 'Sheet1', exact: true })).toBeVisible()
    await catalogTab.click()
    await expect(page.getByRole('tab', { name: 'Orders', exact: true })).toBeVisible()

    const extractors = navigator.locator('.workspace-feature-section').filter({ hasText: 'Blocks' })
    await extractors.locator('.workspace-item-main').filter({ hasText: 'test_data.xlsx' }).click()
    await expect(salesTab).toHaveAttribute('aria-selected', 'true')
    await extractors.locator('.workspace-item-main').filter({ hasText: 'multi_sheet.xlsx' }).click()
    await expect(catalogTab).toHaveAttribute('aria-selected', 'true')

    await page.getByRole('button', { name: 'Refresh current workbook' }).click()
    await expect(page.getByRole('tab', { name: 'Products', exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Preview' }).click()
    await expect(page.getByText('PARSE REVIEW', { exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: /Regions/ })).toBeVisible()
    await page.getByRole('tab', { name: /Regions/ }).click()
    await expect(page.getByLabel('Regions (1)').getByText('catalog_region', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Close preview' }).click()
    await observeProjectSave(page)
    await page.getByRole('button', { name: 'Project actions' }).click()
    await page.getByRole('menuitem', { name: /Save Project As/ }).click()
    await waitForProjectSave(page)

    await expect.poll(async () => {
      try { return JSON.parse(await readFile(outputPath, 'utf8')).version } catch { return null }
    }).toBe(3)
    const exported = JSON.parse(await readFile(outputPath, 'utf8'))
    expect(exported.project.name).toBe('output')
    expect(exported.data.sales.records[0]).toMatchObject({ name: 'Alice', age: 25 })
    expect(exported.data.catalog.records[0]).toMatchObject({ id: 'P001', name: 'Widget A', price: 19.99 })
    expect(exported.project.blocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'sales-records', workbookId: 'sales', range: expect.objectContaining({ a1Notation: 'A1:B3' }) }),
      expect.objectContaining({ id: 'catalog-records', workbookId: 'catalog', range: expect.objectContaining({ a1Notation: 'A1:C3' }) }),
    ]))
    expect(exported.project.regions[0]).toMatchObject({
      id: 'catalog-region', workbookId: 'catalog',
      blocks: [{
        id: 'catalog-region:detected:1', workbookId: 'catalog', activeSheet: 'Products',
        range: { a1Notation: 'A1:C3' },
      }],
    })
    expect(exported.regionResults[0].blocks[0]).toMatchObject({
      range: { a1Notation: 'A1:C3' },
    })
  } finally {
    await closeElectronApp(app, page)
    await rm(directory, { recursive: true, force: true })
  }
})

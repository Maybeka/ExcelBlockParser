import { expect, test, type Locator, type Page } from '@playwright/test'

async function contained(page: Page, locator: Locator) {
  await expect(locator).toBeVisible()
  const box = await locator.boundingBox()
  expect(box).not.toBeNull()
  const viewport = page.viewportSize()!
  expect(box!.x).toBeGreaterThanOrEqual(-1)
  expect(box!.y).toBeGreaterThanOrEqual(-1)
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width + 1)
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height + 1)
}

async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready)
  const path = test.info().outputPath(`${name}.png`)
  const image = await page.screenshot({ path, animations: 'disabled', caret: 'hide' })
  // Evidence is attached, not silently promoted to an approved pixel golden.
  expect(image.length).toBeGreaterThan(5000)
  await test.info().attach(name, { path, contentType: 'image/png' })
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { localStorage.clear(); sessionStorage.clear() })
})

test('Ant Design detached roots render and clean their click effects on React 19', async ({ page }) => {
  await page.goto('/?e2e=1')
  await page.getByRole('button', { name: 'Project actions' }).click()
  await expect(page.locator('.ant-wave').first()).toBeAttached()
  await expect(page.locator('.ant-wave')).toHaveCount(0, { timeout: 7000 })
  await expect(page.locator('button > div[style*="position: absolute"]')).toHaveCount(0)
})

for (const viewport of [{ width: 1000, height: 600 }, { width: 1400, height: 900 }]) {
  test(`visual contracts at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('/?e2e=1')
    await contained(page, page.getByRole('banner'))
    await contained(page, page.getByRole('complementary', { name: 'Extractions' }))
    await contained(page, page.getByRole('button', { name: 'Preview', exact: true }))
    await capture(page, 'workspace')

    await page.getByRole('button', { name: 'Project actions' }).click()
    const menu = page.getByRole('menu')
    await contained(page, menu)
    await menu.getByRole('menuitem', { name: 'Project settings' }).click()
    const settings = page.getByRole('dialog', { name: 'Project settings' })
    await contained(page, settings)
    const topmost = await settings.evaluate(node => {
      const box = node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + 30))
    })
    expect(topmost).toBe(true)
    await capture(page, 'project-settings')
    await settings.getByRole('button', { name: 'Done' }).click()
    await expect(settings).not.toBeVisible()

    await page.getByRole('button', { name: 'Project actions' }).click()
    await page.getByRole('menuitem', { name: /Project Python/ }).click()
    const python = page.getByRole('dialog', { name: 'Project Python' })
    await contained(page, python)
    await expect(python.locator('.cm-editor')).toBeVisible()
    const editor = python.locator('.cm-content')
    await editor.click()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A')
    const selection = python.locator('.cm-selectionBackground').first()
    await expect(selection).toBeVisible()
    const contrast = await selection.evaluate(node => ({
      selection: getComputedStyle(node).backgroundColor,
      editor: getComputedStyle(node.closest('.cm-editor')!).backgroundColor,
    }))
    expect(contrast.selection).not.toBe(contrast.editor)
    expect(contrast.selection).not.toBe('rgba(0, 0, 0, 0)')
    const editorBox = await python.locator('.cm-editor').boundingBox()
    const contentBox = await python.locator('.python-project-editor').boundingBox()
    expect(editorBox!.height).toBeGreaterThan(contentBox!.height - 65)
    await contained(page, page.locator('.python-header-actions'))
    await capture(page, 'python-selected-text')
    await page.keyboard.press('Escape')
    await expect(python).toBeVisible()
    for (const tab of ['Input', 'Result', 'Output', 'Script']) {
      await page.getByRole('tab', { name: tab, exact: true }).click()
      await contained(page, python)
    }
    await page.getByRole('button', { name: 'Back to workspace' }).click()
    await expect(python).not.toBeVisible()
    expect(errors).toEqual([])
  })
}

// Web e2e: permanent Session deletion from the sidebar row menu. The Host
// removes the log and the Workspace accounting; the row and the archived view
// follow the pushed removal, and a reload proves the deletion is durable.
// Keyless: the seeded sessions make no model calls.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Browser, Locator, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  acknowledgeReloadConnectionLoss, launchWebScaffold, seedSession, watchConsole, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SEED = fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url))
const COLD_ID = 'session-delete-web-e2e-cold'
const ARCHIVED_ID = 'session-delete-web-e2e-archived'

type HostApi = {
  sessionPersistence: {
    stat(id: SessionId): Promise<unknown>
    list(): Promise<readonly { header: { id: SessionId } }[]>
  }
  workspaceRegistry: {
    readonly archivedSessionIds: readonly SessionId[]
    archiveSession(sessionId: SessionId): Promise<void>
    list(): readonly { sessionIds: readonly SessionId[] }[]
  }
}

describe('web e2e: Session deletion is permanent', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  /** The seeded Host services the assertions read; the e2e bundle omits their declarations. */
  function host(): HostApi {
    return scaffold.ctx
  }

  /** Expand the Ungrouped group when rendered collapsed, then return its section. */
  async function ungroupedSection(): Promise<Locator> {
    const header = page.getByText('Ungrouped', { exact: true })
    const groupRow = header.locator('..').locator('..')
    await expect.poll(async () => {
      if (await groupRow.count() === 0) return 'absent'
      if (await groupRow.getAttribute('aria-expanded') !== 'true') {
        await header.click()
        return 'collapsed'
      }
      return 'expanded'
    }, { timeout: 15_000 }).toBe('expanded')
    return groupRow.locator('..')
  }

  /** The single visible Session row, identified by its hover-only action button. */
  function sessionRow(): Locator {
    // The action button exists in the row but is revealed only on hover, so a
    // role locator (which skips hidden nodes) would not find its owner.
    return page.getByRole('treeitem').filter({
      has: page.locator('button[aria-label^="Session actions for "]'),
    })
  }

  /** Open the row menu, confirm the deletion, and wait for both dialog and row to leave. */
  async function deleteViaDialog(): Promise<void> {
    const row = sessionRow()
    await expect.poll(() => row.count(), { timeout: 15_000 }).toBe(1)
    const actions = row.locator('button[aria-label^="Session actions for "]').first()
    await expect.poll(async () => {
      await row.hover()
      return await actions.isVisible()
    }, { timeout: 10_000 }).toBe(true)
    await actions.click()
    await page.getByRole('menuitem', { name: 'Delete session…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Delete this session?' })
    await dialog.waitFor()
    expect(await dialog.textContent()).toContain('This cannot be undone')
    await dialog.getByRole('button', { name: 'Delete permanently' }).click()
    // A refused deletion keeps the dialog open with its localized error.
    await expect.poll(() => dialog.count(), { timeout: 15_000 }).toBe(0)
    await expect.poll(() => row.count(), { timeout: 15_000 }).toBe(0)
  }

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    // One seed at a time: each test owns the single visible row.
    await seedSession(scaffold, await readFile(SEED, 'utf8'), COLD_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('deletes a cold Session and keeps it gone across reload', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-delete-cold'))
    await ungroupedSection()
    await deleteViaDialog()

    await expect.poll(
      async () => (await host().sessionPersistence.stat(brandString<SessionId>(COLD_ID))) === undefined,
      { timeout: 10_000 },
    ).toBe(true)
    expect(host().workspaceRegistry.list()
      .some(workspace => workspace.sessionIds.includes(brandString<SessionId>(COLD_ID)))).toBe(false)

    const warningStart = tripwire.warnings.length
    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    // The deleted Session is not rebuilt: no row survives the reload.
    await expect.poll(() => sessionRow().count(), { timeout: 15_000 }).toBe(0)
    await expect.poll(
      async () => (await host().sessionPersistence.list()).some(row => row.header.id === COLD_ID),
      { timeout: 10_000 },
    ).toBe(false)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it('deletes an archived Session from the archived view', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-session-delete-archived'))
    await seedSession(scaffold, await readFile(SEED, 'utf8'), ARCHIVED_ID)
    await host().workspaceRegistry.archiveSession(brandString<SessionId>(ARCHIVED_ID))
    await expect.poll(
      () => host().workspaceRegistry.archivedSessionIds.includes(brandString<SessionId>(ARCHIVED_ID)),
      { timeout: 10_000 },
    ).toBe(true)

    // Seeded after the first load: reload so the sidebar baseline carries the
    // archived row before the filter narrows to it.
    const warningStart = tripwire.warnings.length
    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)

    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Archived only', exact: true }).click()
    await ungroupedSection()
    await deleteViaDialog()

    await expect.poll(
      () => host().workspaceRegistry.archivedSessionIds.includes(brandString<SessionId>(ARCHIVED_ID)),
      { timeout: 10_000 },
    ).toBe(false)
    await expect.poll(
      async () => (await host().sessionPersistence.stat(brandString<SessionId>(ARCHIVED_ID))) === undefined,
      { timeout: 10_000 },
    ).toBe(true)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)
})

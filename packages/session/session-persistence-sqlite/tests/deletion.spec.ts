/**
 * Deletion through the SQLite provider: the Segment row, the routing record,
 * the cold archive, and the retained JSONL import source.
 * @module @deepseek-ai/dsh-session-persistence-sqlite/tests/deletion
 */

import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionInUseError, SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { generationLogPath } from '../../session-persistence-jsonl/src/format.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import { persistenceFixture } from './fixtures/persistence.ts'
import { sqliteLogs } from './fixtures/store.ts'

describe('SQLite Session deletion', () => {
  it('removes the Segment row and the routing record', async () => {
    const fixture = await persistenceFixture()
    const sqlite = await fixture.mount('sqlite')
    const header = meta('sqlite-delete', '/work')
    const writer = await sqlite.persistence.create(header)
    await writer.append(oneTurnLog())
    await writer.close()

    await expect(sqlite.persistence.delete(header.id)).resolves.toBe(true)
    expect(await sqlite.persistence.stat(header.id)).toBeUndefined()
    expect(await sqlite.persistence.list()).toEqual([])
    await expect(sqlite.persistence.open(header.id, 'read'))
      .rejects.toBeInstanceOf(SessionPersistenceNotFoundError)
    // The routing record is what makes `list()` report a lost store, so it
    // must not outlive the row.
    const markers = (await readdir(join(fixture.root, '.segments'))).filter(name => name.endsWith('.json'))
    expect(markers).toEqual([])
  })

  it('keeps the Session listed when the row removal fails after the marker is gone', async () => {
    const fixture = await persistenceFixture()
    const sqlite = await fixture.mount('sqlite')
    const header = meta('marker-crash-window', '/work')
    const writer = await sqlite.persistence.create(header)
    await writer.append(oneTurnLog())
    await writer.close()

    // The crash window the ordering must survive: the routing record is
    // unlinked and synced, then the row commit fails. The Session stays a
    // fully usable unmarked SQLite row rather than a marker without a row,
    // which `list()` would report as the whole store missing a Session.
    const internal = sqlite.persistence as never as {
      sqlite: { remove(id: SessionId, signal?: AbortSignal): Promise<boolean> }
    }
    const remove = vi.spyOn(internal.sqlite, 'remove').mockRejectedValueOnce(new Error('crash before the row commit'))
    await expect(sqlite.persistence.delete(header.id)).rejects.toThrow('crash before the row commit')
    const markers = (await readdir(join(fixture.root, '.segments'))).filter(name => name.endsWith('.json'))
    expect(markers).toEqual([])
    expect((await sqlite.persistence.list()).map(row => row.header.id)).toEqual([header.id])
    remove.mockRestore()

    await expect(sqlite.persistence.delete(header.id)).resolves.toBe(true)
    expect(await sqlite.persistence.stat(header.id)).toBeUndefined()
  })

  it('removes the retained JSONL import source so the Session cannot resurrect', async () => {
    const fixture = await persistenceFixture()
    const header = meta('imported-delete', '/workspace')
    const jsonl = await fixture.mount('jsonl')
    const writer = await jsonl.persistence.create(header)
    await writer.append(oneTurnLog())
    await writer.close()
    await jsonl.context.fiber.dispose()
    const sourcePath = generationLogPath(fixture.root, header.cwd, header.id, header.version, 'none')
    const source = await readFile(sourcePath)

    const sqlite = await fixture.mount('sqlite')
    // Opening imports the history and retains the source bytes.
    const imported = await sqlite.persistence.open(header.id, 'read')
    await imported.close()
    await expect(readFile(sourcePath)).resolves.toEqual(source)

    await expect(sqlite.persistence.delete(header.id)).resolves.toBe(true)
    expect(await sqlite.persistence.stat(header.id)).toBeUndefined()
    // The provider's `stat`/`list`/`open` fall back to the JSONL artifact, so a
    // retained source would bring the deleted Session straight back.
    await expect(readFile(sourcePath)).rejects.toMatchObject({ code: 'ENOENT' })

    // A re-created identity starts from a new log, not the imported history.
    const again = await sqlite.persistence.create(meta('imported-delete', '/workspace'))
    await again.append(oneTurnLog())
    await again.close()
    const recreated = await sqlite.persistence.open(header.id, 'read')
    expect((await recreated.read()).events.map(event => event.seq)).toEqual(oneTurnLog().map(event => event.seq))
    await recreated.close()
  })


  it('deletes a Session whose header cannot be decoded', async () => {
    const fixture = await persistenceFixture()
    const sqlite = await fixture.mount('sqlite')
    const header = meta('corrupt-delete', '/work')
    const writer = await sqlite.persistence.create(header)
    await writer.append(oneTurnLog())
    await writer.close()
    const db = new DatabaseSync(join(fixture.root, '.segments', 'sessions.sqlite'))
    try {
      db.prepare('UPDATE sessions SET header = ? WHERE session_id = ?').run('not a header', header.id)
    } finally {
      db.close()
    }
    // The damage is real: a normal read refuses.
    await expect(sqlite.persistence.stat(header.id)).rejects.toThrow()
    // Deleting does not need the header.
    await expect(sqlite.persistence.delete(header.id)).resolves.toBe(true)
    expect(await sqlite.persistence.list()).toEqual([])
  })

  it('checks open handles before removing the retained import source', async () => {
    const fixture = await persistenceFixture()
    const header = meta('held-import', '/workspace')
    const jsonl = await fixture.mount('jsonl')
    const writer = await jsonl.persistence.create(header)
    await writer.append(oneTurnLog())
    await writer.close()
    await jsonl.context.fiber.dispose()
    const sourcePath = generationLogPath(fixture.root, header.cwd, header.id, header.version, 'none')

    const sqlite = await fixture.mount('sqlite')
    const reader = await sqlite.persistence.open(header.id, 'read')
    try {
      await expect(sqlite.persistence.delete(header.id)).rejects.toBeInstanceOf(SessionInUseError)
      // Nothing destructive ran: the retained source is still the import copy.
      await expect(readFile(sourcePath)).resolves.toBeDefined()
    } finally {
      await reader.close()
    }
    await expect(sqlite.persistence.delete(header.id)).resolves.toBe(true)
    await expect(readFile(sourcePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports no removal for an absent store or an unknown id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-remove-'))
    try {
      const store = sqliteLogs(join(root, 'sessions.sqlite'), root)
      const id = brandString<SessionId>('absent-id')
      // No database file yet: the store has nothing to remove or probe.
      await expect(store.hasRow(id)).resolves.toBe(false)
      await expect(store.remove(id)).resolves.toBe(false)
      await store.start()
      // The file exists but no identity row does.
      await expect(store.remove(id)).resolves.toBe(false)
      await store.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('removes a cold archive together with the identity row', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-sqlite-cold-remove-'))
    const path = join(root, 'sessions.sqlite')
    const archiveDir = `${path}.cold`
    const id = brandString<SessionId>('cold-remove')
    try {
      const seed = sqliteLogs(path, root)
      await seed.start()
      const handle = await seed.create(meta('cold-remove', '/work'))
      await handle.append(oneTurnLog())
      await handle.flush()
      await handle.close()
      await seed.close()

      const db = new DatabaseSync(path)
      const store = sqliteLogs(path, root, { coldAfterDays: 7 })
      try {
        await store.start()
        await expect.poll(
          () => db.prepare('SELECT count(*) AS count FROM cold_segments').get()?.count,
        ).toBe(1)
        expect((await readdir(archiveDir)).length).toBeGreaterThan(0)

        await expect(store.remove(id)).resolves.toBe(true)
        expect(await store.stat(id)).toBeUndefined()
        expect(await readdir(archiveDir)).toEqual([])
      } finally {
        await store.close()
        if (db.isOpen) db.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

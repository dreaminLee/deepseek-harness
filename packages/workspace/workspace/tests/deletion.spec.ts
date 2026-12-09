/**
 * Session deletion orchestration: ordering, refusal, cascade, and partial failure.
 * @module @deepseek-ai/dsh-workspace/tests/deletion
 */

import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SESSION_FORMAT_VERSION, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { SessionInUseError, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SessionDeletion, {
  SessionDeletionActiveError,
  SessionDeletionBlockedError,
  SessionDeletionFailedError,
  SessionDeletionInProgressError,
  SessionDeletionLiveError,
  SessionDeletionPartialError,
} from '../src/deletion.ts'

const header = (id: string, extra: Partial<SessionHeader> = {}): SessionHeader => ({
  version: SESSION_FORMAT_VERSION,
  id: brandString<SessionId>(id),
  createdAt: 1,
  isSeeded: false,
  ...extra,
})

/** One fake Session store: the ids this process still holds live. */
interface FakeStore {
  live: Set<SessionId>
}

interface Fixture {
  readonly ctx: Context
  readonly deleted: SessionId[]
  readonly removeSession: ReturnType<typeof vi.fn>
  readonly beginSessionDeletion: ReturnType<typeof vi.fn>
  readonly releaseSessionDeletion: ReturnType<typeof vi.fn>
  readonly emitDeleted: SessionId[]
  readonly store: FakeStore
}

const contexts: Context[] = []

/**
 * The plugin's whole persistence surface over a fixed snapshot list. A real
 * `SessionPersistence` subclass (not a cast) keeps the seam's signatures honest:
 * the compiler rejects a double that drifts from them.
 */
class FakePersistence extends SessionPersistence {
  readonly deleted: SessionId[] = []

  constructor(ctx: Context, private readonly snapshots: SessionPersistenceSnapshot[],
    private readonly failure: ((id: SessionId) => unknown) | undefined) {
    super(ctx)
  }

  create(): ReturnType<SessionPersistence['create']> {
    return Promise.reject(new Error('the deletion service never creates a Session'))
  }

  open(): ReturnType<SessionPersistence['open']> {
    return Promise.reject(new Error('the deletion service never opens a Session'))
  }

  async flush(): Promise<void> {}

  stat(id: SessionId): ReturnType<SessionPersistence['stat']> {
    return Promise.resolve(this.snapshots.find(row => row.header.id === id))
  }

  list(): ReturnType<SessionPersistence['list']> {
    return Promise.resolve(this.snapshots)
  }

  async delete(id: SessionId): Promise<boolean> {
    const failure = this.failure?.(id)
    if (failure !== undefined) throw failure
    this.deleted.push(id)
    return true
  }
}

afterEach(async () => {
  const results = await Promise.allSettled(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const result of results) if (result.status === 'rejected') throw result.reason
})

/**
 * Mount the service over fake persistence, registry, and store services.
 * @param sessions - headers the fake persistence lists.
 * @param options - live ids and an optional delete failure.
 * @returns handles for assertions.
 */
async function mountDeletion(
  sessions: readonly SessionHeader[],
  options: {
    live?: readonly string[]
    deleteFailure?: (id: SessionId) => Error | undefined
    /** Omit the Session store, for compositions that delete without one. */
    sessions?: false
  } = {},
  plugin: typeof SessionDeletion = SessionDeletion,
): Promise<Fixture> {
  const ctx = new Context()
  contexts.push(ctx)
  let deleted: SessionId[] = []
  const emitDeleted: SessionId[] = []
  const store: FakeStore = { live: new Set((options.live ?? []).map(id => brandString<SessionId>(id))) }
  const snapshots: SessionPersistenceSnapshot[] = sessions.map(entry => ({
    header: entry,
    revision: brandString(`rev-${entry.id}`) as SessionPersistenceSnapshot['revision'],
  }))
  const persistence = new FakePersistence(ctx, snapshots, options.deleteFailure)
  deleted = persistence.deleted
  if (options.sessions !== false) {
    ctx.provide('sessions', {
      get: (id: SessionId) => store.live.has(id) ? { id } : undefined,
      list: () => [...store.live].map(id => ({ id })),
    } as never)
  }
  const removeSession = vi.fn(async (id: SessionId) => {
    snapshots.splice(snapshots.findIndex(row => row.header.id === id), 1)
    return true
  })
  const beginSessionDeletion = vi.fn(async () => {})
  const releaseSessionDeletion = vi.fn(() => {})
  ctx.provide('workspaceRegistry', { removeSession, beginSessionDeletion, releaseSessionDeletion } as never)
  ctx.on('session/deleted', ({ sessionId }) => { emitDeleted.push(sessionId) })
  await ctx.plugin(plugin)
  return { ctx, deleted, removeSession, beginSessionDeletion, releaseSessionDeletion, emitDeleted, store }
}

describe('SessionDeletion', () => {
  it('deletes a cold Session, removes its accounting, and notifies once', async () => {
    const fixture = await mountDeletion([header('cold')])
    const result = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('cold') })

    expect(result.deletedSessionIds).toEqual(['cold'])
    expect(fixture.deleted).toEqual(['cold'])
    expect(fixture.removeSession).toHaveBeenCalledWith('cold')
    // The recovery intent lands before the log removal; the in-flight guard is
    // released once the attempt settles.
    expect(fixture.beginSessionDeletion).toHaveBeenCalledWith('cold')
    expect(fixture.releaseSessionDeletion).toHaveBeenCalledWith('cold')
    expect(fixture.beginSessionDeletion.mock.invocationCallOrder[0])
      .toBeLessThan(fixture.removeSession.mock.invocationCallOrder[0]!)
    expect(fixture.emitDeleted).toEqual(['cold'])
  })

  it('resolves an already absent Session without writing', async () => {
    const fixture = await mountDeletion([])
    const result = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('gone') })

    expect(result.deletedSessionIds).toEqual([])
    expect(fixture.deleted).toEqual([])
    expect(fixture.removeSession).not.toHaveBeenCalled()
  })

  it('refuses while any target still runs work, before deleting anything', async () => {
    const fixture = await mountDeletion([header('busy')])
    fixture.ctx.on('workspace/session-activity', async ({ sessionId }, next) => [
      ...await next(),
      { kind: 'turn', sessionId },
    ])

    await expect(fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('busy') }))
      .rejects.toBeInstanceOf(SessionDeletionActiveError)
    expect(fixture.deleted).toEqual([])
    expect(fixture.removeSession).not.toHaveBeenCalled()
  })

  it('deletes subagent descendants before their parent and leaves ordinary forks alone', async () => {
    const fixture = await mountDeletion([
      header('parent'),
      header('child', { origin: 'subagent', parentSession: brandString<SessionId>('parent') }),
      header('grandchild', { origin: 'subagent', parentSession: brandString<SessionId>('child') }),
      header('fork', { origin: 'side', parentSession: brandString<SessionId>('parent') }),
    ])
    const result = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('parent') })

    expect(result.deletedSessionIds).toEqual(['grandchild', 'child', 'parent'])
    expect(fixture.deleted).toEqual(['grandchild', 'child', 'parent'])
    expect(result.deletedSessionIds).not.toContain('fork')
  })

  it('releases a live Session and waits for it to leave the store', async () => {
    const fixture = await mountDeletion([header('live')], { live: ['live'] })
    const release = vi.fn(({ sessionId }: { sessionId: SessionId }) => {
      fixture.store.live.delete(sessionId)
    })
    fixture.ctx.on('session/releasing', release)

    const result = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('live') })

    expect(release).toHaveBeenCalledTimes(1)
    expect(result.deletedSessionIds).toEqual(['live'])
    expect(fixture.deleted).toEqual(['live'])
  })

  it('stops when the released Session stays live', async () => {
    /** The shipped timeout is five seconds; the refusal itself is what this test pins. */
    class ImpatientDeletion extends SessionDeletion {
      protected override readonly releaseTimeoutMs = 50
    }
    const fixture = await mountDeletion([header('stuck')], { live: ['stuck'] }, ImpatientDeletion)
    fixture.ctx.on('session/releasing', () => {})

    await expect(fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('stuck') }))
      .rejects.toBeInstanceOf(SessionDeletionLiveError)
    expect(fixture.deleted).toEqual([])
  })

  it('stops when a pre-cleanup hook refuses', async () => {
    const fixture = await mountDeletion([header('blocked')])
    fixture.ctx.on('session/deleting', () => { throw new Error('chat binding is active') })

    await expect(fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('blocked') }))
      .rejects.toBeInstanceOf(SessionDeletionBlockedError)
    expect(fixture.deleted).toEqual([])
  })

  it('names what was already removed when a later target fails', async () => {
    const fixture = await mountDeletion(
      [
        header('parent'),
        header('child', { origin: 'subagent', parentSession: brandString<SessionId>('parent') }),
      ],
      { deleteFailure: id => id === 'parent' ? new Error('storage is gone') : undefined },
    )

    const failure = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('parent') })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionDeletionPartialError)
    expect((failure as SessionDeletionPartialError).deletedSessionIds).toEqual(['child'])
    expect(fixture.emitDeleted).toEqual(['child'])
  })

  it('refuses a concurrent deletion of the same Session', async () => {
    let release: (() => void) | undefined
    const fixture = await mountDeletion([header('once')])
    fixture.ctx.on('session/deleting', async () => {
      await new Promise<void>((resolve) => { release = resolve })
    })

    const first = fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('once') })
    await vi.waitFor(() => { expect(release).toBeDefined() })
    await expect(fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('once') }))
      .rejects.toBeInstanceOf(SessionDeletionInProgressError)
    release?.()
    await expect(first).resolves.toMatchObject({ deletedSessionIds: ['once'] })
  })

  it('reports a held reader as a retryable in-use failure', async () => {
    const id = brandString<SessionId>('held')
    const fixture = await mountDeletion([header('held')], { deleteFailure: () => new SessionInUseError(id) })

    const failure = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: id }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionDeletionFailedError)
    expect((failure as SessionDeletionFailedError).reason).toBe('in-use')
    expect(fixture.deleted).toEqual([])
    expect(fixture.removeSession).not.toHaveBeenCalled()
  })

  it('reports a storage failure distinctly when nothing was deleted', async () => {
    const id = brandString<SessionId>('unreadable')
    const fixture = await mountDeletion([header('unreadable')], { deleteFailure: () => new Error('disk is full') })

    const failure = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: id }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionDeletionFailedError)
    expect((failure as SessionDeletionFailedError).reason).toBe('storage')
    expect(fixture.deleted).toEqual([])
    // The intent stays: startup recovery checks the stored log and clears it
    // when the log is still there, or finishes accounting when it is gone.
    expect(fixture.beginSessionDeletion).toHaveBeenCalledWith('unreadable')
    // The guard is released even on failure, so the retained intent stays
    // resolvable by later registry operations.
    expect(fixture.releaseSessionDeletion).toHaveBeenCalledWith('unreadable')
  })

  it('carries the releasing listener refusal instead of an aggregate error', async () => {
    const fixture = await mountDeletion([header('racing')])
    fixture.ctx.on('session/releasing', () => { throw new Error('the turn started again') })

    const failure = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('racing') })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionDeletionLiveError)
    expect(String((failure as SessionDeletionLiveError).cause)).toContain('the turn started again')
    expect(fixture.deleted).toEqual([])
  })

  it('contains a throwing session/deleted listener so the deletion still resolves', async () => {
    const fixture = await mountDeletion([header('noisy')])
    fixture.ctx.on('session/deleted', () => { throw new Error('listener exploded') })

    await expect(fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('noisy') }))
      .resolves.toEqual({ deletedSessionIds: ['noisy'] })
    expect(fixture.deleted).toEqual(['noisy'])
  })

  it('names the target as deleted when only its accounting cleanup fails', async () => {
    const fixture = await mountDeletion([header('accounted')])
    fixture.removeSession.mockRejectedValueOnce(new Error('registry write failed'))

    const failure = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('accounted') })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionDeletionPartialError)
    expect((failure as SessionDeletionPartialError).deletedSessionIds).toEqual(['accounted'])
    // The log is gone, so derived consumers must hear about it even though the
    // accounting cleanup failed and only the intent can finish that part.
    expect(fixture.deleted).toEqual(['accounted'])
  })

  it('accepts a cancellation signal and still deletes a cold Session', async () => {
    const fixture = await mountDeletion([header('signalled')])
    const controller = new AbortController()
    await expect(fixture.ctx.sessionDeletion.deleteSession({
      sessionId: brandString<SessionId>('signalled'),
      signal: controller.signal,
    })).resolves.toEqual({ deletedSessionIds: ['signalled'] })
  })

  it('ignores a subagent row that records no parent', async () => {
    const fixture = await mountDeletion([
      header('root'),
      header('orphan', { origin: 'subagent' }),
    ])
    const result = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('root') })
    expect(result.deletedSessionIds).toEqual(['root'])
    expect(fixture.deleted).toEqual(['root'])
  })

  it('walks a self-parented subagent once', async () => {
    const fixture = await mountDeletion([
      header('loop', { origin: 'subagent', parentSession: brandString<SessionId>('loop') }),
    ])
    const result = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('loop') })
    expect(result.deletedSessionIds).toEqual(['loop'])
  })

  it('deletes without a Session store in the composition', async () => {
    const fixture = await mountDeletion([header('storeless')], { sessions: false })
    await expect(fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('storeless') }))
      .resolves.toEqual({ deletedSessionIds: ['storeless'] })
  })

  it('reports a partial subtree when a later pre-cleanup refuses', async () => {
    const fixture = await mountDeletion([
      header('parent'),
      header('child', { origin: 'subagent', parentSession: brandString<SessionId>('parent') }),
    ])
    fixture.ctx.on('session/deleting', ({ sessionId }) => {
      if (sessionId === brandString<SessionId>('parent')) throw new Error('parent is still referenced')
    })
    const failure = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('parent') })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionDeletionPartialError)
    expect((failure as SessionDeletionPartialError).deletedSessionIds).toEqual(['child'])
  })

  it('describes a non-Error release refusal without throwing', async () => {
    const fixture = await mountDeletion([header('string-refusal')])
    fixture.ctx.on('session/releasing', () => { throw 'refused by policy' })
    const failure = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('string-refusal') })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionDeletionLiveError)
    expect((failure as Error).message).toContain('refused by policy')
  })

  it('falls back to a stable description for an opaque release refusal', async () => {
    const fixture = await mountDeletion([header('opaque-refusal')])
    fixture.ctx.on('session/releasing', () => { throw { code: 'opaque' } })
    const failure = await fixture.ctx.sessionDeletion.deleteSession({ sessionId: brandString<SessionId>('opaque-refusal') })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(SessionDeletionLiveError)
    expect((failure as Error).message).toContain('unknown failure')
  })
})

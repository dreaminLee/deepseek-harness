/**
 * Session deletion orchestration (`ctx.sessionDeletion`): release the live
 * runtime, let subsystems drop their durable references, delete the stored log,
 * and remove the Workspace accounting — in that order, so no step can leave a
 * Session that is half-present.
 *
 * Mounted beside `@deepseek-ai/dsh-workspace`; the persistence seam owns the
 * log removal itself, and the registry owns the accounting removal.
 * @module @deepseek-ai/dsh-workspace/deletion
 */

import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError, SessionInUseError } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { WorkspaceRegistry } from './index.ts'
import type { SessionActivity } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionDeletion: SessionDeletion
  }
}

/** How long a release may take before the Session is reported as still live. */
const DEFAULT_RELEASE_TIMEOUT_MS = 5000
/** Poll interval while waiting for a released Session to leave the store. */
const RELEASE_POLL_MS = 50

/**
 * One deletion request.
 */
export interface SessionDeletionRequest {
  /** The stored Session to delete. Subagent-origin descendants are included. */
  readonly sessionId: SessionId
  /** Optional cancellation observed before any destructive work starts. */
  readonly signal?: AbortSignal
}

/** Sessions this call removed, in the order they were deleted (children first). */
export interface SessionDeletionResult {
  /** Every Session identity the call removed or confirmed absent. */
  readonly deletedSessionIds: readonly SessionId[]
}

/** A target still runs work, so deletion was refused before writing anything. */
export class SessionDeletionActiveError extends Error {
  /**
   * @param sessionId - the active Session.
   * @param activity - what the providers reported as still running.
   */
  constructor(readonly sessionId: SessionId, readonly activity: readonly SessionActivity[]) {
    super(`cannot delete session '${sessionId}': the session is active (${activity.map(entry => entry.kind).join(', ')})`)
    this.name = 'SessionDeletionActiveError'
  }
}

/** A target stayed live after the release request, so its log was not touched. */
export class SessionDeletionLiveError extends Error {
  /**
   * @param sessionId - the Session that could not be released.
   * @param cause - the releasing listener's own refusal, when there was one.
   */
  constructor(readonly sessionId: SessionId, override readonly cause?: unknown) {
    const detail = cause === undefined ? '' : ` (${describeFailure(cause)})`
    super(`cannot delete session '${sessionId}': the session could not be released${detail}`)
    this.name = 'SessionDeletionLiveError'
  }
}

/** Why a Session's log could not be removed. */
export type SessionDeletionFailureReason = 'in-use' | 'storage'

/** The first target's log could not be removed, so nothing in this subtree was deleted. */
export class SessionDeletionFailedError extends Error {
  /**
   * @param sessionId - the requested Session.
   * @param reason - whether another writer/reader holds it or the storage failed.
   * @param cause - the persistence failure.
   */
  constructor(
    readonly sessionId: SessionId,
    readonly reason: SessionDeletionFailureReason,
    override readonly cause: unknown,
  ) {
    super(`cannot delete session '${sessionId}': ${String(cause)}`)
    this.name = 'SessionDeletionFailedError'
  }
}

/** Another deletion of the same Session is already running. */
export class SessionDeletionInProgressError extends Error {
  /** @param sessionId - the Session already being deleted. */
  constructor(readonly sessionId: SessionId) {
    super(`session '${sessionId}' is already being deleted`)
    this.name = 'SessionDeletionInProgressError'
  }
}

/** A subsystem's pre-cleanup hook refused, so deletion stopped before the log was removed. */
export class SessionDeletionBlockedError extends Error {
  /**
   * @param sessionId - the Session whose cleanup hook refused.
   * @param cause - the hook's own failure.
   */
  constructor(readonly sessionId: SessionId, override readonly cause: unknown) {
    super(`cannot delete session '${sessionId}': ${String(cause)}`)
    this.name = 'SessionDeletionBlockedError'
  }
}

/** Part of a subtree was deleted before a later target failed. */
export class SessionDeletionPartialError extends Error {
  /**
   * @param sessionId - the requested Session.
   * @param deletedSessionIds - targets already removed.
   * @param cause - the failure that stopped the remaining work.
   */
  constructor(
    readonly sessionId: SessionId,
    readonly deletedSessionIds: readonly SessionId[],
    override readonly cause: unknown,
  ) {
    super(`session '${sessionId}' was only partly deleted: ${String(cause)}`)
    this.name = 'SessionDeletionPartialError'
  }
}

/**
 * Orchestrates permanent deletion of one Session subtree.
 *
 * The order is load-bearing: activity is checked for every target before any
 * write, every target is released before any log is removed, and each target's
 * pre-cleanup runs before its own log. A refused or failed step leaves the
 * remaining targets untouched and names what already succeeded.
 */
export class SessionDeletion extends Service {
  static inject = ['sessionPersistence']

  /** How long one release may take before the Session is reported as still live. */
  protected readonly releaseTimeoutMs: number = DEFAULT_RELEASE_TIMEOUT_MS

  /** The persistence seam that owns the stored log. */
  private readonly persistence: SessionPersistence
  /** Session identities with a deletion in flight. */
  private readonly inFlight = new Set<SessionId>()

  /**
   * @param ctx - the owning plugin context.
   */
  constructor(ctx: Context) {
    super(ctx, 'sessionDeletion')
    this.persistence = ctx.sessionPersistence
  }

  /**
   * Delete one stored Session and its subagent-origin descendants.
   *
   * Refuses, without writing, while any target still runs work or stays live
   * after the release request. An already absent Session resolves with an empty
   * result, so retrying a completed deletion is safe.
   * @param request - the Session to delete and optional cancellation.
   * @returns the identities this call removed.
   * @throws {SessionDeletionActiveError} when a target still runs work.
   * @throws {SessionDeletionLiveError} when a target cannot be released.
   * @throws {SessionDeletionInProgressError} on a concurrent deletion of a target.
   * @throws {SessionDeletionBlockedError} when a cleanup hook refuses.
   * @throws {SessionDeletionFailedError} when the first target's log cannot be removed.
   * @throws {SessionDeletionPartialError} when a later target fails after earlier ones were removed.
   */
  async deleteSession(request: SessionDeletionRequest): Promise<SessionDeletionResult> {
    const { sessionId, signal } = request
    signal?.throwIfAborted()
    if (await this.persistence.stat(sessionId, { ...signal === undefined ? {} : { signal } }) === undefined) {
      return { deletedSessionIds: [] }
    }
    const targets = await this.collectTargets(sessionId)
    for (const target of targets) {
      if (this.inFlight.has(target)) throw new SessionDeletionInProgressError(target)
    }
    for (const target of targets) this.inFlight.add(target)
    try {
      await this.assertIdle(targets)
      signal?.throwIfAborted()
      for (const target of targets) await this.release(target, signal)
      return await this.remove(sessionId, targets, signal)
    } finally {
      for (const target of targets) this.inFlight.delete(target)
    }
  }

  /**
   * Collect the subtree in deletion order: every subagent descendant before the
   * Session that spawned it. Ordinary forks and side conversations are
   * independent Sessions and stay.
   * @param root - the requested Session.
   * @returns target identities, children before parents.
   */
  private async collectTargets(root: SessionId): Promise<SessionId[]> {
    const rows = await this.persistence.list()
    const children = new Map<SessionId, SessionId[]>()
    for (const row of rows) {
      if (row.header.origin !== 'subagent') continue
      const parent = row.header.parentSession
      if (parent === undefined) continue
      const siblings = children.get(parent) ?? []
      siblings.push(row.header.id)
      children.set(parent, siblings)
    }
    const ordered: SessionId[] = []
    const visited = new Set<SessionId>()
    const walk = (id: SessionId): void => {
      if (visited.has(id)) return
      visited.add(id)
      for (const child of children.get(id) ?? []) walk(child)
      ordered.push(id)
    }
    walk(root)
    return ordered
  }

  /**
   * Ask every activity provider whether a target still runs work.
   * @param targets - Sessions in deletion order.
   * @throws {SessionDeletionActiveError} naming the first active target.
   */
  private async assertIdle(targets: readonly SessionId[]): Promise<void> {
    for (const target of targets) {
      const activity = await this.ctx.waterfall(
        'workspace/session-activity',
        { sessionId: target },
        () => Promise.resolve<SessionActivity[]>([]),
      )
      if (activity.length > 0) throw new SessionDeletionActiveError(target, activity)
    }
  }

  /**
   * Ask the runtime owners to release one Session, then wait for it to leave
   * the session store. An idle Agent keeps its write handle, so nothing may be
   * deleted before this settles.
   * @param sessionId - the Session to release.
   * @param signal - optional cancellation observed between polls.
   * @throws {SessionDeletionLiveError} when the Session stays live past the timeout.
   */
  private async release(sessionId: SessionId, signal?: AbortSignal): Promise<void> {
    try {
      await this.ctx.parallel('session/releasing', { sessionId })
    } catch (error: unknown) {
      // Cordis always aggregates parallel listener failures; the refusal itself
      // is what tells the caller the Session started running again.
      throw new SessionDeletionLiveError(sessionId, listenerFailure(error))
    }
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) return
    const deadline = Date.now() + this.releaseTimeoutMs
    while (sessions.get(sessionId) !== undefined) {
      signal?.throwIfAborted()
      if (Date.now() >= deadline) throw new SessionDeletionLiveError(sessionId)
      await new Promise(resolve => setTimeout(resolve, RELEASE_POLL_MS))
    }
  }

  /**
   * Remove each target's log, accounting, and derived references, children first.
   * @param root - the Session the caller asked to delete.
   * @param targets - Sessions in deletion order.
   * @param signal - optional cancellation observed before each target.
   * @returns the identities whose log removal committed.
   */
  private async remove(
    root: SessionId,
    targets: readonly SessionId[],
    signal?: AbortSignal,
  ): Promise<SessionDeletionResult> {
    const removed: SessionId[] = []
    for (const target of targets) {
      signal?.throwIfAborted()
      try {
        await this.ctx.parallel('session/deleting', { sessionId: target })
      } catch (error) {
        // Nothing below this step ran for the target, so the refusal is clean
        // unless an earlier target in the subtree was already removed.
        const refusal = listenerFailure(error)
        throw removed.length === 0
          ? new SessionDeletionBlockedError(target, refusal)
          : new SessionDeletionPartialError(root, removed, refusal)
      }
      try {
        // The recovery intent lands before the destructive step: if the process
        // dies between the log removal and the accounting cleanup, startup sees
        // the marker, finds the log gone, and finishes the cleanup.
        await this.registry()?.beginSessionDeletion(target)
        await this.persistence.delete(target, { ...signal === undefined ? {} : { signal } })
      } catch (error) {
        // Keep the intent: startup recovery reads the stored log and decides
        // whether to drop the marker (the log is still there) or finish the
        // accounting cleanup (the log is already gone, e.g. the failure came
        // from a post-unlink fsync). Clearing it here could leave stale
        // accounting when the log deletion actually committed.
        const failure = listenerFailure(error)
        // Distinguish "nothing was deleted" from "part of the subtree is gone",
        // and in-use (retry once the reader closes) from a storage failure.
        throw removed.length === 0
          ? new SessionDeletionFailedError(root, failureReason(failure), failure)
          : new SessionDeletionPartialError(root, removed, failure)
      } finally {
        // Settle this process's in-flight guard in both outcomes. A failed
        // attempt keeps the persisted intent for recovery; leaving the guard
        // behind would make every later registry operation skip that intent.
        this.registry()?.releaseSessionDeletion(target)
      }
      // The log is gone at this point: the target counts as deleted even when
      // the accounting cleanup below fails, and the recoverable intent finishes
      // it. The deletion notice must still reach the derived consumers, because
      // only the registry accounting is recoverable — schedule, the API list,
      // and the projection cache have no journal of their own.
      removed.push(target)
      this.emitDeleted(target)
      try {
        await this.registry()?.removeSession(target)
      } catch (error) {
        throw new SessionDeletionPartialError(root, removed, listenerFailure(error))
      }
    }
    return { deletedSessionIds: removed }
  }

  /** The mounted Workspace registry, when the composition includes one. */
  private registry(): WorkspaceRegistry | undefined {
    return this.ctx.get('workspaceRegistry')
  }

  /**
   * Emit the deletion notice without letting a listener's synchronous throw
   * turn an already-committed deletion into a failed call.
   * @param sessionId - the Session whose log was just removed.
   */
  private emitDeleted(sessionId: SessionId): void {
    try {
      this.ctx.emit('session/deleted', { sessionId })
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `session '${sessionId}' was deleted, but a session/deleted listener failed: ${String(error)}`,
      )
    }
  }
}

/**
 * A short human-readable failure for a message, safe for non-Error values.
 * @param cause - the failure to describe.
 * @returns its message or a stable fallback.
 */
function describeFailure(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  return typeof cause === 'string' ? cause : 'unknown failure'
}

/**
 * Cordis aggregates parallel listener failures; one inner failure is the refusal itself.
 * @param error - the aggregate or the original failure.
 * @returns the single inner failure, or the aggregate when it carries several.
 */
function listenerFailure(error: unknown): unknown {
  return error instanceof AggregateError && error.errors.length === 1 ? error.errors[0] : error
}

/**
 * Classify a persistence failure for the caller.
 * @param error - an unwrapped persistence failure.
 * @returns `in-use` for held ownership, `storage` for everything else.
 */
function failureReason(error: unknown): SessionDeletionFailureReason {
  return error instanceof SessionInUseError || error instanceof SessionAlreadyOwnedError ? 'in-use' : 'storage'
}

export default SessionDeletion

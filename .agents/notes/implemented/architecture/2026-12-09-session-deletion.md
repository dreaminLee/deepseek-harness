# Agent Note: Session deletion is permanent and reference-aware

Status: implemented

English | [中文](2026-12-09-session-deletion.zh.md)

## Problem

A stored Session could be archived but never deleted. Archiving is recoverable and only hides a row under a filter, so a conversation that must actually disappear — a throwaway test, a shared machine, a private transcript — had no path out of the store. The persistence seam had no delete at all, the JSONL backend had no artifact removal, and the SQLite backend shares segment rows between forks. Several subsystems also keep their own references to a Session id: scheduled tasks, IM bindings, LiveShare records, CUA grants, spilled tool output, and client-side drafts.

## Decision

Deletion permanently removes the stored log, the Workspace accounting, and the references this product owns. The product decisions are:

1. No trash and no undo. The action is confirmed once and cannot be reversed.
2. Subagent-origin descendants are deleted with their source; ordinary forks and side conversations are independent Sessions and stay.
3. SQLite deletion is logical. The identity row, routing record, cold archive, and retained JSONL import source go; segment, path, event, and derived rows stay because forks share them and the append-only schema refuses their deletion. Reclaiming bytes is an offline store rebuild.
4. A Session that still runs work is refused, never stopped. Turns, background jobs, subagents, and active reminders are checked before anything is written, and the client turns the refusal into a read-only report rather than a "stop and delete" choice.
5. Only the owner may delete. The endpoint is owner-only in shared-viewer deployments.
6. Shared assets are kept: attachments, Git worktrees, and chat history in other apps are not touched.

The layers:

- **Seam.** `SessionPersistence.delete(id)` claims write ownership and the backend's lease before removing anything, never decodes the log, and resolves `false` for an absent Session. The JSONL backend renames the Session directory to a marked tombstone in one atomic step and then removes it; the tombstone carries a marker file, and a reserved-prefix guard keeps a legitimate id from ever being classified as one. The SQLite provider checks ownership and open handles before removing the retained JSONL source, deletes the identity row by id even when its header is corrupt, and removes the routing record on every path.
- **Orchestration.** `SessionDeletion.deleteSession` collects the subtree, checks activity for every target, releases idle Agents through `session/releasing` and waits for them to leave the store, then deletes children before parents. Each target runs `session/deleting` (awaited pre-cleanup) before its log, removes the log, emits `session/deleted` as soon as the log is gone, and then removes the accounting. Emitting before the accounting cleanup matters because only the registry has a recovery journal; schedule, the API list, and the projection cache must hear about the deletion even when the cleanup fails and the call reports a partial result. The emitter logs and contains listener failures so a committed deletion cannot surface as a failure.
- **Recovery.** Before the log is removed the registry persists a `delete-session` intent in `pendingMutation`. Startup resolves it against the stored log: a log that still exists means the deletion never committed (only the intent goes), a missing log finishes the accounting cleanup, and an unreadable store leaves the intent for a later attempt. In-flight intents are not resolved by unrelated registry operations.
- **Remote and client.** `workspace/deleteSession` answers with every removed identity and stable failure codes (`workspace/session-active`, `session/live`, `session/in-use`, `session/delete-failed`, `session/delete-partial`, `session/delete-unsupported`). The client asks in a dialog that states the retention boundary, reports running work instead of offering to stop it, settles a partial removal with a count notice, and keeps a retryable refusal open with its error.
- **Retained references.** `session/deleting` is the awaited hook for references that must not outlive the Session; `session/deleted` is the best-effort notice. The shipped composition implements scheduled-task cleanup; IM bindings, LiveShare records, CUA grants, spilled files, and client drafts are documented as retained and are a provider's responsibility when those plugins are mounted.

## Alternatives considered

- **Soft delete only.** Rejected: the requirement was to remove the Session, not hide it again.
- **Physical reclamation in SQLite.** Deferred: forks share segment rows and the append-only triggers refuse deletion; logical deletion satisfies "not findable" without a store rewrite.
- **Stop-and-delete.** Rejected: implicitly stopping a turn or a reminder is a different product decision and would make the destructive action reach work the user did not intend to lose.
- **Name-only tombstones.** Rejected: a legitimate Session id that starts with the tombstone prefix would be hidden and swept; the marker and the reserved-prefix guard close that hole.
- **A deletion journal for every consumer.** Rejected for this change: the registry intent covers the store-level crash window, while each plugin's references are cleaned by that plugin when it is mounted.

## Consequences

- Deleting a Session with an active reminder is refused until the reminder is stopped or deleted; the confirmation copy says so.
- SQLite storage keeps the deleted Session's segment bytes until an offline rebuild.
- A partial removal reports what was already deleted and keeps the remaining accounting recoverable through the intent.
- The default composition leaves IM bindings, shares, CUA grants, spill files, and client drafts in place; the contract names this boundary instead of promising cleanup.

## Testing

The seam is covered by one contract suite that both backends run, plus backend-specific tests for tombstone classification, corrupt headers, retained import sources, and routing records, including a failure between routing-marker removal and the row commit that leaves a listed, retryable Session. Orchestration tests cover ordering, cascade, in-flight refusal, the retained intent on failure, partial results that still notify consumers, contained listener failures, and release refusals. Registry tests cover intent recovery in both log states, an unreadable store, an intent whose Workspace is gone, and an id the registry never accounted. Controller tests pin every Remote error code, and client tests cover the confirmation, running-work report, partial notice, retryable error, and navigation clearing of the main view. Live acceptance covered a new Session and an archived one on the running Host.
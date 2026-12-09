/** Permanent-deletion confirmation and the Host's running-work refusal. */
import { useCallback, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  SessionDeleteDialogInjected, SessionDeleteDialogProps, SessionDeleteDialogRequest,
} from '../contract/slots.ts'
import dialogCss from './dialog.module.css'
import { activityLine } from './ArchiveSession.tsx'

/**
 * The `shell.overlay` entry: nothing while no deletion is pending, otherwise one
 * dialog per request. The same dialog first confirms the permanent deletion and,
 * when the Host refuses because the Session still runs work, turns into a
 * read-only report of that work — this product never stops a Session to delete it.
 * @param props - the request hook, its settlement, the deletion hop, and the locale seat.
 * @returns the open dialog, or null.
 */
export function SessionDeleteDialog({
  useDeleteRequest, settleSessionDelete, confirmSessionDelete, t,
}: SessionDeleteDialogProps) {
  const request = useDeleteRequest(pending => pending)
  if (request === null) return null
  return (
    <DeleteForm
      key={request.sessionId}
      request={request}
      settleSessionDelete={settleSessionDelete}
      confirmSessionDelete={confirmSessionDelete}
      t={t}
    />
  )
}

/** One request's dialog: in-flight and error state die with it. */
function DeleteForm({ request, settleSessionDelete, confirmSessionDelete, t }: {
  request: SessionDeleteDialogRequest
  settleSessionDelete: SessionDeleteDialogInjected['settleSessionDelete']
  confirmSessionDelete: SessionDeleteDialogInjected['confirmSessionDelete']
  t: SessionDeleteDialogProps['t']
}) {
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The Host refused because work still runs: report it, offer no destructive action.
  const blocked = request.activity !== null
  const close = useCallback((): void => {
    if (deleting) return
    settleSessionDelete()
  }, [deleting, settleSessionDelete])
  const confirm = useCallback((): void => {
    setDeleting(true)
    setError(null)
    confirmSessionDelete(request.sessionId).then((deleted) => {
      setDeleting(false)
      // A successful deletion settles the request; a refusal keeps the dialog
      // mounted so its activity report replaces the confirmation.
      if (deleted) settleSessionDelete()
    }).catch((reason: unknown) => {
      // The request is still valid: keep the dialog open so the user can retry
      // or cancel, and log the Host's own message for diagnosis.
      setDeleting(false)
      console.warn('session delete failed:', reason)
      setError(t('delete.session.failed'))
    })
  }, [confirmSessionDelete, request.sessionId, settleSessionDelete])
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={t(blocked ? 'delete.session.running.title' : 'delete.session.title')}
      description={t(blocked ? 'delete.session.running.desc' : 'delete.session.desc', {
        title: request.displayTitle,
      })}
      footer={blocked
        ? <Button variant="outline" onClick={close}>{t('delete.session.close')}</Button>
        : (
          <>
            <Button variant="outline" disabled={deleting} onClick={close}>{t('cancel')}</Button>
            <Button
              variant="outline"
              className={dialogCss.deleteAction}
              disabled={deleting}
              onClick={confirm}
            >
              {t('delete.session.action')}
            </Button>
          </>
        )}
    >
      {request.activity !== null && (
        <ul className={dialogCss.archiveActivity} aria-label={t('delete.session.running.list')}>
          {request.activity.map((entry, index) => (
            <li key={`${entry.kind}-${String(index)}`}>{activityLine(entry, t)}</li>
          ))}
        </ul>
      )}
      {deleting && <div className={dialogCss.deleteStatus} role="status">{t('delete.session.pending')}</div>}
      {error !== null && <div className={dialogCss.renameError} role="alert">{error}</div>}
    </Modal>
  )
}

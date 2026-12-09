-- Remove one Session's identity row. Segment and event rows stay: forks may share them, and the
-- append-only triggers refuse their deletion. The caller owns the write lease.
DELETE FROM sessions WHERE session_id = ?;

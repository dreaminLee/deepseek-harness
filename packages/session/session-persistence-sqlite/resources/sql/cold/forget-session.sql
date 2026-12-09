-- Drop the cold-archive locator by Session identity, without decoding it.
-- The caller owns the write lease; the archive file is unlinked by the provider.
DELETE FROM cold_segments WHERE segment_id = (SELECT head_segment_id FROM sessions WHERE session_id = ?);

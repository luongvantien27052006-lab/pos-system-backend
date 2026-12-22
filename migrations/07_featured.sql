-- =============================================================================
--  REPO 1 (POS) · MIGRATION 07 — cờ "món nổi bật" (App hiện ở mục Món nổi bật)
--  An toàn chạy lại.
-- =============================================================================
ALTER TABLE products ADD COLUMN IF NOT EXISTS is_featured BOOLEAN NOT NULL DEFAULT FALSE;

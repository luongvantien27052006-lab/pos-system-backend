-- =============================================================================
--  REPO 1 (POS) · MIGRATION 05 — các bảng/cột trước đây chỉ tạo TAY trên Railway
--  Cần khi dựng DB mới (chuyển sang VPS). An toàn chạy lại (IF NOT EXISTS).
-- =============================================================================

-- Giá riêng của 1 tuỳ chọn cho từng món (vd size S/M/L của từng loại trái cây).
ALTER TABLE product_options ADD COLUMN IF NOT EXISTS price NUMERIC(12,2);

-- Đơn đặt từ App (khách) — POS nhận qua /internal/orders/incoming.
CREATE TABLE IF NOT EXISTS app_orders (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  app_order_id     UUID          NOT NULL UNIQUE,
  order_code       VARCHAR(40)   NOT NULL,
  fulfillment      VARCHAR(16)   NOT NULL DEFAULT 'PICKUP',   -- DELIVERY | PICKUP
  payment_method   VARCHAR(16)   NOT NULL DEFAULT 'COD',      -- COD | BANK_QR
  payment_status   VARCHAR(16)   NOT NULL DEFAULT 'PENDING',  -- PENDING | PAID
  customer_name    TEXT,
  customer_phone   TEXT,
  customer_address TEXT,
  items            JSONB         NOT NULL DEFAULT '[]',
  total_amount     NUMERIC(12,2) NOT NULL DEFAULT 0,
  prep_status      VARCHAR(20)   NOT NULL DEFAULT 'CONFIRMED',
  note             TEXT,
  received_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  paid_at          TIMESTAMPTZ,
  scheduled_for    TIMESTAMPTZ,
  printed_at       TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_app_orders_open
  ON app_orders (received_at) WHERE prep_status <> 'CANCELLED';
CREATE INDEX IF NOT EXISTS idx_app_orders_paid ON app_orders (paid_at)
  WHERE payment_status = 'PAID';

-- Hàng đợi lệnh in (máy in agent trong quán kéo về in).
CREATE TABLE IF NOT EXISTS print_jobs (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  target     VARCHAR(40) NOT NULL,
  payload    TEXT        NOT NULL,             -- ESC/POS base64
  status     VARCHAR(12) NOT NULL DEFAULT 'pending', -- pending | processing | done
  attempts   INT         NOT NULL DEFAULT 0,
  claimed_at TIMESTAMPTZ,
  printed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_print_jobs_pending ON print_jobs (status, id);

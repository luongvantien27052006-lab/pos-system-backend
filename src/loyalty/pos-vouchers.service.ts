// ============================================================
//  POS BACKEND · src/loyalty/pos-vouchers.service.ts
//  Dùng voucher trong ví App khi mua TẠI QUẦY (chung database với App).
//
//  - Chỉ khách là thành viên App; mã giảm phí ship / mã "chỉ App" không dùng được.
//  - Mỗi đơn 1 voucher, KHÔNG cộng dồn với Mua 1 tặng 1 / Cốc thứ 2 9K.
//  - Chỉ TRỪ LƯỢT khi đơn đã thanh toán (consumeInTx), nên bỏ dở đơn không mất mã.
// ============================================================

import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service';

/** Món trong giỏ để tính voucher (giá MÓN, không gồm topping — giống App). */
export interface VoucherLine {
  /** Mọi tên gọi của danh mục (tên POS + mã danh mục App) để khớp điều kiện mã. */
  categories: string[];
  basePrice: number;
  quantity: number;
}

export interface VoucherOption {
  id: string;
  code: string;
  name: string;
  label: string; // "Giảm 20% (tối đa 30.000đ)"
  discount: number; // 0 nếu không dùng được
  reason: string | null; // lý do không dùng được
  expiresAt: string | null;
}

interface VoucherRow {
  id: string;
  code: string;
  name: string;
  type: string;
  discount_value: string;
  max_discount_amount: string | null;
  min_order_value: string;
  applicable_categories: string[] | null;
  excluded_categories: string[] | null;
  total_usage_limit: number | null;
  total_used_count: number;
  per_user_limit: number;
  start_date: Date;
  end_date: Date;
  status: string;
  is_public: boolean;
  channel: string | null;
  used_by_me: number;
  uses_left: number | null; // null = không có trong ví
  grant_expires_at: Date | null;
}

const vnd = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`;

const SELECT_VOUCHER = `
  SELECT v.*, to_jsonb(v)->>'channel' AS channel,
         (SELECT COUNT(*)::int FROM app.user_vouchers uv
           WHERE uv.user_id = $1 AND uv.voucher_id = v.id AND uv.status = 'USED') AS used_by_me,
         g.uses_left, g.expires_at AS grant_expires_at
    FROM app.vouchers v
    LEFT JOIN app.user_voucher_grants g
      ON g.voucher_id = v.id AND g.user_id = $1 AND g.expires_at > NOW()`;

@Injectable()
export class PosVouchersService implements OnModuleInit {
  private readonly logger = new Logger(PosVouchersService.name);
  constructor(private readonly db: DatabaseService) {}

  async onModuleInit(): Promise<void> {
    await this.db.query(`
      ALTER TABLE order_sessions
        ADD COLUMN IF NOT EXISTS voucher_id         UUID,
        ADD COLUMN IF NOT EXISTS voucher_settled_at TIMESTAMPTZ`);
    // App backend cũng tạo các cột này; làm ở cả 2 nơi để không phụ thuộc thứ tự khởi động.
    for (const sql of [
      `ALTER TABLE app.user_vouchers ALTER COLUMN order_id DROP NOT NULL`,
      `ALTER TABLE app.user_vouchers ADD COLUMN IF NOT EXISTS pos_session_id BIGINT`,
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_user_vouchers_pos_session
         ON app.user_vouchers (pos_session_id) WHERE pos_session_id IS NOT NULL`,
    ]) {
      await this.db
        .query(sql)
        .catch((e) => this.logger.warn(`Bảng voucher App: ${e instanceof Error ? e.message : e}`));
    }
  }

  describe(v: Pick<VoucherRow, 'type' | 'discount_value' | 'max_discount_amount'>): string {
    if (v.type === 'PERCENTAGE') {
      const max = Number(v.max_discount_amount ?? 0);
      return `Giảm ${Number(v.discount_value)}%${max > 0 ? ` (tối đa ${vnd(max)})` : ''}`;
    }
    return `Giảm ${vnd(Number(v.discount_value))}`;
  }

  /** Tính mức giảm hoặc lý do không dùng được. `subtotal` = tiền hàng gồm topping. */
  private evaluate(v: VoucherRow, lines: VoucherLine[], subtotal: number): VoucherOption {
    const out = (discount: number, reason: string | null): VoucherOption => ({
      id: v.id,
      code: v.code,
      name: v.name,
      label: this.describe(v),
      discount,
      reason,
      expiresAt: (v.grant_expires_at ?? v.end_date)?.toISOString?.() ?? null,
    });
    const now = Date.now();
    if (v.status !== 'ACTIVE') return out(0, 'Mã đang tắt');
    if (v.type === 'SHIPPING') return out(0, 'Mã giảm phí ship chỉ dùng trên app');
    if (v.channel === 'APP') return out(0, 'Mã chỉ dùng khi đặt trên app');
    if (now < new Date(v.start_date).getTime()) return out(0, 'Mã chưa bắt đầu');
    if (now > new Date(v.end_date).getTime()) return out(0, 'Mã đã hết hạn');
    if (v.is_public === false && v.uses_left == null) {
      return out(0, 'Mã chỉ dành cho tài khoản được tặng');
    }
    if (v.is_public === false && Number(v.uses_left) <= 0) return out(0, 'Khách đã dùng hết lượt');
    if (Number(v.used_by_me) >= Number(v.per_user_limit)) return out(0, 'Khách đã dùng hết lượt');
    if (v.total_usage_limit != null && v.total_used_count >= v.total_usage_limit) {
      return out(0, 'Mã đã hết lượt');
    }
    const min = Number(v.min_order_value) || 0;
    if (subtotal < min) return out(0, `Cần đơn từ ${vnd(min)}`);

    let base = 0;
    for (const l of lines) {
      const allowed =
        !v.applicable_categories?.length ||
        l.categories.some((c) => v.applicable_categories!.includes(c));
      const excluded = l.categories.some((c) => v.excluded_categories?.includes(c));
      if (allowed && !excluded) base += l.basePrice * l.quantity;
    }
    if (base <= 0) return out(0, 'Không có món nào áp dụng được mã');

    let discount: number;
    if (v.type === 'PERCENTAGE') {
      discount = Math.floor((base * Number(v.discount_value)) / 100);
      const max = Number(v.max_discount_amount ?? 0);
      if (max > 0) discount = Math.min(discount, max);
    } else {
      discount = Math.min(Number(v.discount_value), base);
    }
    return discount > 0 ? out(Math.floor(discount), null) : out(0, 'Mã không giảm được cho đơn này');
  }

  /** Voucher trong ví (dùng được ở quầy xếp trước, giảm nhiều lên đầu). */
  async wallet(userId: string, lines: VoucherLine[], subtotal: number): Promise<VoucherOption[]> {
    const rows = await this.db.query<any>(
      `${SELECT_VOUCHER}
        WHERE g.uses_left > 0 AND v.status = 'ACTIVE' AND v.type::text <> 'SHIPPING'
        ORDER BY g.expires_at`,
      [userId],
    );
    return (rows as VoucherRow[])
      .filter((v) => v.channel !== 'APP')
      .map((v) => this.evaluate(v, lines, subtotal))
      .sort((a, b) => b.discount - a.discount);
  }

  /** Khách đọc mã công khai. Trả null nếu mã không tồn tại. */
  async byCode(userId: string, code: string, lines: VoucherLine[], subtotal: number) {
    const rows = await this.db.query<any>(`${SELECT_VOUCHER} WHERE v.code = $2 LIMIT 1`, [
      userId,
      code.trim().toUpperCase(),
    ]);
    return rows[0] ? this.evaluate(rows[0] as VoucherRow, lines, subtotal) : null;
  }

  async byId(userId: string, voucherId: string, lines: VoucherLine[], subtotal: number) {
    const rows = await this.db.query<any>(`${SELECT_VOUCHER} WHERE v.id = $2 LIMIT 1`, [
      userId,
      voucherId,
    ]);
    return rows[0] ? this.evaluate(rows[0] as VoucherRow, lines, subtotal) : null;
  }

  /**
   * Trừ lượt voucher TRONG transaction chốt PAID. Tiền đã nhận theo mức giảm đã
   * báo khách nên không bao giờ ném lỗi ra ngoài (SAVEPOINT + ghi log).
   */
  async consumeInTx(client: PoolClient, sessionId: number, userId: string): Promise<void> {
    await client.query('SAVEPOINT voucher_settle');
    try {
      const s = (
        await client.query(
          `SELECT order_code, voucher_id, promo_discount, voucher_settled_at
             FROM order_sessions WHERE id = $1`,
          [sessionId],
        )
      ).rows[0];
      if (s?.voucher_id && !s.voucher_settled_at) {
        const v = (
          await client.query(
            `UPDATE app.vouchers
                SET total_used_count = total_used_count + 1, version = version + 1, updated_at = NOW()
              WHERE id = $1 RETURNING is_public, code`,
            [s.voucher_id],
          )
        ).rows[0];
        await client.query(
          `INSERT INTO app.user_vouchers
             (user_id, voucher_id, order_id, pos_session_id, discount_applied, status)
           VALUES ($1, $2, NULL, $3, $4, 'USED')`,
          [userId, s.voucher_id, sessionId, Number(s.promo_discount) || 0],
        );
        if (v?.is_public === false) {
          const g = await client.query(
            `UPDATE app.user_voucher_grants SET uses_left = uses_left - 1
              WHERE user_id = $1 AND voucher_id = $2 AND uses_left > 0`,
            [userId, s.voucher_id],
          );
          if (!g.rowCount) {
            this.logger.warn(`Đơn ${s.order_code}: voucher ${v.code} đã được dùng nơi khác trước khi trả tiền`);
          }
        }
        await client.query(`UPDATE order_sessions SET voucher_settled_at = NOW() WHERE id = $1`, [
          sessionId,
        ]);
      }
      await client.query('RELEASE SAVEPOINT voucher_settle');
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT voucher_settle');
      this.logger.error(
        `Không trừ được lượt voucher đơn #${sessionId}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }
}

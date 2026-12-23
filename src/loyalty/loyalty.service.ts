// ============================================================
//  POS BACKEND · src/loyalty/loyalty.service.ts
//  Tích điểm tại quầy, LIÊN THÔNG với ví điểm App.
//
//  - SĐT đã đăng ký App  -> cộng/trừ thẳng vào ví App (schema app:
//    user_point_balances + point_transactions), ghi "Mua tại quầy".
//  - SĐT chưa đăng ký    -> ví riêng ở POS (loyalty_guests). Vẫn dùng điểm
//    giảm giá tại quầy được. Khi SĐT đăng ký/đăng nhập App, App backend tự
//    chuyển số dư này sang ví App (xem bavia-backend PosPointsMergeService).
//
//  Quy đổi dùng CHUNG với App (env giống nhau, mặc định như App):
//    LOYALTY_POINTS_RATE=20000      -> 20.000đ thanh toán = 1 điểm
//    LOYALTY_POINT_VALUE=100        -> 1 điểm = 100đ khi dùng
//    LOYALTY_MAX_REDEEM_PERCENT=0.5 -> dùng điểm tối đa 50% tiền hàng
//    POINTS_EXPIRY_MONTHS=6         -> điểm hết hạn sau 6 tháng không phát sinh
// ============================================================

import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service';
import { PosVouchersService, VoucherLine, VoucherOption } from './pos-vouchers.service';
import { computePromo, promoHint, PromoItem, PromoResult } from './promo';

export interface LoyaltyAccount {
  phone: string; // +84xxxxxxxxx
  phoneDisplay: string; // 0398 853 776
  registered: boolean; // đã có tài khoản App
  userId: string | null;
  name: string | null;
  balance: number;
}

export interface SessionLoyaltyView {
  customerPhone: string | null; // hiển thị 0xxx
  customerPhoneMasked: string | null; // 0398***776 (in bill)
  customerRegistered: boolean;
  customerName: string | null;
  pointsUsed: number;
  pointsDiscount: number;
  pointsEarned: number | null; // có sau khi thanh toán
  pointsBalance: number | null; // số dư sau khi thanh toán
  /**
   * Ưu đãi của đơn — chỉ khách có App, mỗi đơn 1 loại: khuyến mại (Mua 1 tặng 1 /
   * Cốc thứ 2 9K) HOẶC voucher trong ví (khi đó voucherId có giá trị).
   */
  promoLabel: string | null;
  promoDiscount: number;
  voucherId: string | null;
}

/** Chuẩn hoá SĐT VN về dạng +84xxxxxxxxx. Trả null nếu không hợp lệ. */
export function normalizePhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let d = String(raw).replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.startsWith('84')) d = d.slice(2);
  if (d.startsWith('0')) d = d.slice(1);
  if (!/^[35789]\d{8}$/.test(d)) return null;
  return `+84${d}`;
}

export function displayPhone(e164: string): string {
  const local = '0' + e164.replace(/^\+84/, '');
  return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
}

export function maskPhone(e164: string): string {
  const local = '0' + e164.replace(/^\+84/, '');
  return `${local.slice(0, 4)}***${local.slice(-3)}`;
}

@Injectable()
export class LoyaltyService implements OnModuleInit {
  private readonly logger = new Logger(LoyaltyService.name);
  readonly pointsRate = Number(process.env.LOYALTY_POINTS_RATE ?? 20000) || 20000;
  readonly pointValue = Number(process.env.LOYALTY_POINT_VALUE ?? 100) || 100;
  readonly maxRedeemPercent = Number(process.env.LOYALTY_MAX_REDEEM_PERCENT ?? 0.5) || 0.5;
  private readonly expiryMonths = Number(process.env.POINTS_EXPIRY_MONTHS ?? 6) || 6;

  constructor(
    private readonly db: DatabaseService,
    private readonly vouchers: PosVouchersService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS loyalty_guests (
        phone             TEXT PRIMARY KEY,
        balance           INT NOT NULL DEFAULT 0,
        lifetime_earned   INT NOT NULL DEFAULT 0,
        lifetime_redeemed INT NOT NULL DEFAULT 0,
        points_expire_at  TIMESTAMPTZ,
        merged_user_id    UUID,
        merged_at         TIMESTAMPTZ,
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS loyalty_guest_txns (
        id              BIGSERIAL PRIMARY KEY,
        phone           TEXT NOT NULL,
        session_id      INT,
        type            TEXT NOT NULL,
        amount          INT NOT NULL,
        balance_after   INT NOT NULL,
        description     TEXT,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    await this.db.query(
      `CREATE INDEX IF NOT EXISTS idx_loyalty_guest_txns_phone ON loyalty_guest_txns (phone, created_at DESC)`,
    );
    await this.db.query(`
      ALTER TABLE order_sessions
        ADD COLUMN IF NOT EXISTS customer_phone        TEXT,
        ADD COLUMN IF NOT EXISTS points_used           INT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS points_discount       INT NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS points_earned         INT,
        ADD COLUMN IF NOT EXISTS loyalty_balance_after INT,
        ADD COLUMN IF NOT EXISTS loyalty_settled_at    TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS promo_code            TEXT,
        ADD COLUMN IF NOT EXISTS promo_label           TEXT,
        ADD COLUMN IF NOT EXISTS promo_discount        INT NOT NULL DEFAULT 0`);
  }

  // ───────────────────────── Quy đổi ─────────────────────────

  maxRedeemPoints(subtotal: number): number {
    return Math.max(0, Math.floor((subtotal * this.maxRedeemPercent) / this.pointValue));
  }

  earnPoints(paid: number): number {
    return Math.max(0, Math.floor(paid / this.pointsRate));
  }

  // ───────────────────────── Tra cứu ─────────────────────────

  /** Tra SĐT: tài khoản App (nếu có) hoặc ví tại quầy. */
  async lookup(rawPhone: string, client?: PoolClient): Promise<LoyaltyAccount> {
    const phone = normalizePhone(rawPhone);
    if (!phone) throw new BadRequestException('Số điện thoại không hợp lệ');
    const q = <T>(sql: string, params: unknown[]) =>
      client
        ? client.query(sql, params).then((r) => r.rows as T[])
        : this.db.query<any>(sql, params) as Promise<T[]>;

    const local = '0' + phone.slice(3);
    try {
      const app = await q<{ id: string; full_name: string | null; balance: number }>(
        `SELECT u.id, u.full_name, COALESCE(b.current_balance, 0)::int AS balance
           FROM app.users u
           LEFT JOIN app.user_point_balances b ON b.user_id = u.id
          WHERE u.phone IN ($1, $2) AND u.is_active = TRUE
          LIMIT 1`,
        [phone, local],
      );
      if (app[0]) {
        return {
          phone,
          phoneDisplay: displayPhone(phone),
          registered: true,
          userId: app[0].id,
          name: app[0].full_name,
          balance: Number(app[0].balance) || 0,
        };
      }
    } catch (e) {
      this.logger.warn(`Không đọc được ví App (DB chưa gộp?): ${e instanceof Error ? e.message : e}`);
    }

    const g = await q<{ balance: number; expired: boolean }>(
      `SELECT balance, (points_expire_at IS NOT NULL AND points_expire_at < NOW()) AS expired
         FROM loyalty_guests WHERE phone = $1 AND merged_user_id IS NULL`,
      [phone],
    );
    return {
      phone,
      phoneDisplay: displayPhone(phone),
      registered: false,
      userId: null,
      name: null,
      balance: g[0] && !g[0].expired ? Number(g[0].balance) || 0 : 0,
    };
  }

  /** Thông tin tra cứu cho màn POS (kèm giới hạn dùng điểm cho đơn `amount`). */
  async lookupForPos(rawPhone: string, amount: number) {
    const acc = await this.lookup(rawPhone);
    const maxByOrder = this.maxRedeemPoints(amount);
    return {
      ...acc,
      pointValue: this.pointValue,
      pointsRate: this.pointsRate,
      maxRedeemPercent: this.maxRedeemPercent,
      maxUsable: Math.min(acc.balance, maxByOrder),
    };
  }

  // ─────────────────── Gắn khách + điểm vào đơn ───────────────────

  private async subtotal(sessionId: number, client?: PoolClient): Promise<number> {
    const sql = `SELECT COALESCE(SUM(line_total), 0) AS total
                   FROM order_items WHERE session_id = $1 AND status = 'ACTIVE'`;
    const row = client
      ? (await client.query(sql, [sessionId])).rows[0]
      : await this.db.queryOne<{ total: string }>(sql, [sessionId]);
    return Number(row?.total ?? 0);
  }

  // ───────────────────── Khuyến mại trà trái cây ─────────────────────

  /** Món của phiên (giá MÓN không gồm topping + danh mục) để tính khuyến mại. */
  private async promoItems(sessionId: number): Promise<(PromoItem & VoucherLine)[]> {
    const rows = await this.db.query<{
      unit_price: string;
      quantity: number;
      category: string;
      app_category: string | null;
    }>(
      `SELECT oi.unit_price, oi.quantity, c.name AS category, c.app_category
         FROM order_items oi
         JOIN products p ON p.id = oi.product_id
         JOIN categories c ON c.id = p.category_id
        WHERE oi.session_id = $1 AND oi.status = 'ACTIVE' AND oi.item_type = 'PRODUCT'`,
      [sessionId],
    );
    return rows.map((r) => ({
      category: r.category,
      categories: [r.category, r.app_category].filter((x): x is string => !!x),
      basePrice: Number(r.unit_price),
      quantity: Number(r.quantity),
    }));
  }

  /**
   * Tính lại ưu đãi của phiên (chỉ khi SĐT khách là thành viên App): voucher thu
   * ngân đã chọn, nếu không có / không còn dùng được thì khuyến mại đang chạy.
   * Hai loại KHÔNG cộng dồn. Trả về số tiền giảm (đã ghi vào order_sessions).
   */
  async refreshPromo(sessionId: number, account?: LoyaltyAccount): Promise<number> {
    const s = await this.db.queryOne<{
      customer_phone: string | null;
      status: string;
      voucher_id: string | null;
    }>(`SELECT customer_phone, status, voucher_id FROM order_sessions WHERE id = $1`, [sessionId]);
    if (!s || s.status === 'PAID') return 0;
    let deal: { code: string; label: string; discount: number } | null = null;
    let voucherId: string | null = null;
    if (s.customer_phone) {
      const acc = account ?? (await this.lookup(s.customer_phone));
      if (acc.registered && acc.userId) {
        const lines = await this.promoItems(sessionId);
        const sub = await this.subtotal(sessionId);
        if (s.voucher_id) {
          const v = await this.vouchers.byId(acc.userId, s.voucher_id, lines, sub);
          if (v && !v.reason) {
            voucherId = v.id;
            deal = { code: `VOUCHER:${v.code}`, label: `Voucher ${v.code}`, discount: v.discount };
          }
        }
        deal ??= computePromo(lines, sub);
      }
    }
    await this.db.query(
      `UPDATE order_sessions
          SET promo_code = $2, promo_label = $3, promo_discount = $4, voucher_id = $5
        WHERE id = $1`,
      [sessionId, deal?.code ?? null, deal?.label ?? null, deal?.discount ?? 0, voucherId],
    );
    return deal?.discount ?? 0;
  }

  /** Món trong giỏ POS (chưa tạo đơn) -> dữ liệu tính khuyến mại / voucher. */
  private async cartLines(
    items: Array<{ productId: number; quantity: number }>,
    cartSubtotal?: number,
  ): Promise<{ lines: (PromoItem & VoucherLine)[]; subtotal: number }> {
    const ids = items.map((i) => Number(i.productId)).filter((n) => Number.isFinite(n));
    if (!ids.length) return { lines: [], subtotal: 0 };
    const rows = await this.db.query<{
      id: number;
      price: string;
      category: string;
      app_category: string | null;
    }>(
      `SELECT p.id, p.price, c.name AS category, c.app_category
         FROM products p JOIN categories c ON c.id = p.category_id
        WHERE p.id = ANY($1::int[])`,
      [ids],
    );
    const map = new Map(rows.map((r) => [Number(r.id), r]));
    const lines: (PromoItem & VoucherLine)[] = [];
    for (const it of items) {
      const r = map.get(Number(it.productId));
      if (!r) continue;
      lines.push({
        category: r.category,
        categories: [r.category, r.app_category].filter((x): x is string => !!x),
        basePrice: Number(r.price),
        quantity: Number(it.quantity),
      });
    }
    // Chỉ để XEM TRƯỚC (tiền hàng gồm topping do POS gửi); khi tạo đơn thật
    // server tính lại từ món trong đơn.
    const subtotal = Math.max(
      lines.reduce((a, b) => a + b.basePrice * b.quantity, 0),
      Number(cartSubtotal) || 0,
    );
    return { lines, subtotal };
  }

  /** Voucher của khách cho giỏ hiện tại (+ mã khách đọc, nếu có). */
  async voucherOptions(
    rawPhone: string,
    items: Array<{ productId: number; quantity: number }>,
    cartSubtotal: number,
    code?: string,
  ): Promise<{ vouchers: VoucherOption[]; byCode: VoucherOption | null }> {
    const acc = await this.lookup(rawPhone);
    if (!acc.registered || !acc.userId) return { vouchers: [], byCode: null };
    const { lines, subtotal } = await this.cartLines(items, cartSubtotal);
    let byCode: VoucherOption | null = null;
    if (code?.trim()) {
      byCode = await this.vouchers.byCode(acc.userId, code, lines, subtotal);
      if (!byCode) throw new BadRequestException('Mã không tồn tại');
    }
    return { vouchers: await this.vouchers.wallet(acc.userId, lines, subtotal), byCode };
  }

  /** POS xem trước KM cho giỏ hàng chưa tạo đơn: [{productId, quantity}]. */
  async previewPromo(
    items: Array<{ productId: number; quantity: number }>,
    cartSubtotal?: number,
  ): Promise<{ promo: PromoResult | null; hint: string | null }> {
    const { lines, subtotal } = await this.cartLines(items, cartSubtotal);
    if (!lines.length) return { promo: null, hint: null };
    return { promo: computePromo(lines, subtotal), hint: promoHint(lines) };
  }

  /**
   * Thu ngân nhập SĐT (+ số điểm muốn dùng) cho đơn chưa thanh toán.
   * phone rỗng -> bỏ khách khỏi đơn. Điểm CHỈ bị trừ khi đơn thanh toán xong.
   */
  async setSessionCustomer(
    sessionId: number,
    rawPhone: string | null,
    usePoints: number,
    voucherId: string | null = null,
  ): Promise<void> {
    const s = await this.db.queryOne<{ status: string }>(
      `SELECT status FROM order_sessions WHERE id = $1`,
      [sessionId],
    );
    if (!s) throw new NotFoundException(`Không tìm thấy phiên #${sessionId}`);
    if (s.status === 'PAID') throw new BadRequestException('Đơn đã thanh toán');

    if (!rawPhone || !rawPhone.trim()) {
      await this.db.query(
        `UPDATE order_sessions
            SET customer_phone = NULL, points_used = 0, points_discount = 0,
                promo_code = NULL, promo_label = NULL, promo_discount = 0, voucher_id = NULL
          WHERE id = $1`,
        [sessionId],
      );
      return;
    }
    const acc = await this.lookup(rawPhone);
    const use = Math.max(0, Math.floor(Number(usePoints) || 0));
    if (use > acc.balance) throw new BadRequestException(`Khách chỉ có ${acc.balance} điểm`);
    await this.db.query(
      `UPDATE order_sessions
          SET customer_phone = $2, points_used = 0, points_discount = 0, voucher_id = $3
        WHERE id = $1`,
      [sessionId, acc.phone, voucherId],
    );
    // Ưu đãi (KM/voucher) trước, điểm tính trên phần còn lại.
    const promo = await this.refreshPromo(sessionId, acc);
    if (voucherId) {
      const kept = await this.db.queryOne<{ voucher_id: string | null }>(
        `SELECT voucher_id FROM order_sessions WHERE id = $1`,
        [sessionId],
      );
      if (!kept?.voucher_id) {
        throw new BadRequestException('Voucher không còn dùng được cho đơn này, hãy chọn lại');
      }
    }
    const sub = (await this.subtotal(sessionId)) - promo;
    const max = this.maxRedeemPoints(sub);
    if (use > max) throw new BadRequestException(`Đơn này dùng tối đa ${max} điểm`);
    await this.db.query(
      `UPDATE order_sessions SET points_used = $2, points_discount = $3 WHERE id = $1`,
      [sessionId, use, use * this.pointValue],
    );
  }

  /** Sau khi thêm/bớt món: giảm số điểm dùng nếu vượt giới hạn mới. */
  async reclamp(sessionId: number): Promise<void> {
    const s = await this.db.queryOne<{ points_used: number; customer_phone: string | null }>(
      `SELECT points_used, customer_phone FROM order_sessions WHERE id = $1 AND status <> 'PAID'`,
      [sessionId],
    );
    if (!s) return;
    const promo = s.customer_phone ? await this.refreshPromo(sessionId) : 0;
    if (!s.points_used) return;
    const max = this.maxRedeemPoints((await this.subtotal(sessionId)) - promo);
    if (s.points_used > max) {
      await this.db.query(
        `UPDATE order_sessions SET points_used = $2, points_discount = $3 WHERE id = $1`,
        [sessionId, max, max * this.pointValue],
      );
    }
  }

  /** Thông tin khách/điểm của đơn để trả về POS + in bill. */
  async sessionView(row: {
    customer_phone?: string | null;
    points_used?: number | null;
    points_discount?: number | null;
    points_earned?: number | null;
    loyalty_balance_after?: number | null;
    promo_label?: string | null;
    promo_discount?: number | null;
    voucher_id?: string | null;
  }): Promise<SessionLoyaltyView> {
    const phone = row.customer_phone ?? null;
    let registered = false;
    let name: string | null = null;
    if (phone) {
      try {
        const acc = await this.lookup(phone);
        registered = acc.registered;
        name = acc.name;
      } catch {
        /* bỏ qua */
      }
    }
    return {
      customerPhone: phone ? '0' + phone.slice(3) : null,
      customerPhoneMasked: phone ? maskPhone(phone) : null,
      customerRegistered: registered,
      customerName: name,
      pointsUsed: Number(row.points_used ?? 0),
      pointsDiscount: Number(row.points_discount ?? 0),
      pointsEarned: row.points_earned ?? null,
      pointsBalance: row.loyalty_balance_after ?? null,
      promoLabel: row.promo_label ?? null,
      promoDiscount: Number(row.promo_discount ?? 0),
      voucherId: row.voucher_id ?? null,
    };
  }

  // ───────────────────── Chốt điểm khi thanh toán ─────────────────────

  /**
   * Gọi TRONG transaction chốt PAID (sau khi đã ghi total_amount).
   * Không bao giờ ném lỗi ra ngoài: lỗi điểm KHÔNG được làm hỏng việc ghi nhận
   * tiền (dùng SAVEPOINT, lỗi thì bỏ qua phần điểm và ghi log).
   */
  async settleInTx(client: PoolClient, sessionId: number): Promise<void> {
    const r = await client.query(
      `SELECT order_code, customer_phone, points_used, total_amount, loyalty_settled_at, voucher_id
         FROM order_sessions WHERE id = $1`,
      [sessionId],
    );
    const s = r.rows[0];
    if (!s || !s.customer_phone || s.loyalty_settled_at) return;

    if (s.voucher_id) {
      const owner = await this.lookup(s.customer_phone, client);
      if (owner.userId) await this.vouchers.consumeInTx(client, sessionId, owner.userId);
    }

    await client.query('SAVEPOINT loyalty_settle');
    try {
      const acc = await this.lookup(s.customer_phone, client);
      const paid = Number(s.total_amount) || 0;
      const wantUse = Number(s.points_used) || 0;
      const earn = this.earnPoints(paid);
      const label = `Mua tại quầy · ${s.order_code}`;

      const res = acc.registered && acc.userId
        ? await this.settleApp(client, acc.userId, sessionId, wantUse, earn, label)
        : await this.settleGuest(client, acc.phone, sessionId, wantUse, earn, label);

      await client.query(
        `UPDATE order_sessions
            SET points_used = $2, points_earned = $3, loyalty_balance_after = $4,
                loyalty_settled_at = NOW()
          WHERE id = $1`,
        [sessionId, res.used, earn, res.balance],
      );
      if (res.used < wantUse) {
        this.logger.warn(
          `Đơn ${s.order_code}: khách chỉ còn đủ ${res.used}/${wantUse} điểm lúc thanh toán`,
        );
      }
      await client.query('RELEASE SAVEPOINT loyalty_settle');
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT loyalty_settle');
      this.logger.error(
        `Không chốt được điểm cho đơn #${sessionId}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  /** Ví App: trừ điểm dùng + cộng điểm mua, ghi lịch sử "Mua tại quầy". */
  private async settleApp(
    client: PoolClient,
    userId: string,
    sessionId: number,
    wantUse: number,
    earn: number,
    label: string,
  ): Promise<{ used: number; balance: number }> {
    await client.query(
      `INSERT INTO app.user_point_balances (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`,
      [userId],
    );
    const b = await client.query(
      `SELECT current_balance FROM app.user_point_balances WHERE user_id = $1 FOR UPDATE`,
      [userId],
    );
    let bal = Number(b.rows[0]?.current_balance ?? 0);
    const used = Math.min(wantUse, bal);
    const meta = JSON.stringify({ source: 'POS', sessionId });

    if (used > 0) {
      bal -= used;
      await client.query(
        `INSERT INTO app.point_transactions
           (user_id, order_id, type, amount, balance_after, idempotency_key, description, metadata)
         VALUES ($1, NULL, 'REDEEM', $2, $3, $4, $5, $6::jsonb)`,
        [userId, -used, bal, `POS_REDEEM_${sessionId}`, `${label} · dùng ${used} điểm`, meta],
      );
    }
    if (earn > 0) {
      bal += earn;
      await client.query(
        `INSERT INTO app.point_transactions
           (user_id, order_id, type, amount, balance_after, idempotency_key, description, metadata)
         VALUES ($1, NULL, 'EARN', $2, $3, $4, $5, $6::jsonb)`,
        [userId, earn, bal, `POS_EARN_${sessionId}`, `${label} · tích ${earn} điểm`, meta],
      );
    }
    if (used > 0 || earn > 0) {
      await client.query(
        `UPDATE app.user_point_balances
            SET current_balance = $2,
                lifetime_earned = lifetime_earned + $3,
                lifetime_redeemed = lifetime_redeemed + $4,
                points_expire_at = NOW() + ($5 || ' months')::interval,
                expiry_reminded_at = NULL,
                updated_at = NOW()
          WHERE user_id = $1`,
        [userId, bal, earn, used, String(this.expiryMonths)],
      );
    }
    return { used, balance: bal };
  }

  /** Ví tại quầy (SĐT chưa đăng ký App). */
  private async settleGuest(
    client: PoolClient,
    phone: string,
    sessionId: number,
    wantUse: number,
    earn: number,
    label: string,
  ): Promise<{ used: number; balance: number }> {
    // Dòng đã từng gộp sang App nhưng SĐT nay không còn tài khoản App (khách
    // xoá tài khoản) -> mở lại ví tại quầy để lần đăng ký sau gộp tiếp.
    await client.query(
      `INSERT INTO loyalty_guests (phone) VALUES ($1)
       ON CONFLICT (phone) DO UPDATE SET merged_user_id = NULL, merged_at = NULL
        WHERE loyalty_guests.merged_user_id IS NOT NULL`,
      [phone],
    );
    const g = await client.query(
      `SELECT balance, (points_expire_at IS NOT NULL AND points_expire_at < NOW()) AS expired
         FROM loyalty_guests WHERE phone = $1 FOR UPDATE`,
      [phone],
    );
    let bal = Number(g.rows[0]?.balance ?? 0);
    if (g.rows[0]?.expired && bal > 0) {
      await client.query(
        `INSERT INTO loyalty_guest_txns (phone, session_id, type, amount, balance_after, description, idempotency_key)
         VALUES ($1, $2, 'EXPIRE', $3, 0, 'Điểm hết hạn', $4)`,
        [phone, sessionId, -bal, `POS_EXPIRE_${sessionId}`],
      );
      bal = 0;
    }
    const used = Math.min(wantUse, bal);
    if (used > 0) {
      bal -= used;
      await client.query(
        `INSERT INTO loyalty_guest_txns (phone, session_id, type, amount, balance_after, description, idempotency_key)
         VALUES ($1, $2, 'REDEEM', $3, $4, $5, $6)`,
        [phone, sessionId, -used, bal, `${label} · dùng ${used} điểm`, `POS_REDEEM_${sessionId}`],
      );
    }
    if (earn > 0) {
      bal += earn;
      await client.query(
        `INSERT INTO loyalty_guest_txns (phone, session_id, type, amount, balance_after, description, idempotency_key)
         VALUES ($1, $2, 'EARN', $3, $4, $5, $6)`,
        [phone, sessionId, earn, bal, `${label} · tích ${earn} điểm`, `POS_EARN_${sessionId}`],
      );
    }
    await client.query(
      `UPDATE loyalty_guests
          SET balance = $2,
              lifetime_earned = lifetime_earned + $3,
              lifetime_redeemed = lifetime_redeemed + $4,
              points_expire_at = CASE WHEN $3 > 0 OR $4 > 0
                                      THEN NOW() + ($5 || ' months')::interval
                                      ELSE points_expire_at END,
              updated_at = NOW()
        WHERE phone = $1`,
      [phone, bal, earn, used, String(this.expiryMonths)],
    );
    return { used, balance: bal };
  }
}

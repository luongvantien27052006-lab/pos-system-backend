// ============================================================
//  KHUYẾN MẠI TRÀ TRÁI CÂY (dùng CHUNG cho POS và App — giữ 2 bản giống nhau:
//  pos-system/backend/src/loyalty/promo.ts  và  bavia-backend/src/modules/orders/promo.ts)
//
//  - 24/12/2026 → hết 26/12/2026: MUA 1 TẶNG 1 (không giới hạn số ly)
//  - 27/12/2026 → hết 01/01/2027: CỐC THỨ 2 ĐỒNG GIÁ 9K
//  Điều kiện: khách có tài khoản App; tiền hàng ≥ 40.000đ; chỉ món thuộc danh
//  mục "Trà trái cây" có giá món ≥ 30.000đ (không tính cà phê). Cứ 2 ly đủ
//  điều kiện thì ly RẺ HƠN được tặng / tính 9K. Topping vẫn tính tiền.
// ============================================================

export interface PromoItem {
  category: string | null | undefined;
  /** Giá MÓN 1 ly (không gồm topping). */
  basePrice: number;
  quantity: number;
}

export interface PromoResult {
  code: string;
  label: string; // in lên bill / hiện trên POS
  discount: number; // số tiền giảm
  cups: number; // số ly được tặng / đồng giá
}

interface Campaign {
  code: string;
  label: string;
  start: number; // ms
  end: number; // ms (không gồm)
  /** null = tặng miễn phí; số = giá cố định cho ly thứ 2. */
  secondPrice: number | null;
}

const CAMPAIGNS: Campaign[] = [
  {
    code: 'BOGO_TRA_TRAI_CAY',
    label: 'Mua 1 tặng 1 trà trái cây',
    start: Date.parse('2026-12-24T00:00:00+07:00'),
    end: Date.parse('2026-12-27T00:00:00+07:00'),
    secondPrice: null,
  },
  {
    code: 'LY2_9K_TRA_TRAI_CAY',
    label: 'Cốc thứ 2 đồng giá 9K',
    start: Date.parse('2026-12-27T00:00:00+07:00'),
    end: Date.parse('2027-01-02T00:00:00+07:00'),
    secondPrice: 9000,
  },
];

export const PROMO_CATEGORY = 'Trà trái cây';
export const PROMO_MIN_ORDER = 40000;
export const PROMO_MIN_PRICE = 30000;

const fold = (s: string) =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/\s+/g, ' ').trim();

export function activeCampaign(now: Date = new Date()): Campaign | null {
  const t = now.getTime();
  return CAMPAIGNS.find((c) => t >= c.start && t < c.end) ?? null;
}

/**
 * Tính khuyến mại cho 1 đơn. `subtotal` = tiền hàng (gồm topping) trước mọi giảm giá.
 * Trả null nếu không có chương trình / không đủ điều kiện.
 */
export function computePromo(
  items: PromoItem[],
  subtotal: number,
  now: Date = new Date(),
): PromoResult | null {
  const c = activeCampaign(now);
  if (!c || subtotal < PROMO_MIN_ORDER) return null;
  const cat = fold(PROMO_CATEGORY);
  const cups: number[] = [];
  for (const it of items) {
    if (!it.category || fold(it.category) !== cat) continue;
    const price = Number(it.basePrice) || 0;
    if (price < PROMO_MIN_PRICE) continue;
    for (let i = 0; i < Math.max(0, Math.floor(it.quantity)); i++) cups.push(price);
  }
  const pairs = Math.floor(cups.length / 2);
  if (pairs === 0) return null;
  // Ly rẻ hơn của mỗi cặp = nửa rẻ nhất của danh sách.
  cups.sort((a, b) => a - b);
  let discount = 0;
  for (let i = 0; i < pairs; i++) {
    discount += c.secondPrice == null ? cups[i] : Math.max(0, cups[i] - c.secondPrice);
  }
  if (discount <= 0) return null;
  return { code: c.code, label: c.label, discount: Math.round(discount), cups: pairs };
}

/** Số ly đủ điều kiện (đúng danh mục, giá món đạt mức tối thiểu). */
function eligibleCups(items: PromoItem[]): number {
  const cat = fold(PROMO_CATEGORY);
  return items.reduce(
    (n, it) =>
      it.category && fold(it.category) === cat && (Number(it.basePrice) || 0) >= PROMO_MIN_PRICE
        ? n + Math.max(0, Math.floor(it.quantity))
        : n,
    0,
  );
}

/** Thông tin chương trình đang chạy (để hiện chú thích trên app). null = không có. */
export function promoInfo(now: Date = new Date()) {
  const c = activeCampaign(now);
  if (!c) return null;
  // Ngày cuối theo giờ VN (end là mốc KHÔNG gồm).
  const last = new Date(c.end - 1 + 7 * 3600_000).toISOString();
  const until = `${last.slice(8, 10)}/${last.slice(5, 7)}`;
  return {
    code: c.code,
    label: c.label,
    rule:
      c.secondPrice == null
        ? `Chọn 2 ly trà trái cây từ 30.000đ, ly rẻ hơn miễn phí. Đến hết ${until}.`
        : `Chọn 2 ly trà trái cây từ 30.000đ, ly rẻ hơn chỉ 9.000đ. Đến hết ${until}.`,
    category: PROMO_CATEGORY,
    minPrice: PROMO_MIN_PRICE,
    endsAt: new Date(c.end).toISOString(),
  };
}

/**
 * Nhắc khách còn thiếu gì để được (thêm) ưu đãi. null = không có chương trình,
 * hoặc các ly đã ghép đủ cặp.
 */
export function promoHint(items: PromoItem[], now: Date = new Date()): string | null {
  const c = activeCampaign(now);
  if (!c) return null;
  const cups = eligibleCups(items);
  if (cups > 0 && cups % 2 === 0) return null;
  const gift = c.secondPrice == null ? 'ly rẻ hơn miễn phí' : 'ly rẻ hơn chỉ 9.000đ';
  if (cups === 0) return `Chọn 2 ly trà trái cây (từ 30.000đ/ly): ${gift}.`;
  return cups === 1
    ? `Giỏ mới có 1 ly nên chưa được giảm. Thêm 1 ly trà trái cây (từ 30.000đ) nữa: ${gift}.`
    : `Thêm 1 ly trà trái cây (từ 30.000đ) nữa để được thêm 1 ${gift}.`;
}

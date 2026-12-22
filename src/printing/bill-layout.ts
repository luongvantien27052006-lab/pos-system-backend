// ==================================================================
//  POS BACKEND — src/printing/bill-layout.ts (MỚI)
//  Khung bill dùng CHUNG cho đơn POS (tại quầy / QR bàn) và đơn App,
//  bố cục theo mẫu: logo · Số HĐ · thông tin đơn · bảng kẻ khung
//  STT | Tên món | SL | Đơn giá | Thành tiền · tổng · thanh toán (+ mã QR).
//  Và tem dán ly: tên quán · món · topping · giá · ngày giờ.
// ==================================================================

import { EscPosBuilder, LINE_WIDTH, formatVnd, row } from './escpos.builder';

export const SHOP = {
  name: 'MỌNG FRUITS',
  addressLines: ['06 Grand Marina, Thủy Nguyên, KĐT Ecopark,', 'Văn Giang, Hưng Yên'],
  hotline: '0398853776',
  sloganLines: ['Mọng Fruits - "Trà trái cây tươi đậm vị"', '"Uống là mê, Ăn là nghiền"'],
};

const TZ = 'Asia/Ho_Chi_Minh';
export const fmtDate = (d: Date, sep = '/') =>
  new Intl.DateTimeFormat('vi-VN', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' })
    .format(d).replace(/\//g, sep);
export const fmtTime = (d: Date) =>
  new Intl.DateTimeFormat('vi-VN', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);

export interface BillSubLine {
  name: string;
  qty: number | null; // null = không in SL/giá (topping đã gộp vào đơn giá)
  unitPrice: number | null;
  amount: number | null;
}
export interface BillLine {
  name: string;
  qty: number;
  unitPrice: number;
  amount: number;
  subs: BillSubLine[];
  note?: string | null;
}
export interface BillQr {
  payload: string; // chuỗi VietQR (EMVCo)
  bankName: string;
  accountNo: string;
  accountName: string;
  content: string; // nội dung chuyển khoản
}
export type BillPayment =
  | { kind: 'CASH' }
  | { kind: 'TRANSFER_PAID' }
  | { kind: 'TRANSFER_QR'; qr: BillQr } // chưa thanh toán — in mã QR cho khách quét
  | { kind: 'APP_PAID' }
  | { kind: 'COD' };

export interface BillModel {
  billNo: string; // "Số HĐ"
  code: string; // "Mã HĐ"
  channel: string; // "Tại quầy" | "QR tại bàn" | "App - Giao hàng" ...
  place?: string | null; // "Bàn: 5" ...
  customer?: { name?: string | null; phone?: string | null; address?: string | null } | null;
  orderedAt: Date;
  outAt: Date;
  scheduledFor?: Date | null;
  lines: BillLine[];
  subtotal: number;
  discount: number;
  shipping: number;
  total: number;
  payment: BillPayment;
  note?: string | null;
  /** Nhãn dòng giảm giá (mặc định "Giảm giá:"). */
  discountLabel?: string;
  /** Khuyến mại (in thành dòng riêng, trước dòng giảm giá). */
  promo?: { label: string; amount: number } | null;
  /** Khách tích điểm tại quầy. */
  loyalty?: {
    phone: string; // đã che bớt: 0398***776
    registered: boolean;
    used: number;
    earned: number | null; // null = chưa thanh toán
    balance: number | null;
  } | null;
}

// ── tiện ích chữ ────────────────────────────────────────────────────────────
const vlen = (s: string) => s.normalize('NFC').length;
const padR = (s: string, w: number) => s + ' '.repeat(Math.max(0, w - vlen(s)));
const padL = (s: string, w: number) => ' '.repeat(Math.max(0, w - vlen(s))) + s;
const padC = (s: string, w: number) => {
  const g = Math.max(0, w - vlen(s));
  return ' '.repeat(Math.floor(g / 2)) + s + ' '.repeat(g - Math.floor(g / 2));
};

/** Ngắt chữ theo từ, mỗi dòng tối đa w ký tự (từ quá dài thì cắt cứng). */
export function wrap(text: string, w: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const word of text.normalize('NFC').split(/\s+/).filter(Boolean)) {
    let wd = word;
    while (vlen(wd) > w) {
      if (cur) { out.push(cur); cur = ''; }
      out.push(wd.slice(0, w)); wd = wd.slice(w);
    }
    if (!cur) cur = wd;
    else if (vlen(cur) + 1 + vlen(wd) <= w) cur += ' ' + wd;
    else { out.push(cur); cur = wd; }
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}

/** 2 cột trái/phải mỗi cột nửa khổ giấy (thông tin đơn kiểu "Mã HĐ ... TN ..."). */
function twoCol(b: EscPosBuilder, left: string, right: string, width = LINE_WIDTH) {
  const half = Math.floor(width / 2);
  b.line(padR(left.slice(0, half - 1), half) + right.slice(0, width - half));
}

// ── Bảng món kẻ khung ───────────────────────────────────────────────────────
//  | STT | Tên món | SL | Đơn giá | Thành tiền |   — tổng 48 ký tự (K80)
const COLS = [3, 20, 2, 8, 9];
const SEP = '+' + COLS.map((w) => '-'.repeat(w)).join('+') + '+';
const SEP_DOT = '+' + COLS.map((w) => '.'.repeat(w)).join('+') + '+';

function tableRow(cells: string[], align: ('l' | 'r' | 'c')[]): string {
  return '|' + cells.map((c, i) => {
    const w = COLS[i];
    const t = c.length > w ? c.slice(0, w) : c;
    return align[i] === 'r' ? padL(t, w) : align[i] === 'c' ? padC(t, w) : padR(t, w);
  }).join('|') + '|';
}
const money = (n: number | null) => (n == null ? '' : formatVnd(n));

function renderTable(b: EscPosBuilder, lines: BillLine[]) {
  const A: ('l' | 'r' | 'c')[] = ['c', 'l', 'c', 'r', 'r'];
  b.line(SEP);
  b.bold(true).line(tableRow(['STT', 'Tên món', 'SL', 'Đơn giá', 'T.tiền'], ['c', 'c', 'c', 'c', 'c'])).bold(false);
  b.line(SEP);
  lines.forEach((ln, idx) => {
    const nameRows = wrap(ln.name, COLS[1]);
    nameRows.forEach((nm, j) =>
      b.line(tableRow(
        j === 0 ? [String(idx + 1), nm, String(ln.qty), money(ln.unitPrice), money(ln.amount)] : ['', nm, '', '', ''],
        A,
      )),
    );
    for (const s of ln.subs) {
      wrap(`- ${s.name}`, COLS[1]).forEach((nm, j) =>
        b.line(tableRow(
          j === 0 && s.qty != null
            ? ['', nm, String(s.qty), money(s.unitPrice), s.amount ? money(s.amount) : '']
            : ['', nm, '', '', ''],
          A,
        )),
      );
    }
    if (ln.note && ln.note.trim()) {
      wrap(`(${ln.note.trim()})`, COLS[1]).forEach((nm) => b.line(tableRow(['', nm, '', '', ''], A)));
    }
    b.line(idx === lines.length - 1 ? SEP : SEP_DOT);
  });
}

// ── Bill khách ──────────────────────────────────────────────────────────────
export function renderCustomerBill(b: EscPosBuilder, m: BillModel): void {
  // Đầu bill: logo + Số HĐ
  b.align('center').logo().feed(1);
  b.bold(true).size(1, 2).line(`Số HĐ: ${m.billNo}`).size(1, 1).bold(false);
  if (m.payment.kind === 'TRANSFER_QR') b.bold(true).line('*** PHIẾU TẠM TÍNH - CHƯA THANH TOÁN ***').bold(false);
  b.feed(1);

  // Thông tin đơn
  b.align('left');
  twoCol(b, `Mã HĐ: #${m.code}`, `Kênh: ${m.channel}`);
  twoCol(b, m.place ?? '', `Ngày: ${fmtDate(m.orderedAt)}`);
  twoCol(b, `Giờ OD: ${fmtTime(m.orderedAt)}`, `Giờ ra: ${fmtTime(m.outAt)}`);
  if (m.customer?.name || m.customer?.phone) {
    twoCol(b, `Khách: ${m.customer?.name ?? '-'}`, m.customer?.phone ? `SĐT: ${m.customer.phone}` : '');
  }
  if (m.customer?.address) wrap(`Địa chỉ: ${m.customer.address}`, LINE_WIDTH).forEach((l) => b.line(l));
  if (m.scheduledFor) b.bold(true).line(`Hẹn giờ: ${fmtTime(m.scheduledFor)} ${fmtDate(m.scheduledFor)}`).bold(false);

  // Bảng món
  renderTable(b, m.lines);

  // Tổng
  const promoAmt = m.promo?.amount ?? 0;
  if (promoAmt > 0 || m.discount > 0 || m.shipping > 0) {
    b.line(row('Tổng tiền hàng:', `${formatVnd(m.subtotal)} đ`));
    if (promoAmt > 0) b.line(row(`${m.promo!.label}:`, `-${formatVnd(promoAmt)} đ`));
    if (m.discount > 0) b.line(row(m.discountLabel ?? 'Giảm giá:', `-${formatVnd(m.discount)} đ`));
    if (m.shipping > 0) b.line(row('Phí giao hàng:', `${formatVnd(m.shipping)} đ`));
  } else {
    b.line(row('Tổng giảm giá món:', '0 đ'));
  }
  b.line('-'.repeat(LINE_WIDTH));
  b.bold(true).size(1, 2).line(row('TỔNG TIỀN:', `${formatVnd(m.total)} đ`)).size(1, 1).bold(false);

  const pay = m.payment;
  const payLabel =
    pay.kind === 'CASH' ? 'Tiền mặt'
      : pay.kind === 'TRANSFER_PAID' ? 'Chuyển khoản'
        : pay.kind === 'APP_PAID' ? 'Đã thanh toán qua App'
          : pay.kind === 'COD' ? 'COD - thu khi giao'
            : 'Chuyển khoản - chờ quét mã';
  b.line(row(`+ Thanh toán (${payLabel})`, pay.kind === 'TRANSFER_QR' ? '' : `${formatVnd(m.total)} đ`));
  if (pay.kind === 'COD') b.bold(true).line(row('THU CỦA KHÁCH:', `${formatVnd(m.total)} đ`)).bold(false);
  if (m.note && m.note.trim()) wrap(`Ghi chú: ${m.note.trim()}`, LINE_WIDTH).forEach((l) => b.line(l));

  // Tích điểm
  const lo = m.loyalty;
  if (lo) {
    b.line('-'.repeat(LINE_WIDTH));
    b.line(row(`Khách: ${lo.phone}`, lo.registered ? 'Thành viên App' : 'Tích điểm tại quầy'));
    if (lo.used > 0) b.line(row('Điểm đã dùng:', `-${lo.used} điểm`));
    if (lo.earned != null) b.line(row('Điểm cộng đơn này:', `+${lo.earned} điểm`));
    if (lo.balance != null) b.bold(true).line(row('Tổng điểm hiện có:', `${lo.balance} điểm`)).bold(false);
    if (!lo.registered) {
      wrap('Tải app Mọng Fruits & đăng ký bằng SĐT này để nhận toàn bộ điểm đã tích.', LINE_WIDTH)
        .forEach((l) => b.line(l));
    }
  }

  // Khối mã QR chuyển khoản
  if (pay.kind === 'TRANSFER_QR') {
    const q = pay.qr;
    b.feed(1).align('center');
    b.bold(true).line('QUÉT MÃ ĐỂ THANH TOÁN').bold(false);
    b.line(q.bankName);
    b.line(q.accountName.toUpperCase());
    b.line(q.accountNo);
    b.feed(1).qr(q.payload, 6).feed(1);
    b.bold(true).line(`Số tiền: ${formatVnd(m.total)} đ`).bold(false);
    b.line(`Nội dung CK: ${q.content}`);
    b.line('Món sẽ được làm ngay khi nhận được tiền');
  }

  // Chân bill
  b.feed(1).align('center');
  b.bold(true).line(SHOP.name).bold(false);
  for (const l of SHOP.addressLines) b.line(l);
  b.line(`Hotline: ${SHOP.hotline}`);
  for (const l of SHOP.sloganLines) b.line(l);
  b.line('Cảm ơn Quý khách!');
  b.cut();
}

// ── Tem dán ly ──────────────────────────────────────────────────────────────
export interface StampModel {
  itemName: string;
  toppings: string[];
  note?: string | null;
  price: number; // giá 1 ly (đã gồm topping)
  at: Date;
  width: number; // số ký tự / dòng của máy in tem
}
export function renderStamp(b: EscPosBuilder, s: StampModel): void {
  const w = s.width;
  b.align('center').bold(true).line(SHOP.name).bold(false);
  b.align('left').line('-'.repeat(w));
  b.bold(true).size(1, 2);
  wrap(s.itemName, w).forEach((l) => b.line(l));
  b.size(1, 1).bold(false);
  for (const t of s.toppings) wrap(`+ ${t}`, w).forEach((l) => b.line(l));
  if (s.note && s.note.trim()) wrap(`(${s.note.trim()})`, w).forEach((l) => b.line(l));
  b.line('-'.repeat(w));
  b.line(row(`${formatVnd(s.price)} đ`, `${fmtDate(s.at, '.')} ${fmtTime(s.at)}`, w));
  b.cut();
}

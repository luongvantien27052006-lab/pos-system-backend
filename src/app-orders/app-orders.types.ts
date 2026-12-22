export type PrepStatus =
  | 'PENDING'
  | 'CONFIRMED'
  | 'IN_PROGRESS'
  | 'READY'
  | 'DELIVERING'
  | 'DELIVERED'
  | 'CANCELLED';

export interface AppOrderItem {
  posProductId?: number | null;
  name: string;
  quantity: number;
  unitPrice: number;
  note?: string | null;
  options?: unknown[];
}

/** Đơn online đã dựng để hiển thị / in. */
export interface AppOrderView {
  id: number;
  appOrderId: string;
  orderCode: string;
  fulfillment: 'DELIVERY' | 'PICKUP';
  paymentMethod: 'COD' | 'BANK_QR';
  paymentStatus: 'PENDING' | 'PAID';
  customerName: string | null;
  customerPhone: string | null;
  customerAddress: string | null;
  items: AppOrderItem[];
  totalAmount: number;
  /** Tổng tiền hàng / giảm giá (gồm điểm) / phí ship — null với đơn cũ. */
  subtotal: number | null;
  discountAmount: number | null;
  shippingFee: number | null;
  prepStatus: PrepStatus;
  note: string | null;
  receivedAt: Date;
  scheduledFor: Date | null;
}
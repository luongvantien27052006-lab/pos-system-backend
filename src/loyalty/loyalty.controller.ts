import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { LoyaltyService } from './loyalty.service';

/**
 * Chỉ dành cho NHÂN VIÊN: proxy Next.js chặn 'loyalty/*' khi chưa đăng nhập
 * (ADMIN_PREFIXES) — khách quét QR tại bàn không tra được điểm người khác.
 */
@Controller('loyalty')
export class LoyaltyController {
  constructor(private readonly loyalty: LoyaltyService) {}

  /** GET /loyalty/lookup?phone=0398...&amount=85000 */
  @Get('lookup')
  lookup(@Query('phone') phone: string, @Query('amount') amount?: string) {
    return this.loyalty.lookupForPos(phone ?? '', Number(amount) || 0);
  }

  /** POST /loyalty/promo-preview  { items: [{productId, quantity}] } -> KM đang chạy cho giỏ. */
  @Post('promo-preview')
  async promoPreview(
    @Body() body: { items?: Array<{ productId: number; quantity: number }>; subtotal?: number },
  ) {
    return {
      promo: await this.loyalty.previewPromo(
        Array.isArray(body?.items) ? body.items : [],
        Number(body?.subtotal) || 0,
      ),
    };
  }

  /**
   * POST /loyalty/voucher-options { phone, items, subtotal, code? }
   * -> voucher trong ví khách cho giỏ hiện tại (kèm mức giảm / lý do không dùng được).
   */
  @Post('voucher-options')
  voucherOptions(
    @Body()
    body: {
      phone?: string;
      items?: Array<{ productId: number; quantity: number }>;
      subtotal?: number;
      code?: string;
    },
  ) {
    return this.loyalty.voucherOptions(
      String(body?.phone ?? ''),
      Array.isArray(body?.items) ? body.items : [],
      Number(body?.subtotal) || 0,
      body?.code ? String(body.code).slice(0, 50) : undefined,
    );
  }
}

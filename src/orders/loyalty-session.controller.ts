import { Body, Controller, Param, ParseIntPipe, Post } from '@nestjs/common';
import { LoyaltyService } from '../loyalty/loyalty.service';
import { SetCustomerDto } from './dto/set-customer.dto';
import { OrdersService } from './orders.service';

/**
 * Gắn SĐT khách tích điểm + số điểm dùng vào đơn (chỉ nhân viên — đường dẫn
 * 'loyalty/*' được proxy POS chặn khi chưa đăng nhập).
 */
@Controller('loyalty')
export class LoyaltySessionController {
  constructor(
    private readonly loyalty: LoyaltyService,
    private readonly orders: OrdersService,
  ) {}

  /** POST /loyalty/sessions/:sessionId  { phone, usePoints, voucherId? } */
  @Post('sessions/:sessionId')
  async setCustomer(
    @Param('sessionId', ParseIntPipe) sessionId: number,
    @Body() dto: SetCustomerDto,
  ) {
    await this.loyalty.setSessionCustomer(sessionId, dto.phone ?? null, dto.usePoints ?? 0, dto.voucherId ?? null);
    return this.orders.buildSessionView(sessionId);
  }
}

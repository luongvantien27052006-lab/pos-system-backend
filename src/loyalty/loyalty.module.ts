import { Module } from '@nestjs/common';
import { LoyaltyController } from './loyalty.controller';
import { LoyaltyService } from './loyalty.service';
import { PosVouchersService } from './pos-vouchers.service';

/** Tích điểm tại quầy, liên thông ví điểm App (dùng chung DB). */
@Module({
  controllers: [LoyaltyController],
  providers: [LoyaltyService, PosVouchersService],
  exports: [LoyaltyService],
})
export class LoyaltyModule {}

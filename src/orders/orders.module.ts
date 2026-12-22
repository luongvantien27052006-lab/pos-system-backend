import { Module } from '@nestjs/common';
import { LoyaltyModule } from '../loyalty/loyalty.module';
import { PrintingModule } from '../printing/printing.module';
import { LoyaltySessionController } from './loyalty-session.controller';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { SessionCleanupService } from './session-cleanup.service';

@Module({
  imports: [PrintingModule, LoyaltyModule],
  controllers: [OrdersController, LoyaltySessionController],
  providers: [OrdersService, SessionCleanupService],
  exports: [OrdersService], // Phần 2.4 (PaymentsModule) dùng lại markSessionPaid()
})
export class OrdersModule {}
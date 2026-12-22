// =============================================================================
//  REPO 1 (POS) · src/sync/sync.module.ts
//  Gắn InventorySyncService + controller nội bộ + worker chạy nền (drain outbox).
//  POS chưa cài @nestjs/schedule -> dùng setInterval gọn nhẹ (đủ cho 1 quán).
//  Nếu muốn chuẩn hơn: `npm i @nestjs/schedule` rồi thay bằng @Interval.
// =============================================================================
import { Module, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { DatabaseService } from '../database/database.service';
import { InventorySyncService } from './inventory-sync.service';
import { InternalSyncController } from './internal-sync.controller';

/** Kênh NOTIFY khi có sự kiện mới trong sync_outbox của POS. */
const OUTBOX_CHANNEL = 'mong_pos_outbox';

@Module({
  imports: [DatabaseModule],
  controllers: [InternalSyncController],
  providers: [InventorySyncService],
  exports: [InventorySyncService], // để ProductsModule import và gọi enqueue*
})
export class SyncModule implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('SyncWorker');
  private timer?: NodeJS.Timeout;
  private running = false;
  private again = false;
  private stopListen?: () => Promise<void>;

  constructor(
    private readonly sync: InventorySyncService,
    private readonly db: DatabaseService,
  ) {}

  /** Đẩy outbox; nếu đang chạy dở thì hẹn chạy thêm 1 lượt ngay sau. */
  private async drain(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      if (await this.sync.drainOutbox()) this.again = true;
    } catch (e) {
      this.log.error('drainOutbox lỗi: ' + (e as Error).message);
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        setImmediate(() => void this.drain());
      }
    }
  }

  async onModuleInit(): Promise<void> {
    // ĐỒNG BỘ TỨC THÌ: ghi vào sync_outbox -> Postgres phát NOTIFY -> đẩy
    // sang App ngay (trạng thái đơn, đã nhận tiền, menu, hết món...).
    try {
      await this.db.query(`
        CREATE OR REPLACE FUNCTION mong_pos_outbox_notify() RETURNS trigger
        LANGUAGE plpgsql AS $fn$
        BEGIN
          PERFORM pg_notify('${OUTBOX_CHANNEL}', '');
          RETURN NULL;
        END
        $fn$`);
      await this.db.query(
        `DROP TRIGGER IF EXISTS trg_outbox_notify ON sync_outbox`,
      );
      await this.db.query(`
        CREATE TRIGGER trg_outbox_notify
          AFTER INSERT ON sync_outbox
          FOR EACH STATEMENT EXECUTE FUNCTION mong_pos_outbox_notify()`);
    } catch (e) {
      this.log.warn(
        'Không tạo được trigger NOTIFY (vẫn chạy quét định kỳ): ' +
          (e as Error).message,
      );
    }
    this.stopListen = this.db.listen(OUTBOX_CHANNEL, () => void this.drain());

    // Quét dự phòng 10s/lần: thử lại sự kiện lỗi (App tạm chết) theo backoff.
    this.timer = setInterval(() => void this.drain(), 10_000);
    this.log.log('Worker đồng bộ đã chạy (tức thì qua NOTIFY + quét dự phòng 10s).');
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.stopListen?.();
  }
}
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client, Pool, PoolClient, QueryResultRow, types } from 'pg';

/**
 * Lớp truy cập PostgreSQL dùng chung toàn hệ thống.
 * Bọc connection pool của `pg` và cung cấp 3 hàm tiện ích.
 */
@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private pool!: Pool;

  constructor(private readonly config: ConfigService) {}

  /**
   * Gộp DB: POS và App dùng CHUNG 1 PostgreSQL, mỗi bên 1 schema
   * (POS = "pos", App = "app") vì có bảng trùng tên (orders, products...).
   * Đặt DB_SCHEMA=pos trên Railway. Không đặt -> chạy như cũ (schema public).
   */
  private searchPathOption(): { options?: string } {
    const s = (this.config.get<string>('DB_SCHEMA') ?? '').trim();
    if (!s) return {};
    if (!/^[a-z_][a-z0-9_]*$/.test(s)) {
      throw new Error(`DB_SCHEMA không hợp lệ: "${s}"`);
    }
    return { options: `-c search_path=${s},public` };
  }

  onModuleInit(): void {
    // pg mặc định trả BIGINT (OID 20) về dạng CHUỖI để tránh mất chính xác.
    // ID trong hệ thống quán cà phê không bao giờ vượt Number.MAX_SAFE_INTEGER
    // (2^53) nên ép thẳng về number — để menu/giỏ hàng nhận id là số, khớp
    // với @IsInt() ở DTO và kiểu `number` ở frontend.
    types.setTypeParser(20, (val) => parseInt(val, 10));

    this.pool = new Pool({
      connectionString: this.config.get<string>('DATABASE_URL'),
      max: Number(this.config.get('PGPOOL_MAX') ?? 10),
      ...this.searchPathOption(),
    });
    this.pool.on('error', (err) =>
      this.logger.error('Lỗi pool PostgreSQL', err),
    );
    this.logger.log('Đã khởi tạo pool kết nối PostgreSQL');
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }

  /**
   * LISTEN 1 kênh NOTIFY bằng kết nối riêng, tự kết nối lại khi rớt.
   * Mỗi lần có NOTIFY (và ngay sau khi kết nối lại) gọi [onNotify].
   * Trả về hàm dừng nghe.
   */
  listen(channel: string, onNotify: () => void): () => Promise<void> {
    if (!/^[a-z_][a-z0-9_]*$/.test(channel)) {
      throw new Error(`Tên kênh NOTIFY không hợp lệ: ${channel}`);
    }
    let stopped = false;
    let current: Client | undefined;
    let retryMs = 1000;

    const connect = async (): Promise<void> => {
      if (stopped) return;
      const client = new Client({
        connectionString: this.config.get<string>('DATABASE_URL'),
        keepAlive: true,
        ...this.searchPathOption(),
      });
      current = client;
      let retried = false;
      const retry = (why: string) => {
        if (retried || stopped) return;
        retried = true;
        client.removeAllListeners();
        void client.end().catch(() => undefined);
        this.logger.warn(
          `Mất kết nối LISTEN ${channel} (${why}) — thử lại sau ${retryMs / 1000}s`,
        );
        setTimeout(() => void connect(), retryMs);
        retryMs = Math.min(retryMs * 2, 30_000);
      };
      client.on('notification', () => onNotify());
      client.on('error', (e) => retry(e.message));
      client.on('end', () => retry('đóng kết nối'));
      try {
        await client.connect();
        await client.query(`LISTEN ${channel}`);
        retryMs = 1000;
        this.logger.log(`Đang nghe kênh "${channel}" (đồng bộ tức thì)`);
        onNotify(); // bắt các sự kiện phát ra lúc đang rớt kết nối
      } catch (e) {
        retry((e as Error).message);
      }
    };

    void connect();
    return async () => {
      stopped = true;
      await current?.end().catch(() => undefined);
    };
  }

  /** Truy vấn trả về danh sách bản ghi. */
  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const res = await this.pool.query<T>(text, params);
    return res.rows;
  }

  /** Truy vấn trả về đúng 1 bản ghi (hoặc null nếu không có). */
  async queryOne<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<T | null> {
    const rows = await this.query<T>(text, params);
    return rows[0] ?? null;
  }

  /**
   * Chạy một transaction. Tự BEGIN / COMMIT / ROLLBACK.
   * Dùng cho thao tác cần tính nguyên tử — ví dụ chốt PAID ở Phần 2.4:
   * khóa phiên (SELECT ... FOR UPDATE), tính tổng món ACTIVE, rồi cập nhật
   * status + completed_at + total_amount trong cùng một giao dịch.
   */
  async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
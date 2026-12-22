import { IsInt, IsOptional, IsString, IsUUID, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** Gắn SĐT khách tích điểm (+ số điểm dùng) vào đơn tại quầy. */
export class SetCustomerDto {
  /** Bỏ trống = gỡ khách khỏi đơn. */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  usePoints?: number;

  /** Voucher trong ví App khách muốn dùng (thay cho khuyến mại đang chạy). */
  @IsOptional()
  @IsUUID()
  voucherId?: string;
}

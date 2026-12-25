import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

/** Sửa món: trường nào gửi lên thì cập nhật trường đó. Ảnh là optional. */
export class UpdateProductDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  name?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  price?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  category_id?: number;

  /** Dung tích / khẩu phần, vd '700ml'. Gửi chuỗi rỗng để bỏ. */
  @IsOptional()
  @IsString()
  @MaxLength(30)
  size_label?: string;
}
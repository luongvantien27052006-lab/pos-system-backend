// POS BACKEND  src/categories/categories.module.ts  (FILE MỚI)
import { Module } from '@nestjs/common';
import { CategoriesService } from './categories.service';
import { CategoriesController } from './categories.controller';
import { SyncModule } from '../sync/sync.module';

@Module({
  imports: [SyncModule], // đẩy món của danh mục sang App khi ẩn/hiện
  controllers: [CategoriesController],
  providers: [CategoriesService],
})
export class CategoriesModule {}

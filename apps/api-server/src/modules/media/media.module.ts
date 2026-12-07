import { Module } from '@nestjs/common';

import { MediaController } from './media.controller';
import { MediaService } from './media.service';

/**
 * 后台 · 媒体上传模块（独立 · 通用上传端点）
 *
 * `STORAGE_PROVIDER` 由全局的 `ProvidersModule`（@Global）提供，本模块无需再 import。
 *
 * ## 为什么导出 `MediaService`
 *
 * 2026-12-07 起出现**第二个调用方**（员工端 `POST /staff/uploads`，传异常现场照）。
 * 两个入口共用同一段「按字节判定图片格式」的逻辑 —— 那正是本项目出过事故的地方
 * （用客户端声明的 `mimetype` 决定扩展名 ⇒ 落一个名实不符的对象），判据绝不允许两份。
 * 员工端的控制器注册在 `StaffModule`（员工能力集中在那里的 `controllers` 才看得见边界），
 * 只借用本模块的 service。
 */
@Module({
  controllers: [MediaController],
  providers: [MediaService],
  exports: [MediaService],
})
export class MediaModule {}

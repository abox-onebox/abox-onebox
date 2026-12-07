import { Module } from '@nestjs/common';

import { DeliveryModule } from '../delivery/delivery.module';
import { MediaModule } from '../media/media.module';
import { StaffDeliveryController } from './staff-delivery.controller';
import { StaffUploadController } from './staff-upload.controller';

/**
 * 现场员工端模块（`/staff/*` 命名空间）
 *
 * ## 与后台模块的关系
 *
 * 员工端**不重写业务**，只做「窄口暴露」：注入 `DeliveryModule` 导出的
 * `DeliveryService` / `DeliveryIncidentService`，复用与后台完全相同的方法。这样：
 *   · 两份取数/推进逻辑不会漂移（同一条链路，一处修改两处生效）；
 *   · 员工端能做什么，由本模块的 `controllers` 列表决定 —— 看得见的边界。
 *
 * ⛔ 刻意**不**在 `DeliveryModule` / `MediaModule` 里注册这些控制器：那会让 `/staff/*`
 *    的角色要求散落到别的模块，今后改那边的 `@Roles` 会连带影响员工端。
 *    `StaffUploadController` 正为此从 media 目录搬到本模块（service 仍借用 `MediaModule`）。
 *
 * 后续加能力（司机录入 / 拍照存档）都在本模块加端点或控制器，
 * 前端 `STAFF_NAV` 同步登记菜单 key（`admin-role.ts` 的 `STAFF_MENU_KEYS`）。
 */
@Module({
  imports: [DeliveryModule, MediaModule],
  controllers: [StaffDeliveryController, StaffUploadController],
})
export class StaffModule {}

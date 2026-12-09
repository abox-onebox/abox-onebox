import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Building, BuildingGroup } from '../../database/entities/building.entity';
import { MealAssignment } from '../../database/entities/meal.entity';
import {
  DeliveryBuildingArrival,
  DeliveryIncident,
  DeliveryProof,
  DeliveryRecord,
  Order,
} from '../../database/entities/order.entity';
import { AdminUser, MessageTemplate } from '../../database/entities/system.entity';
import { DeliveryIncidentController } from './delivery-incident.controller';
import { DeliveryIncidentService } from './delivery-incident.service';
import { DeliveryController } from './delivery.controller';
import { DeliveryNotifyService } from './delivery-notify.service';
import { DeliveryService } from './delivery.service';

/**
 * 配送单 模块 · 见《接口规范 v1.0》与《目录结构 v2.0》
 *
 * M4-1 实装：`DeliveryService.generateByDate()` —— T 日 00:30 按楼群生成配送单
 * （跑批由 `tasks/delivery-generate.task.ts` 委托）。
 *
 * M5-1 实装：D61 `GET /admin/deliveries`（列表 + 份数差异）+ D62 `PUT /admin/deliveries/{id}`
 * （人工修正份数 / 司机 / 车牌，`version` 乐观锁 + 写操作日志）——
 * 收口挂账 **#61**「跑批幂等不覆盖保护了人工录入，也把份数永久固化」的口子。
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      DeliveryRecord,
      DeliveryProof,
      DeliveryIncident,
      /** 楼级送达事实（一张配送单可含多栋楼，逐栋到达） */
      DeliveryBuildingArrival,
      Order,
      BuildingGroup,
      /** 楼名：楼级明细与送达通知文案要用（只读） */
      Building,
      MealAssignment,
      /** 送达群通知要读 `group_content`（文案真源），只读不写 */
      MessageTemplate,
      /** 异常推群要显示真人名，只读 */
      AdminUser,
    ]),
  ],
  controllers: [DeliveryController, DeliveryIncidentController],
  providers: [DeliveryService, DeliveryIncidentService, DeliveryNotifyService],
  exports: [DeliveryService, DeliveryIncidentService],
})
export class DeliveryModule {}

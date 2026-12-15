/**
 * 实体统一出口（41 张表）
 *
 * 依据：《数据库 ER 设计 v2.1》+《表结构评审意见 v1.0》（P0-1 ~ P0-6、P1-4、P2-1、P2-5、P2-6）
 *   + 2026-09-15 增补：`ab_withdraw` 提现申请单（M2 · 数据层缺口补齐）
 *   + 2026-09-25 增补：`ab_item_rating` 口味评价（P1-U2 · 逐菜三键 · 只增表）
 *   + 2026-10-20 增补：`ab_page_track` 页面停留埋点（U15 · 匿名聚合 · 只增表）
 *   + 2026-10-26 增补：`ab_sales_pause` 全局停售区间（W1 · 刻意不走 `ab_config`：其 60s 缓存会让停售不立刻生效）
 *   + 2026-10-29 增补：`ab_delivery_proof` 配送送达凭证（Q3 · 挂配送单而非订单 · 只增表）
 *   + 2026-11-04 增补：`ab_ai_insight` AI 产出留档（15 个 AI 节点的结论从「生成即消失」变为可回看 · 只增表）
 *   + 2026-12-03 增补：`ab_leader_status_log` 团长在职/停职区间留痕（佣金按**确认收口时刻**卡的唯一判据来源 · append-only · 只增表）
 *   + 2026-12-07 增补：`ab_delivery_incident` 交付异常（第四批 · **刻意与 `ab_delivery_proof` 分开**：凭证=送到了的证据，
 *     异常=没送全的证据，混用会让「今天还缺几个楼群凭证」当场归零 · 只增表）
 *   + 2026-12-09 增补：`ab_delivery_building_arrival` 楼级送达事实（配送单粒度是**楼群**，而一个楼群可含多栋楼；
 *     到达必须下沉到楼，否则一次点击会把整群标成已送达 —— 另一栋的货可能还在车上 · 只增表，不改粒度）
 *
 * 用户与角色域（5）：User / TeamLeader / LeaderInvite / LeaderStatusLog（2026-12-03 新增） / Building
 * 楼群域（1）：BuildingGroup
 * 商家域（2）：Supplier / Item
 * 套餐域（3）：SetMeal / SetMealItem / MealAssignment
 * 供应商生产域（2）：SupplierItemDaily / SupplierItemCenterDaily（M3-8 新增）
 * 订单与支付域（8）：Order / PaymentLog / Refund / DeliveryRecord / DeliveryProof（Q3 新增） / DeliveryIncident（2026-12-07 新增） / DeliveryBuildingArrival（2026-12-09 新增） / ItemRating（P1-U2 新增）
 * 财务域（6）：Commission / SupplierShare / Balance / BalanceLog / DistributionCenter / Withdraw
 * 券域（2）：CouponDef / UserCoupon（独立券系统 · 2026-10-23）
 * 系统域（12）：AdminUser / OperationLog / SysConfig / Message / MessageTemplate / OperationRequest（阶段3 新增） / OpBlocklist / PageTrack（U15 新增） / SalesPause（W1 新增） / AiInsight（2026-11-04 新增） / ExportTask / WecomBinding
 *
 * ⚠️ 合计以 `ALL_ENTITIES` 为准（当前 41 张）—— `schema:parity` 是权威对账器，
 *    上面分类注释只是人读的索引，别拿它当计数真源。
 */
export * from './user.entity';
export * from './leader.entity';
export * from './building.entity';
export * from './supplier.entity';
export * from './meal.entity';
export * from './order.entity';
export * from './finance.entity';
export * from './withdraw.entity';
export * from './payout-authorization.entity';
export * from './coupon.entity';
export * from './system.entity';
export * from './ai-insight.entity';
export * from './export-task.entity';

import { User } from './user.entity';
import { TeamLeader, LeaderInvite, LeaderStatusLog } from './leader.entity';
import { Building, BuildingGroup } from './building.entity';
import { Supplier, Item, SupplierItemDaily, SupplierItemCenterDaily } from './supplier.entity';
import { SetMeal, SetMealItem, MealAssignment } from './meal.entity';
import {
  Order,
  PaymentLog,
  Refund,
  DeliveryRecord,
  DeliveryProof,
  DeliveryIncident,
  DeliveryBuildingArrival,
  ItemRating,
} from './order.entity';
import {
  Commission,
  SupplierShare,
  Balance,
  BalanceLog,
  DistributionCenter,
} from './finance.entity';
import { Withdraw } from './withdraw.entity';
import { CouponDef, UserCoupon } from './coupon.entity';
import {
  AdminUser,
  OperationLog,
  SysConfig,
  Message,
  MessageTemplate,
  OperationRequest,
  OpBlocklist,
  PageTrack,
  SalesPause,
} from './system.entity';
import { AiInsight } from './ai-insight.entity';
import { ExportTask } from './export-task.entity';
import { PayoutAuthorization } from './payout-authorization.entity';

/**
 * 企微绑定表（`ab_wecom_binding`）的实体住在功能模块里，不在本目录。
 *
 * ⚠️ 为什么要从这里 import：`database.module.ts` 用的是**显式清单**
 *    `entities: ALL_ENTITIES`（不是 `autoLoadEntities`）。漏登记的症状不是启动失败，
 *    而是运行到那一步才炸 `EntityMetadataNotFoundError: No metadata for "WecomBinding"` ——
 *    线上表现成「列表 500、写入参数校验失败」，看起来像两个无关的 bug。
 *    实测 2026-11-01 踩过：漏登记 + 路径作用域错，两个问题叠在一起排查了很久。
 * ⚠️ 也因为漏登记，`schema:parity` / `index:parity` **根本不检查这张表** ——
 *    门禁全绿不代表它被覆盖了。加实体必须同时进这个清单。
 */
import { WecomBinding } from '../../modules/wecom-kb/wecom-binding.entity';

/** 全量实体数组（TypeORM 注册用） */
export const ALL_ENTITIES = [
  User,
  TeamLeader,
  Building,
  LeaderInvite,
  LeaderStatusLog,
  BuildingGroup,
  Supplier,
  Item,
  SetMeal,
  SetMealItem,
  MealAssignment,
  SupplierItemDaily,
  SupplierItemCenterDaily,
  Order,
  PaymentLog,
  Refund,
  DeliveryRecord,
  DeliveryProof,
  DeliveryIncident,
  DeliveryBuildingArrival,
  ItemRating,
  Commission,
  SupplierShare,
  Balance,
  BalanceLog,
  DistributionCenter,
  Withdraw,
  CouponDef,
  UserCoupon,
  AdminUser,
  OperationLog,
  SysConfig,
  Message,
  MessageTemplate,
  OperationRequest,
  OpBlocklist,
  PageTrack,
  SalesPause,
  WecomBinding,
  AiInsight,
  ExportTask,
  PayoutAuthorization,
];

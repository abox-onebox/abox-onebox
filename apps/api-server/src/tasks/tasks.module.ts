import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { OperationLog } from '../database/entities/system.entity';
import { DeliveryModule } from '../modules/delivery/delivery.module';
import { FinanceModule } from '../modules/finance/finance.module';
import { MealModule } from '../modules/meal/meal.module';
import { OrderModule } from '../modules/order/order.module';
import { PaymentModule } from '../modules/payment/payment.module';
import { SupplierModule } from '../modules/supplier/supplier.module';
import { TeamLeaderModule } from '../modules/team-leader/team-leader.module';
import { ScheduleService } from './schedule.service';
import { ScheduleAdminService } from './schedule-admin.service';
import { ScheduleAdminController } from './schedule-admin.controller';
import { ScheduleRegistrar } from './schedule.registrar';
import { MealPublishTask } from './meal-publish.task';
import { CutoffTask } from './cutoff.task';
import { DeliveryGenerateTask } from './delivery-generate.task';
import { AutoConfirmTask } from './auto-confirm.task';
import { CommissionSettleTask } from './commission-settle.task';
import { SupplierShareTask } from './supplier-share.task';
import { ReconciliationTask } from './reconciliation.task';
import { LeaderExpireTask } from './leader-expire.task';
import { PayReconcileTask } from './pay-reconcile.task';
import { TraineeWarnTask } from './trainee-warn.task';
import { WithdrawTransferReconcileTask } from './withdraw-transfer-reconcile.task';

/**
 * 定时任务模块（时间点与目标日期以 `schedule.service.ts` 的 `TASK_SCHEDULES` 为准）
 *
 * ## 两条纪律
 * 1. **任务不重抄业务口径**，一律委托对应模块的服务 —— 跑批与「运维手动补跑」
 *    共用同一执行口，避免「跑批一种算法、点按钮另一种」。
 * 2. **目标日期不在任务里算** —— 一律走 `ScheduleService.requireDateForTask()`，
 *    它从 `TASK_SCHEDULES` 推导。这是对 M4 头号陷阱「同刻不同日」的防御
 *    （`meal-publish` 与 `auto-confirm` 同刻触发，却分属明日 / 今日）。
 *
 * ## 委托关系（M4-2 后 10 个任务全部实装；P3 于 2026-10-29 增第 9 个高频任务；
 * ## 2026-11-18 增第 10 个 `trainee-warn`；2026-12-17 增第 11 个
 * ## `withdraw-transfer-reconcile` 高频查单）
 * | 任务 | 委托目标 |
 * | --- | --- |
 * | `meal-publish` | `MealModule.MealAdminService.publishByDate()` |
 * | `cutoff` | `OrderModule.OrderService.cutoffByDate()` + `SupplierModule.SupplierService.freezeProducePlan()` |
 * | `delivery-generate` | `DeliveryModule.DeliveryService.generateByDate()` |
 * | `auto-confirm` | `OrderModule.OrderService.autoConfirmByDate()`（内含批量确认 + 计佣 + 晋级审计） |
 * | `commission-settle` | `FinanceModule.CommissionService.settlePending()` |
 * | `supplier-share` | `FinanceModule.SupplierShareService.runDaily()` |
 * | `reconciliation` | `FinanceModule.ReconciliationService.reconcile()`（不入账，只读 + 不平告警） |
 * | `leader-expire` | `TeamLeaderModule.LeaderPromotionService.expireTrainees()` |
 * | `pay-reconcile` | `PaymentModule.PayReconcileService.reconcile()`（每 30 分钟 · 高频） |
 * | `trainee-warn` | `TeamLeaderModule.LeaderPromotionService.warnExpiringTrainees()`（每日 10:00） |
 * | `withdraw-transfer-reconcile` | `FinanceModule.WithdrawAdminService.reconcilePayingTransfers()`（每 30 分钟 · 只查单不重发） |
 *
 * ⚠️ 依赖方向全部**单向**（`TasksModule → 各业务模块`），业务模块不反向依赖本模块，
 *    因此不存在循环。
 *
 * ⚠️ `forFeature([OperationLog])` 只给 `reconciliation` 用：跑批发现对账不平时要落一条
 *    **持久告警**（用户 2026-09-17 裁定「落操作日志」，零 DDL）。放任务层而非
 *    `ReconciliationService` 里，是为了保住该服务「**纯读视图**」的契约
 *    （D43 两接口都不写库，见 finance.module.ts 头注）。
 *
 * ## ⚠️ 任务的 cron 由 `ScheduleRegistrar` **运行时**注册（M5-3 · #49）
 * 11 个任务类里**没有** `@Cron` 装饰器 —— 它们是**元数据**，在模块加载时求值一次，
 * 后台改「开团/截单时刻」无法影响，表现为「配了不生效」。改由注册器在
 * `onModuleInit` 里按**生效配置**生成 cron 并 `SchedulerRegistry.addCronJob()`。
 * ⚠️ 该注册器**必须出现在 providers 里** —— 漏了它的后果不是报错，而是
 *    「11 个任务从此都不跑」（e2e 全走补跑接口，发现不了）。注册器内部有逐名核对兜底。
 *    ⭐ 它还订阅时间轴变更做**热重载**：改「截单时间」这类配置后，cron 立即跟着换，
 *    无需重启 —— 否则会出现「下单窗口已变、跑批仍按旧时刻跑」的半生效状态。
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([OperationLog]),
    TeamLeaderModule,
    FinanceModule,
    MealModule,
    OrderModule,
    SupplierModule,
    DeliveryModule,
    // P3（2026-10-29）：`pay-reconcile` 跑批要用 `PayReconcileService`
    // （PaymentModule 已导出它）。依赖方向仍单向：Tasks → Payment → Order，无环。
    PaymentModule,
  ],
  controllers: [ScheduleAdminController],
  providers: [
    ScheduleService,
    ScheduleAdminService,
    ScheduleRegistrar,
    MealPublishTask,
    CutoffTask,
    DeliveryGenerateTask,
    AutoConfirmTask,
    CommissionSettleTask,
    SupplierShareTask,
    ReconciliationTask,
    LeaderExpireTask,
    PayReconcileTask,
    TraineeWarnTask,
    WithdrawTransferReconcileTask,
  ],
})
export class TasksModule {}

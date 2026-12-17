import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import {
  Balance,
  BalanceLog,
  Commission,
  DistributionCenter,
  SupplierShare,
} from '../../database/entities/finance.entity';
// E5 台账口径：按「配送日 / 楼宇」批量退款要读楼宇名（确认弹窗里不能出现「楼宇#3」）
import { Building } from '../../database/entities/building.entity';
import { TeamLeader } from '../../database/entities/leader.entity';
import { Order, PaymentLog, Refund } from '../../database/entities/order.entity';
import { Item, Supplier, SupplierItemDaily } from '../../database/entities/supplier.entity';
import { OperationLog } from '../../database/entities/system.entity';
import { User } from '../../database/entities/user.entity';
import { Withdraw } from '../../database/entities/withdraw.entity';
import { PayoutAuthorization } from '../../database/entities/payout-authorization.entity';
// 代金券（2026-10-23）：`RefundService.settleRefundDb` 在退款审批通过时**退券**
//   （券在建单时已核销，不退则用户白丢一张）。依赖方向 `FinanceModule → CouponModule`
//   单向：CouponModule 只依赖 DataSource，不回指 Finance，无环。
import { CouponModule } from '../coupon/coupon.module';
import { MessageModule } from '../message/message.module';
import { StatsModule } from '../stats/stats.module';
import { BalanceAdminService } from './balance-admin.service';
import { CommissionService } from './commission.service';
import {
  FinanceAdminController,
  TransferNotifyController,
  AuthorizationNotifyController,
} from './finance-admin.controller';
import { FinanceService } from './finance.service';
import { InvoiceService } from './invoice.service';
import { LeaderFinanceController } from './leader-finance.controller';
import { PayoutService } from './payout.service';
import { PayoutAuthorizationService } from './payout-authorization.service';
import { ReconciliationService } from './reconciliation.service';
import { RefundAdminController } from './refund-admin.controller';
import { RefundAdminService } from './refund-admin.service';
import { RefundBatchService } from './refund-batch.service';
import { RefundService } from './refund.service';
import { ReversalService } from './reversal.service';
import { SupplierShareAdminController } from './supplier-share-admin.controller';
import { SupplierShareService } from './supplier-share.service';
import { TaxReportService } from './tax-report.service';
import { WithdrawService } from './withdraw.service';
import { WithdrawAdminService } from './withdraw-admin.service';

/**
 * 财务模块 · 见《接口规范 v1.0》§4.4 / §6.5 与《目录结构 v2.0》
 *
 * 本期已实装：
 *   · 团长侧四接口：L10 佣金明细 · L11 余额 · L12 提现 · L13 提现记录
 *   · `RefundService` —— L7 团长代退申请（C6 第一段）+ **D11 后台强制退款（第三段）**
 *     + **D41/D42 退款审批（第二段）**
 *   · `ReversalService` —— C6 反向结算（**余额退回 + 佣金反冲**；⭐ 自营口径下
 *     **不再冲减供应商应付**，见 `reversal.service.ts` 头注）
 *   · `RefundAdminService` —— 后台 D40 退款流水 / D41 通过 / D42 驳回（P34）
 *   · **M3-9 `SupplierShareService` —— S9 应付结算**（出单 / 列表 / 付款登记 / 未出单异常清单）
 *     + `SupplierShareAdminController`（`/admin/supplier-shares/*`）+ 跑批 `SupplierShareTask`
 *
 *  · **M3-13 `FinanceService` —— D33 资金总览 / D34 佣金明细 / D35 佣金入账**：
 *    `FinanceAdminController`（`/admin/finance/*`）。D33 的收入/成本/毛利**取 `StatsService`**
 *    （与 D47 看板同函数），只补资金视角独有的应付状态、已退金额、余额负债、待入账佣金。
 *
 *  · **M3-14 `BalanceAdminService` —— D38 余额账户 / D39 余额调整**（同挂
 *    `FinanceAdminController`）：`ab_balance` 快照 + `ab_balance_log` 账本的同源读端；
 *    ⭐ 负债合计直接调 `FinanceService.loadLiability()`（**与 D33 同函数**，不另算一套）。
 *    D39 是资金动作 → 方法级白名单收窄 + 必带幂等键 + 乐观锁。
 *
 *  · **M3-15 `ReconciliationService` —— D43 微信对账** / **`InvoiceService` —— D44 发票管理**
 *    （同挂 `FinanceAdminController`）。两者都是**纯读**视图、**零 DDL**：
 *    D43 = 订单 ↔ 支付流水 ↔ 退款三头核对（差异清单，`date` 是**支付日**）；
 *    D44 = 从 `ab_supplier_share` 派生的「供应商 × 月份」开票台账（三态）。
 *    ⚠️ D43 一期**拿不到微信账单**（无商户号），出参强制标注 `channel.source='local_only'`
 *    —— 绝不报「已与微信对平」（那会让真正的差异永远不可见）。
 *
 *  · ⭐ **M4-4 `WithdrawAdminService` —— D45 提现审批列表 / D46 批准 · D46a 驳回 ·
 *    D46b 到账回执 · D46c 打款失败**（同挂 `FinanceAdminController`）。
 *    本批把 L12「申请即冻结」打开的那条资金链**收口**：此前后台无任何端点能推进
 *    提现单，单子永远停在 `pending`，被冻结的钱既出不去也回不来，且 C3 退团守卫
 *    会以「有未完成的提现」把团长**永久困住**（错误文案还写着「等待提现到账」）。
 *    三路解冻共用一个 `releaseFrozen()`；到账按**申请金额**（非实付）累加 `total_out`。
 *
 * ⚠️ **角色白名单已收敛**：`FINANCE_READ_ROLES`（类级，含 `operator`）与
 *    `FUND_ACTION_ROLES`（方法级资金动作，不含 `operator`）定义在
 *    `finance.constants.ts`，由 D35 / D39 / D41 / D42 / D46 系列**共用一份**
 *    —— 此前五处各写字面量，漂移不报错。
 *
 * 后台侧仍待写：无（M35 全部端点 D1–D60 已实装）。
 *
 * ⚠️ 依赖方向：`OrderModule → FinanceModule`（取 Refund/Reversal），单向无循环。
 *    `OrderModule` 自身也持有 `Refund` 实体（历史原因：`RefundService` 曾住在
 *    order 模块），TypeORM `forFeature` 重复注册同一实体是合法的，不会产生双份表。
 *
 * ⚠️ M3-9 为何直接 forFeature `Supplier` / `Item` / `SupplierItemDaily` 而不依赖
 *    `SupplierModule`：出单要按 (供应商, 商品) 读**出餐计划的实收量**，属实体级读取。
 *    为此 import `SupplierModule` 会在 FinanceModule ↔ SupplierModule 之间拉出一条
 *    服务依赖（将来供应商端若要复用财务服务就成环），而实体级依赖不构成模块循环
 *    —— 与 M3-5 `TeamLeaderModule`、M3-6 `SupplierModule` 的既有处理一致。
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      Commission,
      SupplierShare,
      Balance,
      BalanceLog,
      DistributionCenter,
      Withdraw,
      TeamLeader,
      Order,
      Refund,
      Building,
      // M3-15：D43 对账要读**支付流水**（本地微信支付落痕）—— 与订单/退款三头核对
      PaymentLog,
      User,
      // 2026-12-15：免确认收款授权（`ab_payout_authorization`，一团长一行）
      PayoutAuthorization,
      // M3-9 应付结算（S9）读取口径所需
      Supplier,
      Item,
      SupplierItemDaily,
      // ⭐ M4-3：`RefundService` 在「退款重试入队失败」时要落一条 `module=queue`
      //    操作日志（那是「账务已冲销、钱却没退也没重试」的唯一留痕）。
      //    ⚠️ **必须在此显式注册**：`CommonModule` 虽然 `@Global()` 且
      //    `forFeature([TeamLeader, OperationLog])`，但它的 `exports` 里没有
      //    `TypeOrmModule` —— `@Global()` 只让该模块**自己 exports 的东西**全局可见，
      //    从别处 import 进来的 provider 不会二次导出。故 `OperationLogRepository`
      //    在 FinanceModule 上下文不可解析（启动即 `Nest can't resolve dependencies`）。
      //    与 `tasks.module.ts` / `admin.module.ts` 的既有做法一致：谁注入谁注册。
      OperationLog,
    ]),
    // M3-12：退款成功后的「退款结果通知」投递口（必推项，见 message-template.specs）
    MessageModule,
    // 代金券（2026-10-23）：退款审批通过时退券
    CouponModule,
    // M3-13：D33 资金总览的**收入/成本/毛利口径**直接取看板服务（同一函数 = 不可能漂移）。
    //   依赖方向 `FinanceModule → StatsModule` 单向：StatsModule 只依赖
    //   DataSource 与 BizConfigService，不回指 Finance，无环。
    StatsModule,
  ],
  controllers: [
    FinanceAdminController,
    // 2026-12-10：微信商家转账结果回调（/pay/transfer-notify，免 JWT）
    TransferNotifyController,
    // 2026-12-15：免确认收款授权结果回调（/pay/authorization-notify，免 JWT）
    AuthorizationNotifyController,
    LeaderFinanceController,
    RefundAdminController,
    SupplierShareAdminController,
  ],
  providers: [
    CommissionService,
    FinanceService,
    BalanceAdminService,
    // M3-15：D43 微信对账 / D44 发票管理（均为纯读视图，零 DDL）
    ReconciliationService,
    InvoiceService,
    WithdrawService,
    // M4-4：D45 提现审批列表 + D46 批准 / D46a 驳回 / D46b 到账回执 / D46c 打款失败
    WithdrawAdminService,
    // 2026-12-10：C11 出款通道编排（微信商家转账）—— 此前是 `export {}` 空壳
    PayoutService,
    // 2026-12-15：免确认收款授权（申请 / 回调 / 查询 / 解除 / 出款取授权单号）
    PayoutAuthorizationService,
    RefundService,
    ReversalService,
    RefundAdminService,
    // E5：批量退款审批（编排层，逐笔复用 RefundService 的同一执行口）
    RefundBatchService,
    SupplierShareService,
    // 2026-12-10：平台涉税信息季度导出（国务院令 810 号 + 税总 2025 年第 15 号）
    TaxReportService,
  ],
  exports: [
    CommissionService,
    WithdrawService,
    RefundService,
    ReversalService,
    // 导出给 `tasks/supplier-share.task.ts`（T+1 02:10 跑批共用同一执行口）
    SupplierShareService,
    // M4-2 导出给 `tasks/reconciliation.task.ts`（每日 04:00 跑批走**同一个**
    // `reconcile()` —— 保证「跑批看到的数」与「运营点开 D43 页面看到的数」永远一致）
    ReconciliationService,
    // 2026-12-17：导出给 `tasks/withdraw-transfer-reconcile.task.ts`（每 30 分钟自动查单
    // 补齐「打款中」提现单；只查单不重发，复用 `queryTransfer()` 同一执行口）
    WithdrawAdminService,
  ],
})
export class FinanceModule {}

import { Injectable, Logger } from '@nestjs/common';

import { WithdrawAdminService } from '../modules/finance/withdraw-admin.service';
import { ScheduleService } from './schedule.service';

const NAME = 'withdraw-transfer-reconcile' as const;

/**
 * 每 30 分钟 · 提现转账自动查单补齐（2026-12-17 · 第 11 个任务 · P0-1）
 *
 * ## 它补的是「钱到账了、账还锁着」的单边账
 *
 * 2026-12-17 线上实测：授权后转账接口 `/v3/fund-app/mch-transfer/transfer-bills/transfer`
 * **不接受 `notify_url`**（传了直接 400 PARAM_ERROR），到账结论只剩「同步响应 SUCCESS」、
 * 「回调」或「运营手动点查结果」。只要同步只回过程态（`WAIT_USER_CONFIRM` / `TRANSFERING`）
 * 或回调丢失，提现单停在 `PAYING`、`frozen` 不减 —— 没有定时查单就会一直挂着。
 *
 * ## 只查单，绝不重发
 *
 * 扫描 `PAYING` 超龄提现单，逐笔调用 `WithdrawAdminService.queryTransfer()`（与后台
 * 「查结果」按钮**同一执行口**）：`SUCCESS` → `markPaid`，`FAIL` / `CANCELLED` →
 * `markFailed`，资金仍只经 `releaseFrozen()` 唯一收口。**绝不调用发起转账** ——
 * 微信原文要求「遇到错误码先查单、明确 FAIL 才允许换单」，自动重发会带来重复出款风险。
 *
 * ## 为什么是每 30 分钟、`timelineKey: null`
 *
 * 与 `pay-reconcile` 同理：它扫的是「此刻在途的提现单」，与某一天的数据无关，
 * `cronOf()` 表达不了分钟级节奏。触发时刻错开 15 分钟（`:15 / :45`），避免与
 * `pay-reconcile` 同一秒一起抢 CPU；锁 TTL 30 分钟与频率同频。
 */
@Injectable()
export class WithdrawTransferReconcileTask {
  private readonly logger = new Logger(WithdrawTransferReconcileTask.name);

  constructor(
    private readonly sched: ScheduleService,
    private readonly withdraw: WithdrawAdminService,
  ) {}

  /** 跑批入口（**带锁**）—— 由 `ScheduleRegistrar` 动态注册后触发 */
  async handle(): Promise<void> {
    const outcome = await this.sched.run(NAME, () => this.runOnce());
    if (outcome.error || !outcome.result) return;
    const r = outcome.result;

    if (r.errors > 0) this.logger.error(`提现转账自动查单失败 ${r.errors} 笔（下轮重试）`);
    if (r.paid > 0) {
      this.logger.warn(
        `提现转账自动查单补齐 ${r.paid} 笔到账收口（说明同步仅到过程态或回调丢失，请排查）`,
      );
    }
    if (r.failed > 0) this.logger.warn(`提现转账自动查单确认失败 ${r.failed} 笔（已原路解冻）`);
    if (r.missing > 0) {
      this.logger.warn(`提现转账自动查单查无此单 ${r.missing} 笔（保持 PAYING，需人工核对）`);
    }
    this.logger.log(
      `提现转账自动查单完成：扫描 ${r.scanned} / 到账 ${r.paid} / 失败 ${r.failed} / ` +
        `仍在途 ${r.pending} / 查无 ${r.missing} / 异常 ${r.errors}`,
    );
  }

  /**
   * 业务执行口（**不含锁**）—— 跑批与手动补跑共用
   *
   * 与出餐日无关（扫的是此刻在途的提现单），故忽略 `_date`。
   * 手动补跑：`POST /admin/schedule/withdraw-transfer-reconcile/run`。
   */
  async runOnce(_date?: string) {
    return this.withdraw.reconcilePayingTransfers();
  }
}

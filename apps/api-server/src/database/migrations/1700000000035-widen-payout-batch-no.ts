import { MigrationInterface, QueryRunner } from 'typeorm';

import { columnExists, tableExists } from '../migration-utils';

/**
 * 扩宽 `payout_batch_no`：32 → 64（2026-12-14 生产事故）
 *
 * ## 现场
 *
 * 12-14 15:49 首次**真正成功**发起微信商家转账，微信已受理
 * （`state=WAIT_USER_CONFIRM`，`transfer_bill_no=1330001001207072612140091066921290`），
 * 随后写库报 `Data too long for column 'payout_batch_no'`：
 *
 * - 钱已经在路上（微信侧已建单，等用户确认）；
 * - 状态没落成 `paying`、`package_info` 也没存下 ⇒ 团长端拿不到收款凭据；
 * - 表现成「后台报系统繁忙，其实钱已经发出去了」——最危险的一类中间态。
 *
 * ⛔ 前两次（12-12）都被 `NOT_ENOUGH` 挡在**更前面**（请求根本没到建单那一步），
 *    所以这个长度问题直到「余额到位、请求真正成功」那一刻才暴露 ——
 *    典型的「失败路径跑熟了，成功路径从没跑过」。
 *
 * ## 为什么是 64
 *
 * 微信 `transfer_bill_no` 实测 **34 位**；`varchar(32)` 差 2 位。
 * 取 64 留一倍余量，同时容纳历史人工批次号（`PB{yyyyMMdd}`）。
 *
 * ⚠️ `down` 只在没有 34 位存量值时可回滚；生产已存在微信单号，
 *    回滚会截断/报错，故 `down` 仅在空表环境使用。
 */
export class WidenWithdrawPayoutBatchNo1700000000035 implements MigrationInterface {
  name = 'WidenWithdrawPayoutBatchNo1700000000035';

  async up(qr: QueryRunner): Promise<void> {
    if (!(await tableExists(qr, 'ab_withdraw'))) return;
    if (!(await columnExists(qr, 'ab_withdraw', 'payout_batch_no'))) return;

    await qr.query(
      "ALTER TABLE `ab_withdraw` MODIFY COLUMN `payout_batch_no` VARCHAR(64) NULL COMMENT '微信转账单号（transfer_bill_no，34 位）/ 历史人工批次号'",
    );
  }

  async down(qr: QueryRunner): Promise<void> {
    if (!(await tableExists(qr, 'ab_withdraw'))) return;
    if (!(await columnExists(qr, 'ab_withdraw', 'payout_batch_no'))) return;

    await qr.query(
      "ALTER TABLE `ab_withdraw` MODIFY COLUMN `payout_batch_no` VARCHAR(32) NULL COMMENT '出款批次号（人工登记）'",
    );
  }
}

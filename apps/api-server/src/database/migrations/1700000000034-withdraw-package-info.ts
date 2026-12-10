import { MigrationInterface, QueryRunner } from 'typeorm';

import { columnExists, tableExists } from '../migration-utils';

/**
 * 提现单增加 `package_info`：微信「商家转账」待确认收款的凭据（2026-12-10）
 *
 * ## 不加这一列，自动打款是断的
 *
 * 新版商家转账（`/v3/fund-app/mch-transfer`）**没有「免确认直接到账」的开关**：
 * 商户发起后状态是 `WAIT_USER_CONFIRM`，响应里带一串 `package_info`，
 * 用户须在小程序里点「确认收款」（`wx.requestMerchantTransfer({ package })`）才落账。
 * 官方原文：「单据创建后，用户 **24 小时内**不领取将过期关闭」。
 *
 * 也就是说：`package_info` 只在**发起那一刻的响应里**出现一次，
 * 不存下来 → 团长永远拿不到它 → 24 小时后单据自动撤销、资金解冻。
 * 现场形态极具误导性：后台显示「已发起」、团长零钱一分没进、平台账上钱还锁着。
 *
 * ## 为什么是 512
 *
 * `package_info` 是微信生成的短串（示例 `affffddafdfafddffda==`），
 * 但官方未承诺长度上限。512 足够宽裕，且不会因为意外超长被静默截断
 * （截断的 package 无法拉起收款页，且错误信息只会说「参数错误」）。
 *
 * ## 与 `payout_batch_no` 的分工
 *
 * - `payout_batch_no` 存**微信转账单号**（`transfer_bill_no`），用于查单与对账；
 * - `package_info` 只服务于「团长点一下收款」，成功收口后即可视为无效数据。
 *   故不设索引，也不参与任何资金判断。
 */
export class WithdrawPackageInfo1700000000034 implements MigrationInterface {
  name = 'WithdrawPackageInfo1700000000034';

  async up(qr: QueryRunner): Promise<void> {
    if (!(await tableExists(qr, 'ab_withdraw'))) return;

    if (!(await columnExists(qr, 'ab_withdraw', 'package_info'))) {
      await qr.query(
        "ALTER TABLE `ab_withdraw` ADD COLUMN `package_info` VARCHAR(512) NULL COMMENT '微信商家转账待确认收款 packageInfo（仅 WAIT_USER_CONFIRM 有值，24h 过期）'",
      );
    }
  }

  async down(qr: QueryRunner): Promise<void> {
    if (!(await tableExists(qr, 'ab_withdraw'))) return;

    if (await columnExists(qr, 'ab_withdraw', 'package_info')) {
      await qr.query('ALTER TABLE `ab_withdraw` DROP COLUMN `package_info`');
    }
  }
}

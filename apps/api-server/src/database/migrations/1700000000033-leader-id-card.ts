import { MigrationInterface, QueryRunner } from 'typeorm';

import { columnExists, tableExists } from '../migration-utils';

/**
 * 团长身份证号：`ab_team_leader` 增加 `id_card`（2026-12-10）
 *
 * ## 为什么现在必须有这一列
 *
 * 出款与报送两条路，都卡在同一件事上：**不知道这个人是谁**。
 *
 * 1. **税务报送** —— 《互联网平台企业涉税信息报送规定》（国务院令 810 号）
 *    要求报送从业人员「姓名 + 证件类型 + **证件号码**」，配套的 2025 年第 15 号
 *    公告把小程序明列在范围内。缺证件号码，报送表填不出来。
 * 2. **灵活用工平台代发** —— 平台代发即代征个税，收款人必须实名到身份证；
 *    仅有「姓名 + 银行卡号」在平台侧过不了四要素核验。
 *
 * 此前全库**没有任何身份证字段**（`ab_team_leader` 只有 `real_name` / `phone`，
 * `ab_user` 只有 `phone` / `recipient_name`）—— 这不是「少一列」，是
 * 「两条路都跑不通」，而且不会报错：流程会一路走到「导不出清单」才停住。
 *
 * ## 为什么放在 `ab_team_leader` 而不是 `ab_user`
 *
 * 证件号是**佣金结算主体的身份**，不是「一个微信用户」的属性：
 * 同一个自然人可能既是参团用户又是团长，但只有取得佣金时才需要报税。
 * 放在 `ab_user` 会让所有普通用户都被要求实名，属过度收集。
 *
 * ## 存全号、出参脱敏（与 `payout_account` 同一口径）
 *
 * 报送与代发都需要完整证件号，脱敏存储等于把号码永久丢掉（`payout_account`
 * 已经踩过一次：绑定那一刻就只剩 `6222****1234`）。
 * ⇒ **入库全号，出参一律走 `maskIdCard()`**，校验单点 `checkIdCard()`。
 *
 * ## 幂等与可重入
 *
 * 列先查 `information_schema` 再建；`down()` 对称删除。
 * 本地 sqlite 由实体 `synchronize` 建表、不跑本迁移，两侧漂移会在 `schema:parity` 转红。
 */
export class LeaderIdCard1700000000033 implements MigrationInterface {
  name = 'LeaderIdCard1700000000033';

  async up(qr: QueryRunner): Promise<void> {
    if (!(await tableExists(qr, 'ab_team_leader'))) return;

    if (!(await columnExists(qr, 'ab_team_leader', 'id_card'))) {
      await qr.query(
        "ALTER TABLE `ab_team_leader` ADD COLUMN `id_card` VARCHAR(32) NULL COMMENT '身份证号（全号存储 · 出参脱敏 · 税务报送与代发实名用）'",
      );
    }
  }

  async down(qr: QueryRunner): Promise<void> {
    if (!(await tableExists(qr, 'ab_team_leader'))) return;

    if (await columnExists(qr, 'ab_team_leader', 'id_card')) {
      await qr.query('ALTER TABLE `ab_team_leader` DROP COLUMN `id_card`');
    }
  }
}

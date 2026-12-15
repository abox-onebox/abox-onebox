import { MigrationInterface, QueryRunner } from 'typeorm';

import { tableExists } from '../migration-utils';

/**
 * 新建 `ab_payout_authorization`：微信「免确认收款」授权单（2026-12-14 · 只增表）
 *
 * ## 要解决的事
 *
 * 新版商家转账默认是「用户确认模式」：**每一笔**佣金都要团长进小程序点「立即收款」。
 * 这个按钮在提现记录第三屏，实测团长找不到就来问 —— 团长规模一上来，
 * 客服触点随提现笔数线性增长，而且 24 小时不点单据自动撤销。
 *
 * 微信官方给的解法是「用户授权免确认」：用户点一次「同意」，
 * 此后转账直接进零钱，既无 24 小时过期，也没有「钱在哪」的追问。
 *
 * ## 表设计要点
 *
 * - **`uk_payout_auth_leader` 唯一**：微信原文「一个用户账号对应唯一一个生效中的授权」。
 *   按团长 upsert（失效后重新申请复用同一行、换授权单号），
 *   而不是每次插一行 —— 插多行的直接后果是「回调回来不知道该更新哪条」。
 * - **`uk_payout_auth_out_no` 唯一**：授权单号是回调与查单的唯一键。
 * - **`authorization_id` 可空**：授权生效前没有它；⛔ 授权生效却没存下它，
 *   等于白让用户点一次，下一笔仍要确认 —— 回调与「查授权结果」两条路径都要落库。
 * - **`package_info` VARCHAR(1024)**：拉起授权页的一次性凭据（24 小时内可复用）。
 *   ⚠️ 12-14 刚因 `payout_batch_no` 只有 32 位而「微信已受理、写库失败」，此处留足。
 * - **无外键**：既有约定（FK 只存在于文档，不进 DDL）。
 *
 * ## ⚠️ 与实体逐列一致（schema:parity / index:parity 判据）
 *
 * 实体：`entities/payout-authorization.entity.ts` 的 `PayoutAuthorization`。
 * 本表只由迁移在**生产**建出，本地 sqlite 由实体 synchronize 建出 ——
 * 两侧不齐会在两道 parity 门禁上转红。
 *
 * ## 幂等与可重入
 * `tableExists` 守卫 + `CREATE TABLE IF NOT EXISTS`；`down()` 对称 `DROP TABLE IF EXISTS`。
 *
 * ⚠️ 建表语句必须是**完整 SQL 字面量**（不抽成数组/模板变量）——
 *    `schema:parity` 用正则静态扫源码里的 `CREATE TABLE ... ) ENGINE`。
 */
export class CreatePayoutAuthorization1700000000036 implements MigrationInterface {
  name = 'CreatePayoutAuthorization1700000000036';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await tableExists(queryRunner, 'ab_payout_authorization'))) {
      await queryRunner.query(`CREATE TABLE IF NOT EXISTS \`ab_payout_authorization\` (
   \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
   \`leader_id\` BIGINT UNSIGNED NOT NULL COMMENT 'ab_team_leader.id（一个团长仅一行）',
   \`user_id\` BIGINT UNSIGNED NOT NULL COMMENT 'ab_user.id（openid 所属用户）',
   \`openid\` VARCHAR(64) NOT NULL COMMENT '授权时的收款用户 openid',
   \`out_authorization_no\` VARCHAR(32) NOT NULL COMMENT '商户侧授权单号（唯一，重新申请换号）',
   \`authorization_id\` VARCHAR(64) DEFAULT NULL COMMENT '微信免确认收款授权单号（转账凭据）',
   \`state\` VARCHAR(24) NOT NULL DEFAULT 'NONE' COMMENT 'NONE/WAIT_USER_CONFIRM/TAKING_EFFECT/CLOSED',
   \`scene_id\` VARCHAR(36) DEFAULT NULL COMMENT '授权所用转账场景（须与转账场景一致）',
   \`package_info\` VARCHAR(1024) DEFAULT NULL COMMENT '拉起授权页凭据（24 小时内可复用）',
   \`authorized_at\` DATETIME(3) DEFAULT NULL COMMENT '授权生效时刻',
   \`revoked_at\` DATETIME(3) DEFAULT NULL COMMENT '解除时刻',
   \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
   \`updated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
   PRIMARY KEY (\`id\`),
   UNIQUE KEY \`uk_payout_auth_leader\` (\`leader_id\`),
   UNIQUE KEY \`uk_payout_auth_out_no\` (\`out_authorization_no\`)
 ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='微信免确认收款授权单（一次授权，后续转账无需用户确认）'`);
      console.log(
        '   ↳ PayoutAuthorization：建表 ab_payout_authorization（摆脱逐笔点「立即收款」）',
      );
    } else {
      console.log('   ↳ PayoutAuthorization：ab_payout_authorization 已存在，跳过');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS `ab_payout_authorization`');
  }
}

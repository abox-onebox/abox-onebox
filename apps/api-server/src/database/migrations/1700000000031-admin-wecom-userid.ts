import { MigrationInterface, QueryRunner } from 'typeorm';

import { columnExists, indexExists, tableExists } from '../migration-utils';

/**
 * 现场员工免登：`ab_admin_user` 增加企微身份列（2026-12-08）
 *
 * ## 要解决的事
 *
 * 员工端原来要求「在手机浏览器里输 `http://IP:8080` + 后台账号密码」。现场的真实反馈是
 * 三个问题叠在一起：微信点不开、手机自动补 `https` 握不上手、密码记不住 —— 任何一环错
 * 都表现为「打不开 / 登不进」，且员工无法自己判断错在哪。
 *
 * 改成**企微工作台里的一个应用**之后，入口、地址、密码三件事一起消失：
 * 企微 OAuth 静默授权带回 `UserId`，服务端拿它查这一列即可认人。
 *
 * ## 为什么这一列不是复用 `ab_wecom_binding.userid`
 *
 * 两者长得像、语义完全不同（详见实体注释）：那张表是「企微成员 → 一个后台身份」的
 * **令牌分发表**，可以有多个企微成员共用一个身份（客服轮值）；本列是「这个企微成员
 * 就是这台账号本人」的**一对一认人**。混用会让免登登进别人的账号。
 *
 * ## 唯一索引 + 允许 NULL
 *
 * MySQL 唯一索引对多行 NULL 不判冲突，所以未绑定的运营账号全是 NULL 也不打架；
 * 一旦绑定，一个企微成员最多只能挂一台账号 —— 否则免登时查到两行，
 * 「登进谁」取决于 `ORDER BY`，属于最难复现的一类错乱。
 *
 * ## 幂等与可重入
 *
 * 两列与索引都先查 `information_schema` 再建；`down()` 对称删除。
 * 本地 sqlite 由实体 `synchronize` 建表，不跑本迁移；两侧不一致会在
 * `schema:parity` / `index:parity` 上转红。
 */
export class AdminWecomUserId1700000000031 implements MigrationInterface {
  name = 'AdminWecomUserId1700000000031';

  async up(qr: QueryRunner): Promise<void> {
    if (!(await tableExists(qr, 'ab_admin_user'))) return;

    if (!(await columnExists(qr, 'ab_admin_user', 'wecom_userid'))) {
      await qr.query(
        "ALTER TABLE `ab_admin_user` ADD COLUMN `wecom_userid` VARCHAR(64) NULL COMMENT '企业微信 UserId（免登身份锚点）'",
      );
    }
    if (!(await columnExists(qr, 'ab_admin_user', 'wecom_bound_at'))) {
      await qr.query(
        "ALTER TABLE `ab_admin_user` ADD COLUMN `wecom_bound_at` DATETIME(3) NULL COMMENT '企微身份绑定时刻'",
      );
    }
    if (!(await indexExists(qr, 'ab_admin_user', 'uk_admin_wecom_userid'))) {
      await qr.query(
        'ALTER TABLE `ab_admin_user` ADD UNIQUE INDEX `uk_admin_wecom_userid` (`wecom_userid`)',
      );
    }
  }

  async down(qr: QueryRunner): Promise<void> {
    if (!(await tableExists(qr, 'ab_admin_user'))) return;

    if (await indexExists(qr, 'ab_admin_user', 'uk_admin_wecom_userid')) {
      await qr.query('ALTER TABLE `ab_admin_user` DROP INDEX `uk_admin_wecom_userid`');
    }
    if (await columnExists(qr, 'ab_admin_user', 'wecom_bound_at')) {
      await qr.query('ALTER TABLE `ab_admin_user` DROP COLUMN `wecom_bound_at`');
    }
    if (await columnExists(qr, 'ab_admin_user', 'wecom_userid')) {
      await qr.query('ALTER TABLE `ab_admin_user` DROP COLUMN `wecom_userid`');
    }
  }
}

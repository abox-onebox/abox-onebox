import { MigrationInterface, QueryRunner } from 'typeorm';

import { tableExists } from '../migration-utils';

/**
 * 佣金按**确认收口时刻**卡：新建第 39 张表 `ab_leader_status_log`（2026-12-03 · 用户拍板）
 *
 * ## ⚠️ 本迁移**显式推翻** `1700000000028-leader-self-unlocked.ts:19-28` 的结论
 *
 * 上一个迁移写着「为什么没有配套的『停职时刻』字段」，理由是「判该不该给钱不需要知道
 * 停职发生在哪一刻」。**那段结论已作废**，不是因为它当时写错，而是**口径升级了**：
 *   · 旧口径：他人单**一律不看**团长状态（理由是「停职后不可能产生新归属单」）；
 *   · 新口径（用户 2026-12-03 拍板）：**停职前发生的交付照发，停职后产生的不发**
 *     ⇒ 必须先回答「**任意历史时刻**他在不在职」，而这正是单列装不下的区间语义。
 * 故本迁移建表而非加列，理由见下。
 *
 * ## 为什么必须是一张新表，而不是给 `ab_team_leader` 加一列 `status_changed_at`
 *
 * 口径是「停职**前**发生的交付照发，停职**后**产生的不发」⇒ 判钱之前要回答
 * 「**任意历史时刻**他在不在职」。单列只存**最近一次**，`suspend → restore → suspend`
 * 之后就答不出「11-05 那笔交付当时他在不在职」，只能按最后一次停职时刻误判，
 * 且**多发/少发事后都无法发现**（多发收不回、少发要重放，两个方向都不可逆）。
 * 完整论证见 `docs/decisions/提案-团长停职与佣金口径-2026-12-03.md` §1.1。
 *
 * ## 为什么不用现成的 `ab_operation_log`
 *
 * 覆盖不全：`quit`（L20 本人退出）与 `expireTrainees`（C2 跑批停职）**完全没有**
 * `@OperationLog`，而这两条恰恰是最常发生的停职路径。且它的状态在 `snapshot` JSON 里、
 * `request_data` 不可索引 —— 当判据既不全也查不快。
 * ⇒ 新表是对的决定，理由**不是**「OperationLog 不够规范」。
 *
 * ## 表设计要点
 * - **append-only**：只插不改不删。改留痕 = 让判据依赖一个可被抹掉的过去。
 * - **无外键**：既有约定（FK 只存在于文档，不进 DDL）。
 * - **无 `version` 列**：不是并发争抢的资源（插入之间没有「谁覆盖谁」）。
 * - `changed_at` = **业务时刻**（停职/恢复真正生效那一刻），与 `created_at`
 *   （插入时刻）**刻意分成两列**：跑批补跑、事务重试、人工回补都会让两者不同。
 *   判据只认 `changed_at`，且它**必须是普通列 + 写点显式赋值**，
 *   不许做成 `@CreateDateColumn`（那走真实钟，e2e 注入的时钟平移量对它无效 ⇒ 验收假绿）。
 * - `from_status` 可空：首次落行时无「变更前」（建档即停职这类脏数据）。
 * - `operator_admin_id` 可空：用户自助（申请/退出）与 03:00 跑批没有后台操作人 ——
 *   **如实留空**，不伪装成管理员操作（对应 `ab_operation_log.admin_user_id` 同款约定）。
 * - 索引 `idx_leader_status_log (team_leader_id, changed_at, id)`：唯一查询形状是
 *   「某团长的整条轴，按时间升序」（`common/utils/leader-status-log.ts`）。
 *   末位 `id` 是**并列解**：同毫秒两行时，单靠 `changed_at` 排不出「最后一行」，
 *   而计佣有幂等（先查后写），错的那次会被永久提交且无法复现。
 * - **不加 `UNIQUE(team_leader_id, changed_at)`**：它不解决并列，只会在「合法的同秒
 *   两次变更」上抛 500；而 D22 的停/复职是**读后写无锁**，并发真会落两行同毫秒 ——
 *   那时需要的是全序读取，不是拒绝写入。
 *
 * ## ⚠️ 与实体逐列一致（schema:parity / index:parity 判据）
 *
 * 实体在 `entities/leader.entity.ts` 的 `LeaderStatusLog`：
 *   · 列名 / 类型 / 长度 / 精度须逐项一致；
 *   · 索引名 `idx_leader_status_log` 与列序 `(team_leader_id, changed_at, id)` 须逐名逐列一致。
 * 本表只由迁移在**生产**建出，本地 sqlite 由实体 synchronize 建出 ——
 * 两侧不齐会在两道 parity 门禁上转红。
 *
 * ## ⚠️ 本迁移**不做历史回填**
 *
 * 提案 §2 那套回填（按 `ab_operation_log` / `updated_at` 推测 5 位团长的停职时刻）
 * 经用户裁定**不做**：时刻靠推测，回填错会把本来正确的老行为改错，且错在「哪一笔该发」
 * 这种不可逆的地方。代价是这段存量在判据侧表现为 `null`（无留痕），
 * 消费方对 `null` 的处理是**按旧口径放行**（他人单照发 + 一条 warn），
 * 即「新口径从本批上线这一刻起生效，之前的行为一律不追溯、不改写」。
 * ⛔ 不许把 `null` 改成「拦」：那会让「已停职 + 名下已交付未确认单」的存量单
 * 上线当天从发翻成不发，翻面不是 0。
 *
 * ## 幂等与可重入
 * `tableExists` 守卫 + `CREATE TABLE IF NOT EXISTS`（MySQL 8 天然幂等）；
 * `down()` 对称 `DROP TABLE IF EXISTS`。
 *
 * ⚠️ 建表语句必须是**完整 SQL 字面量**（不要抽成数组/模板变量）——
 *    `schema:parity` 用正则静态扫源码里的 `CREATE TABLE ... ) ENGINE`，并做
 *    「源码出现次数 == 解析条数」自检；抽成变量会让它解析到 0 条而报「有语句被漏读」。
 */
export class LeaderStatusLog1700000000029 implements MigrationInterface {
  name = 'LeaderStatusLog1700000000029';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await tableExists(queryRunner, 'ab_leader_status_log'))) {
      await queryRunner.query(`CREATE TABLE IF NOT EXISTS \`ab_leader_status_log\` (
   \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
   \`team_leader_id\` BIGINT UNSIGNED NOT NULL COMMENT '团长 id（ab_team_leader.id）',
   \`from_status\` TINYINT DEFAULT NULL COMMENT '变更前状态（1在职/2停职）；首次落行为 NULL',
   \`to_status\` TINYINT NOT NULL COMMENT '变更后状态：1在职/2停职',
   \`changed_at\` DATETIME(3) NOT NULL COMMENT '状态变更生效时刻（业务时刻；判据只认它，不认 created_at）',
   \`reason\` VARCHAR(255) DEFAULT NULL COMMENT '停职/恢复原因；自动跑批写依据',
   \`operator_admin_id\` BIGINT UNSIGNED DEFAULT NULL COMMENT '后台操作人；用户自助/跑批为 NULL',
   \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
   PRIMARY KEY (\`id\`),
   KEY \`idx_leader_status_log\` (\`team_leader_id\`,\`changed_at\`,\`id\`)
 ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='团长在职/停职区间留痕（佣金按确认收口时刻卡的唯一判据来源）'`);
      console.log(
        '   ↳ LeaderStatusLog：建表 ab_leader_status_log（append-only，判据见 common/utils/leader-status-log.ts）',
      );
    } else {
      console.log('   ↳ LeaderStatusLog：ab_leader_status_log 已存在，跳过');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS `ab_leader_status_log`');
  }
}

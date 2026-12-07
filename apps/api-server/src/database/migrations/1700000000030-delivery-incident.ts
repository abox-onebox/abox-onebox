import { MigrationInterface, QueryRunner } from 'typeorm';

import { tableExists } from '../migration-utils';

/**
 * 交付异常：新建第 40 张表 `ab_delivery_incident`（2026-12-07 · 第四批）
 *
 * ## 为什么是**新表**，而不是给 `ab_delivery_proof` 加一个 `kind='incident'`
 *
 * 两张表都长成「现场拍的照片 + 一句说明」，但结论相反：
 *   · `ab_delivery_proof` = 「货确实送到了」的举证。`summary.proofMissingCount`
 *     就是「今天还有几个楼群一张凭证都没有」——运营据此追着要；
 *   · 本表 = 「货没送全 / 送坏了」的举证。
 * 若异常照计入凭证，那个「还缺几个」的数会**当场归零**，运营以为齐了。
 * 同一个计数器背负两种相反含义，属于最难发现的一类失真：**数还是那个数，含义变了**。
 *
 * 另一条路（`kind` 里塞 `incident_shortage` 这类子类型）也被否掉：
 * `kind` 是 `VARCHAR(16)`，`incident_shortage` 是 17 个字符 —— 要装下就得改列宽，
 * 那本来就是一次 DDL；而改完仍然解决不了「同一列两种语义」。
 *
 * ## 表设计要点
 * - **`meal_date` / `building_group_id` 冗余**：异常列表与「今天几个异常」按这两维筛；
 *   只留 `delivery_record_id` 就得每次 JOIN 回配送单。两列与记录同一事务写入，是快照不是缓存。
 * - **`photos` JSON 数组（0~3 张）**：异常常要两张才说清（破损的箱 + 面单）。
 *   与凭证表「一次一行、逐张追加」刻意不同 —— 这里是**一次上报的完整陈述**，整组提交。
 * - **允许空照片**：现场可能顾不过来拍（先把货补上）。拦住上报的结果是这件事根本没被记下来，
 *   比缺一张图糟得多。
 * - **允许多行**：同一配送单可陆续报多条（先少 3 份，半小时后又发现 2 份破损）。
 *   强行合并会让后一条覆盖或稀释前一条 —— 而两条都是真的。
 * - **`status` 只有 `open` / `handled`**：现场只需回答「运营看到了没有」。
 *   三级流程在没有责任人的组织里会全部停在「处理中」。
 * - **无 `version` 列**：不是并发争抢的资源（插入之间没有「谁覆盖谁」）。
 * - **无外键**：既有约定（FK 只存在于文档，不进 DDL）。
 *
 * ## ⚠️ 与实体逐列一致（schema:parity / index:parity 判据）
 *
 * 实体在 `entities/order.entity.ts` 的 `DeliveryIncident`：
 *   · 列名 / 类型 / 长度 / 精度须逐项一致；
 *   · 索引名 `idx_delivery_incident_record` `(delivery_record_id, id)` 与
 *     `idx_delivery_incident_date` `(meal_date, status)` 须逐名逐列一致。
 * 本表只由迁移在**生产**建出，本地 sqlite 由实体 synchronize 建出 ——
 * 两侧不齐会在两道 parity 门禁上转红。
 *
 * ## 幂等与可重入
 * `tableExists` 守卫 + `CREATE TABLE IF NOT EXISTS`；`down()` 对称 `DROP TABLE IF EXISTS`。
 *
 * ⚠️ 建表语句必须是**完整 SQL 字面量**（不抽成数组/模板变量）——
 *    `schema:parity` 用正则静态扫源码里的 `CREATE TABLE ... ) ENGINE`，
 *    抽成变量会让它解析到 0 条而报「有语句被漏读」。
 */
export class DeliveryIncident1700000000030 implements MigrationInterface {
  name = 'DeliveryIncident1700000000030';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await tableExists(queryRunner, 'ab_delivery_incident'))) {
      await queryRunner.query(`CREATE TABLE IF NOT EXISTS \`ab_delivery_incident\` (
   \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
   \`delivery_record_id\` BIGINT UNSIGNED NOT NULL COMMENT '所属配送单（ab_delivery_record.id）',
   \`meal_date\` DATE NOT NULL COMMENT '出餐日快照（与配送单同事务写入）',
   \`building_group_id\` BIGINT UNSIGNED NOT NULL COMMENT '楼群快照（便于按楼群筛，免 JOIN）',
   \`type\` VARCHAR(16) NOT NULL COMMENT 'shortage 少送 / damaged 破损 / wrong 送错 / absent 收货人不在 / other',
   \`quantity\` INT DEFAULT NULL COMMENT '涉及份数（不适用时 NULL；NULL 不等于 0）',
   \`note\` VARCHAR(256) DEFAULT NULL COMMENT '现场说明',
   \`photos\` JSON DEFAULT NULL COMMENT '现场照片 URL 数组（0~3 张；允许为空，不拦上报）',
   \`status\` VARCHAR(16) NOT NULL DEFAULT 'open' COMMENT 'open 待处理 / handled 已处理',
   \`reported_by\` BIGINT UNSIGNED NOT NULL COMMENT '上报人 admin_user_id',
   \`handled_by\` BIGINT UNSIGNED DEFAULT NULL COMMENT '处理人 admin_user_id',
   \`handled_at\` DATETIME(3) DEFAULT NULL COMMENT '处理时刻',
   \`handle_note\` VARCHAR(256) DEFAULT NULL COMMENT '处理说明（补送 / 退款 / 无需处理…）',
   \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
   \`updated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
   PRIMARY KEY (\`id\`),
   KEY \`idx_delivery_incident_record\` (\`delivery_record_id\`,\`id\`),
   KEY \`idx_delivery_incident_date\` (\`meal_date\`,\`status\`)
 ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='交付异常（与送达凭证刻意分开：凭证=送到了，异常=没送全）'`);
      console.log(
        '   ↳ DeliveryIncident：建表 ab_delivery_incident（异常与凭证分开计数，避免「缺凭证」被异常照填掉）',
      );
    } else {
      console.log('   ↳ DeliveryIncident：ab_delivery_incident 已存在，跳过');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS `ab_delivery_incident`');
  }
}

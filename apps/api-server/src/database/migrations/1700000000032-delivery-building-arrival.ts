import { MigrationInterface, QueryRunner } from 'typeorm';

import { tableExists } from '../migration-utils';

/**
 * 楼级送达事实：新建第 41 张表 `ab_delivery_building_arrival`（2026-12-09）
 *
 * ## 要解决的事
 *
 * 配送单的粒度是「交付日 × **楼群**」：`ab_delivery_record` 只有 `building_group_id`，
 * 唯一键是 `(meal_date, building_group_id)`。而一个楼群可以有**多栋楼**
 * （线上「国贸三期组」就有 A/B/C/D 四栋，C 停用）。
 *
 * 原来员工点「货已到楼」是**整群一次**：只要楼群里有第二栋楼开始收单，
 * 一次点击会把两栋楼一起标成送达 —— 而另一栋的货可能还在车上。这不是
 * 「少点一次按钮」，是**写了一个错的物理事实**，且它直接决定团长会不会跑空。
 *
 * 所以把「到达」这一事实下沉到楼：一张配送单可对应多行到达记录，逐栋写入。
 *
 * ## 为什么是新表，而不是给 `ab_delivery_record` 加 `building_id`
 *
 * 那会把配送单的粒度从「楼群」改成「楼」，等于把唯一键换成 `(meal_date, building_id)`，
 * 牵动：派车（一趟车装多栋）、司机与车牌（车是整群的）、凭证（一次送达一组照片）、
 * 以及所有按 `(meal_date, building_group_id)` 取单的地方。**不改粒度、只加事实**，
 * 才能让旧链路原样成立。
 *
 * ## 为什么不是给配送单加一个 `partial_arrived` 状态
 *
 * `DELIVERY_STATUS_ORDER` 是**线性数组**（pending → called → en_route → arrived），
 * 每个状态只能有紧邻的下一态。而「部分到达」是**自循环**（到一栋、再到一栋），
 * 放进去会让「一次只能一步」的推进规则失效 —— 那条规则正是防「跳级导致订单联动静默落空」
 * （#79）的闸门。⇒ 状态机不动，楼级事实单独记。
 *
 * ## 表设计要点
 * - **唯一键 `(delivery_record_id, building_id)`**：一栋楼在一天的一趟车里只有一条到达事实。
 *   重复点击是 **UPDATE 而非 INSERT**（幂等），但 `arrived_at` **只在首次写入**——
 *   否则第二次点击会把「第一次到达的时刻」改晚，事后对账就看不出真实到楼时间。
 * - **`meal_date` / `building_group_id` 冗余**：与 `ab_delivery_incident` 同一口径。
 *   「今天这栋楼送到了没有」「这个楼群还差几栋」都按这两维筛，只留 `delivery_record_id`
 *   就得每次 JOIN 回配送单。冗余列与到达事实**同一事务写入**（是快照，不是缓存）。
 * - **`quantity` 存当时的应交付份数**：份数事后会被运营修正（D62），
 *   而「当时认为要送几份」是到达那一刻的事实。不存就会让事后对账永远对不上。
 * - **无 `version` 列**：不是并发争抢的资源 —— 并发两次到达同一栋楼，
 *   唯一键让后者变成 UPDATE，没有「谁覆盖谁」的语义。
 * - **无外键**：既有约定（FK 只存在于文档，不进 DDL）。
 *
 * ## ⚠️ 与实体逐列一致（schema:parity / index:parity 判据）
 *
 * 实体在 `entities/order.entity.ts` 的 `DeliveryBuildingArrival`：
 *   · 列名 / 类型 / 长度 / 精度须逐项一致；
 *   · 索引名 `uk_arrival_record_building` `(delivery_record_id, building_id)` 与
 *     `idx_arrival_date_building` `(meal_date, building_id)` 须逐名逐列一致。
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
export class DeliveryBuildingArrival1700000000032 implements MigrationInterface {
  name = 'DeliveryBuildingArrival1700000000032';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await tableExists(queryRunner, 'ab_delivery_building_arrival'))) {
      await queryRunner.query(`CREATE TABLE IF NOT EXISTS \`ab_delivery_building_arrival\` (
   \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
   \`delivery_record_id\` BIGINT UNSIGNED NOT NULL COMMENT '所属配送单（ab_delivery_record.id）',
   \`building_id\` BIGINT UNSIGNED NOT NULL COMMENT '到达的办公楼（ab_building.id）',
   \`meal_date\` DATE NOT NULL COMMENT '出餐日快照（与到达事实同事务写入）',
   \`building_group_id\` BIGINT UNSIGNED NOT NULL COMMENT '楼群快照（与配送单一致）',
   \`quantity\` INT NOT NULL DEFAULT 0 COMMENT '到达当时该楼应交付份数（订单口径，不含待支付/已取消）',
   \`arrived_at\` DATETIME(3) NOT NULL COMMENT '首次标记到达的时刻（重复点击不改）',
   \`operator_id\` BIGINT UNSIGNED DEFAULT NULL COMMENT '操作人 admin_user_id',
   \`note\` VARCHAR(256) DEFAULT NULL COMMENT '现场说明',
   \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
   \`updated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
   PRIMARY KEY (\`id\`),
   UNIQUE KEY \`uk_arrival_record_building\` (\`delivery_record_id\`,\`building_id\`),
   KEY \`idx_arrival_date_building\` (\`meal_date\`,\`building_id\`)
 ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='楼级送达事实（一张配送单可含多栋楼，逐栋到达）'`);
      console.log(
        '   ↳ DeliveryBuildingArrival：建表 ab_delivery_building_arrival（送达下沉到楼，避免一次点击把整群标成已送达）',
      );
    } else {
      console.log('   ↳ DeliveryBuildingArrival：ab_delivery_building_arrival 已存在，跳过');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE IF EXISTS `ab_delivery_building_arrival`');
  }
}

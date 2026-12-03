import { MigrationInterface, QueryRunner } from 'typeorm';
import { columnExists } from '../migration-utils';

/**
 * 自购解锁返点 + 佣金来源标记（2026-12-03）：双表各加一列
 *
 * ## 缺口一：`ab_team_leader.self_unlocked_at` —— 自购能不能计佣，缺一个「曾经服务过别人」的凭据
 *
 * 现行口径是**自购一律不计佣**（`isSelfPurchase`）。它挡的是「团长给自己发货、佣金
 * 回流自己」等于永久 8~12% 折扣。但把「服务过别人」这件事做出来之后，自购记账的
 * 意义变了 —— 返点针对的是**他把本楼开起来这件事**，不是「买给自己」。
 *
 * 用户口径：**团长拉到 ≥1 笔他人成交后，本人订单也计佣，且永久**。
 * 「永久」是这条口径的技术核心：它要求「解锁」是一个**一次性、不回退**的状态，
 * 而不是每次计佣现算一遍。现算会得出「他这个月没拉到人就又不算团长了」——
 * 那是**按月**的语义，与「永久」直接矛盾，且团长会在某个清晨发现自己上个月的
 * 佣金没了。故必须落一个**时间戳**：`NULL` = 未解锁，有值 = 该时刻解锁（永不撤）。
 *
 * ⚠️ **为什么没有配套的「停职时刻」（`status_changed_at`）字段**
 * 因为判「该不该给钱」**不需要知道停职发生在哪一刻** —— 归属在下单那一刻就定了：
 *   · 停职之后**不可能**再产生指向他的新订单：用户绑的团长停职 ⇒ 下单撞
 *     `30026 LEADER_INACTIVE`；选团长的候选池只返回 `ACTIVE`；
 *   · 停职之前接的单，归属已经写死在 `ab_order.team_leader_id` 上，事后确认时
 *     **照常结算才是对的**（货是他送的）。
 * 唯一的例外是**自购单**（停职者不能给自己刷返点），而它判的是「计佣**当下**」的在职态，
 * 同样不需要时间戳。⇒ 两张表都不加这个字段：加了只会变成能与归属分叉的第二份真相。
 *
 * ⛔ 反过来说：**不要**在 `accrueForOrders` 里把「在职闸门」写成无条件 `continue`。
 *    那会静默吞掉「停职前接、停职后确认」的他人单佣金（货已送到工位、钱却没了，
 *    且只在日志里留一条 warn）。闸门**只能压自购那条分支**，详见该方法的注释。
 *
 * ## 缺口二：`ab_commission.source` —— 佣金行看不出「这笔是返点还是正常佣金」
 *
 * 自购解锁后，佣金行里会同时出现两种来源，而对账/客服/运营需要一眼分开：
 *   · `normal`        —— 服务他人（正常计佣）
 *   · `self_unlocked` —— 解锁后的自购返点
 *
 * ⚠️ **不能拿 `type` 顶替 `source`**：`type` 已经有 `normal` / `reversal` 两值，
 * 且 `reversal.service.ts` 正是按 `WHERE order_id = ? AND type = 'normal'` 找原行冲销。
 * 把自购行改成 `type='self'` 会让退款时**找不到原行 ⇒ 漏冲销** ⇒ 团长退款后白赚佣金。
 * `source` 是**纯来源标记**，不参与任何查找条件。
 *
 * ## 与实体逐列一致（schema:parity 判据）
 *
 * 列名 / 类型 / 长度须与 `entities/leader.entity.ts` 的 `selfUnlockedAt` 与
 * `entities/finance.entity.ts` 的 `Commission.source` 逐项一致。
 * 本地 sqlite 由实体 synchronize 建表，生产 MySQL 由本迁移加列。
 *
 * ## 幂等
 *
 * `columnExists` 守护两列；`down()` 对称删除。MySQL 8 不支持 `ADD COLUMN IF NOT EXISTS`。
 *
 * ⚠️ 两条 SQL 必须是**完整字面量**（不要抽数组/模板变量）——
 *    `schema:parity` 用正则静态扫源码里的列定义，并做「源码出现次数 == 解析条数」
 *    自检；抽成变量会让它解析到 0 条而报「有语句被漏读」。
 */

const ADD_LEADER_SELF_UNLOCKED = `ALTER TABLE \`ab_team_leader\`
  ADD COLUMN \`self_unlocked_at\` DATETIME(3) DEFAULT NULL
  COMMENT '自购返点解锁时刻（拉到首笔他人成交时写入；有值即永久，不回退）'`;

const ADD_COMMISSION_SOURCE = `ALTER TABLE \`ab_commission\`
  ADD COLUMN \`source\` VARCHAR(16) NOT NULL DEFAULT 'normal'
  COMMENT '来源标记：normal 服务他人 / self_unlocked 解锁后自购返点（不参与冲销查找）'`;

export class LeaderSelfUnlocked1700000000028 implements MigrationInterface {
  name = 'LeaderSelfUnlocked1700000000028';

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await columnExists(queryRunner, 'ab_team_leader', 'self_unlocked_at'))) {
      await queryRunner.query(ADD_LEADER_SELF_UNLOCKED);
    } else {
      console.log('   ↳ LeaderSelfUnlocked：ab_team_leader.self_unlocked_at 已存在，跳过');
    }
    if (!(await columnExists(queryRunner, 'ab_commission', 'source'))) {
      await queryRunner.query(ADD_COMMISSION_SOURCE);
    } else {
      console.log('   ↳ LeaderSelfUnlocked：ab_commission.source 已存在，跳过');
    }
    console.log(
      '   ↳ LeaderSelfUnlocked：ab_team_leader 补 self_unlocked_at、ab_commission 补 source',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const [table, column] of [
      ['ab_team_leader', 'self_unlocked_at'],
      ['ab_commission', 'source'],
    ]) {
      if (await columnExists(queryRunner, table, column)) {
        await queryRunner.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
      }
    }
  }
}

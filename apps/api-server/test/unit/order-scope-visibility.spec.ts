import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DataSource } from 'typeorm';

import { ErrorCode } from '../../src/common/constants/error-code';
import {
  applyLeaderOrderScope,
  LEADER_ORDER_ALIAS,
  leaderOrderScopeWhere,
} from '../../src/common/utils/order-scope';
import type { Order as OrderEntity } from '../../src/database/entities/order.entity';

/**
 * 团长订单可见范围 —— **只看得见自己的单**（2026-12-03 用户拍板）
 *
 * ## 改的是什么
 *
 * 原口径（两处逐字相同的 SQL）：`team_leader_id = 我` **或** `team_leader_id IS NULL AND 同楼`。
 * 第二段的本意是「本楼无归属的单由本楼团长照看」，一号一团长时看不出毛病；
 * 一栋楼有 20 个团长时，A 团长能看见 B 团长的孤儿单 —— 连带**取餐人姓名、工位、
 * 脱敏手机号**。熟人模型的底线是「A 的同事只对 A 可见」，这条一旦破了模型不成立。
 *
 * 新口径：`team_leader_id = 我` **或**（`team_leader_id IS NULL` **且同楼** **且下单人就是我**）。
 * 第三段是本次新增的全部内容：团长自己的自购单必然落 NULL（不能跟随自己），
 * 若没有它，团长自己的单会从他的列表里消失。
 *
 * ## 为什么用真 SQLite 而不是打桩
 *
 * 本判据是**授权**判据，测的必须是「这条 SQL 真的筛掉了谁」。
 * 若把 `andWhere(sql, params)` 打桩成「记录字符串、由测试自己按语义过滤」，
 * 那测的是**测试自己的实现** —— 条件被删掉时它照样按测试里的规则过滤，
 * 全绿而线上已经互相可见。故这里建一个内存库（`better-sqlite3`，本仓 devDependency，
 * 与 `data-source.ts` 的 sqlite 模式同一驱动）跑 TypeORM **真 QB**，返回的是真行。
 * `ab_order` 是**无关联的平表**（无 `ManyToOne`），单独注册即可 `synchronize`。
 *
 * ⚠️ `DB_DRIVER=sqlite` 必须在**实体模块加载之前**设置：`PkColumn()` 在装饰器求值时
 *    就按驱动决定主键类型（sqlite 只能是 `integer`，否则 `AUTOINCREMENT` 报错）。
 *    故实体走 `await import()`，并在 `afterAll` 还原环境变量 —— 不留全局副作用给
 *    同一 worker 里的后续套件。
 *
 * ## 反向自证（实测数据见交付回传）
 * · 删掉 `o.userId = :leaderUserId` 第三段 ⇒ 本文件「同楼、无归属、**别人的**单」那条红
 *   （该单跑进可见集合）；
 * · 把 `o.teamLeaderId IS NULL` 改成恒真 ⇒ 「归属别人」那条红；
 * · 删掉 `o.buildingId = :buildingId` ⇒ 「别的楼的单」两条红。
 */

const LEADER = {
  /** `ab_team_leader.id` */
  id: 6,
  /** `ab_team_leader.building_id` */
  buildingId: 4,
  /** `ab_team_leader.user_id` —— **不是** 上面那个 id，两者是不同的数 */
  userId: 1111,
};

const MEAL_DATE = '2026-12-04';

/** 订单行最小字段集（其余列有默认值 / 可空） */
interface Row {
  id: number;
  orderNo: string;
  userId: number;
  teamLeaderId: number | null;
  buildingId: number;
  label: string;
}

const ROWS: Row[] = [
  { id: 1, orderNo: 'AB0001', userId: 2001, teamLeaderId: 6, buildingId: 4, label: '归属我' },
  {
    id: 2,
    orderNo: 'AB0002',
    userId: 1111,
    teamLeaderId: null,
    buildingId: 4,
    label: '我的自购单（NULL + 同楼 + 下单人是我）',
  },
  {
    id: 3,
    orderNo: 'AB0003',
    userId: 2002,
    teamLeaderId: null,
    buildingId: 4,
    label: '同楼无归属，但下单人是**别人**',
  },
  {
    id: 4,
    orderNo: 'AB0004',
    userId: 2002,
    teamLeaderId: null,
    buildingId: 9,
    label: '别的楼+无归属',
  },
  { id: 5, orderNo: 'AB0005', userId: 2003, teamLeaderId: 8, buildingId: 4, label: '归属别的团长' },
  {
    id: 6,
    orderNo: 'AB0006',
    userId: 1111,
    teamLeaderId: null,
    buildingId: 9,
    label: '下单人是我，但在别的楼（脏数据）',
  },
];

let OrderCls: typeof OrderEntity;
let ds: DataSource;
const prevDriver = process.env.DB_DRIVER;

beforeAll(async () => {
  // ⚠️ 顺序不能动：环境变量 → 再加载实体（装饰器求值时读它）
  process.env.DB_DRIVER = 'sqlite';
  const mod = await import('../../src/database/entities/order.entity');
  OrderCls = mod.Order;

  ds = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: [OrderCls],
    synchronize: true,
    logging: false,
  });
  await ds.initialize();
});

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  // 还原：同一 worker 里的后续套件仍按默认（mysql）解析实体
  if (prevDriver === undefined) delete process.env.DB_DRIVER;
  else process.env.DB_DRIVER = prevDriver;
});

beforeEach(async () => {
  const repo = ds.getRepository(OrderCls);
  await repo.clear();
  await repo.save(
    ROWS.map((r) =>
      repo.create({
        id: r.id,
        orderNo: r.orderNo,
        userId: r.userId,
        teamLeaderId: r.teamLeaderId,
        buildingId: r.buildingId,
        buildingGroupId: 7,
        setMealId: 5,
        assignmentId: 99,
        mealDate: MEAL_DATE,
        quantity: 1,
        unitPrice: '25.80',
        totalAmount: '25.80',
        balanceUsed: '0.00',
        discountAmount: '0.00',
        payAmount: '25.80',
        status: 'paid',
        version: 0,
      }),
    ),
  );
});

/** 用**真实的** `SelectQueryBuilder` 跑一遍，返回可见订单的 id（升序） */
async function visibleIds(
  leader: Record<string, unknown> = LEADER as unknown as Record<string, unknown>,
  alias: string = LEADER_ORDER_ALIAS,
): Promise<number[]> {
  const qb = ds.getRepository(OrderCls).createQueryBuilder(alias);
  qb.where(`${alias}.mealDate = :d`, { d: MEAL_DATE });
  applyLeaderOrderScope(qb, leader as never, alias);
  const rows = await qb.getMany();
  return rows.map((r) => Number(r.id)).sort((a, b) => a - b);
}

describe('applyLeaderOrderScope（团长可见范围 · 2026-12-03 收紧）', () => {
  it('① 归属我的单 ⇒ 可见', async () => {
    expect(await visibleIds()).toContain(1);
  });

  it('② 同楼 + 无归属 + 下单人是我（自购单）⇒ 可见', async () => {
    expect(await visibleIds()).toContain(2);
  });

  it('③ 同楼 + 无归属，但下单人是别人 ⇒ **不可见**（本次核心）', async () => {
    const ids = await visibleIds();
    expect(ids).not.toContain(3);
    // 正向也要钉：可见集合恰好是 ①②（防止「全都不可见」这种假通过）
    expect(ids).toEqual([1, 2]);
  });

  it('④ 别的楼的单（无论有无归属）⇒ 不可见', async () => {
    const ids = await visibleIds();
    // 无归属的别楼单；且即使下单人恰好是我，三段是 AND ⇒ 也不可见
    expect(ids).not.toContain(4);
    expect(ids).not.toContain(6);
  });

  it('⑤ 同楼但归属别的团长 ⇒ 不可见（等值判定，不是「非空即可」）', async () => {
    expect(await visibleIds()).not.toContain(5);
  });

  it('SQL 片段只有一处：四段条件必须在同一个 OR 分组里', () => {
    const { sql, params } = leaderOrderScopeWhere(LEADER);
    expect(sql).toContain('o.teamLeaderId = :leaderId');
    expect(sql).toContain('o.teamLeaderId IS NULL');
    expect(sql).toContain('o.buildingId = :buildingId');
    expect(sql).toContain('o.userId = :leaderUserId');
    // 括号：整个 OR 必须被包住，否则 `WHERE mealDate = ? AND a OR (b AND c)`
    // 会因 AND/OR 优先级把别的楼的单也放出来
    expect(sql.startsWith('(')).toBe(true);
    expect(sql.endsWith(')')).toBe(true);
    expect(params).toEqual({ leaderId: 6, buildingId: 4, leaderUserId: 1111 });
  });

  it('别名可传：换成 `x` 后条件跟着换（避免将来 alias 不同时静默失效）', async () => {
    const { sql } = leaderOrderScopeWhere(LEADER, 'x');
    expect(sql).toContain('x.userId = :leaderUserId');
    expect(sql).not.toContain('o.');
    // 真跑一遍：别名若不生效，这里会抛 SQL 错（no such column）
    expect(await visibleIds(LEADER as unknown as Record<string, unknown>, 'x')).toEqual([1, 2]);
  });

  it('空值守卫：id / buildingId / userId 任一非法 ⇒ **抛错**，绝不退化成「看见全部」', () => {
    const bad: Array<Record<string, unknown>> = [
      { id: null },
      { id: 0 },
      { id: NaN },
      { id: undefined },
      { buildingId: null }, // ⚠️ Number(null) === 0 的踩坑点
      { buildingId: 0 },
      { userId: null },
      { userId: 0 },
      { userId: Number('abc') },
    ];
    for (const patch of bad) {
      expect(() => leaderOrderScopeWhere({ ...LEADER, ...patch } as never)).toThrow(
        /团长档案缺少可见范围所需的/,
      );
    }
    // 抛的必须是业务码而不是裸 Error（端上/日志都要能分类）
    try {
      leaderOrderScopeWhere({ ...LEADER, buildingId: null } as never);
      throw new Error('上面那句必须抛错');
    } catch (e) {
      expect((e as { code?: number }).code).toBe(ErrorCode.INTERNAL_ERROR);
    }
  });

  it('非法别名 ⇒ 抛错（别名是拼进 SQL 的标识符，不能来自任意输入）', () => {
    expect(() => leaderOrderScopeWhere(LEADER, 'o; DROP TABLE ab_order')).toThrow(/表别名非法/);
    expect(() => leaderOrderScopeWhere(LEADER, '')).toThrow(/表别名非法/);
  });

  /**
   * 「同一判据只有一处」—— 静态对账
   *
   * 本仓已因「同一判据散落多处」栽过两次（套餐构成、换楼兜底），本次是第三次的机会。
   * 上面所有断言都只在证明**这个 util** 对；若哪天有人在 `applyScope` /
   * `scopeOrders` 里又手写一遍 `teamLeaderId IS NULL`，功能测试照样全绿
   * （两条 SQL 结果一样），只有这条会红。
   */
  it('可见范围 SQL 不得在别处复写：两个调用点都必须转调 util', () => {
    for (const rel of [
      'src/modules/order/leader-order.service.ts',
      'src/modules/team-leader/workbench.service.ts',
    ]) {
      const src = readFileSync(join(__dirname, '../../', rel), 'utf8');
      expect(src).toContain('applyLeaderOrderScope(');
      expect(src).not.toMatch(/teamLeaderId\s+IS\s+NULL/i);
      expect(src).not.toMatch(/buildingId\s*=\s*:buildingId/);
    }
  });
});

import { Logger } from '@nestjs/common';
import { LeaderStatus, OrderStatus } from '@abox/shared-types';

import { ErrorCode } from '../../src/common/constants/error-code';
import { BizException } from '../../src/common/exceptions/biz.exception';
import { SELF_UNLOCK_ORDER_STATUSES, isSelfPurchase } from '../../src/common/utils/leader-scope';
import { CONFIRMABLE_FROM_STATUSES } from '../../src/modules/order/leader-confirm-gate';
import { CommissionService } from '../../src/modules/finance/commission.service';
import { RefundService } from '../../src/modules/finance/refund.service';
import { LeaderPromotionService } from '../../src/modules/team-leader/promotion.service';
import { OrderService } from '../../src/modules/order/order.service';
import { OperationLog } from '../../src/database/entities/system.entity';
import { Order } from '../../src/database/entities/order.entity';
import { Commission } from '../../src/database/entities/finance.entity';
import { TeamLeader } from '../../src/database/entities/leader.entity';

/**
 * 自购解锁返点 + 代退越权收口（2026-12-03 用户口径）—— **接入级**单测
 *
 * ## 两条口径
 * A. **自购解锁返点**：团长拉到 ≥1 笔**他人成交**后，本人订单也计佣，**永久**。
 * B. **代退授权面收到「归属 + 自购」**：不再按楼放行。
 *
 * ## 为什么整篇都在「链路层」断言，而不是只测判据纯函数
 * 本项目的头号顽疾是**判据写对了、调用点漏了**：`isSelfPurchase` 当初写好之后
 * 调用点漏一处，生产就在给团长发 8~12% 的自购佣金，而单测全绿。
 * 所以这里每一条都断言到 `accrueForOrders` 的出参、`ab_commission` 行、以及
 * `ab_team_leader` 的写操作。
 *
 * ## ⚠️ 桩必须**真的按条件过滤**（否则「条件写错」的用例会假绿）
 * - `findOne(Order, ...)` 按 `teamLeaderId` / `userId ≠ 他人` / `status IN (...)` 过滤；
 * - `findOne(Commission, ...)` 按 `orderId + type` 过滤（幂等查要真的能命中）；
 * - `createQueryBuilder().update(Order)` 按 `WHERE id AND status IN (...)` 判 affected；
 * - `monthOrdersOf` 的 QB 逐条**识别 SQL 条件**并真的过滤，遇到不认识的条件**抛错**
 *   （新增条件必须显式登记，不许静默放过）。
 * 打桩恒返回 `affected = 1` / 恒返回 `null` 会让下面 6 条「应当被挡住」的用例全变假绿。
 *
 * ## 反向自证（真跑实数见交付回传，注释里不裸写「已验证」）
 * | 变异 | 期望红 |
 * |------|--------|
 * | 删 `accrueForOrders` 的在职闸门 | 用例 3、5 |
 * | 删自购放行（`&& !selfUnlocked`） | 用例 2 |
 * | 删自动兜底孤儿分支的计佣 | 用例 11 |
 * | 删 `monthOrdersOf` 的 `source` 条件 | 用例 9 |
 * | 代退回退成「按楼放行」 | 用例 14 |
 */

/** 团长 #6（用户 #1111），费率 10%，3 号楼，在职、未解锁（默认） */
const LEADER_BASE = {
  id: 6,
  userId: 1111,
  buildingId: 3,
  commissionRate: '0.10',
  level: 'gold',
  totalOrders: 0,
  totalCommission: '0.00',
  realName: '李明',
  status: LeaderStatus.ACTIVE,
  selfUnlockedAt: null as Date | null,
};

/** 交付日已到（往期日期永远不会变成「未来」，测试不随日期腐烂） */
const PAST = '2026-11-30';

type OrderRow = {
  id: number;
  orderNo: string;
  userId: number;
  teamLeaderId: number | null;
  buildingId: number;
  status: string;
  totalAmount: string;
  discountAmount: string;
  quantity: number;
  mealDate: string;
  completedAt?: Date | null;
};

type CommissionRow = {
  id: number;
  orderId: number;
  orderNo: string;
  teamLeaderId: number;
  leaderLevel: string;
  rate: string;
  baseAmount: string;
  quantity: number;
  amount: string;
  type: string;
  source: string;
  status: string;
  mealDate: string;
};

function orderRow(over: Partial<OrderRow> = {}): OrderRow {
  return {
    id: 9001,
    orderNo: 'AB2026113000000001',
    userId: 2002,
    teamLeaderId: 6,
    buildingId: 3,
    status: OrderStatus.COMPLETED,
    totalAmount: '25.80',
    discountAmount: '0.00',
    quantity: 1,
    mealDate: PAST,
    ...over,
  };
}

/** `In([...])` / `Not(x)` 的取值（TypeORM 的 FindOperator 把值放在 `_value`） */
function inValues(op: unknown): string[] | null {
  const o = op as { _type?: string; _value?: unknown } | undefined;
  return o?._type === 'in' && Array.isArray(o._value) ? (o._value as string[]) : null;
}

function notValue(op: unknown): unknown {
  const o = op as { _type?: string; _value?: unknown } | undefined;
  return o?._type === 'not' ? o._value : undefined;
}

/**
 * 把 `monthOrdersOf` 里的一条 SQL 条件翻译成内存过滤函数
 *
 * ⚠️ **遇到不认识的条件一律抛错**（fail-closed）。若改成「不认识就忽略」，
 * 将来有人重写这条查询时，桩会静默返回全量合计 —— 用例 9 依旧绿，
 * 而库里真的多算了自购份数。**恒绿的检查比没有检查更糟。**
 */
function conditionOf(sql: string, params: Record<string, unknown>): (c: CommissionRow) => boolean {
  if (/c\.teamLeaderId = :id/.test(sql)) {
    return (c) => Number(c.teamLeaderId) === Number(params.id);
  }
  if (/c\.type = 'normal'/.test(sql)) {
    return (c) => c.type === 'normal';
  }
  if (/c\.source = 'normal'/.test(sql)) {
    return (c) => c.source === 'normal';
  }
  if (/c\.status IN \(:\.\.\.st\)/.test(sql)) {
    const st = params.st as string[];
    return (c) => st.includes(c.status);
  }
  if (/c\.mealDate BETWEEN :from AND :to/.test(sql)) {
    return (c) =>
      String(c.mealDate) >= String(params.from) && String(c.mealDate) <= String(params.to);
  }
  throw new Error(`测试桩不认识这条 SQL 条件，请先在 conditionOf 里登记：${sql}`);
}

/**
 * 内存版 DB —— **真的按 WHERE 判定**
 *
 * 同时服务两条链路：
 *   · `accrueForOrders`（计佣，用 `manager`）；
 *   · `autoConfirmByDate`（兜底确认 + 计佣，用 `dataSource.transaction` + `manager`）；
 *   · `monthOrdersOf`（晋级月单，用 `dataSource.getRepository(Commission)` 的 QB）。
 */
function makeDb(
  seed: {
    orders?: OrderRow[];
    commissions?: CommissionRow[];
    leader?: Partial<typeof LEADER_BASE>;
  } = {},
) {
  const orders: OrderRow[] = (seed.orders ?? []).map((o) => ({ ...o }));
  const commissions: CommissionRow[] = (seed.commissions ?? []).map((c) => ({ ...c }));
  /** 团长档案行（**可变**：`self_unlocked_at` / `total_orders` 的写入落在它身上） */
  const leader: typeof LEADER_BASE = { ...LEADER_BASE, ...seed.leader };
  /** 审计行（`ab_operation_log`） */
  const audit: Array<Record<string, unknown>> = [];
  /** 每次 `update(...).set(...)` 的入参（供「写的是什么」这类断言） */
  const updates: Array<{
    cls: unknown;
    set: Record<string, unknown>;
    params: Record<string, unknown>;
  }> = [];
  /** `findOne(Order, ...)` 被调用的次数（钉「本批只查一次解锁」） */
  let unlockProbeCalls = 0;

  const manager = {
    findOne: jest.fn(async (cls: unknown, opts: { where: Record<string, unknown> }) => {
      const where = opts.where ?? {};
      if (cls === Commission) {
        return (
          commissions.find(
            (c) =>
              Number(c.orderId) === Number(where.orderId) &&
              (where.type === undefined || c.type === where.type),
          ) ?? null
        );
      }
      if (cls === Order) {
        unlockProbeCalls += 1;
        const statuses = inValues(where.status);
        const excluded = notValue(where.userId);
        return (
          orders.find(
            (o) =>
              Number(o.teamLeaderId) === Number(where.teamLeaderId) &&
              (excluded === undefined || Number(o.userId) !== Number(excluded)) &&
              (!statuses || statuses.includes(o.status)),
          ) ?? null
        );
      }
      return null;
    }),
    create: jest.fn((_cls: unknown, v: Record<string, unknown>) => ({ ...v })),
    save: jest.fn(async (e: Record<string, unknown>) => {
      // 落库：`create()` 出来的对象就是待插入的行（`id` 由桩补，模拟自增）
      commissions.push({ ...(e as unknown as CommissionRow), id: commissions.length + 1 });
      return e;
    }),
    getRepository: jest.fn((cls: unknown) => ({
      insert: jest.fn(async (payload: Array<Record<string, unknown>>) => {
        if (cls === OperationLog) audit.push(...payload);
        return { identifiers: [] };
      }),
    })),
    createQueryBuilder: jest.fn(() => {
      let cls: unknown;
      let setVals: Record<string, unknown> = {};
      let params: Record<string, unknown> = {};
      const qb = {
        update: (c: unknown) => {
          cls = c;
          return qb;
        },
        set: (v: Record<string, unknown>) => {
          setVals = v;
          return qb;
        },
        where: (_sql: string, p: Record<string, unknown> = {}) => {
          params = { ...params, ...p };
          return qb;
        },
        andWhere: (_sql: string, p: Record<string, unknown> = {}) => {
          params = { ...params, ...p };
          return qb;
        },
        execute: async () => {
          updates.push({ cls, set: setVals, params });
          if (cls === TeamLeader) {
            // 团长档案写入：**真的落到那一行**（否则「解锁真的落库」无法断言）
            if ('selfUnlockedAt' in setVals) leader.selfUnlockedAt = setVals.selfUnlockedAt as Date;
            if ('totalOrders' in setVals) leader.totalOrders = Number(setVals.totalOrders);
            return { affected: 1 };
          }
          if (cls === Order) {
            const target = orders.find((o) => Number(o.id) === Number(params.id));
            if (!target) return { affected: 0 };
            // ⭐ 真按守卫判定：状态不在 `CONFIRMABLE_FROM_STATUSES` 内 ⇒ affected = 0
            const guard = inValues(params.st);
            if (guard && !guard.includes(target.status)) return { affected: 0 };
            if (typeof setVals.status === 'string') target.status = setVals.status;
            if (setVals.completedAt) target.completedAt = setVals.completedAt as Date;
            return { affected: 1 };
          }
          return { affected: 1 };
        },
      };
      return qb;
    }),
  };

  const orderRepo = {
    find: jest.fn(async (opt: { where: Record<string, unknown> }) => {
      const where = opt.where;
      const guard = inValues(where.status);
      return orders
        .filter((o) => o.mealDate === where.mealDate && (!guard || guard.includes(o.status)))
        .sort((a, b) => a.id - b.id)
        .map((o) => ({ ...o }));
    }),
  };

  /**
   * `monthOrdersOf` 的聚合 QB 桩 —— **逐条识别 SQL 条件并真的过滤**
   *
   * ⚠️ 遇到不认识的条件**抛错**（fail-closed）：否则将来有人改写这条查询
   * （比如把 `source` 条件合并进某个表达式），桩会静默返回全量合计，
   * 用例 9 依旧绿 —— 那正是「假绿」。
   */
  const commissionSumQb = () => {
    const preds: Array<(c: CommissionRow) => boolean> = [];
    const qb = {
      select: () => qb,
      where: (sql: string, params: Record<string, unknown> = {}) => {
        preds.push(conditionOf(sql, params));
        return qb;
      },
      andWhere: (sql: string, params: Record<string, unknown> = {}) => {
        preds.push(conditionOf(sql, params));
        return qb;
      },
      getRawOne: async () => ({
        qty: commissions
          .filter((c) => preds.every((p) => p(c)))
          .reduce((sum, c) => sum + Number(c.quantity), 0),
      }),
    };
    return qb;
  };

  const dataSource = {
    transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => cb(manager)),
    getRepository: jest.fn((cls: unknown) => {
      if (cls === Commission) return { createQueryBuilder: () => commissionSumQb() };
      return { createQueryBuilder: () => commissionSumQb() };
    }),
  };

  return {
    orders,
    commissions,
    leader,
    audit,
    updates,
    manager,
    orderRepo,
    dataSource,
    /** ⭐ 解锁探测被调用了几次（应为 0 或 1，绝不随单数增长） */
    unlockProbeCalls: () => unlockProbeCalls,
  };
}

type Db = ReturnType<typeof makeDb>;

/** 真实 `CommissionService`：只测计佣段，故其余依赖全空 */
function makeCommissionService(db: Db): CommissionService {
  return new CommissionService(
    db.dataSource as never, // dataSource（只被 monthOrdersOf 用）
    {} as never, // commissionRepo
    {} as never, // balanceRepo
    {} as never, // balanceLogRepo
    {} as never, // withdrawRepo
    {} as never, // teamLeaderRepo
    {} as never, // bizConfig
    {} as never, // queue
    {} as never, // message
    {} as never, // leaderMoney
    {} as never, // payee
  );
}

/** 真实 `LeaderPromotionService`：只测 `monthOrdersOf` */
function makePromotionService(db: Db): LeaderPromotionService {
  return new LeaderPromotionService(
    db.dataSource as never,
    {} as never, // leaderRepo
    {} as never, // inviteService
    {} as never, // levelService
    {} as never, // bizConfig
    {} as never, // message
  );
}

/**
 * 真实 `OrderService` + **真实** `CommissionService`（计佣与守卫都是生产那几行），
 * 只把 DB 与团长表打桩。
 */
function makeOrderService(db: Db, leaderStore: Array<typeof LEADER_BASE>) {
  const leaderRepo = {
    findOne: jest.fn(
      async (opt: { where: { id?: number } }) =>
        leaderStore.find((l) => Number(l.id) === Number(opt.where.id)) ?? null,
    ),
    /** ⭐ 自购孤儿单的反查：真的按 `userId IN (...)` + `ACTIVE` 过滤 */
    find: jest.fn(async (opt: { where: { userId?: unknown; status?: unknown } }) => {
      const ids = (inValues(opt.where.userId) ?? []).map(Number);
      return leaderStore.filter(
        (l) => ids.includes(Number(l.userId)) && Number(l.status) === Number(opt.where.status),
      );
    }),
  };
  const promotion = { audit: jest.fn(async () => null) };
  const payee = { canReceiveMoney: jest.fn(async () => true) };

  const svc = new OrderService(
    db.orderRepo as never, // orderRepo
    {} as never, // paymentLogRepo
    {} as never, // refundRepo
    {} as never, // balanceRepo
    {} as never, // userRepo
    {} as never, // buildingRepo
    leaderRepo as never, // leaderRepo
    {} as never, // assignmentRepo
    {} as never, // setMealItemRepo
    {} as never, // itemRepo
    {} as never, // supplierRepo
    db.dataSource as never, // dataSource
    {} as never, // bizConfig
    {} as never, // leaderLookup
    {} as never, // wxPay
    makeCommissionService(db), // commission —— 真的
    promotion as never, // promotion
    {} as never, // refundService
    {} as never, // ratingService
    payee as never, // payee
    {} as never, // couponService
    {} as never, // availability
  );
  return { svc, promotion, payee, leaderRepo };
}

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
});

/* ==================================================================== *
 * 0 · 判据层：解锁状态集与「确认」状态集**不是一件事**
 * ==================================================================== */

describe('SELF_UNLOCK_ORDER_STATUSES · 权益门槛（不是确认门槛）', () => {
  it('不含 paid：付费即可全额退款 ⇒ 付费即解锁等于零成本解锁一个永久权益', () => {
    expect(SELF_UNLOCK_ORDER_STATUSES).not.toContain(OrderStatus.PAID);
  });

  it('含 cut_off 及之后的履约状态（已过截单、不可退改）', () => {
    expect(SELF_UNLOCK_ORDER_STATUSES).toEqual([
      OrderStatus.CUT_OFF,
      OrderStatus.COOKED,
      OrderStatus.DELIVERING,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
    ]);
  });

  it('⚠️ 与 CONFIRMABLE_FROM_STATUSES 差一个 paid —— 两者**不许互相复用**', () => {
    // 确认收货要收 paid（否则订单不闭环，本项目栽过）；解锁不收 paid（否则可退款套利）
    expect(CONFIRMABLE_FROM_STATUSES).toContain(OrderStatus.PAID);
    const onlyInConfirmable = CONFIRMABLE_FROM_STATUSES.filter(
      (s) => !SELF_UNLOCK_ORDER_STATUSES.includes(s),
    );
    expect(onlyInConfirmable).toEqual([OrderStatus.PAID]);
  });
});

/* ==================================================================== *
 * A · 自购解锁返点（用例 1–8、10）
 * ==================================================================== */

describe('accrueForOrders · 自购解锁返点', () => {
  /** 团长自己的单：自购必然 `team_leader_id = NULL`（不能跟随自己） */
  const selfOrder = (over: Partial<OrderRow> = {}) =>
    orderRow({ id: 9101, orderNo: 'SELF-1', userId: 1111, teamLeaderId: null, ...over });
  /** 他人单：归属团长 #6 */
  const otherOrder = (over: Partial<OrderRow> = {}) =>
    orderRow({ id: 9201, orderNo: 'OTHER-1', userId: 2002, teamLeaderId: 6, quantity: 1, ...over });

  /**
   * ⭐ **停职团长 fixture**（用例 ③ 与 ⑤ 共用同一份）
   *
   * 同一个团长、同一个状态（`SUSPENDED`）、同样**已解锁**（否则自购那条会被 ② 拦掉、
   * 就验不出 ① 到底有没有作用）。两条用例只差「订单归属 / 下单人」这一件事，
   * 所以「自购被拦、他人单放行」是同一条件下的对比，不是两份各自造的数据。
   */
  const suspendedDb = (orders: OrderRow[]) =>
    makeDb({
      orders,
      leader: {
        status: LeaderStatus.SUSPENDED,
        selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z'),
      },
    });

  it('① 自购**未解锁** ⇒ 不计佣（selfSkipped=1 / selfAccrued=0 / 无佣金行 / 不落解锁标记）', async () => {
    const db = makeDb({ orders: [selfOrder()] });
    const svc = makeCommissionService(db);

    const r = await svc.accrueForOrders(
      db.leader as never,
      db.orders as never,
      'FLEX_MANUAL',
      db.manager as never,
    );

    expect(r.count).toBe(0);
    expect(r.selfSkipped).toBe(1);
    expect(r.selfAccrued).toBe(0);
    expect(r.amountFen).toBe(0);
    expect(db.commissions).toHaveLength(0);
    // 没解锁 ⇒ 绝不能写 `self_unlocked_at`（否则等于永久白送返点）
    expect(db.leader.selfUnlockedAt).toBeNull();
    expect(db.updates.filter((u) => 'selfUnlockedAt' in u.set)).toHaveLength(0);
  });

  it('② 自购**已解锁** ⇒ 计佣，source=self_unlocked，金额 = 售价 × 份数 × 费率', async () => {
    const unlockedAt = new Date('2026-11-01T00:00:00.000Z');
    const db = makeDb({
      // 2 份 = ¥25.80 × 2 = ¥51.60（`total_amount` 是「售价 × 份数」，两者必须自洽）
      orders: [selfOrder({ quantity: 2, totalAmount: '51.60' })],
      leader: { selfUnlockedAt: unlockedAt },
    });
    const svc = makeCommissionService(db);

    const r = await svc.accrueForOrders(
      db.leader as never,
      db.orders as never,
      'FLEX_MANUAL',
      db.manager as never,
    );

    expect(r.count).toBe(1);
    expect(r.selfAccrued).toBe(1);
    expect(r.selfSkipped).toBe(0);
    // ¥25.80 × 2 份 × 10% = ¥5.16
    expect(r.amountFen).toBe(516);
    expect(db.commissions).toHaveLength(1);
    expect(db.commissions[0]).toMatchObject({
      orderNo: 'SELF-1',
      teamLeaderId: 6,
      quantity: 2,
      amount: '5.16',
      type: 'normal', // ⚠️ 仍是 normal —— 冲销靠 orderId + type='normal' 找原行
      source: 'self_unlocked',
      status: 'pending',
    });
  });

  it('③ 自购单 + 团长**已停职** ⇒ 不计佣（停职者不享自购返点）', async () => {
    // ⚠️ 与用例 ⑤ **共用同一份停职 fixture**（同一个团长、同一状态、同样已解锁），
    //    只换订单的归属与下单人。这样「自购被拦、他人单放行」是在同一条件下对比出来的。
    const db = suspendedDb([selfOrder()]);
    const svc = makeCommissionService(db);

    const r = await svc.accrueForOrders(
      db.leader as never,
      db.orders as never,
      'FLEX_MANUAL',
      db.manager as never,
    );

    expect(r.count).toBe(0);
    expect(r.inactiveSelfSkipped).toBe(1);
    // ⭐ ① 在 ② 之前：已解锁也不给 —— 否则「解锁」会把停职这道门顶开
    expect(r.selfSkipped).toBe(0);
    expect(r.selfAccrued).toBe(0);
    expect(db.commissions).toHaveLength(0);
  });

  it('④ 他人单 + 在职 + 已解锁 ⇒ source=normal（**不能**标成 self_unlocked）', async () => {
    const db = makeDb({
      orders: [otherOrder()],
      leader: { selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z') },
    });
    const svc = makeCommissionService(db);

    const r = await svc.accrueForOrders(
      db.leader as never,
      db.orders as never,
      'FLEX_MANUAL',
      db.manager as never,
    );

    expect(r.count).toBe(1);
    expect(r.selfAccrued).toBe(0);
    expect(db.commissions[0]).toMatchObject({
      orderNo: 'OTHER-1',
      source: 'normal',
      amount: '2.58',
    });
  });

  it('⑤ 他人单 + 团长**已停职** ⇒ **照常计佣**（停职不追溯已接订单）', async () => {
    /**
     * ⭐⭐ **这条是回归保护，别把它改回「不计佣」**
     *
     * 佣金在**确认交付时**产生，归属在**下单那一刻**定，两件事隔了一天，停职可能插在中间：
     * 用户 11-30 下单（此刻团长在职，他才选得到这位）→ 团长 12-01 03:00 被停职
     * （见习 30 天到期自动失效）→ 12-01 14:00 兜底收口。这单货已经送到工位，钱必须给。
     *
     * 若有人把「在职闸门」提到自购分支之外（做成无条件 `continue`），本条立刻转红。
     * 而在生产上它表现为「货送了、钱没了、日志里只有一条 warn」—— 团长来对账时
     * 你拿不出任何证据。且这道闸门在他人单上**防不住任何东西**：
     * 停职后再也不可能产生指向他的新归属单（用户绑的团长停职 ⇒ 下单撞 30026；
     * 候选池只返回 ACTIVE），它拦掉的只会是「停职前接、停职后才确认」的合法单。
     */
    const db = suspendedDb([otherOrder()]);
    const svc = makeCommissionService(db);

    const r = await svc.accrueForOrders(
      db.leader as never,
      db.orders as never,
      'FLEX_MANUAL',
      db.manager as never,
    );

    expect(r.count).toBe(1);
    expect(r.amountFen).toBeGreaterThan(0);
    expect(r.amountFen).toBe(258); // 精确值：¥25.80 × 10%
    // ⭐ 停职**不参与**他人单判断
    expect(r.inactiveSelfSkipped).toBe(0);
    expect(r.unattributedSkipped).toBe(0);
    expect(r.selfAccrued).toBe(0);
    expect(db.commissions).toHaveLength(1);
    expect(db.commissions[0]).toMatchObject({
      orderNo: 'OTHER-1',
      source: 'normal',
      teamLeaderId: 6,
      status: 'pending',
    });
  });

  it('⑥ 他人单只有 `paid` ⇒ **不解锁**（可全额退款，付了不算成交）', async () => {
    const db = makeDb({
      orders: [
        selfOrder(),
        otherOrder({ id: 9202, orderNo: 'OTHER-PAID', status: OrderStatus.PAID }),
      ],
    });
    const svc = makeCommissionService(db);

    const r = await svc.accrueForOrders(
      db.leader as never,
      db.orders.filter((o) => o.userId === 1111) as never, // 本批只有自购单
      'FLEX_MANUAL',
      db.manager as never,
    );

    expect(r.selfSkipped).toBe(1);
    expect(r.selfAccrued).toBe(0);
    expect(db.leader.selfUnlockedAt).toBeNull();
    expect(db.commissions).toHaveLength(0);
  });

  it('⑦ 他人单 `cut_off` ⇒ 解锁，`self_unlocked_at` **真的落库**，且本批只探测一次', async () => {
    const db = makeDb({
      orders: [
        otherOrder({ id: 9203, orderNo: 'OTHER-CUTOFF', status: OrderStatus.CUT_OFF }),
        selfOrder({ id: 9101, orderNo: 'SELF-1' }),
        selfOrder({ id: 9102, orderNo: 'SELF-2' }),
        selfOrder({ id: 9103, orderNo: 'SELF-3' }),
      ],
    });
    const svc = makeCommissionService(db);
    const batch = db.orders.filter((o) => o.userId === 1111);

    const r = await svc.accrueForOrders(
      db.leader as never,
      batch as never,
      'FLEX_MANUAL',
      db.manager as never,
    );

    // ① 标记真的写到「库」里（不是只在内存变量里改了改）
    expect(db.leader.selfUnlockedAt).toBeInstanceOf(Date);
    expect(db.updates.filter((u) => 'selfUnlockedAt' in u.set)).toHaveLength(1);
    // ② 解锁后本批自购全部计佣
    expect(r.selfAccrued).toBe(3);
    expect(r.selfSkipped).toBe(0);
    expect(db.commissions).toHaveLength(3);
    expect(db.commissions.every((c) => c.source === 'self_unlocked')).toBe(true);
    // ③ ⭐ **本批只查一次**（3 张自购单 + 3 次幂等查以外的探测次数必须为 1，不是 3）
    expect(db.unlockProbeCalls()).toBe(1);
  });

  it('⑧ 解锁后那笔「他人成交」被退款 ⇒ 标记**不撤**（永久，不按当前订单现算）', async () => {
    const db = makeDb({
      orders: [otherOrder({ id: 9204, orderNo: 'OTHER-CUTOFF', status: OrderStatus.CUT_OFF })],
    });
    const svc = makeCommissionService(db);

    // 第一步：靠这单他人成交解锁
    const first = await svc.accrueForOrders(
      db.leader as never,
      [],
      'FLEX_MANUAL',
      db.manager as never,
    );
    expect(first.count).toBe(0);
    // 空批次不会探测 —— 单独用一张自购单触发解锁判定
    const unlock = await svc.accrueForOrders(
      db.leader as never,
      [selfOrder({ id: 9109, orderNo: 'SELF-UNLOCK' })] as never,
      'FLEX_MANUAL',
      db.manager as never,
    );
    expect(unlock.selfAccrued).toBe(1);
    const unlockedAt = db.leader.selfUnlockedAt;
    expect(unlockedAt).toBeInstanceOf(Date);

    // 第二步：模拟退款完成 —— 解锁那单转 refunded，原佣金行作废并写一条冲销行
    const origin = db.orders.find((o) => o.id === 9204)!;
    origin.status = OrderStatus.REFUNDED;
    db.commissions.push({
      ...(db.commissions[0] as CommissionRow),
      id: 99,
      orderId: 9204,
      orderNo: 'OTHER-CUTOFF',
      type: 'reversal',
      quantity: 1,
      amount: '-2.58',
      status: 'settled',
    });
    const before = db.commissions.length;

    // 第三步：此后自购**仍然**计佣，且解锁时刻不被重写
    const after = await svc.accrueForOrders(
      db.leader as never,
      [selfOrder({ id: 9110, orderNo: 'SELF-AFTER-REFUND' })] as never,
      'FLEX_MANUAL',
      db.manager as never,
    );

    expect(after.selfAccrued).toBe(1);
    expect(db.commissions.length).toBe(before + 1);
    expect(db.commissions.at(-1)).toMatchObject({
      orderNo: 'SELF-AFTER-REFUND',
      source: 'self_unlocked',
    });
    // 回退成「现算」的实现会让这个断言红：现算时此刻已无合格他人成交 ⇒ 不再计佣
    expect(db.leader.selfUnlockedAt).toBe(unlockedAt);
    expect(db.updates.filter((u) => 'selfUnlockedAt' in u.set)).toHaveLength(1);
  });

  it('⑩ `total_orders` 不被自购刷高：只加他人单的份数（自购 2 份 + 他人 1 份 ⇒ 只加 1）', async () => {
    const db = makeDb({
      orders: [selfOrder({ quantity: 2, totalAmount: '51.60' }), otherOrder({ quantity: 1 })],
      leader: { selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z'), totalOrders: 10 },
    });
    const svc = makeCommissionService(db);

    const r = await svc.accrueForOrders(
      db.leader as never,
      db.orders as never,
      'FLEX_MANUAL',
      db.manager as never,
    );

    // 钱照算（2 + 1 份都进佣金行）
    expect(r.count).toBe(2);
    expect(r.quantity).toBe(3);
    // 事实只加「服务他人」的 1 份
    const fact = db.updates.find((u) => 'totalOrders' in u.set);
    expect(fact?.set.totalOrders).toBe(11);
  });
});

/* ==================================================================== *
 * A4 · 晋级月单不含自购返点（用例 9）
 * ==================================================================== */

describe('monthOrdersOf · 自购返点不涨晋级进度', () => {
  it('⑨ 同一月里 3 份他人 + 5 份自购 ⇒ 月单只算 3（自购不得刷到首席 12%）', async () => {
    const db = makeDb({
      commissions: [
        {
          id: 1,
          orderId: 1,
          orderNo: 'N-1',
          teamLeaderId: 6,
          leaderLevel: 'gold',
          rate: '0.10',
          baseAmount: '77.40',
          quantity: 3,
          amount: '7.74',
          type: 'normal',
          source: 'normal',
          status: 'pending',
          mealDate: '2026-12-02',
        },
        {
          id: 2,
          orderId: 2,
          orderNo: 'S-1',
          teamLeaderId: 6,
          leaderLevel: 'gold',
          rate: '0.10',
          baseAmount: '129.00',
          quantity: 5,
          amount: '12.90',
          type: 'normal',
          source: 'self_unlocked',
          status: 'pending',
          mealDate: '2026-12-02',
        },
      ],
    });
    const promotion = makePromotionService(db);

    const qty = await promotion.monthOrdersOf(6, '2026-12-02');

    expect(qty).toBe(3);
  });
});

/* ==================================================================== *
 * A5 · 自动兜底必须接上计佣（用例 11、12）
 * ==================================================================== */

describe('autoConfirmByDate · 自购孤儿单兜底也要计佣（否则「谁点谁有钱」）', () => {
  it('⑪ 自购孤儿单（已解锁）⇒ 收口 **且** 计佣，审计行写明两种原因之一', async () => {
    const db = makeDb({
      orders: [
        orderRow({
          id: 9301,
          orderNo: 'ORPHAN-SELF',
          userId: 1111, // 下单人就是团长本人
          teamLeaderId: null,
          status: OrderStatus.CUT_OFF,
          quantity: 1,
        }),
      ],
      leader: { selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z') },
    });
    const { svc } = makeOrderService(db, [db.leader]);

    const r = await svc.autoConfirmByDate(PAST);

    // ① 收口（货送到了，事实照记）
    expect(db.orders[0].status).toBe(OrderStatus.COMPLETED);
    expect(r.orphanConfirmed).toBe(1);
    // ② ⭐ 钱：兜底路径**必须**与手动确认同一结论
    expect(r.commissionFen).toBe(258);
    expect(db.commissions).toHaveLength(1);
    expect(db.commissions[0]).toMatchObject({
      orderNo: 'ORPHAN-SELF',
      teamLeaderId: 6,
      source: 'self_unlocked',
      status: 'pending',
      amount: '2.58',
    });
    // ③ 审计行要能区分「自购已计佣」与「无归属不计佣」
    const snap = db.audit[0].snapshot as Record<string, unknown>;
    expect(String(snap.reason)).toContain('自购单');
    expect(String(snap.reason)).toContain('已收口并计佣');
    // ④ 汇总行按团长合并（钱只有一个真相，总量对得上）
    expect(r.leaders).toHaveLength(1);
    expect(r.leaders[0]).toMatchObject({ leaderId: 6, count: 1, commissionFen: 258 });
  });

  it('⑫ 普通用户的孤儿单 ⇒ 收口但**不**计佣（口径不变，且原因如实写明）', async () => {
    const db = makeDb({
      orders: [
        orderRow({
          id: 9302,
          orderNo: 'ORPHAN-PLAIN',
          userId: 2002,
          teamLeaderId: null,
          status: OrderStatus.CUT_OFF,
        }),
      ],
    });
    const { svc } = makeOrderService(db, [db.leader]);

    const r = await svc.autoConfirmByDate(PAST);

    expect(db.orders[0].status).toBe(OrderStatus.COMPLETED);
    expect(r.orphanConfirmed).toBe(1);
    expect(r.commissionFen).toBe(0);
    expect(db.commissions).toHaveLength(0);
    const snap = db.audit[0].snapshot as Record<string, unknown>;
    expect(String(snap.reason)).toContain('无归属团长');
    expect(String(snap.reason)).toContain('收口但不计佣');
  });

  it('⑫b 自购孤儿单但**未解锁** ⇒ 收口不计佣（兜底不绕过解锁门槛）', async () => {
    const db = makeDb({
      orders: [
        orderRow({
          id: 9303,
          orderNo: 'ORPHAN-SELF-LOCKED',
          userId: 1111,
          teamLeaderId: null,
          status: OrderStatus.CUT_OFF,
        }),
      ],
    });
    const { svc } = makeOrderService(db, [db.leader]);

    const r = await svc.autoConfirmByDate(PAST);

    expect(db.orders[0].status).toBe(OrderStatus.COMPLETED);
    expect(r.commissionFen).toBe(0);
    expect(db.commissions).toHaveLength(0);
    // ⚠️ 也**不许**顺手把标记点上（兜底路径不制造解锁）
    expect(db.leader.selfUnlockedAt).toBeNull();
    expect(String((db.audit[0].snapshot as Record<string, unknown>).reason)).toContain(
      '收口但不计佣',
    );
  });
});

/* ==================================================================== *
 * B · 代退授权面（用例 13、14）
 * ==================================================================== */

describe('applyByLeader · 代退授权面 = 归属单 + 自购单（不再按楼放行）', () => {
  /** 只测「授权闸门」，故只给到闸门为止所需的依赖 */
  function makeRefundService(db: Db) {
    const orderRepo = {
      findOne: jest.fn(
        async (opt: { where: { orderNo: string } }) =>
          db.orders.find((o) => o.orderNo === opt.where.orderNo) ?? null,
      ),
    };
    const refundRepo = {
      findOne: jest.fn(async () => null),
      create: jest.fn((v) => v),
      save: jest.fn(async (v) => v),
    };
    const svc = new RefundService(
      db.dataSource as never, // dataSource
      orderRepo as never, // orderRepo
      refundRepo as never, // refundRepo
      {} as never, // reversal
      {} as never, // wxPay
      {} as never, // message
      {} as never, // queue
      {} as never, // opLogRepo
      {} as never, // couponService
      { refundWindowHours: jest.fn(async () => 0) } as never, // bizConfig（0 = 不限）
    );
    return { svc };
  }

  const dto = { reason: '餐品洒漏', reasonType: 'QUALITY' };

  it('⑬ 自购单（team_leader_id 为 NULL，下单人就是本人）⇒ **可以**发起代退', async () => {
    const db = makeDb({
      orders: [
        orderRow({
          id: 9401,
          orderNo: 'SELF-REFUND',
          userId: 1111,
          teamLeaderId: null,
          status: OrderStatus.CUT_OFF,
        }),
      ],
    });
    const { svc } = makeRefundService(db);

    const r = await svc.applyByLeader(db.leader as never, 'SELF-REFUND', dto as never);

    expect(r).toMatchObject({ orderNo: 'SELF-REFUND', status: 'applying', fundsMoved: false });
    // 订单推进为「退款申请中」（这一步的前提就是授权闸门放行了）
    expect(db.orders[0].status).toBe(OrderStatus.REFUND_APPLYING);
  });

  it('⑭ 同楼**其他**团长对别人的无归属单 ⇒ 拒绝（改前「同楼即放行」）', async () => {
    const db = makeDb({
      orders: [
        orderRow({
          id: 9402,
          orderNo: 'OTHER-ORPHAN',
          userId: 2002, // 不是本团长
          teamLeaderId: null, // 无归属
          buildingId: 3, // ⚠️ 与团长同楼 —— 旧代码正是在这里放行的
          status: OrderStatus.CUT_OFF,
        }),
      ],
    });
    const { svc } = makeRefundService(db);

    await expect(
      svc.applyByLeader(db.leader as never, 'OTHER-ORPHAN', dto as never),
    ).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: '只能对自己团内的订单发起代退申请',
    });
    // 权限被拒时订单状态**一分不动**（闸门在写库之前）
    expect(db.orders[0].status).toBe(OrderStatus.CUT_OFF);
  });

  it('⑭b 归属别的团长的单 ⇒ 同样拒绝（跨团长脏数据）', async () => {
    const db = makeDb({
      orders: [
        orderRow({
          id: 9403,
          orderNo: 'FOREIGN',
          userId: 2002,
          teamLeaderId: 7,
          status: OrderStatus.CUT_OFF,
        }),
      ],
    });
    const { svc } = makeRefundService(db);

    await expect(
      svc.applyByLeader(db.leader as never, 'FOREIGN', dto as never),
    ).rejects.toBeInstanceOf(BizException);
    expect(db.orders[0].status).toBe(OrderStatus.CUT_OFF);
  });
});

/* ==================================================================== *
 * 判据层：自购判据本身仍然只回答「是不是自购」
 * ==================================================================== */

describe('isSelfPurchase · 只回答事实，不自带「不计佣」结论', () => {
  it('同一用户 ⇒ true；不同用户 ⇒ false；缺值一律 false（不把 0 与 0 当同一人）', () => {
    expect(isSelfPurchase(1111, 1111)).toBe(true);
    expect(isSelfPurchase('1111' as unknown as number, 1111)).toBe(true);
    expect(isSelfPurchase(2002, 1111)).toBe(false);
    expect(isSelfPurchase(null, 1111)).toBe(false);
    expect(isSelfPurchase(0, 0)).toBe(false);
  });
});

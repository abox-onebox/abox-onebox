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
import { LeaderStatusLog, TeamLeader } from '../../src/database/entities/leader.entity';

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

/**
 * ⭐ **交付时刻口径**的三个时刻（2026-12-03）
 *
 * 判据改成「按**交付时刻**卡」之后，一条用例必须先说清「这单是什么时候交付的」，
 * 否则「停职前 / 停职后」根本无从判断。三个常量就是这条时间轴的三个点：
 *
 * ```text
 * 11-30 14:00 交付（BEFORE_SUSPEND）
 * 12-01 03:00 停职（SUSPENDED_ON_1201.changedAt，见习到期跑批）
 * 12-01 14:00 交付（AFTER_SUSPEND，兜底收口）
 * ```
 */
const BEFORE_SUSPEND = new Date('2026-11-30T14:00:00.000+08:00');
const AFTER_SUSPEND = new Date('2026-12-01T14:00:00.000+08:00');
/**
 * 团长状态轴：**11-01 起在职** → 12-01 03:00 停职（`to_status = 2`）
 *
 * ⚠️ 第一行「在职」不是冗余：判据取「`changed_at <= at` 的最后一行」，
 * 若轴里**只有停职那一行**，那么「停职之前」的任意时刻都**无据可依** ⇒ 判据返回
 * `null`（未知）⇒ 退回当下判据。真实链路里这一行由 D20 任命 / L17 申请写入
 * （`leader-admin.service.ts` / `team-leader.service.ts`），故 fixture 也必须带上，
 * 否则测的就不是「交付时刻在职」而是「无留痕那条兜底路径」。
 * 只有停职一行的那种轴，见用例 ⑯b（它测的正是兜底行为）。
 */
const SUSPENDED_ON_1201 = [
  { changedAt: new Date('2026-11-01T00:00:00.000+08:00'), toStatus: LeaderStatus.ACTIVE },
  { changedAt: new Date('2026-12-01T03:00:00.000+08:00'), toStatus: LeaderStatus.SUSPENDED },
];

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
    /**
     * ⭐ 团长状态留痕（`ab_leader_status_log`，2026-12-03）
     *
     * 计佣判据按**交付时刻**卡之后，「他在交付那一刻在不在职」完全由这份数据决定。
     * 不传 = **没有任何留痕** ⇒ 判据返回 `null` ⇒ 退回当下判据（存量/空窗期语义）。
     */
    statusLog?: Array<{ changedAt: Date; toStatus: number }>;
  } = {},
) {
  const orders: OrderRow[] = (seed.orders ?? []).map((o) => ({ ...o }));
  const commissions: CommissionRow[] = (seed.commissions ?? []).map((c) => ({ ...c }));
  /** 状态留痕行（append-only；本文件只读，写点由 `leader-status-log.spec.ts` 覆盖） */
  const statusLog: Array<{ id: number; teamLeaderId: number; changedAt: Date; toStatus: number }> =
    (seed.statusLog ?? []).map((r, i) => ({
      id: i + 1,
      teamLeaderId: Number(LEADER_BASE.id),
      ...r,
    }));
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
      /**
       * 落库分流：状态留痕行（`to_status` 存在）进 `statusLog`，
       * 其余（佣金行）进 `commissions`。合在一起会让「有没有写佣金行」的断言
       * 被一条日志行带绿 —— 正是本项目最怕的假绿。
       */
      if ('toStatus' in e) {
        statusLog.push(e as unknown as (typeof statusLog)[number]);
        return e;
      }
      // 落库：`create()` 出来的对象就是待插入的行（`id` 由桩补，模拟自增）
      commissions.push({ ...(e as unknown as CommissionRow), id: commissions.length + 1 });
      return e;
    }),
    /**
     * ⭐ 状态轴读取（`loadLeaderStatusTimeline` 用的 `find`）
     *
     * 必须**真按条件排序**（升序、`id` 破平）：判据取「`changed_at <= at` 的最后一行」，
     * 排序写反会让「停职前/停职后」整体颠倒 —— 那种桩会让本组用例全绿而判据是错的。
     */
    find: jest.fn(async (cls: unknown, opts: { where?: Record<string, unknown> } = {}) => {
      if (cls !== LeaderStatusLog) return [];
      const lid = Number(opts.where?.teamLeaderId);
      return statusLog
        .filter((r) => Number(r.teamLeaderId) === lid)
        .sort((a, b) => a.changedAt.getTime() - b.changedAt.getTime() || a.id - b.id)
        .map((r) => ({ ...r }));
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
    /** 状态留痕（只读断言用；写点覆盖在 `leader-status-log.spec.ts`） */
    statusLog,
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
  /** 真实计佣服务（生产那几行守卫），下面同时返回给用例做 spy */
  const commission = makeCommissionService(db);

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
    commission, // commission —— 真的（同一实例会返回给用例）
    promotion as never, // promotion
    {} as never, // refundService
    {} as never, // ratingService
    payee as never, // payee
    {} as never, // couponService
    {} as never, // availability
  );
  /**
   * 同时把**真实的** `CommissionService` 实例交出去（不是替身）：
   * 个别用例要 `jest.spyOn` 它的 `accrueForOrders`，看**调用点传进去的实体长什么样**
   * ——「回写没回写 `completed_at`」在行为上有时不可观测（见用例 ⑫d），
   * 只能从入参这一侧钉住。
   */
  return { svc, promotion, payee, leaderRepo, commission };
}

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  /**
   * `error` 也要静音：`accrueForOrders` 对「订单缺 `completed_at`」会**报错**一次
   * （本批头号坑的探针）。本文件有一部分用例刻意只造订单、不造交付时刻
   * （测归属/自购/解锁），它们会触发那条 error —— 噪声而已，不是失败。
   */
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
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
   *
   * ⚠️ 2026-12-03 二次修订：加 `statusLog` / `completedAt` 的用例请用下面的
   *    `DELIVERY` 组（交付时刻口径）—— 本 fixture 现在覆盖的是
   *    **「无任何状态留痕 ⇒ 退回当下判据」** 那条路径。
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

  it('⑤ 他人单 + 团长**已停职**，但**交付发生在停职之前** ⇒ **照常计佣**', async () => {
    /**
     * ⭐⭐ **这条是回归保护，别把它改回「不计佣」**
     *
     * 口径（2026-12-03 用户拍板）：**停职前发生的交付照发，停职后产生的不发。**
     * 本用例造的是前半句：用户 11-30 14:00 收货（此刻团长在职）→ 12-01 03:00 跑批停职。
     * 这单货已经送到工位，钱必须给。
     *
     * 判据读的是 `ab_order.completed_at`（交付时刻）而不是「现在在职吗」：
     * 若有人把判据改回 `isLeaderActive(leader.status)`（当下态），本条立刻转红 ——
     * 而在生产上它表现为「货送了、钱没了、日志里只有一条 warn」，团长来对账时你拿不出证据。
     */
    const db = makeDb({
      orders: [orderRow({ ...otherOrder(), completedAt: BEFORE_SUSPEND })],
      leader: { status: LeaderStatus.SUSPENDED },
      statusLog: SUSPENDED_ON_1201,
    });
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
    expect(r.inactiveSelfSkipped).toBe(0);
    expect(r.inactiveOtherSkipped).toBe(0);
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
 * A3 · 两个时刻并存：**他人单判「确认收口时刻」，自购判「当下」**
 *      （2026-12-03 用户拍板 + 二次修正 · 本批核心变更）
 *
 * | 分支 | 判据 | 为什么 |
 * |------|------|--------|
 * | 他人单 | `isLeaderActiveAt(completed_at)` | 停职前发生的交付照发，停职后产生的不发（更**公**） |
 * | 自购单 | `isLeaderActive(leader.status)` | 停职者不该继续从自己账号刷 8~12%（更**严**） |
 *
 * 方向相反是**刻意**的：自购改按那一刻判 ⇒ 停职前下的自购单停职后照样拿返点 ⇒ 闸门作废。
 *
 * 他人单的三态处置：`true` 发 / `false` 拦 / **`null`（无留痕）放行＝旧口径**（翻面 0）。
 *
 * 组内每条都只改**一个变量**（收口时刻 / 有无留痕 / 当下态 / 是否自购），
 * 这样「哪一条红了」就能直接指出是哪个变量判错了。
 * ==================================================================== */

describe('accrueForOrders · 两个时刻：他人单看那一刻，自购看当下', () => {
  /** 他人单（归属团长 #6），交付时刻由用例指定 */
  const otherAt = (completedAt?: Date | null) =>
    orderRow({ id: 9201, orderNo: 'OTHER-1', userId: 2002, teamLeaderId: 6, completedAt });
  /** 自购单（`team_leader_id` 恒 NULL——不能跟随自己），交付时刻由用例指定 */
  const selfAt = (completedAt?: Date | null) =>
    orderRow({ id: 9101, orderNo: 'SELF-1', userId: 1111, teamLeaderId: null, completedAt });

  const run = (db: Db) =>
    makeCommissionService(db).accrueForOrders(
      db.leader as never,
      db.orders as never,
      'FLEX_MANUAL',
      db.manager as never,
    );

  it('⑮ 他人单 + **停职后才收口** ⇒ 不计佣（inactiveOtherSkipped=1，且事实不刷）', async () => {
    const db = makeDb({
      orders: [otherAt(AFTER_SUSPEND)],
      leader: { status: LeaderStatus.SUSPENDED },
      statusLog: SUSPENDED_ON_1201,
    });

    const r = await run(db);

    expect(r.count).toBe(0);
    expect(r.inactiveOtherSkipped).toBe(1);
    // ⚠️ 与另外三个计数**互不吞并**：本条不是自购、不是未归属
    expect(r.inactiveSelfSkipped).toBe(0);
    expect(r.selfSkipped).toBe(0);
    expect(r.unattributedSkipped).toBe(0);
    expect(r.amountFen).toBe(0);
    expect(db.commissions).toHaveLength(0);
    // 收口不受影响（货已送到、订单照常 completed），但「服务他人份数」不该被刷
    expect(db.updates.filter((u) => 'totalOrders' in u.set)).toHaveLength(0);
  });

  it('⑯ 他人单 + **无任何状态留痕** + 当下停职 ⇒ **放行**（＝旧口径，翻面为 0）', async () => {
    /**
     * ⭐ 这条守的是**上线当天不翻面**：
     * 旧口径他人单**根本不看状态**。若把 `null` 判成拦，一批「已停职 + 名下已交付
     * 未确认单」的存量单会在上线当天从**发**翻成**不发** —— 那不是零影响，
     * 是一批老单突然不给钱（而货是真送了：`completed_at` 有值就是收口过）。
     *
     * ⚠️ 同时钉住 `noStatusLogPassed`：这是「**放行**」的计数，不是「跳过」。
     *   读成「拦了 1 单」会得出与实际相反的对账结论。
     */
    const db = makeDb({
      orders: [otherAt(BEFORE_SUSPEND)],
      leader: { status: LeaderStatus.SUSPENDED },
      // statusLog 刻意不传 = 本批上线前的存量团长（一行留痕都没有）
    });

    const r = await run(db);

    expect(r.count).toBe(1);
    expect(r.noStatusLogPassed).toBe(1);
    expect(r.inactiveOtherSkipped).toBe(0);
    expect(db.commissions).toHaveLength(1);
  });

  it('⑯b 收口时刻**早于第一条留痕**（轴里只有停职那一行）⇒ 未知 ⇒ 同样放行，不当成停职', async () => {
    /**
     * 这条守的是「三态」的第三态：`null` 既不是 `true` 也不是 `false`。
     * 若有人把 `null` 当 `false`（看起来更「保守」），「已停职 + 名下老单」就会翻成不发。
     * 若有人把它当 `true` 而不计数，我们又会**看不见**「写点漏了留痕」这件真事 ——
     * 故断言 `noStatusLogPassed === 1`，让退化成旧口径这件事**可统计**。
     */
    const db = makeDb({
      orders: [otherAt(BEFORE_SUSPEND)],
      leader: { status: LeaderStatus.SUSPENDED },
      // ⚠️ 只有停职那一行，没有更早的在职行 ⇒ 11-30 那次收口「无据可依」
      statusLog: [
        { changedAt: new Date('2026-12-01T03:00:00.000+08:00'), toStatus: LeaderStatus.SUSPENDED },
      ],
    });

    const r = await run(db);

    expect(r.count).toBe(1);
    expect(r.noStatusLogPassed).toBe(1);
    expect(r.inactiveOtherSkipped).toBe(0);
  });

  it('⑰ 他人单 + **无任何状态留痕** + 当下在职 ⇒ 照常计佣（存量零影响）', async () => {
    const db = makeDb({
      orders: [otherAt(BEFORE_SUSPEND)],
      leader: { status: LeaderStatus.ACTIVE },
    });

    const r = await run(db);

    expect(r.count).toBe(1);
    expect(r.inactiveOtherSkipped).toBe(0);
    expect(r.amountFen).toBe(258);
    expect(db.commissions).toHaveLength(1);
  });

  it('⑱ 停职 → **恢复** → 交付 ⇒ 计佣（多次停/复必须按区间判，不能只看「最近一次停职」）', async () => {
    const db = makeDb({
      orders: [otherAt(new Date('2026-12-02T14:00:00.000+08:00'))],
      leader: { status: LeaderStatus.ACTIVE },
      statusLog: [
        ...SUSPENDED_ON_1201,
        // 12-02 00:00 恢复在职
        { changedAt: new Date('2026-12-02T00:00:00.000+08:00'), toStatus: LeaderStatus.ACTIVE },
      ],
    });

    const r = await run(db);

    expect(r.count).toBe(1);
    expect(r.inactiveOtherSkipped).toBe(0);
  });

  it('⑲ 自购单 + 当下**已停职**（收口那一刻还在职）⇒ **不计佣**（自购判当下，不判那一刻）', async () => {
    /**
     * ⛔ 这条是本批**二次修正**的回归保护，别把期望改回「计佣」：
     * 自购闸门挡的是「停职者用自己账号给自己刷 8~12% 返点」。
     * 若按「收口那一刻」判，停职前下的自购单在停职后照样拿返点 ⇒ **闸门直接作废**。
     * 故自购判**当下**（更严）：他今天已被停职，就不该再从自己账号上拿钱。
     */
    const db = makeDb({
      orders: [selfAt(BEFORE_SUSPEND)],
      leader: {
        status: LeaderStatus.SUSPENDED, // 当前状态 —— 自购只看这个
        selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z'),
      },
      statusLog: SUSPENDED_ON_1201,
    });

    const r = await run(db);

    expect(r.count).toBe(0);
    expect(r.inactiveSelfSkipped).toBe(1);
    expect(r.selfAccrued).toBe(0);
    // ⚠️ 与「他人单被拦」**分开计**：自购是规矩（无需动作），他人单是业务线索
    expect(r.inactiveOtherSkipped).toBe(0);
    expect(db.commissions).toHaveLength(0);
  });

  it('⑳ 自购单 + 当下停职 + 已解锁 ⇒ 不计佣（已解锁不给，① 在 ② 之前）', async () => {
    const db = makeDb({
      orders: [selfAt(AFTER_SUSPEND)],
      leader: {
        status: LeaderStatus.SUSPENDED,
        selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z'),
      },
      statusLog: SUSPENDED_ON_1201,
    });

    const r = await run(db);

    expect(r.count).toBe(0);
    expect(r.inactiveSelfSkipped).toBe(1);
    // ⚠️ 已解锁也不给（① 在 ② 之前）—— 否则「解锁」会把停职这道门顶开
    expect(r.selfSkipped).toBe(0);
    expect(r.selfAccrued).toBe(0);
    expect(db.commissions).toHaveLength(0);
  });

  it('⑳b 自购单 + 当下**在职**（收口那一刻在停职区间）⇒ 计佣（证明自购**不读**那一刻）', async () => {
    /**
     * 与 ⑲ 成对：唯一的变量是「当下态」。
     * ⑲ 拦、⑳b 发 ⇒ 说明自购闸门读的是 `leader.status`；
     * 若有人把它也改成交付时刻判据，⑳b 会转红（那一刻他在停职区间）。
     */
    const db = makeDb({
      orders: [selfAt(AFTER_SUSPEND)],
      leader: {
        status: LeaderStatus.ACTIVE,
        selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z'),
      },
      statusLog: SUSPENDED_ON_1201,
    });

    const r = await run(db);

    expect(r.count).toBe(1);
    expect(r.selfAccrued).toBe(1);
    expect(r.inactiveSelfSkipped).toBe(0);
    expect(db.commissions[0]).toMatchObject({ source: 'self_unlocked' });
  });

  it('㉑ 订单缺 `completed_at`（调用点漏回写）⇒ 判成「无留痕」**且报 error**（不静默）', async () => {
    /**
     * 这条钉的是**本批头号坑的探针**：三处计佣调用点都是 `update` QB 直写 SQL 后
     * 把内存旧实体 push 进 `transitioned`，不回写 `completedAt` 的话判据拿到 `undefined`
     * ⇒ 返回 `null` ⇒ 他人单**按旧口径放行**（多发），且不报错。
     * 探针只有一条 `logger.error`，故这里必须断言它**真的喊了**：
     * 探针字符串「缺确认收口时刻」从产物里 grep 出来，不是凭印象手打。
     */
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const db = makeDb({
      orders: [otherAt(null)],
      leader: { status: LeaderStatus.SUSPENDED }, // 当下停职 —— 若判成 null 也会放行
      statusLog: SUSPENDED_ON_1201,
    });

    const r = await run(db);

    expect(r.count).toBe(1);
    expect(r.noStatusLogPassed).toBe(1);
    const shouted = errSpy.mock.calls.some((c) => String(c[0]).includes('缺确认收口时刻'));
    expect(shouted).toBe(true);
  });

  it('㉑b 自购单缺 `completed_at` ⇒ 不影响自购判据（自购只读当下态）', async () => {
    const db = makeDb({
      orders: [selfAt(null)],
      leader: {
        status: LeaderStatus.ACTIVE,
        selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z'),
      },
      statusLog: SUSPENDED_ON_1201,
    });

    const r = await run(db);

    expect(r.count).toBe(1);
    expect(r.selfAccrued).toBe(1);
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

  it('⑪b 团长**换楼之后**，旧楼的自购单 ⇒ 收口但**不计佣**（归属与可见范围同口径）', async () => {
    /**
     * ⭐⭐ P1-5（2026-12-03）
     *
     * 团长档案现在服务楼 3（`LEADER_BASE.buildingId`），这单下在楼 **2** ——
     * 就是他换楼之前的旧楼。可见范围条件带 `buildingId = 团长当前楼`
     * （`common/utils/order-scope.ts`），所以**他自己已经看不见这单**。
     * 若兜底路径仍按「下单人 = 某在职团长」计佣，就是「看不见的单照拿钱」，
     * 而 `order-scope.ts` 头注明写「归属与可见范围是同一件事」。
     *
     * 删掉 `order.service.ts` 里那行 `leaderServesBuilding(...)` 守卫，本条转红
     * （金额会变成 258、并多一条佣金行），而同组其余用例全绿 —— 它守的正是这条。
     */
    const db = makeDb({
      orders: [
        orderRow({
          id: 9311,
          orderNo: 'ORPHAN-SELF-OLD-BUILDING',
          userId: 1111,
          teamLeaderId: null,
          buildingId: 2, // ← 旧楼（团长现在服务楼 3）
          status: OrderStatus.CUT_OFF,
        }),
      ],
      leader: { selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z') },
    });
    const { svc } = makeOrderService(db, [db.leader]);

    const r = await svc.autoConfirmByDate(PAST);

    // ① 收口照常：货送到了，事实照记（钱与事实分开）
    expect(db.orders[0].status).toBe(OrderStatus.COMPLETED);
    expect(r.orphanConfirmed).toBe(1);
    // ② 钱：一分不产生
    expect(r.commissionFen).toBe(0);
    expect(db.commissions).toHaveLength(0);
    // ③ 审计行要能看出「这是换楼遗留」，而不是和「归属缺失」同形
    const snap = db.audit[0].snapshot as Record<string, unknown>;
    expect(String(snap.reason)).toContain('换楼遗留');
    expect(String(snap.reason)).toContain('收口但不计佣');
  });

  it('⑪c 对照组：同一张自购单落在**他现在服务的楼** ⇒ 照常计佣（守卫不误伤）', async () => {
    /**
     * 与 ⑪b 成对，只差 `buildingId` 一个变量（2 → 3）。
     * 没有这一条，「守卫写成恒 false」也会让 ⑪b 绿 —— 那是假绿。
     */
    const db = makeDb({
      orders: [
        orderRow({
          id: 9312,
          orderNo: 'ORPHAN-SELF-NEW-BUILDING',
          userId: 1111,
          teamLeaderId: null,
          buildingId: 3, // ← 团长当前服务的楼
          status: OrderStatus.CUT_OFF,
        }),
      ],
      leader: { selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z') },
    });
    const { svc } = makeOrderService(db, [db.leader]);

    const r = await svc.autoConfirmByDate(PAST);

    expect(db.orders[0].status).toBe(OrderStatus.COMPLETED);
    expect(r.commissionFen).toBe(258);
    expect(db.commissions).toHaveLength(1);
    expect(db.commissions[0]).toMatchObject({
      orderNo: 'ORPHAN-SELF-NEW-BUILDING',
      teamLeaderId: 6,
      source: 'self_unlocked',
    });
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

  it('⑫c 兜底收口必须**回写 completed_at**：收口那一刻明确停职、当下已恢复 ⇒ **拦**', async () => {
    /**
     * ⭐⭐ **这条钉的是本批头号坑**（`order.service.ts` 的 `stampCompletedAt`）
     *
     * `autoConfirmByDate` 用 `update` QB 直写 SQL 把订单推进为 `completed`，
     * 然后把**内存旧实体**交给 `accrueForOrders`。不回写 `o.completedAt` 的话，
     * 判据拿到 `undefined` ⇒ 返回 `null`（无留痕）⇒ 他人单**按旧口径放行**。
     *
     * ⚠️ 造样本的手法很讲究（改对案时刻之后重建过一次）：
     *   · 留痕：11-01 在职、**一小时前停职**（此后没有恢复行 —— 存量/漏写的真实形状）；
     *   · `leader.status = ACTIVE`（数据库里恢复过，但恢复那一行漏写了）。
     * 于是两条路结论**相反**：有回写 ⇒ 那一刻**明确停职** ⇒ 拦；无回写 ⇒ 无留痕 ⇒ 放行。
     * 删掉 `stampCompletedAt(o, at)` 那行，本条立刻转红（其余用例仍全绿）。
     *
     * ⛔ 别用「留痕时刻放在明天」那种造法：那种样本下「那一刻在职」与「无留痕放行」
     *    结论恰好一样，漏回写照样全绿 —— 用例看起来在守头号坑，实际什么也没守。
     */
    const db = makeDb({
      orders: [
        orderRow({
          id: 9304,
          orderNo: 'OWN-IN-SUSPEND-WINDOW',
          userId: 2002,
          teamLeaderId: 6,
          status: OrderStatus.CUT_OFF,
        }),
      ],
      leader: { status: LeaderStatus.ACTIVE },
      statusLog: [
        { changedAt: new Date('2026-11-01T00:00:00.000+08:00'), toStatus: LeaderStatus.ACTIVE },
        // ⚠️ 用**相对当前时刻**造，保证「本次收口」落在停职区间内，不依赖测试跑在哪一天
        { changedAt: new Date(Date.now() - 3_600_000), toStatus: LeaderStatus.SUSPENDED },
      ],
    });
    const { svc } = makeOrderService(db, [db.leader]);

    const r = await svc.autoConfirmByDate(PAST);

    // 收口照常（货已送到，事实照记）
    expect(db.orders[0].status).toBe(OrderStatus.COMPLETED);
    expect(r.confirmedCount).toBe(1);
    // 钱：那一刻明确停职 ⇒ **不发**（漏回写会因「无留痕」被放行成 258）
    expect(r.commissionFen).toBe(0);
    expect(db.commissions).toHaveLength(0);
    expect(db.leader.totalOrders).toBe(0);
  });

  it('⑫d **自购孤儿单分支**也必须回写 `completed_at`（从入参侧钉住第三处调用点）', async () => {
    /**
     * ## 为什么这条只能从**入参侧**断言
     * 孤儿分支只对 `status = ACTIVE` 的团长计佣（`leaderRepo.find` 的 where 就带 ACTIVE）。
     * 也就是说「计佣当下他一定在职」⇒ 判据即使拿到 `undefined` 退回当下态，
     * 结论也**恰好一样**（都放行）—— 行为上观测不到差别。
     *
     * 但差别真实存在：他可能是「停职 → 恢复」的人，那笔自购单若交付在**停职窗口内**，
     * 正确判据要拦，而退回当下态会放行。故这里直接看 `accrueForOrders` 收到的实体：
     * 删掉孤儿分支那行 `stampCompletedAt(o, at)`，本条立刻转红。
     */
    const db = makeDb({
      orders: [
        orderRow({
          id: 9305,
          orderNo: 'ORPHAN-SELF-WRITEBACK',
          userId: 1111,
          teamLeaderId: null,
          status: OrderStatus.CUT_OFF,
        }),
      ],
      leader: { selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z') },
    });
    const { svc, commission } = makeOrderService(db, [db.leader]);
    const spy = jest.spyOn(commission, 'accrueForOrders');

    await svc.autoConfirmByDate(PAST);

    expect(spy).toHaveBeenCalled();
    const passedOrders = spy.mock.calls.at(-1)?.[1] as unknown as Array<{ completedAt?: Date }>;
    expect(passedOrders[0].completedAt).toBeInstanceOf(Date);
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

  it('⑭c **`userId = 本人` 但 `teamLeaderId = 别人`** ⇒ 拒绝（代退不是「用户退自己的单」）', async () => {
    /**
     * ⭐⭐ P1-3（2026-12-03）· 这一格是**两个身份交叉**造出来的，最容易漏：
     *
     * 「B 参了 A 的团」⇒ `ab_user.team_leader_id = A`、下单写 `team_leader_id = A`，
     * 但这张单的**下单人是 B**。于是：
     *   · 归属判据 `isOrderAttributedTo(A, B的团长id)` ⇒ false（本来就不该放行）；
     *   · 而只判 `isSelfPurchase(order.userId=B, leader.userId=B)` ⇒ **true**
     *     ⇒ 只要 B 也成了团长，他就能对**归属 A 的单**发起代退，把它推进
     *     `refund_applying`（用户那边看到「退款申请中」），而 A 完全不知道。
     *
     * 判据补上 `order.teamLeaderId == null` 后，本条必须拒。
     * 删掉那个条件，本条转红（其余用例仍绿 —— 这正是它存在的理由）。
     */
    const db = makeDb({
      orders: [
        orderRow({
          id: 9404,
          orderNo: 'MY-ORDER-IN-OTHERS-GROUP',
          userId: 1111, // 下单人 = 本团长本人
          teamLeaderId: 7, // ⚠️ 但归属是**别人**（另一份团长档案）
          status: OrderStatus.CUT_OFF,
        }),
      ],
    });
    const { svc } = makeRefundService(db);

    await expect(
      svc.applyByLeader(db.leader as never, 'MY-ORDER-IN-OTHERS-GROUP', dto as never),
    ).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
      message: '只能对自己团内的订单发起代退申请',
    });
    // 闸门在写库之前：状态一分不动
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

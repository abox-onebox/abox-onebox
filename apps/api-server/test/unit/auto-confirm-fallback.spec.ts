import { Logger } from '@nestjs/common';
import { LeaderStatus, OrderStatus } from '@abox/shared-types';

import { CommissionService } from '../../src/modules/finance/commission.service';
import { OrderService } from '../../src/modules/order/order.service';
import { OperationLog } from '../../src/database/entities/system.entity';
import { Order } from '../../src/database/entities/order.entity';

/**
 * T 日 14:00 自动确认兜底 —— **与手动确认（L9）同源**（2026-12-03 用户口径）
 *
 * ## 缺陷原样（改前）
 * `autoConfirmByDate` 只把 `status = delivered` 的单转 `completed`；仍停在
 * `paid / cut_off / cooked / delivering` 的单**只计数、不改状态**，`team_leader_id` 为 NULL
 * 的孤儿单更是 `continue` 直接跳过确认。而手动路径 `confirmPickup` 的判据是
 * `CONFIRMABLE_FROM_STATUSES` + `mealDate <= 今天`。
 * ⇒ 同一张单：**团长在团长页点得动、系统 14:00 不认**；团长不点，订单永远不闭环。
 * 生产实证：一笔 `meal_date = 2026-11-30` 的单卡在 `cut_off`，佣金一分不产生。
 *
 * ## 本文件钉住五件事（每条都是上面某个后果的直接反证）
 *   ① 卡在 `cut_off` 的单（交付日已到）⇒ 被确认 **且** 计佣 —— 核心场景；
 *   ② **异常快照早于确认** —— 确认完再统计必然恒为 0，运营就再也看不见履约异常；
 *   ③ `pending_pay` / `refund_applying` / 未来单一律**不确认**（钱没付 / 退款中 / 提前拿钱）；
 *   ④ 孤儿单 ⇒ **确认（收口）但不计佣**（用户口径：「能确认、但不给钱」）；
 *   ⑤ 重跑幂等：不重复确认、不重复计佣。
 *
 * ## 怎么做的
 * 真实 `OrderService` + **真实** `CommissionService`（计佣与归属守卫都是生产那几行），
 * 只把 DB 打桩成一个**会真的按 `WHERE id=? AND status IN (...)` 判定 affected 的内存表**。
 * ⚠️ 这一点很关键：若桩恒返回 `affected = 1`，那「守卫写错（只认 delivered）」这类缺陷
 * 在本文件里**永远测不出来** —— 变异体会照样全绿。
 *
 * ## 变异自证（实测数据见交付回传）
 *   · 把确认范围改回只认 `delivered` ⇒ ①③ 组红（卡在 cut_off 的单 affected=0）；
 *   · 把孤儿单改回 `continue` ⇒ ④ 组红；
 *   · 把异常快照挪到确认之后 ⇒ ② 组红。
 */

/** 团长 #6（用户 #1111），费率 10%，服务 3 号楼 */
const LEADER = {
  id: 6,
  userId: 1111,
  buildingId: 3,
  commissionRate: '0.10',
  level: 2,
  totalOrders: 0,
  /**
   * ⭐ 2026-12-03 补：在职 + 未解锁自购返点
   *
   * `accrueForOrders` 新增「停职不计佣」闸门后，缺 `status` 的 fixture 会被判成停职
   * ⇒ 本文件全部「计佣」断言都会变成 0（而且**不会报错**，只是数字悄悄变 0）。
   */
  status: LeaderStatus.ACTIVE,
  selfUnlockedAt: null,
} as never;

/** 交付日已到（真实今天是 2026-12-03 及以后；往期日期永远不会变成「未来」，测试不会随日期腐烂） */
const PAST = '2026-11-30';
/** 交付日未到 */
const FUTURE = '2099-12-31';

type Row = {
  id: number;
  orderNo: string;
  userId: number;
  teamLeaderId: number | null;
  status: string;
  totalAmount: string;
  quantity: number;
  mealDate: string;
  completedAt?: Date | null;
};

function row(over: Partial<Row> = {}): Row {
  return {
    id: 9001,
    orderNo: 'AB2026113000000001',
    userId: 2002,
    teamLeaderId: 6,
    status: OrderStatus.DELIVERED,
    totalAmount: '25.80',
    quantity: 1,
    mealDate: PAST,
    ...over,
  };
}

/** `In([...])` 的取值（TypeORM 的 FindOperator 把数组放在 `_value`） */
function inValues(op: unknown): string[] | null {
  const v = (op as { _value?: unknown } | undefined)?._value;
  return Array.isArray(v) ? (v as string[]) : null;
}

/**
 * 内存版 `EntityManager` —— **真的按 WHERE 判定 affected**
 *
 * 只模拟本方法用到的三件事：`update(Order)` 的条件更新、佣金行的 `create/save`、
 * 审计行的 `getRepository(OperationLog).insert`。`update(TeamLeader)`（事实累加）
 * 一律 `affected = 1`，不动订单表。
 */
function makeDb(seed: Row[]) {
  const rows = seed.map((r) => ({ ...r }));
  /** 审计行（`ab_operation_log`） */
  const audit: Array<Record<string, unknown>> = [];
  /** 写出的佣金行（`ab_commission`） */
  const commissionRows: Array<Record<string, unknown>> = [];
  /** 每次 `update(...)set(...)` 的入参，供「守卫带的是哪个状态集」这类断言用 */
  const updates: Array<{
    cls: unknown;
    set: Record<string, unknown>;
    params: Record<string, unknown>;
  }> = [];

  const manager = {
    // 幂等查：一律当「该单尚未计佣」
    findOne: jest.fn(async () => null),
    /**
     * 状态轴：**空轴**（本批上线前的存量团长，一行留痕都没有）
     *
     * ⚠️ 这个桩不是可选的：`accrueForOrders` 会先 `loadLeaderStatusTimeline(m, …)`
     * 读一次 `ab_team_leader_status_log`。缺它 ⇒ 每条计佣都炸
     * `TypeError: m.find is not a function`，红的是**桩**、不是产物。
     * 空轴 ⇒ `isLeaderActiveAt` 返回 `null` ⇒ 他人单按旧口径**放行**（= 本文件既有断言）。
     */
    find: jest.fn(async () => []),
    create: jest.fn((_cls: unknown, v: Record<string, unknown>) => ({ ...v })),
    save: jest.fn(async (e: Record<string, unknown>) => {
      commissionRows.push(e);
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
        where: (_sql: string, p: Record<string, unknown>) => {
          params = { ...params, ...p };
          return qb;
        },
        andWhere: (_sql: string, p: Record<string, unknown>) => {
          params = { ...params, ...p };
          return qb;
        },
        execute: async () => {
          updates.push({ cls, set: setVals, params });
          if (cls !== Order) return { affected: 1 }; // TeamLeader 事实累加
          const target = rows.find((r) => Number(r.id) === Number(params.id));
          if (!target) return { affected: 0 };
          // ⭐ 真按守卫判定：状态不在守卫集合内 ⇒ affected = 0（这正是幂等与「不确认」的来源）
          const guard = inValues(params.st);
          if (guard && !guard.includes(target.status)) return { affected: 0 };
          if (typeof params.st === 'string' && params.st !== target.status) return { affected: 0 };
          if (typeof setVals.status === 'string') target.status = setVals.status;
          if (setVals.completedAt) target.completedAt = setVals.completedAt as Date;
          return { affected: 1 };
        },
      };
      return qb;
    }),
  };

  const orderRepo = {
    find: jest.fn(async (opt: { where: Record<string, unknown> }) => {
      const { where } = opt;
      const guard = inValues(where.status);
      return rows
        .filter((r) => r.mealDate === where.mealDate && (!guard || guard.includes(r.status)))
        .sort((a, b) => a.id - b.id)
        .map((r) => ({ ...r }));
    }),
  };

  const dataSource = {
    transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => cb(manager)),
  };

  const statusOf = (id: number) => rows.find((r) => r.id === id)?.status;

  return { rows, manager, orderRepo, dataSource, audit, commissionRows, updates, statusOf };
}

type Db = ReturnType<typeof makeDb>;

function makeService(db: Db) {
  const leaderRepo = {
    findOne: jest.fn(async (opt: { where: { id: number } }) =>
      Number(opt.where.id) === Number((LEADER as { id: number }).id) ? LEADER : null,
    ),
    /**
     * ⭐ 2026-12-03 补：`autoConfirmByDate` 的自购孤儿单分支要按 `userId IN (...)` 反查
     * **在职**团长（一次查询，禁止 N+1）。
     *
     * ⚠️ 这个桩**真的按条件过滤**（不是恒返回空）：本文件的夹具里还没有
     * 「寡儿单下单人 = 某在职团长」这种组合，故当下恒返回空数组 ——
     * 但若有人补了这类夹具而忘了改桩，它会照条件返回，不会假装「没有团长」。
     * 自购孤儿单的真实场景在 `self-unlock-commission.spec.ts` 里测。
     */
    find: jest.fn(async (opt: { where: { userId?: unknown; status?: unknown } }) => {
      const ids = inValues(opt.where.userId)?.map(Number) ?? [];
      return [LEADER as { userId: number; status: number }]
        .filter((l) => ids.includes(Number(l.userId)))
        .filter((l) => Number(l.status) === LeaderStatus.ACTIVE);
    }),
  };
  const promotion = { audit: jest.fn(async () => null) };
  const payee = { canReceiveMoney: jest.fn(async () => true) };
  /** `accrueForOrders` 不碰 CommissionService 的其余依赖（全走传入的 manager） */
  const commission = new CommissionService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );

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
    commission, // commission —— 真的
    promotion as never, // promotion
    {} as never, // refundService
    {} as never, // ratingService
    payee as never, // payee
    {} as never, // couponService
    {} as never, // availability
  );
  return { svc, promotion, payee };
}

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
});

/* ==================================================================== *
 * ① 核心场景：卡在 cut_off 的单（交付日已到）⇒ 确认 + 计佣
 * ==================================================================== */

describe('autoConfirmByDate · 卡在 cut_off 的单被兜底确认并计佣', () => {
  it('cut_off + 交付日已到 ⇒ 推进 completed，并按团长费率计佣（¥25.80 × 10%）', async () => {
    const db = makeDb([row({ id: 9001, status: OrderStatus.CUT_OFF })]);
    const { svc } = makeService(db);

    const r = await svc.autoConfirmByDate(PAST);

    // ① 订单收口
    expect(db.statusOf(9001)).toBe(OrderStatus.COMPLETED);
    expect(r.confirmedCount).toBe(1);
    expect(r.confirmedQuantity).toBe(1);

    // ② 钱：归属本团长 ⇒ 计佣 ¥2.58（pending，次日入账）
    expect(r.commissionFen).toBe(258);
    expect(db.commissionRows).toHaveLength(1);
    expect(db.commissionRows[0]).toMatchObject({
      teamLeaderId: 6,
      status: 'pending',
      amount: '2.58',
    });
  });

  it('cut_off / paid / cooked / delivering / delivered 五种状态一次性全收口', async () => {
    const db = makeDb([
      row({ id: 9101, orderNo: 'S-PAID', status: OrderStatus.PAID }),
      row({ id: 9102, orderNo: 'S-CUTOFF', status: OrderStatus.CUT_OFF }),
      row({ id: 9103, orderNo: 'S-COOKED', status: OrderStatus.COOKED }),
      row({ id: 9104, orderNo: 'S-DELIVERING', status: OrderStatus.DELIVERING }),
      row({ id: 9105, orderNo: 'S-DELIVERED', status: OrderStatus.DELIVERED }),
    ]);
    const { svc } = makeService(db);

    const r = await svc.autoConfirmByDate(PAST);

    expect(r.confirmedCount).toBe(5);
    for (const id of [9101, 9102, 9103, 9104, 9105]) {
      expect(db.statusOf(id)).toBe(OrderStatus.COMPLETED);
    }
    // 5 单 × ¥2.58
    expect(r.commissionFen).toBe(5 * 258);
  });

  it('审计行能看出「这单是系统替人确认的」，且 fromStatus 是**确认前的真实状态**', async () => {
    const db = makeDb([row({ id: 9001, status: OrderStatus.CUT_OFF })]);
    const { svc } = makeService(db);

    await svc.autoConfirmByDate(PAST, 77);

    expect(db.audit).toHaveLength(1);
    const snap = db.audit[0].snapshot as Record<string, unknown>;
    expect(db.audit[0]).toMatchObject({
      module: 'order',
      action: '自动确认收货',
      targetId: '9001',
    });
    // ⭐ 不是写死的 delivered —— 记的是这单当时真的走到哪一步
    expect(snap.fromStatus).toBe(OrderStatus.CUT_OFF);
    expect(snap.toStatus).toBe(OrderStatus.COMPLETED);
    expect(snap.source).toBe('system');
    // ⭐ 机器可判的来源标记：将来对账/纠纷能一眼看出「系统替人确认」
    expect(snap.trigger).toBe('auto_confirm_fallback');
    expect(String(snap.reason)).toContain('系统兜底收口');
    expect(String(snap.reason)).toContain(OrderStatus.CUT_OFF);
    // 写操作人（手动补跑时才有值）
    expect(db.audit[0].adminUserId).toBe(77);
  });
});

/* ==================================================================== *
 * ② 异常快照必须早于确认（顺序反了 ⇒ 恒为 0 ⇒ 运营永远看不见）
 * ==================================================================== */

describe('autoConfirmByDate · 履约异常快照取在确认之前', () => {
  it('被确认的 cut_off 单仍计入异常快照（顺序反了这里会是 0）', async () => {
    const db = makeDb([row({ id: 9001, status: OrderStatus.CUT_OFF })]);
    const { svc } = makeService(db);

    const r = await svc.autoConfirmByDate(PAST);

    // 订单确实被收口了……
    expect(db.statusOf(9001)).toBe(OrderStatus.COMPLETED);
    // ……但「这批货没按正常流程送到」这个事实必须留下来
    expect(r.notDelivered.count).toBe(1);
    expect(r.notDelivered.byStatus[OrderStatus.CUT_OFF]).toBe(1);
    expect(r.notDelivered.orderNos).toEqual(['AB2026113000000001']);
    // 其中 1 单已被兜底收口
    expect(r.abnormalConfirmed).toBe(1);
  });

  it('交付即达（delivered）不算异常：异常面只算「没走完正常流程」的那些状态', async () => {
    const db = makeDb([row({ id: 9001, status: OrderStatus.DELIVERED })]);
    const { svc } = makeService(db);

    const r = await svc.autoConfirmByDate(PAST);

    expect(r.notDelivered.count).toBe(0);
    expect(r.notDelivered.byStatus).toEqual({});
    expect(r.confirmedCount).toBe(1);
    expect(r.abnormalConfirmed).toBe(0);
  });
});

/* ==================================================================== *
 * ③ 不可确认的状态：pending_pay / refund_applying / 未来单
 * ==================================================================== */

describe('autoConfirmByDate · 不在可确认集合内的单一律不动', () => {
  it('pending_pay（钱没付）⇒ 不确认，且计入异常快照', async () => {
    const db = makeDb([row({ id: 9001, status: OrderStatus.PENDING_PAY })]);
    const { svc } = makeService(db);

    const r = await svc.autoConfirmByDate(PAST);

    expect(db.statusOf(9001)).toBe(OrderStatus.PENDING_PAY);
    expect(r.confirmedCount).toBe(0);
    expect(r.commissionFen).toBe(0);
    expect(db.commissionRows).toHaveLength(0);
    // 异常快照照记，但**没有**被兜底收口
    expect(r.notDelivered.count).toBe(1);
    expect(r.notDelivered.byStatus[OrderStatus.PENDING_PAY]).toBe(1);
    expect(r.abnormalConfirmed).toBe(0);
  });

  it('refund_applying（退款流程中）⇒ 不确认、不计佣、也不进异常快照', async () => {
    const db = makeDb([row({ id: 9001, status: OrderStatus.REFUND_APPLYING })]);
    const { svc } = makeService(db);

    const r = await svc.autoConfirmByDate(PAST);

    expect(db.statusOf(9001)).toBe(OrderStatus.REFUND_APPLYING);
    expect(r.confirmedCount).toBe(0);
    expect(r.commissionFen).toBe(0);
    // 退款是用户主动发起的流程，不是履约事故 ⇒ 不算异常（见 NOT_DELIVERED_STATUSES 注释）
    expect(r.notDelivered.count).toBe(0);
  });

  it('交付日未到（mealDate > 今天）⇒ 不确认（时间闸，防提前拿佣金）', async () => {
    const db = makeDb([row({ id: 9001, status: OrderStatus.CUT_OFF, mealDate: FUTURE })]);
    const { svc } = makeService(db);

    const r = await svc.autoConfirmByDate(FUTURE);

    expect(db.statusOf(9001)).toBe(OrderStatus.CUT_OFF);
    expect(r.confirmedCount).toBe(0);
    expect(r.commissionFen).toBe(0);
    expect(db.commissionRows).toHaveLength(0);
  });
});

/* ==================================================================== *
 * ④ 孤儿单：收口但不计佣（用户口径「能确认、但不给钱」）
 * ==================================================================== */

describe('autoConfirmByDate · 无归属团长的单照常收口但不计佣', () => {
  it('team_leader_id 为 NULL ⇒ 推进 completed，佣金 0、不写佣金行', async () => {
    const db = makeDb([
      row({ id: 9001, orderNo: 'ORPHAN', teamLeaderId: null, status: OrderStatus.CUT_OFF }),
    ]);
    const { svc } = makeService(db);

    const r = await svc.autoConfirmByDate(PAST);

    // ① 收口不受影响（货送到了，事实照记）—— 改前这里直接 `continue`，订单永远不闭环
    expect(db.statusOf(9001)).toBe(OrderStatus.COMPLETED);
    expect(r.orphanConfirmed).toBe(1);
    // ② 钱一分不产生
    expect(r.commissionFen).toBe(0);
    expect(db.commissionRows).toHaveLength(0);
    // ③ 审计行仍要能看出「系统收口 + 无归属」
    const snap = db.audit[0].snapshot as Record<string, unknown>;
    expect(snap.trigger).toBe('auto_confirm_fallback');
    expect(snap.fromStatus).toBe(OrderStatus.CUT_OFF);
    expect(String(snap.reason)).toContain('无归属团长');
  });

  it('同一批里既有归属单又有孤儿单 ⇒ 只给归属那单计佣', async () => {
    const db = makeDb([
      row({ id: 9001, orderNo: 'OWN', teamLeaderId: 6, status: OrderStatus.CUT_OFF }),
      row({ id: 9002, orderNo: 'ORPHAN', teamLeaderId: null, status: OrderStatus.DELIVERED }),
    ]);
    const { svc } = makeService(db);

    const r = await svc.autoConfirmByDate(PAST);

    expect(db.statusOf(9001)).toBe(OrderStatus.COMPLETED);
    expect(db.statusOf(9002)).toBe(OrderStatus.COMPLETED);
    expect(r.confirmedCount).toBe(1); // 团长维度：只有归属单
    expect(r.orphanConfirmed).toBe(1);
    expect(db.commissionRows.map((c) => c.orderNo)).toEqual(['OWN']);
    expect(r.commissionFen).toBe(258);
  });

  it('团长档案已不存在（team_leader_id 指向已删的团长）⇒ 归入无归属处理：收口不计佣', async () => {
    const db = makeDb([row({ id: 9001, teamLeaderId: 999, status: OrderStatus.DELIVERED })]);
    const { svc } = makeService(db);

    const r = await svc.autoConfirmByDate(PAST);

    expect(db.statusOf(9001)).toBe(OrderStatus.COMPLETED);
    expect(r.orphanConfirmed).toBe(1);
    expect(r.commissionFen).toBe(0);
    expect(db.commissionRows).toHaveLength(0);
  });
});

/* ==================================================================== *
 * ⑤ 幂等：重跑不重复确认、不重复计佣
 * ==================================================================== */

describe('autoConfirmByDate · 重复跑批幂等', () => {
  it('同一日出餐单连跑两次 ⇒ 第二次确认 0 单、计佣 0 元、不写第二条佣金行', async () => {
    const db = makeDb([row({ id: 9001, status: OrderStatus.CUT_OFF })]);
    const { svc } = makeService(db);

    const first = await svc.autoConfirmByDate(PAST);
    expect(first.confirmedCount).toBe(1);
    expect(db.commissionRows).toHaveLength(1);

    const second = await svc.autoConfirmByDate(PAST);
    expect(second.confirmedCount).toBe(0);
    expect(second.commissionFen).toBe(0);
    expect(second.abnormalConfirmed).toBe(0);
    expect(db.commissionRows).toHaveLength(1); // 没多写一条
    expect(db.statusOf(9001)).toBe(OrderStatus.COMPLETED);
  });
});

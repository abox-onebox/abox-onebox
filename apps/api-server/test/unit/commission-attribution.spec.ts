import { Logger } from '@nestjs/common';

import { isOrderAttributedTo } from '../../src/common/utils/leader-scope';
import { CommissionService } from '../../src/modules/finance/commission.service';
import { LeaderOrderService } from '../../src/modules/order/leader-order.service';
import { LeaderStatus, OrderStatus } from '@abox/shared-types';

/**
 * 未归属本团长的订单不计佣（2026-12-03 用户口径：**严格不计佣**）—— **接入级**单测
 *
 * ## 缺陷原样
 * `LeaderOrderService.applyScope` 把「`team_leader_id IS NULL` 且同楼」的订单划进
 * 本楼团长的可见范围（他要负责送到工位）。他点「一键分发」确认这些单时，
 * `confirmPickup` 把**全部**真正推进成功的行交给 `accrueForOrders` ⇒ **孤儿单照发佣金**。
 * 而自动兜底（`order.service.ts` 的 `auto-confirm`）把 `team_leader_id = NULL` 归入
 * `orphans`、**不计佣**。⇒ 同一张孤儿单：**手动确认发钱、自动确认不发**。
 *
 * ## 为什么断言打在 `accrueForOrders` 出参 + `manager.save`
 * 只测 `isOrderAttributedTo` 纯函数只能证明「判据算得对」，不能证明**它被接进了计佣链路**
 * —— 本项目已经栽过同型坑（自购判据写好、调用点漏了，单测全绿而生产在发钱）。
 * 故本文件的判据层断言（describe ①）与链路层断言（describe ②）**都要有**。
 *
 * ## 反向自证（已实测，见交付说明）
 * 删掉 `commission.service.ts` 里那条
 * `if (!isOrderAttributedTo(order.teamLeaderId, selfLeaderId)) { unattributedSkipped += 1; continue; }`
 * ⇒ 本文件红 5 条。具体红哪条、实际输出贴在哪，见交付回传，不在注释里裸写「已验证」。
 */

/** 团长 #6（用户 #1111），费率 10%，服务 3 号楼 */
const LEADER = {
  id: 6,
  userId: 1111,
  buildingId: 3,
  commissionRate: '0.10',
  level: 2,
  totalOrders: 0,
  /** ⭐ 2026-12-03 补：在职 + 未解锁自购返点（见 `commission-self-purchase.spec.ts` 同处注释） */
  status: LeaderStatus.ACTIVE,
  selfUnlockedAt: null,
} as never;

/** 一单 ¥25.80 × 1 份 */
function makeOrder(over: Record<string, unknown> = {}): never {
  return {
    id: 9001,
    orderNo: 'AB2026113000000001',
    userId: 2002,
    /** 默认：**归属团长 #6** */
    teamLeaderId: 6,
    buildingId: 3,
    status: OrderStatus.DELIVERED,
    totalAmount: '25.80',
    quantity: 1,
    mealDate: '2026-11-30',
    ...over,
  } as never;
}

/**
 * 最小 `EntityManager` 桩
 *
 * ⚠️ `createQueryBuilder` 同时承担两件事：**事实累加**（`total_orders`）与
 * **订单收口**（`update ab_order set status`）。describe ② 要区分这两种用途，
 * 故把每次 `set` 的入参记在 `updates` 里供断言，不要只看有没有被调用过。
 */
function makeManager(seedStatusLog: Array<{ changedAt: Date; toStatus: number }> = []) {
  const saved: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  const manager = {
    findOne: jest.fn(async () => null), // 幂等查：一律当「尚未计佣」
    /**
     * ⭐ 2026-12-03：计佣判据改为「按**交付时刻**判在职」后，`accrueForOrders` 会先读
     * 状态轴（`loadLeaderStatusTimeline` → `manager.find`）。不实现它会直接抛
     * `manager.find is not a function`（响亮失败，不会静默退回）。
     * 默认空轴 = 无留痕 ⇒ 判据退回当下在职态。
     */
    find: jest.fn(async () =>
      seedStatusLog
        .slice()
        .sort((a, b) => a.changedAt.getTime() - b.changedAt.getTime())
        .map((r) => ({ ...r })),
    ),
    create: jest.fn((_cls: unknown, v: Record<string, unknown>) => v),
    save: jest.fn(async (e: Record<string, unknown>) => {
      saved.push(e);
      return e;
    }),
    createQueryBuilder: jest.fn(() => ({
      update: () => ({
        set: (v: Record<string, unknown>) => {
          updates.push(v);
          const execute = async () => ({ affected: 1 });
          // 两个调用方链长不同：订单收口是 `.set().where().andWhere().execute()`，
          // 事实累加（`total_orders`）是 `.set().where().execute()`。两种都要能走到 execute。
          return { where: () => ({ execute, andWhere: () => ({ execute }) }) };
        },
      }),
    })),
  };
  return { manager, saved, updates };
}

function makeCommissionService(): CommissionService {
  // `accrueForOrders` 不碰 dataSource / 各 repo / 其它服务（全走传入的 manager）
  return new CommissionService(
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
}

beforeAll(() => {
  // 跳过留痕会打日志，测试里不需要噪音
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  // 「订单缺 completed_at」的探针会打 error（本文件多数 fixture 不造交付时刻，属噪声）
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});

/* ==================================================================== *
 * ① 判据层：纯函数
 * ==================================================================== */

describe('isOrderAttributedTo（佣金归属判据）', () => {
  it('归属本团长 ⇒ true（唯一会发佣金的情形）', () => {
    expect(isOrderAttributedTo(6, 6)).toBe(true);
  });

  it('孤儿单 teamLeaderId = null ⇒ false（Number(null)===0 不得当成本团长）', () => {
    expect(isOrderAttributedTo(null, 6)).toBe(false);
    expect(isOrderAttributedTo(undefined, 6)).toBe(false);
  });

  it('归属别的团长 ⇒ false（跨团长脏数据，不许把钱算到经手人头上）', () => {
    expect(isOrderAttributedTo(7, 6)).toBe(false);
  });

  it('DAO 读回字符串也按数值比（bigint 驱动的现实）', () => {
    expect(isOrderAttributedTo('6' as unknown as number, 6)).toBe(true);
    expect(isOrderAttributedTo('7' as unknown as number, 6)).toBe(false);
  });

  it('两侧缺值一律 false（不许把「0 与 0」误判成归属正确）', () => {
    expect(isOrderAttributedTo(null, null)).toBe(false);
    expect(isOrderAttributedTo(0, 0)).toBe(false);
  });
});

/* ==================================================================== *
 * ② 链路层：accrueForOrders 的出参 + 副作用
 * ==================================================================== */

describe('accrueForOrders · 未归属本团长不计佣', () => {
  let svc: CommissionService;

  beforeEach(() => {
    svc = makeCommissionService();
  });

  it('归属我 ⇒ 照常计佣（证明跳过判据不是把所有单都跳过）', async () => {
    const { manager, saved } = makeManager();

    const r = await svc.accrueForOrders(
      LEADER,
      [makeOrder({ teamLeaderId: 6 })],
      'FLEX_MANUAL',
      manager as never,
    );

    expect(r.count).toBe(1);
    expect(r.unattributedSkipped).toBe(0);
    expect(r.amountFen).toBe(258); // ¥25.80 × 10% = ¥2.58
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ teamLeaderId: 6, status: 'pending', amount: '2.58' });
  });

  it('归属 NULL（孤儿单）⇒ 一分佣金都不产生，且报出 unattributedSkipped=1', async () => {
    const { manager, saved } = makeManager();

    const r = await svc.accrueForOrders(
      LEADER,
      [makeOrder({ teamLeaderId: null })],
      'FLEX_MANUAL',
      manager as never,
    );

    expect(r.count).toBe(0);
    expect(r.unattributedSkipped).toBe(1);
    expect(r.amountFen).toBe(0);
    expect(r.orderNos).toEqual([]);
    expect(saved).toHaveLength(0);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('归属别的团长 ⇒ 不计佣（钱只给归属人，不给经手人）', async () => {
    const { manager, saved } = makeManager();

    const r = await svc.accrueForOrders(
      LEADER,
      [makeOrder({ teamLeaderId: 7 })],
      'FLEX_MANUAL',
      manager as never,
    );

    expect(r.count).toBe(0);
    expect(r.unattributedSkipped).toBe(1);
    expect(saved).toHaveLength(0);
  });

  it('自购与「非归属」是两回事：各自计数，不互相吞并', async () => {
    const { manager, saved } = makeManager();

    const r = await svc.accrueForOrders(
      LEADER,
      [
        makeOrder({ id: 9001, orderNo: 'SELF', userId: 1111, teamLeaderId: 6 }), // 自购
        makeOrder({ id: 9002, orderNo: 'ORPHAN', userId: 2002, teamLeaderId: null }), // 孤儿
        makeOrder({ id: 9003, orderNo: 'NORMAL', userId: 2003, teamLeaderId: 6 }), // 正常
      ],
      'FLEX_MANUAL',
      manager as never,
    );

    expect(r.count).toBe(1);
    expect(r.selfSkipped).toBe(1);
    expect(r.unattributedSkipped).toBe(1);
    expect(r.orderNos).toEqual(['NORMAL']);
    expect(saved.map((x) => x.orderNo)).toEqual(['NORMAL']);
  });

  it('全是孤儿单 ⇒ 连「事实」都不累加（total_orders 不该被孤儿单刷）', async () => {
    const { manager, updates } = makeManager();

    const r = await svc.accrueForOrders(
      LEADER,
      [makeOrder({ id: 9001, teamLeaderId: null }), makeOrder({ id: 9002, teamLeaderId: 7 })],
      'FLEX_MANUAL',
      manager as never,
    );

    expect(r.count).toBe(0);
    expect(r.unattributedSkipped).toBe(2);
    // 只剩「事实累加」一种写操作可能动 QB；count === 0 时它也不许被触发
    expect(updates).toHaveLength(0);
  });
});

/* ==================================================================== *
 * ③ 链路层：L9 confirmPickup —— 孤儿单**照常收口**，只是不发钱
 * ==================================================================== */

describe('L9 confirmPickup · 孤儿单照常收口但不计佣', () => {
  /**
   * 真实 `LeaderOrderService` + **真实** `CommissionService`（守卫是生产那行代码），
   * 只把 DB 打桩 —— 这样测的就是「两个服务的接缝」，不是任一侧的替身。
   */
  function makeLeaderOrderService(orders: never[], manager: ReturnType<typeof makeManager>) {
    const pickupQb = {
      where: () => pickupQb,
      andWhere: () => pickupQb,
      orWhere: () => pickupQb,
      getMany: async () => orders,
      getCount: async () => 0,
    };
    const orderRepo = { createQueryBuilder: jest.fn(() => pickupQb) };
    const dataSource = {
      transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => cb(manager.manager)),
    };
    const promotion = { audit: jest.fn(async () => null) };

    const svc = new LeaderOrderService(
      dataSource as never, // dataSource
      orderRepo as never, // orderRepo
      {} as never, // userRepo（confirmPickup 不碰）
      {} as never, // deliveryRepo
      {} as never, // opLogRepo
      makeCommissionService(), // commissionService —— 用真的
      promotion as never, // promotionService
    );
    return { svc, dataSource, orderRepo, promotion };
  }

  it('孤儿单：状态推进 completed（收口照常），但佣金 0、不写佣金行', async () => {
    const orphan = makeOrder({ id: 9001, orderNo: 'ORPHAN', teamLeaderId: null });
    const { manager, saved, updates } = makeManager();
    const { svc } = makeLeaderOrderService([orphan], { manager, saved, updates });

    const r = await svc.confirmPickup(LEADER, {} as never);

    // ① 收口不受影响：订单照样被推进为 completed（货已送到，事实照记）
    const completions = updates.filter((u) => u.status === OrderStatus.COMPLETED);
    expect(completions).toHaveLength(1);
    expect(r.confirmedCount).toBe(1);

    // ② 钱：一分不产生
    expect(r.commissionFen).toBe(0);
    expect(r.orderNos).toEqual([]);
    expect(saved).toHaveLength(0);

    // ③ 事实也不许被孤儿单刷（`total_orders` 只在真写出佣金行时动）
    expect(updates.filter((u) => 'totalOrders' in u)).toHaveLength(0);
  });

  it('同一批里既有归属单又有孤儿单 ⇒ 只给归属那单计佣，总量不被孤儿单摊薄', async () => {
    const own = makeOrder({ id: 9001, orderNo: 'OWN', teamLeaderId: 6 });
    const orphan = makeOrder({ id: 9002, orderNo: 'ORPHAN', teamLeaderId: null });
    const { manager, saved, updates } = makeManager();
    const { svc } = makeLeaderOrderService([own, orphan], { manager, saved, updates });

    const r = await svc.confirmPickup(LEADER, {} as never);

    // 两单都收口（各一次条件更新）
    expect(updates.filter((u) => u.status === OrderStatus.COMPLETED)).toHaveLength(2);
    expect(r.confirmedCount).toBe(2);

    // 但只有归属单产生佣金
    expect(r.commissionFen).toBe(258);
    expect(saved.map((x) => x.orderNo)).toEqual(['OWN']);
  });

  it('⭐ L9 一键分发必须**回写 completed_at**：那一刻明确停职 ⇒ **不发**（漏回写会放行成多发）', async () => {
    /**
     * ⭐⭐ **这条钉的是本批头号坑**（`leader-order.service.ts` 的 `stampCompletedAt`）
     *
     * `confirmPickup` 用 `update` QB 直写 SQL 把订单推进为 `completed`，随后把
     * **内存旧实体**交给自己调的 `accrueForOrders`。不回写 `o.completedAt` 的话，
     * 判据拿到 `undefined` ⇒ 返回 `null`（无留痕）⇒ 他人单**按旧口径放行** ⇒
     * **多发**一笔佣金，且不报错。删除 `stampCompletedAt(o, now)` 那行，本条立刻转红。
     *
     * ⚠️ 样本形状（二次修正后重建，别改回去）：留痕 11-01 在职 + **一小时前停职**，
     *    而 `leader.status = ACTIVE`（数据库恢复过、恢复那一行漏写 —— 存量真实形状）。
     *    两条路结论相反：有回写 ⇒ 那一刻明确停职 ⇒ 拦；无回写 ⇒ 无留痕 ⇒ 放行。
     * ⛔ 不要把停职时刻放到「明天」：那种样本下「那一刻在职」与「无留痕放行」同结论，
     *    漏回写照样全绿 —— 用例看着守头号坑，实际什么都没守（本文件踩过）。
     */
    const restoredLeader = {
      ...(LEADER as unknown as Record<string, unknown>),
      status: LeaderStatus.ACTIVE,
    } as never;
    const { manager, saved, updates } = makeManager([
      // 先有一行「在职」（真实链路由 D20 任命 / L17 申请写入），后面那行停职**没有恢复行**
      { changedAt: new Date('2026-11-01T00:00:00.000+08:00'), toStatus: LeaderStatus.ACTIVE },
      // 相对当前时刻造：保证「本次收口」落在停职区间内，不依赖测试跑在哪一天
      { changedAt: new Date(Date.now() - 3_600_000), toStatus: LeaderStatus.SUSPENDED },
    ]);
    const { svc } = makeLeaderOrderService([makeOrder({ teamLeaderId: 6 })], {
      manager,
      saved,
      updates,
    });

    const r = await svc.confirmPickup(restoredLeader, {} as never);

    // 收口照常（货已送到），但钱不发
    expect(updates.filter((u) => u.status === OrderStatus.COMPLETED)).toHaveLength(1);
    expect(r.confirmedCount).toBe(1);
    expect(r.commissionFen).toBe(0);
    expect(saved).toHaveLength(0);
  });
});

import { Logger } from '@nestjs/common';
import { LeaderStatus } from '@abox/shared-types';

import { CommissionService } from '../../src/modules/finance/commission.service';

/**
 * 团长自购不计佣（2026-11-29 用户口径）—— **接入级**单测
 *
 * ## 为什么不能只测 `isSelfPurchase` 纯函数
 * 纯函数只证明「判据算得对」，不证明**它真的被接进了计佣链路**。
 * 本项目已经踩过同型坑：判据写好了、调用点漏了，单测照样全绿，
 * 而生产在给团长发 8~12% 的自购佣金 —— 等于永久折扣；更糟的是晋级按月单数算
 * （`promotion.audit` 读 `ab_commission`），自购能把等级刷上去，费率再从 8% 升到 12%。
 *
 * 所以本文件断言到 `accrueForOrders` 的**出参**（`count` / `selfSkipped` / `amountFen`）
 * 与**副作用**（`manager.save` 是否真的被调用、`total_orders` 有没有被刷）。
 *
 * ## 反向自证（已实测）
 * 去掉 `commission.service.ts` 里那条
 * `if (isSelfPurchase(order.userId, selfUserId)) { selfSkipped += 1; continue; }`
 * ⇒ 本文件恰好红 3 条：自购单被计佣、混合场景 `count` 从 1 变 2、
 *   `count === 0` 时不该动的「事实累加」被触发。
 */

/** 团长 #6（用户 #1111），费率 10% */
const LEADER = {
  id: 6,
  userId: 1111,
  commissionRate: '0.10',
  level: 2,
  totalOrders: 0,
  /**
   * ⭐ 2026-12-03 补：**在职**（`status = 1`）
   *
   * `accrueForOrders` 新增「停职者不享自购返点」闸门（自购分支内的第一道）后，缺这个字段的
   * fixture 会被判成「非在职」⇒ 自购单全批走 `inactiveSelfSkipped`（钱不记），
   * 本文件测的就不再是自购判据。⚠️ 该闸门**只压自购**，他人单不受影响。
   * 真实团长档案这一列是 `NOT NULL DEFAULT 1`，fixture 缺它本来就不真实。
   */
  status: LeaderStatus.ACTIVE,
  /** 未解锁自购返点（默认口径）—— 见 `self-unlock-commission.spec.ts` 的解锁场景 */
  selfUnlockedAt: null,
} as never;

/** 一单 ¥25.80 × 1 份 */
function makeOrder(over: Record<string, unknown> = {}): never {
  return {
    id: 9001,
    orderNo: 'AB2026112900000001',
    userId: 2002,
    /**
     * ⭐ 2026-12-03 补：**归属本团长**（`LEADER.id = 6`）
     *
     * 此前 fixture 没有这个字段。`accrueForOrders` 新增「未归属不计佣」守卫后，
     * 缺 `teamLeaderId` 的订单会被当成孤儿单跳过 —— 本文件测的是**自购**，
     * 必须让归属这道守卫放行，否则测的就不是自购那条判据了。
     */
    teamLeaderId: 6,
    totalAmount: '25.80',
    quantity: 1,
    mealDate: '2026-11-30',
    ...over,
  } as never;
}

/**
 * 最小 `EntityManager` 桩
 *
 * ⚠️ 只实现 `accrueForOrders` 真正碰到的四个方法。`createQueryBuilder` 是**事实累加**
 * 用的（`total_orders` / `last_order_at`），必须能观测到它有没有被调用 ——
 * 「自购单连事实都不该记」是这条口径的一部分。
 */
function makeManager() {
  const saved: Array<Record<string, unknown>> = [];
  const qbExecute = jest.fn(async () => ({ affected: 1 }));
  const manager = {
    findOne: jest.fn(async () => null), // 幂等查：一律当「尚未计佣」
    /**
     * ⭐ 2026-12-03：`accrueForOrders` 新增「按**交付时刻**判在职」后要读状态轴
     * （`loadLeaderStatusTimeline` → `manager.find`）。本文件测的是自购/归属判据，
     * 与状态留痕无关 ⇒ 一律返回空轴 ⇒ 判据退回**当下**在职态（fixture 是 ACTIVE）。
     * ⚠️ 不实现它会直接抛 `manager.find is not a function`，而不是「静默退回」。
     */
    find: jest.fn(async () => []),
    create: jest.fn((_cls: unknown, v: Record<string, unknown>) => v),
    save: jest.fn(async (e: Record<string, unknown>) => {
      saved.push(e);
      return e;
    }),
    createQueryBuilder: jest.fn(() => ({
      update: () => ({
        set: () => ({
          where: () => ({ execute: qbExecute }),
        }),
      }),
    })),
  };
  return { manager, saved, qbExecute };
}

function makeService(): CommissionService {
  // 只测 `accrueForOrders`：它不碰 dataSource / 各 repo / 其它服务（全走传入的 manager）
  return new CommissionService(
    {} as never, // dataSource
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

describe('accrueForOrders · 团长自购不计佣', () => {
  let svc: CommissionService;

  beforeAll(() => {
    // 自购跳过会打一条 log，测试里不需要噪音
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    // 「订单缺 completed_at」的探针会打 error（fixture 不造交付时刻，属噪声）
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  beforeEach(() => {
    svc = makeService();
  });

  it('团长给自己下单 ⇒ 计佣 0，不写佣金行，且明确报出 selfSkipped=1', async () => {
    const { manager, saved } = makeManager();

    const r = await svc.accrueForOrders(
      LEADER,
      [makeOrder({ userId: 1111 })],
      'FLEX_MANUAL',
      manager as never,
    );

    expect(r.count).toBe(0);
    expect(r.selfSkipped).toBe(1);
    expect(r.amountFen).toBe(0);
    expect(saved).toHaveLength(0);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('团长的单被别人买 ⇒ 照常计佣（证明跳过判据只针对本人，不是把所有单都跳过）', async () => {
    const { manager, saved } = makeManager();

    const r = await svc.accrueForOrders(
      LEADER,
      [makeOrder({ userId: 2002 })],
      'FLEX_MANUAL',
      manager as never,
    );

    expect(r.count).toBe(1);
    expect(r.selfSkipped).toBe(0);
    expect(r.amountFen).toBe(258); // ¥25.80 × 10% = ¥2.58
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      teamLeaderId: 6,
      rate: '0.10',
      status: 'pending',
      amount: '2.58',
    });
  });

  it('自购与正常单混在一起 ⇒ 只计非自购那单，钱不被自购摊薄', async () => {
    const { manager, saved } = makeManager();

    const r = await svc.accrueForOrders(
      LEADER,
      [
        makeOrder({ id: 9001, orderNo: 'SELF', userId: 1111 }),
        makeOrder({ id: 9002, orderNo: 'NORMAL', userId: 2002 }),
      ],
      'FLEX_MANUAL',
      manager as never,
    );

    expect(r.count).toBe(1);
    expect(r.selfSkipped).toBe(1);
    expect(r.orderNos).toEqual(['NORMAL']);
    expect(saved.map((x) => x.orderNo)).toEqual(['NORMAL']);
  });

  it('全是自购 ⇒ 连「事实」都不累加（total_orders 不该被自购刷）', async () => {
    const { manager, qbExecute } = makeManager();

    const r = await svc.accrueForOrders(
      LEADER,
      [makeOrder({ id: 9001, userId: 1111 }), makeOrder({ id: 9002, userId: 1111 })],
      'FLEX_MANUAL',
      manager as never,
    );

    expect(r.count).toBe(0);
    expect(r.selfSkipped).toBe(2);
    expect(qbExecute).not.toHaveBeenCalled();
  });

  it('脏数据守卫：订单与团长都取不到 userId 时，不许把「0 === 0」误判成自购', async () => {
    // Number(null) === 0 —— 不加 `!orderUserId || !leaderUserId` 守卫时，
    // 两条缺用户的行会被判成「团长自购」并静默吞掉佣金（真实资金损失，且没有任何报错）。
    const { manager, saved } = makeManager();
    const leaderNoUser = { ...(LEADER as Record<string, unknown>), userId: null } as never;

    const r = await svc.accrueForOrders(
      leaderNoUser,
      [makeOrder({ userId: null })],
      'FLEX_MANUAL',
      manager as never,
    );

    expect(r.selfSkipped).toBe(0);
    expect(r.count).toBe(1);
    expect(saved).toHaveLength(1);
  });
});

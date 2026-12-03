import { Logger } from '@nestjs/common';

import { LeaderStatus, OrderStatus } from '@abox/shared-types';

import { ErrorCode } from '../../src/common/constants/error-code';
import { BizException } from '../../src/common/exceptions/biz.exception';
import { OrderService } from '../../src/modules/order/order.service';

/**
 * 下单**强制二选一**：没选团长就不许下单，除非下单人本人在职团长（2026-12-03 用户拍板）
 *
 * ## 为什么这条必须有单测（不是「加个 if 而已」）
 *
 * 判据的表面版本可以是任何样子，而**四种错法都能过 code review**：
 *   ① 只判 `!leader` 就抛 —— 团长本人从此**永远下不了单**（他不能跟随自己，必然为 null）；
 *   ② 自团长例外不判在职 —— **停职团长**还能下单，出了问题同样没人负责；
 *   ③ 文案不分人 —— 从没选过团长的人看到「你之前的团长已停职」，去翻一个不存在的历史；
 *   ④ 顺手复用 `30007` —— 端上与日志从此分不清「码坏了」和「这人没选人」。
 * ①②③④ 各有一条用例钉住，删错一行就转红（变异实测数据见交付回传）。
 *
 * ## 怎么做的（真实 `OrderService.create`，不是把判据抽出来测）
 *
 * 判据住在 `create()` 的第 ⑤·2 步，故这里**跑真方法**：mock 掉仓储与配置，
 * 让流程真的走到 ⑤·2，并对「抛了什么码 / 带什么 `data.action` / 订单落库的
 * `teamLeaderId` 是什么」做断言。把判据抽成纯函数再测，测的就只是那段纯函数 ——
 * 而真正会漂移的是「create 里到底有没有调用它」。
 *
 * ⚠️ `isOrderable`（① 截单窗口）被 mock 成恒真：它**不是本文件的被测对象**，
 *    且它读真实时钟（一天只有约 10 小时窗口，否则套件会随运行时刻变红）。
 *    它自己的判据在 `orderability*.spec.ts` 里，覆盖完整。
 */

/* ------------------------------------------------------------------ *
 * 时钟 / 截单窗口：只放行「窗口内」，其余不谈（见文件头注）
 * ------------------------------------------------------------------ */
jest.mock('../../src/common/utils/time', () => {
  const actual = jest.requireActual('../../src/common/utils/time');
  return { ...actual, isOrderable: () => true };
});

/** 团长 #6（用户 #1111，楼 4，在职）—— 与 visibility 套件同一组数字，便于交叉核对 */
const LEADER_ACTIVE = {
  id: 6,
  userId: 1111,
  buildingId: 4,
  realName: '大路',
  status: LeaderStatus.ACTIVE,
};

/** 团长 #7（用户 1112，楼 4，**已停职**） */
const LEADER_INACTIVE = {
  id: 7,
  userId: 1112,
  buildingId: 4,
  realName: '老张',
  status: LeaderStatus.SUSPENDED,
};

const MEAL_DATE = '2026-12-04';
const BUILDING = { id: 4, name: '望京 SOHO', buildingGroupId: 7 };
const ASSIGNMENT = { id: 99, setMealId: 5, status: 'active' };

/** 下单人 */
interface UserRow {
  id: number;
  buildingId: number | null;
  teamLeaderId: number | null;
  recipientName?: string | null;
  workstation?: string | null;
}

interface Harness {
  svc: OrderService;
  /** 落库的订单（事务里 `save` 收到的那一份） */
  saved: Array<Record<string, unknown>>;
  /** 被查过的团长条件（用来证明「自团长例外」真的按 userId 查了） */
  leaderLookups: Array<Record<string, unknown>>;
}

/**
 * 造一个能真的走完 `create()` 的服务
 *
 * 只实现 `create()` 实际碰到的调用；其余 11 个构造参数与整条支付/券/余额链路
 * 都是占位（本单用余额 0 / 无券 / 实付非 0，故不进那些分支）。
 */
function makeService(
  user: UserRow,
  leaders: Array<Record<string, unknown>>,
  over: {
    assignment?: Record<string, unknown> | null;
    availability?: Record<string, unknown>;
  } = {},
): Harness {
  const saved: Array<Record<string, unknown>> = [];
  const leaderLookups: Array<Record<string, unknown>> = [];

  const userRepo = { findOne: jest.fn(async () => user) };

  /**
   * 团长仓储：**同时**服务两处不同查询
   *   · `resolveLeader` 的 `where: { id }`（用户绑定的那位）
   *   · ⑤·2 的 `where: { userId }`（下单人本人是不是团长）
   * ⚠️ 若实现把这两处写反（拿 leader.id 去比 userId），下面的用例 4 / 5 会红。
   */
  const leaderRepo = {
    findOne: jest.fn(async (opt: { where: Record<string, unknown> }) => {
      const where = opt?.where ?? {};
      leaderLookups.push(where);
      if (where.id !== undefined) {
        return leaders.find((l) => Number(l.id) === Number(where.id)) ?? null;
      }
      if (where.userId !== undefined) {
        return leaders.find((l) => Number(l.userId) === Number(where.userId)) ?? null;
      }
      return null;
    }),
  };

  /** 邀请码解析：码无效/停职/跨楼一律抛 30007（与本批无关，保持原样） */
  const leaderLookup = {
    requireActiveByCode: jest.fn(async (code: string) => {
      if (code === 'LDR0001') return LEADER_ACTIVE;
      throw new BizException(ErrorCode.LEADER_NOT_FOUND, '邀请码无效或团长已停用');
    }),
  };

  const buildingRepo = { findOne: jest.fn(async () => BUILDING) };
  const assignmentRepo = {
    findOne: jest.fn(async () =>
      over.assignment === null ? null : (over.assignment ?? ASSIGNMENT),
    ),
  };

  const manager = {
    getRepository: jest.fn(() => ({
      create: (v: Record<string, unknown>) => ({ ...v }),
      save: async (e: Record<string, unknown>) => {
        saved.push(e);
        // `create()` 之后会用 `order.createdAt` 算支付过期时刻
        return { ...e, createdAt: new Date('2026-12-03T10:00:00+08:00') };
      },
      update: async () => ({ affected: 1 }),
    })),
  };
  const dataSource = {
    transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => cb(manager)),
  };

  const bizConfig = {
    cutoffWindowMinutes: async () => 10,
    maxQuantity: async () => 5,
    unitPriceYuan: async () => 25.8,
    payTimeoutMinutes: async () => 30,
    blindBoxItems: async () => [],
  };

  const availability = {
    forBuilding: async () => over.availability ?? { canOrder: true, reason: null },
  };

  const svc = new OrderService(
    {} as never, // orderRepo
    {} as never, // paymentLogRepo
    {} as never, // refundRepo
    {} as never, // balanceRepo
    userRepo as never, // userRepo
    buildingRepo as never, // buildingRepo
    leaderRepo as never, // leaderRepo
    assignmentRepo as never, // assignmentRepo
    {} as never, // setMealItemRepo
    {} as never, // itemRepo
    {} as never, // supplierRepo
    dataSource as never, // dataSource
    bizConfig as never, // bizConfig
    leaderLookup as never, // leaderLookup
    {} as never, // wxPay
    {} as never, // commission
    {} as never, // promotion
    {} as never, // refundService
    {} as never, // ratingService
    {} as never, // payee
    {} as never, // couponService
    availability as never, // availability
  );

  return { svc, saved, leaderLookups };
}

const DTO = { mealDate: MEAL_DATE, quantity: 1, recipientName: '张三', workstation: '8F-02' };

/** 断言抛的是 `30026` 且带指定的 `data.action` 与文案特征 */
async function expectLeaderRequired(
  p: Promise<unknown>,
  action: 'select_leader' | 'leader_inactive',
  msgPattern: RegExp,
): Promise<void> {
  await expect(p).rejects.toBeInstanceOf(BizException);
  const err = await p.then(
    () => {
      throw new Error('本单必须被拦下');
    },
    (e: BizException) => e,
  );
  expect(err.code).toBe(ErrorCode.LEADER_REQUIRED);
  expect(err.code).toBe(30026);
  expect(err.payload).toEqual({ action });
  expect(err.message).toMatch(msgPattern);
}

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

/* ==================================================================== *
 * ① 普通用户、从没选团长 ⇒ 30026 / select_leader
 * ==================================================================== */
describe('① 没选团长 ⇒ 拦下（30026 · select_leader）', () => {
  it('从没选过（teamLeaderId = null）⇒ 抛 30026，引导「去选团长或自己成为团长」', async () => {
    const { svc, saved } = makeService({ id: 2002, buildingId: 4, teamLeaderId: null }, [
      LEADER_ACTIVE,
    ]);

    await expectLeaderRequired(
      svc.create(2002, { ...DTO }),
      'select_leader',
      /请先选择你认识的团长，或自己申请成为团长后再下单/,
    );
    // 拦在落库之前：一张单都不许写进去
    expect(saved).toHaveLength(0);
  });
});

/* ==================================================================== *
 * ② 普通用户、绑定在职团长 ⇒ 正常下单，归属 = 该团长
 * ==================================================================== */
describe('② 绑定了在职团长 ⇒ 正常下单', () => {
  it('订单 teamLeaderId = 该团长（这一步同时证明 ⑤·2 没有误伤正常路径）', async () => {
    const { svc, saved } = makeService({ id: 2002, buildingId: 4, teamLeaderId: 6 }, [
      LEADER_ACTIVE,
    ]);

    const r = await svc.create(2002, { ...DTO });

    expect(r.orderNo).toMatch(/^AB/);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      userId: 2002,
      teamLeaderId: 6,
      status: OrderStatus.PENDING_PAY,
    });
    expect(r.payAmountFen).toBe(2580);
  });
});

/* ==================================================================== *
 * ③ 绑定的团长已停职 ⇒ 30026 / leader_inactive（文案是「重新选择」）
 * ==================================================================== */
describe('③ 绑定的团长已停职 ⇒ 拦下（30026 · leader_inactive）', () => {
  it('文案说「之前选择的团长已不再服务本楼」而不是「请先选择」', async () => {
    const { svc, saved } = makeService({ id: 2002, buildingId: 4, teamLeaderId: 7 }, [
      LEADER_INACTIVE,
    ]);

    await expectLeaderRequired(
      svc.create(2002, { ...DTO }),
      'leader_inactive',
      /你之前选择的团长已不再服务本楼，请重新选择团长或自己成为团长/,
    );
    expect(saved).toHaveLength(0);
  });
});

/* ==================================================================== *
 * ④ 下单人本人就是在职团长 ⇒ **不抛错**，订单 teamLeaderId = null（自购）
 * ==================================================================== */
describe('④ 下单人本人是在职团长 ⇒ 放行（自购，订单落 NULL）', () => {
  it('不抛 30026，订单 teamLeaderId 为 null', async () => {
    // 用户 1111 就是团长 #6（在职）；他不能跟随自己 ⇒ teamLeaderId 必然为 null
    const { svc, saved, leaderLookups } = makeService(
      { id: 1111, buildingId: 4, teamLeaderId: null },
      [LEADER_ACTIVE],
    );

    const r = await svc.create(1111, { ...DTO });

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ userId: 1111, teamLeaderId: null });
    expect(r.payAmountFen).toBe(2580);
    // 证明例外走的是「按 user_id 找下单人本人的团长档案」，而不是按 leader.id 瞎猜
    expect(leaderLookups).toContainEqual({ userId: 1111 });
  });
});

/* ==================================================================== *
 * ⑤ 下单人本人是**停职**团长 ⇒ 也要拦（在职才有自购资格）
 * ==================================================================== */
describe('⑤ 下单人本人是停职团长 ⇒ 拦下（30026）', () => {
  it('停职 ⇒ 没有「自购」待遇，按从没选团长处理（select_leader）', async () => {
    const { svc, saved } = makeService({ id: 1112, buildingId: 4, teamLeaderId: null }, [
      LEADER_INACTIVE,
      LEADER_ACTIVE,
    ]);

    await expectLeaderRequired(
      svc.create(1112, { ...DTO }),
      'select_leader',
      /请先选择你认识的团长/,
    );
    expect(saved).toHaveLength(0);
  });
});

/* ==================================================================== *
 * ⑥ 传了无效 leaderCode ⇒ 仍走原 30007（两个码不能混）
 * ==================================================================== */
describe('⑥ 无效邀请码 ⇒ 原 30007（不能被 30026 吞掉）', () => {
  it('码无效 ⇒ 30007 LEADER_NOT_FOUND，且带的是码的文案（不是选人的文案）', async () => {
    const { svc, saved } = makeService({ id: 2002, buildingId: 4, teamLeaderId: null }, [
      LEADER_ACTIVE,
    ]);

    await expect(svc.create(2002, { ...DTO, leaderCode: 'NOT-A-CODE' })).rejects.toMatchObject({
      code: ErrorCode.LEADER_NOT_FOUND,
      message: '邀请码无效或团长已停用',
    });
    expect(saved).toHaveLength(0);
  });

  it('两个码是**两个数**（30007 ≠ 30026）—— 端上据此分派不同引导', () => {
    expect(ErrorCode.LEADER_NOT_FOUND).toBe(30007);
    expect(ErrorCode.LEADER_REQUIRED).toBe(30026);
    expect(ErrorCode.LEADER_REQUIRED).not.toBe(ErrorCode.LEADER_NOT_FOUND);
  });
});

/* ==================================================================== *
 * ⑦ 顺序：**每一层都要先报最具体的那个原因**（20016 / 30005 / 30007 都早于 30026）
 *
 * 为什么这条不能省：硬拦一旦被挪回 `resolveLeader` 后面，用户就绕两圈 ——
 *   ① 没选办公楼的人点下单 ⇒ 先被指去「选团长」；
 *   ② 点进去 → `checkFollowTarget` 判 `no_building` ⇒ 又报「请先选择办公楼」；
 *   ③ 选完楼回来才发现还要再选团长。
 * 位置挪错**不会有任何其它测试变红**（30026 的六条用例在两种位置下都照样绿），
 * 只有这条会红。故它存在本身就是位置的护栏。
 * ==================================================================== */
describe('⑦ 顺序 · 20016 / 30005 / 30007 都必须早于 30026', () => {
  it('普通用户：没楼 + 没团长 ⇒ 20016（不是 30026）', async () => {
    const { svc, saved, leaderLookups } = makeService(
      { id: 2003, buildingId: null, teamLeaderId: null },
      [LEADER_ACTIVE],
    );

    await expect(svc.create(2003, { ...DTO })).rejects.toMatchObject({
      code: ErrorCode.USER_BUILDING_UNBOUND,
    });
    // 两个码必须是不同的数（20016 ≠ 30026）—— 防止有人把顺序改回去还「看起来绿」
    expect(ErrorCode.USER_BUILDING_UNBOUND).toBe(20016);
    expect(ErrorCode.USER_BUILDING_UNBOUND).not.toBe(ErrorCode.LEADER_REQUIRED);
    // 连「本人是不是团长」都不该查：楼都没选，谈归属没有意义（也少一次无用的点查）
    expect(leaderLookups).not.toContainEqual({ userId: 2003 });
    expect(saved).toHaveLength(0);
  });

  it('自团长本人：没楼 ⇒ 一样是 20016（自购资格不能替代「先选楼」）', async () => {
    const { svc } = makeService({ id: 1111, buildingId: null, teamLeaderId: null }, [
      LEADER_ACTIVE,
    ]);

    await expect(svc.create(1111, { ...DTO })).rejects.toMatchObject({
      code: ErrorCode.USER_BUILDING_UNBOUND,
    });
  });

  /**
   * ⭐ 这条是「位置」的第二道护栏（2026-12-03 定稿位置 = `availability` 之后）
   *
   * 楼里**一个在职团长都没有**时，用户该看到的是 `30007 + reasonText`
   * （「…请选择其他办公楼，或自己申请成为团长」），**不是** 30026 ——
   * 否则端上把他送去选人，候选列表空空如也，出路只剩"自己当团长"却没人告诉他。
   * 只要有人把硬拦挪回 `availability` 之前，这条立刻红。
   */
  it('楼里一个在职团长都没有 ⇒ 30007（不是 30026），文案给出「或自己申请成为团长」', async () => {
    const { svc, saved } = makeService({ id: 2002, buildingId: 4, teamLeaderId: null }, [], {
      availability: {
        canOrder: false,
        reason: 'leader_unavailable',
        reasonText: '该办公楼暂未开放预订，请选择其他办公楼，或自己申请成为团长',
      },
    });

    await expect(svc.create(2002, { ...DTO })).rejects.toMatchObject({
      code: ErrorCode.LEADER_NOT_FOUND,
      message: expect.stringContaining('或自己申请成为团长'),
    });
    expect(ErrorCode.LEADER_NOT_FOUND).not.toBe(ErrorCode.LEADER_REQUIRED);
    expect(saved).toHaveLength(0);
  });

  it('楼没开团（30005）也早于 30026 —— 「今天这栋楼没饭」比「你还没选团长」更有用', async () => {
    const { svc, saved } = makeService({ id: 2002, buildingId: 4, teamLeaderId: null }, [], {
      assignment: null,
    });

    await expect(svc.create(2002, { ...DTO })).rejects.toMatchObject({
      code: ErrorCode.MEAL_NOT_PUBLISHED,
    });
    expect(saved).toHaveLength(0);
  });
});

/* ==================================================================== *
 * ⑧ `leaderCode` 指向**下单人自己** ⇒ 归属落 NULL（自购）
 *
 * 这是不变量「**自购单的 `team_leader_id` 必为 NULL**」唯一的漏口（P2-1）：
 * `requireActiveByCode` 只校验「码有效、团长在职」，**不看填码的人是谁**。
 * 破了它之后，所有「先判自购、再判归属」的链路都会走进两条判据同时为真的夹缝，
 * 而每一处看起来都正常（工作台照常显示、钱照常算）—— 只有对账时才说不清。
 * ==================================================================== */
describe('⑧ 团长填自己的团长码 ⇒ 落 NULL（自购），不是「归属自己」', () => {
  it('leaderCode 的团长本人就是下单人 ⇒ 订单 teamLeaderId = null，且不抛错', async () => {
    // 用户 1111 就是团长 #6（在职，服务楼 4，与下单楼一致）
    const { svc, saved } = makeService({ id: 1111, buildingId: 4, teamLeaderId: null }, [
      LEADER_ACTIVE,
    ]);

    const r = await svc.create(1111, { ...DTO, leaderCode: 'LDR0001' });

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ userId: 1111, teamLeaderId: null });
    expect(r.payAmountFen).toBe(2580);
  });

  it('对照组：**别人**填同一位团长的码 ⇒ 照常归属该团长（守卫不误伤正常路径）', async () => {
    const { svc, saved } = makeService({ id: 2002, buildingId: 4, teamLeaderId: null }, [
      LEADER_ACTIVE,
    ]);

    await svc.create(2002, { ...DTO, leaderCode: 'LDR0001' });

    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ userId: 2002, teamLeaderId: 6 });
  });
});

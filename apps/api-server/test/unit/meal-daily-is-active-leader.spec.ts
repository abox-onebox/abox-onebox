import { LeaderStatus } from '@abox/shared-types';

import { MealService } from '../../src/modules/meal/meal.service';

/**
 * U1 `daily.isActiveLeader` —— 「本人是不是在职团长」（2026-12-03）
 *
 * ## 这个字段不存在的后果（真实体验倒退，不是理论）
 *
 * 下单硬拦后，团长**不能跟随自己**（`checkFollowTarget` 的 `self` 禁令），
 * 所以他本人的 `daily.leader` 恒为 `null`。端上若只判「`leader` 为空 ⇒ 你还没选团长」，
 * **自团长每下一次单就被劝一次「去选团长」**，而他点提交其实是能成功的（自购例外放行）。
 * 而「陌生人大概率选择自己当团长」正是这条业务的主路径。
 *
 * ## 这个字段写错的两种典型（都要能被本文件抓住）
 *
 *  ① 直接回 `true` / 回「有档案就是」⇒ 停职团长照样看到「你能自购」，
 *     点提交吃 `30026`，且端上给不出解释（用例 2）；
 *  ② 拿端上 / JWT 的 `isLeader` 快照顶替 ⇒ 7 天内被停职的人一直以为自己是团长
 *     （本字段必须**每次实时查库**，用例 2 的 `leaderRepo.findOne` 调用断言钉住这点）。
 *
 * ## 为什么判据必须是 `isLeaderActive`
 *
 * 下单的自购例外与这里**必须是同一个函数**（`common/utils/leader-scope.ts`）。
 * 两处各写一遍 `status === ACTIVE`，就会出现「首页说你能自购、下单又说你不是团长」——
 * 这正是本项目反复治的「同一判据两份表述」。
 *
 * 反向自证（实测）：把 `isActiveLeader: isLeaderActive(selfLeader?.status)` 改成恒 `true`
 * ⇒ 用例 2「停职 ⇒ false」红；改成恒 `false` ⇒ 用例 1 红。
 */

const BUILDING = { id: 4, name: '望京 SOHO', buildingGroupId: 7 };
const ASSIGNMENT = { id: 99, setMealId: 5, status: 'active', mealDate: '2026-12-04' };

interface Row {
  id: number;
  userId: number;
  buildingId: number;
  status: number;
  realName: string;
  level: string;
  /** A7：自购返点解锁时刻（空 = 未解锁） */
  selfUnlockedAt?: Date | null;
}

/**
 * 12 个构造参数里只有这几个会被 `daily()` 触碰：
 * `assignmentRepo` / `setMealRepo` / `setMealItemRepo` / `itemRepo` / `supplierRepo` /
 * `buildingRepo` / `leaderRepo` / `orderRepo` / `userRepo` / `bizConfig` / `availability`。
 * `leaderLookup`（邀请码解析）走不到，占位。
 *
 * @param otherMemberDeal 该团长名下是否存在「他人下的、已过截单」的单
 *        （`selfUnlockProbeWhere` 的只读探测结果）
 */
function makeService(
  leaderRow: Row | null,
  userId = 2002,
  teamLeaderId: number | null = null,
  otherMemberDeal = false,
) {
  const leaderRepo = {
    /** 新字段的实时查询：`where:{userId}` */
    findOne: jest.fn(async (opt: { where: Record<string, unknown> }) => {
      const w = opt?.where ?? {};
      if (w.userId !== undefined) {
        return leaderRow && Number(leaderRow.userId) === Number(w.userId) ? leaderRow : null;
      }
      // `resolveLeader()` 按 `teamLeaderId` 取「我跟随的那位」（本文件都用 null，走不到）
      return null;
    }),
    find: jest.fn(async () => []), // listBuildingLeaders：本文件不关心候选池
  };

  /**
   * `orderRepo` 两个用途：
   *   · `find` —— U1 查「我这一天的未取消单」（本文件不关心，恒空）；
   *   · `findOne` —— A7 的**只读探测**（`selfUnlockProbeWhere`）。真的按条件判：
   *     探测传入的是 `{ teamLeaderId, userId: Not(我), status: In([...]) }`，
   *     桩只看「有没有他人成交」这个结果（`otherMemberDeal`），并把调用记下来供断言。
   */
  const orderRepo = {
    find: jest.fn(async () => []),
    findOne: jest.fn(async (_opt: { where: Record<string, unknown>; select?: string[] }) =>
      otherMemberDeal ? { id: 9001 } : null,
    ),
  };

  const svc = new MealService(
    { findOne: async () => ASSIGNMENT } as never, // assignmentRepo
    { findOne: async () => ({ id: 5, name: '今日精选', price: '25.80', kind: 'meal' }) } as never, // setMealRepo
    { find: async () => [] } as never, // setMealItemRepo
    { find: async () => [] } as never, // itemRepo
    { find: async () => [] } as never, // supplierRepo
    { findOne: async () => BUILDING } as never, // buildingRepo
    leaderRepo as never, // leaderRepo
    orderRepo as never, // orderRepo
    { findOne: async () => ({ id: userId, buildingId: 4, teamLeaderId }) } as never, // userRepo
    { unitPriceFen: async () => 2580 } as never, // bizConfig
    {} as never, // leaderLookup（daily 走不到）
    { forBuilding: async () => ({ canOrder: true, reason: null, reasonText: null }) } as never, // availability
  );

  return { svc, leaderRepo, orderRepo };
}

const DAILY_ARGS: [number, string] = [2002, '2026-12-04'];

describe('U1 daily.isActiveLeader（本人是否在职团长）', () => {
  it('① 本人是在职团长 ⇒ true（即便 leader 为 null，端上也不该劝他选团长）', async () => {
    const { svc } = makeService({
      id: 6,
      userId: 2002,
      buildingId: 4,
      status: LeaderStatus.ACTIVE,
      realName: '大路',
      level: 'formal',
    });

    const daily = await svc.daily(...DAILY_ARGS);

    expect(daily.isActiveLeader).toBe(true);
    // 自团长的主路径：本人 leader 恒为 null，只有 isActiveLeader 能救端上那张引导卡
    expect(daily.leader).toBeNull();
  });

  it('② 本人是停职团长 ⇒ false（旧快照会说他还是团长，点提交必被 30026 拦）', async () => {
    const { svc, leaderRepo } = makeService({
      id: 7,
      userId: 2002,
      buildingId: 4,
      status: LeaderStatus.SUSPENDED,
      realName: '老张',
      level: 'formal',
    });

    const daily = await svc.daily(...DAILY_ARGS);

    expect(daily.isActiveLeader).toBe(false);
    // 必须**实时查库**（不是读 token 快照）：这次查询就是那个证据
    expect(leaderRepo.findOne).toHaveBeenCalledWith({ where: { userId: 2002 } });
  });

  it('③ 本人不是团长（无档案）⇒ false，且不抛错（首页不能因为查不到团长而 500）', async () => {
    const { svc } = makeService(null);
    const daily = await svc.daily(...DAILY_ARGS);
    expect(daily.isActiveLeader).toBe(false);
  });

  it('④ 档案 `status` 是字符串 `"1"`（DAO 脏数据/驱动差异）⇒ 仍按数值判为 true', async () => {
    const { svc } = makeService({
      id: 6,
      userId: 2002,
      buildingId: 4,
      // ⚠️ `Number(null) === 0` 的同族坑：这里刻意给字符串，判据必须走 Number()
      status: '1' as unknown as number,
      realName: '大路',
      level: 'formal',
    });
    const daily = await svc.daily(...DAILY_ARGS);
    expect(daily.isActiveLeader).toBe(true);
  });
});

const ACTIVE_LEADER_ROW: Row = {
  id: 6,
  userId: 2002,
  buildingId: 4,
  status: LeaderStatus.ACTIVE,
  realName: '大路',
  level: 'gold',
};

/**
 * U1 `daily.selfUnlocked` —— 「本人作为团长是否已解锁自购返点」（2026-12-03 · A7）
 *
 * ## 这个字段不存在的后果（不是理论，是体验层的「两个真相」）
 * 自购返点上线后，团长会看到「我下了单、钱到账了，可月单进度没涨」
 * （`monthOrdersOf` 只数服务他人的份数，自购不涨晋级）。没有这句解释，
 * 他只会得出「系统算错了」或「有人动了我的账」——数据全对，读到两个矛盾结论。
 *
 * ## 三条判据（每条写错都有具体后果）
 *   · 标记有值 ⇒ `true` 且**不再探测**（省一次查询，用例 ⑤）；
 *   · 标记为空 ⇒ 现算一次（用例 ⑥，判据走 `selfUnlockProbeWhere`，与计佣同源）；
 *   · 非团长 / 停职者 ⇒ `false` 且**不探测**（用例 ⑦⑧：停职者不享返点，查了白跑）；
 *   · **GET 不落标记**（用例 ⑥ 断言没有写库动作）——写点只有计佣那一处。
 */
describe('U1 daily.selfUnlocked（自购返点解锁态 · 只读探测）', () => {
  it('⑤ `self_unlocked_at` 有值 ⇒ true，且**不再探测**（省一次查询）', async () => {
    const { svc, orderRepo } = makeService({
      ...ACTIVE_LEADER_ROW,
      selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z'),
    });

    const daily = await svc.daily(...DAILY_ARGS);

    expect(daily.selfUnlocked).toBe(true);
    expect(orderRepo.findOne).not.toHaveBeenCalled();
  });

  it('⑥ 标记为空但名下确有他人成交 ⇒ true（**现算**，且不写库）', async () => {
    const { svc, orderRepo } = makeService(
      { ...ACTIVE_LEADER_ROW, selfUnlockedAt: null },
      2002,
      null,
      true, // 名下存在「他人下的、已过截单」的单
    );

    const daily = await svc.daily(...DAILY_ARGS);

    expect(daily.selfUnlocked).toBe(true);
    // 判据必须是**那一个**形状：归属我 + 下单人不是我 + 状态已过截单
    expect(orderRepo.findOne).toHaveBeenCalledTimes(1);
    const arg = orderRepo.findOne.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(Number(arg.where.teamLeaderId)).toBe(6);
    expect((arg.where.userId as { _type?: string })._type).toBe('not');
    expect((arg.where.status as { _type?: string })._type).toBe('in');
    // ⭐ 只读：GET 绝不写库（写点只有计佣那处）
    expect(orderRepo.findOne.mock.calls[0][0]).toMatchObject({ select: ['id'] });
  });

  it('⑦ 标记为空且名下无他人成交 ⇒ false', async () => {
    const { svc } = makeService({ ...ACTIVE_LEADER_ROW, selfUnlockedAt: null });
    const daily = await svc.daily(...DAILY_ARGS);
    expect(daily.selfUnlocked).toBe(false);
  });

  it('⑧ 非团长 ⇒ false，且**不探测**（首页不能为每个普通用户多查一次订单）', async () => {
    const { svc, orderRepo } = makeService(null);
    const daily = await svc.daily(...DAILY_ARGS);
    expect(daily.selfUnlocked).toBe(false);
    expect(orderRepo.findOne).not.toHaveBeenCalled();
  });

  it('⑨ 停职团长 ⇒ false，且**不探测**（停职者不享返点，查了只是白跑）', async () => {
    const { svc, orderRepo } = makeService(
      { ...ACTIVE_LEADER_ROW, status: LeaderStatus.SUSPENDED, selfUnlockedAt: null },
      2002,
      null,
      true, // 即使探测会命中，也不许走到探测
    );

    const daily = await svc.daily(...DAILY_ARGS);

    expect(daily.selfUnlocked).toBe(false);
    expect(orderRepo.findOne).not.toHaveBeenCalled();
  });

  it('⑩ 停职团长即使标记有值也 ⇒ false（返点随停职失效，口径与计佣一致）', async () => {
    const { svc } = makeService({
      ...ACTIVE_LEADER_ROW,
      status: LeaderStatus.SUSPENDED,
      selfUnlockedAt: new Date('2026-11-01T00:00:00.000Z'),
    });

    const daily = await svc.daily(...DAILY_ARGS);

    // 与 `accrueForOrders` 的 ① 在职闸门同一结论：停职者的自购单不计佣，
    // 首页若仍显示「会正常计佣金」，就是端上在撒一个计佣处不会兑现的承诺。
    expect(daily.selfUnlocked).toBe(false);
  });
});

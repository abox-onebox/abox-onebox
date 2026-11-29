import { LeaderStatus } from '@abox/shared-types';

import { MealService } from '../../src/modules/meal/meal.service';

/**
 * 候选团长池 —— **必须把团长本人滤掉**（2026-11-29）
 *
 * ## 为什么这条要有单测
 *
 * 2026-11-29 放开「团长也能加入别人的团当普通参团用户」之后，首页那张
 * 「尚未选择团长 / N 位本楼团长可选」的卡对团长也可见了。候选池若不过滤本人，
 * 团长点到的第一张卡就是自己 —— `checkFollowTarget` 判 `self` 报
 * 「不能选择自己作为团长」。**列表里有他、点了却报错**，正是这一批判据要消灭的形态。
 *
 * ## 为什么直接构造 service 而不是只测 `isSelfLeader`
 *
 * `isSelfLeader` 有它自己的用例（`leader-scope.spec.ts`），但它绿不能证明这里
 * 真的调用了它 —— 过滤表达式若被误删、或写成 `Number(l.id) !== Number(excludeUserId)`
 * （比错列），纯函数测试照样全绿。故这里直接走 `listBuildingLeaders` 的真实路径，
 * 把「返回了谁」当作判据。
 *
 * ## 反向自证（实测）
 *
 * 把 `.filter((l) => !isSelfLeader(excludeUserId, l.userId))` 整行删掉 ⇒
 * 「团长本人在候选里 ⇒ 必须被滤掉」这一条红，其余两条仍绿。
 */

type LeaderRow = {
  id: number;
  userId: number;
  realName: string | null;
  level: string;
  status: number;
};

/** 12 个构造参数里只有 `leaderRepo` 会被 `listBuildingLeaders` 触碰，其余全部占位 */
function makeService(rows: LeaderRow[]) {
  const leaderRepo = { find: jest.fn().mockResolvedValue(rows) };
  const svc = new MealService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    leaderRepo as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { svc, leaderRepo };
}

const callList = (svc: MealService, buildingId: number, excludeUserId?: number) =>
  (
    svc as unknown as {
      listBuildingLeaders: (b: number, u?: number) => Promise<Array<{ id: number }>>;
    }
  ).listBuildingLeaders(buildingId, excludeUserId);

describe('MealService.listBuildingLeaders（候选池排除本人）', () => {
  /**
   * 夹具刻意让 `ab_team_leader.id` 与 `ab_user.id` **错位**：
   * 团长 #6 的 user_id 是 1111，团长 #11 的 user_id 是 1118。
   * 若实现误写成 `l.id !== excludeUserId`，取 1111 时两条都留、取 6 时却把 #6 滤掉 ——
   * 两种错法都会被下面的断言抓住。
   */
  const rows: LeaderRow[] = [
    { id: 6, userId: 1111, realName: '大路', level: 'formal', status: LeaderStatus.ACTIVE },
    { id: 11, userId: 1118, realName: '小李', level: 'trainee', status: LeaderStatus.ACTIVE },
  ];

  it('团长本人在候选里 ⇒ 必须被滤掉（否则他点自己必报 self）', async () => {
    const { svc } = makeService(rows);
    const out = await callList(svc, 4, 1111);
    expect(out.map((l) => l.id)).toEqual([11]);
  });

  it('普通用户 ⇒ 一条都不滤（本楼团长全量可选）', async () => {
    const { svc } = makeService(rows);
    const out = await callList(svc, 4, 9999);
    expect(out.map((l) => l.id)).toEqual([6, 11]);
  });

  it('不传 excludeUserId ⇒ 不滤（内部另一条路径仍可按楼取全量）', async () => {
    const { svc } = makeService(rows);
    const out = await callList(svc, 4);
    expect(out.map((l) => l.id)).toEqual([6, 11]);
  });

  it('楼号为空 ⇒ 空数组，且不查库（首页没有楼时不该发请求）', async () => {
    const { svc, leaderRepo } = makeService(rows);
    const out = await callList(svc, 0, 1111);
    expect(out).toEqual([]);
    expect(leaderRepo.find).not.toHaveBeenCalled();
  });

  it('查询条件必须带「在职」—— 停职团长不许出现在候选里', async () => {
    const { svc, leaderRepo } = makeService(rows);
    await callList(svc, 4, 1111);
    expect(leaderRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { buildingId: 4, status: LeaderStatus.ACTIVE },
      }),
    );
  });
});

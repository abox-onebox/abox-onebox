import { LeaderStatus } from '@abox/shared-types';

import { compareLeaderByFloor, MealService } from '../../src/modules/meal/meal.service';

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

/**
 * 楼层：**下发 + 聚拢排序**（2026-12-03）
 *
 * ## 为什么要这两条
 * 熟人模型下用户靠「同楼层」认人（一栋楼几十个团长，昵称都不认识，但「12F 那个」
 * 一眼就知道是谁）。故候选池必须 ① 真的把 `floor` 发出去；② 按楼层聚在一起。
 *
 * ## 为什么「未填楼层排最后」要单独钉
 * MySQL 的 `ASC` 把 NULL 排**最前**。若哪天有人把排序挪回 SQL 的
 * `order: { floor: 'ASC' }`，`null` 会插到 9F 前面 —— 功能「看起来能用」，
 * 但用户会在最上面看到一排没楼层的名字，认不出人。这条就是那次的护栏。
 *
 * ## 反向自证（实测）
 * · 删掉 `.sort(compareLeaderByFloor)` ⇒「楼层聚拢」两条红，其余全绿
 * （证明它们测的是排序而不是 filter）；
 * · 把 `compareLeaderByFloor` 的「null 排最后」改成 `null 排最前` ⇒ 恰好 1 条红。
 */
describe('MealService.listBuildingLeaders（楼层下发与聚拢）', () => {
  type FloorRow = LeaderRow & { floor: string | null };
  const withFloor: FloorRow[] = [
    { id: 31, userId: 1201, realName: '无楼层甲', level: 'formal', status: 1, floor: null },
    { id: 12, userId: 1202, realName: '九楼', level: 'formal', status: 1, floor: '9F' },
    { id: 8, userId: 1203, realName: '十二楼A', level: 'trainee', status: 1, floor: '12F' },
    { id: 5, userId: 1204, realName: '十二楼B', level: 'gold', status: 1, floor: '12F' },
    { id: 42, userId: 1205, realName: '空串当没填', level: 'formal', status: 1, floor: '  ' },
  ];

  const callFull = async (data: FloorRow[]) =>
    (
      (await makeService(data as unknown as LeaderRow[]).svc) as unknown as {
        listBuildingLeaders: (b: number) => Promise<Array<{ id: number; floor: string | null }>>;
      }
    ).listBuildingLeaders(4);

  it('出参带 floor（`12F` 原样下发，未填为 null，空白串归一成 null）', async () => {
    const out = await callFull(withFloor);
    const byId = new Map(out.map((l) => [l.id, l.floor]));
    expect(byId.get(8)).toBe('12F');
    expect(byId.get(12)).toBe('9F');
    expect(byId.get(31)).toBeNull();
    expect(byId.get(42)).toBeNull();
  });

  it('按楼层聚拢：同楼层相邻、无楼层排最后、同层内按 id 升序', async () => {
    const out = await callFull(withFloor);
    // 12F（id 5、8）→ 9F（id 12）→ 无楼层（id 31、42，按 id 升序）
    expect(out.map((l) => l.id)).toEqual([5, 8, 12, 31, 42]);
  });

  it('compareLeaderByFloor 的纯判据（不依赖服务，直接钉三条规则）', () => {
    // 有楼层 > 无楼层
    expect(compareLeaderByFloor({ id: 1, floor: '9F' }, { id: 2, floor: null })).toBeLessThan(0);
    expect(compareLeaderByFloor({ id: 2, floor: null }, { id: 1, floor: '9F' })).toBeGreaterThan(0);
    // 都有楼层 ⇒ 按值；同值/都无 ⇒ 按 id
    expect(compareLeaderByFloor({ id: 9, floor: '12F' }, { id: 1, floor: '9F' })).toBeLessThan(0);
    expect(compareLeaderByFloor({ id: 8, floor: '12F' }, { id: 5, floor: '12F' })).toBeGreaterThan(
      0,
    );
    expect(compareLeaderByFloor({ id: 31, floor: null }, { id: 42, floor: null })).toBeLessThan(0);
    // undefined 与 null 同视（DAO 取回可能是 undefined）
    expect(compareLeaderByFloor({ id: 1, floor: undefined }, { id: 2, floor: null })).toBeLessThan(
      0,
    );
  });
});

import {
  checkFollowTarget,
  isSelfLeader,
  isSelfPurchase,
  leaderServesBuilding,
  pickContactLeader,
} from '../../src/common/utils/leader-scope';

/**
 * 团长归属的两条口径 —— 2026-11-29 用户当面确认后落地的回归保护
 *
 * 背景（真实会发生的两条路径，都不是假想）：
 *   ① 用户在 D 座，点了 A 座团长的邀请链接 —— `AuthService.bindInvite` 的规则是
 *      「换团长不换楼」，于是「楼在 D 座、团长在 A 座」。若不拦，排期与交付按 D 座、
 *      佣金归 A 座 ⇒ 货由 D 座团长送、钱进 A 座团长口袋。
 *   ② 团长用自己账号下单 —— 佣金照发给自己，等于永久 8~12% 折扣，还能靠自购
 *      把月单刷上去晋级到更高费率。
 *
 * 反向自证（已逐条实测，不是推测）：
 *   · 把 `leaderServesBuilding` 的楼号比较改成恒 `true` ⇒ **恰好红 2 条**
 *     （异楼 / 字符串入参），其余 6 条仍绿；
 *   · 把 `isSelfPurchase` 改成恒 `false` ⇒ **恰好红 1 条**（下单人就是团长本人）；
 *   · 删掉 `isSelfPurchase` 的 `!orderUserId || !leaderUserId` 守卫 ⇒ 红的是
 *     「0 与 0 误判成自购」那一条 —— 这才是守卫真正防的事（`Number(null)===0`）。
 *   · `isSelfLeader` 的接口级反向自证在 `meal-leader-candidates.spec.ts`：
 *     删掉候选池那行 `.filter(...)` ⇒ 恰好红 1 条（团长本人在候选里）。
 */

describe('leaderServesBuilding（团长只服务本楼）', () => {
  it('同楼 ⇒ true', () => {
    expect(leaderServesBuilding(1, 1)).toBe(true);
  });

  it('异楼 ⇒ false（这正是「货 A 送、钱 B 拿」的那条路径）', () => {
    expect(leaderServesBuilding(1, 4)).toBe(false);
  });

  it('用户还没选楼 ⇒ true（不在这里拦，由 resolveGroup 抛 20016）', () => {
    expect(leaderServesBuilding(1, null)).toBe(true);
    expect(leaderServesBuilding(1, undefined)).toBe(true);
  });

  it('团长档案没有楼 ⇒ false（没有服务范围就不该接单）', () => {
    expect(leaderServesBuilding(null, 1)).toBe(false);
    expect(leaderServesBuilding(undefined, 1)).toBe(false);
  });

  it('字符串入参（DAO 取回可能是 string）也按数值比', () => {
    expect(leaderServesBuilding('4' as unknown as number, 4)).toBe(true);
    expect(leaderServesBuilding('4' as unknown as number, 5)).toBe(false);
  });
});

describe('isSelfPurchase（自购不计佣）', () => {
  it('下单人就是团长本人 ⇒ true', () => {
    expect(isSelfPurchase(1111, 1111)).toBe(true);
  });

  it('团员下单（下单人不是团长本人）⇒ false，佣金照常计给团长', () => {
    expect(isSelfPurchase(1118, 1111)).toBe(false);
  });

  it('缺值（历史数据 userId 为空）⇒ false，不许当成自购把佣金吞掉', () => {
    expect(isSelfPurchase(null, 1111)).toBe(false);
    expect(isSelfPurchase(1111, null)).toBe(false);
    expect(isSelfPurchase(0, 1111)).toBe(false);
    // ⚠️ 这两个是守卫的真正用途：`Number(null) === Number(0) === 0`，
    //    没有守卫时会误判成「自购」，把整批脏数据的佣金全吞掉
    expect(isSelfPurchase(null, null)).toBe(false);
    expect(isSelfPurchase(0, 0)).toBe(false);
  });
});

describe('isSelfLeader（候选池排除本人 · 与「选自己」同源）', () => {
  it('同一个 user_id ⇒ true（候选池据此把团长自己滤掉）', () => {
    expect(isSelfLeader(1111, 1111)).toBe(true);
  });

  it('不同 user_id ⇒ false（同楼别的团长照常可选）', () => {
    expect(isSelfLeader(1118, 1111)).toBe(false);
  });

  it('⚠️ 比的是 user_id 不是 leader.id：11 与 11 相同不算错，但 1111 与 11 必须区分', () => {
    // 若实现误把 `ab_team_leader.id` 当 `ab_user.id` 比，这两条会同时命中 true
    expect(isSelfLeader(1111, 11)).toBe(false);
    expect(isSelfLeader(11, 1111)).toBe(false);
  });

  it('字符串 id（mysql2 可能回 string）也按数值比', () => {
    expect(isSelfLeader('1111' as unknown as number, 1111)).toBe(true);
    expect(isSelfLeader('1111' as unknown as number, 1112)).toBe(false);
  });

  it('缺值 ⇒ false（`Number(null)===0` 不许把两个脏数据判成同一人）', () => {
    expect(isSelfLeader(null, 1111)).toBe(false);
    expect(isSelfLeader(1111, null)).toBe(false);
    expect(isSelfLeader(0, 0)).toBe(false);
    expect(isSelfLeader(null, null)).toBe(false);
  });
});

describe('checkFollowTarget（首页选团长 · 与候选池同源）', () => {
  const base = {
    userId: 1118,
    userBuildingId: 4,
    leaderUserId: 1111,
    leaderBuildingId: 4,
  };

  it('本楼另一位在职团长 ⇒ null（可以选）', () => {
    expect(checkFollowTarget(base)).toBeNull();
  });

  it('选自己 ⇒ self（否则等于给自己计佣）', () => {
    expect(checkFollowTarget({ ...base, leaderUserId: 1118 })).toBe('self');
  });

  it('跨楼 ⇒ cross_building（团长只服务本楼）', () => {
    expect(checkFollowTarget({ ...base, leaderBuildingId: 1 })).toBe('cross_building');
  });

  it('用户还没选楼 ⇒ no_building（先选楼再选团长）', () => {
    expect(checkFollowTarget({ ...base, userBuildingId: null })).toBe('no_building');
  });

  it('"选自己"优先于"没选楼"：团长自己点自己的卡，先说清是自选而不是让他去选楼', () => {
    expect(
      checkFollowTarget({
        userId: 1111,
        userBuildingId: null,
        leaderUserId: 1111,
        leaderBuildingId: 4,
      }),
    ).toBe('self');
  });

  it('字符串 id（DAO/mysql2 可能回 string）也按数值比', () => {
    expect(
      checkFollowTarget({
        userId: '1118' as unknown as number,
        userBuildingId: '4' as unknown as number,
        leaderUserId: '1111' as unknown as number,
        leaderBuildingId: '4' as unknown as number,
      }),
    ).toBeNull();
  });

  it('团长档案缺 userId（脏数据）⇒ 不做自选判定，不误拦正常绑定', () => {
    expect(checkFollowTarget({ ...base, leaderUserId: null })).toBeNull();
  });
});

/**
 * 「这单该找哪位团长」—— 40004 代退引导与订单详情共用（2026-11-29 修）
 *
 * 起因是一条 e2e 真红：`team_leader_id = NULL` 的订单（未选团长 / 跨楼绑定）触发截单
 * 取消时，40004 的文案是「请联系团长协助」，而 `leaderContact` 因为按归属直取而返回
 * `null` —— **让用户去联系一个没给出的团长**。端上只能兜成「本楼团长」四个字。
 *
 * 反向自证（已实测，不是推测）：
 *   · 去掉 `pickContactLeader` 里的同楼过滤（`leaderServesBuilding` 恒真）⇒ 红的**恰好 1 条**
 *     （「订单归属是跨楼脏数据 ⇒ 不给他」）；
 *   · 去掉在职过滤（`status` 判定）⇒ 红 **3 条**（停职回落 / 本楼无在职 / 无楼的停职归属）。
 */
describe('pickContactLeader（截单代退找谁 · 归属优先、缺失回落本楼）', () => {
  const leader = (id: number, buildingId: number | null, status = 1) => ({
    id,
    buildingId,
    status,
  });

  it('订单归属在职且同楼 ⇒ 就用他（即使不是 id 最小的那个）', () => {
    const rows = [leader(6, 1), leader(9, 1)];
    expect(pickContactLeader(rows, 9, 1)?.id).toBe(9);
  });

  it('订单没归属（未选团长 / 跨楼绑定落 NULL）⇒ 回落本楼在职团长，不再返回 null', () => {
    const rows = [leader(7, 1), leader(6, 1)];
    expect(pickContactLeader(rows, null, 1)?.id).toBe(6);
  });

  it('订单归属已停职 ⇒ 回落本楼在职团长（不能把停职者的手机号给用户）', () => {
    const rows = [leader(1, 1, 2), leader(6, 1, 1)];
    expect(pickContactLeader(rows, 1, 1)?.id).toBe(6);
  });

  it('订单归属是跨楼脏数据 ⇒ 不给他，回落本楼（团长只服务本楼）', () => {
    const rows = [leader(1, 4, 1), leader(6, 1, 1)];
    expect(pickContactLeader(rows, 1, 1)?.id).toBe(6);
  });

  it('本楼没有在职团长 ⇒ null（调用方改口「联系平台客服」）', () => {
    expect(pickContactLeader([leader(1, 1, 2)], null, 1)).toBeNull();
    expect(pickContactLeader([], null, 1)).toBeNull();
  });

  it('订单连楼都没有（历史脏数据）⇒ 只认归属那条，且必须在职', () => {
    expect(pickContactLeader([leader(6, null), leader(8, null)], 6, null)?.id).toBe(6);
    expect(pickContactLeader([leader(6, null, 2)], 6, null)).toBeNull();
  });

  it('同分时取 id 最小：同一单每次给同一个人（可复现，不在每次请求里换人）', () => {
    const rows = [leader(9, 1), leader(6, 1), leader(7, 1)];
    expect(pickContactLeader(rows, null, 1)?.id).toBe(6);
  });
});

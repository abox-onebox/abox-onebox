import { isSelfPurchase, leaderServesBuilding } from '../../src/common/utils/leader-scope';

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

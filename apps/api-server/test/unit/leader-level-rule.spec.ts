import { LEADER_LEVEL_META, LeaderLevel, resolveLevel } from '@abox/shared-types';

import { LeaderLevelService } from '../../src/modules/team-leader/level.service';

/**
 * C2 晋级门槛（2026-12-03 由「且」改「或」）
 *
 * ## 为什么要单独一个 spec
 *
 * `resolveLevel` 是**只升不降**那条链路的唯一判据入口（`promotion.service` 调
 * `levelService.resolve`），而它此前**零测试覆盖** —— 改成「或」这种会直接改变
 * 佣金费率（8% → 12%）的口径变化，靠肉眼 review 是拦不住的。
 *
 * ## 这些用例钉住的是「哪一条腿够用」
 *
 * 旧口径（`&&`）下 `(31 单, 0 人)` 只能得 `trainee`，本次改成 `formal`。
 * 如果谁把 `||` 顺手改回 `&&`，下面「单量单腿」那组会立刻全红。
 */
describe('resolveLevel · 月单「或」介绍（任一达标即升级）', () => {
  describe('单量一条腿即可（旧「且」口径下这里是 trainee）', () => {
    it.each([
      [31, 0, LeaderLevel.FORMAL],
      [61, 0, LeaderLevel.GOLD],
      [101, 0, LeaderLevel.CHIEF],
    ])('%i 单 / %i 名介绍 → %s', (orders, referrals, expected) => {
      expect(resolveLevel(orders, referrals)).toBe(expected);
    });
  });

  describe('介绍一条腿即可（旧「且」口径下超过 30 单以外也升不上去）', () => {
    it.each([
      [0, 1, LeaderLevel.FORMAL],
      [0, 2, LeaderLevel.GOLD],
      [0, 3, LeaderLevel.CHIEF],
    ])('%i 单 / %i 名介绍 → %s', (orders, referrals, expected) => {
      expect(resolveLevel(orders, referrals)).toBe(expected);
    });
  });

  describe('两条都不够 ⇒ 仍是见习', () => {
    it.each([
      [0, 0, LeaderLevel.TRAINEE],
      // ⚠️ 门槛是**严格大于**（`> 30` 不是 `>= 30`），边界必须钉住：
      //    改成 `>=` 会让 30 单的团长提前一个月拿 9%，而单测/门禁看不出来。
      [30, 0, LeaderLevel.TRAINEE],
    ])('%i 单 / %i 名介绍 → %s', (orders, referrals, expected) => {
      expect(resolveLevel(orders, referrals)).toBe(expected);
    });
  });

  /**
   * ⭐ 「或」的**级联效应**（不是 bug，是这条口径的必然推论，必须写下来）
   *
   * 门槛是「越过哪一级的最低线就到哪一级」，所以 60 单的人**必然**也越过
   * `> 30`（正式）那条线 ⇒ 结果是 `formal` 而不是 `trainee`。
   * 换句话说：`resolveLevel` 返回的是**他配得上的最高一级**，不是「刚好命中哪一条」。
   * 100 单同理 ⇒ `gold`（因为首席要 **> 100**）。
   */
  describe('门槛级联：越过哪一级的最低线就落到哪一级', () => {
    it.each([
      [60, 0, LeaderLevel.FORMAL],
      [100, 0, LeaderLevel.GOLD],
      [0, 2, LeaderLevel.GOLD],
    ])('%i 单 / %i 名介绍 → %s', (orders, referrals, expected) => {
      expect(resolveLevel(orders, referrals)).toBe(expected);
    });
  });

  it('门槛比大小：高低两级不得颠倒（高级门槛必须严格更高）', () => {
    const ladder = [LeaderLevel.TRAINEE, LeaderLevel.FORMAL, LeaderLevel.GOLD, LeaderLevel.CHIEF];
    for (let i = 1; i < ladder.length; i++) {
      expect(LEADER_LEVEL_META[ladder[i]].monthlyOrders).toBeGreaterThan(
        LEADER_LEVEL_META[ladder[i - 1]].monthlyOrders,
      );
      expect(LEADER_LEVEL_META[ladder[i]].referrals).toBeGreaterThan(
        LEADER_LEVEL_META[ladder[i - 1]].referrals,
      );
    }
  });
});

describe('LeaderLevelService.progress · 「或」语义下取更有利的一条腿', () => {
  /** `progress()` 不读配置，只做纯计算 —— 传空对象即可（不触发 DI） */
  const service = new LeaderLevelService({} as never);

  it('人脉腿达标（0 单 / 3 人）⇒ 进度必须是 100%，不能因为 0 单而显示 0%', () => {
    const p = service.progress(LeaderLevel.TRAINEE, 0, 3);
    expect(p.nextLevel).toBe(LeaderLevel.FORMAL);
    expect(p.progress).toBe(1);
  });

  it('单量腿达标（0 人 / 90 单）⇒ 进度也是 100%', () => {
    const p = service.progress(LeaderLevel.TRAINEE, 90, 0);
    expect(p.progress).toBe(1);
  });

  it('两条都不够 ⇒ 取较快的那个，而不是最慢的（旧「且」口径是 min）', () => {
    // 见习→正式：30 单 / 1 人。9/30 = 0.3，1/1 = 1 ⇒ max = 1
    expect(service.progress(LeaderLevel.TRAINEE, 9, 1).progress).toBe(1);
    // 9/30 = 0.3，0/1 = 0 ⇒ max = 0.3
    expect(service.progress(LeaderLevel.TRAINEE, 9, 0).progress).toBe(0.3);
  });

  it('已是首席 ⇒ nextLevel 为 null（语义是「已封顶」，不是「数据异常」）', () => {
    expect(service.progress(LeaderLevel.CHIEF, 200, 5).nextLevel).toBeNull();
  });
});

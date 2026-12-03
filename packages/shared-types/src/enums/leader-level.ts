/**
 * 团长 4 级阶梯（C2）
 * 权威来源：交接包 v1.3 §4.1（C2）
 *
 * ⚠️ 枚举**值**必须与 DB / 接口规范逐字一致（2026-09-15 裁定）：
 *    `ab_team_leader.level` 存 `trainee / formal / gold / chief`，
 *    《接口规范》§4.6 L16 出参亦为 `"key":"formal"`，原型 CSS 为 `.level-formal`。
 *    曾误写为 `regular` → `LEADER_LEVEL_META[leader.level]` 查表 miss（`label` 取到
 *    undefined 而崩溃），已统一为 `formal`。**禁止**再改回 `regular`。
 */
export enum LeaderLevel {
  TRAINEE = 'trainee',
  FORMAL = 'formal',
  GOLD = 'gold',
  CHIEF = 'chief',
}

export const LEADER_LEVEL_META: Record<
  LeaderLevel,
  { label: string; rate: number; monthlyOrders: number; referrals: number }
> = {
  [LeaderLevel.TRAINEE]: { label: '见习', rate: 0.08, monthlyOrders: 0, referrals: 0 },
  [LeaderLevel.FORMAL]: { label: '正式', rate: 0.09, monthlyOrders: 30, referrals: 1 },
  [LeaderLevel.GOLD]: { label: '金牌', rate: 0.1, monthlyOrders: 60, referrals: 2 },
  [LeaderLevel.CHIEF]: { label: '首席', rate: 0.12, monthlyOrders: 100, referrals: 3 },
};

/**
 * 升级判定（C2 · 2026-12-03 改口径：月单 **或** 介绍 N 名转正团长，任一达标即升级）
 *
 * ⚠️ **这条口径 2026-12-03 从「且」改成「或」**（业务决策：降低晋级难度）。
 *    「且」时代要求「月单达标 **同时** 介绍 N 名转正团长」——
 *    实测团长几乎不可能两条腿同时走通，晋级通道事实上是死的。
 *
 * ⚠️ 改动的直接后果（不是 bug，是必须知道的事实）：
 *    · 单量一条腿即可一路升到首席（`> 100 单` ⇒ 12%），**不必**介绍任何团长；
 *    · 「介绍转正团长」因此退化为**备用通道**，只对「人脉强、单量弱」的团长有用。
 *    · 判定仍**只升不降**（`promotion.service` 的 `isHigher`），中途不会因为
 *      「这月单量掉了」被降级。
 *
 * 见习为申请即生效，例外处理。
 */
export function resolveLevel(monthlyOrders: number, referrals: number): LeaderLevel {
  if (monthlyOrders > 100 || referrals >= 3) return LeaderLevel.CHIEF;
  if (monthlyOrders > 60 || referrals >= 2) return LeaderLevel.GOLD;
  if (monthlyOrders > 30 || referrals >= 1) return LeaderLevel.FORMAL;
  return LeaderLevel.TRAINEE;
}

/**
 * 团长归属的两条硬口径（2026-11-29 用户当面确认）
 *
 * 这两条都曾经"看起来显然"，但只要散落在各调用点手写 `if`，就一定会漂移出
 * 第三、第四份表述（本项目已经因此栽过两次：套餐构成判据、换楼兜底承诺）。
 * 故抽到这里，**只有这一份实现**，调用方一律引用。
 */

/**
 * 「这个团长是否服务该用户所在的楼」——**一个团长的服务范围只有他自己那栋楼**
 *
 * 为什么需要：`ab_user.building_id` 与 `ab_user.team_leader_id` 是两个互不校验的
 * 事实。`AuthService.bindInvite` 的规则是「换团长不换楼」，于是完全可能出现
 * 「楼还在 D 座、团长已是 A 座的大路」。此时排期与交付按 D 座
 * （下单写的是 `buildingId: user.buildingId`），佣金却归 A 座团长
 * ⇒ 货由 D 座团长送、钱进 A 座团长口袋，而 D 座团长连这单都看不到。
 *
 * @param leaderBuildingId 团长档案上的 `building_id`
 * @param userBuildingId   用户当前归属的楼；**为空时不做判定**（那一步由
 *                         `OrderService.resolveGroup` 抛 20016 拦，不在这里重复）
 */
export function leaderServesBuilding(
  leaderBuildingId: number | null | undefined,
  userBuildingId: number | null | undefined,
): boolean {
  if (!userBuildingId) return true;
  if (!leaderBuildingId) return false;
  return Number(leaderBuildingId) === Number(userBuildingId);
}

/**
 * 「这单是不是团长自购」——**自购不计佣**
 *
 * 不加这条会怎样：团长用自己账号下单，佣金照发给自己 ⇒ 等于永久 8~12% 折扣；
 * 更糟的是晋级按月单/金额算（`promotion.audit` 读 `ab_commission`），
 * 自购能把等级刷上去，费率再从 8% 升到 12%，越刷越划算。
 *
 * ⚠️ 只跳过「钱」，订单照常收口 —— 货已经送到，事实必须照记。
 */
export function isSelfPurchase(
  orderUserId: number | null | undefined,
  leaderUserId: number | null | undefined,
): boolean {
  if (!orderUserId || !leaderUserId) return false;
  return Number(orderUserId) === Number(leaderUserId);
}

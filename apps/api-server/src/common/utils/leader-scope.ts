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

/**
 * 「这个团长就是用户本人吗」—— 候选列表过滤与跟随校验**共用同一条判据**
 *
 * 为什么单独抽出来：这两处此前各写一遍 `Number(a) === Number(b)`，只要有一处
 * 忘了比较、或错拿 `ab_team_leader.id` 去比 `ab_user.id`，就会漂移成
 * 「候选列表里没有自己、直接调接口却能绑自己」或者反向「列表里有自己、点了报错」。
 *
 * ⚠️ 比的是 **user_id**，不是 `ab_team_leader.id` —— 两者是不同的数。
 * ⚠️ 两侧任一为空一律 `false`（`Number(null) === 0` 会把两个脏数据误判成同一人）。
 */
export function isSelfLeader(
  userId: number | null | undefined,
  leaderUserId: number | null | undefined,
): boolean {
  if (!userId || !leaderUserId) return false;
  return Number(userId) === Number(leaderUserId);
}

/**
 * 「这个用户能不能把某位团长设为跟随团长」——首页「选择团长」与 `PUT /me/leader` 共用
 *
 * 为什么必须是一条**集中**的判据：候选列表由 `MealService.listBuildingLeaders` 给出，
 * 写绑定由 `UserService.bindLeader` 执行。若两边各写一遍过滤条件，一定会漂移成
 * 「列表里有他、点了却报错」或者更糟的反向——「列表里没他、直接调接口却能绑上」。
 *
 * @returns `null` = 可以绑；否则为拒绝原因（调用方按原因给不同文案）
 *
 * 拒绝原因：
 *  · `self`            —— 团长不能跟随自己（否则等于给自己计佣，与 `isSelfPurchase` 同源）
 *  · `no_building`     —— 用户还没选办公楼，谈不上「本楼团长」
 *  · `cross_building`  —— 跨楼（团长只服务本楼，见 `leaderServesBuilding`）
 */
export function checkFollowTarget(args: {
  userId: number | null | undefined;
  userBuildingId: number | null | undefined;
  leaderUserId: number | null | undefined;
  leaderBuildingId: number | null | undefined;
}): 'self' | 'no_building' | 'cross_building' | null {
  const { userId, userBuildingId, leaderUserId, leaderBuildingId } = args;
  if (!userId || !leaderUserId) return null;
  if (isSelfLeader(userId, leaderUserId)) return 'self';
  if (!userBuildingId) return 'no_building';
  if (!leaderServesBuilding(leaderBuildingId, userBuildingId)) return 'cross_building';
  return null;
}

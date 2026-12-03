/**
 * 团长归属的两条硬口径（2026-11-29 用户当面确认）
 *
 * 这两条都曾经"看起来显然"，但只要散落在各调用点手写 `if`，就一定会漂移出
 * 第三、第四份表述（本项目已经因此栽过两次：套餐构成判据、换楼兜底承诺）。
 * 故抽到这里，**只有这一份实现**，调用方一律引用。
 */

import { LeaderStatus } from '@abox/shared-types';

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
 * 「这单的佣金归不归这个团长」——**未归属订单不计佣**（2026-12-03 用户口径）
 *
 * ## 为什么要有这条
 * 「未选团长」下的订单**刻意落 `team_leader_id = NULL`**（归属不猜人）。
 * 但履约是楼维度的：`LeaderOrderService.applyScope` 把
 * 「`teamLeaderId IS NULL` 且同楼」的订单划进本楼团长的可见范围 —— 他要负责送到工位。
 * 于是同一张孤儿单出现了**两个事实**：
 *   · 他确实交付了（事实，照记）；
 *   · 他没有归属（钱，不该给）。
 * 分不清这两件事，就会出现「手动确认发了佣金、自动确认（`auto-confirm.task` 把 NULL
 * 归入 `orphans`）不发」——**同一张单经不同路径得出两种钱的结论**，这是本项目
 * 头号顽疾「两个真相」。用户口径：**严格不计佣**，一分不产生。
 *
 * ## 为什么判据放在这里而不是各调用点
 * 调用点会变多（L9 手动确认 / 4.4 自动兜底 / 将来补确认），每处手写一遍 `if`
 * 必然漂移。本函数是**唯一实现**，由 `accrueForOrders` 内部收口调用。
 *
 * @param orderTeamLeaderId 订单上的 `team_leader_id`；孤儿单为 `null`
 * @param leaderId          团长档案 `ab_team_leader.id`（**不是** `ab_user.id`，两者是不同数）
 *
 * ⚠️ 两侧任一为空一律 `false`：`Number(null) === 0`、`Number(undefined) === NaN`，
 *    不守卫会把「两个缺值的脏行」误判成「归属正确」而照发佣金（真实资金损失）。
 */
export function isOrderAttributedTo(
  orderTeamLeaderId: number | null | undefined,
  leaderId: number | null | undefined,
): boolean {
  if (!orderTeamLeaderId || !leaderId) return false;
  return Number(orderTeamLeaderId) === Number(leaderId);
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

/** `pickContactLeader` 只需要这四个字段（完整实体与精简投影都能直接传） */
export interface ContactLeaderLike {
  id: number;
  buildingId: number | null;
  status: number;
}

/**
 * 「这单要代退 / 要咨询，该找哪位团长」——归属优先，缺失时回落**本楼在职团长**
 *
 * ## 为什么必须有一个回落
 * 「未选团长 / 跨楼绑定」的订单现在**刻意落 `team_leader_id = NULL`**（归属不猜人）。
 * 但 40004 的文案是「请联系团长协助」——如果联系方式也按 `team_leader_id` 直取，
 * 这类订单拿到的就是 `null`：**让用户去联系一个没给出的团长**。
 * 端上只能兜成「本楼团长」四个字，用户仍然不知道该找谁。
 *
 * ## 为什么回落的是「本楼」而不是「随便一个」
 * 履约本身是楼维度的：`LeaderOrderService.applyScope` 本来就把
 * 「`team_leader_id IS NULL` 且同楼」的订单划进本楼团长的可见范围（他要负责送到工位）。
 * 所以「无归属订单由本楼团长履约」不是这里新造的规则，而是**与工作台同一口径**。
 * 归属（佣金）仍然是 NULL —— 本函数只解决「找谁」，不解决「钱给谁」。
 *
 * @param rows          候选团长（调用方按楼查，或按单查）
 * @param orderLeaderId 订单上的 `team_leader_id`（可能为 null / 已停职 / 跨楼脏数据）
 * @param buildingId    订单所在楼
 * @returns 优先「订单归属且在职且同楼」，否则「本楼在职团长中 id 最小」；都没有则 null
 */
export function pickContactLeader<T extends ContactLeaderLike>(
  rows: readonly T[],
  orderLeaderId: number | null | undefined,
  buildingId: number | null | undefined,
): T | null {
  if (!rows.length) return null;
  const usable = rows.filter(
    (r) =>
      Number(r.status) === LeaderStatus.ACTIVE && leaderServesBuilding(r.buildingId, buildingId),
  );
  if (!usable.length) return null;
  if (orderLeaderId) {
    const own = usable.find((r) => Number(r.id) === Number(orderLeaderId));
    if (own) return own;
  }
  // 稳定取最小 id：不表达「他是这单的归属」，只保证同一单每次给同一个人（可复现）
  return usable.reduce((min, r) => (Number(r.id) < Number(min.id) ? r : min), usable[0]);
}

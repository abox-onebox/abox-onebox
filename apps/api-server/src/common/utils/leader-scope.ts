/**
 * 团长归属的两条硬口径（2026-11-29 用户当面确认）
 *
 * 这两条都曾经"看起来显然"，但只要散落在各调用点手写 `if`，就一定会漂移出
 * 第三、第四份表述（本项目已经因此栽过两次：套餐构成判据、换楼兜底承诺）。
 * 故抽到这里，**只有这一份实现**，调用方一律引用。
 */

import { In, Not } from 'typeorm';
import type { FindOptionsWhere } from 'typeorm';

import { LeaderStatus, OrderStatus } from '@abox/shared-types';

import type { Order } from '../../database/entities/order.entity';

/**
 * 「这笔**他人**订单足以解锁团长的自购返点」的状态集 —— 唯一实现（2026-12-03）
 *
 * ## 口径：**不含 `paid`** —— 要求「已过截单」
 *
 * 解锁是**永久**权益（`ab_team_leader.self_unlocked_at` 一旦写入永不回退），
 * 而 `paid` 之后用户仍可**全额退款**。若「付费即解锁」，团长只要：
 *   ① 用一个小号下 1 单 → 付款 → 解锁；
 *   ② 小号申请退款 → 钱回来；
 *   ③ 从此以后自己的所有订单永久拿 8~12% 返点。
 * 成本 ≈ 0，收益永久 —— 这就是把「解锁」写成一个**可被退款击穿**的状态的后果。
 *
 * 故门槛定在 `cut_off`（T-1 24:00 截单）及之后：截单后订单不可退改/不可自助取消，
 * 「这个人真的收到了他送的那份饭」才是事实。`cut_off` 之后的状态一路往后都算。
 *
 * 排除项及理由：
 *   · `pending_pay` —— 钱没付，不构成成交；
 *   · `paid`        —— 可全额退款 ⇒ 零成本解锁（见上）；
 *   · `cancelled`   —— 单已取消，没有成交；
 *   · `refunded` / `refunding` / `refund_applying` —— 钱退回去了，成交事实不成立。
 *     （`refunding` 是保留态、订单永不进入，一并排除不影响判据。）
 *
 * ## ⚠️ 与 `CONFIRMABLE_FROM_STATUSES` **不是一回事，不要互相复用**
 *
 * | 常量 | 位置 | 回答的问题 | 含 `paid`？ |
 * |------|------|-----------|------------|
 * | `CONFIRMABLE_FROM_STATUSES` | `modules/order/leader-confirm-gate.ts` | ⚠️ **这一单能不能收口**（时间门槛：交付日已到） | **含** |
 * | `SELF_UNLOCK_ORDER_STATUSES` | 本文件 | ⭐ **这个团长算不算服务过人**（权益门槛：不可退改） | **不含** |
 *
 * ## ⚠️ 与「按确认收口时刻判在职」**也不一回事**（2026-12-03 本批）
 *
 * | 判据 | 位置 | 回答的问题 |
 * |------|------|-----------|
 * | `selfUnlockProbeWhere`（本文件） | 三条件全在 `ab_order` 上 | ⭐ **这个团长算不算服务过人**（解锁返点资格） |
 * | `isLeaderActiveAt` | `common/utils/leader-status-log.ts` | ⚠️ **这一单该不该给钱**（收口那一刻他在不在职） |
 *
 * 本批**不动** `selfUnlockProbeWhere`：它的三个条件（`team_leader_id` / `user_id` /
 * `status`）全在订单表上，语义是「算不算服务过他人」，与「这一单该不该给钱」正交。
 * 把团长在职时刻揉进解锁探测，会让「解锁资格」随在职状态漂移 —— 而用户口径是
 * **一次解锁、永久有效**（见该常量头顶）。
 *
 * 两者差一个 `paid` 是**刻意**的：确认收货问的是「货送到了没」（`paid` 的单交付日
 * 到了也照样要收口，否则不闭环），解锁问的是「这笔成交有没有被退回的可能」（`paid`
 * 可全额退 ⇒ 不算数）。把它们合并成一个常量，就会要么「`paid` 的单不受理确认」
 * （订单永久卡住，本项目栽过），要么「付费即解锁」（上面那个零成本刷返点）。
 */
export const SELF_UNLOCK_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.CUT_OFF,
  OrderStatus.COOKED,
  OrderStatus.DELIVERING,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
];

/**
 * 「这个团长算不算服务过人」的**查询条件**——唯一形状，两个读取点共用（2026-12-03）
 *
 * ## 两个读取点，必须同一个 where
 *   ① `CommissionService.ensureSelfUnlocked`（计佣时判、命中即**落标记**）；
 *   ② `MealService.daily` 的 U1 `selfUnlocked`（首页只读探测、**不写库**）。
 *
 * 若两处各写一遍这三个条件，下次改口径（比如把 `cut_off` 挪到 `delivered`）就一定漏一处，
 * 而漏的那处**不报错**：计佣按新口径、首页按旧口径 ⇒ 团长看到「已解锁」却没拿到返点
 * （或反过来），谁也解释不清。本项目这种「同一判据两份表述」已经栽过多次。
 *
 * ## 三个条件各挡什么
 *   · `teamLeaderId = 我` —— 必须有**归属到本人**的订单；
 *   · `userId ≠ 本人` —— 必须是**他人**下的单（自购单的 `team_leader_id` 恒 NULL，
 *     单靠上一条就足够；本条件是**双保险**，防脏数据里出现「自购单带着自己的 id」；
 *   · `status IN (SELF_UNLOCK_ORDER_STATUSES)` —— 已过截单、不可退改（**不含 `paid`**，
 *     理由见该常量头顶）。
 *
 * ⚠️ 返回的是**纯对象**（`import type` 引入 `Order`，编译后不留任何运行时依赖）——
 *    调用方自己决定用 `findOne(...)` 还是 `findOne(..., { select: ['id'] })`，
 *    本函数不关心你要不要取整行。
 */
export function selfUnlockProbeWhere(
  leaderId: number | null | undefined,
  leaderUserId: number | null | undefined,
): FindOptionsWhere<Order> {
  return {
    teamLeaderId: Number(leaderId),
    userId: Not(Number(leaderUserId)),
    status: In(SELF_UNLOCK_ORDER_STATUSES),
  };
}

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
 * 「这单是不是团长自购」—— **自购默认不计佣；解锁后计佣**（2026-12-03 口径变更）
 *
 * 不加这条会怎样：团长用自己账号下单，佣金照发给自己 ⇒ 等于永久 8~12% 折扣；
 * 更糟的是晋级按月单/金额算（`promotion.audit` 读 `ab_commission`），
 * 自购能把等级刷上去，费率再从 8% 升到 12%，越刷越划算。
 *
 * ## ⚠️ 自 2026-12-03 起本函数只回答「**是不是自购**」，不再自带「不计佣」这个结论
 * 用户口径：团长拉到 ≥1 笔他人成交后（`ab_team_leader.self_unlocked_at` 有值），
 * 本人的订单**也计佣，且永久**。故「自购 ⇒ 零佣金」已不是完整口径。
 * 判「这一单该不该给钱」的判据只剩**一处** —— `CommissionService.accrueForOrders`
 * 里的三步守卫（在职 → 自购+解锁态 → 归属），**不要在别处再手写一遍**。
 * 本函数仍是「自购」这件事的唯一表述，只是结论由调用方结合解锁态给出。
 *
 * ⚠️ 只影响「钱」，不影响订单收口 —— 货已经送到，事实必须照记。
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
 * 无归属订单（`team_leader_id IS NULL`）有两个来源：团长**自购单**（不能跟随自己，
 * 只能落 NULL）与 2026-12-03 之前的存量孤儿单。归属一律不猜。
 * 但履约历史上是楼维度的 —— 旧口径的工作台把「`teamLeaderId IS NULL` 且同楼」的订单
 * 一律划进本楼团长的可见范围，于是同一张孤儿单出现了**两个事实**：
 *   · 他确实交付了（事实，照记）；
 *   · 他没有归属（钱，不该给）。
 * 分不清这两件事，就会出现「手动确认发了佣金、自动确认（`auto-confirm.task` 把 NULL
 * 归入 `orphans`）不发」——**同一张单经不同路径得出两种钱的结论**，这是本项目
 * 头号顽疾「两个真相」。用户口径：**严格不计佣**，一分不产生。
 *
 * ## ⭐ 唯一的例外：**已解锁的自购单**（2026-12-03）
 * 自购单必然落 `team_leader_id = NULL`（不能跟随自己），本函数对它恒 `false`。
 * 但团长解锁自购返点后，本人订单要计佣 —— 故 `accrueForOrders` 的判定顺序是
 * **先判自购、再判归属**，并对「已解锁的自购单」显式放行（它本来就不可能归属）。
 * 本函数本身**不感知解锁态**：它的职责始终是「`team_leader_id` 是否指向这个人」，
 * 不因解锁而改变 —— 否则「归属」这个词就有了两个含义。
 * 新增调用点若要计佣，请走 `accrueForOrders`，不要在这里加解锁分支。
 *
 * ## ⚠️ 归属与可见范围自 2026-12-03 起是**同一件事**
 * 可见范围已收紧为「归属我的单 **或** `team_leader_id IS NULL` 且同楼 **且下单人就是我**」
 * （唯一实现 `common/utils/order-scope.ts` 的 `applyLeaderOrderScope`）。
 * ⇒ 「他看得见但不属于他」这类孤儿单**从源头不再产生**：别人的无归属单，他压根看不见，
 *   也就不存在「他负责送到工位」这回事。
 * 本函数仍是**钱的唯一判据**，且与可见范围同源（都只认 `team_leader_id = 我`）——
 * 前者回答「钱给谁」，后者回答「谁看得见」，两者现在指向同一个人，不再分叉。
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

/**
 * 「这个团长档案是不是**在职**」—— 判据的唯一实现（2026-12-03 收口）
 *
 * 此前这段判断在本仓写了两份形态、共 8 处（`leader.status === LeaderStatus.ACTIVE`
 * 的裸比较散在 `auth` / `meal` / `order` / `leader-guard` / `leader-lookup` /
 * `invite` 等处）。之所以收口到本文件：**「是不是在职团长」是要教给端上的事实**
 * （U1 的 `isActiveLeader`、自购例外、团长端准入），它一旦分叉，
 * 就会出现「首页说你是团长、下单时又说你不是」。
 *
 * ⚠️ 只回答「档案在职」，**不回答**「他有没有在这个楼下单的资格」——
 *    那还要看 `leaderServesBuilding`（同楼）。
 * ⚠️ 空值一律 `false`：`Number(null) === 0`、`Number(undefined) === NaN`，
 *    不守卫会把「没有团长档案」误判成某种状态。
 *
 * 命名保留 `isLeaderActive`（`invite.service.ts` 早已导出同名函数，签名一致）：
 * 那次是同一判据的第一份，本次把它**移到公共位置**并由原处 re-export，
 * 避免多出一个「看起来不一样但其实是同一件事」的新名字。
 */
export function isLeaderActive(status: number | null | undefined): boolean {
  if (status == null) return false;
  return Number(status) === LeaderStatus.ACTIVE;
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
 * 用户能接受的答案是「你所在那栋楼的团长」，跨楼给一个人名只会让他去找一个
 * 管不着自己这单的人。故候选按**订单所在楼 + 在职**过滤（`leaderServesBuilding`）。
 *
 * ## ⚠️ 本函数给的是「联系入口」，**不是**「履约归属」（2026-12-03 订正）
 * 旧注释这里写的是「可见范围本来就包含同楼 NULL 单，所以他负责送到工位」——
 * 那条口径已废止：可见范围收紧为「归属我的 **或** 同楼 NULL **且下单人就是我**」
 * （见 `common/utils/order-scope.ts`）。也就是说，回落出来的这位团长
 * **未必看得见这张单**，更不能据此认为他该为它负责。
 * 本函数只回答「用户点代退/咨询时，屏幕上该显示谁的名字和电话」——
 * 钱（佣金）仍然只认 `isOrderAttributedTo` 的 `team_leader_id`，两者不要混。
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

/**
 * 团长订单可见范围 —— **唯一实现**（2026-12-03 用户口径收紧）
 *
 * ## 为什么必须只有这一份
 *
 * 这段 SQL 原本在 `LeaderOrderService.applyScope`（L4/L5/L6/L9 共 5 个调用点）与
 * `LeaderWorkbenchService.scopeOrders`（工作台横幅 + 今日/明日两个列表）各写了一遍，
 * 两处**逐字相同**。本仓已经因为「同一判据散落多处」栽过两次（套餐构成判据、
 * 换楼兜底承诺），第三次就是这里 —— 只要有一处被单独改掉，就会出现
 * 「列表里看得见、确认时找不到」或反向「确认得了、列表里没有」，
 * 两边都不报错，只有团长发现自己少了一单。
 *
 * ## 口径（2026-12-03 用户拍板）
 *
 * ```
 * o.team_leader_id = :leaderId                       -- ① 归属我的单
 * OR (o.team_leader_id IS NULL
 *     AND o.building_id = :buildingId                -- ② 同一栋楼
 *     AND o.user_id = :leaderUserId)                 -- ③ 且下单人就是我（自购单）
 * ```
 *
 * ⚠️ **③ 是这次新增的，也是本次改动的全部要点。**
 *   旧口径只有 ①②，语义是「本楼所有未归属的单都归我照看」——一号一团长时看不出问题；
 *   一栋楼 20 个团长时，A 团长能看到 B 的孤儿单（含**取餐人姓名、工位、脱敏手机**），
 *   熟人模型当场不成立。用户口径：**别人的单我看不见，我也不对他负责**。
 *
 * ⚠️ 为什么「自购单」是 `team_leader_id IS NULL` 而不是挂在自己名下：
 *    `checkFollowTarget` 明确禁止团长跟随自己（`self`），`resolveLeader` 又只认
 *    `ab_user.team_leader_id` ⇒ 团长自己下单时订单必然落 NULL。
 *    因此 ③ 的 `user_id = leaderUserId` 是他**唯一**能看见自己那张单的条件；
 *    缺了它，团长下自己的单会在自己的列表里消失（真实体验倒退）。
 *
 * ⚠️ 归属（钱）与可见范围（看）自 2026-12-03 起**是同一件事**：
 *    `isOrderAttributedTo`（`leader-scope.ts`）判「佣金归不归他」，判据是
 *    `team_leader_id = leader.id`；本文件的 ③ 让「同样是他的单」也进入可见范围。
 *    两者不再分叉 —— 旧口径下那种「他交付了但不计佣」的孤儿单，从源头不再出现。
 */

import type { SelectQueryBuilder } from 'typeorm';

import { ErrorCode } from '../constants/error-code';
import { BizException } from '../exceptions/biz.exception';
import type { TeamLeader } from '../../database/entities/leader.entity';
import type { Order } from '../../database/entities/order.entity';

/** 两处调用点的别名（TypeORM `createQueryBuilder('o')`）；改成别的别名必须一起传 */
export const LEADER_ORDER_ALIAS = 'o';

/** 合法的 SQL 别名（防注入：别名是拼进 SQL 的字符串，不能来自任意输入） */
const ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 可见范围所需的最小团长投影（`ContactLeaderLike` 同款做法：完整实体能直接传）
 *
 * ⚠️ `userId` 是 **`ab_user.id`**，`id` 是 **`ab_team_leader.id`** —— 两者是不同的数，
 *    混用会让「自购单」条件恒不成立（团长看不见自己的单）或恒成立（看见别人的单）。
 */
export type LeaderScopeSubject = Pick<TeamLeader, 'id' | 'buildingId' | 'userId'>;

export interface LeaderOrderScope {
  /** 可直接喂给 `qb.andWhere(sql, params)` 的条件片段（值全部走参数绑定） */
  sql: string;
  params: { leaderId: number; buildingId: number; leaderUserId: number };
}

/**
 * 范围判据的**生成器**（纯函数·零 IO），`applyLeaderOrderScope` 只是它的应用层
 *
 * 单独导出是为了「SQL 片段只有一处」这条能被机算验证（单测直接断言 `sql` 与 `params`），
 * 而不是靠人肉记住两个文件里的字符串一样。
 *
 * ## 空值守卫为什么是**抛错**而不是「静默给个恒假条件」
 *
 * 本仓有 `Number(null) === 0` 的踩坑史：`leader.buildingId` 若是 `null`，
 * 不做守卫就会拼出 `building_id = 0`；`userId` 若是 `null` 则拼出 `user_id = 0`。
 * 这两种退化**都不会报错**，只是把某些行悄悄放进来或挡出去 —— 而这段 SQL 是
 * **授权判据**，退化方向一旦是「更宽」，团长就能看见别人的单。
 *
 * 恒假条件（`AND 1 = 0`）虽然也是 fail-closed，但表现为「工作台空空如也」，
 * 与「今天真的没单」**完全同形**，运营会以为没生意而不是数据坏了。
 * 所以选择**抛错**：脏档案当场暴露，而不是变成一个安静的空列表。
 * （实际数据里 `id` 是主键、`building_id` / `user_id` 均 NOT NULL，本分支只在
 *   数据被绕过写点破坏时才可达。）
 */
export function leaderOrderScopeWhere(
  leader: LeaderScopeSubject,
  alias: string = LEADER_ORDER_ALIAS,
): LeaderOrderScope {
  const a = resolveAlias(alias);
  const leaderId = positiveId(leader?.id, 'id');
  const buildingId = positiveId(leader?.buildingId, 'building_id');
  const leaderUserId = positiveId(leader?.userId, 'user_id');

  return {
    sql:
      `(${a}.teamLeaderId = :leaderId` +
      ` OR (${a}.teamLeaderId IS NULL` +
      ` AND ${a}.buildingId = :buildingId` +
      ` AND ${a}.userId = :leaderUserId))`,
    params: { leaderId, buildingId, leaderUserId },
  };
}

/**
 * 给查询加上团长可见范围（**原地 `andWhere`**，调用方每次应新建 QB）
 *
 * ⚠️ 原地修改：同一个 `SelectQueryBuilder` 上连调两次会把条件叠两遍（逻辑上等价，
 *    但会让后续 `where` 的语义变得难以推理）。需要两个不同范围的查询就建两个 QB ——
 *    `LeaderOrderService.buildPickupQuery` 的注释里已经踩过这个坑。
 */
export function applyLeaderOrderScope(
  qb: SelectQueryBuilder<Order>,
  leader: LeaderScopeSubject,
  alias: string = LEADER_ORDER_ALIAS,
): void {
  const { sql, params } = leaderOrderScopeWhere(leader, alias);
  qb.andWhere(sql, params);
}

/** 别名校验：拼进 SQL 的标识符只允许 `[A-Za-z_][A-Za-z0-9_]*` */
function resolveAlias(alias: string): string {
  if (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias)) {
    throw new BizException(
      ErrorCode.INTERNAL_ERROR,
      `订单可见范围的表别名非法（${String(alias)}），本查询已中止`,
    );
  }
  return alias;
}

/**
 * 正整数守卫（`id` / `building_id` / `user_id` 三个都必须成立）
 *
 * ⚠️ 只判 `!v` 不够：`NaN` 是 falsy 但 `'abc'` 转出来的 NaN 与 `undefined` 同形；
 *    反之 `'0'` / `''` / `null` 都会转成 0。故用 `Number.isInteger && > 0` 收口，
 *    把「空、零、非数、小数」全部挡在拼 SQL 之前。
 */
function positiveId(value: unknown, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new BizException(
      ErrorCode.INTERNAL_ERROR,
      `团长档案缺少可见范围所需的 ${field}（当前 ${String(value)}），订单范围已中止计算`,
    );
  }
  return n;
}

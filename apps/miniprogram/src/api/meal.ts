/**
 * api/meal —— 首页 / 套餐（U1 明日套餐、U2 历史归档、U3 团长邀请落地）
 * 契约：《接口规范 v1.0》§3.1
 */
import type {
  HomeDailyResult,
  HomeHistoryItem,
  LeaderInviteLanding,
  PageResult,
} from '@abox/shared-types';

import { http, query } from './request';

/**
 * U1 · 明日套餐
 * @param mealDate 指定出餐日（`YYYY-MM-DD`）；缺省 = 服务端「明日」
 * @param options 透传给请求层：best-effort 旁路取数（如战报卡的截单倒计时，取不到
 *                就整行隐藏）请传 `{ keepAuthState: true }` —— 它无权裁决登录态的有效性，
 *                语义见 `api/request.ts` 的 `RequestOptions.keepAuthState`。
 *                ⚠️ 首页 `pages/index/index`、下单页 `pages/order-create/order-create`
 *                走主路径，保持默认。
 */
export function fetchDaily(
  mealDate?: string,
  options: { keepAuthState?: boolean } = {},
): Promise<HomeDailyResult> {
  return http.get<HomeDailyResult>(`/home/daily${query({ mealDate })}`, options);
}

/**
 * U2 · 历史套餐归档（出餐日 ≤ 今日，倒序）
 *
 * ⚠️ **端上暂不展示**（M5-17）：首页已按「保持简单」的要求移除「往日这盒」版块，
 *    本函数因此当前**无调用方**。保留而非删除，理由有二：
 *    ① 它是 M1 的既有验收点（《接口规范》§3.1 U2 仍在册）；
 *    ② 日后要做「历史 / 我的往期」入口时，聚合逻辑（含份数统计）可直接复用，
 *       不必重新拼一遍。
 *    配套的服务端说明见 `MealService.history` 头注。
 */
export function fetchHistory(page = 1, pageSize = 20): Promise<PageResult<HomeHistoryItem>> {
  return http.get<PageResult<HomeHistoryItem>>(`/home/history${query({ page, pageSize })}`);
}

/**
 * U3 · 团长邀请落地（免登录，只读）
 *
 * ⚠️ 调用点**仍需**显式传 `{ keepAuthState: true }`：`mp:no-bare-call` 是静态闸门，
 *    只认页面调用点括号里的 flag，看不见这里。本接口是公开只读信息，
 *    无权裁决登录态是否有效 —— 不能因为一次邀请查询失败就触发重登、清 session。
 */
export function fetchInviteLanding(
  leaderCode: string,
  options: { keepAuthState?: boolean } = {},
): Promise<LeaderInviteLanding> {
  return http.get<LeaderInviteLanding>(`/leader/invite/${encodeURIComponent(leaderCode)}`, {
    auth: false,
    keepAuthState: true,
    ...options,
  });
}

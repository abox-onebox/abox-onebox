/**
 * api/leader-finance —— 团长端「财务域」（M2 · L10–L13）
 * 契约：《接口规范 v1.0》§4.4「佣金与提现」
 *
 * ⚠️ 金额口径（§1.6）：本文件**出参一律为整数分**（字段名以 `Fen` 结尾）；
 *    唯一例外是 **L12 入参 `amount` 用「元」**（与实体 `DECIMAL(12,2)` 一致）
 *    —— 端上提交前用 `yuanToFen` 之外的**元**数值直接传，切勿把分当元传。
 *
 * ⚠️ C11 出款口径：一期 `payoutChannel = 'FLEX_MANUAL'`，佣金走**灵活用工平台**
 *    代发并代扣个税；**不接**微信「商家转账到零钱」。
 */
import type { LeaderLevel } from '@abox/shared-types';

import { http, query } from './request';

/**
 * 注意：L11 出参的 `payoutChannel` 实际值为**大写** `'FLEX_MANUAL'`（配置默认值），
 * 与 `@abox/shared-types` 里 `PayoutChannel` 枚举的**小写** `'flex_manual'` 不同源。
 * 端上只做展示，不参与判断，故此处用 `string` 以免类型谎报。
 */

// ---------------------------------------------------------------------------
// L10 · 佣金明细
// ---------------------------------------------------------------------------

export interface LeaderCommissionItem {
  id: number;
  orderNo: string;
  /** `YYYY-MM-DD` */
  mealDate: string;
  /** 结算时的等级快照 */
  leaderLevel: LeaderLevel;
  /** 小数快照，如 0.09 */
  rate: number;
  /** 计佣基数（整数分） */
  baseAmountFen: number;
  /** 计入份数（实发） */
  quantity: number;
  /** 佣金（整数分）；`type='reversal'` 时为**负数** */
  amountFen: number;
  type: 'normal' | 'reversal';
  /** 结算态 */
  status: 'pending' | 'settled' | 'cancelled';
  /** 代扣个税（整数分，当前恒 0，由灵活用工平台回传） */
  taxWithheldFen: number;
  /** UTC ISO；未结算 → null */
  settledAt: string | null;
  /** UTC ISO */
  createdAt: string;
}

export interface LeaderCommissionSummary {
  range: 'day' | 'month';
  /** `YYYY-MM-DD`（含首） */
  startDate: string;
  /** `YYYY-MM-DD`（含尾） */
  endDate: string;
  /** 正常入账合计（整数分，正） */
  earnedFen: number;
  /** 冲销合计（整数分，⚠️ **负数**） */
  reversedFen: number;
  /** 净额 = earned + reversed（整数分） */
  netFen: number;
  /** 计入份数（仅 normal） */
  quantity: number;
  level: LeaderLevel;
  levelLabel: string;
  rate: number;
}

export interface LeaderCommissionsData {
  /** 全量统计，**不受分页影响** */
  summary: LeaderCommissionSummary;
  list: LeaderCommissionItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

export interface LeaderCommissionQuery {
  range?: 'day' | 'month';
  /** `YYYY-MM-DD`；缺省 = 今日。`month` 时取该月整月 */
  date?: string;
  page?: number;
  pageSize?: number;
}

/**
 * L10 · 佣金明细（含按日/按月汇总）
 *
 * @param options 透传给请求层：best-effort 旁路取数（如只取 `summary` 的计数请求）
 *                请传 `{ keepAuthState: true }` —— 它无权裁决登录态的有效性，
 *                语义见 `api/request.ts` 的 `RequestOptions.keepAuthState`。
 *                ⚠️ 佣金页 `pages/leader/commission` 走主路径，保持默认。
 */
export function fetchCommissions(
  params: LeaderCommissionQuery = {},
  options: { keepAuthState?: boolean } = {},
): Promise<LeaderCommissionsData> {
  return http.get<LeaderCommissionsData>(
    `/leader/commissions${query({
      range: params.range,
      date: params.date,
      page: params.page,
      pageSize: params.pageSize,
    })}`,
    options,
  );
}

// ---------------------------------------------------------------------------
// L11 · 团长余额
// ---------------------------------------------------------------------------

export interface LeaderBalanceData {
  /** 可用余额（整数分）—— 真源 `ab_balance`（`ab_team_leader.balance` 已于 M4-4 停用为历史字段） */
  balanceFen: number;
  /** 冻结金额（整数分）：提现申请即冻结，终态才释放 */
  frozenFen: number;
  /** 待结算佣金（整数分） */
  pendingCommissionFen: number;
  /** 累计收入（整数分） */
  totalInFen: number;
  /** 累计支出（整数分） */
  totalOutFen: number;
  /** 累计已提现（整数分，团长维度快照） */
  withdrawnFen: number;
  /** 在途提现单数（仅统计 `pending`） */
  inFlightCount: number;
  /**
   * 最低提现额（整数分）—— **缺省 0 = 不限起提**
   *
   * ⚠️ 真源是 D3 定稿（2026-10-26 用户拍板）与项目负责人 2026-10-27 裁定，
   *    **不是**《接口规范 v1.0》（09-14）的旧口径「≥ ¥10.00 / `minWithdrawFen: 1000`」——
   *    那个值已被取代，本字段在缺省配置下就是 0。
   *    「不限」不等于「¥0 也能提」：地板 ¥0.01 由后端 DTO `@Min(0.01)` 兜住。
   *    同文件下提现入参的口径说明见 {@link WithdrawApplyPayload} 的 `amount` 注释。
   */
  minWithdrawFen: number;
  /** `balanceFen >= minWithdrawFen` */
  canWithdraw: boolean;
  level: LeaderLevel;
  levelLabel: string;
  rate: number;
  /** 出款通道（一期 `'FLEX_MANUAL'`） */
  payoutChannel: string;
}

/**
 * L11 · 余额（提现 / 消费前的可用额）
 *
 * @param options 透传给请求层：best-effort 旁路取数（如佣金页顶部那张余额卡片，
 *                刷不出来只影响那一格）请传 `{ keepAuthState: true }` ——
 *                它无权裁决登录态的有效性，
 *                语义见 `api/request.ts` 的 `RequestOptions.keepAuthState`。
 *                ⚠️ 提现页 `pages/leader/withdraw`、流水页 `pages/leader/balance-log`
 *                走主路径，保持默认。
 */
export function fetchLeaderBalance(
  options: { keepAuthState?: boolean } = {},
): Promise<LeaderBalanceData> {
  return http.get<LeaderBalanceData>('/leader/balance', options);
}

// ---------------------------------------------------------------------------
// L12 · 提现申请
// ---------------------------------------------------------------------------

export interface WithdrawApplyPayload {
  /** ⚠️ 单位**元**（不是分）；最低见 `ab_config.commission.min_withdraw`（**默认 0 = 不限起提**，2026-10-27 项目负责人裁定；取消旧口径 ¥10.00） */
  amount: number;
  /** 缺省取团长已绑定的收款方式 */
  receiveType?: 'bank' | 'alipay';
  receiveAccount?: string;
  receiveName?: string;
}

export interface LeaderWithdrawApplyData {
  id: number;
  /** `WD` + yyyyMMdd + 8 位 */
  withdrawNo: string;
  /** 申请金额（整数分） */
  amountFen: number;
  /** 恒为 `pending` */
  status: 'pending';
  /** 恒为「待审批」 */
  statusText: string;
  /** `'FLEX_MANUAL'` */
  payoutChannel: string;
  receiveType: 'bank' | 'alipay';
  /** **已脱敏**，如 `6222****0123` */
  receiveAccount: string;
  tips: string;
}

/**
 * L12 · 提现申请
 *
 * ⚠️ **必须传 `Idempotency-Key`**（服务端强制）：提现属资金操作，缺失 → `10001`。
 *    重复提交 → `10006` + 首次结果（端上按成功处理，且**不会重复冻结**）。
 *
 * 关键错误码：`40003` 低于最低额（`data.minFen` 附最低额）/ `40007` 未绑定收款方式
 *            / `50004` 可提现余额不足。
 */
export function applyWithdraw(
  payload: WithdrawApplyPayload,
  idempotentKey: string,
): Promise<LeaderWithdrawApplyData> {
  return http.post<LeaderWithdrawApplyData>(
    '/leader/withdraw',
    { ...payload } as Record<string, unknown>,
    { idempotentKey },
  );
}

// ---------------------------------------------------------------------------
// L13 · 提现记录
// ---------------------------------------------------------------------------

export interface LeaderWithdrawalItem {
  id: number;
  withdrawNo: string;
  /** 申请金额（整数分） */
  amountFen: number;
  /** 代扣个税（整数分，当前恒 0） */
  taxWithheldFen: number;
  /** 实际到账（整数分） */
  actualFen: number;
  status: 'pending' | 'approved' | 'paying' | 'success' | 'rejected' | 'failed';
  /** 待审批 / 已批准 / 打款中 / 已到账 / 已驳回 / 打款失败 */
  statusText: string;
  payoutChannel: string;
  /** 灵活用工平台批次号（人工期为空） */
  payoutBatchNo: string | null;
  /**
   * 微信「商家转账」待确认收款凭据（**只有 `paying` 且未收口时非空**）
   *
   * 团长须在 24 小时内用它拉起收款页，否则单据自动撤销、资金退回平台。
   */
  packageInfo?: string | null;
  /** 拉起收款页的商户号（仅待确认收款时下发；端上拿不到自己的商户号） */
  transferMchId?: string | null;
  /** 拉起收款页的商户 AppID（与商户号同源下发，端上不自行探测） */
  transferAppId?: string | null;
  receiveType: 'bank' | 'alipay';
  /** 已脱敏 */
  receiveAccount: string;
  failReason: string | null;
  auditRemark: string | null;
  /** UTC ISO */
  paidAt: string | null;
  /** UTC ISO */
  createdAt: string;
}

export interface LeaderWithdrawalsData {
  list: LeaderWithdrawalItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

export interface LeaderWithdrawalsQuery {
  /** 按状态过滤（6 态之一） */
  status?: string;
  page?: number;
  pageSize?: number;
}

/** L13 · 提现记录（分页） */
export function fetchWithdrawals(
  params: LeaderWithdrawalsQuery = {},
): Promise<LeaderWithdrawalsData> {
  return http.get<LeaderWithdrawalsData>(
    `/leader/withdrawals${query({
      status: params.status,
      page: params.page,
      pageSize: params.pageSize,
    })}`,
  );
}

// ---------------------------------------------------------------------------
// L20–L23 · 「自动到账」授权（免确认收款，2026-12-15 接端）
//
// ⚠️ 授权是**可选**的：不开通则仍是逐笔「立即收款」的确认模式。
//    四个接口全部挂在 `/leader` 前缀 + LeaderGuard 下。
// ⚠️ `packageInfo` 只出现在 L21 的应答里（一次性凭据），状态接口 L20/L22/L23 刻意不下发。
// ---------------------------------------------------------------------------

/** 授权状态：未申请 / 等团长在微信点同意 / 已生效 / 已解除或超期 */
export type PayoutAuthState = 'NONE' | 'WAIT_USER_CONFIRM' | 'TAKING_EFFECT' | 'CLOSED';

export interface PayoutAuthView {
  state: PayoutAuthState | string;
  /** 是否已开通自动到账（每笔佣金无需再点收款） */
  authorized: boolean;
  /** 转账通道是否可用；false 时端上不展示开通入口 */
  available: boolean;
  /** 本地是否已存到微信授权单号（不返回原值） */
  hasAuthorizationId: boolean;
  /** UTC ISO */
  authorizedAt: string | null;
  /** 给团长看的一句话说明 */
  note: string;
}

export interface ApplyPayoutAuthView {
  state: PayoutAuthState | string;
  authorized: boolean;
  /** 拉起微信授权页的 `package_info`；已生效或 mock 时为 null */
  packageInfo: string | null;
  mchId: string | null;
  appId: string | null;
  note: string;
}

/** L20 · 查询「自动到账」授权状态 */
export function fetchPayoutAuthorization(): Promise<PayoutAuthView> {
  return http.get<PayoutAuthView>('/leader/payout-authorization');
}

/** L21 · 申请「自动到账」授权（返回拉起授权页的三件套；24h 内重复调用复用原单） */
export function applyPayoutAuthorization(): Promise<ApplyPayoutAuthView> {
  return http.post<ApplyPayoutAuthView>('/leader/payout-authorization', {});
}

/** L22 · 刷新授权状态（回调丢失时向微信查单兜底；有副作用故用 POST） */
export function syncPayoutAuthorization(): Promise<PayoutAuthView> {
  return http.post<PayoutAuthView>('/leader/payout-authorization/sync', {});
}

/** L23 · 解除「自动到账」授权（回到逐笔确认） */
export function revokePayoutAuthorization(): Promise<PayoutAuthView> {
  return http.delete<PayoutAuthView>('/leader/payout-authorization');
}

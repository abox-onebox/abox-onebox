/**
 * 提现单状态机（`ab_withdraw.status`）
 *
 * 依据：《接口规范 v1.0》§4.4 L12/L13（团长提现申请 / 提现记录）
 *      + §6.5 D45/D46（后台提现审批）
 *      + C11（佣金出款走灵活用工平台，代扣代缴个税；一期 FLEX_MANUAL 人工登记）
 *
 * 流转：
 *   pending → approved → paying → success          （正常）
 *   pending → rejected                              （审批驳回，解冻余额）
 *   approved/paying → failed                        （打款失败，解冻余额，可重新申请）
 *
 * ⚠️ 只有 `pending/approved/paying` 占用（冻结）可用余额；
 *    `success` 转已提现（withdrawn_amount），`rejected/failed` 原路解冻。
 */
export enum WithdrawStatus {
  /** 待审批（申请已提交，余额已冻结） */
  PENDING = 'pending',
  /** 已批准（后台审批通过，待生成出款批次） */
  APPROVED = 'approved',
  /** 打款中（已提交灵活用工平台 / 人工转账处理中） */
  PAYING = 'paying',
  /** 已到账（税后金额已入团长账户） */
  SUCCESS = 'success',
  /** 已驳回（审批不通过，余额解冻） */
  REJECTED = 'rejected',
  /** 打款失败（通道异常，余额解冻） */
  FAILED = 'failed',
}

/** 提现状态 → 端上文案（团长侧与后台侧同文案，便于对账） */
export const WITHDRAW_STATUS_VIEW: Record<WithdrawStatus, string> = {
  [WithdrawStatus.PENDING]: '待审批',
  [WithdrawStatus.APPROVED]: '已批准',
  [WithdrawStatus.PAYING]: '打款中',
  [WithdrawStatus.SUCCESS]: '已到账',
  [WithdrawStatus.REJECTED]: '已驳回',
  [WithdrawStatus.FAILED]: '打款失败',
};

/** 占用（冻结）余额的状态集合 —— 申请提交即冻结，终态才释放 */
export const WITHDRAW_FROZEN_STATUS: WithdrawStatus[] = [
  WithdrawStatus.PENDING,
  WithdrawStatus.APPROVED,
  WithdrawStatus.PAYING,
];

/**
 * 收款方式
 *
 * ⭐ 2026-12-10：新增 `WECHAT`（微信零钱），并成为**唯一可选值**。
 *
 * 背景：佣金出款改走微信「商家转账·佣金报酬」⇒ 钱直接进团长微信零钱，
 * 不需要银行卡号/支付宝账号。平台又没走灵活用工（无第三方代发），
 * 故 `BANK` / `ALIPAY` **暂停使用**（保留枚举值只为解释历史单据——
 * 库里已有农行卡的提现单不能变成「未知收款方式」）。
 *
 * ⛔ 别因为看到这两个值还在枚举里，就以为还能选。真正的闸门在
 *    `withdraw.service.apply()`（写死 `WECHAT`），不在这里。
 */
export enum ReceiveType {
  /** 微信零钱（商家转账到零钱）· 当前唯一可用 */
  WECHAT = 'wechat',
  /** 银行卡 · 暂停（仅历史单据） */
  BANK = 'bank',
  /** 支付宝 · 暂停（仅历史单据） */
  ALIPAY = 'alipay',
}

export const RECEIVE_TYPE_VIEW: Record<ReceiveType, string> = {
  [ReceiveType.WECHAT]: '微信零钱',
  [ReceiveType.BANK]: '银行卡（已停用）',
  [ReceiveType.ALIPAY]: '支付宝（已停用）',
};

/** 提现单号前缀（与 `common/utils/order-no.ts` 的 genWithdrawNo 对应） */
export const WITHDRAW_NO_PREFIX = 'WD';

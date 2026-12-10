/**
 * 团长佣金出款通道抽象 · **微信「商家转账」（新版 /v3/fund-app/mch-transfer）**
 *
 * ## 为什么平台自己发钱，而不是委托灵活用工平台（C11 变更 · 2026-12-10）
 *
 * 原设计（交接包 v1.3 · C11）假设：佣金由灵活用工平台代发，个税由平台代扣代缴，
 * 平台付 6%–8% 服务费，换来「不用自己申报」。2026-12 税务侧核查后该前提**不成立**：
 *
 *   · 税总 2025 年第 16 号公告把从业人员劳务报酬统一到**累计预扣法**
 *     （累计费用=收入×20% + 累计减除费用=5000×连续月份数）；
 *   · ⇒ 月佣金 ≤6250 元者，**预扣个税精确为 0**（6250×80%=5000，正好被减除费用吃掉）；
 *   · 本平台团长月佣金在 2–310 元量级，**永远碰不到这条线**。
 *
 * 也就是说：串灵活用工平台，**税还是 0，却要照付 6.9% 服务费**（相当于把佣金总额再赔一遍），
 * 而且钱要绕一圈才到团长手里。故改为平台自营扣缴 + 平台自己打款。
 *
 * ## 与 `flex-payout` 抽象的关系（刻意不复用）
 *
 * `FlexPayoutProvider` 的 `PayoutRecord` 用**手机号**识别收款人、按**批次**结算；
 * 微信商家转账用 **openid** 识别、**单笔**发起。硬套要把两套语义揉进一个接口，
 * 结果是两边都别扭。故新建本抽象；`flex-payout` 保持原样（它仍是 `FLEX_API` 二期占位）。
 *
 * ## ⛔ 幂等铁则（微信原文）
 *
 * 「发起转账接口遇到新的错误码，**务必不要换单重试**，需通过商户单号查询转账单，
 *   明确为『失败』后再更换商户订单号重试。否则会有重复转账的资金风险。」
 *
 * ⇒ `outBillNo` **必须**是提现单号（`ab_withdraw.withdraw_no`，如 `WD2026121088933545`）：
 *   ① 天然唯一；② 只含大写字母与数字，符合微信字符集；③ 同号重发微信自己去重。
 *   ⛔ **不能**用 `payoutBatchNoOf()` 的 `PB{yyyyMMdd}` —— 那是按天，同一天多笔会撞号，
 *   重试时换号 = 直接二次出款。
 */
export const WX_TRANSFER_PROVIDER = Symbol('WX_TRANSFER_PROVIDER');

export interface TransferInput {
  /** 商户单号（= 提现单号，幂等键；只允许数字与大小写字母） */
  outBillNo: string;
  /** 收款人 openid（`ab_user.openid`，团长本人） */
  openid: string;
  /** 转账金额（分） */
  amountFen: number;
  /** 转账备注（用户零钱明细里可见） */
  remark: string;
  /**
   * 收款人真实姓名（**≥2000 元必填**）
   *
   * 传了微信会校验「openid 与姓名是否一致」——这是唯一能挡住「openid 绑错人」的闸门；
   * 但传了就必须加密并带 `Wechatpay-Serial` 头，故做成可选（由配置开关）。
   * ⚠️ 不传的代价：**申请不了电子回单**，而回单正是企业所得税 5% 扣除限额的凭证附件。
   */
  userName?: string;
  /**
   * 转账场景报备信息（**「佣金报酬」场景 1005 强制两条**，其他场景通常不需要）
   *
   * 微信原文：`transfer_scene_report_infos` 在佣金报酬场景下「需固定传两条明细」，
   * `info_type` 必须分别是「岗位类型」与「报酬说明」，各 1–15 / 1–32 字符。
   * ⛔ 不传会直接 `PARAM_ERROR` —— 报错信息不会告诉你「少了两条报备」，
   *    只会给一个笼统的参数错误，很容易被误判成「签名/证书有问题」。
   * 未提供时由 provider 按场景 ID 生成默认值（见 `defaultSceneReportInfos`）。
   */
  reportInfos?: Array<{ infoType: string; infoContent: string }>;
}

/**
 * 转账单状态（微信 `state` 原样，未知值一律归 `UNKNOWN`）
 *
 * ⭐ `UNKNOWN` 是**本地兜底**，与「失败」**语义不同**：
 *   前者是「我没看懂/没拿到」，后者是「微信明确说这笔没成」。
 *   把 `UNKNOWN` 当失败去解冻，会让一笔其实已受理的转账被平台判定为失败 ——
 *   团长收了钱、平台账上却退回可用余额，那是**凭空多出一笔负债**。
 */
export type WxTransferState =
  'WAIT_USER_CONFIRM' | 'TRANSFERING' | 'SUCCESS' | 'FAIL' | 'CANCELING' | 'CANCELLED' | 'UNKNOWN';

export interface TransferResult {
  /** 微信转账单号（对账用；受理成功但缺失属异常形态，只告警不抛） */
  billNo?: string;
  state: WxTransferState;
  /**
   * 用户确认收款凭据（`WAIT_USER_CONFIRM` 时非空）
   *
   * 新版商家转账**默认要用户在小程序内确认收款**（合规要求），商户端只能把
   * 这串交给前端 `wx.requestMerchantTransfer` 拉起收款页 ⇒ 端上「提现记录」必须
   * 多一个「点我收款」状态。没有这串就等于「钱发出去了、团长不知道去哪领」。
   */
  packageInfo?: string;
  raw?: unknown;
}

export interface TransferQueryResult {
  /** 微信侧能否查到这笔单（false = 明确不存在，**不是**查询失败） */
  found: boolean;
  state: WxTransferState;
  billNo?: string;
  failReason?: string;
  raw?: unknown;
}

export interface TransferNotifyResult {
  outBillNo: string;
  billNo?: string;
  state: WxTransferState;
  /** 仅 `SUCCESS` 为 true —— 与 `state` 冗余是有意的：调用方不该自己写字符串比较 */
  success: boolean;
  failReason?: string;
  raw?: unknown;
}

/** 「佣金报酬」场景的固定场景 ID（微信文档：此参数值为固定值，请传入 1005） */
export const TRANSFER_SCENE_COMMISSION = '1005';

/**
 * 按场景 ID 生成默认报备信息
 *
 * 「佣金报酬」（1005）强制两条、`info_type` 固定为「岗位类型」+「报酬说明」；
 * 其他场景（如 1001 现金营销）当前不需要报备 ⇒ 返回空数组，请求体里不带该字段。
 *
 * ⚠️ 岗位名称别写死成「外卖员」抄官方示例：微信审核时会核对「报备的岗位」
 *    与「申请场景时提交的资料」是否对得上。默认「团长」匹配本平台实际，
 *    但允许用 env 覆盖 —— 万一审核资料里写的是「推广员」，不用改代码重发版。
 */
export function defaultSceneReportInfos(
  sceneId: string,
  jobType: string,
  jobDesc: string,
): Array<{ infoType: string; infoContent: string }> {
  if (sceneId !== TRANSFER_SCENE_COMMISSION) return [];
  return [
    { infoType: '岗位类型', infoContent: jobType },
    { infoType: '报酬说明', infoContent: jobDesc },
  ];
}

export abstract class WxTransferProvider {
  abstract get isMock(): boolean;

  /**
   * 发起转账
   *
   * ⛔ **契约**：「没拿到明确答复」必须**抛异常**，不得返回 `state:'FAIL'`。
   *    返回 FAIL 会让上层立刻解冻 —— 而微信可能其实已经受理（甚至已到账）。
   *
   * @throws Error 通道不可用 / 网络异常 / 验签失败（调用方按「可重试、勿换单」处理）
   */
  abstract transfer(input: TransferInput): Promise<TransferResult>;

  /** 按商户单号查（幂等重试前必须先调它，见文件头铁则） */
  abstract query(outBillNo: string): Promise<TransferQueryResult>;

  /** 解析并验签转账结果通知（`/pay/transfer-notify`） */
  abstract parseNotify(
    headers: Record<string, unknown>,
    rawBody: string,
  ): Promise<TransferNotifyResult>;
}

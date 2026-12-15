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

/**
 * 清洗「用户展示名称」（`user_display_name`）
 *
 * 微信规则：`user_display_name` 仅支持 3 字节 UTF-8 字符，**不能包含表情符号或控制字符**。
 * 实测 2026-12-15：「巡礼之年 大路」中间那个**普通空格**被微信判成控制字符，
 * 接口直接 HTTP 400 PARAM_ERROR（`/body/user_display_name` 字符串规则校验失败）——
 * 于是团长只看到一句「微信商家转账未受理」，完全看不出是名字里带空格。
 *
 * ⇒ 只保留：CJK 汉字（含扩展 A）+ ASCII 字母/数字；空格、全角空格、标点、表情、
 *   控制字符、零宽字符、代理对（4 字节 emoji）一律剔除。
 *   剔除后为空则用 `fallback`（调用方传入带唯一性的兜底名，不能为空串）。
 *
 * ⚠️ 必须在发请求**之前**做（provider 的 `authorize` 与服务层各调一次，幂等）：
 *    这是微信的字段级规则，本地不拦就会变成一团「未受理」的玄学报错。
 */
export function sanitizeUserDisplayName(raw: unknown, fallback = 'ABox一盒团长'): string {
  const s = typeof raw === 'string' ? raw : '';
  let kept = '';
  // Array.from 按 code point 迭代：代理对（emoji）整体是一项、落不进区间即被丢弃，
  // 不会像 slice 那样把 emoji 截成半个代理字符。
  for (const ch of Array.from(s)) {
    const cp = ch.codePointAt(0) ?? 0;
    const asciiAlnum =
      (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
    const cjk = (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf);
    if (asciiAlnum || cjk) kept += ch;
  }
  // 微信 string(32) 按字符计；保留结果全是 BMP 字符，直接按码点截断即可
  const trimmed = Array.from(kept).slice(0, 32).join('');
  return trimmed || fallback;
}

/**
 * 免确认收款授权状态（微信 `state` 原样，未知归 `UNKNOWN`）
 *
 * ⭐ `TAKING_EFFECT` = 授权已生效，**后续转账可不再让用户点收款**。
 *    这是解决「每笔都要团长点一次、点不到就来问」的唯一官方途径。
 * ⚠️ `WAIT_USER_CONFIRM` 的授权单 **24 小时**内不确认即失效，
 *    且同一用户在同一场景最多 5 个「待确认 + 已生效」授权单 —— 超了会 `INVALID_REQUEST`。
 */
export type WxAuthState = 'WAIT_USER_CONFIRM' | 'TAKING_EFFECT' | 'CLOSED' | 'UNKNOWN';

/** 申请免确认收款授权（`POST /v3/fund-app/mch-transfer/user-confirm-authorization`） */
export interface AuthorizeInput {
  /** 商户侧授权单号（≤32，系统内唯一；**一个用户对应唯一生效授权**） */
  outAuthorizationNo: string;
  openid: string;
  /** 授权详情里展示的「开通账号」名称（≤32，微信要求必填，不支持表情） */
  userDisplayName: string;
  /** 授权结果回调（HTTPS、公网、不带参数）——授权成功靠它回传 `authorization_id` */
  notifyUrl: string;
}

export interface AuthorizeResult {
  state: WxAuthState;
  /**
   * 拉起「免确认收款授权页」的凭据
   *
   * ⚠️ 与转账的 `package_info` **同样只在应答里出现一次**，且同样用
   *    `wx.requestMerchantTransfer` 拉起 —— 只是微信渲染成「授权」而不是「收款」。
   */
  packageInfo?: string;
  authorizationId?: string;
  raw?: unknown;
}

export interface AuthorizationQueryResult {
  found: boolean;
  state: WxAuthState;
  authorizationId?: string;
  raw?: unknown;
}

/** 授权结果通知（`event_type = MCHTRANSFER.AUTHORIZATION.CONFIRMED`） */
export interface AuthorizationNotifyResult {
  outAuthorizationNo: string;
  authorizationId?: string;
  state: WxAuthState;
  /** 仅 `TAKING_EFFECT` 为 true（调用方不该自己比较字符串） */
  effective: boolean;
  raw?: unknown;
}

/**
 * 「用户授权后转账」入参
 *
 * ⛔ 与 `TransferInput` 的差别：**没有 openid**。收款人由授权单决定
 *    （文档 body 里就没有 openid 字段），多传只会 `PARAM_ERROR`。
 */
export interface AuthorizedTransferInput extends Omit<TransferInput, 'openid'> {
  /** 微信免确认收款授权单号（授权回调里拿到的那个） */
  authorizationId: string;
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

  // ==========================================================================
  // 免确认收款授权（2026-12-14）
  //
  // 解决的是运营侧真实痛点：确认模式下**每一笔**佣金都要团长进小程序点「立即收款」，
  // 而那个按钮在提现记录第三屏，团长找不到就来问，客服触点随团长数线性增长。
  // 授权一次之后，转账直接进零钱 —— 没有 24 小时过期，也没有「点了没看见」。
  // ==========================================================================

  /**
   * 申请免确认收款授权
   *
   * @throws Error 通道不可用 / 网络异常 / 微信拒绝（调用方按「未创建」处理，可换号重试）
   */
  abstract authorize(input: AuthorizeInput): Promise<AuthorizeResult>;

  /** 查授权结果（回调丢了时的兜底；保留期 30 天） */
  abstract queryAuthorization(outAuthorizationNo: string): Promise<AuthorizationQueryResult>;

  /** 解除授权（后台「取消自动到账」用；解除后该用户回到确认模式） */
  abstract revokeAuthorization(outAuthorizationNo: string): Promise<void>;

  /**
   * 用户授权后转账 —— **无需用户确认，直接到零钱**
   *
   * ⛔ 幂等键仍是 `outBillNo`（提现单号）；返回 `SUCCESS` 才算成功，
   *    其余状态一律按「非终态/需查单」处理，不得据此解冻。
   */
  abstract transferByAuthorization(input: AuthorizedTransferInput): Promise<TransferResult>;

  /** 解析并验签授权结果通知（`/pay/authorization-notify`） */
  abstract parseAuthorizationNotify(
    headers: Record<string, unknown>,
    rawBody: string,
  ): Promise<AuthorizationNotifyResult>;
}

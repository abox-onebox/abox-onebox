/**
 * api/leader —— 团长端「身份 / 资料 / 工作台 / 分享 / 推荐 / 退出」（M2 · L1–L3、L14–L18、L20–L22）
 * 契约：《接口规范 v1.0》§4.5「团长管理」/ §4.1「工作台」/ §4.6「分享与晋级」
 *
 * 兄弟模块：
 *   · `api/leader-order.ts`   —— L4–L9（订单聚合 / 代退 / 取餐确认一键分发）
 *   · `api/leader-finance.ts` —— L10–L13（佣金 / 余额 / 提现）
 *   · `api/support.ts`        —— U17 客服入口（一期 = 客服微信号，人工处理）
 *
 * ⚠️ 除 `applyLeader` 外，全部端点都需**在职团长**身份：
 *    服务端 `LeaderGuard` 会在 JWT 之后再查一次 `ab_team_leader`，
 *    故端上不能用本地缓存的 `isLeader` 当授权凭据（token 7 天内团长可能被停职）。
 */
import type { LeaderLevel } from '@abox/shared-types';

import { http } from './request';

// ---------------------------------------------------------------------------
// L1 · 今日战报工作台
// ---------------------------------------------------------------------------

/** 工作台 · 今日战报 */
export interface WorkbenchToday {
  /** `YYYY-MM-DD` */
  mealDate: string;
  /** 有效订单数（已排除 cancelled） */
  orderCount: number;
  /** 份数（已排除 cancelled） */
  quantity: number;
  /** 退款中的单数（refund_applying + refunding + refunded） */
  refundCount: number;
  /** 成交额（整数分） */
  amountFen: number;
  /** 已确认分发份数（= 计佣基数） */
  completedQuantity: number;
  /** 佣金（整数分）= completedQuantity × 配置单价 × rate */
  commissionFen: number;
  level: LeaderLevel;
  /** 见习 / 正式 / 金牌 / 首席 */
  levelLabel: string;
  /** 小数，如 0.08 */
  rate: number;
}

/** 工作台 · 明日进度 */
export interface WorkbenchTomorrow {
  /** `YYYY-MM-DD` */
  mealDate: string;
  /** 份数 */
  orderedCount: number;
  /** 单数 */
  orderedOrders: number;
  /** 截单时刻，`+08:00` 带偏移 ISO（如 `2026-09-16T00:00:00+08:00`）；无截单配置 → null */
  cutoffAt: string | null;
  canOrder: boolean;
  /** 单价（整数分） */
  unitPriceFen: number;
}

/** 工作台 · 取餐点与配送 */
export interface WorkbenchPickup {
  /** `${办公楼名} ${楼层}` 拼接串；都可空 → null */
  point: string | null;
  buildingName: string | null;
  floor: string | null;
  status: 'pending' | 'called' | 'en_route' | 'arrived';
  /** 待叫车 / 已叫车 / 配送中 / 已送达 */
  statusText: string;
  /** 送达时刻 `HH:mm`（服务端按**生效时间轴**派生下发，端上只展示、不自造） */
  expectAt: string;
  /** `+08:00` 带偏移 ISO */
  expectAtIso: string | null;
  /** ⚠️ 注意：本字段是 **UTC ISO**（`....Z`），与上面的 `expectAtIso` 格式不同 */
  actualAt: string | null;
  driverName: string | null;
  driverPhone: string | null;
  plateNo: string | null;
}

/** 工作台 · 见习到期倒计时（2026-11-25 新增） */
export interface WorkbenchTrainee {
  /** 距见习失效还剩多少天（**北京日历日差**，非毫秒取整） */
  daysLeft: number;
  /** 失效日 `YYYY-MM-DD` */
  deadline: string;
  /** 是否已进入提醒窗口（`daysLeft <= warnDays`） */
  warn: boolean;
  /** 提醒窗口天数（服务端 `TRAINEE_WARN_DAYS`，当前 7） */
  warnDays: number;
}

export interface LeaderWorkbenchData {
  today: WorkbenchToday;
  tomorrow: WorkbenchTomorrow;
  pickup: WorkbenchPickup;
  /**
   * 见习到期倒计时。
   *
   * ⚠️ **可能为 `null`**（非见习 / 已停职 / 已过期 / 起算点缺失）——
   * 端上必须判空后再渲染，不要给它设默认值造出「还剩 0 天」的假提示。
   *
   * ⚠️ 这是**端内提示**，不是订阅消息：订阅消息一次性授权且模板已两次驳回，
   * 端内横幅才是稳达的那条。
   */
  trainee: WorkbenchTrainee | null;
}

/**
 * L1 · 团长工作台（今日战报 + 明日进度 + 取餐点）
 *
 * @param options 透传给请求层：best-effort 旁路取数（如只派生一个「待分发份数」）
 *                请传 `{ keepAuthState: true }` —— 它无权裁决登录态的有效性，
 *                语义见 `api/request.ts` 的 `RequestOptions.keepAuthState`。
 *                ⚠️ 工作台页 `pages/leader/workbench` 走主路径，保持默认。
 */
export function fetchWorkbench(
  options: { keepAuthState?: boolean } = {},
): Promise<LeaderWorkbenchData> {
  return http.get<LeaderWorkbenchData>('/leader/workbench', options);
}

// ---------------------------------------------------------------------------
// L2 / L3 · 分享中心与小程序码
// ---------------------------------------------------------------------------

export interface LeaderShareMaterialData {
  /** `LDR` + 4 位零填充 id，如 `LDR0001` */
  inviteCode: string;
  /** 小程序码 scene 参数，如 `l=12` */
  scene: string;
  /** 分享落地页路径（恒为 `pages/index/index`） */
  path: string;
  /** 分享参数串，如 `leaderCode=LDR0001` */
  shareQuery: string;
  title: string;
  desc: string;
  /** 海报素材（M5 素材库，当前恒 null） */
  posterUrl: string | null;
  /** 当前恒 null —— **不得伪造图片 URL** */
  qrcodeUrl: string | null;
  /** 当前恒 true（微信能力未接入时如实标记） */
  mock: boolean;
  tips: string;
}

/** L2 · 分享物料（邀请码 / 落地路径 / 文案） */
export function fetchShareMaterial(): Promise<LeaderShareMaterialData> {
  return http.get<LeaderShareMaterialData>('/leader/share');
}

// L3 `POST /leader/share/qrcode` 端上**刻意不提供封装函数**（2026-12-03 删除，删因写全）：
// ① 用户 2026-12-01 裁定分享「就一个方式＝分享卡片」（`pages/leader/share.vue:120`），
//    码图/海报没有端上入口 ⇒ 该导出恒 0 页面引用，`admin:coverage` 长期恒红；
// ② **后端端点与 `share.service.generateQrcode()` 保留** —— `scripts/e2e-m2.mjs:1085` 与
//    `:1476` 真在调它（含「退出团长后码图应失效」的断言），且它是码图能力的唯一出口；
// ③ 将来若要做海报合成，把这 6 行封装加回来即可（服务端宽度 clamp 与 mock 标记都已就绪）。

// ---------------------------------------------------------------------------
// L14–L18 · 团长档案 / 规则 / 协议 / 申请
// ---------------------------------------------------------------------------

/** 收款方式（与 L12 提现前置条件对应） */
export type PayoutType = 'bank' | 'alipay';

/** 团长档案（L14 / L17 出参） */
export interface LeaderProfile {
  id: number;
  userId: number;
  realName: string;
  phone: string;
  /** 楼层，如 `12F`（2026-09-15 裁定恢复该维度） */
  floor: string | null;
  buildingId: number;
  buildingName: string | null;
  level: LeaderLevel;
  /** 等级中文（见习 / 正式 / 金牌 / 首席），来源 = 服务端 LEADER_LEVEL_META */
  levelLabel: string;
  /** DECIMAL(5,4) 字符串，如 "0.1200" —— ⚠️ 字符串，不是 number */
  commissionRate: string;
  /** 1 在职 / 2 停职（tinyint，裁定① 以实体为准） */
  status: number;
  monthOrders: number;
  invitedFormalCount: number;
  /**
   * ⚠️ **已废弃 · 元 · 字符串**（如 `"0.00"`）。
   *
   * M4-4 起服务端已把它改为**取的 `ab_balance` 真值**（此前长期是
   * `ab_team_leader.balance` 这一「从未被写过」的列 → 显示种子里的死数字）。
   * 新代码请直接用下面的 `balanceFen`（**整数分**，与项目金额出参纪律一致），
   * 不要再用本字段做展示或判断。
   */
  balance: string;
  /** ⭐ 可用余额（**整数分**）· 真源 = `ab_balance` */
  balanceFen: number;
  /** 冻结额（**整数分**）· 提现占用 + 后台手工冻结 */
  frozenFen: number;
  totalOrders: number;
  /** ⚠️ **元 · 字符串** */
  totalCommission: string;
  agreedAt: string | null;
  agreeVersion: string | null;
  /** 收款方式（L12 提现前置条件；三者齐全才算已绑定） */
  payoutType: PayoutType | null;
  /** ⚠️ 已脱敏（如 `6217****0123`） */
  payoutAccount: string | null;
  payoutName: string | null;
  /** 三者齐全 → true（端上据此决定是否引导去绑卡） */
  payoutBound: boolean;
  /** 身份证号（脱敏回显，如 `110***********002X`）· 2026-12-10 */
  idCard: string | null;
  /** 库里有没有证件号（与 `payoutBound` 同一理由：脱敏值恒非空，不能当「已填」的证据） */
  idCardBound: boolean;
}

/** 单级佣金规则（L16） */
export interface LevelRuleItem {
  key: LeaderLevel;
  name: string;
  rate: number;
  condition: string;
}

/**
 * L16 `mine` —— ⚠️ **等级字段有三个，语义各不相同**（2026-09-18 修缺陷 #94）
 *
 * | 字段 | 含义 |
 * | --- | --- |
 * | `effectiveLevel` | **实际生效等级**（与 L11/L14 的 `level` 同源）→ 这才是「我的等级」 |
 * | `derivedLevel`   | **按本月业绩反推的「应处等级」**（晋级审计的输入）→ **不是**我的等级 |
 * | `nextLevel` / `progress` | 相对 **`effectiveLevel`** 的下一级与进度（`null` + `1` = 已达最高） |
 *
 * ⚠️ 旧出参只有一个 `level`（装的是 `derivedLevel`），与 L11/L14 的 `level` **同名不同义**：
 *    「首席但本月只做 7 单」会同时得到 `chief` 与 `trainee` → 端上**同屏两个等级**。
 *    故本类型里**不再有** `level` 这个字段 —— 名字自解释，误用才拦得住。
 * ⚠️ 进度**不要自己算**：服务端已按 `effectiveLevel` 在阶梯上推导完毕。
 */
export interface LevelRulesResult {
  levels: LevelRuleItem[];
  mine: {
    effectiveLevel: LeaderLevel;
    derivedLevel: LeaderLevel;
    monthOrders: number;
    invitedFormalCount: number;
    nextLevel: LeaderLevel | null;
    progress: number;
  };
  expireRule: string;
}

/** L17 申请入参 */
export interface ApplyLeaderPayload {
  buildingId: number;
  phone: string;
  /** 「公司 · 姓名」，与表 `real_name` 对应（必填） */
  realName: string;
  floor?: string;
  /** 已勾选同意的协议版本号；缺失 = 未勾选 → 服务端 10001 */
  agreementVersion: string;
  /**
   * 推荐码（可选）：经他人分享链接申请时回传。
   *   · `LDR…` 团长码 → 绑定 `inviter_leader_id`（团长推荐，晋级计入）；
   *   · `USR…` 用户码 → 绑定 `inviter_user_id`（非团长推荐，转正返券）。
   *   缺失 = 自荐（无邀请人，`channel='self'`）。
   */
  referralCode?: string;
}

export interface ApplyLeaderResult {
  isLeader: boolean;
  leader: LeaderProfile;
}

/** L17 · 申请成为团长（C3：勾选协议后**提交即生效**，无人工审核） */
export function applyLeader(payload: ApplyLeaderPayload): Promise<ApplyLeaderResult> {
  return http.post<ApplyLeaderResult>('/leader/apply', { ...payload } as Record<string, unknown>);
}

/**
 * L14 · 团长资料
 *
 * @param options 透传给请求层：best-effort 旁路取数（如楼宇页 / 战报页的等级卡片，
 *                刷不出来只影响那一格）请传 `{ keepAuthState: true }` ——
 *                它无权裁决登录态的有效性，
 *                语义见 `api/request.ts` 的 `RequestOptions.keepAuthState`。
 *                ⚠️ 资料页 `pages/leader/profile`、提现页 `pages/leader/withdraw`
 *                走主路径，保持默认。
 */
export function fetchLeaderProfile(
  options: { keepAuthState?: boolean } = {},
): Promise<LeaderProfile> {
  return http.get<LeaderProfile>('/leader/profile', options);
}

/**
 * L15 · 修改团长资料（手机号 / 楼层 / 收款方式）
 *
 * ⚠️ DTO 刻意**不含 `buildingId`**，且全局 `forbidNonWhitelisted: true` ——
 *    传了会被直接拒绝（`10001`）；办公楼变更需走后台审核。
 * ⚠️ `payoutAccount` 服务端**存全号、出参脱敏**（2026-12-09 起），回显的是脱敏值。
 */
export function updateLeaderProfile(payload: {
  phone?: string;
  floor?: string;
  payoutType?: PayoutType;
  payoutAccount?: string;
  payoutName?: string;
  /** 18 位身份证号（2026-12-10）· 不传 = 本次不改；传脱敏值会被服务端拒收 */
  idCard?: string;
}): Promise<LeaderProfile> {
  return http.put<LeaderProfile>('/leader/profile', { ...payload } as Record<string, unknown>);
}

/**
 * L16 · 4 级佣金规则 + C2 升级门槛（任一达标） + 我的晋级进度
 *
 * @param options 透传给请求层：best-effort 旁路取数（如佣金页的晋级规则区，
 *                刷不出来只影响那一块）请传 `{ keepAuthState: true }` ——
 *                它无权裁决登录态的有效性，
 *                语义见 `api/request.ts` 的 `RequestOptions.keepAuthState`。
 *                ⚠️ 资料页 `pages/leader/profile` 走主路径，保持默认。
 */
export function fetchLevelRules(
  options: { keepAuthState?: boolean } = {},
): Promise<LevelRulesResult> {
  return http.get<LevelRulesResult>('/leader/level-rules', options);
}

/** L18 · 勾选同意《团长合作协议》（补签 / 版本升级重签） */
export function signAgreement(
  agreementVersion: string,
): Promise<{ agreedAt: string | null; agreeVersion: string | null }> {
  return http.post<{ agreedAt: string | null; agreeVersion: string | null }>('/leader/agreement', {
    agreementVersion,
  });
}

// ---------------------------------------------------------------------------
// L21 / L22 · 推荐裂变与晋级（M2-2.9）
// ---------------------------------------------------------------------------

/** 我的推荐 · 单条明细（**不含手机号**，§1.6） */
export interface LeaderInviteItem {
  id: number;
  /** 被邀请人昵称（无手机号）—— 微信已不返回昵称，多为空或「微信用户」 */
  nickname: string;
  /** 被邀请人的取餐人称呼（2026-11-18）：昵称为空时团长靠这个认人 */
  recipientName: string | null;
  /** link 链接 / qrcode 小程序码 / poster 海报 / self 自荐 */
  channel: string;
  /** 绑定时间（UTC ISO，`....Z`） */
  bindAt: string;
  /** 是否已转正（正式及以上）—— C2 第二条件的计数值 */
  isFormal: boolean;
  /** 转正时间（未转正为 null） */
  formalAt: string | null;
  /** 被邀请人当前等级（未成为团长为 null） */
  inviteeLevel: LeaderLevel | null;
  /** 是否已成为团长 */
  isLeader: boolean;
}

export interface LeaderInvitesResult {
  summary: {
    /** 累计邀请人数（含未转正） */
    totalCount: number;
    /** 其中已转正（正式及以上） */
    formalCount: number;
    /** 尚在见习 */
    traineeCount: number;
  };
  list: LeaderInviteItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

/** L21 · 我的推荐列表（邀请明细 + 转正汇总） */
export function fetchMyInvites(page = 1, pageSize = 20): Promise<LeaderInvitesResult> {
  return http.get<LeaderInvitesResult>(
    `/leader/invites?page=${encodeURIComponent(String(page))}&pageSize=${encodeURIComponent(String(pageSize))}`,
  );
}

// ---------------------------------------------------------------------------
// U-B3 · 我的推荐中心（非团长也可推荐，2026-10-23 补）
// ---------------------------------------------------------------------------

/**
 * U-B3 · 我的推荐中心出参
 *
 * 任意登录用户（**不要求团长身份**）可读：
 *   · `referralCode` —— 自己的确定性 USR 码（如 `USR0001`），用于分享；
 *   · `referralLink` —— 推荐落地链接（`pages/leader-apply/leader-apply?ref=USRxxxx`），
 *     朋友经此申请成为团长后，归属按 `ab_leader_invite.inviter_user_id` 记录；
 *   · `list` —— 我推荐且已申请 / 已转正的人列表（与 L21 `LeaderInvitesResult` 同形）。
 */
export interface ReferralCenterResult {
  /** 自己的确定性 USR 码，如 `USR0001` */
  referralCode: string;
  /** 推荐落地链接（朋友经此申请成为团长后归属 `inviter_user_id`） */
  referralLink: string;
  /** 推荐列表（与 L21 `LeaderInvitesResult` 同形） */
  list: LeaderInvitesResult;
}

/** U-B3 · 我的推荐中心（任意登录用户可读，不要求团长身份） */
export function fetchReferral(): Promise<ReferralCenterResult> {
  return http.get<ReferralCenterResult>('/me/referral');
}

/** L22 · 晋级核算结果（服务端审计后**已落表**的指标） */
export interface LevelAuditResult {
  leaderId: number;
  /** 审计前等级 */
  before: LeaderLevel;
  /** 审计后等级（未升级则与 before 相同） */
  after: LeaderLevel;
  /** 是否发生升级 */
  promoted: boolean;
  /** 实算当月完成份数（已落表） */
  monthOrders: number;
  /** 实算介绍转正数（已落表） */
  invitedFormalCount: number;
  /** 当前费率（小数，如 0.1） */
  rate: number;
  /** 是否因本次核算把「被邀请人已转正」标记为真并回写了邀请人 */
  formalFlipped: boolean;
  /** 链式晋级：邀请人的审计结果（无邀请人则缺省） */
  inviterAudit?: LevelAuditResult;
}

/**
 * L22 · 重新核算我的晋级进度（月单 + 介绍转正 → 落表并升级）
 *
 * ⚠️ 服务端**只升不降**：不满足条件时不回落（降级只由见习失效任务与后台人工触发）。
 */
export function auditMyLevel(): Promise<LevelAuditResult> {
  return http.post<LevelAuditResult>('/leader/level/audit');
}

// ---------------------------------------------------------------------------
// L20 · 退出团长身份（M2-2.8）
// ---------------------------------------------------------------------------

/** 退出阻碍项（端上逐条引导用户先走完资金链路） */
export interface QuitBlocker {
  /** BALANCE_NOT_CLEARED / FROZEN_NOT_CLEARED / WITHDRAW_IN_FLIGHT / COMMISSION_PENDING */
  code: string;
  text: string;
  amountFen?: number;
  count?: number;
}

export interface QuitLeaderResult {
  /** 恒 false —— 端上据此把底部导航重渲染回 4 项 */
  isLeader: boolean;
  /** 恒 2（停职） */
  status: number;
  level: LeaderLevel;
  levelLabel: string;
  quitAt: string;
  /** 保留的历史资产（仍可在「我的」查看） */
  kept: {
    totalOrders: number;
    /** 元 · 字符串 */
    totalCommission: string;
    /** 元 · 字符串 */
    balance: string;
  };
  tips: string;
}

/**
 * L20 · 退出团长身份（停职保留档案）
 *
 * ⚠️ **必须传 `Idempotency-Key`**（服务端 `required: true`）：退出属状态变更，
 *    缺失 → `10001`；重复提交 → `10006` + 首次结果（端上按成功处理）。
 * ⚠️ 余额 / 冻结额未清零、有在途提现、有待结算佣金 → `20008`，
 *    `error.data.blockers` 给出逐条原因。
 */
export function quitLeader(
  payload: { reason?: string },
  idempotentKey: string,
): Promise<QuitLeaderResult> {
  return http.post<QuitLeaderResult>('/leader/quit', { ...payload } as Record<string, unknown>, {
    idempotentKey,
  });
}

import { http } from './request';
import type { PageResult } from './system';

/**
 * api/leader —— 后台团长管理（《接口规范 v1.0》§6.3 D19–D22 · 原型 P32）
 *
 * ⚠️ 与 `api/leader.ts`（小程序端）**不是一回事**：本文件是**后台**视角，
 *    走 `/admin/leaders/*`，主体是 `ab_admin_user`；小程序团长端走 `/leader/*`，
 *    主体是叠加了团长身份的 `ab_user`。两者在 `JwtAuthGuard` 就分流了。
 *
 * ⚠️ 金额一律**整数分**（`Fen` 结尾）；费率由服务端下发 `commissionRateText`，
 *    端上不做「等级 → 费率」的二次推导（口径唯一在服务端，避免两处漂移）。
 */

/** D19 名录视图 */
export type LeaderViewValue = 'roster' | 'applications';

/** D22 例外处理动作 */
export type LeaderAuditActionValue = 'suspend' | 'restore' | 'sign_agreement' | 'note';

export interface LeaderRow {
  id: number;
  userId: number;
  realName: string;
  phoneMasked: string | null;
  nickname: string | null;
  /** ⚠️ 不是微信号：模型未采集微信号，这里是微信身份标识后 6 位 */
  openidTail: string | null;
  floor: string | null;

  buildingId: number;
  buildingName: string | null;
  groupId: number | null;
  groupName: string | null;

  level: string;
  levelLabel: string;
  commissionRate: string;
  commissionRateText: string;

  status: number;
  statusLabel: string;

  monthOrders: number;
  invitedFormalCount: number;
  totalOrders: number;

  balanceFen: number;
  frozenFen: number;
  totalCommissionFen: number;
  pendingAmountFen: number;

  agreedAt: string | null;
  agreeVersion: string | null;
  payoutBound: boolean;
  lastOrderAt: string | null;
  createdAt: string;

  /** 按钮可用性口径唯一在服务端 */
  actions: { canManage: boolean; canAudit: boolean };
}

/** 申请流水行（`view=applications`） */
export interface LeaderApplicationRow {
  id: number;
  userId: number;
  realName: string;
  nickname: string | null;
  openidTail: string | null;
  phoneMasked: string | null;
  floor: string | null;
  buildingId: number;
  buildingName: string | null;
  inviter: { leaderId: number; realName: string; level: string; levelLabel: string } | null;
  inviterText: string;
  channel: string;
  level: string;
  levelLabel: string;
  status: number;
  statusLabel: string;
  agreeVersion: string | null;
  appliedAt: string | null;
}

export interface LeadersSummary {
  totalCount: number;
  activeCount: number;
  suspendedCount: number;
  traineeCount: number;
  formalCount: number;
  goldCount: number;
  chiefCount: number;
  monthNewCount: number;
  monthCommissionFen: number;
  /** C3 口径：申请即生效，恒为 0（口径表达，非未实现） */
  pendingAuditCount: number;
  days?: number;
  byBuilding?: Array<{ key: string; count: number }>;
}

export interface LeaderLevelOption {
  key: string;
  label: string;
  rate: number;
  rateText: string;
  monthlyOrders: number;
  referrals: number;
}

export interface LeadersQuery {
  view?: LeaderViewValue;
  groupId?: number;
  buildingId?: number;
  level?: string;
  status?: number;
  keyword?: string;
  days?: number;
  page?: number;
  pageSize?: number;
}

export interface LeadersPage<T> extends PageResult<T> {
  view: LeaderViewValue;
  summary: LeadersSummary;
  levelOptions: LeaderLevelOption[];
  statusOptions: Array<{ key: number; label: string }>;
  actions: { canManage: boolean; canAudit: boolean };
  /** 出参偏差说明（如「本期没有微信号」）—— 页面要如实展示，不要静默丢弃 */
  notes?: Record<string, string>;
}

export interface LeaderFilterOptions {
  groups: Array<{ id: number; name: string; status: number }>;
  buildings: Array<{ id: number; name: string; groupId: number | null; status: number }>;
  levels: LeaderLevelOption[];
  statuses: Array<{ key: number; label: string }>;
}

export interface LeaderDetail {
  profile: {
    id: number;
    userId: number;
    realName: string;
    phoneMasked: string | null;
    floor: string | null;
    buildingId: number;
    buildingName: string | null;
    groupId: number | null;
    groupName: string | null;
    level: string;
    levelLabel: string;
    commissionRate: string;
    commissionRateText: string;
    status: number;
    statusLabel: string;
    monthOrders: number;
    invitedFormalCount: number;
    totalOrders: number;
    balanceFen: number;
    frozenFen: number;
    totalCommissionFen: number;
    withdrawnAmountFen: number;
    pendingAmountFen: number;
    agreedAt: string | null;
    agreeVersion: string | null;
    payoutType: string | null;
    payoutAccount: string | null;
    payoutName: string | null;
    payoutBound: boolean;
    /**
     * 证件号（脱敏，如 `110***********002X`）
     *
     * ⛔ 小程序端不采集（微信审核政策），唯一写入点是本页「补录」。
     *    回显永远是脱敏值，录入时须填完整 18 位。
     */
    idCard: string | null;
    idCardBound: boolean;
    lastOrderAt: string | null;
    createdAt: string | null;
  };
  account: { nickname: string | null; openidTail: string | null; userStatus: number | null };
  inviter: { leaderId: number; realName: string; level: string; levelLabel: string } | null;
  inviteChannel: string | null;
  bindAt: string | null;
  invitees: Array<{
    inviteId: number;
    inviteeUserId: number;
    nickname: string | null;
    leaderId: number | null;
    realName: string | null;
    level: string | null;
    levelLabel: string;
    isFormal: boolean;
    formalAt: string | null;
    bindAt: string | null;
  }>;
  commissions: Array<{
    id: number;
    orderNo: string;
    mealDate: string;
    leaderLevel: string;
    levelLabel: string;
    rate: string;
    rateText: string;
    baseAmountFen: number;
    quantity: number;
    amountFen: number;
    type: string;
    status: string;
    payoutChannel: string;
    taxWithheldFen: number;
    createdAt: string | null;
  }>;
  operationLogs: Array<{
    id: number;
    module: string;
    action: string;
    targetId: string | null;
    operator: string | null;
    at: string | null;
    requestData: unknown;
  }>;
}

/**
 * D20 转交目标不成立：传进来的 `transferFromLeaderId` **已停职** 或 **不属本楼**
 *
 * ⚠️ 不是 `20012`。`20012 BUILDING_LEADER_OCCUPIED`（「该楼已有团长」）随新口径**不再抛出**
 *    —— 同楼有团长是合法状态，不是错误。端上若还把 20012 当「要转交」的信号，
 *    就会对着一个本来就能提交的表单再弹一次确认。
 */
export const ERR_LEADER_TRANSFER_INVALID = 20013;

export interface AppointLeaderPayload {
  userId: number;
  buildingId: number;
  realName: string;
  phone: string;
  floor?: string;
  level?: string;
  /**
   * 可选：要**同时停职**的那位在职团长 id（顶替场景）
   *
   * 三种情形（契约已与后端定死）：
   * 1. **不传** ⇒ 纯新增一位团长。同一栋楼**可以有多位团长**（各带自己的小团），
   *    不触碰任何现役团长 —— 这是合法状态，不是「楼被占了」。
   * 2. **传了** ⇒ 后端校验该 id **属本楼 + 在职**，停职他，再新增。
   * 3. **传了个不存在 / 不属本楼 / 已停职的 id** ⇒ **一律 `20013`**（`LEADER_STATUS_ILLEGAL`，
   *    见 `ERR_LEADER_TRANSFER_INVALID`），三种情形只在 message 文案上分叉。
   *    2026-12-04 订正：此前这里写「id 不存在 ⇒ 10004」，与实现不符 —— 后端为让前端只留一个
   *    分支，把「不存在」也收到了 20013；照旧注释去写 10004 分支的人会拿到死代码。
   *    **都不是 20012** —— 它的语义是「这栋楼被占了，你得确认」，而这栋楼现在不需要腾位置。
   */
  transferFromLeaderId?: number;
  reason: string;
}

export interface AppointLeaderResult {
  leader: LeaderRow;
  transferredFrom: { leaderId: number; realName: string; phoneMasked: string | null } | null;
  reason: string;
  note: string;
}

export interface UpdateLeaderPayload {
  level?: string;
  buildingId?: number;
  floor?: string;
  /**
   * 证件号（后台补录 · 全平台唯一写入点）
   *
   * ⛔ 小程序端不采集（微信审核判「收集用户身份信息」为平台不支持），
   *    故只能由运营在团长详情页录入。留空 = 本次不改。
   */
  idCard?: string;
  reason: string;
}

export interface UpdateLeaderResult {
  leader: LeaderRow;
  before: { level: string; commissionRate: string; buildingId: number; floor: string | null };
  changes: string[];
  reason: string;
}

export interface AuditLeaderPayload {
  action: LeaderAuditActionValue;
  agreementVersion?: string;
  reason: string;
}

export interface AuditLeaderResult {
  leader: LeaderRow;
  action: LeaderAuditActionValue;
  actionLabel: string;
  before: { status: number; agreeVersion: string | null };
  after: { status: number | null; agreeVersion: string | null };
  reason: string;
  note: string | null;
}

// ------------------------------------------------------------------ D19

/** D19 团长名录（view=roster） */
export function fetchAdminLeaders(params: LeadersQuery): Promise<LeadersPage<LeaderRow>> {
  return http.get<LeadersPage<LeaderRow>>('/admin/leaders', { ...params, view: 'roster' });
}

/** D19 申请流水（view=applications；C3 申请即生效，本页仅为观察流水） */
export function fetchLeaderApplications(
  params: LeadersQuery,
): Promise<LeadersPage<LeaderApplicationRow>> {
  return http.get<LeadersPage<LeaderApplicationRow>>('/admin/leaders', {
    ...params,
    view: 'applications',
  });
}

/** D19 附属 · 筛选器下拉 */
export function fetchLeaderFilterOptions(): Promise<LeaderFilterOptions> {
  return http.get<LeaderFilterOptions>('/admin/leaders/filter-options');
}

/** D19 附属 · 团长详情（档案 + 裂变链 + 佣金 + 操作日志） */
export function fetchLeaderDetail(id: number): Promise<LeaderDetail> {
  return http.get<LeaderDetail>(`/admin/leaders/${id}`);
}

// ------------------------------------------------------------------ D20 / D21 / D22

/**
 * D20 任命团长（可择一停职）
 *
 * ⚠️ 参数名 `transferFromLeaderId` 仍叫 transfer —— 后端契约不改：它说的是「我指定了**谁**被顶替」，
 *    而**默认**是只新增（不传）。端上文案统一到「新增 / 可选停职」，与这个参数名不矛盾。
 */
export function appointLeader(payload: AppointLeaderPayload): Promise<AppointLeaderResult> {
  return http.post<AppointLeaderResult>('/admin/leaders', payload);
}

/** D21 变更团长（等级 / 所属办公楼 / 楼层；不含 status） */
export function updateLeader(
  id: number,
  payload: UpdateLeaderPayload,
): Promise<UpdateLeaderResult> {
  return http.put<UpdateLeaderResult>(`/admin/leaders/${id}`, payload);
}

/** D22 资质补录 / 例外处理 */
export function auditLeader(id: number, payload: AuditLeaderPayload): Promise<AuditLeaderResult> {
  return http.post<AuditLeaderResult>(`/admin/leaders/${id}/audit`, payload);
}

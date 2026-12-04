import { http } from './request';
import type { PageResult } from './system';

/**
 * api/meal —— 后台套餐编排（《接口规范 v1.0》§6.1 D1–D7 · 原型 P27–P29）
 *
 * 与 `api/home.ts`（小程序 U1/U2）的分工：那两个接口是**用户端只读**（C8 约束：
 * 严禁吐供价与供应商状态）；本文件是**运营后台读写**，必须给出成本与供应商维度。
 * 两者共用 `ab_meal_assignment` 一张表 —— 后台改完，用户端下一个请求就能看到。
 */

/** 分配状态：pending 已排期未上架 / active 已上架 / cancelled 已取消 */
export type AssignmentStatus = 'pending' | 'active' | 'cancelled';

/** D1 矩阵 · 楼群（含「已分配 / 未分配」两组楼栋 id） */
export interface MatrixGroup {
  id: number;
  name: string;
  buildingIds: number[];
  /** 楼群内「合作中」办公楼 —— UI 为选中态复选框 */
  assignedBuildings: number[];
  /** 楼群内停用 / 待分配办公楼 —— UI 为**禁用**复选框 */
  emptyBuildings: number[];
}

/** D1 矩阵 · 单元格（日期 × 楼群；无分配时 assignmentId=null，空格子本身即信息） */
export interface MatrixCell {
  mealDate: string;
  groupId: number;
  assignmentId: number | null;
  setMealId: number | null;
  setMealName: string | null;
  setMealPriceFen: number | null;
  status: AssignmentStatus | null;
  statusHint: string | null;
  itemCount: number;
  distributionCenterId: number | null;
  distributionCenterName: string | null;
  assignedBuildings: number[];
  emptyBuildings: number[];
  soldCount: number;
  /** 已过硬截单时刻（T 日 00:00）—— 已截单则不可再上架 */
  cutoffPassed: boolean;
  canPublish: boolean;
}

export interface MealMatrix {
  startDate: string;
  endDate: string;
  dates: string[];
  groups: MatrixGroup[];
  /** 行优先展开的**完整**网格（dates.length × groups.length 项） */
  cells: MatrixCell[];
  stats: {
    dateCount: number;
    groupCount: number;
    cellCount: number;
    assignedCells: number;
    publishedCells: number;
    emptyCells: number;
    totalSold: number;
  };
  note: string;
}

export interface MealAssignment {
  id: number;
  mealDate: string;
  buildingGroupId: number;
  setMealId: number;
  setMealName: string | null;
  distributionCenterId: number | null;
  status: AssignmentStatus;
  statusHint: string;
  publishAt: string | null;
  cutoffAt: string | null;
  cutoffPassed: boolean;
  soldCount: number;
}

export interface CreateAssignmentPayload {
  mealDate: string;
  buildingGroupId: number;
  setMealId: number;
  distributionCenterId?: number;
}

export interface UpdateAssignmentPayload {
  setMealId?: number;
  distributionCenterId?: number;
}

export interface CopyAssignmentsPayload {
  fromDate: string;
  targetDates: string[];
  buildingGroupIds?: number[];
}

export interface CopyAssignmentsResult {
  fromDate: string;
  targetDates: string[];
  created: Array<{ mealDate: string; buildingGroupId: number; assignmentId: number }>;
  createdCount: number;
  /** 被**跳过**而非覆盖的项（已存在分配 / 已截单）· 复制动作最需要透明的一列 */
  skipped: Array<{ mealDate: string; buildingGroupId: number; reason: string }>;
  skippedCount: number;
  note: string;
}

/** D6/D7 套餐模板里的商品项 */
export interface SetMealItemRow {
  itemId: number;
  slot: number;
  slotLabel: string;
  name: string | null;
  supplierId: number | null;
}

export interface SetMealTemplateRow {
  id: number;
  name: string | null;
  priceFen: number;
  costPriceFen: number;
  oneLiner: string | null;
  status: number;
  statusText: string;
  /**
   * 套餐类型（服务端 `fetchMealTemplates` 每行都带 `kind: r.kind ?? 'meal'`）。
   *
   * ⚠️ 它不是展示字段：编辑弹窗要按它筛候选商品（饭类只给现做菜、快消只给预包装单品），
   *    否则下拉里会出现「品类不符」的商品，提交才被服务端以品类隔离打回。
   */
  kind: 'meal' | 'fmcg';
  itemCount: number;
  items: SetMealItemRow[];
  /** 被多少个「未取消的分配」引用 —— 模板库里最有用的一列 */
  usedCount: number;
}

export interface SetMealTemplateQuery {
  keyword?: string;
  status?: number;
  page?: number;
  pageSize?: number;
}

export interface CreateTemplatePayload {
  name: string;
  /**
   * 套餐类型 —— **必须传**（除非确实要饭类套餐）。
   *
   * ⚠️ 服务端 `createTemplate` 里是 `const kind = dto.kind ?? 'meal'`：
   *    不传 = 落成饭类套餐。于是「新建快消品套餐」在后台**根本建不出来** ——
   *    建出来就被 `assertComposition` 当饭类校验（缺 slot5 主食 ⇒ 10001）。
   */
  kind?: 'meal' | 'fmcg';
  price?: number;
  oneLiner?: string;
  description?: string;
  coverUrl?: string;
  /** 与 sourceSetMealId 二选一 */
  items?: Array<{ itemId: number; slot: number }>;
  sourceSetMealId?: number;
}

/**
 * D7b 编辑模板（M5-15 新增）
 *
 * ⚠️ 字段语义：**不传 = 不改**；传 `null` = **清空**（仅 `oneLiner` / `description` / `coverUrl`）。
 * ⚠️ `price` 与 `items` 在「该模板已被未取消的分配引用」时会被服务端拒（`30019`）——
 *    界面应按 `usedCount` 先禁用这两个入口，别让运营白填一遍。
 */
export interface UpdateTemplatePayload {
  name?: string;
  price?: number;
  oneLiner?: string | null;
  description?: string | null;
  coverUrl?: string | null;
  /** 1 启用 / 0 停用 */
  status?: number;
  /** **整组替换**（不是增量）；饭类须满足「三菜 + 主食」（`[1,2,3,5]`，slot4 已废止） */
  items?: Array<{ itemId: number; slot: number }>;
}

/** 商品选择器（D7 编排页候选商品） */
export interface ItemOption {
  id: number;
  name: string;
  category: string | null;
  imageUrl: string | null;
  supplierId: number;
  supplierName: string | null;
  supplierStatus: number | null;
  costPriceFen: number;
  status: number;
}

export interface ItemOptions {
  /**
   * 档位选项由服务端给出 —— 端上不维护第二份「1=主件…」映射。
   *
   * ⚠️ 服务端下发的是 **1–5 全量**（含已废止的 slot4「附品」），
   *    「界面该显示哪几档」由 `SET_MEAL_SELECTABLE_SLOTS`（`[1,2,3,5]`）决定 ——
   *    别直接 `v-for` 这个数组（2026-12-04 之前正是这么写的，于是渲染出四个下拉，
   *    payload 恒为 `[1,2,3,4]`：缺 slot5、多 slot4）。
   */
  slots: Array<{
    value: number;
    label: string;
    /** 属于必选三档（主件 / 辅品 / 素品）；随附档为 false */
    required: boolean;
    /** 随附档（slot5）—— **是真实商品项**：饭类挂主食（米饭）、快消挂饮品 */
    isStaple: boolean;
  }>;
  /** 「三菜 + 主食」构成判据（提示文案与提交前自检共用同一句） */
  composition: { requiredSlots: number[]; stapleSlot: number; rule: string };
  list: ItemOption[];
  total: number;
}

// ---------------------------------------------------------------- D1–D5 编排

/** D1 日期 × 楼群二维矩阵 */
export function fetchMealMatrix(params: {
  startDate?: string;
  endDate?: string;
}): Promise<MealMatrix> {
  return http.get<MealMatrix>('/admin/meal/matrix', params);
}

/** D2 创建套餐分配（建出来是 pending，需 D4 上架才对用户端开放） */
export function createMealAssignment(payload: CreateAssignmentPayload): Promise<MealAssignment> {
  return http.post<MealAssignment>('/admin/meal/assignments', payload);
}

/** D3 编辑分配（只改套餐与集散中心；改日期 / 楼群请删旧建新） */
export function updateMealAssignment(
  id: number,
  payload: UpdateAssignmentPayload,
): Promise<MealAssignment> {
  return http.put<MealAssignment>(`/admin/meal/assignments/${id}`, payload);
}

/** D4 上架 / 下架（重复同向操作**幂等**） */
export function publishMealAssignment(
  id: number,
  action: 'publish' | 'unpublish',
): Promise<MealAssignment> {
  return http.post<MealAssignment>(`/admin/meal/assignments/${id}/publish`, { action });
}

/** D5 批量复制（不覆盖已存在项；复制出的分配一律 pending） */
export function copyMealAssignments(
  payload: CopyAssignmentsPayload,
): Promise<CopyAssignmentsResult> {
  return http.post<CopyAssignmentsResult>('/admin/meal/assignments/copy', payload);
}

// ---------------------------------------------------------------- D6–D7 模板

/** D6 套餐模板库 */
export function fetchMealTemplates(
  params: SetMealTemplateQuery,
): Promise<PageResult<SetMealTemplateRow>> {
  return http.get<PageResult<SetMealTemplateRow>>('/admin/meal/templates', params);
}

/** D7 存为模板（入参不含 supplierId / costPrice —— 由商品反查与求和） */
export function createMealTemplate(payload: CreateTemplatePayload): Promise<SetMealTemplateRow> {
  return http.post<SetMealTemplateRow>('/admin/meal/templates', payload);
}

/**
 * D7b 编辑模板（M5-15 新增）
 *
 * 此前模板库**只增不改** —— 建错了只能"再建一条"，模板库只涨不消。
 * 服务端会对「已排期」的模板冻结 `items` / `price`（`30019`，回带
 * `data.usedCount` / `data.assignmentDates`）；名称与上下架状态不受限。
 */
export function updateMealTemplate(
  id: number,
  payload: UpdateTemplatePayload,
): Promise<SetMealTemplateRow> {
  return http.put<SetMealTemplateRow>(`/admin/meal/templates/${id}`, payload);
}

/** 商品选择器 */
export function fetchItemOptions(params: { keyword?: string }): Promise<ItemOptions> {
  return http.get<ItemOptions>('/admin/meal/dishes', params);
}

/**
 * 集散中心选择器（可选字段 —— 不选是合法状态）
 *
 * ⚠️ M4-0 起**不再下发 `supplierId` / `supplierName`**：集散中心 = **ABox 自有加工 /
 *    出餐场所**，不归属任何合作供应商（`ab_distribution_center.supplier_id` 已停用）。
 */
export interface DistributionCenterOption {
  id: number;
  name: string;
  address: string | null;
  status: number;
}

export function fetchDistributionCenterOptions(): Promise<{
  list: DistributionCenterOption[];
  total: number;
  note?: string;
}> {
  return http.get<{ list: DistributionCenterOption[]; total: number; note?: string }>(
    '/admin/meal/distribution-centers',
  );
}

/* ───────────────────────── 开团草稿（#1 自动开团闭环 · 批 4） ───────────────────────── */

/**
 * 开团草稿 —— AI 出的「哪个楼群 × 哪天 × 用哪个套餐」建议。
 *
 * ⚠️ 草稿里的 `setMealId` / `buildingGroupId` **只可能来自真实候选集**：
 *    脚本层白名单 + 服务端展示前实时复核（模板停用、楼群停用、`kind=fmcg` 都会被拦）。
 *    所以本页不需要再校验一遍 ID 合法性 —— 需要校验的是**人**：看一眼再点确认。
 */
export interface LaunchDraftRow {
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string;
  setMealId: number;
  setMealName: string;
  /** 价格（分）。页面用 `fenToYuan` 转元展示 */
  priceFen: number;
  /** 模板被引用过几次 —— AI 挑「常驻锚点」的依据之一 */
  usedCount: number;
  /** AI 给出的理由（可能为空串） */
  reason: string;
}

/** 被拦下的候选（模板停用 / 楼群停用 / 类型不符 / 重复楼群 …），逐条带人话原因 */
export interface LaunchDraftBlocked {
  buildingGroupId: number | null;
  setMealId: number | null;
  code: string;
  detail: string;
}

export type LaunchDraftGenResult =
  | {
      ok: true;
      mealDate: string;
      /** `llm` = 真模型产出；`stub` = 占位（脚本 --no-llm）；`null` = 脚本没报 */
      mode: string | null;
      rows: LaunchDraftRow[];
      blocked: LaunchDraftBlocked[];
      needsNewTemplate: string[];
      /** 被判越界而剔除的原因（最多 5 条）；空数组 = 没有越界 */
      dropped: string[];
    }
  | { ok: false; message: string };

/** 确认开团时逐行的执行结果 —— 部分成功必须逐行看得见 */
export interface LaunchConfirmRowResult {
  index: number;
  buildingGroupId: number;
  buildingGroupName: string;
  setMealId: number;
  setMealName: string;
  ok: boolean;
  /** 只建起分配、没上架成功时也有值（「半截」状态） */
  assignmentId?: number;
  stage?: 'create' | 'no_id' | 'publish';
  errorText?: string;
}

export type LaunchConfirmRunResult =
  { ok: false; code: string; detail: string } | { ok: true; rows: LaunchConfirmRowResult[] };

/** 生成开团草稿（只读，不写库）。不传日期 = 明日 */
export function generateLaunchDraft(payload: { mealDate?: string }): Promise<LaunchDraftGenResult> {
  return http.post<LaunchDraftGenResult>('/admin/meal/launch-draft', payload);
}

/**
 * 确认开团（**真写排期**：逐条 `assign → publish`）。
 *
 * `picks` 是 1-based 行号；不传 = 全排。
 */
export function confirmLaunchDraft(payload: { picks?: number[] }): Promise<LaunchConfirmRunResult> {
  return http.post<LaunchConfirmRunResult>('/admin/meal/launch-draft/confirm', payload);
}

// ==========================================================================
// #A · 供给侧 AI 建模板（草稿生成 → 人工确认入库）
// ==========================================================================

/** #A 模板草稿 · 单个商品项（已带菜品名，便于前端直显） */
export interface TemplateDraftItemView {
  itemId: number;
  slot: number;
  name: string;
}

/** #A 模板草稿 · 一条 */
export interface TemplateDraftView {
  name: string;
  kind: 'meal' | 'fmcg';
  price?: number;
  items: TemplateDraftItemView[];
  reason: string;
}

/** #A 生成草稿返回 */
export interface MealTemplateGenResult {
  ok: boolean;
  kind: string;
  mode: string;
  drafts: TemplateDraftView[];
  dropped: Array<{ draft: unknown; why: string }>;
  notes: string[];
  message?: string;
  generatedAt?: string;
  /** 实时在售候选菜品数（用于提示候选池大小） */
  dishCount?: number;
}

/** #A 确认入库入参（与 D7 同构） */
export interface ConfirmTemplateDraftPayload {
  name: string;
  kind?: 'meal' | 'fmcg';
  price?: number;
  oneLiner?: string;
  description?: string;
  items: Array<{ itemId: number; slot: number }>;
}

/** 生成套餐模板草稿（只读，不写库） */
export function generateTemplateDraft(payload: {
  proposalText?: string;
  kind?: 'meal' | 'fmcg';
}): Promise<MealTemplateGenResult> {
  return http.post<MealTemplateGenResult>('/admin/meal/template-draft/generate', payload);
}

/**
 * 确认某条 AI 模板草稿入库（**真写模板库**，仅负责人可调用）。
 * 服务端会再做一次实时复核（菜品可能已在生成后下架 / 改名）。
 */
export function confirmTemplateDraft(payload: ConfirmTemplateDraftPayload): Promise<unknown> {
  return http.post<unknown>('/admin/meal/template-draft/confirm', payload);
}

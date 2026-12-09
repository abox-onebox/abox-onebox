import { http } from './request';

/**
 * api/delivery —— 运营后台配送单（M5-1 · D61 查看 / D62 人工修正 / M5-8 · D63 状态推进）
 *
 * ⚠️ 本文件走 `/admin/deliveries`，主体是**运营后台账号**
 *    （`role ∈ {super_admin, admin, operator}`）—— 与团长端 L8 的
 *    `/leader/orders/*`（配送状态只读展示）不是一回事。
 *
 * ⚠️ 类型在此**只作端上约束**，权威契约见《接口规范 v1.0》D61/D62/D63 与
 *    服务端 `modules/delivery/dto/delivery.dto.ts`。配送状态的中文文案
 *    **由服务端下发**（`statusText` / `statusOptions`），
 *    端上不维护第二份映射（与 `@abox/shared-types` 的 `DELIVERY_STATUS_LABEL` 同源）。
 */

/** 可人工修正的字段快照（D62 的 `before` / `after`） */
export interface DeliverySnapshot {
  totalQuantity: number;
  driverName: string | null;
  driverPhone: string | null;
  plateNo: string | null;
  remark: string | null;
}

/**
 * 一行「订单状态分布」（服务端 `DeliveryService.breakdownOf` 的出参形状）
 *
 * ⭐ 单独命名、不在多处内联：`DeliveryRow.orderStatusBreakdown` 与员工端
 * 「已备货」出参的 `breakdown` 是**同一个服务端方法的同一份结果**。
 * 内联两份的话，将来加一个字段只会改到其中一处，另一处静默缺字段 ——
 * 端上不报错，只是那个数字永远是 `undefined`。
 */
export interface OrderStatusBreakdownRow {
  status: string;
  statusText: string;
  orderCount: number;
  quantity: number;
}

export interface DeliveryRow extends DeliverySnapshot {
  id: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  expectedAt: string | null;
  actualAt: string | null;
  /** 按订单算出的份数（口径同备料量） */
  orderQuantity: number;
  /** `totalQuantity - orderQuantity` */
  quantityDiff: number;
  /** 份数与订单不符 —— ⚠️ **不等于「被人改过」**，成因见 `note` */
  quantityMismatch: boolean;
  /** 有人工录入痕迹（可靠标记：跑批从不写这四列） */
  hasManualInput: boolean;
  status: string;
  statusText: string;
  /** 乐观锁版本 —— D62 提交 / D63 推进时**原样回传** */
  version: number;
  /**
   * ⭐ 该楼群当日订单的**状态分布**（M5-8 新增 · 履约链可见性）
   *
   * 配送单状态与订单状态是**两条链**（T8/T9 才把它们接上）。只看配送单的「在途」，
   * 运营无法知道这批货对应的订单有没有跟上 —— 而「没跟上」的表现是
   * **订单永远停在 `cut_off`、佣金永不产生、且不报任何错**（#79）。
   * 把它摆在每一行上，「有几单没跟上」就从「一个看不见的洞」变成「列表里的一行」。
   * 份数之和恒等于 `orderQuantity`（服务端同源聚合，端上不重算）。
   */
  orderStatusBreakdown: OrderStatusBreakdownRow[];
}

export interface DeliveryListResult {
  date: string | null;
  list: DeliveryRow[];
  summary: {
    count: number;
    totalQuantity: number;
    totalOrderQuantity: number;
    mismatchCount: number;
    manualInputCount: number;
    byStatus: Array<{ status: string; statusText: string; count: number }>;
  };
  /** 还没有任何配送单时的说明（HTTP 200 · 正常状态，不是错误） */
  reason?: string;
  /** 口径说明（服务端下发 · 端上原样展示，不复制第二份文案） */
  note: string;
  /** 状态筛选下拉的权威顺序（端上不自己排） */
  statusOptions: Array<{ value: string; label: string }>;
}

export interface DeliveryPatchResult {
  id: number;
  before: DeliverySnapshot;
  after: DeliverySnapshot;
  changed: string[];
  unchanged: string[];
  version: number;
  quantityDiff: number;
  orderQuantity: number;
}

export interface DeliveryListQuery {
  date?: string;
  buildingGroupId?: number;
  status?: string;
}

/** D62 提交体（`version` 与 `reason` 必填） */
export interface DeliveryPatchBody {
  version: number;
  reason: string;
  totalQuantity?: number;
  driverName?: string;
  driverPhone?: string;
  plateNo?: string;
  remark?: string;
}

export const fetchDeliveries = (q: DeliveryListQuery = {}) =>
  http.get<DeliveryListResult>('/admin/deliveries', q);

export const patchDelivery = (id: number, body: DeliveryPatchBody) =>
  http.put<DeliveryPatchResult>(`/admin/deliveries/${id}`, body);

// ------------------------------------------------------------------ D63 推进

/**
 * D63 提交体
 *
 * ⚠️ **不传 `from`**：端上那份快照可能已经过期，服务端**本来就以库里的当前值为准**。
 *    真正要防的「快照过期」由 `version` 承担（与 D62 同一机制、同一错误码 `30016`）。
 * ⚠️ `to` **只能是紧邻的下一态**（跳级 → `30018`）：每一步各自联动订单
 *    （`en_route` → T8、`arrived` → T9），跳级会静默跳过 T8。
 */
export interface DeliveryAdvanceBody {
  to: string;
  version: number;
  /** 可选补充（如「堵车晚点 20 分钟」），写入操作日志 */
  note?: string;
}

/**
 * D63 出参
 *
 * ⭐ `orderTransition` 把「配送单推进了」与「订单跟着动了没」放在**同一个响应**里 ——
 *    否则会出现「车开走了、系统里的订单原地不动，两边都不报错」。
 * ⚠️ `called`（已叫车）时它是 `null`：货还在加工场所，订单**本就不该动**，
 *    不是「联动失败」—— 端上必须把这个区别表达出来。
 */
export interface DeliveryAdvanceResult {
  id: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  from: string;
  fromText: string;
  to: string;
  toText: string;
  /** 推进后的新版本号（端上用它刷新本地快照） */
  version: number;
  actualAt: string | null;
  orderTransition: {
    from: string;
    fromText: string;
    to: string;
    toText: string;
    /** 本次真的被推进的订单数 */
    advanced: number;
    /** 推进后该楼群当日订单的状态分布 */
    remaining: Array<{ status: string; statusText: string; orderCount: number; quantity: number }>;
    /** `advanced = 0` 而订单还在原地时，给人看的原因（不静默） */
    note?: string;
  } | null;
  note: string;
}

export const advanceDeliveryStatus = (id: number, body: DeliveryAdvanceBody) =>
  http.patch<DeliveryAdvanceResult>(`/admin/deliveries/${id}/status`, body);

/**
 * D65 一键完成配送（「货已到楼」一次宣告）
 *
 * ⚠️ 合并的是**点击**，不是状态迁移：服务端仍逐跳走 `pending → called → en_route → arrived`，
 *    每跳各留日志、各联动一次订单。端上**不要**把它当成「跳级」来展示，
 *    出参 `steps` 就是逐跳明细，用于说明「系统补记了哪几步」。
 */
export interface DeliveryCompleteBody {
  version: number;
  /** 可选补充（如「一楼前台代收」），写进本次每一跳的操作日志 */
  note?: string;
  /**
   * 只标记**这一栋楼**到达（楼级送达 · 2026-12-09）
   *
   * 省略 = 整群一次送达（旧行为）：配送单的粒度是「交付日 × 楼群」，
   * 而一个楼群可含多栋楼 —— 一趟车送多栋时，省略本字段会把没送到的楼
   * 也标成「已送达」，团长据此下楼会跑空。
   */
  buildingId?: number;
}

/**
 * 「已备货」的请求体：与 D65 同形，但 `version` **刻意可选**
 *
 * 后端 `DeliveryCompleteDto` 本来就是可选（它不改份数/司机/车牌，没有旧快照覆盖风险）。
 * 这里不复用 `DeliveryCompleteBody`（那个 `version` 必填）—— 因为员工在装车时点
 * 「已备货」，若正好有人改了份数就会拿到 30016「请刷新重试」，而这次点击**改不动任何东西**，
 * 为一个无害动作逼他刷新是纯粹的摩擦。
 */
export interface DeliveryPreparedBody {
  version?: number;
  /** 可选补充，写入补记日志 */
  note?: string;
}

export interface DeliveryCompleteResult {
  id: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  from: string;
  fromText: string;
  to: string;
  toText: string;
  version: number;
  actualAt: string | null;
  /** 逐跳明细（顺序即履约流顺序） */
  steps: DeliveryAdvanceResult[];
  /** 由「货已到楼」反推、补记为「已备货」的订单数 */
  cookedBackfilled: number;
  /** 本次操作的是哪栋楼（楼级送达）；整群送达为 `null` —— 两者刻意可区分 */
  buildingId: number | null;
  buildingName: string | null;
  /** 本次是否让配送单收口为「已送达」（楼级模式下看是否最后一栋到齐） */
  recordClosed: boolean;
  /** 已是终态、本次什么都没做 */
  noop: boolean;
  note: string;
}

/**
 * 员工端「已备货，可发车」出参（`POST /staff/deliveries/:id/prepared`）
 *
 * ⚠️ 服务端**刻意不**给 `done: boolean` 之类的结论：端上已经有一份判据
 * （`pendingCooked()` 从 `orderStatusBreakdown` 里筛 `cut_off`），
 * 服务端再给一个布尔就成了两份口径 —— 改一处就会分叉，且两边都不报错。
 * 这里只镜像事实，判断交给同一份 `breakdown`。
 */
export interface DeliveryPreparedResult {
  id: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  /** 本次真正由「已截单」推进为「已备货」的订单数 */
  preparedCount: number;
  /** 当日该楼群的订单状态分布（与列表同一份口径） */
  breakdown: OrderStatusBreakdownRow[];
  noop: boolean;
  note: string;
}

export const completeDelivery = (id: number, body: DeliveryCompleteBody) =>
  http.post<DeliveryCompleteResult>(`/admin/deliveries/${id}/complete`, body);

// ------------------------------------------------------ 团长群转发文案（人工转发）

/**
 * 团长群送达文案出参（`GET /admin/deliveries/:id/leader-copy`）
 *
 * ⚠️ `enabled=false` 是**合法状态**（未送达 / 模板未启用 / 模板为空），不是错误 ——
 *    前端据 `note` 提示原因。⛔ 未送达时服务端刻意不给文案：硬凑「已到达」会
 *    让团长跑到楼下白等。
 */
export interface DeliveryLeaderCopyResult {
  text: string;
  enabled: boolean;
  note: string;
}

export const fetchLeaderCopy = (id: number) =>
  http.get<DeliveryLeaderCopyResult>(`/admin/deliveries/${id}/leader-copy`);

// ============================================================
// 员工端（`/staff/deliveries` · 2026-12-07）
// ============================================================
//
// ⚠️ **路径不同、主体不同**：这一组走 `/staff/*`，令牌主体是 `role='staff'`
//    （现场员工）。不能换成 `/admin/*` —— 后台控制器是 class 级
//    `@Roles('super_admin','admin','operator')`，员工调必 403；
//    而把 `staff` 加进去就等于把「改份数 / 录司机 / 上传凭证」一起给了他。
//
// ⚠️ 类型**故意复用** `DeliveryListResult` / `DeliveryCompleteResult`：
//    服务端两边调的是同一个 `DeliveryService` 方法，出参逐字段相同。
//    另立一套类型会让「员工看到的份数」与「后台看到的份数」变成两份表述。

/** 员工端今日交付列表（与 D61 同一服务方法，口径一致） */
export const fetchStaffDeliveries = (q: DeliveryListQuery = {}) =>
  http.get<DeliveryListResult>('/staff/deliveries', q);

/** 员工端「货已到楼」一键完成（与 D65 同一条链路，幂等） */
export const completeStaffDelivery = (id: number, body: DeliveryCompleteBody) =>
  http.post<DeliveryCompleteResult>(`/staff/deliveries/${id}/complete`, body);

/**
 * 员工端「已备货，可发车」（可选前置动作 · 与「货已到楼」共用一段补记逻辑）
 *
 * ⛔ 它**不改供应商货款**：服务端这条路径不写 `ab_supplier_item_daily`
 * （那张表的 `actual_quantity` 才是应付计费依据）。它只推进订单
 * `cut_off → cooked` 并留操作人痕迹（`source: staff_prepared`）。
 */
export const confirmStaffPrepared = (id: number, body: DeliveryPreparedBody) =>
  http.post<DeliveryPreparedResult>(`/staff/deliveries/${id}/prepared`, body);

/** 楼群订单明细 · 单行（服务端刻意不返回手机号 / 金额 / 订单备注 / 盲盒） */
export interface DeliveryOrderItem {
  id: number;
  orderNo: string;
  recipientName: string | null;
  workstation: string | null;
  quantity: number;
  status: string;
  statusText: string;
}

/** 楼群订单明细出参（`GET /staff/deliveries/:id/orders`） */
export interface DeliveryOrderListResult {
  deliveryId: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  orderCount: number;
  /** 明细份数加总 —— 应**等于**列表卡片的 `orderQuantity`（同一口径，见服务端注释） */
  totalQuantity: number;
  list: DeliveryOrderItem[];
  note: string;
}

/**
 * 员工端点开一张配送单卡看订单明细（给谁、几份、在哪个工位）
 *
 * ⚠️ 入参**只有配送单 id**：日期与楼群由服务端从这张单读出来。
 * 端上不要顺手把 `date` / `buildingGroupId` 一起传 —— 传得进去就能错配，
 * 而错配的形态是「查得到、不报错、份数还差不多」，现场只会觉得「这单我们不认识」。
 */
export const fetchStaffDeliveryOrders = (id: number) =>
  http.get<DeliveryOrderListResult>(`/staff/deliveries/${id}/orders`);

/**
 * 楼级送达明细 · 单行（`GET /staff|admin/deliveries/:id/buildings`）
 *
 * ⛔ 只含**今天真有订单的楼**：楼群里的空楼（无人下单 / 已停用）服务端不返回 ——
 * 列一排「0 份」的按钮，员工不知道该不该点。
 */
export interface DeliveryBuildingRow {
  buildingId: number;
  buildingName: string | null;
  /** 该楼当日订单数（待支付 / 已取消不计） */
  orderCount: number;
  /** 该楼当日应交付份数 */
  quantity: number;
  /** 该楼是否已记到达 */
  arrived: boolean;
  arrivedAt: string | null;
  /** 该楼还停在「配送中」的订单数（0 = 这栋的订单都已送达） */
  pendingDelivered: number;
}

/** 员工端：一张配送单拆成楼级行（送到哪栋点哪栋） */
export const fetchStaffDeliveryBuildings = (id: number) =>
  http.get<DeliveryBuildingRow[]>(`/staff/deliveries/${id}/buildings`);

/** 后台：同一份实现（两个端看到的「哪栋到了」必须是同一个答案） */
export const fetchAdminDeliveryBuildings = (id: number) =>
  http.get<DeliveryBuildingRow[]>(`/admin/deliveries/${id}/buildings`);

// ============================================================
// Q3 送达凭证（2026-10-29 补 —— 此前表与接口已上线、两端零引用）
// ============================================================
//
// ⚠️ 为什么这时才补：此前 `ab_delivery_proof` 有表有接口有单测，但没有一处 UI 调用它
//    ⇒ 凭证永远不会产生，举证目的落空（《提审前最后一公里复核》把它钉了出来）。
//
// ⛔ 端上**不维护** `kind` 的中文映射 —— 服务端下发 `kindText`
//    （与 `statusText` 同纪律：两套映射迟早会说不一样的话）。
//
// ⛔ scope 是三态**字符串**（`alive`/`deleted`/`all`），不是布尔 ——
//    query 里的布尔串经转型会把 `false` 变成 `true`，是「传了 false 却筛出全部」的经典陷阱。

/** 一张凭证（字段与服务端 `toProofItem()` 逐项对齐） */
export interface DeliveryProofItem {
  id: number;
  deliveryRecordId: number;
  url: string;
  kind: string;
  /** 类型中文（服务端下发） */
  kindText: string;
  remark: string | null;
  uploadedBy: number | null;
  createdAt: string | null;
  /** 已撤销时刻（`null` = 有效） */
  revokedAt: string | null;
}

export interface DeliveryProofListResult {
  deliveryRecordId: number;
  scope: string;
  list: DeliveryProofItem[];
  count: number;
  /** 该单名下**有效**凭证张数（即使 `scope` 不是 alive 也真实回查） */
  aliveCount: number;
  note: string;
}

/** `kind` 三选一；非法值服务端静默取缺省 `photo`（不嘲讽拼错的枚举值） */
export interface DeliveryProofCreateBody {
  url: string;
  kind?: 'photo' | 'sign' | 'other';
  remark?: string;
}

export const fetchDeliveryProofs = (
  deliveryId: number,
  scope: 'alive' | 'deleted' | 'all' = 'alive',
) => http.get<DeliveryProofListResult>(`/admin/deliveries/${deliveryId}/proofs`, { scope });

/**
 * 先走通用上传拿到 url —— 上传是**通用能力**（商品图 / 证照都走它），
 * 「这张图属于哪张配送单」才是配送域的事（详见 media.controller.ts 的设计说明）。
 *
 * 注意：**不需要**手动设 Content-Type —— axios 遇到 FormData 会自动走 multipart，
 * 且 `request.ts` 的幂等键生成器对 FormData 返回 null（天然可重放）。
 */
export const uploadDeliveryMedia = (file: File) => {
  const form = new FormData();
  form.append('file', file);
  return http.post<{ url: string }>('/admin/uploads', form);
};

export const addDeliveryProof = (deliveryId: number, body: DeliveryProofCreateBody) =>
  http.post<DeliveryProofItem>(`/admin/deliveries/${deliveryId}/proofs`, body);

/** 软删 —— 行仍保留（「曾经存在、被谁撤了」本身是审计事实） */
export const revokeDeliveryProof = (deliveryId: number, proofId: number) =>
  http.delete<{ id: number; deliveryRecordId: number }>(
    `/admin/deliveries/${deliveryId}/proofs/${proofId}`,
  );

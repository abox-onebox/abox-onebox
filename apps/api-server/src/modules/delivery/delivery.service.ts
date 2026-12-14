import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { FindOptionsWhere, QueryDeepPartialEntity } from 'typeorm';
import { DataSource, EntityManager, In, IsNull, Not, Repository } from 'typeorm';

import {
  DELIVERY_STATUS_LABEL,
  DELIVERY_STATUS_ORDER,
  DeliveryStatus,
  ORDER_STATUS_VIEW,
  OrderStatus,
} from '@abox/shared-types';

import { ErrorCode } from '../../common/constants/error-code';
import {
  checkProofUrl,
  normalizeProofKind,
  normalizeProofScope,
  proofKindText,
} from '../../common/constants/delivery-proof';
import { BizException } from '../../common/exceptions/biz.exception';
import { arrivalAtOf, bjMinuteText, toBizDateStr, toBjIso } from '../../common/utils/time';
import { Building, BuildingGroup } from '../../database/entities/building.entity';
import { MealAssignment } from '../../database/entities/meal.entity';
import {
  DeliveryBuildingArrival,
  DeliveryProof,
  DeliveryRecord,
  Order,
} from '../../database/entities/order.entity';
import { AdminUser, MessageTemplate, OperationLog } from '../../database/entities/system.entity';
import { renderGroupTemplate } from '../../providers/wecom-group/wecom-group.service';
import type { NoticePayload } from '../wecom-kb/notice-format';
import { DeliveryNotifyService } from './delivery-notify.service';
import {
  DeliveryCompleteDto,
  DeliveryListQueryDto,
  DeliveryPatchDto,
  DeliveryProofCreateDto,
  DeliveryProofListQueryDto,
  DeliveryStatusAdvanceDto,
} from './dto/delivery.dto';

/**
 * 一次配送单推进**联动的订单迁移**（「声明」的载体）
 *
 * ⭐ 它由两个具名方法 `advanceGroupOrdersToDelivering` / `...Delivered` **各自返回**，
 *    不另立一张映射表 —— 本项目反复踩过的就是「同一件事有两份表述」
 *    （#15 / #63 / #67 / #76）。写入语句与它自述的 `from → to` 挨在同一段代码里，
 *    谁改了一边忘了另一边，读代码的人当场就能看出来。
 */
interface OrderTransitionHit {
  advanced: number;
  from: OrderStatus;
  to: OrderStatus;
}

/** 订单状态分布（D61 行内 / D63 出参共用同一形状） */
type OrderStatusBreakdown = Array<{
  status: string;
  statusText: string;
  orderCount: number;
  quantity: number;
}>;

/**
 * 「**截单已发生**」的履约态集合 —— `cut_off` **及更靠后**的主流程态
 *
 * ⚠️ 存在的唯一理由：配送单生成的**可信度告警**要判断「截单任务到底跑没跑」。
 *    判据若只数 `cut_off`，就会出现**误报**：生产跑批顺序是
 *    截单（T 00:00）→ 生成配送单（T 00:30）→ 出餐确认（T 09:30），
 *    但**手动补跑顺序颠倒**时（先出餐确认、后生成配送单），订单已全部推进成 `cooked`，
 *    只数 `cut_off` 得 0 ⇒ 对着一批完全正常的订单喊「截单没跑」（外部测试报告 OBS-7 实测到）。
 *
 * ⭐ 退款态（`refund_applying` / `refunded`）**不在**本集合：
 *    它们不证明「截单跑过」，只证明「这单后来退了」。本告警只关心「有没有走过截单」。
 */
const POST_CUTOFF_ORDER_STATUS: OrderStatus[] = [
  OrderStatus.CUT_OFF,
  OrderStatus.COOKED,
  OrderStatus.DELIVERING,
  OrderStatus.DELIVERED,
  OrderStatus.COMPLETED,
];

/** 配送单生成出参（`generateByDate` · 4.3） */
export interface DeliveryGenerateResult {
  date: string;
  /** 本次新建的配送单数 */
  created: number;
  /** 幂等命中：该楼群当日已有配送单 */
  skipped: number;
  /** 无订单的楼群（不生成配送单） */
  emptyGroups: number;
  /** 合计配送份数 */
  totalQuantity: number;
  /** 参与生成的楼群数 */
  groupCount: number;
  /** 预计送达时刻（T 日 11:30） */
  expectedAt: string | null;
  list: Array<{
    id?: number;
    buildingGroupId: number;
    groupName: string | null;
    totalQuantity: number;
  }>;
  /**
   * 数据可信度告警
   *
   * ⚠️ 配送单应在截单（T 00:00）之后生成，此时订单份数已定格。
   *    若本方法找不到任何 `cut_off` 订单，说明**截单可能没跑成** ——
   *    生成的份数会偏小，且不会有任何报错。此时给出告警而非静默通过。
   */
  warning: string | null;
}

/** 配送单的可人工修正字段快照（D62 的 `before` / `after`） */
export interface DeliverySnapshot {
  totalQuantity: number;
  driverName: string | null;
  driverPhone: string | null;
  plateNo: string | null;
  remark: string | null;
}

/** 配送单一行（D61 出参） */
export interface DeliveryRow extends DeliverySnapshot {
  id: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  expectedAt: string | null;
  actualAt: string | null;
  /** 按**订单**实时算出的份数（口径同备料量） */
  orderQuantity: number;
  /** `totalQuantity - orderQuantity`（正 = 配送单比订单多） */
  quantityDiff: number;
  /**
   * 份数与订单**不符**
   *
   * ⚠️ 成因有两种，**不等于「被人改过」** —— 见 `note`：
   *    ① 有人走 D62 做过人工修正；② 截单后订单侧发生了退款 / 取消
   *    （配送单份数在截单时已定格，不会跟着降）。
   *    系统无法从数字本身区分这两者，故**不假装知道**，只如实标「不符」并给出排查入口。
   */
  quantityMismatch: boolean;
  /**
   * 有人工录入痕迹（司机 / 电话 / 车牌 / 备注有值）
   *
   * ⭐ 与 `quantityMismatch` 不同，**本标记是可靠的**：跑批从不写这四列
   *    （`generateByDate` 只写 `meal_date` / `building_group_id` / `expected_at` /
   *    `total_quantity` / `status`），所以它们有值 ⇔ 有人手工填过。
   */
  hasManualInput: boolean;
  status: string;
  /** 状态中文（服务端下发 · 端上不维护第二份映射） */
  statusText: string;
  /** 乐观锁版本（D62 提交时原样回传） */
  version: number;
  /**
   * Q3 · 该配送单名下的**有效**送达凭证张数（`deleted_at IS NULL`）
   *
   * ⭐ 只在出参里现算、**不落库**（项目不变量：派生值不落库）。
   *    若把它做成 `ab_delivery_record` 上的一列，就会出现「凭证软删了、计数没跟着降」
   *    这类两份真源的经典毛病 —— 而它的代价只是「列表多查一次 count」。
   */
  proofCount: number;
  /**
   * ⭐ 该楼群当日订单的**状态分布**（M5-8 新增 · 履约链可见性）
   *
   * ## 为什么配送单页必须带上它
   * 配送单状态与订单状态是**两条链**（T8/T9 才把它们接上）。只看配送单的
   * 「在途」，运营无法知道这批货对应的订单有没有跟上 —— 而「没跟上」的表现是
   * **订单永远停在 `cut_off`、佣金永不产生、且不报任何错**（#79）。
   * 把它摆在每一行上，「有几单没跟上」就从「一个看不见的洞」变成「列表里的一行」。
   *
   * 只列**实际出现过**的状态（没单的状态不占位），按主流程进度排序；
   * 份数与 `orderQuantity` 同源聚合，两项相加必然等于它。
   */
  orderStatusBreakdown: OrderStatusBreakdown;
}

/** D61 出参 */
export interface DeliveryListResult {
  /** 实际生效的出餐日（`date` 缺省时由服务端推导，端上回填选择器） */
  date: string | null;
  list: DeliveryRow[];
  summary: {
    count: number;
    totalQuantity: number;
    totalOrderQuantity: number;
    /** 份数与订单不符的张数 */
    mismatchCount: number;
    /** 已录司机 / 车牌等人工信息的张数 */
    manualInputCount: number;
    /**
     * Q3 · **一张凭证都还没有**的配送单张数（`proofCount === 0`）
     *
     * 摆在 summary 里的理由：「今天还有几个楼群没传凭证」是一个**要被追着做的数**，
     * 若只给每行的 `proofCount`，运营得自己数一遍 —— 而人不会去数，最后就是
     * 「有的传了有的没传、且没人知道缺几个」。
     */
    proofMissingCount: number;
    byStatus: Array<{ status: string; statusText: string; count: number }>;
  };
  /** 空态说明（无任何配送单时给 —— 「还没有单」是正常状态，不是错误） */
  reason?: string;
  /** 口径说明（随出参下发 · 端上不复制第二份文案） */
  note: string;
  /** 状态筛选下拉的权威顺序（端上不自己排） */
  statusOptions: Array<{ value: string; label: string }>;
}

/**
 * 楼群订单明细 · 单行（员工端 · 第三批）
 *
 * ## 刻意**不给**的字段
 * · **手机号 / 金额 / 支付信息** —— 员工现场只需要「送到哪、给谁、几份」，
 *   多给一项就多一份泄露面（这是内部账号，不是外部商户）；
 * · **订单 `remark`** —— 本业务下单表单只收「份数 + 称呼 + 工位」，禁口味/备注，
 *   该列是历史占位。将来若真开始收过敏信息，得先裁定「现场员工该不该看到别人的健康信息」；
 * · **`blind_box_name`** —— 那是给用户的惊喜，提前落到现场屏幕上会剧透，且容易被拿错。
 */
export interface DeliveryOrderItem {
  id: number;
  orderNo: string;
  recipientName: string | null;
  workstation: string | null;
  quantity: number;
  status: string;
  /** 中文状态名（`admin` 视角，与配送页口径一致） */
  statusText: string;
}

/** 楼群订单明细 · 出参（员工端点开一张配送单卡时看） */
export interface DeliveryOrderListResult {
  deliveryId: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  /** 明细行数 */
  orderCount: number;
  /**
   * 明细份数加总
   *
   * ⭐ 应**恒等于** `listByDate` 里该行的 `orderQuantity` —— 两者用同一份 `WHERE`
   * （见 `aggregateOrderQuantity` 与本方法注释）。端上可以据此自证「卡片份数 = 明细加总」，
   * 不必自己再加一遍（自己加会引入第二份口径）。
   */
  totalQuantity: number;
  list: DeliveryOrderItem[];
  /** 口径说明（随出参下发 · 端上不复制第二份文案） */
  note: string;
}

/** D62 出参（`before` / `after` 随响应体被操作日志整体落库 → 审计可回放） */
export interface DeliveryPatchResult {
  id: number;
  before: DeliverySnapshot;
  after: DeliverySnapshot;
  /** 实际发生变化的字段名 */
  changed: string[];
  /** 提交了但与现值相同的字段名（**不写库**、不产生假变更记录） */
  unchanged: string[];
  /** 修正后的新版本号（端上用它刷新本地快照） */
  version: number;
  /** 修正后与订单份数的差异（正 = 比订单多 / 负 = 比订单少 / 0 = 相符） */
  quantityDiff: number;
  /** 按订单算出的份数（供端上直接展示对比） */
  orderQuantity: number;
}

/**
 * D63 出参（M5-8 · 状态机 T8 / T9）
 *
 * 把「配送单推进了」与「订单跟着动了没有」**放在同一个响应里** ——
 * 分成两个接口或让运营自己去订单页看，就会出现「推了但没联动」的静默状态：
 * 物理上的车已经开走，而系统里的订单还原地不动，且**两边都不报错**。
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
  /** 实际送达时刻（推进到 `arrived` 时写入；其余情况保持原值） */
  actualAt: string | null;
  /**
   * 本次**联动的订单状态迁移**
   *
   * `called` 时为 `null`（车还没发，订单不该动 —— 这不是「没联动」，是**本就不联动**）。
   * 响应里必须把这个区别表达出来，否则端上无法区分「没联动」与「联动失败」。
   */
  orderTransition: {
    from: string;
    fromText: string;
    to: string;
    toText: string;
    /** 本次真的被推进的订单数（条件更新 `affected` 判归属） */
    advanced: number;
    /** 推进后该楼群当日订单的状态分布（份）—— 「还有几单没跟上」一眼可见 */
    remaining: Array<{ status: string; statusText: string; orderCount: number; quantity: number }>;
    /** `advanced = 0` 而订单还在原地时，给人看的原因（fail-closed 但不静默） */
    note?: string;
  } | null;
  /** 口径说明（随出参下发 · 端上不复制第二份文案） */
  note: string;
}

/**
 * D65 · 一键完成配送的出参
 *
 * 语义与 D63 单步推进保持一致：**每一步都是一次真实的迁移**，只是把三次点击
 * 合并成一个意图。故 `steps` 里逐跳列出（每跳带自己的订单联动数与分布），
 * 而不是只回一个终态 —— 否则「跳到送达」与「逐步走到送达」在出参上无法区分，
 * 事后追责时看不出系统到底补记了什么。
 */
export interface DeliveryCompleteResult {
  id: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  /** 本次从哪个状态开始 */
  from: string;
  fromText: string;
  /** 结束状态（正常情况下恒为 `arrived`） */
  to: string;
  toText: string;
  version: number;
  actualAt: string | null;
  /** 逐跳明细（顺序即履约流顺序） */
  steps: DeliveryAdvanceResult[];
  /** 本次由「货已到楼」这一事实反推、补记为「已备货」的订单数 */
  cookedBackfilled: number;
  /**
   * 本次操作的是哪栋楼（楼级送达）
   *
   * 整群送达（后台「一键完成」/ 不传 `buildingId`）时为 `null` —— 两者刻意可区分：
   * 端上要据此显示「A 座已送达」还是「整群已送达」，不能都写成一句话。
   */
  buildingId: number | null;
  buildingName: string | null;
  /** 本次是否让配送单收口为「已送达」（楼级模式下看是否最后一栋到齐） */
  recordClosed: boolean;
  /** 已经是终态、本次什么都没做（幂等） */
  noop: boolean;
  note: string;
}

/**
 * 楼级送达明细（`GET /staff|admin/deliveries/:id/buildings`）
 *
 * ⛔ 只含**今天真有订单的楼**：楼群里的空楼（无人下单 / 停用）不列出 ——
 *    列一排「0 份」的按钮会让员工不知道该不该点。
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
  /** 到达时刻（未到达为 null） */
  arrivedAt: string | null;
  /** 该楼还停在「配送中」的订单数（0 = 这栋的订单都已送达） */
  pendingDelivered: number;
}

/**
 * 员工端「已备货，可发车」的出参（`POST /staff/deliveries/:id/prepared`）
 *
 * 刻意**不**回一个 `done: boolean` 之类的结论：端上已经有一份判据
 * （`pendingCooked()` 从 `orderStatusBreakdown` 里筛 `cut_off`），服务端再给一个
 * 布尔就成了**两份口径** —— 将来只改一处，页面与接口会各说各话而都不报错
 * （同 D61 份数口径的教训）。故只回事实，判断留给同一份 `breakdown`。
 */
export interface DeliveryPreparedResult {
  id: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  /** 本次真正由 `cut_off` 推成 `cooked` 的订单数 */
  preparedCount: number;
  /** 当日该楼群的订单状态分布（全量）—— 用来区分「已经备过」与「这天本来没单」 */
  breakdown: OrderStatusBreakdown;
  /** 本次什么都没改（幂等重复点击，或没有停在「已截单」的单） */
  noop: boolean;
  note: string;
}

/**
 * D61 口径说明（随出参下发）
 *
 * ⚠️ 这段话是**产品口径**的一部分，不是注释 —— 端上原样展示，不复制第二份。
 *    刻意点明「本页不区分两种成因」，因为在数字上它们长得一模一样，
 *    假装能区分比说不知道更危险（同 #55「让系统如实说我没做那一步」）。
 */
export const DELIVERY_LIST_NOTE =
  '配送单份数在 T 日 00:30 生成时**定格**（跑批对已存在的单不覆盖，以免抹掉人工录入的司机 / 车牌）。' +
  '若某行份数与订单不符，有两种成因：① 有人在本页做过人工修正 —— 谁改的、改成多少，' +
  '去「系统管理 · 操作日志」按模块 `delivery` 查该单 id；' +
  '② 截单之后订单侧发生了退款 / 取消，而配送单份数不会跟着降。本页不区分这两者。';

/**
 * 楼群订单明细的口径说明
 *
 * ⭐ 必须与卡片份数**同一口径**：现场最伤人的不是「数字不准」，而是
 *    「卡片说 23 份，点开数一遍是 21 份」—— 一旦发生，之后每个数字都会被重新数一遍。
 *    故列出被排除的两种状态，让员工看到「少了几单」时能自己对上。
 */
export const DELIVERY_ORDERS_NOTE =
  '只列已付款、未取消的订单，合计正好等于卡片上的份数。' +
  '按工位排序，同一工位的会挨在一起，方便一次拿走；' +
  '它只是文字顺序，不是楼层路线，别照着这个顺序爬楼。';

/**
 * 按工位把同一工位的订单聚在一起（员工可以一次拿走）
 *
 * ⚠️ 是**字典序，不是路线顺序**：`workstation` 是自由文本（表单只校验必填），
 *    同一栋楼里「A座12层」「12A」「12-03」会散在三处。真路线得先把工位结构化
 *    （楼 / 层 / 房）才谈得上 —— 现在没有那三列，不要假装排出了路线。
 */
function compareByWorkstation(a: DeliveryOrderItem, b: DeliveryOrderItem): number {
  const wa = (a.workstation ?? '').trim();
  const wb = (b.workstation ?? '').trim();
  // 有工位的在前，空工位的沉底（空工位无法投递，必须被看见，但不该打断分组）
  if (Boolean(wa) !== Boolean(wb)) return wa ? -1 : 1;
  if (wa !== wb) return wa < wb ? -1 : 1;
  return a.id - b.id;
}

// ==========================================================================
// Q3 送达凭证（`ab_delivery_proof`）· 出参
// ==========================================================================

/** Q3 · 一张凭证（列表与新增共用同一形状 —— 不写两份表述） */
export interface DeliveryProofItem {
  id: number;
  deliveryRecordId: number;
  url: string;
  kind: string;
  /** 类型中文（服务端下发 · 端上不维护第二份映射） */
  kindText: string;
  remark: string | null;
  /** 上传人 `admin_user_id`（`null` = 早期数据或未知来源） */
  uploadedBy: number | null;
  createdAt: string | null;
  /** 已撤销时刻（`null` = 有效） */
  revokedAt: string | null;
}

/** Q3 · 新增凭证出参 */
export interface DeliveryProofCreateResult {
  proof: DeliveryProofItem;
  /** 该配送单名下**有效**凭证的现有张数（含本次新增 —— 端上不用自己 +1） */
  aliveCount: number;
  note: string;
}

/** Q3 · 凭证列表出参 */
export interface DeliveryProofListResult {
  deliveryRecordId: number;
  /** 实际生效的筛选范围（回显，端上不自己推） */
  scope: string;
  list: DeliveryProofItem[];
  count: number;
  /** 该单名下**有效**凭证张数（`scope` 不是 `alive` 时也有 —— 运营真正关心的数） */
  aliveCount: number;
  note: string;
}

/** Q3 · 撤销凭证出参 */
export interface DeliveryProofRevokeResult {
  id: number;
  deliveryRecordId: number;
  revokedAt: string;
  /** 撤销后该单名下**有效**凭证张数 */
  aliveCount: number;
  note: string;
}

/** Q3 口径说明（随出参下发 · 端上不复制第二份文案） */
export const DELIVERY_PROOF_NOTE =
  '送达凭证是**举证材料**：撤销只打标记，行仍保留（「曾有一张被撤掉的凭证」本身要可查）。' +
  '上传走「系统管理 · 媒体上传」拿地址后再挂到本单 —— 上传是通用能力，' +
  '「这张图属于哪张配送单」才是配送域的事。';

/**
 * 配送服务（M4-1 · 4.3）
 *
 * 权威口径：《订单状态机与全链路流转 v1.0》§3 —— T 日 00:30 生成配送单 `ab_delivery_record`
 *
 * ## 粒度：按**楼群**，不是按订单
 * `ab_delivery_record` 的唯一键是 `(meal_date, building_group_id)`（见实体 `uk_delivery_date_group`），
 * 即**一天一个楼群一张单**。这与实际履约一致：一车货送到一个楼群，团长在楼下收。
 * 所以本服务把订单**聚合到楼群**后建单，而不是一单一单建。
 *
 * ## 份数口径
 * 与「推备料量」同源：计入 `status NOT IN ('pending_pay', 'cancelled')` 的订单。
 * 两者必须一致 —— 否则会出现「供应商做了 120 份、配送只送 100 份」，
 * 而对不上时**两边都不报错**。
 *
 * ## 幂等
 * 已存在 `(meal_date, building_group_id)` 的行即跳过，**不覆盖** ——
 * 配送单一旦生成就可能被运营填写司机 / 车牌（`driver_name` / `plate_no`），
 * 重算会把这些人工录入抹掉。份数在截单后已定格，本就无需刷新。
 */
@Injectable()
export class DeliveryService {
  private readonly logger = new Logger('Delivery');

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(DeliveryRecord)
    private readonly deliveryRepo: Repository<DeliveryRecord>,
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    @InjectRepository(BuildingGroup) private readonly groupRepo: Repository<BuildingGroup>,
    @InjectRepository(MealAssignment)
    private readonly assignmentRepo: Repository<MealAssignment>,
    @InjectRepository(DeliveryProof)
    private readonly proofRepo: Repository<DeliveryProof>,
    /** 送达群通知的文案真源（`ab_message_template.group_content`，不是代码常量） */
    @InjectRepository(MessageTemplate)
    private readonly templateRepo: Repository<MessageTemplate>,
    /** 送达通知：通道由 DeliveryNotifyService 一处决定（应用消息优先，群机器人兜底） */
    private readonly notify: DeliveryNotifyService,
    /**
     * 送达通知的**收件人来源**：绑了企微身份的运营账号
     *
     * ⛔ 刻意放在构造函数**最后**：加在中间会挪动前面 `@InjectRepository` 的注入位置，
     *    现有单测按位置 new 出来的实例会静默错位（`notify` 收到一个 `{enabled:false}`、
     *    真正的通道变成 undefined，运行期才炸）。
     */
    @InjectRepository(AdminUser)
    private readonly adminRepo: Repository<AdminUser>,
    /**
     * 楼级送达事实（第 41 张表 `ab_delivery_building_arrival`）
     *
     * 配送单的粒度是**楼群**，而一个楼群可含多栋楼。这张表把「到达」下沉到楼，
     * 逐栋写、逐栋推进该楼订单，避免一次点击把整群标成已送达。
     */
    @InjectRepository(DeliveryBuildingArrival)
    private readonly arrivalRepo: Repository<DeliveryBuildingArrival>,
    /** 楼名（楼级明细与送达通知文案要用：`{{buildingName}}` 现在是楼名，不再是楼群名） */
    @InjectRepository(Building)
    private readonly buildingRepo: Repository<Building>,
  ) {}

  /**
   * 为某出餐日按楼群生成配送单（跑批入口 · 由 `tasks/delivery-generate.task.ts` 委托）
   *
   * @param date 出餐日（T 日 · 由 `ScheduleService.targetDate('today')` 得出）
   */
  async generateByDate(date: string): Promise<DeliveryGenerateResult> {
    const expectedAt = arrivalAtOf(date);

    // ---- ① 聚合：楼群 → 份数（与 D61 列表**共用同一份口径**，见 aggregateOrderQuantity） ----
    const soldOf = await this.aggregateOrderQuantity(date);

    // 当日有分配但一份未售的楼群也要认出来 —— 它们是 emptyGroups 而非「不存在」
    const assignments = await this.assignmentRepo.find({ where: { mealDate: date } });
    const allGroupIds = [...new Set(assignments.map((a) => Number(a.buildingGroupId)))];

    const created: DeliveryGenerateResult['list'] = [];
    let skipped = 0;
    let emptyGroups = 0;
    let totalQuantity = 0;

    if (allGroupIds.length) {
      const [existed, groups] = await Promise.all([
        this.deliveryRepo.find({ where: { mealDate: date } }),
        this.groupRepo.find({ where: { id: In(allGroupIds) } }),
      ]);
      const existedKeys = new Set(existed.map((d) => d.buildingGroupId));
      const nameOf = new Map(groups.map((g) => [g.id, g.name ?? null]));

      const toCreate: Array<Partial<DeliveryRecord>> = [];
      for (const groupId of allGroupIds) {
        const qty = soldOf.get(groupId) ?? 0;
        if (qty <= 0) {
          emptyGroups += 1;
          continue;
        }
        totalQuantity += qty;
        if (existedKeys.has(groupId)) {
          skipped += 1;
          continue;
        }
        toCreate.push({
          mealDate: date,
          buildingGroupId: groupId,
          expectedAt,
          totalQuantity: qty,
          status: 'pending',
        });
        created.push({
          buildingGroupId: groupId,
          groupName: nameOf.get(groupId) ?? null,
          totalQuantity: qty,
        });
      }

      if (toCreate.length) {
        const saved = await this.deliveryRepo.save(this.deliveryRepo.create(toCreate));
        const idOf = new Map(saved.map((s) => [s.buildingGroupId, s.id]));
        for (const c of created) c.id = idOf.get(c.buildingGroupId);
      }
    }

    // ---- ② 可信度告警：截单是否真的跑过 ----
    // ⚠️ 判据必须是 `POST_CUTOFF_ORDER_STATUS`（`cut_off` **或更靠后**），不能只数 `cut_off`：
    //    手动补跑顺序颠倒（先出餐确认、后生成配送单）时订单已推进成 `cooked`，
    //    只数 `cut_off` 会得到 0 而对正常订单误报「截单没跑」（OBS-7）。
    const closedCount = await this.orderRepo.count({
      where: { mealDate: date, status: In(POST_CUTOFF_ORDER_STATUS) },
    });
    let warning: string | null = null;
    if (created.length && closedCount === 0) {
      warning =
        `生成配送单时未发现任何「已截单」（或更靠后的履约态）订单（date=${date}）—— ` +
        '请确认截单任务是否已执行。份数可能偏小，建议核对后重跑 `cutoff`。';
      this.logger.warn(warning);
    }

    if (created.length) {
      this.logger.log(
        `配送单生成 date=${date} 新建 ${created.length} 单 / 合计 ${totalQuantity} 份 ` +
          `预计送达 ${toBjIso(expectedAt)}（幂等跳过 ${skipped} / 无单楼群 ${emptyGroups}）`,
      );
    }

    return {
      date,
      created: created.length,
      skipped,
      emptyGroups,
      totalQuantity,
      groupCount: allGroupIds.length,
      expectedAt: toBjIso(expectedAt),
      list: created,
      warning,
    };
  }

  /**
   * 按楼群聚合「订单份数」（备料量口径）
   *
   * ⭐ **口径唯一真相**：跑批生成配送单（4.3）与 D61 列表的「订单份数」对比
   *    都走本方法。若两处各写一遍 SQL，将来改口径只改了一处，就会出现
   *    「生成的份数」与「页面上显示的应送份数」不一致，而**两边都不报错**。
   *
   * 计入：`status NOT IN ('pending_pay', 'cancelled')` —— 与「推备料量」同源。
   */
  private async aggregateOrderQuantity(date: string): Promise<Map<number, number>> {
    const rows = await this.orderRepo
      .createQueryBuilder('o')
      .select('o.building_group_id', 'buildingGroupId')
      .addSelect('SUM(o.quantity)', 'quantity')
      .where('o.meal_date = :date', { date })
      .andWhere('o.status NOT IN (:...excluded)', {
        excluded: [OrderStatus.PENDING_PAY, OrderStatus.CANCELLED],
      })
      .groupBy('o.building_group_id')
      .getRawMany<{ buildingGroupId: string | number; quantity: string | number }>();

    return new Map(rows.map((r) => [Number(r.buildingGroupId), Number(r.quantity ?? 0)] as const));
  }

  /** 最近一个有配送单的出餐日（D61 `date` 缺省时用） */
  private async latestDeliveryDate(): Promise<string | null> {
    const rows = await this.deliveryRepo.find({ order: { mealDate: 'DESC' }, take: 1 });
    return rows[0]?.mealDate ?? null;
  }

  /** 取可人工修正字段的快照（D61 行 / D62 `before` / 冲突出参共用） */
  private snapshotOf(r: DeliveryRecord): DeliverySnapshot {
    return {
      totalQuantity: r.totalQuantity,
      driverName: r.driverName ?? null,
      driverPhone: r.driverPhone ?? null,
      plateNo: r.plateNo ?? null,
      remark: r.remark ?? null,
    };
  }

  // =====================================================================
  // D61 / D62：后台查看与人工修正（M5-1 · 挂账 #61）
  // =====================================================================

  /**
   * 按出餐日列出配送单（D61 · 后台）
   *
   * `date` 缺省取**最近一个有配送单的出餐日** —— 配送单是 T 日 00:30 生成的，
   * 运营白天打开页面想看的是今天这批，而「今天」在 00:30 之前还没有单；
   * 用「最近有单的日期」才不会打开就是空页。
   */
  async listByDate(q: DeliveryListQueryDto): Promise<DeliveryListResult> {
    const statusOptions = DELIVERY_STATUS_ORDER.map((s) => ({
      value: s as string,
      label: DELIVERY_STATUS_LABEL[s] ?? (s as string),
    }));

    const date = q.date ?? (await this.latestDeliveryDate());
    if (!date) {
      return {
        date: null,
        list: [],
        summary: {
          count: 0,
          totalQuantity: 0,
          totalOrderQuantity: 0,
          mismatchCount: 0,
          manualInputCount: 0,
          proofMissingCount: 0,
          byStatus: [],
        },
        reason:
          '还没有任何配送单。配送单在出餐日 00:30 按楼群自动生成（或经运维补跑 `delivery-generate`），生成后本页才有数据。',
        note: DELIVERY_LIST_NOTE,
        statusOptions,
      };
    }

    const records = await this.deliveryRepo.find({
      where: {
        mealDate: date,
        ...(q.buildingGroupId ? { buildingGroupId: q.buildingGroupId } : {}),
        ...(q.status ? { status: q.status } : {}),
      },
      order: { buildingGroupId: 'ASC' },
    });

    // ⚠️ 份数对比必须用**全量**订单聚合（不受 `status` / `buildingGroupId` 筛选影响）——
    //    否则筛了 status 之后「订单份数」也跟着只剩那部分，差异会被算成一个
    //    毫无意义的数（同 §28「出参一份口径、落库另一份口径」的教训）。
    const [orderQty, groups, orderBreak, proofCount] = await Promise.all([
      this.aggregateOrderQuantity(date),
      records.length
        ? this.groupRepo.find({ where: { id: In(records.map((r) => r.buildingGroupId)) } })
        : Promise.resolve([] as BuildingGroup[]),
      // 订单状态分布同样取**全量**（不受筛选影响）—— 理由同上
      this.aggregateOrderBreakdown(date),
      // Q3：凭证张数**只按本次列出的这些单**聚合（与订单聚合的「取全量」不同：
      //     凭证挂在配送单上，筛掉的单根本不该来查它的凭证）
      this.countAliveProofs(records.map((r) => r.id)),
    ]);
    const nameOf = new Map(groups.map((g) => [g.id, g.name ?? null]));

    const list = records.map((r) =>
      this.toRow(
        r,
        orderQty.get(r.buildingGroupId) ?? 0,
        nameOf.get(r.buildingGroupId) ?? null,
        orderBreak.get(r.buildingGroupId) ?? [],
        proofCount.get(r.id) ?? 0,
      ),
    );

    return {
      date,
      list,
      summary: {
        count: list.length,
        totalQuantity: list.reduce((s, r) => s + r.totalQuantity, 0),
        totalOrderQuantity: list.reduce((s, r) => s + r.orderQuantity, 0),
        mismatchCount: list.filter((r) => r.quantityMismatch).length,
        manualInputCount: list.filter((r) => r.hasManualInput).length,
        proofMissingCount: list.filter((r) => r.proofCount === 0).length,
        byStatus: DELIVERY_STATUS_ORDER.map((s) => ({
          status: s as string,
          statusText: DELIVERY_STATUS_LABEL[s] ?? (s as string),
          count: list.filter((r) => r.status === s).length,
        })).filter((b) => b.count > 0),
      },
      note: DELIVERY_LIST_NOTE,
      statusOptions,
    };
  }

  /**
   * 某张配送单对应的**楼群订单明细**（员工端 · 第三批）
   *
   * ## 入参刻意**只收配送单 id**
   *
   * 日期与楼群由服务端从这张单里读出来。若让前端传 `date` + `buildingGroupId`，
   * 就会出现「A 楼的单配了 B 楼的日期」这种**查得到、不报错、份数还差不多**的错配 ——
   * 它不会以异常形式暴露，只会在现场变成「这单我们不认识」。
   *
   * ## 份数口径
   *
   * `WHERE` 与 `aggregateOrderQuantity()`（卡片份数）**逐字一致**；
   * 谁改了这里、忘了那里，`orderQuantity` 与 `totalQuantity` 就会在列表页与详情页
   * 各说一套。**改一处时必须同时看另一处**。
   */
  async listOrdersOfRecord(recordId: number): Promise<DeliveryOrderListResult> {
    const record = await this.deliveryRepo.findOne({ where: { id: recordId } });
    if (!record) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${recordId} 不存在`);
    }

    // ⚠️ `meal_date` 是 DATE 列 ⇒ mysql2 读出来是 **Date 对象**（实体声明是 string，
    //    tsc 拦不住）。直接绑进 `meal_date = :date` 会带时间部分，跨零点就查到隔壁那天，
    //    而且**不报错**（同 `backfillCookedOnDelivery` 的教训）。
    const date = toBizDateStr(record.mealDate);

    const [group, orders] = await Promise.all([
      this.groupRepo.findOne({ where: { id: record.buildingGroupId } }),
      this.orderRepo.find({
        where: {
          mealDate: date,
          buildingGroupId: record.buildingGroupId,
          // ⭐ 与 `aggregateOrderQuantity()` 同一口径：待支付 / 已取消不计份数
          status: Not(In([OrderStatus.PENDING_PAY, OrderStatus.CANCELLED])),
        },
      }),
    ]);

    const list = orders
      .map((o) => ({
        id: o.id,
        orderNo: o.orderNo,
        recipientName: o.recipientName ?? null,
        workstation: o.workstation ?? null,
        quantity: Number(o.quantity),
        status: o.status,
        statusText: ORDER_STATUS_VIEW[o.status as OrderStatus]?.admin ?? o.status,
      }))
      .sort(compareByWorkstation);

    return {
      deliveryId: record.id,
      mealDate: date,
      buildingGroupId: Number(record.buildingGroupId),
      buildingGroupName: group?.name ?? null,
      orderCount: list.length,
      totalQuantity: list.reduce((s, x) => s + x.quantity, 0),
      list,
      note: DELIVERY_ORDERS_NOTE,
    };
  }

  /** 组装一行为出参（份数差异与人工痕迹在此判定） */
  private toRow(
    r: DeliveryRecord,
    orderQuantity: number,
    groupName: string | null,
    orderStatusBreakdown: OrderStatusBreakdown = [],
    proofCount = 0,
  ): DeliveryRow {
    const quantityDiff = Number(r.totalQuantity) - orderQuantity;
    return {
      id: r.id,
      mealDate: r.mealDate,
      buildingGroupId: r.buildingGroupId,
      buildingGroupName: groupName,
      expectedAt: r.expectedAt ? toBjIso(r.expectedAt) : null,
      actualAt: r.actualAt ? toBjIso(r.actualAt) : null,
      totalQuantity: Number(r.totalQuantity),
      orderQuantity,
      quantityDiff,
      quantityMismatch: quantityDiff !== 0,
      hasManualInput: Boolean(r.driverName || r.driverPhone || r.plateNo || r.remark),
      driverName: r.driverName ?? null,
      driverPhone: r.driverPhone ?? null,
      plateNo: r.plateNo ?? null,
      remark: r.remark ?? null,
      status: r.status,
      statusText: DELIVERY_STATUS_LABEL[r.status] ?? r.status,
      version: r.version,
      proofCount,
      orderStatusBreakdown,
    };
  }

  /**
   * 按楼群聚合「订单状态分布」（M5-8 · 履约链可见性）
   *
   * 与 `aggregateOrderQuantity()` 同一份 `WHERE`（排除 `pending_pay` / `cancelled`）——
   * 两份口径若不一致，就会出现「份数对得上、状态分布加起来对不上」这种
   * **自己跟自己矛盾**的出参（同 D61「两处各写一遍 SQL」的教训）。
   * 故这里的分组键多一列 `status`，过滤条件**逐字复用**同一段。
   */
  private async aggregateOrderBreakdown(date: string): Promise<Map<number, OrderStatusBreakdown>> {
    const rows = await this.orderRepo
      .createQueryBuilder('o')
      .select('o.building_group_id', 'buildingGroupId')
      .addSelect('o.status', 'status')
      .addSelect('COUNT(*)', 'orderCount')
      .addSelect('SUM(o.quantity)', 'quantity')
      .where('o.meal_date = :date', { date })
      .andWhere('o.status NOT IN (:...excluded)', {
        excluded: [OrderStatus.PENDING_PAY, OrderStatus.CANCELLED],
      })
      .groupBy('o.building_group_id')
      .addGroupBy('o.status')
      .getRawMany<{
        buildingGroupId: string | number;
        status: string;
        orderCount: string | number;
        quantity: string | number;
      }>();

    const out = new Map<number, OrderStatusBreakdown>();
    for (const r of rows) {
      const gid = Number(r.buildingGroupId);
      const list = out.get(gid) ?? [];
      list.push({
        status: r.status,
        statusText: ORDER_STATUS_VIEW[r.status as OrderStatus]?.admin ?? r.status,
        orderCount: Number(r.orderCount),
        quantity: Number(r.quantity),
      });
      out.set(gid, list);
    }
    // 按**主流程进度**排序（与 `STATUS_PROGRESS` 同一顺序），异常态附在末尾 ——
    // 让「订单走到哪一步了」在列表里是**从上到下**可读的，而不是字典序
    const rank = [
      OrderStatus.CUT_OFF,
      OrderStatus.COOKED,
      OrderStatus.DELIVERING,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
      OrderStatus.REFUND_APPLYING,
      OrderStatus.REFUNDED,
    ];
    for (const list of out.values()) {
      list.sort(
        (a, b) => rank.indexOf(a.status as OrderStatus) - rank.indexOf(b.status as OrderStatus),
      );
    }
    return out;
  }

  // =====================================================================
  // D63：配送单状态推进（履约流转 · M5-8 · 状态机 T8 / T9）
  // =====================================================================

  /**
   * 推进配送单状态（D63）并把**订单**一起推到位（状态机 T8 / T9）
   *
   * ## 为什么这是 #79 的另一半
   * `delivery.service` 此前只**读** `cut_off` 订单生成配送单，**从不写 `ab_order.status`**
   * —— 于是 `cooked` / `delivering` / `delivered` 三个状态全仓零写入点，
   * 订单支付后永远停在 `cut_off`（详见 `supplier.service.advanceOrdersToCooked` 的注释）。
   * 本方法是 T8 / T9 的**唯一写入点**：货拉拉发出 → 订单 `delivering`；
   * 送到楼下 → 订单 `delivered`，下游 T10（团长确认）/ T11（14:00 兜底）**这才可达**。
   *
   * ## 四道闸门（顺序不可调换：先判「有没有」，再判「是不是你的版本」，最后判「能不能这么走」）
   * ① **存在性** → `30017`
   * ② **乐观锁** → `30016`（`version` 不匹配即拒，附 `current`）
   * ③ **单向性** → `30018`：只能向前（`pending → called → en_route → arrived`），
   *    回退 / 跳级 / 原地一律拒，附 `data.allowed`
   * ④ **CAS 写入** → 前置校验与写入之间仍有窗口，写入时再带一次 `version`，`affected=0` → `30016`
   *
   * ## 订单联动是「尽力而为 + 如实报告」，不是「要么全成要么全败」
   * 物理世界不会因为系统里订单状态不对就不发车 —— 若把「订单必须都在 `cooked`」
   * 当作推进的前置条件，运营会被**卡在门口**，然后绕过系统直接打电话（系统失去记录）。
   * 故：能推的推（条件更新 `cooked → delivering`），推不动的**如实计数**在
   * `orderTransition.remaining` 里，并给一句人能照着排查的 `note`。
   * ⚠️ 这不是「静默跳过」：数字与话都在出参里，且订单停在 `cut_off` 会在
   *    T 日 14:00 的 `auto-confirm` 里被计入 `notDelivered`（fail-closed 的告警出口）。
   *
   * ## T9 的「取餐通知」为什么不在本方法里发
   * 状态机 T9 的副作用列写着「订阅消息：取餐通知（团长）」，但**场景 `leader_delivery`
   * 一期渠道只有微信群**（`message-template.specs.ts` 里 `wiring='pending'`，
   * 理由是原型原文「初期采用微信群人工通知兜底」）。往 `wechat_group` 场景调
   * `MessageService.notify()` 会被它自己判为「无程序投递点」而跳过 ——
   * 加一个必然跳过的调用点，只会让接线状态变成假的 `live`。故此处**不装样子**，
   * 由运营按场景文案人工发群（P36 页面可复制），并已如实登记在《缺陷与陷阱》。
   */
  async advanceStatus(
    id: number,
    dto: DeliveryStatusAdvanceDto,
    operatorId?: number | null,
  ): Promise<DeliveryAdvanceResult> {
    // ---- ① 存在性 ----
    const record = await this.deliveryRepo.findOne({ where: { id } });
    if (!record) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${id} 不存在`);
    }

    // ---- ② 乐观锁前置校验 ----
    if (record.version !== dto.version) {
      throw new BizException(
        ErrorCode.DELIVERY_CONFLICT,
        '这张配送单已被他人修改，请刷新后重试',
        undefined,
        { current: { ...this.snapshotOf(record), status: record.status, version: record.version } },
      );
    }

    // ---- ③ 单向 **且单步** ----
    //
    // ⚠️ `allowed` 只放**紧邻的下一态**，而不是 `slice(fromIdx + 1)` 的全部后续态。
    //    放走「跳级」的代价不是「少点两次按钮」，而是**静默跳过订单联动**：
    //    `pending → arrived` 一步到底时，`to === ARRIVED` 只会跑 T9
    //    （条件更新 `delivering → delivered`），而订单此刻还在 `cooked`
    //    —— 条件不命中 ⇒ **一单都不会动，且不报任何错**，订单永远停在 `cooked`。
    //    这正是 #79 的形状（写入点缺失 ⇒ 静默卡死），不能在刚补好它的同一批里重开一次。
    //    要让系统补记物理上已经发生的过程，正确做法是**逐步补按**（每步各留一条日志、
    //    各联动一次订单），而不是让一次请求同时代表三件事。
    const fromIdx = DELIVERY_STATUS_ORDER.indexOf(record.status as DeliveryStatus);
    const allowed =
      fromIdx < 0 || fromIdx >= DELIVERY_STATUS_ORDER.length - 1
        ? []
        : [DELIVERY_STATUS_ORDER[fromIdx + 1] as string];
    if (!allowed.includes(dto.to)) {
      throw new BizException(
        ErrorCode.DELIVERY_STATUS_ILLEGAL,
        `配送单当前状态「${DELIVERY_STATUS_LABEL[record.status] ?? record.status}」不能推进到` +
          `「${DELIVERY_STATUS_LABEL[dto.to] ?? dto.to}」—— 履约流只能向前，且**一次只能一步**` +
          (allowed.length
            ? `，当前可推进到：${allowed.map((s) => DELIVERY_STATUS_LABEL[s] ?? s).join('、')}`
            : '（已是终态）'),
        undefined,
        {
          current: { status: record.status, version: record.version },
          allowed,
        },
      );
    }

    const at = new Date();
    const group = await this.groupRepo.findOne({ where: { id: record.buildingGroupId } });

    const outcome = await this.dataSource.transaction(async (m: EntityManager) => {
      // ---- ④ CAS 推进配送单 ----
      const upd = await m
        .createQueryBuilder()
        .update(DeliveryRecord)
        .set({
          status: dto.to,
          actualAt: dto.to === DeliveryStatus.ARRIVED ? at : record.actualAt,
          version: record.version + 1,
          updatedAt: at,
        })
        .where('id = :id AND version = :version', { id, version: record.version })
        .execute();
      if (!upd.affected) {
        const fresh = await m.findOne(DeliveryRecord, { where: { id } });
        throw new BizException(
          ErrorCode.DELIVERY_CONFLICT,
          '这张配送单刚刚被他人修改，请刷新后重试',
          undefined,
          {
            current: fresh
              ? { ...this.snapshotOf(fresh), status: fresh.status, version: fresh.version }
              : null,
          },
        );
      }

      const logs: QueryDeepPartialEntity<OperationLog>[] = [
        {
          adminUserId: operatorId ?? null,
          module: 'delivery',
          action: '推进配送状态',
          targetId: String(id),
          requestData: {
            mealDate: record.mealDate,
            buildingGroupId: record.buildingGroupId,
            to: dto.to,
            note: dto.note ?? null,
          },
          snapshot: {
            fromStatus: record.status,
            toStatus: dto.to,
            source: 'admin',
            reason: dto.note ?? '履约流转',
          },
        },
      ];

      // ---- ⑤ 联动订单（T8 / T9）----
      //
      // ⚠️ **两段迁移刻意各写一个具名方法**，而不是共用「传 `to` 进去」的通用循环：
      //    写法上 `set({ status: to })` 更短，但那样两处订单状态写入点在静态扫描下
      //    都是「动态值 · 判不出来」—— 而门禁 `state:audit` 正是靠**能静态判定**才
      //    对得上「声明 ↔ 写入点」。把状态写成变量，等于亲手把 #79 逃过全部门禁的
      //    那个盲区重新打开一次（同批的教训：**不要为了少写几行，把可对账性让掉**）。
      let advanced = 0;
      let transition: OrderTransitionHit | null = null;
      if (dto.to === DeliveryStatus.EN_ROUTE) {
        transition = await this.advanceGroupOrdersToDelivering(m, record, logs, operatorId);
      } else if (dto.to === DeliveryStatus.ARRIVED) {
        transition = await this.advanceGroupOrdersToDelivered(m, record, logs, operatorId);
      }
      advanced = transition?.advanced ?? 0;
      await m.getRepository(OperationLog).insert(logs);

      // 推进后的分布（事务内取，与本次写入同一快照）
      const remaining = await this.breakdownOf(m, record.mealDate, record.buildingGroupId);

      return { advanced, transition, remaining };
    });

    this.logger.log(
      `配送单推进 id=${id}（${record.mealDate} / 楼群 ${record.buildingGroupId}）` +
        `${record.status} → ${dto.to}` +
        (outcome.transition
          ? ` · 联动订单 ${outcome.advanced} 单 ` +
            `${outcome.transition.from} → ${outcome.transition.to}`
          : ' · 无订单联动（已叫车阶段不动订单）') +
        (operatorId ? `（操作人#${operatorId}）` : ''),
    );

    const fromText = DELIVERY_STATUS_LABEL[record.status] ?? record.status;
    const toText = DELIVERY_STATUS_LABEL[dto.to] ?? dto.to;
    const pair = outcome.transition;
    let transitionNote: string | undefined;
    if (pair && outcome.advanced === 0) {
      const stillFrom = outcome.remaining.find((r) => r.status === pair.from);
      transitionNote = stillFrom
        ? `该楼群当日仍有 ${stillFrom.orderCount} 单停在「${stillFrom.statusText}」而无法推进 —— ` +
          '请先确认上游是否完成（出餐确认 / 上一段发车），订单不会替物理流程做假设'
        : `该楼群当日已没有停在「${ORDER_STATUS_VIEW[pair.from]?.admin ?? pair.from}」的订单（可能已推进过）`;
    }

    return {
      id,
      mealDate: record.mealDate,
      buildingGroupId: record.buildingGroupId,
      buildingGroupName: group?.name ?? null,
      from: record.status,
      fromText,
      to: dto.to,
      toText,
      version: record.version + 1,
      actualAt: dto.to === DeliveryStatus.ARRIVED ? toBjIso(at) : toBjIso(record.actualAt),
      orderTransition: pair
        ? {
            from: pair.from,
            fromText: ORDER_STATUS_VIEW[pair.from]?.admin ?? pair.from,
            to: pair.to,
            toText: ORDER_STATUS_VIEW[pair.to]?.admin ?? pair.to,
            advanced: outcome.advanced,
            remaining: outcome.remaining,
            ...(transitionNote ? { note: transitionNote } : {}),
          }
        : null,
      note:
        (pair
          ? `本次已联动订单：${ORDER_STATUS_VIEW[pair.from]?.admin ?? pair.from} → ` +
            `${ORDER_STATUS_VIEW[pair.to]?.admin ?? pair.to}（${outcome.advanced} 单）。`
          : '「已叫车」只是运力安排，货还在加工场所 —— **订单状态刻意不动**，' +
            '订单要到「配送中」（货拉拉发出）才推进，这不是漏了联动。') +
        (dto.to === DeliveryStatus.ARRIVED
          ? '⭐ 送达通知（场景 `leader_delivery`）一期渠道为微信群，需运营按模板文案人工发群；' +
            '订阅消息渠道属二期（缺微信模板 ID）。'
          : ''),
    };
  }

  // =====================================================================
  // D65：一键完成配送（「货已到楼」这一次宣告 → 逐跳补记）
  // =====================================================================

  /**
   * 一键完成配送（`pending → arrived`，服务端**逐跳**推进）
   *
   * ## 为什么要有这个方法
   * 实物履约里，运营/驻场员工真正掌握的事实只有一个：**货到没到楼**。
   * 「叫车 / 在途」他们两个中间态对不跟车的人是**不可观测**的，逼他们各点一次，
   * 结果不是更准，而是**没人点** —— 生产实证：`ab_delivery_record` 7 张全停在
   * `pending`（最早 10-28），后台每天 11:30 后挂着一条「逾期未送达」假警。
   *
   * ## 语义边界：合并的是**点击**，不是**迁移**
   * 内部逐跳调用 `advanceStatus`，每跳各自：写一条操作日志、各联动一次订单
   * （T8 `cooked → delivering`、T9 `delivering → delivered`）。
   * ⛔ 不能一步改到 `arrived`：那会跳过 T8，T9 的条件更新（`delivering → delivered`）
   * 全部不命中 ⇒ **一单不动、且不报错**（#79 的形状），订单永远停在上游。
   *
   * ## 订单还停在「已截单」时，为什么由**送达事实**反推「已备货」
   * 出餐确认（`cut_off → cooked`）一期挂在供应商账号上，而多数供货方**没有账号**
   * （生产 `ab_admin_user` 只绑了 4 家，模板供货方有 8 家）。若不处理，
   * 配送单走到 `arrived` 时订单还在 `cut_off`，T9 空转，整条链路等于白推。
   * 物理上「货没做出来不可能送到」⇒ 送达这一事实**必然蕴含**备货已完成，
   * 故在推进到「配送中」之前补记 `cooked`，并**逐单写日志**（`source: 'delivery_complete'`），
   * 让「谁在什么时候代供应商确认了备货」可追。这不是伪造：它记录的是**推定**，
   * 且推定的依据（送达）同样留痕。
   *
   * ## 幂等
   * 已是 `arrived` 时直接返回 `noop=true`，不改库、不写日志（重复点击不产生假变更）。
   *
   * ## 部分成功怎么办
   * 任一跳抛错（乐观锁冲突等）都会中断循环，已完成的跳**保持已生效**
   * （每跳各自事务）—— 物理事实已经发生，不能因为后一跳失败就回滚前一跳。
   * 调用方拿到的 `steps` 如实反映走到了哪一步，重试会从当前态继续。
   */
  async completeAll(
    id: number,
    dto: DeliveryCompleteDto,
    operatorId?: number | null,
  ): Promise<DeliveryCompleteResult> {
    const before = await this.deliveryRepo.findOne({ where: { id } });
    if (!before) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${id} 不存在`);
    }
    // 乐观锁只校验**入口**那一次：循环内每跳都用刚读到的最新 version（与单步推进同机制）
    //
    // ⚠️ `dto.version` 可省略（见 DTO 注释）：本方法不携带任何「用户看到的旧值」
    //    （不改份数 / 司机 / 车牌），只是一次单向推进 + 幂等重复调用 ——
    //    没有可被旧快照覆盖的字段，故不强制。后台页仍会传，用来提示「你看的是旧数据」。
    if (dto.version != null && before.version !== dto.version) {
      throw new BizException(
        ErrorCode.DELIVERY_CONFLICT,
        '这张配送单已被他人修改，请刷新后重试',
        undefined,
        { current: { ...this.snapshotOf(before), status: before.status, version: before.version } },
      );
    }

    // ⭐ 楼级分支：只把这**一栋楼**记为到达
    //
    // 为什么不是「把整群的到达记录里挑一条改」：一张配送单对应一整个楼群，
    // 而楼群里可能有多栋楼（线上「国贸三期组」= A/B/C/D）。整群一次送达会把
    // 「B 座的货还在车上」写成「B 座已送达」—— 团长据此下楼会跑空，
    // 且事后查不出是谁点的（日志里只有一张单，看不出楼）。
    if (dto.buildingId != null) {
      return this.completeBuilding(before, dto, operatorId);
    }

    const steps: DeliveryAdvanceResult[] = [];
    let cookedBackfilled = 0;

    // 最多 3 跳（pending→called→en_route→arrived）；用长度兜底，永不空转
    for (let guard = 0; guard < DELIVERY_STATUS_ORDER.length; guard += 1) {
      const rec = await this.deliveryRepo.findOne({ where: { id } });
      if (!rec) break;
      if (rec.status === DeliveryStatus.ARRIVED) break;

      const idx = DELIVERY_STATUS_ORDER.indexOf(rec.status as DeliveryStatus);
      if (idx < 0 || idx >= DELIVERY_STATUS_ORDER.length - 1) break;
      const next = DELIVERY_STATUS_ORDER[idx + 1] as DeliveryStatus;

      // 走到「发出」之前：订单不能还停在「已截单」，否则 T8 条件更新全部落空
      if (next === DeliveryStatus.EN_ROUTE) {
        cookedBackfilled += await this.backfillCookedOnDelivery(rec, operatorId, dto.note);
      }

      steps.push(
        await this.advanceStatus(
          id,
          {
            to: next,
            version: rec.version,
            note: dto.note ?? '一键完成配送（逐跳补记）',
          },
          operatorId,
        ),
      );
    }

    const after = await this.deliveryRepo.findOne({ where: { id } });
    const group =
      after?.buildingGroupId != null
        ? await this.groupRepo.findOne({ where: { id: Number(after.buildingGroupId) } })
        : null;

    // ⭐ 整群一次送达时，把「每栋楼」的到达事实补齐
    //
    // 为什么整群模式也要写楼级表：楼级明细是**送达事实的唯一真源** ——
    // 后台与员工端的「这栋楼到了没有」都读它。整群模式若只改配送单状态、
    // 不落楼级行，同一张单会同时存在「已送达」与「四栋楼一条到达记录都没有」两种说法，
    // 谁先读到谁说了算 —— 这正是本项目反复踩的「两个真相」。
    let recordClosed = false;
    if (after?.status === DeliveryStatus.ARRIVED) {
      await this.fillArrivalsWholeGroup(after, operatorId, dto.note);
      recordClosed = true;
    }

    // 群通知只在**真的推进了**才发：幂等重放（连点两次「货已到楼」）不该让群里
    // 收到两条「已送达」。失败不影响结果 —— 送达这个事实已经落库。
    if (steps.length > 0) {
      await this.notifyArrived(after ?? before, { groupName: group?.name ?? null, operatorId });
    }

    return {
      id,
      mealDate: before.mealDate,
      buildingGroupId: Number(before.buildingGroupId),
      buildingGroupName: group?.name ?? null,
      buildingId: null,
      buildingName: null,
      from: before.status,
      fromText: DELIVERY_STATUS_LABEL[before.status] ?? before.status,
      to: after?.status ?? before.status,
      toText:
        DELIVERY_STATUS_LABEL[after?.status ?? before.status] ?? after?.status ?? before.status,
      version: after?.version ?? before.version,
      actualAt: after?.actualAt ? toBjIso(after.actualAt) : null,
      steps,
      cookedBackfilled,
      /** 本次是否让配送单收口为「已送达」（整群模式恒真；楼级模式看是否最后一栋） */
      recordClosed,
      noop: steps.length === 0,
      note:
        steps.length === 0
          ? '这张配送单已是「已送达」，本次未做任何改动。'
          : `已逐跳补记 ${steps.length} 步（${steps.map((s) => s.toText).join(' → ')}）` +
            (cookedBackfilled
              ? `；其中 ${cookedBackfilled} 单原先停在「已截单」，已按「货已到楼」这一事实补记为「已备货」（逐单留痕）。`
              : '。'),
    };
  }

  /**
   * 楼级送达：只把**这一栋楼**记为到达，只推进该楼的订单（2026-12-09）
   *
   * ## 为什么「发车」仍是整群，只有「到楼」下沉到楼
   *
   * 两者是不同的事实，混在一起记就会写出错的事实：
   *   · **发车**（`en_route`）= 车装满了开出去 ⇒ 所有楼的货**都在车上**，
   *     全部订单进入「配送中」。这是**整群事实**；按楼拆反而会造出
   *     「A 座发出了、B 座没发」这种物理上不存在的状态。
   *   · **到楼**（`arrived`）= 车到了**某一栋**楼下 ⇒ 只有这栋的订单变「已送达」。
   *     这是**逐栋事实**，一次点击只能代表一个交付点。
   * ⇒ 本方法先把配送单推到 `en_route`（若还没到），再落该楼的到达事实。
   *
   * ## 为什么不新造一个 `partial_arrived` 状态
   *
   * `DELIVERY_STATUS_ORDER` 是线性数组，每个状态只有紧邻的下一态。而「部分到达」
   * 是**自循环**（到一栋、再到一栋），放进线性状态机会让「一次只能一步」失效 ——
   * 那条规则正是防「跳级导致订单联动静默落空」（#79）的闸门。
   * ⇒ 配送单状态保持「整趟车」的含义，楼级事实记在 `ab_delivery_building_arrival`。
   *
   * ## 幂等
   * 同一栋楼重复点击：订单条件更新落空（已是 `delivered`）⇒ 不重复写日志、
   * 不重复推通知；到达记录走 UPDATE 且**不改 `arrived_at`**。
   */
  private async completeBuilding(
    record: DeliveryRecord,
    dto: DeliveryCompleteDto,
    operatorId?: number | null,
  ): Promise<DeliveryCompleteResult> {
    const buildingId = Number(dto.buildingId);
    const mealDate = toBizDateStr(record.mealDate);
    const groupId = Number(record.buildingGroupId);
    const groupName = await this.nameOfGroup(groupId);

    // ---- ① 楼必须属于本单所在的楼群 ----
    const building = await this.buildingRepo.findOne({ where: { id: buildingId } });
    if (!building || Number(building.buildingGroupId) !== groupId) {
      throw new BizException(
        ErrorCode.DELIVERY_BUILDING_NOT_IN_GROUP,
        '这栋楼不属于本配送单的楼群，请刷新后重试',
        undefined,
        { buildingId, buildingGroupId: groupId },
      );
    }

    // ---- ② 这栋楼今天有没有要送的货 ----
    //
    // 「没有单」不是错误：楼群里某栋今天没人下单是正常的。回一个错误码会让员工
    // 以为系统坏了，而正确行为是**这栋楼根本不该出现在待办里**。
    const quantity = await this.quantityOfBuildingOn(mealDate, groupId, buildingId);
    if (quantity === 0) {
      const now = await this.deliveryRepo.findOne({ where: { id: record.id } });
      const st = now?.status ?? record.status;
      return {
        id: record.id,
        mealDate,
        buildingGroupId: groupId,
        buildingGroupName: groupName,
        buildingId,
        buildingName: building.name,
        from: st,
        fromText: DELIVERY_STATUS_LABEL[st] ?? st,
        to: st,
        toText: DELIVERY_STATUS_LABEL[st] ?? st,
        version: now?.version ?? record.version,
        actualAt: now?.actualAt ? toBjIso(now.actualAt) : null,
        steps: [],
        cookedBackfilled: 0,
        recordClosed: false,
        noop: true,
        note: `「${building.name}」今天没有要交付的订单（待支付 / 已取消不计），本次未做改动。`,
      };
    }

    // ---- ③ 发车是整群事实：先把配送单推到「配送中」 ----
    const { steps, cookedBackfilled } = await this.advanceToEnRoute(record, dto.note, operatorId);

    // ---- ④ 只把这栋楼的订单推到「已送达」 ----
    const deliveredOrders = await this.markBuildingDelivered(record, buildingId, operatorId);

    // ---- ⑤ 落楼级到达事实 ----
    const arrivedAt = await this.upsertBuildingArrival(
      record,
      buildingId,
      quantity,
      operatorId,
      dto.note,
    );

    // ---- ⑥ 全部有单的楼都到齐 ⇒ 配送单收口 ----
    const recordClosed = await this.maybeCloseRecord(record.id, operatorId);

    const after = await this.deliveryRepo.findOne({ where: { id: record.id } });
    const st = after?.status ?? record.status;

    // 通知只在**真的推进了订单**时发：同一栋楼连点两次不该让运营收到两条。
    if (deliveredOrders > 0) {
      await this.notifyArrived(after ?? record, {
        groupName,
        buildingName: building.name,
        quantity,
        arrivedAt,
        operatorId,
      });
    }

    return {
      id: record.id,
      mealDate,
      buildingGroupId: groupId,
      buildingGroupName: groupName,
      buildingId,
      buildingName: building.name,
      from: record.status,
      fromText: DELIVERY_STATUS_LABEL[record.status] ?? record.status,
      to: st,
      toText: DELIVERY_STATUS_LABEL[st] ?? st,
      version: after?.version ?? record.version,
      actualAt: after?.actualAt ? toBjIso(after.actualAt) : null,
      steps,
      cookedBackfilled,
      recordClosed,
      noop: deliveredOrders === 0,
      note:
        deliveredOrders === 0
          ? `「${building.name}」此前已记为到达，本次未做改动（第一次到达：${toBjIso(arrivedAt)}）。`
          : `「${building.name}」已记为到达：${quantity} 份 / ${deliveredOrders} 单推进为「已送达」。` +
            (recordClosed
              ? '全部楼已到齐，配送单已收口为「已送达」。'
              : '其余楼仍在途，配送单保持「配送中」。'),
    };
  }

  /**
   * 把配送单逐跳推到「配送中」（已在 `en_route` 或更后则不动）
   *
   * ⭐ 途中会补记「已备货」（`cut_off → cooked`）—— 与 `completeAll` 同一理由：
   * 货能到楼，必定先做好了；不补则 `en_route` 那一跳的 T8 条件更新全部落空，
   * 订单永远停在「已截单」且不报错（#79 的形状）。
   *
   * ⛔ 只推到 `en_route` 为止：`arrived` 必须由「某栋楼到达」触发，
   * 这里推过去就等于把部分送达写成了整群送达。
   */
  private async advanceToEnRoute(
    record: DeliveryRecord,
    note: string | undefined,
    operatorId?: number | null,
  ): Promise<{ steps: DeliveryAdvanceResult[]; cookedBackfilled: number }> {
    const steps: DeliveryAdvanceResult[] = [];
    let cookedBackfilled = 0;
    const enRouteIdx = DELIVERY_STATUS_ORDER.indexOf(DeliveryStatus.EN_ROUTE);

    for (let guard = 0; guard < DELIVERY_STATUS_ORDER.length; guard += 1) {
      const cur = await this.deliveryRepo.findOne({ where: { id: record.id } });
      if (!cur) break;
      const idx = DELIVERY_STATUS_ORDER.indexOf(cur.status as DeliveryStatus);
      if (idx < 0 || idx >= enRouteIdx) break;

      const next = DELIVERY_STATUS_ORDER[idx + 1] as DeliveryStatus;
      if (next === DeliveryStatus.EN_ROUTE) {
        cookedBackfilled += await this.backfillCookedOnDelivery(
          cur,
          operatorId,
          note,
          'delivery_complete',
        );
      }
      steps.push(
        await this.advanceStatus(
          record.id,
          { to: next, version: cur.version, note: note ?? '按楼标记到达，逐跳补记' },
          operatorId,
        ),
      );
    }
    return { steps, cookedBackfilled };
  }

  /** 只把**该楼**的订单 `delivering → delivered`（楼级到达的订单联动） */
  private async markBuildingDelivered(
    record: DeliveryRecord,
    buildingId: number,
    operatorId?: number | null,
  ): Promise<number> {
    return this.dataSource.transaction(async (m: EntityManager) => {
      const logs: QueryDeepPartialEntity<OperationLog>[] = [];
      const hit = await this.advanceGroupOrdersToDelivered(m, record, logs, operatorId, [
        buildingId,
      ]);
      if (logs.length) {
        await m.getRepository(OperationLog).insert(logs);
      }
      return hit.advanced;
    });
  }

  /**
   * 写 / 更新楼级到达事实，返回**首次**到达时刻
   *
   * ⛔ `arrived_at` 只在首次写入：重复点击若把它改成「这一次」，事后就看不出
   * 真实的到楼时刻了 —— 而这个时刻正是对账（「11:30 到楼、11:52 才点」）的依据。
   */
  private async upsertBuildingArrival(
    record: DeliveryRecord,
    buildingId: number,
    quantity: number,
    operatorId?: number | null,
    note?: string,
  ): Promise<Date> {
    const mealDate = toBizDateStr(record.mealDate);
    const existing = await this.arrivalRepo.findOne({
      where: { deliveryRecordId: record.id, buildingId },
    });
    if (existing) {
      // 幂等重放：份数可能因运营修正而变，说明可能补充 —— 但到达时刻是既成事实
      await this.arrivalRepo.update(
        { id: existing.id },
        { quantity, note: note ?? existing.note ?? null, updatedAt: new Date() },
      );
      return existing.arrivedAt;
    }
    const at = new Date();
    await this.arrivalRepo.insert({
      deliveryRecordId: record.id,
      buildingId,
      mealDate,
      buildingGroupId: Number(record.buildingGroupId),
      quantity,
      arrivedAt: at,
      operatorId: operatorId ?? null,
      note: note ?? null,
    } as QueryDeepPartialEntity<DeliveryBuildingArrival>);
    return at;
  }

  /**
   * 整群送达时补齐**每栋楼**的到达事实
   *
   * 楼级明细是送达事实的唯一真源。整群模式（后台「一键完成」等）若只改配送单状态
   * 而不落楼级行，同一张单会同时存在「已送达」与「四栋楼一条到达记录都没有」
   * 两种说法 —— 谁先读到谁说了算，正是本项目反复踩的「两个真相」。
   */
  private async fillArrivalsWholeGroup(
    record: DeliveryRecord,
    operatorId?: number | null,
    note?: string,
  ): Promise<void> {
    // ⛔ 楼级明细是**补充事实**：补写失败不该让「已送达」这个主事实失败
    //    （同「通知失败绝不回滚送达」的理由）。但也**绝不静默** —— 记 warn，
    //    让运维能看出「这张单已送达、却没有楼级到达行」这种半截状态。
    try {
      const mealDate = toBizDateStr(record.mealDate);
      const groupId = Number(record.buildingGroupId);
      const rows = await this.orderRepo
        .createQueryBuilder('o')
        .select('o.building_id', 'bid')
        .addSelect('SUM(o.quantity)', 'qty')
        .where('o.meal_date = :date', { date: mealDate })
        .andWhere('o.building_group_id = :gid', { gid: groupId })
        .andWhere('o.status NOT IN (:...ex)', {
          ex: [OrderStatus.PENDING_PAY, OrderStatus.CANCELLED],
        })
        .groupBy('o.building_id')
        .getRawMany<{ bid: string | number; qty: string | number | null }>();

      for (const r of rows) {
        const bid = Number(r.bid);
        if (!Number.isFinite(bid) || bid <= 0) continue;
        await this.upsertBuildingArrival(record, bid, Number(r.qty ?? 0), operatorId, note);
      }
    } catch (e) {
      this.logger.warn(
        `楼级到达补写失败 delivery=${record.id}：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * 全部**有单的楼**都到齐 ⇒ 配送单收口为「已送达」
   *
   * ## 判据是「有订单的楼」，不是「楼群里的所有楼」
   *
   * 楼群里可能有楼今天没人下单（线上国贸三期组 B/D 座就没有在任团长）。
   * 那样的楼永远不会有到达记录 —— 按「所有楼都要到」判，配送单**永远收不了口**。
   *
   * ## 部分到达时刻意不推进状态
   *
   * 配送单继续停在「配送中」，楼级明细显示「A 座已到 10:12、B 座在途」。
   * 这正是当时的事实；提前置 `arrived` 会让后台与团长端都以为全送到了。
   */
  private async maybeCloseRecord(recordId: number, operatorId?: number | null): Promise<boolean> {
    const rec = await this.deliveryRepo.findOne({ where: { id: recordId } });
    if (!rec || rec.status === DeliveryStatus.ARRIVED) return false;

    const mealDate = toBizDateStr(rec.mealDate);
    const groupId = Number(rec.buildingGroupId);

    const rows = await this.orderRepo
      .createQueryBuilder('o')
      .select('DISTINCT o.building_id', 'bid')
      .where('o.meal_date = :date', { date: mealDate })
      .andWhere('o.building_group_id = :gid', { gid: groupId })
      .andWhere('o.status NOT IN (:...ex)', {
        ex: [OrderStatus.PENDING_PAY, OrderStatus.CANCELLED],
      })
      .getRawMany<{ bid: string | number }>();

    const needed = rows.map((r) => Number(r.bid)).filter((n) => Number.isFinite(n) && n > 0);
    if (!needed.length) return false; // 没有要送的货 ⇒ 不该自动收口

    const arrivals = await this.arrivalRepo.find({ where: { deliveryRecordId: recordId } });
    const arrivedSet = new Set(arrivals.map((a) => Number(a.buildingId)));
    if (needed.some((b) => !arrivedSet.has(b))) return false;

    // 全部到齐：逐跳推到 `arrived`（各楼订单已是 delivered ⇒ T9 空转，安全）
    for (let guard = 0; guard < DELIVERY_STATUS_ORDER.length; guard += 1) {
      const cur = await this.deliveryRepo.findOne({ where: { id: recordId } });
      if (!cur || cur.status === DeliveryStatus.ARRIVED) break;
      const idx = DELIVERY_STATUS_ORDER.indexOf(cur.status as DeliveryStatus);
      if (idx < 0 || idx >= DELIVERY_STATUS_ORDER.length - 1) break;

      const next = DELIVERY_STATUS_ORDER[idx + 1] as DeliveryStatus;
      if (next === DeliveryStatus.EN_ROUTE) {
        await this.backfillCookedOnDelivery(
          cur,
          operatorId,
          '全楼到齐，收口前补记备货',
          'delivery_complete',
        );
      }
      await this.advanceStatus(
        recordId,
        { to: next, version: cur.version, note: '全楼到齐，自动收口为已送达' },
        operatorId,
      );
    }
    return true;
  }

  /** 某楼当日应交付份数（口径同上：待支付 / 已取消不计） */
  private async quantityOfBuildingOn(
    mealDate: string,
    buildingGroupId: number,
    buildingId: number,
  ): Promise<number> {
    const row = await this.orderRepo
      .createQueryBuilder('o')
      .select('SUM(o.quantity)', 'qty')
      .where('o.meal_date = :date', { date: mealDate })
      .andWhere('o.building_group_id = :gid', { gid: buildingGroupId })
      .andWhere('o.building_id = :bid', { bid: buildingId })
      .andWhere('o.status NOT IN (:...ex)', {
        ex: [OrderStatus.PENDING_PAY, OrderStatus.CANCELLED],
      })
      .getRawOne<{ qty: string | number | null }>();
    return Number(row?.qty ?? 0);
  }

  private async nameOfGroup(groupId: number): Promise<string | null> {
    const g = await this.groupRepo.findOne({ where: { id: groupId } });
    return g?.name ?? null;
  }

  /**
   * 某配送单的**楼级明细**（员工端与后台共用同一份口径）
   *
   * ⛔ 只列「今天真有订单的楼」：楼群里的空楼（无人下单 / 停用）不出现 ——
   *    列出来会让员工看到一排「0 份」的按钮，不知道该不该点。
   */
  async listBuildingsOfRecord(recordId: number): Promise<DeliveryBuildingRow[]> {
    const rec = await this.deliveryRepo.findOne({ where: { id: recordId } });
    if (!rec) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${recordId} 不存在`);
    }
    const mealDate = toBizDateStr(rec.mealDate);
    const groupId = Number(rec.buildingGroupId);

    const rows = await this.orderRepo
      .createQueryBuilder('o')
      .select('o.building_id', 'bid')
      .addSelect('COUNT(*)', 'cnt')
      .addSelect('SUM(o.quantity)', 'qty')
      .where('o.meal_date = :date', { date: mealDate })
      .andWhere('o.building_group_id = :gid', { gid: groupId })
      .andWhere('o.status NOT IN (:...ex)', {
        ex: [OrderStatus.PENDING_PAY, OrderStatus.CANCELLED],
      })
      .groupBy('o.building_id')
      .getRawMany<{ bid: string | number; cnt: string | number; qty: string | number | null }>();
    if (!rows.length) return [];

    const ids = rows.map((r) => Number(r.bid)).filter((n) => Number.isFinite(n) && n > 0);
    const [buildings, arrivals, delivering] = await Promise.all([
      this.buildingRepo.find({ where: { id: In(ids) } }),
      this.arrivalRepo.find({ where: { deliveryRecordId: recordId } }),
      this.orderRepo
        .createQueryBuilder('o')
        .select('o.building_id', 'bid')
        .addSelect('COUNT(*)', 'cnt')
        .where('o.meal_date = :date', { date: mealDate })
        .andWhere('o.building_group_id = :gid', { gid: groupId })
        .andWhere('o.building_id IN (:...ids)', { ids })
        .andWhere('o.status = :st', { st: OrderStatus.DELIVERING })
        .groupBy('o.building_id')
        .getRawMany<{ bid: string | number; cnt: string | number }>(),
    ]);

    const nameOf = new Map(buildings.map((b) => [Number(b.id), b.name]));
    const arrivalOf = new Map(arrivals.map((a) => [Number(a.buildingId), a]));
    const deliveringOf = new Map(delivering.map((d) => [Number(d.bid), Number(d.cnt)]));

    return rows
      .map((r) => {
        const bid = Number(r.bid);
        const a = arrivalOf.get(bid);
        return {
          buildingId: bid,
          buildingName: nameOf.get(bid) ?? null,
          orderCount: Number(r.cnt),
          quantity: Number(r.qty ?? 0),
          arrived: Boolean(a),
          arrivedAt: a?.arrivedAt ? toBjIso(a.arrivedAt) : null,
          /** 该楼还停在「配送中」的订单数（0 = 这栋的订单都已送达） */
          pendingDelivered: deliveringOf.get(bid) ?? 0,
        };
      })
      .sort((x, y) => x.buildingId - y.buildingId);
  }

  /**
   * 送达后提醒**内部运营**（「货到了，请把文案转到团长群」）
   *
   * ## 为什么收件人不是 `@all`（2026-12-09 线上实测后改）
   *
   * 触发人就是点「货已到楼」的现场员工本人。发 `@all`（= 本应用**可见范围内**的成员）
   * 时，只要可见范围里只有他一人，就变成**自己通知自己**：刚点完按钮，又收到一条
   * 「已送达」——纯噪音，且会让人怀疑系统出了 bug。
   *
   * ⇒ 收件人 = **绑了企微身份的账号，且排除操作人本人**；一个都排不出来就跳过，
   *    并把「为什么跳过」写进日志。⛔ 跳过原因是**配置后果**（可见范围/绑定没做），
   *    不是发送故障，别让运维照着「发送失败」去查。
   *
   * ## 为什么这里发的是「内部口径」，而不是团长群文案
   *
   * 团长是微信用户、不在企微通讯录，而企微**外部群没有任何自动推送通道**：
   * 群机器人仅限内部群；客户群群发（`add_msg_template`）每群每天 1 条、且要成员
   * 手动确认，还受企业外部联系人规模约束（线上实测 `610023 customer limit exhausted`）。
   *
   * 所以当下唯一合规通路是「人转发一次」：这里叫醒运营，文案由 `leaderCopy()` 给出、
   * 后台一键复制。⛔ 不要在这里直接把团长群文案发出去 —— 既发不到，又让人以为发了。
   *
   * ## 三种「不发」，含义各不相同（都不算业务失败）
   *
   * · 通道未配（`WECOM_STAFF_AGENT_ID/SECRET` 与 `WECOM_GROUP_WEBHOOK` 均空）⇒ `skipped`；
   * · 除操作人外没有可通知的成员 ⇒ 记原因后跳过（见上）；
   * · 发送失败 / 抛错 ⇒ 只记 warn。⛔ **绝不因此回滚「已送达」**——
   *   拿次要事实（通知）否定主要事实（货确实到了）是最不能犯的错。
   */
  private async notifyArrived(
    rec: DeliveryRecord,
    opts: {
      /** 楼群名（整群送达时文案用它） */
      groupName: string | null;
      /** 楼名（楼级送达）；整群送达省略 ⇒ 文案退回楼群名 */
      buildingName?: string | null;
      /** 本次份数：楼级送达用**该楼**份数，省略则用配送单总份数（整群） */
      quantity?: number;
      /** 到达时刻：楼级送达用该楼**首次**到达时刻，省略则用配送单 `actualAt` */
      arrivedAt?: Date | null;
      operatorId?: number | null;
    },
  ): Promise<void> {
    if (!this.notify.enabled) return;
    const operatorId = opts.operatorId;
    try {
      const targets = await this.arrivalAudience(operatorId);
      if (!targets.length) {
        this.logger.log(
          `送达通知跳过 delivery=${rec.id}：除操作人 #${operatorId ?? '-'} 外` +
            '没有绑企微身份的成员（把运营加进应用可见范围并绑定账号即生效）',
        );
        return;
      }

      // ⭐ 楼级送达时文案必须是「A 座 12 份」而不是「整群 23 份」——
      //    运营照着一句笼统的份数转发，团长会以为整批都到了。
      const shownAt = opts.arrivedAt ?? rec.actualAt ?? null;
      const quantity = Number(opts.quantity ?? rec.totalQuantity ?? 0);
      const arriveTime = shownAt ? bjMinuteText(shownAt) : '刚刚';
      const title = opts.buildingName ?? opts.groupName ?? '本楼';
      // L1 协议：状态前置、字段对齐、操作指引收敛成单一动作按钮。
      // 收件人（排除操作人本人）与通道选择完全不变，只改呈现层。
      const payload: NoticePayload = {
        tone: 'success',
        kind: 'delivery.arrived',
        title: `送达 · ${title}`,
        fields: [
          { label: '份数', value: `${quantity} 份` },
          { label: '到楼', value: arriveTime },
        ],
        // 完整文案进 markdown 链接；卡片按钮用 ≤4 汉字的短文案（企微 btntxt 限制）
        action: { label: '复制团长群文案', btnLabel: '去复制', url: this.notify.entryUrl },
      };

      const r = await this.notify.emitNotice(payload, targets.join('|'));
      if (!r.ok && !r.skipped) {
        this.logger.warn(`送达通知未发出 delivery=${rec.id} err=${r.errMsg ?? '-'}`);
      }
    } catch (e) {
      this.logger.warn(
        `送达通知组装失败 delivery=${rec.id} ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /**
   * 送达通知的收件人：绑了企微身份的账号，**排除操作人本人**
   *
   * 去重是必须的：`wecom_userid` 单列有唯一索引，但历史脏数据（前导空格之类）会让
   * `a|a` 这种串发出去，企微按两个收件人各投一次 —— 同一个人收到两条一模一样的消息，
   * 是最容易被当成「系统重复推送」的那类现象。
   */
  private async arrivalAudience(operatorId?: number | null): Promise<string[]> {
    const rows = await this.adminRepo.find({
      where: { wecomUserId: Not(IsNull()) },
      select: ['id', 'wecomUserId'],
    });
    const ids = new Set<string>();
    for (const u of rows) {
      const uid = (u.wecomUserId ?? '').trim();
      if (!uid) continue;
      if (operatorId != null && Number(u.id) === Number(operatorId)) continue;
      ids.add(uid);
    }
    return [...ids];
  }

  /**
   * 取「团长群送达文案」——供后台一键复制、人工转发到客户群
   *
   * ## 为什么做成接口，而不是前端拼字符串
   *
   * 文案真源在 `ab_message_template.group_content`（变量白名单
   * `buildingName` / `mealDate` / `arriveTime` / `quantity`，见 `message-template.specs.ts`）。
   * 前端自己拼一份，就会出现「后台改了文案、转发出去的还是旧的」——两个真相。
   *
   * ## 为什么用 `enabled=false` 而不是抛错
   *
   * 模板被运营关掉、或这张单还没送达，都是**合法状态**。前端据此提示原因，
   * 比弹一个 500 有用。特别是「未送达却复制出『已送达』文案」，会直接误导团长。
   */
  async leaderCopy(id: number): Promise<{
    text: string;
    enabled: boolean;
    note: string;
  }> {
    const rec = await this.deliveryRepo.findOne({ where: { id } });
    if (!rec) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${id} 不存在`);
    }
    // 未送达就没有「到达时刻」可说，硬凑一个「刚刚」会让团长以为货已经到了
    if (rec.status !== DeliveryStatus.ARRIVED || !rec.actualAt) {
      return { text: '', enabled: false, note: '该配送单还未送达，不能转发团长群' };
    }
    const group =
      rec.buildingGroupId != null
        ? await this.groupRepo.findOne({ where: { id: Number(rec.buildingGroupId) } })
        : null;
    const tpl = await this.templateRepo.findOne({ where: { scene: 'leader_delivery' } });
    if (!tpl || Number(tpl.enabled) !== 1) {
      return { text: '', enabled: false, note: '送达文案模板（leader_delivery）未启用' };
    }
    const body = (tpl.groupContent ?? '').trim();
    if (!body) {
      return { text: '', enabled: false, note: '送达文案模板内容为空' };
    }
    const text = renderGroupTemplate(body, {
      buildingName: group?.name ?? '本楼',
      mealDate: toBizDateStr(rec.mealDate),
      arriveTime: bjMinuteText(rec.actualAt),
      quantity: Number(rec.totalQuantity ?? 0),
    });
    return { text, enabled: true, note: '' };
  }

  /**
   * 员工端「已备货，可发车」（`POST /staff/deliveries/:id/prepared`）
   *
   * ## 它做什么 / 不做什么（边界必须写死）
   * **做**：把该楼群当日仍停在 `cut_off` 的订单推成 `cooked`，**逐单**写操作日志
   *        （`source: staff_prepared`，`adminUserId` = 点按钮的那个人）。
   * **不做**：⛔ **绝不写 `ab_supplier_item_daily` / `..._center_daily`**。
   *
   * ## 为什么不能碰那两张供应商日表（最容易踩错的一脚）
   * `finance/supplier-share.service.ts` 生成应付单时，读的正是
   * `SupplierItemDaily.planQuantity / actualQuantity`；而 `supplier.service.cookConfirm`
   * 写的也是它们。员工在这里替供货方填一个「实际到货数」，等于**直接改供应商货款**，
   * 而员工在现场并不掌握「这批申报几份、短送几份」——他只掌握「我这批货备好了」。
   * ⇒ 员工的确认是**履约事实**，供应商的确认是**计费声明**，两者不能共用一个写入口。
   * 将来若要以员工确认为计费依据，须先另立口径（谁申报、谁复核），而不是在此加字段。
   *
   * ## 与 D65「货已到楼」的关系（同一条链的上一跳，互不替代）
   * · 先点「已备货」再点「货已到楼」⇒ complete 时 `cut_off` 已清空，`cookedBackfilled = 0`；
   * · 直接点「货已到楼」⇒ complete 自己按到楼事实补记，结果等价（`delivery_complete`）。
   * 两个入口都走 `backfillCookedOnDelivery` 的逐单条件更新，故重复点、乱序点都安全。
   *
   * ## 为什么不限「必须是当天」
   * 与 `completeAll` 同口径：补记历史是**事实修正**，硬拦会让卡在历史态的单永远出不来。
   * 防误点靠前端（只列当前出餐日），不靠这里加日期闸门 —— 加了就会出现
   * 「昨天那张单今天才有人报备好，系统偏不收」的荒唐事。
   */
  async confirmPrepared(
    id: number,
    dto: DeliveryCompleteDto,
    operatorId?: number | null,
  ): Promise<DeliveryPreparedResult> {
    const before = await this.deliveryRepo.findOne({ where: { id } });
    if (!before) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${id} 不存在`);
    }
    // `version` 可省略，理由与 `completeAll` 逐字相同：本动作不改任何人工填过的字段
    // （份数 / 司机 / 车牌），只做单向推进 + 幂等重复调用，没有旧快照覆盖新值的风险。
    if (dto.version != null && before.version !== dto.version) {
      throw new BizException(
        ErrorCode.DELIVERY_CONFLICT,
        '这张配送单已被他人修改，请刷新后重试',
        undefined,
        { current: { ...this.snapshotOf(before), status: before.status, version: before.version } },
      );
    }

    const mealDate = toBizDateStr(before.mealDate);
    const buildingGroupId = Number(before.buildingGroupId);

    const preparedCount = await this.backfillCookedOnDelivery(
      before,
      operatorId,
      dto.note,
      'staff_prepared',
    );

    const [breakdown, group] = await Promise.all([
      this.breakdownOf(this.dataSource.manager, mealDate, buildingGroupId),
      this.groupRepo.findOne({ where: { id: buildingGroupId } }),
    ]);

    return {
      id,
      mealDate,
      buildingGroupId,
      buildingGroupName: group?.name ?? null,
      preparedCount,
      breakdown,
      noop: preparedCount === 0,
      note:
        preparedCount > 0
          ? `已登记「已备货」，${preparedCount} 单从「已截单」推进为「已备货」（逐单留痕）。`
          : breakdown.length === 0
            ? '这天该楼群没有订单，无需登记。'
            : '该楼群的订单都已越过「已截单」，本次无需补记（重复点击是安全的）。',
    };
  }

  /**
   * 由「送达」这一事实反推「已备货」（`cut_off → cooked`，逐单条件更新 + 留痕）
   *
   * ⛔ 只吃 `cut_off`：`cooked` 及更后面的状态各自由上游负责，
   * 这里若"顺手也吃"就会把已推进过的单再推一次（重复计佣的入口）。
   *
   * ## `source` 为什么必须由调用方给（两个入口共用一段逻辑）
   * 同一动作有两个触发点，**事实依据不同、追责对象也不同**：
   *   · `delivery_complete` —— 货已到楼，**事后推定**（后台 D65 / 员工端一键完成）
   *   · `staff_prepared` —— 现场员工在发车前**主动登记**「已备货」
   * 若写死一个值，日志里就分不出「谁先说的」，而这个区别正是事后核对
   * 「到底是货真做好了、还是到了楼才回头补一笔」的唯一依据。
   *
   * 返回真的被补记的单数（供出参如实告知，不静默）。
   */
  private async backfillCookedOnDelivery(
    record: DeliveryRecord,
    operatorId: number | null | undefined,
    note?: string,
    source: 'delivery_complete' | 'staff_prepared' = 'delivery_complete',
  ): Promise<number> {
    // ⚠️ 先归一到 `YYYY-MM-DD`：`meal_date` 是 DATE 列，mysql2 读出来是 **Date 对象**
    //    （实体类型声明是 string，tsc 拦不住）。直接把 Date 绑进 `meal_date = :date`
    //    会带上连接时区，跨零点那一刻能差一天 —— 一差就是「补记到隔壁那天」或
    //    「一单都没补」，而这两种**都不会报错**。
    const mealDate = toBizDateStr(record.mealDate);
    const orders = await this.orderRepo.find({
      where: {
        mealDate,
        buildingGroupId: record.buildingGroupId,
        status: OrderStatus.CUT_OFF,
      },
      order: { id: 'ASC' },
    });
    if (!orders.length) return 0;

    const logs: QueryDeepPartialEntity<OperationLog>[] = [];
    let backfilled = 0;
    const at = new Date();

    for (const o of orders) {
      const u = await this.orderRepo
        .createQueryBuilder()
        .update(Order)
        .set({ status: OrderStatus.COOKED, version: () => 'version + 1', updatedAt: at })
        .where('id = :id', { id: o.id })
        .andWhere('status = :st', { st: OrderStatus.CUT_OFF })
        .execute();
      if ((u.affected ?? 0) === 0) continue;

      backfilled += 1;
      logs.push({
        adminUserId: operatorId ?? null,
        module: 'order',
        action: '备货补记',
        targetId: String(o.id),
        requestData: { orderNo: o.orderNo, mealDate, note: note ?? null },
        snapshot: {
          fromStatus: OrderStatus.CUT_OFF,
          toStatus: OrderStatus.COOKED,
          // ⭐ 与 `supplier` 路径可区分：这条不是供应商点的，是按现场事实推定的
          source,
          reason:
            source === 'staff_prepared'
              ? '现场员工在发车前登记「已备货」，按该事实补记备货完成（供货方无账号/未点确认）'
              : '配送单宣告「已到楼」，按该事实补记备货完成（供货方无账号/未点确认）',
        },
      });
    }

    if (logs.length) {
      await this.dataSource.getRepository(OperationLog).insert(logs);
    }

    this.logger.log(
      `备货补记 delivery=${record.id}（${mealDate} / 楼群 ${record.buildingGroupId}）` +
        `${backfilled} 单 cut_off → cooked（依据：${source === 'staff_prepared' ? '员工登记已备货' : '货已到楼'}）`,
    );
    return backfilled;
  }

  /** 事务内取「某楼群当日订单状态分布」（D63 出参用 · 与 D61 同口径） */
  private async breakdownOf(
    m: EntityManager,
    mealDate: string,
    buildingGroupId: number,
  ): Promise<OrderStatusBreakdown> {
    const rows = await m
      .createQueryBuilder(Order, 'o')
      .select('o.status', 'status')
      .addSelect('COUNT(*)', 'orderCount')
      .addSelect('SUM(o.quantity)', 'quantity')
      .where('o.meal_date = :date', { date: mealDate })
      .andWhere('o.building_group_id = :gid', { gid: buildingGroupId })
      .andWhere('o.status NOT IN (:...excluded)', {
        excluded: [OrderStatus.PENDING_PAY, OrderStatus.CANCELLED],
      })
      .groupBy('o.status')
      .getRawMany<{ status: string; orderCount: string | number; quantity: string | number }>();

    const rank = [
      OrderStatus.CUT_OFF,
      OrderStatus.COOKED,
      OrderStatus.DELIVERING,
      OrderStatus.DELIVERED,
      OrderStatus.COMPLETED,
      OrderStatus.REFUND_APPLYING,
      OrderStatus.REFUNDED,
    ];
    return rows
      .map((r) => ({
        status: r.status,
        statusText: ORDER_STATUS_VIEW[r.status as OrderStatus]?.admin ?? r.status,
        orderCount: Number(r.orderCount),
        quantity: Number(r.quantity),
      }))
      .sort(
        (a, b) => rank.indexOf(a.status as OrderStatus) - rank.indexOf(b.status as OrderStatus),
      );
  }

  /**
   * 状态机 **T8**：配送单 `en_route`（货拉拉发出）→ 该楼群订单 `cooked → delivering`
   *
   * 幂等：逐单条件更新（`WHERE id = ? AND status = 'cooked'`），`affected` 判归属。
   * 不吃 `delivered` / 更后面的状态（那些已有各自的上游），也不吃 `cut_off`
   * （出餐确认还没做 —— 那是上游缺失，会被如实计进 `remaining` 而不是被顺手跳过）。
   */
  private async advanceGroupOrdersToDelivering(
    m: EntityManager,
    record: DeliveryRecord,
    logs: QueryDeepPartialEntity<OperationLog>[],
    operatorId: number | null | undefined,
  ): Promise<OrderTransitionHit> {
    const orders = await m.find(Order, {
      where: {
        mealDate: record.mealDate,
        buildingGroupId: record.buildingGroupId,
        status: OrderStatus.COOKED,
      },
      order: { id: 'ASC' },
    });

    let advanced = 0;
    for (const o of orders) {
      const u = await m
        .createQueryBuilder()
        .update(Order)
        .set({ status: OrderStatus.DELIVERING, version: () => 'version + 1' })
        .where('id = :id', { id: o.id })
        .andWhere('status = :st', { st: OrderStatus.COOKED })
        .execute();
      if ((u.affected ?? 0) === 0) continue;

      advanced += 1;
      // 状态机 §2.1.5：每次迁移落 `ab_operation_log`（事务内，全局拦截器不生效）
      logs.push({
        adminUserId: operatorId ?? null,
        module: 'order',
        action: '发车推进',
        targetId: String(o.id),
        requestData: { orderNo: o.orderNo, mealDate: record.mealDate },
        snapshot: {
          fromStatus: OrderStatus.COOKED,
          toStatus: OrderStatus.DELIVERING,
          source: 'admin',
          reason: '运营标记货拉拉发出（状态机 T8）',
        },
      });
    }
    return { advanced, from: OrderStatus.COOKED, to: OrderStatus.DELIVERING };
  }

  /**
   * 状态机 **T9**：配送单 `arrived`（送达办公楼楼下）→ 该楼群订单 `delivering → delivered`
   *
   * `delivered` 一到，下游两条路**这才可达**：T10 团长一键分发（L9）、
   * T11 14:00 自动确认兜底 —— 而它们正是「佣金产生」的两个入口。
   *
   * ⚠️ 不动 `completedAt`：那是 T10/T11（确认收货）的落点，不是送达的落点。
   */
  private async advanceGroupOrdersToDelivered(
    m: EntityManager,
    record: DeliveryRecord,
    logs: QueryDeepPartialEntity<OperationLog>[],
    operatorId: number | null | undefined,
    /**
     * 只推进这些楼的订单（楼级到达用）；省略 = 整群（`advanceStatus` 的 T9 跳仍走整群）
     *
     * ⛔ 判据是 `!== undefined`，**不是** `?.length`：传**空数组**必须推进 0 单。
     *    若写成 `?.length`，空数组会退化成整群覆盖 —— 「该楼今天没单」就变成
     *    「整群送达」，而这正是这条改动要消灭的错误事实。
     */
    buildingIds?: number[],
  ): Promise<OrderTransitionHit> {
    const where: FindOptionsWhere<Order> = {
      mealDate: record.mealDate,
      buildingGroupId: record.buildingGroupId,
      status: OrderStatus.DELIVERING,
    };
    if (buildingIds !== undefined) {
      if (!buildingIds.length) {
        return { advanced: 0, from: OrderStatus.DELIVERING, to: OrderStatus.DELIVERED };
      }
      where.buildingId = In(buildingIds);
    }
    const orders = await m.find(Order, { where, order: { id: 'ASC' } });

    let advanced = 0;
    for (const o of orders) {
      const u = await m
        .createQueryBuilder()
        .update(Order)
        .set({ status: OrderStatus.DELIVERED, version: () => 'version + 1' })
        .where('id = :id', { id: o.id })
        .andWhere('status = :st', { st: OrderStatus.DELIVERING })
        .execute();
      if ((u.affected ?? 0) === 0) continue;

      advanced += 1;
      logs.push({
        adminUserId: operatorId ?? null,
        module: 'order',
        action: '送达推进',
        targetId: String(o.id),
        requestData: { orderNo: o.orderNo, mealDate: record.mealDate },
        snapshot: {
          fromStatus: OrderStatus.DELIVERING,
          toStatus: OrderStatus.DELIVERED,
          source: 'admin',
          reason: '运营标记送达办公楼（状态机 T9）',
        },
      });
    }
    return { advanced, from: OrderStatus.DELIVERING, to: OrderStatus.DELIVERED };
  }

  /**
   * 人工修正配送单（D62 · 挂账 #61）
   *
   * 只允许改 **份数 / 司机 / 电话 / 车牌 / 备注** —— **不动 `status`**
   * （配送状态是履约流转，有它自己的时点与责任，属独立批次）。
   *
   * ## 三道闸门
   * ① **存在性** → `30017`（不存在就是不存在，不静默成功）
   * ② **乐观锁** → `30016`：`version` 不匹配即拒，并把 `current` 一并下发，
   *    端上刷新后重提即可。防止「A 改份数、B 改司机，B 用旧快照把份数覆盖回去」——
   *    那种失败**双方都不报错**，直到装错货。
   * ③ **CAS 写入** → 前置校验与实际写入之间仍有窗口（两个请求同时通过 ②），
   *    故写入时再带一次 `version` 条件；`affected` 为空则同样报 `30016`。
   *
   * ## 空改动不写库
   * 提交了但与现值相同的字段进 `unchanged[]`，**不写库、不产生假变更记录**
   *（与 D58 同一纪律）。若**全部**字段都没变，直接返回，连 `version` 都不推进。
   */
  async patch(id: number, dto: DeliveryPatchDto): Promise<DeliveryPatchResult> {
    const record = await this.deliveryRepo.findOne({ where: { id } });
    if (!record) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${id} 不存在`);
    }

    // ---- ② 乐观锁前置校验：冲突时带 current 下发，端上刷新后重提 ----
    if (record.version !== dto.version) {
      throw new BizException(
        ErrorCode.DELIVERY_CONFLICT,
        '这张配送单已被他人修改，请刷新后重试',
        undefined,
        { current: { ...this.snapshotOf(record), version: record.version } },
      );
    }

    const orderQuantity =
      (await this.aggregateOrderQuantity(record.mealDate)).get(record.buildingGroupId) ?? 0;

    const before = this.snapshotOf(record);
    const after: DeliverySnapshot = { ...before };
    const changed: string[] = [];
    const unchanged: string[] = [];

    /** 文本归一：未提交 → `undefined`（不动该字段）；空串 → `null`（清空） */
    const text = (v: string | undefined): string | null | undefined =>
      v === undefined ? undefined : v.trim() === '' ? null : v.trim();

    if (dto.totalQuantity !== undefined) {
      if (before.totalQuantity === dto.totalQuantity) {
        unchanged.push('totalQuantity');
      } else {
        after.totalQuantity = dto.totalQuantity;
        changed.push('totalQuantity');
      }
    }

    const textFields = ['driverName', 'driverPhone', 'plateNo', 'remark'] as const;
    for (const f of textFields) {
      const v = text(dto[f]);
      if (v === undefined) continue;
      if (before[f] === v) {
        unchanged.push(f);
        continue;
      }
      after[f] = v;
      changed.push(f);
    }

    // ---- 空改动：不写库、不推进版本（避免「假变更记录」）----
    if (!changed.length) {
      return {
        id,
        before,
        after: before,
        changed: [],
        unchanged,
        version: record.version,
        quantityDiff: before.totalQuantity - orderQuantity,
        orderQuantity,
      };
    }

    // ---- ③ CAS 写入 ----
    // ⚠️ `version: record.version + 1` 也在 SET 里 —— 它保证本语句**至少改变一行**，
    //    从而 MySQL 的 `affectedRows` 不会因为「SET 值与原值相同」而返回 0
    //    被误判成冲突（MySQL 默认按「实际改变的行数」计）。
    const res = await this.deliveryRepo
      .createQueryBuilder()
      .update(DeliveryRecord)
      .set({
        totalQuantity: after.totalQuantity,
        driverName: after.driverName,
        driverPhone: after.driverPhone,
        plateNo: after.plateNo,
        remark: after.remark,
        version: record.version + 1,
        updatedAt: new Date(),
      })
      .where('id = :id AND version = :version', { id, version: record.version })
      .execute();

    if (!res.affected) {
      const fresh = await this.deliveryRepo.findOne({ where: { id } });
      throw new BizException(
        ErrorCode.DELIVERY_CONFLICT,
        '这张配送单刚刚被他人修改，请刷新后重试',
        undefined,
        { current: fresh ? { ...this.snapshotOf(fresh), version: fresh.version } : null },
      );
    }

    this.logger.log(
      `配送单人工修正 id=${id}（${record.mealDate} / 楼群 ${record.buildingGroupId}）` +
        `变更 [${changed.join(', ')}] · 版本 ${record.version} → ${record.version + 1}`,
    );

    return {
      id,
      before,
      after,
      changed,
      unchanged,
      version: record.version + 1,
      quantityDiff: after.totalQuantity - orderQuantity,
      orderQuantity,
    };
  }

  // =====================================================================
  // Q3：送达凭证（`ab_delivery_proof` · 2026-10-29）
  //
  // 缺口：推进到 `arrived` 之后，「货确实送到了」在系统里没有任何证据 ——
  //       `deliverProof` / `proofUrl` 全仓零命中。用户投诉没收到时只能翻聊天记录。
  // =====================================================================

  /**
   * 按配送单 id **批量**统计有效凭证张数
   *
   * ⭐ 一次性 groupBy，而不是在 `toRow` 里逐单查 —— 后者是 N+1：
   *    一天十几个楼群就是十几次查询，且随楼群数**线性变差**。
   *
   * ⚠️ 只算 `deleted_at IS NULL`：已撤销的凭证不算「有凭证」，
   *    否则列表会显示「3 张」而点进去只有 1 张 —— 运营会以为凭证丢了。
   */
  private async countAliveProofs(ids: number[]): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    if (!ids.length) return out;
    const rows = await this.proofRepo
      .createQueryBuilder('p')
      .select('p.deliveryRecordId', 'rid')
      .addSelect('COUNT(*)', 'n')
      .where('p.deliveryRecordId IN (:...ids)', { ids })
      .andWhere('p.deletedAt IS NULL')
      .groupBy('p.deliveryRecordId')
      .getRawMany<{ rid: number | string; n: number | string }>();
    // MySQL 的 COUNT / BIGINT 会回字符串 —— 统一转数字，别让「'2'」流进出参
    for (const r of rows) out.set(Number(r.rid), Number(r.n));
    return out;
  }

  /** 单张配送单的有效凭证数 */
  private async countAliveProofsOf(deliveryId: number): Promise<number> {
    return this.proofRepo.count({ where: { deliveryRecordId: deliveryId, deletedAt: IsNull() } });
  }

  /**
   * Q3 · 挂一张凭证到配送单
   *
   * ## 三步校验的顺序（先便宜后贵，且「不存在」要早于「参数不对」之外）
   * ① url 形态（`checkProofUrl` 纯函数，有单测）—— 最便宜，且错误提示要给人看；
   * ② 配送单存在（`30017`）—— 不存在的单挂凭证会造出**孤儿行**，
   *    而孤儿行在任何列表里都看不见（join 时被丢掉），等于白传；
   * ③ 写库。
   *
   * ## ⚠️ 刻意**不校验**「配送单是否已送达」
   * 司机有时在装车时就拍照（尤其生鲜类要求「出库即留证」），把上传卡死在
   * `arrived` 之后，会让「想提前留证」的人只能先点送达 —— 而点送达会**联动订单**
   * （T9），为传张照片去推进一次履约是明显的本末倒置。
   */
  async addProof(
    deliveryId: number,
    dto: DeliveryProofCreateDto,
    operatorId?: number | null,
  ): Promise<DeliveryProofCreateResult> {
    const checked = checkProofUrl(dto.url);
    if (!checked.ok) {
      throw new BizException(ErrorCode.PARAM_INVALID, checked.reason);
    }

    const record = await this.deliveryRepo.findOne({ where: { id: deliveryId } });
    if (!record) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${deliveryId} 不存在`);
    }

    const kind = normalizeProofKind(dto.kind);
    const remark = dto.remark?.trim() ? dto.remark.trim() : null;
    const saved = await this.proofRepo.save(
      this.proofRepo.create({
        deliveryRecordId: deliveryId,
        url: checked.url,
        kind,
        remark,
        uploadedBy: operatorId ?? null,
      }),
    );

    this.logger.log(
      `配送单 #${deliveryId}（${record.mealDate} / 楼群 ${record.buildingGroupId}）` +
        `新增送达凭证 #${saved.id}（${kind}）`,
    );

    return {
      proof: this.toProofItem(saved),
      aliveCount: await this.countAliveProofsOf(deliveryId),
      note: DELIVERY_PROOF_NOTE,
    };
  }

  /**
   * Q3 · 凭证列表
   *
   * ⚠️ `aliveCount` **始终另查一次 count**，而不是从本次结果里 filter：
   *    `scope=deleted` 时结果里只有已撤销的行，filter 出来的「有效数」必然是 0 ——
   *    那是个**看起来算过、实际恒为 0** 的数（与「恒绿的检查」同一形状）。
   */
  async listProofs(
    deliveryId: number,
    q: DeliveryProofListQueryDto,
  ): Promise<DeliveryProofListResult> {
    const record = await this.deliveryRepo.findOne({ where: { id: deliveryId } });
    if (!record) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${deliveryId} 不存在`);
    }

    const scope = normalizeProofScope(q.scope);
    const where: FindOptionsWhere<DeliveryProof> = { deliveryRecordId: deliveryId };
    if (scope === 'alive') where.deletedAt = IsNull();
    if (scope === 'deleted') where.deletedAt = Not(IsNull());

    const rows = await this.proofRepo.find({ where, order: { id: 'ASC' } });

    return {
      deliveryRecordId: deliveryId,
      scope,
      list: rows.map((r) => this.toProofItem(r)),
      count: rows.length,
      aliveCount: await this.countAliveProofsOf(deliveryId),
      note: DELIVERY_PROOF_NOTE,
    };
  }

  /**
   * Q3 · 撤销一张凭证（**软删**）
   *
   * ## 为什么是软删
   * 撤销的动作本身要留在账上：「这张凭证曾经存在、被谁撤了」——
   *    真到举证那天，被追问的往往正是这一条。硬删会让「传了又撤」彻底蒸发。
   *
   * ## 为什么按 `(id, deliveryRecordId)` 双条件查
   * 只按 `id` 查会让「A 单的凭证 id 被拿去撤 B 单」这种越界操作**成功**，
   *    而它本该是 404 —— 凭证的归属是它的身份的一部分。
   *
   * ## 已撤销的再撤一次 → `30025`
   * 与「不存在」同码：对调用方而言两者都是「这张凭证现在撤不了」，
   *    区别只在库里，不该让端上多分一支。
   */
  async revokeProof(
    deliveryId: number,
    proofId: number,
    operatorId?: number | null,
  ): Promise<DeliveryProofRevokeResult> {
    const record = await this.deliveryRepo.findOne({ where: { id: deliveryId } });
    if (!record) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${deliveryId} 不存在`);
    }

    const proof = await this.proofRepo.findOne({
      where: { id: proofId, deliveryRecordId: deliveryId, deletedAt: IsNull() },
    });
    if (!proof) {
      throw new BizException(
        ErrorCode.DELIVERY_PROOF_NOT_FOUND,
        `凭证 #${proofId} 不存在、不属于配送单 #${deliveryId}，或已被撤销`,
      );
    }

    const at = new Date();
    await this.proofRepo.update({ id: proofId }, { deletedAt: at });

    this.logger.log(
      `配送单 #${deliveryId} 撤销送达凭证 #${proofId}（操作人 ${operatorId ?? '未知'}）`,
    );

    // `at` 是刚构造的 Date —— `toBjIso` 必非 null。这里**断言而非兜底成空串**：
    // 空串会被端上显示成「时间未知」，而撤销时刻永远是已知的（假兜底比没有更糟）。
    const revokedAt = toBjIso(at) as string;

    return {
      id: proofId,
      deliveryRecordId: deliveryId,
      revokedAt,
      aliveCount: await this.countAliveProofsOf(deliveryId),
      note: DELIVERY_PROOF_NOTE,
    };
  }

  /** 凭证 → 出参（列表与新增共用同一形状，不写两份表述） */
  private toProofItem(p: DeliveryProof): DeliveryProofItem {
    return {
      id: p.id,
      deliveryRecordId: p.deliveryRecordId,
      url: p.url,
      kind: p.kind,
      kindText: proofKindText(p.kind),
      remark: p.remark ?? null,
      uploadedBy: p.uploadedBy ?? null,
      createdAt: p.createdAt ? toBjIso(p.createdAt) : null,
      revokedAt: p.deletedAt ? toBjIso(p.deletedAt) : null,
    };
  }
}

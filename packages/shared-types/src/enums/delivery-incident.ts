/**
 * 交付异常（`ab_delivery_incident`）· 值域与中文（2026-12-07 · 第四批）
 *
 * ## 为什么放在 shared-types 而不是各自留一份
 *
 * 异常类型要在**三个地方**同时出现：服务端 DTO 校验、员工端上报表单的选项、
 * 后台列表的筛选与统计。三处各写一遍的后果和 `delivery-status.ts` 头注释里
 * 那件事故一模一样：谁新增一个类型只改一处，另外两处会**静默**地要么接受旧值、
 * 要么把新值渲染成英文 key —— 而且**没有任何报错**。
 *
 * ⚠️ 与 `DeliveryProofKind`（`photo / sign / other`）**刻意分开**：
 *    凭证是「货送到了」的举证，异常是「货没送全」的记录，两组值域混用会出现
 *    「拿 `photo` 去报一条异常」这种编译期合法、运行期荒谬的调用。
 *    表也刻意分开，理由见 `DeliveryIncident` 实体注释。
 *
 * ⚠️ 这里是**类型清单**，不是**状态机**：类型只是分类标签，一条异常不会从
 *    「少送」流转成「破损」。故没有 `canTransit` 之类的东西。
 */
export enum DeliveryIncidentType {
  /** 少送 / 缺份：到货份数少于应到 */
  SHORTAGE = 'shortage',
  /** 破损 / 洒漏：外箱或餐盒损坏 */
  DAMAGED = 'damaged',
  /** 送错楼 / 错单：送到了别处或不是这批 */
  WRONG = 'wrong',
  /** 收货人不在：到了但没人接 */
  ABSENT = 'absent',
  OTHER = 'other',
}

/** 类型中文（端上不维护第二份映射） */
export const DELIVERY_INCIDENT_TYPE_LABEL: Record<string, string> = {
  [DeliveryIncidentType.SHORTAGE]: '少送 / 缺份',
  [DeliveryIncidentType.DAMAGED]: '破损 / 洒漏',
  [DeliveryIncidentType.WRONG]: '送错楼 / 错单',
  [DeliveryIncidentType.ABSENT]: '收货人不在',
  [DeliveryIncidentType.OTHER]: '其它异常',
};

/**
 * 上报表单的**权威顺序**（端上不自己排）
 *
 * 顺序 = 现场发生频率的降序（少送与破损最多，其它垫底），不是字典序。
 * 让端上各自 `Object.keys()` 会得到 `absent/damaged/other/shortage/wrong`。
 */
export const DELIVERY_INCIDENT_TYPE_ORDER: DeliveryIncidentType[] = [
  DeliveryIncidentType.SHORTAGE,
  DeliveryIncidentType.DAMAGED,
  DeliveryIncidentType.WRONG,
  DeliveryIncidentType.ABSENT,
  DeliveryIncidentType.OTHER,
];

/**
 * 处理状态（只有两态）
 *
 * `open` 待处理 / `handled` 已处理。刻意**没有**「处理中」：
 * 受理 / 处理中 / 完结三级流程，在没有责任人的组织里会全部停在「处理中」，
 * 那个状态就成了「谁都没在看」的同义词。
 */
export enum DeliveryIncidentStatus {
  OPEN = 'open',
  HANDLED = 'handled',
}

export const DELIVERY_INCIDENT_STATUS_LABEL: Record<string, string> = {
  [DeliveryIncidentStatus.OPEN]: '待处理',
  [DeliveryIncidentStatus.HANDLED]: '已处理',
};

/**
 * 单次最多几张照片（**前后端共用同一常量**）
 *
 * 前端用它决定「拍照」按钮在几张后收起，服务端用它拒绝第 4 张。
 * 两处各写一个数字的形态：前端允许选 4 张、提交被服务端拒 —— 现场表现为
 * 「界面让我传，传了又报错」，而两边代码各自单独看都没错。
 */
export const DELIVERY_INCIDENT_PHOTOS_MAX = 3;

/** 说明字数上限（前端 `maxlength` 与服务端 `MaxLength` 同值） */
export const DELIVERY_INCIDENT_NOTE_MAX = 200;

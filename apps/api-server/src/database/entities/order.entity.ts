import { Column, CreateDateColumn, UpdateDateColumn, Entity, Index } from 'typeorm';
import { bigintTransformer, moneyTransformer, PkColumn } from './transformers';

/**
 * ab_order 订单表
 * 依据：《ER v2.1》§4.6 + 《表结构评审意见 v1.0》P0-2（补 refund_applying / refunding 态）、
 *   P1-5（MVP 阶段**先不分区**，单量破万再引入；分区键须含于所有唯一索引）
 *
 * ⚠️ 本表的索引**多数是复合索引**（`(xxx, meal_date)`），且**迁移才是权威表述**
 *   （生产结构只由迁移决定）—— 索引声明必须与 `1700000000000-init.ts` 逐名逐列一致，
 *   否则本地（实体 synchronize）与生产（迁移）会成为**两套索引**，
 *   两边都不报错、只表现为查询计划不同。由门禁 `index:parity` 看住。
 */
@Entity('ab_order')
@Index('idx_order_user', ['userId', 'mealDate'])
@Index('idx_order_team_leader', ['teamLeaderId', 'mealDate'])
@Index('idx_order_status', ['status', 'mealDate'])
@Index('idx_order_refund_status', ['status', 'mealDate'])
@Index('idx_order_building_meal', ['buildingId', 'mealDate'])
export class Order {
  @PkColumn()
  id!: number;

  @Index('uk_order_no', { unique: true })
  @Column({
    name: 'order_no',
    type: 'varchar',
    length: 32,
    comment: '业务订单号（应用层保证全局唯一）',
  })
  orderNo!: string;

  @Column({ name: 'user_id', type: 'bigint', transformer: bigintTransformer })
  userId!: number;

  @Column({
    name: 'team_leader_id',
    type: 'bigint',
    transformer: bigintTransformer,
    nullable: true,
  })
  teamLeaderId?: number | null;

  @Column({ name: 'building_id', type: 'bigint', transformer: bigintTransformer })
  buildingId!: number;

  @Column({ name: 'building_group_id', type: 'bigint', transformer: bigintTransformer })
  buildingGroupId!: number;

  @Column({ name: 'set_meal_id', type: 'bigint', transformer: bigintTransformer })
  setMealId!: number;

  @Index('idx_order_assignment')
  @Column({
    name: 'assignment_id',
    type: 'bigint',
    transformer: bigintTransformer,
    comment: '关联套餐分配',
  })
  assignmentId!: number;

  @Column({ name: 'meal_date', type: 'date' })
  mealDate!: string;

  @Column({ type: 'int', default: 1 })
  quantity!: number;

  @Column({
    name: 'unit_price',
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 8,
    scale: 2,
    comment: '单价快照 ¥25.80',
  })
  unitPrice!: string;

  @Column({
    name: 'total_amount',
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 10,
    scale: 2,
  })
  totalAmount!: string;

  @Column({
    name: 'balance_used',
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 10,
    scale: 2,
    default: 0,
    comment: '余额抵扣',
  })
  balanceUsed!: string;

  @Column({
    name: 'discount_amount',
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 10,
    scale: 2,
    default: 0,
  })
  discountAmount!: string;

  @Column({
    name: 'pay_amount',
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 10,
    scale: 2,
    comment: '微信实付',
  })
  payAmount!: string;

  @Column({ type: 'varchar', length: 256, nullable: true, comment: '备注（过敏等）' })
  remark?: string | null;

  /**
   * 取餐人称呼 + 工位（每单快照，2026-11-18）
   * —— 下单时从入参或用户档案定格，团长据此送工位；用户事后改档案不影响历史单。
   */
  @Column({ name: 'recipient_name', type: 'varchar', length: 32, nullable: true })
  recipientName?: string | null;

  @Column({ name: 'workstation', type: 'varchar', length: 64, nullable: true })
  workstation?: string | null;

  /**
   * x 盲盒抽到的内容（轻量小辅助功能）
   * 下单时从配置池随机定一个，送达后揭晓；`null` 表示本单未含盲盒（如功能关闭 / 池为空）。
   */
  @Column({ name: 'blind_box_name', type: 'varchar', length: 64, nullable: true })
  blindBoxName?: string | null;

  /**
   * 11 态（C6 三段式要求 refund_applying / refunding 可查）
   * pending_pay/paid/cut_off/cooked/delivering/delivered/completed
   * /cancelled/refund_applying/refunding/refunded
   */
  @Column({ type: 'varchar', length: 24, default: 'pending_pay' })
  status!: string;

  @Column({ name: 'paid_at', type: 'datetime', precision: 3, nullable: true })
  paidAt?: Date | null;

  @Column({ name: 'completed_at', type: 'datetime', precision: 3, nullable: true })
  completedAt?: Date | null;

  @Column({ name: 'cancelled_at', type: 'datetime', precision: 3, nullable: true })
  cancelledAt?: Date | null;

  /**
   * 取消理由（2026-10-04 · 第 5 支迁移 `1700000000004-cancel-reason`）
   *
   * 用户侧 = 预置选项枚举（`CANCEL_REASONS`）；系统截单固定 `timeout_unpaid`；
   * 团长侧沿用其既有 `RefundReasonType`。**可空** —— 理由可跳过，且本列上线前的历史行无从回填。
   * 分析时须先按 `cancelSource` 分层，再统计本列；NULL 属「未采集」，不要混进占比。
   */
  @Column({ name: 'cancel_reason', type: 'varchar', length: 32, nullable: true })
  cancelReason?: string | null;

  /** 取消理由补充说明（仅理由选「其他」时落库；接口校验上限 `CANCEL_NOTE_MAX`=100，列长留余量） */
  @Column({ name: 'cancel_note', type: 'varchar', length: 128, nullable: true })
  cancelNote?: string | null;

  /** 取消来源：user 用户自助 / system 系统截单 / leader 团长代退（本功能的核心统计维度） */
  @Column({ name: 'cancel_source', type: 'varchar', length: 16, nullable: true })
  cancelSource?: string | null;

  @Column({ type: 'int', default: 0 })
  version!: number;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}

/** ab_payment_log 支付流水（永久保留 · 合规要求） */
@Entity('ab_payment_log')
@Index('idx_payment_status', ['status', 'createdAt'])
export class PaymentLog {
  @PkColumn()
  id!: number;

  @Index('uk_payment_order', { unique: true })
  @Column({ name: 'order_id', type: 'bigint', transformer: bigintTransformer })
  orderId!: number;

  @Column({ name: 'order_no', type: 'varchar', length: 32 })
  orderNo!: string;

  @Index('idx_payment_transaction')
  @Column({
    name: 'transaction_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '微信交易号',
  })
  transactionId?: string | null;

  @Column({
    name: 'pay_amount',
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 10,
    scale: 2,
  })
  payAmount!: string;

  @Column({ name: 'pay_method', type: 'varchar', length: 16, default: 'wxpay_jsapi' })
  payMethod!: string;

  @Column({
    type: 'varchar',
    length: 16,
    default: 'pending',
    comment: 'pending/success/fail/refunded',
  })
  status!: string;

  @Column({ name: 'paid_at', type: 'datetime', precision: 3, nullable: true })
  paidAt?: Date | null;

  @Column({ name: 'raw_response', type: 'json', nullable: true })
  rawResponse?: unknown;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}

/**
 * ab_refund 退款单（C6 三段式：申请 → 审批 → 实退）
 * 依据：《表结构评审意见 v1.0》P0-5 完整 DDL
 */
@Entity('ab_refund')
@Index('idx_refund_status_time', ['status', 'createdAt'])
export class Refund {
  @PkColumn()
  id!: number;

  @Index('uk_refund_no', { unique: true })
  @Column({ name: 'refund_no', type: 'varchar', length: 32, comment: '退款单号' })
  refundNo!: string;

  @Index('idx_refund_order')
  @Column({ name: 'order_id', type: 'bigint', transformer: bigintTransformer })
  orderId!: number;

  @Column({ name: 'order_no', type: 'varchar', length: 32 })
  orderNo!: string;

  @Column({ name: 'user_id', type: 'bigint', transformer: bigintTransformer })
  userId!: number;

  @Column({
    name: 'team_leader_id',
    type: 'bigint',
    transformer: bigintTransformer,
    nullable: true,
    comment: '发起代退的团长',
  })
  teamLeaderId?: number | null;

  @Column({
    name: 'apply_source',
    type: 'varchar',
    length: 16,
    default: 'leader',
    comment: 'user自助/leader团长代退/admin强制（C6）',
  })
  applySource!: string;

  @Column({
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 10,
    scale: 2,
    comment: '退款金额（原路退用户）',
  })
  amount!: string;

  @Column({
    name: 'reason_type',
    type: 'varchar',
    length: 16,
    nullable: true,
    comment: 'quality品质/missing缺漏/late延误/wrong错单/other',
  })
  reasonType?: string | null;

  @Column({ type: 'varchar', length: 256, nullable: true })
  reason?: string | null;

  @Column({
    type: 'varchar',
    length: 16,
    default: 'applying',
    comment: 'applying待审批/approved已批准/refunding退款中/refunded已退款/rejected已驳回',
  })
  status!: string;

  @Column({
    name: 'auditor_id',
    type: 'bigint',
    transformer: bigintTransformer,
    nullable: true,
    comment: '审批人（后台账号）',
  })
  auditorId?: number | null;

  @Column({ name: 'audit_at', type: 'datetime', precision: 3, nullable: true })
  auditAt?: Date | null;

  @Column({ name: 'audit_remark', type: 'varchar', length: 256, nullable: true })
  auditRemark?: string | null;

  @Column({
    name: 'wx_refund_no',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '微信退款单号',
  })
  wxRefundNo?: string | null;

  @Column({ name: 'refunded_at', type: 'datetime', precision: 3, nullable: true })
  refundedAt?: Date | null;

  @Column({
    type: 'tinyint',
    default: 0,
    comment:
      '反向结算是否已执行（C9：按实际供价/场地费/打包人工/配送费 + 佣金反向回退，平台毛利留存）',
  })
  reversed!: number;

  @Column({ name: 'reversed_at', type: 'datetime', precision: 3, nullable: true })
  reversedAt?: Date | null;

  /**
   * 申请退款**之前**的订单状态（C6 第二段「驳回 → 回原状态」的唯一依据）
   *
   * ⚠️ 为什么必须有这一列：订单状态机对退款分支只画了**单向**箭头
   *    （`cut_off/cooked/delivering/delivered/completed → refund_applying`），
   *    申请时代退接口把 `ab_order.status` 原地改成了 `refund_applying`，
   *    原状态就此丢失。没有它，D42 驳回只能靠「猜」——按时间猜会退回错误的
   *    节点（已 `completed` 的单被退成 `paid`，等于把佣金基数与取餐事实一起抹掉）。
   *
   * 取值：`applyByLeader` / `forceRefund` 写入申请瞬间的 `order.status`；
   *      D11 强制退款不经过「驳回」分支，该列只作审计留痕。
   */
  @Column({
    name: 'order_status_before',
    type: 'varchar',
    length: 16,
    nullable: true,
    comment: '申请退款前的订单状态（C6 驳回时回退的目标状态）',
  })
  orderStatusBefore?: string | null;

  @Column({ type: 'int', default: 0 })
  version!: number;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}

/** ab_delivery_record 货拉拉送达记录（ER v2.1 §3.6） */
@Entity('ab_delivery_record')
@Index('uk_delivery_date_group', ['mealDate', 'buildingGroupId'], { unique: true })
export class DeliveryRecord {
  @PkColumn()
  id!: number;

  @Column({ name: 'meal_date', type: 'date' })
  mealDate!: string;

  @Column({ name: 'building_group_id', type: 'bigint', transformer: bigintTransformer })
  buildingGroupId!: number;

  @Column({ name: 'expected_at', type: 'datetime', precision: 3, comment: '预计送达 11:30' })
  expectedAt!: Date;

  @Column({
    name: 'actual_at',
    type: 'datetime',
    precision: 3,
    nullable: true,
    comment: '实际送达',
  })
  actualAt?: Date | null;

  @Column({
    name: 'driver_name',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '货拉拉司机',
  })
  driverName?: string | null;

  @Column({ name: 'driver_phone', type: 'varchar', length: 20, nullable: true })
  driverPhone?: string | null;

  @Column({ name: 'plate_no', type: 'varchar', length: 16, nullable: true, comment: '车牌' })
  plateNo?: string | null;

  @Column({ name: 'total_quantity', type: 'int', default: 0 })
  totalQuantity!: number;

  @Column({
    type: 'varchar',
    length: 16,
    default: 'pending',
    comment: 'pending/called/en_route/arrived',
  })
  status!: string;

  @Column({ type: 'varchar', length: 256, nullable: true })
  remark?: string | null;

  @Column({ type: 'int', default: 0 })
  version!: number;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}

/**
 * ab_item_rating 口味评价（P1-U2 · 第 28 张表 · **只增表**）
 *
 * 真源：《创业系统地图与开发路线 v1.0》U2「口味评价与商品迭代闭环」——
 * 「每餐后一键评价（好吃/一般/不好，可选填原因）→ 按商品聚合 → 商品红黑榜
 *   + 这道菜本月第几次被投诉的红线告警」。P1 验收判据：「能说出本周最差的三道菜」。
 *
 * ## 设计要点（四项裁决 · 2026-09-25）
 * - **粒度 = 逐菜一行**：一单一菜一行（`uk_item_rating_order_dish`）；
 *   「整餐一键」无法按菜聚合，红黑榜不成立。允许跳过（未评的菜不落行）。
 * - **一次提交即定稿、不可改**（无 UPDATE 路径；`version` 列刻意不设 ——
 *   与 `ab_message` 同为只增表，写上 version 反而暗示「会改」）。
 * - **快照列**：`item_name` / `supplier_name` 落库时快照 —— 商品/供应商事后改名、
 *   下架甚至软删，红黑榜的**历史行**必须保持「当时吃到的那个名字」
 *   （聚合不回查 `ab_item`，改名不改史）。
 * - **无 `order_status` 冗余**：可评状态（delivered/completed）在下单后只会
 *   沿状态机**远离**可评窗口（refunded 除外）—— 评价后订单退款不影响已评价的
 *   历史事实（「当时觉得难吃」与「后来退了钱」是两件事，都该留）。
 */
@Entity('ab_item_rating')
@Index('uk_item_rating_order_dish', ['orderId', 'itemId'], { unique: true })
@Index('idx_item_rating_dish_date', ['itemId', 'mealDate'])
@Index('idx_item_rating_user', ['userId'])
export class ItemRating {
  @PkColumn()
  id!: number;

  @Column({ name: 'order_id', type: 'bigint', transformer: bigintTransformer })
  orderId!: number;

  @Column({ name: 'order_no', type: 'varchar', length: 32 })
  orderNo!: string;

  @Column({ name: 'user_id', type: 'bigint', transformer: bigintTransformer })
  userId!: number;

  /** 出餐日（红黑榜按「吃到的日子」切区间，不按「评价提交的日子」） */
  @Column({ name: 'meal_date', type: 'date' })
  mealDate!: string;

  @Column({ name: 'item_id', type: 'bigint', transformer: bigintTransformer })
  itemId!: number;

  /** 商品名快照（落库时的 ab_item.name） */
  @Column({ name: 'item_name', type: 'varchar', length: 64 })
  itemName!: string;

  @Column({ name: 'supplier_id', type: 'bigint', transformer: bigintTransformer })
  supplierId!: number;

  /** 供应商名快照（落库时的 ab_supplier.name） */
  @Column({ name: 'supplier_name', type: 'varchar', length: 64 })
  supplierName!: string;

  /** 档位快照：1主荤 2半荤 3素菜 4汤 5主食（与 ab_set_meal_item.slot 同值域） */
  @Column({ type: 'tinyint' })
  slot!: number;

  /** 1好吃 2一般 3不好（「不好」= 投诉，红线分子） */
  @Column({ type: 'tinyint' })
  rating!: number;

  /** 可选原因（自由文本，上限 128 字） */
  @Column({ type: 'varchar', length: 128, nullable: true })
  reason?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;
}

/**
 * ab_delivery_proof 配送送达凭证（Q3 · 2026-10-29 新增，第 35 张表）
 *
 * 「货确实送到了」的举证材料。挂在**配送单**而非订单上 —— 举证粒度是
 * 「某个楼群某出餐日送到了没有」，而一个楼群一天恰好一张配送单；挂订单会让
 * 同一张现场照跟几十笔订单各存一份，还会出现「同楼群同天、A 单有凭证 B 单没有」的荒谬态。
 *
 * ⚠️ 刻意**不是** `ab_delivery_record` 上的 JSON 列（尽管 `ab_supplier.store_photos` 是 JSON）：
 *    凭证要**逐条**可查「什么时候、谁、传了什么」，JSON 整列覆盖写会抹掉前一条的上传痕迹；
 *    且将来的多端并发上传在 JSON 列上会**静默丢张**（读-改-写），INSERT 不会。
 *    详见迁移 `1700000000020-delivery-proof.ts` 的头注。
 */
@Entity('ab_delivery_proof')
@Index('idx_delivery_proof_record', ['deliveryRecordId'])
export class DeliveryProof {
  @PkColumn()
  id!: number;

  /** 所属配送单（`ab_delivery_record.id`；外键仅文档约定，不进 DDL） */
  @Column({ name: 'delivery_record_id', type: 'bigint', transformer: bigintTransformer })
  deliveryRecordId!: number;

  /** 凭证文件地址（本地 `/static/...` 或生产 CDN） */
  @Column({ type: 'varchar', length: 512, comment: '凭证文件地址（本地 /static/... 或 CDN）' })
  url!: string;

  /** photo 现场照 / sign 签收单 / other 其它（**分类标签，不是状态**，无状态机） */
  @Column({
    type: 'varchar',
    length: 16,
    default: 'photo',
    comment: 'photo 现场照 / sign 签收单 / other 其它',
  })
  kind!: string;

  @Column({ type: 'varchar', length: 255, nullable: true, comment: '备注（运营可写一句说明）' })
  remark?: string | null;

  /**
   * 上传人 `admin_user_id`
   *
   * ⚠️ 一期**只有后台**能传（配送接口全在 `admin/deliveries` 且挂 AdminGuard），
   *    故这里直接是 admin 语义，**没有** `uploader_role` 那种按 role 解释 id 的多态列 ——
   *    在第二个调用方出现之前，多态列只会造成误读。团长端真接入时加一列是常规迁移。
   */
  @Column({
    name: 'uploaded_by',
    type: 'bigint',
    transformer: bigintTransformer,
    nullable: true,
    comment: '上传人 admin_user_id（一期仅后台上传）',
  })
  uploadedBy?: number | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;

  /**
   * 软删时刻（误传可撤）
   *
   * ⚠️ 行**保留**而不硬删：「这里曾经有一张被撤掉的凭证」本身就是审计事实。
   *    硬删会让「传了又撤」在系统里彻底蒸发 —— 而这恰恰是争议时最该被问到的一条。
   */
  @Column({
    name: 'deleted_at',
    type: 'datetime',
    precision: 3,
    nullable: true,
    comment: '软删时刻（误传可撤；行保留以备审计）',
  })
  deletedAt?: Date | null;
}

/**
 * ab_delivery_incident 交付异常（2026-12-07 · 第 40 张表 · 只增表）
 *
 * ## 为什么**不能**复用 `ab_delivery_proof`
 *
 * 两张表都长成「现场拍的照片 + 一句说明」，但**结论相反**：
 * · `ab_delivery_proof` 是「货确实送到了」的举证 —— 一张单 `proofCount === 0`
 *   会被算进 `summary.proofMissingCount`，运营据此追着要凭证；
 * · 本表是「货没送全 / 送坏了」的举证 —— 一张异常照如果算作凭证，
 *   那个「今天还有几个楼群没凭证」的数会**当场归零**，运营以为齐了。
 *
 * 同一个计数器背负两种相反含义，是最难发现的一类失真：**数还是那个数，含义变了**。
 * ⇒ 凭证表只装「送到了」的证据，本表只装「出了事」的记录。
 *
 * ⚠️ 将来若要给异常加「时限 / 责任人 / 升级」，继续在本表加列 ——
 *    不要往 `ab_delivery_proof.kind` 里塞第三个语义。
 *
 * ## 表设计要点
 * · **`meal_date` / `building_group_id` 冗余**：异常列表与「今天有几个异常」的看板
 *   都按这两维筛，只留 `delivery_record_id` 就得每次 JOIN 回配送单。
 *   冗余列与记录**同一事务写入**，不支持事后单独改（它是快照，不是缓存）。
 * · **`photos` 是 JSON 数组（0~3 张）**：异常常常要两张才说得清（破损的箱 + 面单）。
 *   与 `ab_delivery_proof` 的「一次一行」刻意不同 —— 那里逐张追加是常态
 *   （不同人、不同时刻传），而这里是一次上报的**完整陈述**，整组提交，
 *   不存在「两个人同时往同一条异常里塞照片」的并发。
 * · **允许多行**：同一配送单可以陆续报多条（先发现少 3 份，半小时后发现 2 份破损）。
 *   强行合并会让后一条覆盖或稀释前一条 —— 而两条都是真的。
 * · **`status` 只有 `open` / `handled`**：现场只需要回答「运营看到了没有」。
 *   受理 / 处理中 / 完结三级流程，在没有责任人的组织里会全部停在「处理中」。
 * · **无 `version` 列**：不是并发争抢的资源（插入之间没有「谁覆盖谁」）。
 */
@Entity('ab_delivery_incident')
@Index('idx_delivery_incident_record', ['deliveryRecordId', 'id'])
@Index('idx_delivery_incident_date', ['mealDate', 'status'])
export class DeliveryIncident {
  @PkColumn()
  id!: number;

  @Column({ name: 'delivery_record_id', type: 'bigint', transformer: bigintTransformer })
  deliveryRecordId!: number;

  /** 出餐日快照（与所属配送单同一时刻写入） */
  @Column({ name: 'meal_date', type: 'date' })
  mealDate!: string;

  /** 楼群快照（同上） */
  @Column({ name: 'building_group_id', type: 'bigint', transformer: bigintTransformer })
  buildingGroupId!: number;

  /**
   * 异常类型
   *
   * `shortage` 少送（份数不够） / `damaged` 破损 / `wrong` 送错（错楼错单） /
   * `absent` 收货人不在 / `other` 其它。值域由 DTO 的 `IsIn` 卡住，
   * 这里是 varchar 而非 enum：加一个类型不该需要一次 DDL。
   */
  @Column({ type: 'varchar', length: 16 })
  type!: string;

  /** 涉及份数（`absent` / `wrong` 之类可能不适用 ⇒ 可空；**可空 ≠ 0**） */
  @Column({ type: 'int', nullable: true })
  quantity?: number | null;

  @Column({ type: 'varchar', length: 256, nullable: true })
  note?: string | null;

  /**
   * 现场照片 URL 数组（0~3 张）
   *
   * ⚠️ 允许空数组：现场可能顾不过来拍（先把货补上）。**空照片不拦上报** ——
   *    拦住的结果是这件事根本没被记下来，比缺一张图糟得多。
   */
  @Column({ type: 'json', nullable: true })
  photos?: string[] | null;

  /** 处理状态：`open` 待处理 / `handled` 已处理（只有两态，理由见类注释） */
  @Column({ type: 'varchar', length: 16, default: 'open' })
  status!: string;

  /** 上报人 `ab_admin_user.id`（现场员工 / 运营，都在这张表里） */
  @Column({ name: 'reported_by', type: 'bigint', transformer: bigintTransformer })
  reportedBy!: number;

  @Column({
    name: 'handled_by',
    type: 'bigint',
    transformer: bigintTransformer,
    nullable: true,
    comment: '处理人 admin_user_id；未处理为 NULL',
  })
  handledBy?: number | null;

  @Column({ name: 'handled_at', type: 'datetime', precision: 3, nullable: true })
  handledAt?: Date | null;

  @Column({ name: 'handle_note', type: 'varchar', length: 256, nullable: true })
  handleNote?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}

/**
 * 楼级送达事实（`ab_delivery_building_arrival` · 第 41 张表 · 2026-12-09）
 *
 * ## 为什么需要这张表
 *
 * 配送单的粒度是「交付日 × **楼群**」（`ab_delivery_record` 只有 `building_group_id`），
 * 而一个楼群可以有多栋楼（线上「国贸三期组」= A/B/C/D，C 停用）。
 * 原来「货已到楼」是**整群一次**：第二栋楼开始收单后，一次点击会把两栋楼
 * 一起标成送达 —— 另一栋的货可能还在车上。这不是少点一次按钮，是
 * **写了一个错的物理事实**，且它直接决定团长会不会跑空。
 *
 * ⇒ 到达事实下沉到楼：一张配送单可对应多行，逐栋写入，逐栋推进该楼订单。
 *
 * ## 为什么不改配送单的粒度（加 `building_id`）
 *
 * 那等于把唯一键换成 `(meal_date, building_id)`，牵动派车（一趟车装多栋）、
 * 司机与车牌（车是整群的）、凭证（一次送达一组照片），以及所有按
 * `(meal_date, building_group_id)` 取单的地方。**不改粒度、只加事实**，
 * 才能让旧链路原样成立。
 *
 * ## 为什么 `arrived_at` 重复点击不改
 *
 * 幂等重放（连点两次）走 UPDATE，但**只更新份数与说明，不动首次到达时刻**。
 * 否则第二次点击会把「第一次到楼的时间」改晚，事后对账看不出真实时点。
 *
 * ## 冗余列是快照，不是缓存
 *
 * `meal_date` / `building_group_id` / `quantity` 与到达事实**同一事务写入**。
 * 份数事后会被运营修正（D62），而「到达那一刻认为要送几份」是独立事实 ——
 * 不存就会让事后对账永远对不上。
 */
@Entity('ab_delivery_building_arrival')
@Index('uk_arrival_record_building', ['deliveryRecordId', 'buildingId'], { unique: true })
@Index('idx_arrival_date_building', ['mealDate', 'buildingId'])
export class DeliveryBuildingArrival {
  @PkColumn()
  id!: number;

  /** 所属配送单（`ab_delivery_record.id`；外键仅文档约定，不进 DDL） */
  @Column({ name: 'delivery_record_id', type: 'bigint', transformer: bigintTransformer })
  deliveryRecordId!: number;

  /** 到达的办公楼（`ab_building.id`） */
  @Column({ name: 'building_id', type: 'bigint', transformer: bigintTransformer })
  buildingId!: number;

  /** 出餐日快照（与到达事实同一事务写入） */
  @Column({ name: 'meal_date', type: 'date' })
  mealDate!: string;

  /** 楼群快照（与配送单一致） */
  @Column({ name: 'building_group_id', type: 'bigint', transformer: bigintTransformer })
  buildingGroupId!: number;

  /** 到达当时该楼应交付份数（订单口径：不含待支付 / 已取消） */
  @Column({ type: 'int', default: 0 })
  quantity!: number;

  /** 首次标记到达的时刻（重复点击**不改**，理由见类注释） */
  @Column({ name: 'arrived_at', type: 'datetime', precision: 3 })
  arrivedAt!: Date;

  /** 操作人 `ab_admin_user.id`（现场员工 / 运营，追责锚点） */
  @Column({
    name: 'operator_id',
    type: 'bigint',
    transformer: bigintTransformer,
    nullable: true,
    comment: '操作人 admin_user_id；系统联动时为 NULL',
  })
  operatorId?: number | null;

  @Column({ type: 'varchar', length: 256, nullable: true })
  note?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}

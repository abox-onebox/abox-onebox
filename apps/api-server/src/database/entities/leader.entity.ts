import { Column, CreateDateColumn, UpdateDateColumn, Entity, Index } from 'typeorm';
import { bigintTransformer, moneyTransformer, rateTransformer, PkColumn } from './transformers';

/**
 * ab_team_leader 团长表
 *   C2 —— 4 级佣金 8%/9%/10%/12%（见习/正式/金牌/首席），默认见习 8%
 *   C3 —— 提交申请即生效（agreed_at 勾选协议，无人工审核）
 *   C11 —— 佣金由灵活用工平台代发代扣，实际打款与代扣税额见 ab_commission
 *
 * 字段依据：《ER v2.1》§4.2 + 《表结构评审意见 v1.0》P0-1（补 level / month_orders /
 * invited_formal_count / last_order_at，费率默认改 0.0800）
 */
@Entity('ab_team_leader')
@Index('idx_team_leader_level_status', ['level', 'status'])
export class TeamLeader {
  @PkColumn()
  id!: number;

  @Index('uk_team_leader_user', { unique: true })
  @Column({
    name: 'user_id',
    type: 'bigint',
    transformer: bigintTransformer,
    comment: '关联 ab_user.id',
  })
  userId!: number;

  @Index('idx_team_leader_building')
  @Column({ name: 'building_id', type: 'bigint', transformer: bigintTransformer })
  buildingId!: number;

  @Column({ type: 'varchar', length: 20, comment: '必填（存全号，出参 maskPhone）' })
  phone!: string;

  @Column({ name: 'real_name', type: 'varchar', length: 32 })
  realName!: string;

  /**
   * 身份证号（2026-12-10 新增）
   *
   * 用途只有两个，但两个都是**不可替代**的：
   *   1. 税务报送 —— 平台企业须报送从业人员的「姓名 + 证件类型 + 证件号码」；
   *   2. 灵活用工平台代发 —— 代征个税要求收款人实名到身份证（四要素核验）。
   *
   * ⚠️ **存全号**（`varchar(32)` 留出余量，便于将来兼容港澳台居住证等更长证件号），
   *    ⛔ **出参一律 `maskIdCard()`**；校验单点 `checkIdCard()`。
   *    与 `payout_account` 同一口径：脱敏存储 = 永久丢掉「报给谁」这个事实。
   * ⚠️ 允许 NULL：存量团长与新团长注册时都没有，属「待补录」而非「非法」。
   *    是否强制、何时强制（提现前置？晋级前置？）由业务决定，本列不设门槛。
   */
  @Column({
    name: 'id_card',
    type: 'varchar',
    length: 32,
    nullable: true,
    comment: '身份证号（全号存储 · 出参脱敏 · 税务报送与代发实名用）',
  })
  idCard?: string | null;

  /**
   * 楼层（如 `12F`）
   *
   * 2026-09-15 裁定补回：楼层是**核心组织维度**（同一办公楼内按楼层分群，
   * 取餐/提醒/分发都按楼层聚合）。ER v2.1 曾随 `ab_user.floor` 一并删除属回退，
   * 现按《接口规范》U1 / U3 / L17 契约在 `ab_team_leader` 恢复该列。
   */
  @Column({ type: 'varchar', length: 32, nullable: true, comment: '楼层，如 12F' })
  floor?: string | null;

  /** 等级：trainee 见习 / formal 正式 / gold 金牌 / chief 首席（C2） */
  @Column({ type: 'varchar', length: 16, default: 'trainee' })
  level!: string;

  @Column({ name: 'level_updated_at', type: 'datetime', precision: 3, nullable: true })
  levelUpdatedAt?: Date | null;

  @Column({
    name: 'commission_rate',
    type: 'decimal',
    transformer: rateTransformer,
    precision: 5,
    scale: 4,
    default: 0.08,
    comment: '当前费率，随 level 联动（0.08/0.09/0.10/0.12）',
  })
  commissionRate!: string;

  @Column({ name: 'total_orders', type: 'int', default: 0 })
  totalOrders!: number;

  @Column({
    name: 'month_orders',
    type: 'int',
    default: 0,
    comment: '当月完成份数（C2 月单，每日跑批刷新）',
  })
  monthOrders!: number;

  @Column({
    name: 'invited_formal_count',
    type: 'int',
    default: 0,
    comment: '累计介绍并已转正团长数（C2 第二条件，由 ab_leader_invite 汇总）',
  })
  invitedFormalCount!: number;

  @Column({
    name: 'total_amount',
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 12,
    scale: 2,
    default: 0,
  })
  totalAmount!: string;

  /**
   * 累计佣金（**事实累计**，非余额）
   *
   * ⚠️ 与下面三列（`withdrawn_amount` / `pending_amount` / `balance`）**性质不同**：
   *    本列由 `CommissionService.creditCommissions()` 在**入账**时累加，是活的；
   *    那三列**从种子之后全仓没有任何写点**（M4-4 修复 · 《缺陷与陷阱》#69）。
   */
  @Column({
    name: 'total_commission',
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 12,
    scale: 2,
    default: 0,
  })
  totalCommission!: string;

  /**
   * ⚠️ **历史字段（M4-4 起停用）· 列保留 · 新逻辑不读不写**
   *
   * 语义本应是「累计已提现」，但**全仓从未有过写点** —— 一次都没有。
   * 页面按它展示的「已提现」永远是种子值（示例数据里是 ¥575.86）或 0。
   *
   * 真源改为派生：`SUM(ab_withdraw.actual_amount WHERE status='success')`
   * （**到账口径** —— 平台代扣的个税没到团长手里，不能算进「已提现」），
   * 读取口统一走 `LeaderMoneyService.snapshotOf()`。
   *
   * ⚠️ 为什么**不留着它当快照继续写**：让每个资金写点都顺手更新一遍就是
   *    **第二份真相** —— 漏掉任一个写点（佣金入账 / 下单抵扣 / 退款回退 /
   *    D39 调账 / 提现冻结…）都会让它与真源悄悄分叉，而分叉的表现是
   *    「某个页面显示旧数字」，不报错、无告警。与 M4-0 的
   *    `ab_distribution_center.supplier_id` / `ab_supplier.type` 同一处理。
   */
  @Column({
    name: 'withdrawn_amount',
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 12,
    scale: 2,
    default: 0,
  })
  withdrawnAmount!: string;

  /**
   * ⚠️ **历史字段（M4-4 起停用）· 列保留 · 新逻辑不读不写**
   *
   * 语义本应是「待入账佣金」，同样**从未被写过** → 页面恒 0。
   * 真源改为派生：`SUM(ab_commission.amount WHERE status='pending' AND type='normal')`
   * （⭐ 必须排除 `type='reversal'` —— 那是退款冲销的**负额**行，
   * 一起累加会把「待入账」算小甚至算成负数）。
   */
  @Column({
    name: 'pending_amount',
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 12,
    scale: 2,
    default: 0,
  })
  pendingAmount!: string;

  /**
   * ⚠️⚠️ **历史字段（M4-4 起停用）· 列保留 · 新逻辑不读不写**
   *
   * 列注释原写「可用余额」，但它**只在种子数据里被赋过值，全仓没有任何写点**
   * —— 于是登录 / 团长资料 / 退出三处出参展示的「余额」是**种子里写死的数字**
   * （示例数据里李明是 ¥575.86），而「余额明细」页走 L11（`ab_balance`）显示真值：
   * **同一个人在同一时刻看到两个不同的余额**，两边都不报错；
   * 他去提现时被 `50004 可提现余额不足` 挡下，而页面上明明写着有几百块。
   *
   * ⭐ **余额的唯一真源是 `ab_balance.balance`**（用户维度；用户与团长共用同一身份，
   *    佣金入账与下单抵扣是同一条余额链路）。所有读点统一走
   *    `LeaderMoneyService.accountOf() / snapshotOf()`（`common/services/leader-money.service.ts`）。
   *
   * 本列**不做迁移删除**（与 M4-0 的 `ab_distribution_center.supplier_id`、
   * `ab_supplier.type` 同一处理）：删列会让生产库的迁移与回滚风险陡增，
   * 而「列留着但没人读」不会产生任何错误的口径。
   * ⚠️ **不要再往这里写值** —— 那会让第二份真相复活。
   */
  @Column({
    type: 'decimal',
    transformer: moneyTransformer,
    precision: 12,
    scale: 2,
    default: 0,
    comment: '[历史字段·已停用] 原「可用余额」；真源见 ab_balance（M4-4 #69）',
  })
  balance!: string;

  /**
   * ---- 收款方式（2026-09-15 补）----
   *
   * 为何必须落库：L12 提现的错误码 `40007 PAYOUT_NOT_BOUND`（未绑定收款方式）
   * 需要「绑定态」这一概念 —— 只有一张 `ab_withdraw` 提现单表无法表达
   * 「此人是否已绑卡」，首次提现将永远拿不到绑定入口而 40007 死锁。
   *
   * 口径：一期 `FLEX_MANUAL`（人工）下，本组字段是运营对公/对私转账的依据；
   *   二期接灵活用工 API 后，以平台侧绑卡为准，本组字段退化为**快照**。
   */
  @Column({
    name: 'payout_type',
    type: 'varchar',
    length: 16,
    nullable: true,
    comment: 'bank 银行卡 / alipay 支付宝',
  })
  payoutType?: string | null;

  @Column({
    name: 'payout_account',
    type: 'varchar',
    length: 64,
    nullable: true,
    /**
     * ⚠️ **存全号**（2026-12-09 起）。此前是脱敏落库，导致一期出款
     *    （导出清单 → 提交灵活用工平台）拿不到完整账号 —— 流程能走通、钱打不出去。
     *    出参一律经 `maskAccount()` 脱敏，全号只走受审计的出款通道。
     *    （DB 列注释仍是旧文案「脱敏存储」，改它需单独迁移，不影响任何逻辑。）
     */
    comment: '收款账号（全号存储 · 出参脱敏）',
  })
  payoutAccount?: string | null;

  @Column({
    name: 'payout_name',
    type: 'varchar',
    length: 32,
    nullable: true,
    comment: '收款人姓名',
  })
  payoutName?: string | null;

  @Column({ type: 'tinyint', default: 1, comment: '1在职 2停职' })
  status!: number;

  @Column({
    name: 'agreed_at',
    type: 'datetime',
    precision: 3,
    nullable: true,
    comment: '勾选同意《团长合作协议》时间（C3：提交即生效，无人工审核）',
  })
  agreedAt?: Date | null;

  @Column({ name: 'agree_version', type: 'varchar', length: 16, nullable: true })
  agreeVersion?: string | null;

  @Index('idx_team_leader_last_order')
  @Column({
    name: 'last_order_at',
    type: 'datetime',
    precision: 3,
    nullable: true,
    comment: '最近促成订单时间（C2：见习 30 天未促单自动失效）',
  })
  lastOrderAt?: Date | null;

  /**
   * **自购返点解锁时刻**（2026-12-03 · 用户口径）
   *
   * `NULL` = 未解锁（自购计佣为 0）；有值 = 该时刻解锁。**有值即永久，永不回退。**
   *
   * ## 为什么是「一次性时间戳」而不是每次现算
   * 用户口径原文：「团长拉到 ≥1 笔他人成交后，本人订单也计佣，**永久**」。
   * 「永久」要求的正是这个形态 —— 现算（每次问「他这个月有他人单吗」）得到的是
   * **按月**语义，与口径直接矛盾，且团长会在某个月初发现上月返点全没了。
   *
   * ## 谁写它（**唯一写点**）
   * `CommissionService.accrueForOrders` 在**懒判命中后同事务内**写入
   * （`UPDATE ab_team_leader SET self_unlocked_at = now()`）。
   * ⚠️ 刻意**不在支付回调里**加写点：解锁判据看的是「他人订单已过截单」
   * （`SELF_UNLOCK_ORDER_STATUSES`），支付那一刻单还是 `paid`（可全额退款），
   * 彼时解锁等于**零成本解锁一个永久权益**。
   *
   * ## ⚠️ 为什么没有配套的「停职时刻」（`status_changed_at`）字段
   * 因为判「该不该给钱」**不需要知道停职发生在哪一刻** —— 归属在下单那一刻就定了：
   *   · 停职之后**不可能**再产生指向他的新订单：用户绑的团长停职 ⇒ 下单撞
   *     `30026 LEADER_INACTIVE`；选团长的候选池（`listBuildingLeaders`）只返回 `ACTIVE`；
   *   · 停职之前接的单，归属已经写死在 `ab_order.team_leader_id` 上，事后确认时
   *     **照常结算才是对的**（货是他送的）。
   * 唯一的例外是**自购单**（停职者不能给自己刷返点），而它判的是「计佣**当下**」的
   * 在职态，同样不需要时间戳。⇒ 不加这个字段：加了只会变成能与归属分叉的第二份真相。
   *
   * ⛔ 反过来说：**不要**在 `accrueForOrders` 里把「在职闸门」写成无条件 `continue`。
   *    那会静默吞掉「停职前接、停职后确认」的他人单佣金（货已送到工位、钱却没了，
   *    且只在日志里留一条 warn）。闸门**只能压自购那条分支**，见该方法的注释。
   */
  @Column({
    name: 'self_unlocked_at',
    type: 'datetime',
    precision: 3,
    nullable: true,
    comment: '自购返点解锁时刻（拉到首笔他人成交时写入；有值即永久，不回退）',
  })
  selfUnlockedAt?: Date | null;

  @Column({ type: 'int', default: 0 })
  version!: number;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;

  @Column({ name: 'deleted_at', type: 'datetime', precision: 3, nullable: true })
  deletedAt?: Date | null;
}

/**
 * ab_leader_invite 团长推荐关系（C2 晋级审计）
 * 依据：《表结构评审意见 v1.0》P0-4（第 24 张表）
 *   一个用户只绑定一个邀请人（uk_invite_invitee）；
 *   inviter_leader_id 可空以支持 C3 自荐申请；
 *   is_formal 为冗余位，避免高频 JOIN ab_team_leader 判等级。
 */
@Entity('ab_leader_invite')
@Index('idx_invite_inviter', ['inviterLeaderId', 'isFormal'])
@Index('idx_invite_inviter_user', ['inviterUserId', 'isFormal'])
export class LeaderInvite {
  @PkColumn()
  id!: number;

  @Column({
    name: 'inviter_leader_id',
    type: 'bigint',
    transformer: bigintTransformer,
    nullable: true,
    comment: '邀请人团长 id；自荐申请为 NULL',
  })
  inviterLeaderId?: number | null;

  /**
   * 真实推荐人用户 id（**非团长也可推荐**，2026-10-23 补）。
   *
   * 与 `inviter_leader_id` **并存**：
   *   · `inviter_leader_id` —— 邀请人是**在职团长**（确定性 LDR 码，团长推荐别人当团长）；
   *   · `inviter_user_id`   —— 邀请人是**普通注册用户**（确定性 USR 码，非团长推荐别人当团长）。
   *   二者互斥（一条记录只会命中其一），保留两列是为了**兼容历史数据**
   *   —— 旧邀请关系只有 `inviter_leader_id`，新链路按推荐人身份选择性落其中一列。
   *
   * 返佣/晋级口径见 `invite.service#markFormal`：非团长推荐 → 返代金券；
   *   团长推荐 → 不返券、计入晋级（除非推荐人已为首席 CHIEF，再推荐才返券）。
   */
  @Column({
    name: 'inviter_user_id',
    type: 'bigint',
    transformer: bigintTransformer,
    nullable: true,
    comment: '真实推荐人用户 id（非团长也可推荐；与 inviter_leader_id 互斥并存）',
  })
  inviterUserId?: number | null;

  @Index('uk_invite_invitee', { unique: true })
  @Column({
    name: 'invitee_user_id',
    type: 'bigint',
    transformer: bigintTransformer,
    comment: '被邀请用户 id（唯一）',
  })
  inviteeUserId!: number;

  @Column({
    name: 'invitee_leader_id',
    type: 'bigint',
    transformer: bigintTransformer,
    nullable: true,
    comment: '被邀请人转任团长后的 id',
  })
  inviteeLeaderId?: number | null;

  @Column({ name: 'invite_code', type: 'varchar', length: 32, nullable: true })
  inviteCode?: string | null;

  @Column({
    type: 'varchar',
    length: 16,
    default: 'link',
    comment: 'link链接/qrcode小程序码/poster海报/self自荐',
  })
  channel!: string;

  @Column({ name: 'bind_at', type: 'datetime', precision: 3, comment: '绑定时间（注册时）' })
  bindAt!: Date;

  @Column({
    name: 'invitee_level',
    type: 'varchar',
    length: 16,
    nullable: true,
    comment: '被邀请人等级快照',
  })
  inviteeLevel?: string | null;

  @Column({
    name: 'is_formal',
    type: 'tinyint',
    default: 0,
    comment: '被邀请人是否已达正式及以上（C2 计数口径）',
  })
  isFormal!: number;

  @Index('idx_invite_formal_at')
  @Column({
    name: 'formal_at',
    type: 'datetime',
    precision: 3,
    nullable: true,
    comment: '被邀请人转正时间',
  })
  formalAt?: Date | null;

  @Column({ type: 'varchar', length: 256, nullable: true })
  remark?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt!: Date;
}

/**
 * ab_leader_status_log 团长在职/停职**区间留痕**（2026-12-03 · 第 39 张表）
 *
 * ## 它回答的问题
 * 佣金口径自 2026-12-03 起按**确认收口时刻**卡（停职前发生的交付照发，停职后产生的不发），
 * 于是判钱之前必须先回答「**任意历史时刻**这个人在不在职」。`ab_team_leader.status`
 * 只有「最后一次」，`suspend → restore → suspend` 之后就答不出历史 ——
 * 这就是本表的唯一存在理由（完整推导见
 * `docs/decisions/提案-团长停职与佣金口径-2026-12-03.md` §1，判定实现见
 * `common/utils/leader-status-log.ts`）。
 *
 * ## 设计要点
 * - **append-only**：只插不改不删。改留痕 = 让判据依赖一个可被抹掉的过去。
 * - **无外键**：既有约定（FK 只存在于文档，不进 DDL）。
 * - **无 `version` 列**：不是并发争抢的资源，插入之间没有「谁覆盖谁」的问题。
 * - `changed_at` 是**业务时刻**（停职/恢复真正生效那一刻），与 `created_at`
 *   （插入时刻）刻意分成两列：跑批补跑、事务重试、人工回补都会让两者不同。
 * - `from_status` 可空：首次落行时无「变更前」（建档即停职这类脏数据）。
 * - `operator_admin_id` 可空：用户自助（申请/退出）与 03:00 跑批没有后台操作人 ——
 *   **如实留空**，不伪装成管理员操作。
 * - 索引 `idx_leader_status_log (team_leader_id, changed_at, id)`：唯一查询形状是
 *   「某团长的整条轴，按时间升序」。**末位带 `id` 不是凑数**：同毫秒并列时
 *   `changed_at` 单列排不出「最后一行」，而计佣有幂等（先查后写），
 *   错的那一次会被**永久提交且无法复现** —— 并列必须靠 `id` 解成全序。
 * - **不加 `UNIQUE(team_leader_id, changed_at)`**：它不解决并列，只会在
 *   「合法的同秒两次变更」上抛 500；而 D22 的停/复职是**读后写无锁**，
 *   并发真会落两行同毫秒 —— 那时需要的是全序读取，不是拒绝写入。
 *
 * ## ⚠️ 多词列必须显式写 `name:`
 * 本仓 TypeORM 默认命名策略**不做** camelCase→snake_case 转换。漏写会在生产建出
 * `teamLeaderId` 而迁移里是 `team_leader_id`，`schema:parity` 会**同时**报
 * 「迁移缺列」+「迁移多出列」—— 既造噪声又掩盖真问题（`SalesPause` 同处同注）。
 *
 * ## ⚠️ 与迁移逐列对齐
 * 生产由 `migrations/1700000000029-leader-status-log.ts` 建表，本地由本实体
 * synchronize 建表。列名 / 类型 / 长度 / 精度、索引名与列序都必须逐项一致，
 * 否则 `schema:parity` / `index:parity` 转红。
 */
@Entity('ab_leader_status_log')
@Index('idx_leader_status_log', ['teamLeaderId', 'changedAt', 'id'])
export class LeaderStatusLog {
  @PkColumn()
  id!: number;

  /** 团长档案 id —— `ab_team_leader.id`（**不是** `ab_user.id`，两者是不同的数） */
  @Column({
    name: 'team_leader_id',
    type: 'bigint',
    transformer: bigintTransformer,
    comment: '团长 id（ab_team_leader.id）',
  })
  teamLeaderId!: number;

  /** 变更前状态；首次落行时为 NULL */
  @Column({
    name: 'from_status',
    type: 'tinyint',
    nullable: true,
    comment: '变更前状态（1在职/2停职）；首次落行为 NULL',
  })
  fromStatus?: number | null;

  /** 变更后状态：1 在职 / 2 停职 */
  @Column({ name: 'to_status', type: 'tinyint', comment: '变更后状态：1在职/2停职' })
  toStatus!: number;

  /** **业务时刻**（停职/恢复真正生效那一刻），判据只认它 */
  @Column({
    name: 'changed_at',
    type: 'datetime',
    precision: 3,
    comment: '状态变更生效时刻（业务时刻；判据只认它，不认 created_at）',
  })
  changedAt!: Date;

  /** 停职 / 恢复原因（跑批写清依据） */
  @Column({
    type: 'varchar',
    length: 255,
    nullable: true,
    comment: '停职/恢复原因；自动跑批写依据',
  })
  reason?: string | null;

  /** 后台操作人 `admin_user_id`；用户自助 / 跑批为 NULL */
  @Column({
    name: 'operator_admin_id',
    type: 'bigint',
    transformer: bigintTransformer,
    nullable: true,
    comment: '后台操作人；用户自助/跑批为 NULL',
  })
  operatorAdminId?: number | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt!: Date;
}

/**
 * 系统配置规格清单（D57 / D58 的**唯一真相**）
 *
 * 依据：《接口规范 v1.0》§6.7 D57 / D58 · 《自营结算口径定义 v1.0》· 《协作规范》第 4 处纪律
 *
 * ## 为什么要有这份清单
 * `ab_config` 是**键值表** —— 表本身不告诉你「这个键是什么、能不能改、改了谁受影响」。
 * 若把中文标签写在前端、把校验规则分散在 DTO 里、把可写判定藏在服务方法里，
 * 同一个键就会有三份互相漂移的定义（本项目的头号顽疾：**两个真相**）。
 * 因此这里用**一份声明**同时驱动：D57 出参分组与文案 / D58 白名单与校验 / 前端控件类型。
 *
 * ## ⭐ `wiring` —— 本清单最重要的一列
 * 排查中曾发现：种子里 **9 个键被配置了，但服务端代码从不读取**。
 * 其中 5 个是**时间类**（`set_meal.publish_time` / `cutoff_time` /
 * `delivery_arrival_time` / `commission.auto_confirm_time` / `commission.settle_hour`）
 * —— 实际调度**硬编码在 `@Cron()` 装饰器里**（NestJS 的 cron 是编译期静态元数据，不读配置）。
 *
 * ⭐ **2026-09-17（缺陷 #49）已接线**：这 5 个键改由 `timeline` 分组承载，
 * `wiring` 升为 `live` —— 时刻的唯一真相收敛到 `common/utils/order-timeline.ts` 的
 * `DEFAULT_TIMELINE`，而「跑批 cron」与「下单窗口锚点」都是它的**派生值**：
 * ```
 *        DEFAULT_TIMELINE（唯一真相）
 *              │  ← ab_config 的这 5 个键在此覆写
 *      ┌───────┴────────┐
 *      ▼                ▼
 *  TASK_SCHEDULES     time.ts 锚点函数
 *  （几点跑批）        （下单窗口 / 送达 / 自动确认）
 * ```
 * 于是「改了配置」= 下单窗口与跑批时刻**一起改**，不再是「写了不生效」。
 *
 * 余下 **4 个键仍为 `unwired`**（`supplier.settle_cycle` / `distribution_center.*` 3 项）
 * —— 其口径已由表驱动或代码常量确定，保留展示只为留下口径记录，并**如实标注改了不生效**。
 *
 * ⚠️ 接线后的额外纪律：任何「时刻」都**只允许**在 `order-timeline.ts` 声明一次。
 *    在别处再写一遍数字（哪怕是注释里的「14:00」当默认值用）＝ 重新制造 #49。
 */

/** 值的语义类型 —— 决定前端控件与服务端校验规则 */
export type ConfigValueType =
  | 'money' // 金额（元，两位小数；存储为字符串）
  | 'percent' // 百分比（**入参/出参均为百分数**，如 8 表示 8%；存储为 0.0800）
  | 'int' // 整数
  | 'text' // 文本
  | 'time' // HH:mm
  | 'enum' // 枚举（须在 options 内）
  | 'policy'; // 策略标识（非金额、非数值，仅记录口径）

/** 该键影响哪个域 —— 供前端按「资金口径 / 运营文案」分级提示 */
export type ConfigImpact = 'pricing' | 'commission' | 'settlement' | 'order' | 'service' | 'master';

/**
 * 接线状态 —— **本清单的核心信息**
 * - `live`    已接线：代码真的会读它，改了就生效
 * - `unwired` 未接线：值存在但不被任何代码读取，**改了不生效**（只读 + 注明原因）
 * - `policy`  策略标识：记录的是策略名而非金额（如 `negotiated`），不可写
 */
export type ConfigWiring = 'live' | 'unwired' | 'policy';

export interface ConfigOption {
  value: string;
  label: string;
}

export interface ConfigSpec {
  key: string;
  group: string;
  label: string;
  type: ConfigValueType;
  impact: ConfigImpact;
  wiring: ConfigWiring;
  /** 这个键是干什么的（写给运营看，不是写给开发看） */
  description: string;
  /** 单位（money → 元；percent → %；int 按语义填「份 / 分钟」） */
  unit?: string;
  min?: number;
  max?: number;
  maxLength?: number;
  options?: ConfigOption[];
  /**
   * 代码兜底值（**库中无此行**时实际生效的值）
   *
   * ⚠️ 排查发现有两个键**不在种子数据里**（`order.pay_timeout_minutes` /
   *    `settlement.supplier_total_default`）—— 它们靠 `BizConfigService` 的
   *    `getNumber(key, fallback)` 兜底。若不显式声明，D57 只能显示空白，
   *    运营会以为「配置丢了」，而实际系统正按某个值运行。
   */
  fallbackValue?: string;
  /**
   * 成本类专属：**值为 0 表示「未登记」，而不是「成本为零」**
   *
   * 自营口径（2026-09-16 裁定）：场所摊销 / 打包人工 / 配送费都是 ABox 的**真实成本**，
   * `0.00` 只可能是「还没填」。D47 经营毛利据此判断是否只能给出**上限值**。
   */
  zeroMeansUnregistered?: boolean;
  /** 未接线时的原因（`wiring='unwired'` 必填）—— 要能回答「为什么改了没用」 */
  unwiredReason?: string;
  /**
   * 改了会影响谁 —— 直接回答运营最关心的问题
   *
   * ⚠️ 这一列是排查出来的**事实**（代码里 grep 到的消费点），不是设计意图。
   *    两者不符时以事实为准，并把差异登记进《缺陷与陷阱》。
   */
  consumedBy: string;
}

/** 分组（顺序即页面渲染顺序） */
export const CONFIG_GROUPS: Array<{ group: string; label: string; description: string }> = [
  {
    group: 'pricing',
    label: '套餐与价格',
    description:
      '售价口径 C1：¥25.80 统一定价。改后只影响**新建的开团计划**，历史订单用下单时的单价快照。',
  },
  {
    group: 'commission',
    label: '团长佣金',
    description:
      '佣金口径 C2：四级费率 8 / 9 / 10 / 12%。⚠️ 改费率**不影响已建档团长** —— ' +
      '每人有自己的 `commission_rate` 快照，此处的值只在**团长晋级**时写入。',
  },
  {
    group: 'settlement',
    label: '履约成本（自营口径）',
    description:
      '⭐ 自营口径下这三项是 ABox 自己的成本（不是付给第三方的费用），**都必须登记真实值**。' +
      '留 0 只表示「尚未登记」，会让经营毛利**被系统性高估**（该值退化为上限值）。',
  },
  {
    group: 'order',
    label: '交易规则',
    description: '下单与支付环节的硬约束。改动**立即生效**（进程内缓存同步失效）。',
  },
  {
    group: 'building',
    label: '楼宇与楼群',
    description:
      '停用动作的闸门阈值。⚠️ 改动**立即生效**（进程内缓存同步失效）。' +
      '调大上限等于放宽运营的单人操作权限，请谨慎。',
  },
  {
    group: 'timeline',
    label: '业务时刻（联动下单窗口与跑批）',
    description:
      '⭐ 这 5 个时刻是**同一份业务时间轴**（`common/utils/order-timeline.ts` 的 `DEFAULT_TIMELINE`）' +
      '的覆写入口。改任一时刻会**同时**改变三处：① 用户可下单窗口（`publishAtOf` / `cutoffAtOf`）' +
      '② 对应定时任务的跑批触发时刻（cron 热重载，无需重启）③ 送达 / 自动确认的时点计算。' +
      '⚠️ 改动**立即生效**且**影响全平台**（含正在进行的开团计划），保存前请二次确认。',
  },
  {
    group: 'service',
    label: '客服入口',
    description:
      '一期不做在线客服，统一引导用户添加客服微信（U17）。此处是端上唯一的联系方式来源。',
  },
  {
    group: 'master',
    label: '口径记录与遗留（当前未接线）',
    description:
      '⚠️ 以下 4 项**改了对系统没有任何影响** —— 它们的口径已改为表驱动或由代码常量确定；' +
      '另 1 项为策略标识（非数值）。保留展示是为了留下口径记录，' +
      '避免「这个参数到底定的是多少」只能翻代码。',
  },
  {
    group: 'catalog',
    label: '在售品类与开团',
    description:
      '控制哪些套餐品类**允许进入开团候选**（企微「生成开团草稿」与后台同链路）。' +
      '当前只跑快消品；将来中午开盒饭，把「启用套餐品类」改成 `fmcg,meal` 即可，无需改代码、无需发版。' +
      '⚠️ 改动立即生效，但只影响**新生成的草稿**，已排期的不回溯。',
  },
  {
    group: 'compliance',
    label: '124 号令合规公示',
    description:
      '《食品安全法》124 号令 + 预包装食品标签（GB 7718）要求：主页显著位置公示备案信息、' +
      '销售页展示预包装标签。本组是**公司级备案信息**的配置来源，端上「资质与标签公示」' +
      '（`/api/v1/ai-cs/compliance/124`）读取此处。⚠️ 备案编号等务必填真实值，缺省为空占位。',
  },
];

/**
 * 配置规格（覆盖 `ab_config` 全量键）
 *
 * ⚠️ 未列入本清单的键 = **D58 不可写**（白名单，不静默忽略）。
 *    这是安全设计：`ab_config` 里可能有内部键，放开「任意 key 都能改」等于开后门。
 */
export const CONFIG_SPECS: ConfigSpec[] = [
  // ------------------------------------------------------------ pricing 套餐与价格
  {
    key: 'set_meal.default_price',
    group: 'pricing',
    label: '套餐默认售价',
    type: 'money',
    impact: 'pricing',
    wiring: 'live',
    description: '一饭四菜的统一定价（C1）。新建套餐模板时的默认值，也是下单校验的单价来源。',
    unit: '元',
    min: 0.01,
    max: 9999.99,
    consumedBy: '`meal.service` 下单校验取价 · `meal-admin.service` 建套餐默认价',
  },

  // ------------------------------------------------------------ commission 团长佣金
  {
    key: 'commission.rate.trainee',
    group: 'commission',
    label: '见习团长费率',
    type: 'percent',
    impact: 'commission',
    wiring: 'live',
    description:
      'C2 四级佣金之一。⚠️ 只在**写入团长费率快照的时刻**被读取（建档 / 后台任命 / 后台改等级 / 晋级审计），' +
      '**不追溯**已存在的团长 —— 改它等于「此后新建/变更的团长按新费率」，不是「改历史账」。',
    unit: '%',
    min: 0,
    max: 100,
    consumedBy:
      '`BizConfigService.commissionRate()` —— **等级→费率的唯一口**，消费点 4 处：' +
      '`team-leader.service`（L17 建档/复职）· `leader-admin.service.rateOf()`（D20 任命 / D21 改等级）' +
      '· `promotion.service`（晋级审计）· `LeaderLevelService.rules()`（L16 出参）',
  },
  {
    key: 'commission.rate.formal',
    group: 'commission',
    label: '正式团长费率',
    type: 'percent',
    impact: 'commission',
    wiring: 'live',
    description: 'C2 四级佣金之一（转正门槛：月单 >30 **或** 介绍 1 人，任一达标即可）。',
    unit: '%',
    min: 0,
    max: 100,
    consumedBy:
      '`BizConfigService.commissionRate()` —— **等级→费率的唯一口**，消费点 4 处：' +
      '`team-leader.service`（L17 建档/复职）· `leader-admin.service.rateOf()`（D20 任命 / D21 改等级）' +
      '· `promotion.service`（晋级审计）· `LeaderLevelService.rules()`（L16 出参）',
  },
  {
    key: 'commission.rate.gold',
    group: 'commission',
    label: '金牌团长费率',
    type: 'percent',
    impact: 'commission',
    wiring: 'live',
    description: 'C2 四级佣金之一（门槛：月单 >60 **或** 介绍 2 人，任一达标即可）。',
    unit: '%',
    min: 0,
    max: 100,
    consumedBy:
      '`BizConfigService.commissionRate()` —— **等级→费率的唯一口**，消费点 4 处：' +
      '`team-leader.service`（L17 建档/复职）· `leader-admin.service.rateOf()`（D20 任命 / D21 改等级）' +
      '· `promotion.service`（晋级审计）· `LeaderLevelService.rules()`（L16 出参）',
  },
  {
    key: 'commission.rate.chief',
    group: 'commission',
    label: '首席团长费率',
    type: 'percent',
    impact: 'commission',
    wiring: 'live',
    description: 'C2 四级佣金之一（门槛：月单 >100 **或** 介绍 3 人，任一达标即可）。',
    unit: '%',
    min: 0,
    max: 100,
    consumedBy:
      '`BizConfigService.commissionRate()` —— **等级→费率的唯一口**，消费点 4 处：' +
      '`team-leader.service`（L17 建档/复职）· `leader-admin.service.rateOf()`（D20 任命 / D21 改等级）' +
      '· `promotion.service`（晋级审计）· `LeaderLevelService.rules()`（L16 出参）',
  },
  {
    key: 'commission.min_withdraw',
    group: 'commission',
    label: '最低提现金额',
    type: 'money',
    impact: 'commission',
    wiring: 'live',
    description:
      '团长发起提现的金额下限，低于此值直接拒绝（40003）。**缺省 0 = 不限起提**' +
      '（真源：D3 定稿 2026-10-26 用户拍板，见工作区根 `ABox_D3提现规则定稿_2026-10-26.html`；' +
      '地板 ¥0.01 由 DTO `@Min(0.01)` 兜住，不是 0 元也能提）。' +
      '《接口规范 v1.0》的「≥ ¥10.00」**已被 D3 取代**，勿据此改回。' +
      '配 ¥10.00 之类的正数即恢复起提门槛；' +
      '⚠️ 改这条等于改业务口径，需重新签字，并同步改 docs / seed / 门禁 / e2e 四处。',
    unit: '元',
    min: 0,
    max: 99999,
    consumedBy: '`commission.service` 提现校验 · `withdraw.service` 提现校验',
  },
  {
    key: 'commission.withdraw_daily_limit',
    group: 'commission',
    label: '单日提现上限',
    type: 'money',
    impact: 'commission',
    wiring: 'live',
    description:
      'D3 定稿：每人每自然日（北京时区 00:00–24:00）累计提现申请额上限，' +
      '含本次申请额，超出拒绝（40024）。计入 pending/approved/paying/success，' +
      'rejected/failed 不计入（钱已原路解冻，再拦等于罚站长）。0 = 不限。',
    unit: '元',
    min: 0,
    max: 99999,
    consumedBy: '`withdraw.service.apply()` 当日累计校验',
  },
  {
    key: 'refund.completed_window_hours',
    group: 'order',
    label: '完成后可退时限',
    type: 'int',
    impact: 'order',
    wiring: 'live',
    description:
      'H9（2026-10-29）：订单进入 `completed`（已确认收货）后，**团长代退**还能发起的小时数。' +
      '**缺省 0 = 不限**（与本次改动前行为完全一致，上线前夜不引入任何新限制）。' +
      '⚠️ 为什么要有时限：completed 之后佣金会结算入账、团长可能已提现；' +
      '此时退款要把已入账的佣金冲销回来，而钱已经被提走 ⇒ 余额被扣成**负数**（欠款）。' +
      '欠款本身是**允许**的（《reversal.service.ts》口径：形成欠款由后续佣金抵扣），' +
      '但**无限期**意味着这笔欠款可能在几个月后才产生，团长无从预期、也无从追偿。' +
      '⛔ **`forceRefund`（D11 后台强制退款）不受本时限约束** —— 它是用户拿回钱的兜底通道，' +
      '被时限堵死等于「钱在系统里、谁也退不出来」；超期退款一律走 D11 并留操作日志。' +
      '⛔ 本时限**只**作用于 `completed`：其余可退状态（paid / cut_off / cooked / delivering / delivered）' +
      '的佣金尚未结算入账，冲销不涉及已提现的钱，不存在欠款风险。',
    unit: '小时',
    min: 0,
    max: 720,
    consumedBy: '`refund.service.applyByLeader()` 时限校验（真源判据 `refund-window.ts`）',
  },
  {
    key: 'commission.withdraw_daily_count',
    group: 'commission',
    label: '单日提现笔数上限',
    type: 'int',
    impact: 'commission',
    wiring: 'live',
    description:
      'D3 定稿：同一自然日允许的非终态提现申请笔数，超出拒绝（40025）。' +
      '驳回 / 打款失败后可再次申请。0 = 不限。',
    unit: '笔',
    min: 0,
    max: 99,
    consumedBy: '`withdraw.service.apply()` 当日笔数校验',
  },
  {
    key: 'commission.payout_channel',
    group: 'commission',
    label: '佣金出款通道',
    type: 'enum',
    impact: 'commission',
    wiring: 'live',
    description:
      'C11 出款通道。一期走灵活用工平台**人工**通道（FLEX_MANUAL）；' +
      'FLEX_API 为二期（平台侧有 API 后切换）。',
    options: [
      { value: 'FLEX_MANUAL', label: '灵活用工平台 · 人工提交（一期）' },
      { value: 'FLEX_API', label: '灵活用工平台 · API 直连（二期）' },
    ],
    consumedBy: '`commission.service` 待打款清单 · `withdraw.service` 生成打款批次',
  },

  // ------------------------------------------------------------ settlement 履约成本
  {
    key: 'settlement.site_fee',
    group: 'settlement',
    label: '场所摊销',
    type: 'money',
    impact: 'settlement',
    wiring: 'live',
    description:
      'ABox **自有持证场所**的摊销（加工/集散场地租金、水电等）。' +
      '⚠️ 0 表示**尚未登记**，不代表没有成本 —— 自营场所是实打实的支出。',
    unit: '元/份',
    min: 0,
    max: 999,
    zeroMeansUnregistered: true,
    consumedBy: '`BizConfigService.settlementCostItems()` → **经营毛利**（D47 数据看板）',
  },
  {
    key: 'settlement.packing_labor_fee',
    group: 'settlement',
    label: '打包人工',
    type: 'money',
    impact: 'settlement',
    wiring: 'live',
    description: 'ABox 雇佣兼职打包的用工成本。⚠️ 0 表示尚未登记。',
    unit: '元/份',
    min: 0,
    max: 999,
    zeroMeansUnregistered: true,
    consumedBy: '`BizConfigService.settlementCostItems()` → **经营毛利**（D47 数据看板）',
  },
  {
    key: 'settlement.delivery_fee',
    group: 'settlement',
    label: '配送费',
    type: 'money',
    impact: 'settlement',
    wiring: 'live',
    description: '履约配送成本（货拉拉按趟计费，折算到单份）。⚠️ 0 表示尚未登记。',
    unit: '元/份',
    min: 0,
    max: 999,
    zeroMeansUnregistered: true,
    consumedBy: '`BizConfigService.settlementCostItems()` → **经营毛利**（D47 数据看板）',
  },
  {
    key: 'settlement.supplier_purchase_price',
    group: 'settlement',
    label: '供价来源策略',
    type: 'policy',
    impact: 'settlement',
    wiring: 'policy',
    description:
      '策略标识（非金额）：供应商供价与各供应商**逐菜协商**，落在采购价表与出餐计划快照里，' +
      '不是本配置能定义的单一数字。',
    consumedBy: '仅作口径记录 —— 实际供价取 `ab_supplier_item_daily.unit_price` 冻结快照',
  },
  {
    key: 'settlement.supplier_total_default',
    group: 'settlement',
    label: '供价合计兜底值',
    type: 'money',
    impact: 'settlement',
    wiring: 'live',
    description:
      '协商价缺失时的兜底单份供价（示例值 14.00）。⚠️ 该键**不在种子数据中**，' +
      '未设置时回落到代码常量 `SETTLEMENT_DEFAULTS.supplierTotal`。',
    unit: '元/份',
    min: 0,
    max: 999,
    fallbackValue: '14.00',
    consumedBy: '`BizConfigService.settlementCostItems()` 的 `supplierTotal` 项',
  },

  // ------------------------------------------------------------ order 交易规则
  {
    key: 'order.max_quantity',
    group: 'order',
    label: '单次下单份数上限',
    type: 'int',
    impact: 'order',
    wiring: 'live',
    description: '单个订单可购买的份数上限，超限拒绝下单。',
    unit: '份',
    min: 1,
    max: 999,
    consumedBy: '`order.service` 下单校验 · `order-admin.service` 改单校验',
  },
  {
    key: 'order.cutoff_window_minutes',
    group: 'order',
    label: '截单前禁下单窗口',
    type: 'int',
    impact: 'order',
    wiring: 'live',
    description: '截单前 N 分钟内禁止下单，给运营留出汇总与备料时间。',
    unit: '分钟',
    min: 0,
    max: 720,
    consumedBy: '`meal.service` canOrder 判定 · `order.service` 下单校验',
  },
  {
    key: 'order.pay_timeout_minutes',
    group: 'order',
    label: '未支付订单有效期',
    type: 'int',
    impact: 'order',
    wiring: 'live',
    description:
      '下单后多少分钟内未支付则自动取消（T3）。⚠️ 该键**不在种子数据中**，' +
      '未设置时回落到代码常量（30 分钟）。',
    unit: '分钟',
    min: 5,
    max: 1440,
    fallbackValue: '30',
    consumedBy: '`order.service` 支付超时判定',
  },

  // ------------------------------------------------------------ building 楼宇与楼群
  {
    key: 'building.suspend_force_max_count',
    group: 'building',
    label: '单人可强制停用的未完结订单上限',
    type: 'int',
    impact: 'master',
    wiring: 'live',
    description:
      '未完结订单数不超过此值时，运营可填原因强制停用；超过则必须走高危操作审批（两级 approve→execute）。',
    unit: '笔',
    min: 0,
    max: 1000,
    fallbackValue: '20',
    consumedBy: '`BuildingAdminService.assertBuildingSuspendable()` / `assertGroupSuspendable()`',
  },
  {
    key: 'building.suspend_reason_min_length',
    group: 'building',
    label: '强制停用原因最少字数',
    // ⚠️ ConfigWiring 只有 'live' | 'unwired' | 'policy' 三档（见本文件 :57），没有 'none'。
    //    本键的真实状态是「口径记录」，必须照既有的 unwired 键用 'unwired' + unwiredReason。
    type: 'int',
    impact: 'master',
    wiring: 'unwired',
    description:
      '强制停用时必须填写的原因字数下限。用于事后追溯「谁、为什么在有几笔单未完结时停了这栋楼」。' +
      '⚠️ **当前实现固定为 10 字**（写在 `UpdateBuildingDto` / `UpdateBuildingGroupDto` 的 ' +
      '`@MinLength(10)` 装饰器上，编译期常量），**本键仅记录口径，修改本键不会生效**。',
    unit: '字',
    min: 0,
    max: 200,
    fallbackValue: '10',
    unwiredReason:
      '字数下限由 DTO 装饰器 `@MinLength(10)` 在编译期固定，运行时不读 `ab_config`。' +
      '要让它真可配，得绕开 ValidationPipe 自造一份运行时校验 —— 那是第二份校验逻辑，本批不做。',
    consumedBy: '`UpdateBuildingDto` / `UpdateBuildingGroupDto` 的 `@MinLength`（DTO 侧静态校验）',
  },

  // ------------------------------------------------------------ service 客服入口
  {
    key: 'service.wechat_id',
    group: 'service',
    label: '客服微信号',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description:
      '⚠️ 种子内为**演示占位值**（`abox_service`），上线前必须替换为真实客服号。' +
      '用户端「联系客服」页的唯一来源。',
    maxLength: 64,
    consumedBy: '`BizConfigService.supportContact()` → U17 客服页',
  },
  {
    key: 'service.wechat_qrcode',
    group: 'service',
    label: '客服二维码图片地址',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description: '留空则端上隐藏二维码区域（不显示占位图）。',
    maxLength: 512,
    consumedBy: '`BizConfigService.supportContact()` → U17 客服页',
  },
  {
    key: 'service.phone',
    group: 'service',
    label: '客服电话',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description: '可留空（留空则端上不显示电话入口）。',
    maxLength: 32,
    consumedBy: '`BizConfigService.supportContact()` → U17 客服页',
  },
  {
    key: 'service.hours',
    group: 'service',
    label: '客服服务时间',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description: '展示给用户的服务时段文案。',
    maxLength: 64,
    consumedBy: '`BizConfigService.supportContact()` → U17 客服页',
  },
  {
    key: 'service.tips',
    group: 'service',
    label: '客服页提示文案',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description:
      '客服页的引导话术（端上不自造文案，一律从此处下发）。' +
      '⚠️ **三档模式共用同一份文案** ⇒ 不得写「添加客服微信 / 备注姓名」这类' +
      '只对 `none` 档成立的措辞，否则在 `wechat_kf` 档下等于教用户做一个页面上不存在的动作。' +
      '改完 `service.cs_mode` 请回来复查本项（2026-11-25 生产库曾因此错配 43 天）。',
    maxLength: 512,
    consumedBy: '`BizConfigService.supportContact()` → U17 客服页',
  },
  {
    key: 'service.cs_mode',
    group: 'service',
    label: '在线客服接入模式',
    type: 'enum',
    impact: 'service',
    wiring: 'live',
    description:
      '⭐ **端上以本键为准**，另两个客服键（`cs_corpid` / `cs_url`）**只有本键为 `wechat_kf` 时才下发** —— ' +
      '避免「填了企业 ID 但模式没切」这种配一半的状态出现在用户面前。\n\n' +
      '三档是**降级关系**：`wechat_kf`（微信客服，同事在**企业微信**里接，提醒可靠）' +
      ' > `contact`（小程序原生客服消息，提醒**不可靠**，同事须盯「客服小助手」）' +
      ' > `none`（复制微信号人工加好友，**兜底档，缺省**）。\n\n' +
      '⚠️ 切到 `wechat_kf` 前必须先在企微开通微信客服、完成企业验证，并在小程序后台' +
      '绑定**与小程序主体一致**的企业 ID，否则用户会点到一个唤不起会话的按钮。',
    options: [
      { value: 'none', label: '复制微信号（兜底 · 缺省）' },
      { value: 'contact', label: '小程序原生客服消息（提醒不可靠）' },
      { value: 'wechat_kf', label: '微信客服 · 企业微信承接（推荐）' },
    ],
    fallbackValue: 'none',
    consumedBy: '`BizConfigService.supportContact()` → U17 客服页主按钮分流',
  },
  {
    key: 'service.cs_corpid',
    group: 'service',
    label: '微信客服 · 企业 ID',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description:
      '企微「我的企业」页底部复制。⚠️ 必须与小程序主体**同属北京巡礼之年科技有限公司**，否则绑定失败。\n\n' +
      '⚠️ 仅 `cs_mode=wechat_kf` 时生效并被下发；其余模式下即便填了，端上收到的也是 `null`。',
    maxLength: 64,
    consumedBy:
      '`BizConfigService.supportContact()` → 端上 `wx.openCustomerServiceChat({ corpId })`',
  },
  {
    key: 'service.cs_url',
    group: 'service',
    label: '微信客服 · 客服链接',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description:
      '企微「微信客服 › 在微信内其他场景接入」里复制的链接。\n\n' +
      '⚠️ 仅 `cs_mode=wechat_kf` 时生效并被下发。',
    maxLength: 512,
    consumedBy:
      '`BizConfigService.supportContact()` → 端上 `wx.openCustomerServiceChat({ extInfo: { url } })`' +
      '（⚠️ url 只能放在 `extInfo` 里，放顶层会被判 `invalid param: url`）',
  },

  // ------------------------------------------------------------ timeline 业务时刻
  // ⭐ 缺陷 #49（2026-09-17 接线）：这 5 个键过去是 `unwired`（配了没人读），
  //    现已接入 `order-timeline.ts` 的生效时间轴 —— 改动会同时影响下单窗口与跑批 cron。
  //    ⚠️ `consumedBy` 一律指向 `currentTimeline()`：它是「生效值」的唯一读法，
  //       不要写 `DEFAULT_TIMELINE`（那是出厂值，不是正在生效的值）。
  {
    key: 'set_meal.publish_time',
    group: 'timeline',
    label: '开团时间（T-1）',
    type: 'time',
    impact: 'master',
    wiring: 'live',
    description:
      'T-1 14:00 开放**次日**预订 —— 用户可下单窗口的**起点**。' +
      '⚠️ 改晚会压缩下单时间；改早不影响已生成的套餐（开团动作由 `meal-publish` 跑批触发）。',
    unit: 'HH:mm',
    consumedBy:
      '`currentTimeline().publish` → `publishAtOf()`（下单窗口起点 / U1 开团倒计时）· `meal-publish` 任务跑批时刻',
  },
  {
    key: 'set_meal.cutoff_time',
    group: 'timeline',
    label: '截单时间（T-1）',
    type: 'time',
    impact: 'master',
    wiring: 'live',
    description:
      'T-1 24:00 截单 —— 口径上等价于 **T 日 00:00**（硬闸：过了就不再收单）。' +
      '⭐ 本键**接受 `24:00`** 这种写法（表示「次日零点」），这正是截单口径的原生表达。' +
      '（历史上本键曾被写成 `23:59` 作为近似的替代 —— 那会让「配置页显示的截单时刻」' +
      '与「实际截单时刻」相差 1 分钟，是数据模型缺 `24:00` 这个值导致的长期偏差，见缺陷 #49。）',
    unit: 'HH:mm',
    consumedBy:
      '`currentTimeline().cutoff` → `cutoffAtOf()`（下单窗口终点 / `isAfterCutoff` 硬闸 / 截单倒计时）· `cutoff` 任务跑批时刻',
  },
  {
    key: 'set_meal.delivery_arrival_time',
    group: 'timeline',
    label: '送达时间（T 日）',
    type: 'time',
    impact: 'master',
    wiring: 'live',
    // ⚠️ 本文件**自身**的纪律（见文件头）：「任何『时刻』都只允许在 order-timeline.ts 声明一次；
    //    在别处再写一遍数字 ＝ 重新制造 #49」。本行原先写死 `11:30`，正是这条纪律的**自我违反** ——
    //    收口方式不是「再派生一次」，而是**描述里不再复述具体时刻**：具体值由上方「生效值」输入框给出。
    description:
      'T 日送达办公楼 —— 送货单 `expectedAt` 与团长端「取餐时间」的基准（具体时刻见上方生效值）。',
    unit: 'HH:mm',
    consumedBy:
      '`currentTimeline().arrival` → `arrivalAtOf()`（`ab_delivery_record.expected_at` · 团长工作台取餐时刻）',
  },
  {
    key: 'commission.auto_confirm_time',
    group: 'timeline',
    label: '自动确认收货（T 日）',
    type: 'time',
    impact: 'commission',
    wiring: 'live',
    description:
      'T 日 14:00 对**已送达**的订单自动确认收货，并生成 `pending` 佣金（次日入账）。' +
      '⚠️ 改晚会推迟团长看到收益的时间；不影响已确认的订单。',
    unit: 'HH:mm',
    consumedBy:
      '`currentTimeline().autoConfirm` → `autoConfirmAtOf()`（确认时刻判定）· `auto-confirm` 任务跑批时刻',
  },
  {
    key: 'commission.settle_hour',
    group: 'timeline',
    label: '佣金结算时点（T+1）',
    type: 'time',
    impact: 'commission',
    wiring: 'live',
    description: 'T+1 02:00 把 T 日确认产生的 `pending` 佣金置为 `settled`（入团长余额）。',
    unit: 'HH:mm',
    consumedBy: '`currentTimeline().commissionSettle` → `commission-settle` 任务跑批时刻',
  },

  // ------------------------------------------------------------ master 未接线（如实标注）
  // ⚠️ 以下 5 项里，4 项为「未接线」（改了不生效）、1 项为「策略标识」。
  //    未接线 = 改了不生效。保留展示 + 只读 + 注明原因，见本文件头部说明。
  {
    key: 'supplier.settle_cycle',
    group: 'master',
    label: '供应商结算周期',
    type: 'enum',
    impact: 'master',
    wiring: 'unwired',
    description:
      '口径记录：供应商应付**日结**（C11）。⚠️ 与「几点跑批」无关 —— 跑批时刻见 `timeline` 分组。',
    options: [{ value: 'daily', label: '日结（T+1）' }],
    unwiredReason:
      '应付单的结算周期固定为**日结**（C11 已裁定，无可选项），实际由 `supplier-share` 服务的业务逻辑承担，本键不参与。',
    consumedBy: '无 —— 日结是已裁定的唯一口径，无第二个取值可配',
  },
  {
    key: 'distribution_center.default_count',
    group: 'master',
    label: '集散中心默认数量',
    type: 'int',
    impact: 'master',
    wiring: 'unwired',
    description:
      '口径记录：早期按固定数量建集散中心，后改为 `ab_distribution_center` 表驱动（C4）。',
    unwiredReason: '集散中心已改为表驱动（C4），本键是表驱动之前的遗留计数。',
    consumedBy: '无 —— 已由 `ab_distribution_center` 表取代',
  },
  {
    key: 'distribution_center.rice_fee',
    group: 'master',
    label: '米饭成本',
    type: 'money',
    impact: 'master',
    wiring: 'unwired',
    description: '口径记录：米饭成本默认并入供应商供价。',
    unwiredReason: 'C9 口径修订后，米饭成本并入供应商逐菜协商供价，不再单列。',
    consumedBy: '无 —— 已并入供应商供价',
  },
  {
    key: 'distribution_center.pack_fee',
    group: 'master',
    label: '打包费（集散）',
    type: 'money',
    impact: 'master',
    wiring: 'unwired',
    description: '口径记录：早期由集散中心收取打包费。',
    unwiredReason:
      '自营口径下打包由 ABox 自行承担 → 改由 `settlement.packing_labor_fee` 统计，本键作废。',
    consumedBy: '无 —— 语义已迁移到 `settlement.packing_labor_fee`',
  },
  {
    key: 'settlement.gross_profit_policy',
    group: 'master',
    label: '毛利计算口径',
    type: 'policy',
    impact: 'master',
    wiring: 'policy',
    description:
      '策略标识（非数值）：`residual` = 经营毛利为**结果值** ' +
      '（售价 − 成本合计 − 佣金），不预设固定毛利。',
    consumedBy: '仅作口径记录 —— 计算逻辑落在 `shared-utils/src/biz.ts` 的 `calcSettlement()`',
  },

  // ------------------------------------------------------------ catalog 在售品类
  {
    key: 'catalog.activeKinds',
    group: 'catalog',
    label: '启用套餐品类',
    type: 'text',
    impact: 'master',
    wiring: 'live',
    description:
      '逗号分隔，可选值 `fmcg`（预包装快消品）/ `meal`（饭类套餐）。' +
      '缺省 `fmcg` = 当前只跑快消品；填 `fmcg,meal` = 中午盒饭 + 下午快消品两档都开放。' +
      '⚠️ 未知值会被忽略；整项留空或全写错时回落 `fmcg`（不 fail-open 放出未开放的盒饭档）。',
    maxLength: 64,
    fallbackValue: 'fmcg',
    consumedBy:
      '`WecomChatService.buildLaunchDraft()` 组候选集 + `revalidateLaunchDraft()` 实时复核；' +
      '后台「AI 模板草稿」页的 UI 缺省值同口径（不构成业务闸门）',
  },

  // ------------------------------------------------------------ compliance 124 号令合规公示
  {
    key: 'compliance.subjectName',
    group: 'compliance',
    label: '经营主体名称',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description:
      '124 号令公示块中的「经营主体」。缺省兜底为「北京巡礼之年科技有限公司」，运营须核对此处与营业执照一致。',
    maxLength: 128,
    fallbackValue: '北京巡礼之年科技有限公司',
    consumedBy: '`AiCsService.getComplianceBlock()` → GET /api/v1/ai-cs/compliance/124 公示块',
  },
  {
    key: 'compliance.businessAddress',
    group: 'compliance',
    label: '经营场所地址',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description:
      '124 号令第二十条 / 总局 2021 年第 40 号公告：网络销售预包装食品须在主页面显著位置公示「经营者名称、经营场所地址、备案编号」。此处填营业执照「住所」逐字原文，缺省为空占位，上线前必须补全。',
    maxLength: 256,
    consumedBy: '`AiCsService.getComplianceBlock()` → GET /api/v1/ai-cs/compliance/124 公示块',
  },
  {
    key: 'compliance.filingNo',
    group: 'compliance',
    label: '仅销售预包装食品备案编号',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description:
      '《食品安全法》备案编号。⚠️ 种子内为空占位，上线前必须填入真实备案编号（营业执照「仅销售预包装食品」备案）。',
    maxLength: 64,
    consumedBy: '`AiCsService.getComplianceBlock()` → GET /api/v1/ai-cs/compliance/124 公示块',
  },
  {
    key: 'compliance.creditCode',
    group: 'compliance',
    label: '统一社会信用代码',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description: '经营主体统一社会信用代码（18 位）。缺省为空占位，运营须补全。',
    maxLength: 32,
    consumedBy: '`AiCsService.getComplianceBlock()` → GET /api/v1/ai-cs/compliance/124 公示块',
  },
  {
    key: 'compliance.businessScope',
    group: 'compliance',
    label: '经营范围（含仅销售预包装食品）',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description:
      '营业执照经营范围，须含「仅销售预包装食品」。缺省兜底为「食品销售（仅销售预包装食品）」。',
    maxLength: 256,
    fallbackValue: '食品销售（仅销售预包装食品）',
    consumedBy: '`AiCsService.getComplianceBlock()` → GET /api/v1/ai-cs/compliance/124 公示块',
  },
  {
    key: 'compliance.filingDate',
    group: 'compliance',
    label: '备案日期',
    type: 'text',
    impact: 'service',
    wiring: 'live',
    description: '仅销售预包装食品备案完成日期（YYYY-MM-DD）。缺省为空占位，运营须补全。',
    maxLength: 10,
    consumedBy: '`AiCsService.getComplianceBlock()` → GET /api/v1/ai-cs/compliance/124 公示块',
  },
];

/** key → spec 索引（O(1) 查表，D58 白名单校验用） */
export const CONFIG_SPEC_MAP: Map<string, ConfigSpec> = new Map(
  CONFIG_SPECS.map((s) => [s.key, s]),
);

/** 分组标签 */
export const CONFIG_GROUP_LABEL: Record<string, string> = Object.fromEntries(
  CONFIG_GROUPS.map((g) => [g.group, g.label]),
);

/**
 * 是否可写
 *
 * ⚠️ **只有 `live` 可直接写**：`unwired` 写进去也不会生效（给运营假承诺），
 *    `policy` 存的是策略名（写个金额进去就把口径记录污染了）。
 */
export function isEditable(spec: ConfigSpec): boolean {
  return spec.wiring === 'live';
}

/** 该键是否属于「成本项 + 0 视为未登记」 */
export function isZeroMeansUnregistered(spec: ConfigSpec): boolean {
  return spec.zeroMeansUnregistered === true;
}

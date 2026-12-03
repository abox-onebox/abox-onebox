/**
 * 首页 / 套餐契约（U1 / U2 / U3 · 《接口规范 v1.0》§3.1）
 */

/** 套餐内一道菜的展示视图（严禁包含供价 / 分账 / 供应商状态 —— C8） */
export interface MealItemView {
  name: string;
  /** 档位：1 主件 / 2 辅品 / 3 素品 / 4 附品 / 5 随附 */
  slot: number;
  category: string | null;
  imageUrl: string | null;
  /**
   * 菜品公开展示文案（端上弹窗「关于这道菜」段）
   *
   * ⚠️ 可选展示字段，**与 C8 不冲突**：它不是供价 / 分账 / 供应商状态，
   *   只是面向用户的菜品介绍（主料 / 分量等）。后端未下发时为 `null`，
   *   端上优雅降级为「由 {supplierName} 供应」的中性说明，不报错。
   */
  description: string | null;
  supplierName: string | null;
  /**
   * 出品方 id（`ab_supplier.id`）
   *
   * ⭐ 存在的唯一理由：让端上「来自：X」这一行**可点**，跳溯源页并定位到这家。
   * 「定位」按 id 而不按 `supplierName` —— `ab_supplier.name` **没有唯一约束**
   * （同名两家是合法数据），按名字定位会跳错家。
   *
   * ⚠️ 与 C8 不冲突：id 是**内部主键**，既不是合作状态、也不是供价 / 分账。
   *    但它确实是「可枚举的供应商编号」—— 故本字段只在**已能看见该供应商展示名**
   *    的接口里出现（U1 商品行 / U5 溯源卡），不下发到任何无名场景。
   */
  supplierId: number;
  /**
   * 预包装食品标签逐品具体值（GB 7718 核心项，124 号令第二十条「销售页展示标签」）。
   *
   * ⚠️ 可选增强字段：**有值才展示、无值整段隐藏**。`fmcg`（独立预包装单品）由运营登记，
   *    `meal`（现做菜）恒 null —— 将来开盒饭不用改端上代码。
   * ⚠️ 与 C8 不冲突：标签是面向消费者的法定公开信息，不是供价 / 分账 / 合作状态。
   */
  labelInfo?: Record<string, string> | null;
}

/**
 * 团长归属的**来源**（U1 出参 `leader.source`）
 *
 * ⚠️ 2026-11-29 收窄：原有两个值，`building_default`（未绑定 → 自动挂靠本楼
 *    「id 最小」的在职团长）**已永久废止**。它造成的真实故障：合作伙伴没绑定时下单，
 *    订单被静默记给种子假团长 #1，真团长在「本楼订单」里查不到，佣金记给一个提不了现的人。
 *    「某栋楼里 id 最小」在任何业务口径下都不是「这单该归谁」。
 *
 * 现在的规则：**归属只能由用户自己决定**（扫邀请码，或首页选团长），
 *    未绑定就是 `leader === null`，不猜、不兜底、不拦下单。
 *    只保留一个值是为了让端上不必区分两种来源，也防止旧值被重新写回。
 */
export type HomeLeaderSource = 'bound';

/** 跟随团长信息（U1 出参 `leader`；**为 null 表示用户还没选团长**） */
export interface HomeLeaderInfo {
  id: number;
  name: string | null;
  building: string | null;
  /**
   * 团长所在楼层（如 `12F`；档案未填为 `null`）
   *
   * ⚠️ 2026-12-03 订正：本字段原注释写作「取餐点」，但服务端**一直**是硬编码 `null`
   *    （既不是取餐点也不是楼层），于是候选列表里显示「12F」、用户选完后首页这一栏
   *    却是空的 —— 同一份数据两个样子。现在它与 `HomeLeaderBrief.floor` **同源**
   *    （都取 `ab_team_leader.floor`，空白串归一成 `null`），用途也只有一个：
   *    **让用户认出自己跟的是谁**。它不是取餐点，取餐点在配送单上。
   */
  floor: string | null;
  /** 归属来源（当前恒为 `bound`，见 `HomeLeaderSource`） */
  source: HomeLeaderSource;
}

/**
 * 本楼可选的团长（U1 出参 `leaders[]`）
 *
 * 首页「选择团长」弹层的候选池：**只含该用户所在楼、在职**的团长。
 * 端上不自己拼这个列表 —— 那会让「谁能被选」出现第二份判据，
 * 而服务端 `PUT /me/leader` 用的是同一份口径（在职 + 同楼 + 非本人）。
 */
export interface HomeLeaderBrief {
  id: number;
  name: string | null;
  /** 团长等级（`junior` / `senior` / …），端上按需展示，可为 null */
  level: string | null;
  /**
   * 团长档案上的楼层（如 `12F`；未填时为 `null`）—— 2026-12-03 新增
   *
   * 为什么必须下发：熟人模型下用户**靠「同楼层」认人**（同一栋楼里几十个团长，
   * 头像/昵称都不认识，但「12F 的那个」一眼就知道是谁）。列表按楼层聚拢后，
   * 不给楼层文本就变成「一堆有序但看不出为什么有序的名字」。
   *
   * ⚠️ 楼层**不表达优先级**，也不用于任何业务判定（旧的「id 最小即默认团长」
   *    正是把展示顺序当业务规则的翻车现场）。端上只做展示分组。
   */
  floor: string | null;
}

/** U1 明日套餐 */
export interface HomeDailyResult {
  mealDate: string;
  /** 开团时刻 T-1 14:00（ISO +08:00） */
  publishAt: string;
  /** 截单时刻 T-1 24:00（ISO +08:00） */
  cutoffAt: string;
  /**
   * 送达时刻 `HH:mm`（服务端按**生效时间轴**派生下发，端上只展示、不自造）
   *
   * ⚠️ PR-02 收口（2026-09-21）：下单确认页「由团长统一取餐并分发」曾写死 `11:30`；
   * 与 `cutoffAt` 同源（`currentTimeline().arrival`），后台可改，故必须下发。
   */
  deliverAt: string;
  /** 服务端权威可下单判定（截单前 10 分钟即 false） */
  canOrder: boolean;
  /** 距截单秒数，纯展示用 */
  countdownSec: number;
  /** 不可下单原因文案（canOrder=true 时为 null） */
  reason: string | null;
  /** 套餐名 */
  setName: string | null;
  items: MealItemView[];
  /** 主食说明（统一供米） */
  rice: string | null;
  /** fmcg：饮品的品牌（供应商展示名）；meal 恒 null —— 端上按商品口径展示「来自：X」（2026-10-24 整改） */
  riceFrom: string | null;
  /** 套餐类型：meal 饭类 / fmcg 快消品（去餐化·2026-10-15）；端上据此切换图标与米饭行 */
  kind?: string | null;
  /** 单价（分）· 锁定 2580 */
  priceFen: number;
  /** 剩余可订份数（null = 不限量） */
  stockLeft: number | null;
  /**
   * 该用户在该出餐日**最近一单**的订单号（端上做「查看订单」跳转用）
   *
   * ⭐ 2026-10-03 口径变更：**一人一日可多单**（原「一人一日一单」不符合实情 ——
   *    办公室加订是常态，原实现逼用户先取消再重下，等于把已成交的订单退掉再赌一次）。
   *    故本字段**不再承担「防重复」职责**，只保留「跳到最近一单」这一个用途；
   *    是否已有订单、已订多少，一律看下面两个聚合字段。
   *
   * ⚠️ 幂等**不靠本字段**：同一 `Idempotency-Key` 只产生一单由 M1 的幂等机制保证，
   *    与「同日能否多单」是两个独立问题，放开多单不会引入重复扣款。
   */
  existingOrderNo: string | null;
  /** 该用户在该出餐日的**未取消订单数**（0 = 尚未下单） */
  existingOrderCount: number;
  /** 该用户在该出餐日**已订总份数**（各未取消订单份数之和） */
  existingQuantity: number;
  /** 用户当前跟随的团长；`null` = 还没选（此时下单不会计佣，订单进本楼「未归属」池） */
  leader: HomeLeaderInfo | null;
  /**
   * 本楼在职团长全量（首页「选择团长」弹层的候选池）
   *
   * ⚠️ 与 `leader` 的关系：`leader` 是「选中的那个」，本字段是「能选的都有谁」。
   *    用户没选楼或楼里无团长时为 `[]`；此时端上不展示选择入口。
   */
  leaders: HomeLeaderBrief[];
  /**
   * **当前登录人本人**是不是在职团长（`ab_team_leader` 存在且 `status = ACTIVE`）
   * —— 2026-12-03 新增，**服务端每次实时算**。
   *
   * ## 为什么必须有它（缺了就有真实体验倒退）
   *
   * 2026-12-03 起下单强制二选一，而团长**不能跟随自己**（`checkFollowTarget` 的
   * `self` 禁令），所以他本人的 `leader` 永远是 `null`。端上若只按
   * 「`leader === null` ⇒ 你还没选团长」渲染引导卡，**自团长每下一次单就被劝一次
   * 「去选团长」**，而他点提交其实是能成功的（自购例外放行）—— 这正是要消灭的错。
   *
   * 端上判据：**`leader` 为空 且 `isActiveLeader !== true`** 才显示引导卡。
   *
   * ## 为什么不能拿端上的本地 `isLeader` 当凭据
   *
   * 端上那个值只在**登录那一刻**由 JWT 派生（`App.vue` 有明确注释），而 access token
   * 有效期 7 天 —— 这期间团长可能被后台停职。拿旧快照渲染「你可以自购下单」，
   * 用户点提交必被 `30026` 拦，且端上给不出解释。故本字段**必须由服务端实时算**，
   * 端上不得用它替代 `daily.isActiveLeader`。
   *
   * ⚠️ 语义只有「本人是**在职**团长」这一件事：不含「服务哪栋楼」「有没有团员」
   *   「能不能收款」。跨楼的历史绑定不影响本字段（它是身份，不是归属）。
   */
  isActiveLeader: boolean;
  /**
   * **本人作为团长是否已解锁「自购返点」** —— 2026-12-03 新增。
   *
   * ⚠️ 这是**只读探测结果**，**不是权限判据**：它只回答「他的自购单现在计不计佣」，
   * 不授予任何操作权限（能不能下单仍看 `canOrder` / 30026，能不能进团长端看 `LeaderGuard`）。
   *
   * 语义 = **在职团长 且 已服务过他人**。为 `true` 只有两个来源：
   *   ① `ab_team_leader.self_unlocked_at` 已有值（他过去某次计佣时已落标记，**永久**）；
   *   ② 标记为空，但服务端**现算**命中「名下存在一笔他人下的、已过截单的订单」
   *      （`selfUnlockProbeWhere`，与计佣处同一个函数）。**现算不落库** ——
   *      `self_unlocked_at` 的唯一写点是计佣时的 `ensureSelfUnlocked`。
   * **非团长恒 `false`**；**停职团长也恒 `false`**（返点随停职失效，与计佣口径一致）。
   *
   * ## 为什么必须下发（否则团长会以为公司扣了他的钱）
   *
   * 解锁前后，他本人的自购单结论**完全不同**，端上要在同一张自购说明卡上讲清两件事：
   *   ① **未解锁**：这单不产生佣金；
   *   ② **已解锁**：这单计佣 X%，但**不计入晋级进度**（`monthOrdersOf` 只数服务他人的份数）。
   *
   * 第 ② 句是关键：自购返点上线后，团长会看到「我下了单、钱到账了，可月单进度没涨」。
   * 没有这句解释，他只会得出「系统算错了」或「有人动了我的账」——
   * 这是「两个真相」的**体验版**：数据全对，但用户看到的是两个互相矛盾的结论。
   *
   * ## 端上兜底方向：`undefined` ⇒ 按 `false` 处理
   *
   * 判 `isActiveLeader === true && selfUnlocked === true`。旧客户端 / 灰度期间读到
   * `undefined` 时走「未解锁」分支（旧文案「本单不产生佣金」）。
   * ⚠️ 方向是**宁可少说好消息，不许承诺没到账的钱**：少说一句「能拿返点」最多是体验不足，
   * 说错一句「会正常计佣金」就是让用户拿着页面来找你对账。
   */
  selfUnlocked: boolean;
}

/** U2 历史套餐归档项 */
export interface HomeHistoryItem {
  mealDate: string;
  setName: string | null;
  itemNames: string[];
  priceFen: number;
  ordersCount: number;
}

/** U3 团长邀请落地（免登录） */
export interface LeaderInviteLanding {
  leaderCode: string;
  /**
   * 团员 id（无效邀请码为 null）
   *
   * ⭐ 2026-12-01 新增：邀请入口从落地页改到**首页**后，首页需要判断
   * 「用户是不是已经在跟这位团长」——否则同一张卡片点第二次、团长点自己发的卡片，
   * 都会再弹一次「XX 邀请你一起订」。
   *
   * ⚠️ 端上**不要**从 `leaderCode` 反解 id（`LDR` + 4 位的规则只在服务端有一份）。
   */
  leaderId: number | null;
  leaderName: string;
  building: string | null;
  floor: string | null;
  slogan: string;
  /** 邀请码是否有效（无效时端上降级为普通首页） */
  valid: boolean;
  /**
   * 送达时刻 `HH:mm`（服务端按**生效时间轴**派生下发）
   *
   * ⚠️ PR-02 收口（2026-09-21）：落地页「明天 11:30 由团长统一取餐分发」曾写死；
   * 落地页是**免登录**页，无法借其它接口取到该值，故随本响应一并下发。
   */
  deliverAt: string;
}

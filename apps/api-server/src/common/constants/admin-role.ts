/**
 * 后台角色与菜单矩阵（A2 登录出参 `account.menus[]` 的单一事实来源）
 *
 * ## 一期口径（2026-09-15 裁定）
 * **不建 `ab_admin_role` 表**：角色 → 菜单映射内置在本文件，`ab_admin_user.role`
 * 枚举驱动。理由：一期后台账号数 < 10，角色集合由代码定义（D54 只读矩阵 + D55
 * 落到「改账号角色」即 D53），引入表驱动纯属过度设计；等出现「运营自定义角色」
 * 诉求再迁表，届时本文件降级为默认种子。
 *
 * ## menu key = 前端路由 path
 * 前端 `ADMIN_NAV` / `SUPPLIER_NAV` 每项的 `path` 即 menu key，前端按
 * `menus.includes('*') || menus.includes(item.path)` 过滤侧边栏。
 * **改路由 path 必须同步改本文件**，否则该菜单对所有人消失（前端会静默过滤掉）。
 *
 * ## 权限边界（M3 验收标准 1）
 * 菜单过滤只是**视觉**，真正的越权拦截在服务端：
 *   · `JwtAuthGuard` —— `/admin/*` 与 `/supplier/*` 只收 `typ='admin'`
 *   · `AdminGuard` + `@Roles()` —— 角色白名单
 * 前端同时用 `route.meta.roles` 做二次路由守卫（体验层，不是安全边界）。
 */

/** 全量通配（super_admin 专用） */
export const MENU_WILDCARD = '*';

/** 运营侧菜单 key（与 admin-web `ADMIN_NAV` 的 path 逐项一致） */
export const ADMIN_MENU_KEYS = [
  '/dashboard',
  '/meal/matrix',
  '/meal/edit',
  '/meal/template',
  // 开团草稿（#1 自动开团闭环 · 批 4）：AI 出草稿 + 人一键确认。
  // ⚠️ 与 `ADMIN_NAV` 必须成对出现，否则表现为「授权了但侧边栏没有」（nav:consistency 会拦）。
  //   `operator` 会被下面那条「非 /system/ 全部可见」的派生规则带进来 —— 这是**故意**的：
  //   看草稿无害，真执行由控制器 `@Roles('super_admin','admin')` 拦。
  '/meal/launch-draft',
  // AI 模板草稿（#A 供给侧建模板）：AI 出草稿 + 人确认入库（写库由控制器 @Roles 限负责人）。
  // 与 ADMIN_NAV 成对出现，否则侧边栏不显示（nav:consistency 会拦）。
  '/meal/template-draft',
  '/order/list',
  '/order/detail',
  // M5-1：配送单管理（D61/D62）—— 跑批对已存在的配送单**不覆盖**（保护人工录入的
  //   司机 / 车牌），份数因此被冻住；本页是唯一能改它的地方。属运营日常作业
  //   （要打电话叫车、要填司机车牌），故 `operator` 也必须可用。
  '/order/delivery',
  '/leader/list',
  '/leader/apply',
  // 团长处置卡（#N 安全版）：与前端 ADMIN_NAV 成对，否则侧边栏不显示（nav:consistency 会拦）。
  // 本 key 落在非 /system/ 命名空间 ⇒ operator 可见可看卡；真处置由 confirm 方法级 @Roles 拦。
  '/leader/taskcard',
  // 招募任务卡（#G 安全版）：与前端 ADMIN_NAV 成对，否则侧边栏不显示（nav:consistency 会拦）。
  '/recruit/taskcard-draft',
  // P0-3（2026-10-08 全面复查修复）：团长详情下钻页。路由在（`admin-web/router/routes.ts:67`）、
  //   页面在（`views/leader/detail.vue`）、三处入口也在（`leader/list.vue:583`「详情」、
  //   `leader/apply.vue:265` 流水钻取、`leader/detail.vue:342` 本页自跳转），
  //   但此前**从未登记进授权清单** ⇒ 除 `super_admin`（拿 `'*'` 通配）外的所有角色
  //   （admin / operator / finance）点「详情」都会被 `permission.ts` 的 `canAccess`
  //   判否、被 `guards.ts` 拦到 `/403?from=`。
  //   ⚠️ 服务端 `@Roles`（`leader-admin.controller.ts:36`）本来就放行 operator ——
  //      典型的「接口放行、入口拦死」，与 M5-15 处置的那类同族。
  //   ⚠️ **只登记在这里，不进 `ADMIN_NAV`**：它是带 `?id=` 的下钻页，加进 NAV 会变成
  //      侧边栏里点进去必然缺参的顶级菜单 —— 那是「用一个可见性缺陷换掉一个不可达缺陷」。
  //      「授权有、导航无」这条由 `check-nav-consistency.mjs` 的 drilldown 豁免兜住。
  '/leader/detail',
  // C 端用户（`ab_user`）· 调 `/admin/users`。
  //   ⚠️ **不要与 `/system/admin-user` 混淆**：后者管后台运营账号（`ab_admin_user`）。
  //   ⚠️ 本 key 落在非 `/system/` 命名空间下，故 `operator`（客服）**可见** ——
  //     代绑楼栋、拉黑恶意用户是客服的日常，不给入口就没人干得了。
  '/user/list',
  // 用户召回（#M 主动唤醒）：与前端 ADMIN_NAV 成对，否则侧边栏不显示（nav:consistency 会拦）。
  // 本 key 落在非 /system/ 命名空间 ⇒ operator 可见可试算；真发券由 confirm 方法级 @Roles 拦。
  '/user/recall-campaign',
  // 发券策略卡（#H 安全版）：与前端 ADMIN_NAV 成对。operator 可见可看清单；
  // 本页不真发券，确认端点方法级 @Roles 收紧到负责人。
  '/user/coupon-taskcard',
  // 社群排期卡（#P 安全版）：与前端 ADMIN_NAV 成对。operator 可见可看排期；
  // 本页不发消息不发券，确认端点方法级 @Roles 收紧到负责人。
  '/user/community-taskcard',
  '/building/overview',
  '/building/list',
  '/building/groups',
  '/building/leader-binding',
  '/building/delivery-map',
  // 供应商（平台端 P33 · M34）—— ⚠️ `/supplier/dishes` 与 `/supplier/edit` 是**商家端**
  // P23/P24/P26 的 key（与 `SUPPLIER_MENU_KEYS` 重叠，属脚手架遗留）；平台端的
  // 商品库与供应商表单另起 `/supplier/dish-library`、`/supplier/form`，避免两角色撞页。
  '/supplier/list',
  '/supplier/form',
  '/supplier/dish-library',
  '/supplier/distribution-center',
  '/supplier/takeout-links',
  '/supplier/edit',
  '/supplier/dishes',
  // 门店实拍照片墙（`store-photos`）—— 前端 `ADMIN_NAV` 早有入口、路由也早有，
  //   而本清单**从来没登记过** ⇒ 命中 `check-nav-consistency.mjs` 方向②
  //   （有入口没授权 ⇒ 对任何角色都不显示，super_admin 的 `*` 也救不了的死条目）。
  '/supplier/store-photos',
  // ⚠️⚠️ M5-15 修复（**方向②：有入口但没授权**）：`/supplier/packing-center`（P39 加工场所
  //    打包）自 M4-0 起就在前端 `ADMIN_NAV` 里有顶级入口、路由也在（`routes.ts:106`）、
  //    后端控制器也在（`PackingAdminController` @ `admin/packing-tasks`），
  //    **却从来没进过本清单** —— 于是该菜单项对**任何角色**都不显示
  //    （`ADMIN_NAV` 才是渲染源，super_admin 的 `*` 也救不了），谁点了都进不去。
  //    本文件 `:96` 的注释**早已把它写作菜单 key**（"菜单 key `/supplier/packing-center`"），
  //    即「注释是对的、数组是漏的」—— 这正是"两份表述必有一份会错"的第四次实例。
  //    `operator` 必须能看：控制器 `@Roles('super_admin','admin','operator')` 本来就有它，
  //    菜单矩阵与 API 白名单必须同向，否则会变成"能调但进不去"（或反之）的诡异状态。
  '/supplier/packing-center',
  '/finance/overview',
  '/finance/commission',
  '/finance/balance',
  '/finance/supplier-share',
  '/finance/refund',
  // M4-4：D45/D46 提现审批（L12 打开的资金链在后台的收口点）
  '/finance/withdrawal',
  '/finance/reconciliation',
  // M3-15：D44 发票管理（进项票台账 · 纯读派生视图）
  '/finance/invoices',
  // 代金券（2026-10-23 · 独立券系统）：券种定义 + 手动发券 + 发放记录。
  //   ⚠️ 必须与前端 `ADMIN_NAV` 同向，否则命中 `check-nav-consistency.mjs`
  //     方向①（授权了但侧边栏没入口）。控制器 `@Roles('super_admin','admin','operator')`。
  '/finance/coupon',
  '/stats/core-metrics',
  '/stats/building-rank',
  '/stats/dish-heat',
  '/stats/retention',
  // D77 页面停留（2026-10-30）：匿名埋点的读侧，与看板同类 —— 授权了就必须有入口
  '/stats/page-duration',
  // AI 台账（2026-11-04）：15 个 AI 节点的产出可回看/标记。
  //   `AiInsightAdminController` 是 `@Roles('super_admin','admin','operator')`，
  //   与前端 `ADMIN_NAV` 的「数据」组同向；operator 经派生规则（非 /system/）自动可见。
  //   ⚠️ 刻意**不给 finance / viewer**：台账含全平台经营分析结论（选品/发券/流失），
  //      比看板原始指标更进一步，窄角色不应看到「AI 建议怎么调整经营」。
  '/stats/ai-insight',
  // AI 报告中心（2026-11-17）：9 类报告批量生成 + 回看。页面可见性同台账（operator 经
  //   派生规则可见），但「生成」端点收紧到 super_admin/admin —— operator 只能看历史留档。
  '/stats/ai-report-center',
  // C 端智能客服预览（D · #44 · 2026-11-04）：只读预览消费者端可见的公示与问答，
  //   供运营核对文案。无写动作，与 `ADMIN_NAV` 的「数据」组同向；operator 经派生规则自动可见。
  '/stats/ai-cs',
  '/system/config',
  '/system/admin-user',
  '/system/role',
  '/system/operation-log',
  // 阶段 3 · 高危审批申请单（D 系新增）。落在 /system/ 命名空间下 ⇒ operator 经派生规则
  //   自动被挡在菜单外（只能提交、不能审批，符合最小权限）；真正的闸门是控制器的
  //   approve/execute/reject 的 `@Roles('super_admin','admin')`。菜单矩阵与 API 白名单同向。
  '/system/operation-request',
  // 阶段 3 · 高危审批**详情**（下钻页）—— 与 `/leader/detail`、`/order/detail`
  //   同 pattern：列表页「详情」按钮以**查询串**进入（`list.vue` 的 router.push），
  //   侧边栏不单列。本 key 只承担「授权 ⇒ 守卫放行」，入口侧由
  //   `scripts/check-nav-consistency.mjs` 的 drilldown 豁免解释。
  //   ⚠️ 2026-10-20 补登：原详情路由是 `:id` 路径参数且三处登记全无 —— 除
  //      super_admin（持有全量通配）外，任何角色点「详情」都被守卫拦到 /403。
  '/system/operation-request/detail',
  // 2026-11-21：导出任务取件页。落在 /system/ 下 ⇒ operator 由派生规则默认挡住，
  // 但导出是日常运营动作，故在 OPERATOR_EXTRA_MENUS 显式加回（与队列状态同 pattern）。
  '/system/download-center',
  '/system/message-template',
  // M5-12：跑批时刻表（D64 查看 / D65 手动补跑）。
  //   ⚠️ 菜单 key 与**服务端角色白名单**同源：`AdminController` 是
  //   `@Roles('super_admin','admin')`，而 `operator` 的菜单在本文件里由
  //   `ADMIN_MENU_KEYS.filter(k => !k.startsWith('/system/'))` 派生 ——
  //   故本 key 落在 `/system/` 命名空间下即**同时**把 `operator` 挡在菜单外。
  //   但这只是**视觉**：真正的闸门是控制器的 `@Roles`（补跑会改写历史数据，
  //   刻意不给 operator / finance / viewer）。
  '/system/schedule',
  // 队列状态（`/admin/queue`）—— 同 schedule，落在 `/system/` 命名空间下即被
  //   operator 的派生规则挡在菜单外，但 `QueueAdminController` 的 `@Roles` **含 operator**
  //   （运维要第一时间知道「退款任务在重试」）。菜单矩阵与 API 白名单必须同向，
  //   故在下方 `ROLE_MENUS.operator` 里显式加回（见 `OPERATOR_EXTRA_MENUS`）。
  '/system/queue',
  // W1 一键停售（`/admin/sales-pause`）—— 同 queue：落在 `/system/` 命名空间下
  //   会被 operator 的派生规则挡在菜单外，但 `SalesPauseController` 的类级
  //   `@Roles('super_admin','admin','operator')` **已放行读列表**
  //   （一线客服要能立刻回答用户「为什么订不了」）。
  //   ⚠️ 两个写端点（create / resume）方法级收窄到 `super_admin`/`admin`，
  //      故 operator 是**只读**：菜单可见、按钮不可见。
  '/system/sales-pause',
  // 知识助手禁止清单（P1-c）—— 控制器 `@Roles('super_admin','admin')` **不含 operator**
  //   （刻意：运营不该能自己解禁自己），故本 key 落在 `/system/` 下由派生规则挡住 operator
  //   正是想要的结果，**不要**加进 OPERATOR_EXTRA_MENUS。
  //   ⚠️ 2026-10-30 补登：三端点早就在、后台零页面（admin:coverage #41），
  //      授权矩阵里也没有本 key ⇒ 除 super_admin 外**谁都进不去**。
  '/system/op-blocklist',
  '/system/wecom-binding',
] as const;

/**
 * `operator` 在 `ADMIN_MENU_KEYS` 之外的**额外**可见菜单
 *
 * ⚠️ 为什么需要这个口子：`operator` 的菜单是
 *    `ADMIN_MENU_KEYS.filter(k => !k.startsWith('/system/'))` 派生的 ——
 *    一条规则同时表达「系统管理不给运营」与「`/system/` 下的一切都不给运营」。
 *    而 `/system/queue` 与 `/system/sales-pause` 是 `/system/` 下运营**该看**的页
 *    （两者控制器的类级 `@Roles` 都**含 operator**）。
 *    没有本数组就会出现「能调但进不去」—— 菜单矩阵与 API 白名单不同向，
 *    正是 `admin-role.ts` 头注反复警告的形态。
 *    ⚠️ 新增条目前先确认**服务端 `@Roles` 也放行了该角色**，只加菜单没用（反之亦然）。
 */
export const OPERATOR_EXTRA_MENUS = [
  '/system/queue',
  '/system/sales-pause',
  // 导出任务：运营日常要取件，控制器 @Roles 已放行 operator
  '/system/download-center',
] as const;

/**
 * 供应商侧菜单 key（与 `admin-web/src/constants/index.ts` 的 `SUPPLIER_NAV` 逐项一致 · P21–P26）
 *
 * ⚠️ M3-8 起 `P21/P22` 有了真实页面（`/supplier/workbench`、`/supplier/cook-confirm`），
 *    不再借用 `/dashboard`、`/order/list` 顶替。
 *    `/order/list`（订单中心）**已从供应商角色移除** —— 供应商不需要看全量订单；
 *    `/dashboard` 保留为登录后的兜底落点。
 *
 * ⚠️ **M4-0：`/supplier/packing`（S3 打包任务）已移除**（2026-09-16 自营口径）。
 *    打包闸门必须看到**所有**供应商的到位情况，一次查询天然含他方到货明细
 *    （违反 I1：不泄露他方经营数据）；且自营下加工场所属 ABox 自有，
 *    `ab_distribution_center.supplier_id` 已停用，原判据「本主体名下有没有启用中集散中心」
 *    本身也失效（端点会恒返回 `visible=false`，点进去是一片空白）。
 *    落点迁运营后台：`GET /admin/packing-tasks` · 菜单 key `/supplier/packing-center`。
 *    供应商端 `GET /supplier/packing-tasks` **整条路由删除**（→ 10004）。
 */
export const SUPPLIER_MENU_KEYS = [
  '/dashboard',
  '/supplier/workbench',
  '/supplier/cook-confirm',
  '/supplier/dishes',
  '/supplier/edit',
  // ⚠️ M3-9：原先借用的 `/finance/supplier-share` 是**后台财务页**（组件调
  // `/admin/supplier-shares`），供应商点进去只会拿 10003 —— 页面直接坏掉。
  // 供应商自己的结算页是 `/supplier/settlement`（调 `/supplier/settlement`）。
  '/supplier/settlement',
] as const;

/**
 * 现场员工端菜单 key（`/staff/*` 命名空间 · 2026-12-07 新增）
 *
 * ## 为什么要独立一个角色，而不是复用 `operator`
 *
 * `operator` 的菜单是「所有非 `/system/` 的菜单」—— 那是约 50 项，含财务全套
 * （团长余额 / 佣金结算 / 提现审批 / 退款 / 对账 / 发票）。把这个账号交给现场员工
 * 或合伙人的员工，等于连带交出公司账本与全部用户手机号。
 * 「只让他点货已到楼」必须是**结构**上的，不是「告诉他别点别的」。
 *
 * ## 为什么菜单 key 走 `/staff/` 前缀，而不是复用 `/order/delivery`
 *
 * 员工端是**独立布局**（底部 tab，无后台侧栏）。若复用后台 path，同一 path 会同时
 * 落在 `default-layout` 与 `staff-layout` 两棵树上，路由只能命中一个 ——
 * 表现为「员工端打开是后台页」或反之。前缀隔离后两套入口互不干扰。
 *
 * ⚠️ **服务端权限不靠本数组**：菜单只是视觉（见文件头注）。员工端接口在
 *    `modules/staff/staff-*.controller.ts` 上以 `@Roles('staff')` 独立声明，
 *    **不要把 `staff` 加进任何 `/admin/*` 控制器的 `@Roles`**（那等于把后台全量端点
 *    对员工令牌开放，菜单隐藏拦不住 curl）。
 *
 * ⚠️ 与前端 `constants/index.ts` 的 `STAFF_NAV` 必须逐项一致，
 *    否则命中 `scripts/check-nav-consistency.mjs`（授权了但侧栏没入口，或反之）。
 */
export const STAFF_MENU_KEYS = [
  // 今日交付：一楼群一卡 + 整宽「货已到楼，完成」
  '/staff/delivery',
] as const;

/** 角色 → 菜单 key */
export const ROLE_MENUS: Record<string, readonly string[]> = {
  super_admin: [MENU_WILDCARD],
  admin: ADMIN_MENU_KEYS,
  /**
   * 运营专员：不开放系统管理与角色权限
   *
   * ⚠️ 例外**逐条登记在 `OPERATOR_EXTRA_MENUS`**，本注释**刻意不列举**具体是哪几条
   *    （2026-11-21 起为 queue / sales-pause / download-center 三条）—— 列举过一次就漂移过
   *    一次：加了新条目时这里的「当前几条」就变成假话。⇒ 想知道有哪些例外，去看那个数组
   *    （唯一真源），e2e-m3 的 D52 断言也以它为期望值同源。
   */
  operator: [...ADMIN_MENU_KEYS.filter((k) => !k.startsWith('/system/')), ...OPERATOR_EXTRA_MENUS],
  /** 财务：财务 + 订单/套餐只读 + 看板，不碰团长与系统 */
  finance: [
    '/dashboard',
    '/finance/overview',
    '/finance/commission',
    '/finance/balance',
    '/finance/supplier-share',
    '/finance/refund',
    // M4-4：提现审批是**财务的日常动作**（每天导出清单 → 提交平台 → 登记回执），
    // 且 `FUND_ACTION_ROLES` 本就含 finance，故菜单必须给入口（授权了就必须有入口）。
    '/finance/withdrawal',
    '/finance/reconciliation',
    // M3-15：财务要催票 —— 发票管理是 finance 角色的核心日常工作（D44）
    '/finance/invoices',
    // 代金券：客服补偿券是财务侧动作，finance 必须有入口
    '/finance/coupon',
    '/order/list',
    '/order/detail',
    '/stats/core-metrics',
    '/stats/building-rank',
    '/stats/dish-heat',
    '/stats/retention',
    '/stats/page-duration',
    // 财务也要导出结算/退款清单（控制器 @Roles 含 finance）
    '/system/download-center',
  ],
  /** 只读观察者：仅看板 */
  viewer: [
    '/dashboard',
    '/stats/core-metrics',
    '/stats/building-rank',
    '/stats/dish-heat',
    '/stats/retention',
    '/stats/page-duration',
  ],
  /**
   * 现场员工：只有员工端（`/staff/*`），不含任何后台菜单
   *
   * 与 `supplier` 同构：都是一条独立的产品线，不是后台的窄化版本。
   * 差异在于 `supplier` 走 `SUPPLIER_NAV`（他自己的经营数据），
   * `staff` 走 `STAFF_NAV`（我方的现场作业：交付 / 出餐 / 异常）。
   *
   * ⚠️ 刻意**不**混入 `ADMIN_MENU_KEYS`，否则 `super_admin` / `admin` 的侧栏里
   *    会多出一套员工端入口，与 `/order/delivery` 重复且语义含混。
   */
  staff: [...STAFF_MENU_KEYS],
  /** 供应商：仅自己的 P21–P26 */
  supplier: SUPPLIER_MENU_KEYS,
};

/** 角色中文名（后台展示 / 操作日志） */
export const ROLE_LABEL: Record<string, string> = {
  super_admin: '超级管理员',
  admin: '管理员',
  operator: '运营专员',
  finance: '财务',
  viewer: '只读观察者',
  staff: '现场员工',
  supplier: '供应商',
};

/** 全部合法角色（D52/D53 入参白名单；与 ab_admin_user.role 注释一致） */
export const ADMIN_ROLES = Object.keys(ROLE_MENUS);

/**
 * 取某角色的菜单；未知角色返回**空数组**（fail-closed：宁可侧边栏为空，
 * 也不能因为拼错角色名而放行全量菜单）。
 */
export function menusOf(role: string): string[] {
  return [...(ROLE_MENUS[role] ?? [])];
}

/**
 * 令牌吊销标记键（改角色 / 停用账号 / 重置密码时写入，值为毫秒时间戳）
 *
 * ⚠️ 为什么需要它：JWT 无状态，后台 access 有效期 12h。若改角色或停用账号后
 *    旧令牌仍能用到自然过期，就是长达 12 小时的特权滞留窗口 ——
 *    `AdminGuard` 比对「令牌 iat < 吊销时刻」即要求重新登录，把窗口压到 0。
 *    代价：非「立即生效」的角色调整每次都不必踢人（未写标记则完全不查）。
 */
export const adminRevokeKey = (adminUserId: number): string => `admin:revoked:${adminUserId}`;

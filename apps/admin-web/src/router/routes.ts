import type { RouteRecordRaw } from 'vue-router';

export const routes: RouteRecordRaw[] = [
  {
    path: '/login',
    name: 'Login',
    component: () => import('@/layouts/login-layout.vue'),
  },
  /**
   * 企微授权回调 / 首次绑定（2026-12-08）
   *
   * 这两页在守卫白名单里：它们**就是**拿令牌的过程，不能要求先进来才有令牌。
   * 回调地址必须与企业的 `WECOM_STAFF_REDIRECT_URI` 逐字一致（企微后台的
   * 「网页授权及 JS-SDK → 可信域名」也要覆盖它），改这里的 path 等于同时改部署配置。
   */
  {
    path: '/wecom-callback',
    name: 'WecomCallback',
    component: () => import('@/views/auth/wecom-callback.vue'),
  },
  {
    path: '/wecom-bind',
    name: 'WecomBind',
    component: () => import('@/views/auth/wecom-bind.vue'),
  },
  /**
   * 现场作业入口分流页（2026-12-09）
   *
   * 企微应用消息的卡片只能带**一个** `url`，而收件人可能是现场员工、也可能是运营。
   * 这里是一个固定的中性地址：先由守卫完成登录（企微内静默授权），再按角色转一次。
   * 发送侧从此不必知道收件人是谁。
   */
  {
    path: '/entry',
    name: 'Entry',
    component: () => import('@/views/entry.vue'),
  },
  /**
   * 现场员工端（`/staff/*` · 2026-12-07）
   *
   * ## 为什么是**平级**的父路由，不是 `/` 下面的一级子路由
   *
   * 后台那棵树（`path: '/'`）的外壳是 `default-layout`：216px 侧栏 + 面包屑 + 抽屉。
   * 员工端要的是「一张卡一个按钮」，挂进去等于让员工在手机上先看到后台的壳。
   * 平级后两棵树各有自己的 layout，互不干扰；守卫与菜单逻辑完全复用
   * （`canAccessPath` 判的是 `account.menus`，与路由树结构无关）。
   *
   * ⚠️ 子路由的 `path` 即服务端 menu key（`/staff/delivery`），
   *    必须与 `admin-role.ts` 的 `STAFF_MENU_KEYS`、`constants` 的 `STAFF_NAV` 三处一致。
   */
  {
    path: '/staff',
    component: () => import('@/layouts/staff-layout.vue'),
    redirect: '/staff/delivery',
    children: [
      {
        // ⚠️ 写成**绝对路径**（而非相对父级的 `'delivery'`）：门禁
        //    `check-nav-consistency.mjs` 的 `readRoutePaths` 用纯正则抽取所有
        //    `path: '…'` 字面量、不建父子关系，相对写法会被拼成 `/delivery`，
        //    于是误报「路由未登记」。Vue Router 4 里以 `/` 开头的子路由即绝对路径，
        //    仍挂在父记录的 children 下（`staff-layout` 照常生效）。
        path: '/staff/delivery',
        name: 'StaffDelivery',
        component: () => import('@/views/staff/delivery.vue'),
      },
    ],
  },
  {
    path: '/',
    component: () => import('@/layouts/default-layout.vue'),
    redirect: '/dashboard',
    children: [
      {
        path: 'dashboard',
        name: 'Dashboard',
        component: () => import('@/views/dashboard/index.vue'),
      },

      // 权限兜底（路由守卫拦下无权路径 / 菜单为空时落到这里）
      {
        path: '403',
        name: 'Forbidden',
        component: () => import('@/views/error/403.vue'),
      },

      // 套餐编排 M31 · P27–P29
      {
        path: 'meal/matrix',
        name: 'MealMatrix',
        component: () => import('@/views/meal/matrix.vue'),
      },
      { path: 'meal/edit', name: 'MealEdit', component: () => import('@/views/meal/edit.vue') },
      {
        path: 'meal/template',
        name: 'MealTemplate',
        component: () => import('@/views/meal/template.vue'),
      },
      // 开团草稿（#1 自动开团闭环 · 批 4）—— AI 出草稿、人一键确认；
      // 与企微「生成开团草稿 / 确认开团」是同一批服务端方法，后台只是兜底入口。
      {
        path: 'meal/launch-draft',
        name: 'MealLaunchDraft',
        component: () => import('@/views/meal/launch-draft.vue'),
      },
      // AI 模板草稿（#A 供给侧建模板）—— 把选品提案落成可入库模板，人工确认后由 D7 写库；
      // 解「自动开团恒 0 条」的供给侧缺口。
      {
        path: 'meal/template-draft',
        name: 'MealTemplateDraft',
        component: () => import('@/views/meal/template-draft.vue'),
      },

      // 订单中心 M32 · P30–P31
      { path: 'order/list', name: 'OrderList', component: () => import('@/views/order/list.vue') },
      {
        path: 'order/detail',
        name: 'OrderDetail',
        component: () => import('@/views/order/detail.vue'),
      },
      // 配送单管理（M5-1 · D61/D62）—— 跑批对已存在的配送单不覆盖，
      // 份数因此被冻住；本页是**唯一**能改它的地方（此前只在 DBA 手里）。
      {
        path: 'order/delivery',
        name: 'OrderDelivery',
        component: () => import('@/views/order/delivery.vue'),
      },

      // 团长管理 M33 · P32
      {
        path: 'leader/list',
        name: 'LeaderList',
        component: () => import('@/views/leader/list.vue'),
      },
      {
        path: 'leader/apply',
        name: 'LeaderApply',
        component: () => import('@/views/leader/apply.vue'),
      },
      {
        path: 'leader/detail',
        name: 'LeaderDetail',
        component: () => import('@/views/leader/detail.vue'),
      },
      // 团长处置卡（#N 安全版）—— AI 出处置卡、运营逐卡确认只出清单，不停用不清归属。
      {
        path: 'leader/taskcard',
        name: 'LeaderTaskcard',
        component: () => import('@/views/leader/leader-taskcard.vue'),
      },
      // 招募任务卡（#G 安全版）—— AI 出缺口卡、运营逐卡确认出物料，不自动发消息不建团长。
      {
        path: 'recruit/taskcard-draft',
        name: 'RecruitTaskcardDraft',
        component: () => import('@/views/recruit/taskcard-draft.vue'),
      },

      // ───────────────────────── 供应商相关（⚠️ 两角色共用本 SPA，路径必须分家） ─────────────────────────
      //
      // 平台端（role=admin/operator，P33 供应商管理 · M34）：list / form / dish-library /
      //   distribution-center / packing-center / takeout-links —— 组件调 `/admin/*`。
      // 商家端（role=supplier，P23/P24/P26 · M22/M24）：dishes / edit —— 将来组件调 `/supplier/*`。
      //
      // ⚠️ 为什么必须分开：`/supplier/dishes`、`/supplier/edit` 两个 key 同时在
      //    `admin-role.ts` 的 `ADMIN_MENU_KEYS` 与 `SUPPLIER_MENU_KEYS` 里（脚手架遗留）。
      //    若平台页占住这两个 path，商家点「我的商品」会进入一个调 `/admin/dishes` 的页面，
      //    拿 10003（`JwtAuthGuard` 按 `typ` 拒绝）——页面直接坏掉。
      //    故平台端新增页一律另起非冲突 path；商家端两个 path 保留给 P23/P24/P26。

      // 平台端 P33
      {
        path: 'supplier/list',
        name: 'SupplierList',
        component: () => import('@/views/supplier/list.vue'),
      },
      {
        path: 'supplier/form',
        name: 'SupplierForm',
        component: () => import('@/views/supplier/form.vue'),
      },
      {
        path: 'supplier/dish-library',
        name: 'SupplierDishLibrary',
        component: () => import('@/views/supplier/dish-library.vue'),
      },
      {
        path: 'supplier/distribution-center',
        name: 'DistributionCenter',
        component: () => import('@/views/supplier/distribution-center.vue'),
      },
      {
        path: 'supplier/packing-center',
        name: 'PackingCenter',
        component: () => import('@/views/supplier/packing-center.vue'),
      },
      {
        path: 'supplier/takeout-links',
        name: 'TakeoutLinks',
        component: () => import('@/views/supplier/takeout-links.vue'),
      },
      {
        // 方案B 照片墙：门店实拍 / 证照照片管理（上传 + 整组替换）。
        //   与外卖链接同属「供应商维度、运营自助配置」的扩展页，故挂在供应商域。
        path: 'supplier/store-photos',
        name: 'StorePhotos',
        component: () => import('@/views/supplier/store-photos.vue'),
      },

      // 商家端 P21 / P22（M3-8 实装 · 出餐链路 S1–S2）—— 组件调 `/supplier/*`
      //
      // ⚠️ M4-0：原 `supplier/packing`（S3 打包任务）**已下线** —— 打包闸门要看到
      //    **所有**供应商的到位情况，开给供应商就是泄露他方数据（I1）；
      //    且自营下加工场所属 ABox 自有，原判据「本主体名下有集散中心」也已失效。
      //    新落点 = 上面的 `supplier/packing-center`（运营后台，调 `/admin/packing-tasks`）。
      {
        path: 'supplier/workbench',
        name: 'SupplierWorkbench',
        component: () => import('@/views/supplier/workbench.vue'),
      },
      {
        path: 'supplier/cook-confirm',
        name: 'SupplierCookConfirm',
        component: () => import('@/views/supplier/cook-confirm.vue'),
      },
      // 商家端 P25（M3-9 实装 · 应付结算自查 S4）—— 组件调 `/supplier/settlement`
      {
        path: 'supplier/settlement',
        name: 'SupplierSettlement',
        component: () => import('@/views/supplier/settlement.vue'),
      },

      // 商家端 P23 / P24 / P26（占位 · 待后续批次实装）
      {
        path: 'supplier/edit',
        name: 'SupplierEdit',
        component: () => import('@/views/supplier/edit.vue'),
      },
      {
        path: 'supplier/dishes',
        name: 'SupplierDishes',
        component: () => import('@/views/supplier/dishes.vue'),
      },

      // C 端用户管理（M33 用户域 · 调 `/admin/users`）
      //
      // ⚠️ 与 `system/admin-user` 是两件事：后者管**后台运营账号**（`ab_admin_user`），
      //    本页管**小程序 C 端用户**（`ab_user`）。两者都叫「用户」但无外键关系，
      //    故路径也刻意分家（`/user/list` vs `/system/admin-user`）。
      // ⚠️ 本页此前**完全不存在**：全仓 83 个 `/admin/*` 端点没有一个 C 端用户的，
      //    运营查不到人、代绑不了楼、也拉不黑（`status=2` 有语义、登录侧有拦截，
      //    但没有任何入口能把它置上）。
      { path: 'user/list', name: 'UserList', component: () => import('@/views/user/list.vue') },
      // 用户召回（#M 主动唤醒）—— 后端闭环已完整（preview 圈人 / confirm 真发券），
      // 本页是运营入口；写操作由控制器 @Roles('super_admin','admin') 收紧。
      {
        path: 'user/recall-campaign',
        name: 'UserRecallCampaign',
        component: () => import('@/views/user/recall-campaign.vue'),
      },
      // 发券策略卡（#H 安全版）—— AI 动态定券方案、逐卡确认出执行清单，
      // 系统不真发券不建券种；真发仍走券管理页。写操作由控制器 @Roles 收紧。
      {
        path: 'user/coupon-taskcard',
        name: 'UserCouponTaskcard',
        component: () => import('@/views/user/coupon-taskcard.vue'),
      },
      // 社群排期卡（#P 安全版）—— AI 出一周排期+合规话术，逐日确认只出清单，
      // 系统不发消息不发券；真发由人拿清单去群里手动操作。写操作由 @Roles 收紧。
      {
        path: 'user/community-taskcard',
        name: 'UserCommunityTaskcard',
        component: () => import('@/views/user/community-taskcard.vue'),
      },

      // 办公楼管理 M33 · P37（5 视图）
      {
        path: 'building/overview',
        name: 'BuildingOverview',
        component: () => import('@/views/building/overview.vue'),
      },
      {
        path: 'building/list',
        name: 'BuildingList',
        component: () => import('@/views/building/list.vue'),
      },
      {
        path: 'building/groups',
        name: 'BuildingGroups',
        component: () => import('@/views/building/groups.vue'),
      },
      {
        path: 'building/leader-binding',
        name: 'BuildingLeaderBinding',
        component: () => import('@/views/building/leader-binding.vue'),
      },
      {
        path: 'building/delivery-map',
        name: 'BuildingDeliveryMap',
        component: () => import('@/views/building/delivery-map.vue'),
      },

      // 财务结算 M35 · P34
      {
        path: 'finance/overview',
        name: 'FinanceOverview',
        component: () => import('@/views/finance/overview.vue'),
      },
      {
        path: 'finance/commission',
        name: 'FinanceCommission',
        component: () => import('@/views/finance/commission.vue'),
      },
      {
        path: 'finance/balance',
        name: 'FinanceBalance',
        component: () => import('@/views/finance/balance.vue'),
      },
      {
        path: 'finance/supplier-share',
        name: 'FinanceSupplierShare',
        component: () => import('@/views/finance/supplier-share.vue'),
      },
      {
        path: 'finance/refund',
        name: 'FinanceRefund',
        component: () => import('@/views/finance/refund.vue'),
      },
      // M4-4：提现审批（D45/D46）—— 与退款审批是**两条独立的钱流**：
      //   退款是「用户的钱往回走」，提现是「团长的钱往外走」（C11 灵活用工出款）。
      //   合并成一页会让两类审批互相淹没，故同域下并列。
      {
        path: 'finance/withdrawal',
        name: 'FinanceWithdrawal',
        component: () => import('@/views/finance/withdrawal.vue'),
      },
      {
        path: 'finance/reconciliation',
        name: 'FinanceReconciliation',
        component: () => import('@/views/finance/reconciliation.vue'),
      },
      {
        path: 'finance/invoices',
        name: 'FinanceInvoices',
        component: () => import('@/views/finance/invoices.vue'),
      },
      // 代金券（独立券系统 · 2026-10-23）：券种定义 + 手动发券（客服补偿）+ 发放记录。
      //   与上面几条同属「钱往用户那边走」的通道，故并列在财务域下。
      {
        path: 'finance/coupon',
        name: 'FinanceCoupon',
        component: () => import('@/views/finance/coupon.vue'),
      },

      // 数据统计 M36 · P35
      {
        path: 'stats/core-metrics',
        name: 'StatsCoreMetrics',
        component: () => import('@/views/stats/core-metrics.vue'),
      },
      {
        path: 'stats/building-rank',
        name: 'StatsBuildingRank',
        component: () => import('@/views/stats/building-rank.vue'),
      },
      {
        path: 'stats/dish-heat',
        name: 'StatsDishHeat',
        component: () => import('@/views/stats/dish-heat.vue'),
      },
      {
        path: 'stats/retention',
        name: 'StatsRetention',
        component: () => import('@/views/stats/retention.vue'),
      },
      // D77 · 页面停留（2026-10-30 新增 · 匿名埋点 ab_page_track）
      {
        path: 'stats/page-duration',
        name: 'StatsPageDuration',
        component: () => import('@/views/stats/page-duration.vue'),
      },
      // AI 台账（2026-11-04 · ab_ai_insight）：15 个 AI 节点的产出可回看/可标记
      {
        path: 'stats/ai-insight',
        name: 'StatsAiInsight',
        component: () => import('@/views/stats/ai-insight.vue'),
      },
      // AI 报告中心（2026-11-17）：9 类经营报告批量生成 + 回看，只留档不外发
      {
        path: 'stats/ai-report-center',
        name: 'StatsAiReportCenter',
        component: () => import('@/views/stats/ai-report-center.vue'),
      },
      // C 端智能客服预览（D · #44）：只读预览消费者端可见的公示与问答
      {
        path: 'stats/ai-cs',
        name: 'StatsAiCs',
        component: () => import('@/views/stats/ai-cs.vue'),
      },

      // 系统管理 M37 · P36
      {
        path: 'system/config',
        name: 'SystemConfig',
        component: () => import('@/views/system/config.vue'),
      },
      {
        path: 'system/admin-user',
        name: 'SystemAdminUser',
        component: () => import('@/views/system/admin-user.vue'),
      },
      {
        path: 'system/role',
        name: 'SystemRole',
        component: () => import('@/views/system/role.vue'),
      },
      {
        path: 'system/operation-log',
        name: 'SystemOperationLog',
        component: () => import('@/views/system/operation-log.vue'),
      },
      // 阶段 3 · 高危审批申请单（M37 新增）—— 列表 + 详情两步流。
      //   ⚠️ 与 operation-log 同属 `/system/`：operator 经 admin-role.ts 派生规则
      //      菜单不可见（只能由知识助手代提交），审批/执行按钮在 detail 页按
      //      `canApprove`（super_admin/admin）显隐。真正的越权闸门是后端
      //      approve/execute/reject 的 `@Roles('super_admin','admin')`。
      {
        path: 'system/operation-request',
        name: 'SystemOperationRequest',
        component: () => import('@/views/system/operation-request/list.vue'),
      },
      {
        path: 'system/operation-request/detail',
        name: 'SystemOperationRequestDetail',
        component: () => import('@/views/system/operation-request/detail.vue'),
      },
      // 2026-11-21：导出作业取件页（大批量导出不卡界面，去这里看状态与下载）
      {
        path: 'system/download-center',
        name: 'SystemDownloadCenter',
        component: () => import('@/views/system/download-center.vue'),
      },
      {
        path: 'system/message-template',
        name: 'SystemMessageTemplate',
        component: () => import('@/views/system/message-template.vue'),
      },
      // M5-12：跑批时刻表（D64 查看 / D65 手动补跑）
      //
      // ⚠️ `GET /admin/schedule` 自 M4-1 就有，**一直没有页面** —— 运营要看时刻表
      //    只能手输 URL。两个具体后果：① 「某个任务没注册上」＝ 该任务**永远不会跑**，
      //    而失败形态**没有任何报错**，不可见的洞没有任何出口；
      //    ② 补跑口存在但没人知道它存在（跑批没跑成只能等第二天）。
      //    服务端控制器刻意不在 `modules/admin/`（放进去会让 AdminModule 反向依赖
      //    全部业务模块），故本页虽在 `system/` 下，**调的是 `/admin/schedule`**。
      {
        path: 'system/schedule',
        name: 'SystemSchedule',
        component: () => import('@/views/system/schedule.vue'),
      },
      // 队列状态（`GET /admin/queue`）—— 自 M4-3 就存在但**全仓 0 引用**（无页面）。
      //   队列的典型故障是「静默失效」：任务进不去 / 没人消费 / 重试耗尽只剩一条
      //   会轮转掉的日志 —— 三种都**不会让接口报错**，没有页面就只能等用户投诉倒推。
      //   ⚠️ 与 schedule 同因不同命名空间：本页调 `/admin/queue`，不在 `modules/admin/` 下
      //   （控制器在 `src/queues/`，放 `AdminModule` 会造成反向依赖）。
      {
        path: 'system/queue',
        name: 'SystemQueue',
        component: () => import('@/views/system/queue.vue'),
      },
      // W1 · 一键停售（P3-6）—— 全局时间段内拦新单，落到 `ab_sales_pause` 表。
      //   ⚠️ 挂在 `/system/` 而非 `building/`：停售是**全局**语义，放进 building 会让人
      //      误以为是按楼粒度（§13.4 明确不做按楼 / 按楼群停售）。
      //   ⚠️ 菜单 key 需同步登记进服务端 `ADMIN_MENU_KEYS`，且 **operator 可读列表**
      //      要求再进 `OPERATOR_EXTRA_MENUS`（/system/* 会被 operator 派生规则默认挡住）。
      {
        path: 'system/sales-pause',
        name: 'SystemSalesPause',
        component: () => import('@/views/system/sales-pause.vue'),
      },
      // 知识助手禁止清单（P1-c）—— 三个端点此前**全无页面**（admin:coverage 缺口 #41），
      //   即「有止血开关但阀门在墙里」。挂在 `/system/`：它约束的是自动化能力，
      //   不是某个业务域；且 operator 经派生规则本就被挡在 /system/ 外
      //   （与控制器 `@Roles('super_admin','admin')` 同向 —— 避免运营自己解禁自己）。
      {
        path: 'system/op-blocklist',
        name: 'SystemOpBlocklist',
        component: () => import('@/views/system/op-blocklist.vue'),
      },
      {
        path: 'system/wecom-binding',
        name: 'SystemWecomBinding',
        component: () => import('@/views/system/wecom-binding.vue'),
      },
    ],
  },
  { path: '/:pathMatch(.*)*', redirect: '/dashboard' },
];

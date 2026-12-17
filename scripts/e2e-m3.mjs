#!/usr/bin/env node
/**
 * ABox M3 端到端验收 · 后台基座（**免 pnpm**，真实起服务 + 真实 HTTP）
 *
 * 覆盖《开发里程碑计划 v1.0》M3 验收标准 ①：
 *   「`role=supplier` 登录后**看不到运营菜单**，且无法通过 URL 越权访问」
 *
 * ## 本脚本覆盖的接口（M3-1 基座批次）
 *   · A2 `POST /auth/admin-login`  —— 登录、失败计数、锁定、停用、菜单下发
 *   · A3 `POST /auth/refresh`      —— 刷新令牌；access 不能用来刷新
 *   · A4 `POST /auth/logout`       —— 无状态登出
 *   · A5 `GET  /auth/profile`      —— 双主体分流（user → 用户资料；admin → account）
 *   · D51–D53 `/admin/system/accounts*`  —— 账号列表 / 新增 / 编辑停用
 *         · **C1 授权边界（§10b）**：`admin` 不得**授予 / 撤销** `super_admin`
 *           （创建 / 提权 / 停用 / 降级四个方向均 20010），且闸门**不误伤**与权限无关的
 *           字段（`admin` 改超管姓名仍可）；附「超管令牌同动作必须成功」的正向对照。
 *           ⚠️ 种子里**没有** `admin` 角色的账号 ⇒ 该面在种子下不可触发，本段先自建一个。
 *   · D54     `/admin/system/roles`      —— 角色矩阵（只读）
 *   · D55     `/admin/system/roles/:role`—— 一期明确不支持（10001）
 *   · D56     `/admin/system/logs`       —— 操作日志（含脱敏断言）
 *
 * ## M3-2 套餐编排批次新增（§14）
 *   · D1 `/admin/meal/matrix`              —— 完整网格 / emptyBuildings 口径 / cutoffPassed
 *   · D2 `/admin/meal/assignments`         —— 创建为 pending；重复 30011；套餐 30008；楼群 10004
 *   · D3 `PUT /admin/meal/assignments/:id` —— 只改套餐+集散；已截单 30003；不存在 30012
 *   · D4 `POST .../publish`                —— 上下架幂等；已截单上架 30013；**用户端可见性往返**
 *   · D5 `POST /admin/meal/assignments/copy` —— 不覆盖（skipped）；一律 pending；已截单跳过
 *   · D6 `/admin/meal/templates`           —— usedCount = 未取消分配数
 *   · D7 `POST /admin/meal/templates`      —— 成本 = 供价求和；supplierId 由菜品反查；重复菜 10001
 *   · D7 `三菜 + 主食`（2026-11-26 口径）     —— 必须恰好覆盖档位 1/2/3 各一道，且**必含** slot 5（主食）；
 *                                            多出 slot 4（附品）或缺 slot 5 → 10001；
 *                                            校验优先级：重复菜 → 菜品不存在/下架 → 构成
 *   · D7b `PUT /admin/meal/templates/:id`（M5-15 新增）—— 未排期可改全部；已排期改构成/售价 → 30019
 *                                            （回带 usedCount / assignmentDates）；名称与 status 不受限
 *   · 选择器 `/admin/meal/dishes` `/admin/meal/distribution-centers`（items 另回带 composition 与档位角色）
 *
 * ## M3-3 订单中心批次新增（§15）
 *   · D8 `GET  /admin/orders`              —— 全平台流 / 异常 Tab / 11 态过滤 / 关键词（号 + 昵称）/
 *                                            summary 不受分页影响 / 手机号脱敏 / 筛选下拉
 *   · D9 `GET  /admin/orders/:orderNo`     —— 明细 + 时间线 + 支付 + 佣金 + actions（按钮口径唯一在服务端）
 *   · D10 `POST /admin/orders/manual-adjust` —— **目标值**语义（幂等不翻倍）/ 30002 / 30003 / 30014 /
 *                                            跨楼群 30015 / 原因 10001 / 自动写日志且 targetId=订单号
 *   · D11 `POST /admin/orders/:orderNo/force-refund` —— 40011 防误操作 / 30003 / 40008 幂等 /
 *                                            C9 反向冲销（佣金负行 + 原行 cancelled + 余额扣减）/
 *                                            **应付不冲减**（自营口径 · 夹具行逐项未变）
 *   · D12 `GET  /admin/orders/export`      —— 表头 + 二维数组 / **完整手机号** / 强制留痕（含 IP）
 *   · 权限：finance 可读 · viewer 10003 · 小程序 token 打 `/admin/orders` → 10003
 *
 * ## M3-4 退款审批批次新增（§16 · C6 第二段）
 *   · D40 `GET  /admin/finance/refunds`        —— Tab（pending/approved/rejected/refunded/all）/
 *                                                summary 不受分页影响 / 关键词（单号 + 订单号 + 昵称）/
 *                                                行内**拆两路**金额（微信 / 余额）/ 手机号脱敏 / 枚举下发
 *   · D41 `POST .../refunds/:id/approve`       —— 审批通过 → 实际退款（与 D11 **同一个执行口**）：
 *                                                微信原路退 + 余额退回 + 反向结算（未计佣则不写负行）/
 *                                                重复审批 40013 / 不存在 40012
 *   · D42 `POST .../refunds/:id/reject`        —— 驳回 → 订单回到**申请前**状态（`order_status_before`）/
 *                                                资金零变动（无任何 ab_balance_log）/ 驳回后可重新申请 /
 *                                                缺原状态 → **40014 fail-closed**
 *   · 权限：**两级白名单** —— operator 能读（D40）但不能批（D41/D42 → 10003）；
 *           viewer 10003；小程序 token 10003；finance 有权限（拿到业务层 40013 而非 10003）
 *   · 操作日志：通过 / 驳回均自动落库，`targetId = 退款单 id`
 *
 * ## M3-5 后台团长管理批次新增（§17 · D19–D22）
 *   · D19 `GET  /admin/leaders`            —— 名录（等级/楼群/状态/关键词过滤 · summary 不受分页影响 ·
 *                                              手机号脱敏 · actions 与下拉下发）/ 申请流水（`view=applications`，
 *                                              **C3 申请即生效 → pendingAuditCount 恒为 0**，且**不返回微信号**）/
 *                                              `filter-options`（路由顺序）/ 详情（裂变链上下行 + 佣金 + 双键日志）
 *   · D20 `POST /admin/leaders`            —— 任命默认**见习 8%** · 非注册用户 20011 · 撞号 20004 ·
 *                                              **默认＝新增（2026-12-03 起）**：同楼可多位团长，
 *                                              不传 `transferFromLeaderId` 时**不触碰任何现役团长**
 *                                              （不写状态、不写留痕）· 传了则校验「存在 ∧ 在本楼 ∧ ACTIVE」，
 *                                              不合格报 **20013**（`20012` 已停止抛出）·
 *                                              点名转交：现任**停职而非删除**，历史佣金/推荐关系不抹
 *   · D21 `PUT  /admin/leaders/:id`        —— 改等级**同步写费率**（等级是标签、费率才是钱）·
 *                                              **换楼不再看目标楼有没有人**（多团长合法，同样不再抛 20012）·
 *                                              空变更 10001 · **刻意不吃 status**（停用只有 D22 一个入口）
 *   · D22 `POST /admin/leaders/:id/audit`  —— 例外停用（**同时清 `ab_user.team_leader_id`**）/
 *                                              恢复在职（**不重置等级**）/ 协议补签 / 备注 · 目标态重复操作 20013
 *   · 权限：**两级白名单** —— operator 能读（`actions.canManage=false`）但任命/变更/补录一律 10003；
 *           viewer / finance / supplier 一律 10003；小程序 token 打 `/admin/leaders` → 10003
 *   · 越权被拒**无副作用**：没建档、没改字段（`@Roles` 挡在业务层之前，不是「执行了再回滚」）
 *
 * ## M3-7 办公楼 / 楼群批次新增（§19 · D13–D18）
 *   · D13 `GET  /admin/buildings`          —— 列表（楼群/状态/覆盖缺口/团长归属/关键词过滤 ·
 *                                             summary 不受分页影响）· **状态三态**（1 营业中 / 2 待开通 /
 *                                             3 已暂停，修复旧数据「2 一值两义」）· 派生 `gap` 三成因
 *                                             （no_group / no_center / all_center_disabled）· `canAssign`
 *                                             = 营业中 ∧ 已归群 · **主/备集散中心与路线号实时派生**
 *                                             （真源是 M3-6 的 `ab_distribution_center.service_groups`）
 *   · D14 `POST /admin/buildings`          —— 新增（重名 60005 · 楼群不存在 60002）·
 *                                             出参 `warnings` 逐条说明「还差什么才能开团」
 *   · D15 `PUT  /admin/buildings/:id`      —— 部分更新 · `buildingGroupId: null` = **移出楼群** ·
 *                                             空变更 10001 · **刻意不收 `leaderId`**（→ 10001）：
 *                                             改团长只有 D20/D21 一个入口（否则任命的转交留痕、
 *                                             换楼时的 `ab_user.building_id` 同步都会被绕开）
 *   · D16 `GET  /admin/building-groups`    —— 楼群列表（成员楼 / 主备集散 / 覆盖状态 / 当日次日套餐）
 *   · D17 `POST /admin/building-groups`    —— 新建（重名 60004 · 成员含不存在楼 60001）
 *   · D18 `PUT  /admin/building-groups/:id`—— **成员楼整体替换**（传 `[]` 即清空）·
 *                                             停用非空楼群 → 60003（成员楼会静默失去开团能力，且列表看不出来）·
 *                                             **先搬楼再判闸门**（一次请求内「清空 + 停用」放行）
 *   · 视图聚合：`/overview`（主数据健康度）与 `/delivery-map`（路线派生）**与 D13 同源**；
 *              配送映射**不返回距离与单段时长**（无地图数据，原型值是演示值）
 *   · 跨批次联动：新建集散中心挂上楼群 → 楼栋 gap 立刻由 no_center 翻成 none；停用它 → all_center_disabled
 *   · 权限：operator 可读不可写（10003）；viewer / finance 类级 10003；小程序 token → 10003
 *
 * ⚠️ **§19 不依赖下单窗口**（办公楼 / 楼群是纯主数据），且整节包在**独立块作用域**里 ——
 *    `bList` / `gRows` / `finRead` 这类通用名前 18 节大概率已用过，块作用域是语法级隔离。
 *    夹具**全部自造**（带时间戳的楼名 / 楼群名），且**不往种子楼群里塞楼**
 *    （种子楼群成员数被 §14/§17 依赖，动它会连坐）。
 *
 * ⚠️ **§17 不依赖下单窗口**（团长域是主数据），任何时刻都能跑；
 *    夹具**全部自造**（3 名 `dev:` 新用户 + 动态挑空楼 + 带时间戳的手机号），
 *    避免与 §15/§16 以及 `e2e-m1` / `e2e-m2` 的写入互相污染 —— 那正是
 *    「单跑绿、串跑红」的典型来源（m2 的 L20/L22 会改 `ab_team_leader`）。
 *
 * ## M5-16 工作台待办聚合新增（§38 · D66）
 *   · D66 `GET /admin/dashboard/todos` —— 登录落点的四类待办计数 + 今日作业数字（`brief`）。
 *                                          本节的判据是**逐条对外域端点对账**，不是「能返回 200」：
 *                                          ① 退款待审 ↔ D40 `refunds?tab=pending`
 *                                          ② 提现待审 ↔ D45 `withdrawals?status=pending`
 *                                          ③ 明日漏排楼群 ↔ D1 `meal/matrix` 逐格数
 *                                             （专盯 `status != 'cancelled'`：把停团算成「已排」会让
 *                                              工作台显示已清空、而矩阵那格是空的，两边都不报错）
 *                                          ④ 今日逾期 ↔ 送达时刻闸门：**自造夹具 + 翻转配置**双向验
 *                                             （闸门关必须恒 0，闸门开必须等于未送达条数；用完清理）
 *   · 角色矩阵：operator / finance / viewer 三者在 `/dashboard` 是共同菜单项 ⇒ 一律 code 0；
 *               供应商 10003 · 小程序 token 10003 · 未登录 10002
 *
 * ## 三类安全断言（这是本批次的核心价值）
 *   1. **主体隔离**：小程序 token 打 `/admin/*` → 10003；后台 token 打 `/orders` → 10002
 *      （两套账号表的 id 各自自增，不做隔离就是**静默越权**，见 jwt-auth.guard.ts）
 *   2. **角色白名单**：finance / supplier 账号打系统管理接口 → 10003
 *   3. **令牌吊销**：改角色 / 停用账号后，**旧 access token 立即失效**（10002）
 *      —— 否则最长有 12 小时的特权滞留窗口
 *
 * ## 可重复跑（幂等）
 * 账号类用例使用**带时间戳的用户名**，重复跑不会因「登录名已占用（20009）」而误判。
 * 需要干净数据库时先 `node scripts/gate.mjs seed`。
 *
 * ⚠️ **时间窗前提**：§15 订单中心与 §16 退款审批都要造真实订单，而 U6 只能在
 *    `[T-1 14:00, T-1 23:00)` 这个窗口内下单 —— 与 `e2e-m1` / `e2e-m2` 同一约束。
 *    因此 §15/§16 **需在北京时间 14:00–23:00 之间运行**，窗口外各给出唯一的
 *    可读失败而非连锁红（**§17 不受此限**：团长域与订单链路无关）。
 *    **§1 的 D4「可见性开关往返」已做窗口感知**（`inOrderWindowBj`）：窗口内断言
 *    `canOrder=true`，窗口外改判「后台 active ∧ 前端回落到『待开团』」—— 同一件事的
 *    等价证据，避免每天 00:00–14:00 出现一条与被测行为无关的假红。
 *    ⚠️ §15/§16 窗口外的失败**是刻意保留的信号**（提示「本次运行未覆盖这两组」），
 *    与 D4 的假红性质不同，不要一并改掉。
 * ⚠️ **种子用户不再被 §16 占用**（2026-12-04）：§15 仍用 1001/1002/1006，
 *    §16 改用**自己现造**的 `dev:qa-m3-r{1,2,3}`（登录即注册 + 挂 1 号楼 + 绑本楼在职
 *    团长）—— 因为「拿种子用户当某位团长的团员」在「团长只服务本楼」口径下不成立
 *    （详见 §16 的注释）。改夹具时别撞车。
 * ⚠️ 上一版这里写的「一个用户同一出餐日只能下一单（U6 → 30004）」已经过期：
 *    该判定 2026-10-03 就从 `order.service.ts` 移除了（一人一日可多单）。
 *
 * 用法：node scripts/e2e-m3.mjs
 * 端口：默认 3103（`E2E_PORT` 可覆盖）。gate.mjs 的 `verify` 串跑时三脚本各占一端口。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BASE,
  DB_PATH,
  PORT,
  ROOT,
  assertPortFree,
  installCleanupHooks,
  makeCall,
  openFixtureDb,
  startApiServer,
  stopApiServer,
  waitHealthy,
} from './lib/e2e-server.mjs';

const results = [];
const log = (s) => process.stdout.write(`${s}\n`);

function ok(name, detail = '') {
  results.push({ name, pass: true });
  log(`✔ ${name}${detail ? `  › ${detail}` : ''}`);
}
function fail(name, detail = '') {
  results.push({ name, pass: false });
  log(`✘ ${name}${detail ? `  › ${detail}` : ''}`);
}
function assert(cond, name, detail = '') {
  if (cond) ok(name, detail);
  else fail(name, detail);
  return cond;
}

const call = makeCall(BASE);

/**
 * 北京时间当前是否处在**下单窗口**内：`isOrderable(T)` = `[T-1 14:00, T-1 23:00)`。
 *
 * 为什么不一律用 API 探测（`/home/daily` 的 `canOrder`）：§15/§16 没有把「被测单元格本身」
 * 当信号，探测没问题；但 D4「可见性开关往返」的被测对象**就是**那一格 —— 拿它的 `canOrder`
 * 去反推窗口开合，等于循环论证（永远为真）。
 *
 * ⚠️ 本函数只用于**选择断言分支**，不放松任何断言：
 *    窗口内断言 `canOrder === true`；窗口外断言「后台 active ∧ 前端回落到『待开团』而非『未开团』」
 *    —— 后者才是「未上架」的样子，同样能证明可见性开关闭环。
 *    否则本套件每天 23:00–14:00（15 小时）恒红，真回归会被这段假红淹没。
 *
 * ⚠️ `gate.mjs` 给 e2e 注入了 `ABOX_SHIFT_TO_HOUR`（见其文件头）：此时**服务端的
 *    「现在」已被平移到该小时**，本函数必须读同一个值，否则会出现「脚本以为窗口关、
 *    服务端其实开着」的错位判定。只有未设该变量（直接手跑脚本）时才回落到真实钟。
 *
 * 实现用 UTC+8 显式偏移，不依赖 ICU 时区库（与 `time.ts` 同一思路）。
 */
function inOrderWindowBj() {
  const injected = Number(process.env.ABOX_SHIFT_TO_HOUR);
  const h =
    Number.isInteger(injected) && injected >= 0 && injected <= 23
      ? injected
      : new Date(Date.now() + 8 * 60 * 60 * 1000).getUTCHours();
  return h >= 14 && h < 23;
}

/**
 * 夹具专用连接（**必须带 `busy_timeout`**）
 *
 * ⚠️ SQLite 的 `busy_timeout` 默认是 0：只要**服务端（TypeORM）正持有写事务**，
 *    夹具这一侧的读/写就会立刻抛 `database is locked`，把一次偶发撞车放大成
 *    「整节异常中断」——而失败点与被测行为毫无关系（典型的环境型假红）。
 *    夹具事务都是毫秒级的，等一会儿即可，故统一设 5s。
 *
 * ⚠️ κ-4：**真源下沉到 `lib/e2e-server.mjs` 的 `openFixtureDb()`**（含根因实测、
 *    为什么不吞报错、以及「pragma 未生效即抛」的自检）。本套件此前是唯一
 *    带此保护的套件，`e2e-m1` / `e2e-m2` 没有 —— 那正是 κ-4 偶发假红的来源。
 *    这里保留函数名以免牵动上千行调用点，但实现只有一个。
 */
function fixtureDb() {
  return openFixtureDb();
}

function readDb(sql, params = []) {
  if (!existsSync(DB_PATH)) return null;
  const db = fixtureDb();
  try {
    return db.prepare(sql).get(...params) ?? null;
  } finally {
    db.close();
  }
}

/** 读多行（`readDb` 的复数版） */
function readRows(sql, params = []) {
  if (!existsSync(DB_PATH)) return [];
  const db = fixtureDb();
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

/**
 * 直写数据库（**仅作测试夹具**）
 *
 * 有些状态位在原型里没有对外接口（`delivered` 属出餐/配送，M4 才有），但 M3 的
 * 后台能力必须在真实数据上验证。与 `e2e-m2.mjs` 同一手法：用 SQL 把订单搬到
 * 「已送达」「昨日」等位置，再跑被测接口。
 *
 * ⚠️ 只改**状态位与日期**这类无法通过公开接口到达的字段，绝不用它伪造被测接口
 *    自身负责写入的字段 —— 否则测试就变成「自己写、自己读」的空转。
 */
function writeDb(sql, params = []) {
  if (!existsSync(DB_PATH)) return 0;
  const db = fixtureDb();
  try {
    return db.prepare(sql).run(...params).changes ?? 0;
  } finally {
    db.close();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 轮询等待某个 DB 条件成立（**夹具专用**）
 *
 * ⚠️ 为什么必须有它：`POST /pay/mock/paid` 走的是**事件回调** ——
 *    `MockWxPayProvider.simulatePaid` 只 `emit('paid')` 就返回，真正的落库由
 *    监听器异步完成（另外还有一条 `MOCK_PAY_AUTO_SUCCESS` 的 800ms 自动回调）。
 *    也就是说 **HTTP 200 时订单可能还是 `pending_pay`**，直接读库断言会随机红
 *    —— 首轮「通过」往往只是恰好赢了这个竞态。
 *    凡是要断言「某个异步动作已落库」，一律用本函数等，别用单次 readDb。
 */
async function waitDb(sql, params, predicate, { timeout = 6000, interval = 120 } = {}) {
  const deadline = Date.now() + timeout;
  let row = null;
  for (;;) {
    row = readDb(sql, params);
    if (row && predicate(row)) return row;
    if (Date.now() > deadline) return row;
    await sleep(interval);
  }
}

/** 后台登录便捷封装 */
async function adminLogin(username, password) {
  const r = await call('POST', '/auth/admin-login', { body: { username, password } });
  return {
    code: r.body?.code,
    message: r.body?.message,
    token: r.body?.data?.token,
    refreshToken: r.body?.data?.refreshToken,
    expiresIn: r.body?.data?.expiresIn,
    account: r.body?.data?.account,
    raw: r.body,
  };
}

/** 小程序登录（拿用户 token 用于跨主体隔离断言） */
async function userLogin(code) {
  const r = await call('POST', '/auth/login', { body: { code } });
  return { token: r.body?.data?.token, userId: r.body?.data?.user?.id, raw: r.body };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  log(`\n=== ABox M3 端到端验收 · 后台基座 ===\n数据库：${DB_PATH}\n`);

  installCleanupHooks();
  await assertPortFree(PORT);
  const server = startApiServer(PORT);
  const healthy = await waitHealthy(BASE, { child: server });
  if (!healthy) {
    fail('服务启动', `健康检查超时（90s）· ${BASE}/health`);
    await stopApiServer(server, PORT);
    // ⛔ **不能写成裸 `return`**：那会让进程**自然退出 0** —— 上面刚记了一条失败断言，
    //    exit 0 却告诉编排器「绿」。服务起不来是最该红的场景，静默绿等于把它吞掉。
    //    （与 `e2e-m1` 同一形状，见 f6b31a4。）
    //
    // ✅ **此处可以就地 `process.exit`**，前提只有一个：**执行到这一点时，栈上没有
    //    任何 pending 的 `finally`** —— 本文件那些 `finally` 都在 `main()` **之前的
    //    helper 里**，跑到这儿时早已退出栈。
    //
    //    ⚠️ 精确原则是「**该点栈上无 pending `finally`**」，**不是**「本文件没有
    //    `finally`」—— 后者会让人在**真有收尾**的地方也敢就地 exit（本注释第一版
    //    就是这么写错的，已订正）。
    //    `process.exit()` 会立刻终止进程，`finally` **不会执行**，收尾就没了；
    //    `e2e-m1` 正是因为它在 `main()` 的 `finally` 里自清（`cleanupAdHocUsers()`）
    //    才必须把 exit 挪到外层 `main()`（见 f6b31a4）。
    process.exit(1);
  }
  ok('服务启动', BASE);

  // 前置：种子账号必须在位
  const seedAdmin = readDb("SELECT id, role, status FROM ab_admin_user WHERE username = 'admin'");
  if (!seedAdmin) {
    fail('前置检查', 'ab_admin_user 里没有种子账号 admin —— 请先跑 `node scripts/gate.mjs seed`');
    await stopApiServer(server, PORT);
    // ⛔ **前置失败也必须 exit 1**：裸 `return` 会让「没跑 seed 就单跑本套件」这件事
    //    在编排器眼里是绿的（实测：单跑 `e2e:m3` 不带 seed ⇒ 1309/1346 却 exit 0）。
    //
    //    ⭐ 这条与 `!healthy` **毫无关系** —— 找这类缺陷要认「**记了失败却 exit 0**」
    //    这个**形状**，不是认某个变量名（只 grep `!healthy` 会漏掉本处，已实测漏过一次）。
    //
    // ✅ 就地 `process.exit` 的前提同上：**该点栈上无 pending `finally`**
    //    （本文件那些 `finally` 都在 `main()` 之前的 helper 里）。
    //    完整理由见上方 `!healthy` 处注释 —— 别只看「本文件有没有 finally」。
    process.exit(1);
  }
  const seedFinance = readDb(
    "SELECT id, role FROM ab_admin_user WHERE username = 'finance' AND status = 1",
  );
  const seedSupplier = readDb(
    "SELECT id, role, supplier_id FROM ab_admin_user WHERE username = 'sanweiwu' AND status = 1",
  );

  const stamp = String(Date.now()).slice(-8);
  const userA = `e2e_op_${stamp}`; // 锁定 + 吊销用例
  const userB = `e2e_dis_${stamp}`; // 停用登录用例
  const userC = `e2e_adm_${stamp}`; // C1 授权边界用例（admin 角色，种子无此角色）
  const PWD = 'Abox@1234';

  // ==========================================================================
  // §1 A2 后台登录
  // ==========================================================================
  log('\n§1 A2 后台登录 / 失败锁定');

  // 先失败一次（用于验证「还可尝试 N 次」文案），随后成功登录会把计数清零
  const badOnce = await adminLogin('admin', 'wrong-password');
  assert(
    badOnce.code === 20005 && /还可尝试\s*4\s*次/.test(String(badOnce.message)),
    'A2 密码错误 → 20005 且提示剩余尝试次数（不区分「账号不存在」与「密码错」→ 防用户名枚举）',
    `code=${badOnce.code} msg=${badOnce.message}`,
  );

  const login = await adminLogin('admin', 'admin123');
  assert(
    login.code === 0 && !!login.token,
    'A2 admin/admin123 登录成功（失败计数被清零）',
    `code=${login.code}`,
  );
  assert(
    login.account?.role === 'super_admin' && login.account?.menus?.includes('*'),
    'A2 super_admin 下发全量菜单（menus = ["*"]）',
    `role=${login.account?.role} menus=${JSON.stringify(login.account?.menus)}`,
  );
  assert(
    Number(login.expiresIn) > 0 && !!login.refreshToken,
    'A2 出参含 expiresIn（秒）与 refreshToken',
    `expiresIn=${login.expiresIn}`,
  );

  const adminToken = login.token;
  const adminRefresh = login.refreshToken;

  const afterGoodLogin = readDb('SELECT last_login_at FROM ab_admin_user WHERE username = ?', [
    'admin',
  ]);
  assert(
    !!afterGoodLogin?.last_login_at,
    'A2 登录成功写 last_login_at（审计基本盘）',
    `last_login_at=${afterGoodLogin?.last_login_at}`,
  );

  // ==========================================================================
  // §2 供应商账号：菜单隔离（M3 验收标准 1 的前半句）
  // ==========================================================================
  log('\n§2 供应商账号菜单隔离');

  if (!seedSupplier) {
    fail('前置：supplier 种子账号', '缺少启用的 sanweiwu 账号');
  } else {
    const sup = await adminLogin('sanweiwu', 'supplier123');
    assert(
      sup.code === 0 && sup.account?.role === 'supplier' && sup.account?.supplierId === 1,
      'A2 供应商账号登录成功并带 supplierId（S* 数据范围的锚点）',
      `role=${sup.account?.role} supplierId=${sup.account?.supplierId}`,
    );
    const menus = sup.account?.menus ?? [];
    assert(
      menus.length === 6 &&
        menus.includes('/supplier/settlement') &&
        menus.includes('/supplier/dishes') &&
        !menus.includes('/supplier/packing') &&
        !menus.includes('/order/list'),
      'A2 供应商 menus 共 6 项（出餐 P21/P22 + 自有菜品/资料 + 自有结算页 + 概览；M3-8 起不再借用运营订单页，M4-0 起 S3 打包任务迁运营后台不再对供应商开放）',
      `menus=${JSON.stringify(menus)}`,
    );
    assert(
      menus.every((m) => m === '/dashboard' || m.startsWith('/supplier/')) && !menus.includes('*'),
      'A2 供应商 menus **每一项**都落在 `/dashboard` 或 `/supplier/*` 内，且不含通配符 —— 这比「恰好 N 项」耐久：将来加减 P 页不用改断言，而混入 `/finance/*`、`/system/*` 会立刻撞红',
      `menus=${JSON.stringify(menus)}`,
    );

    // 越权：直接用供应商 token 打运营接口
    const cross = await call('GET', '/admin/system/accounts', { token: sup.token });
    assert(
      cross.body?.code === 10003,
      'M3 验收① 供应商 token 访问 /admin/system/accounts → 10003（@Roles 白名单，不靠前端隐藏）',
      `code=${cross.body?.code}`,
    );
    assert(
      typeof cross.body?.message === 'string' &&
        cross.body.message !== '' &&
        cross.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(cross.body?.message)}`,
    );
  }

  // ==========================================================================
  // §3 角色白名单：finance 也进不了系统管理
  // ==========================================================================
  log('\n§3 角色白名单（@Roles）');

  if (!seedFinance) {
    fail('前置：finance 种子账号', '缺少启用的 finance 账号');
  } else {
    const fin = await adminLogin('finance', 'finance123');
    assert(
      fin.code === 0 &&
        fin.account?.role === 'finance' &&
        fin.account?.menus?.includes('/dashboard'),
      'A2 finance 登录成功，菜单含工作台但不含 /system/*',
      `menus=${JSON.stringify(fin.account?.menus)}`,
    );
    // 2026-11-21 下载中心：finance 菜单显式加回 /system/download-center（财务要导出结算清单，
    // 控制器 @Roles 含 finance）。其余 /system/* 仍一律不给 —— 写死白名单而非「没有 /system/*」，
    // 将来有人多漏一项进来照样报红。
    const finSystemMenus = (fin.account?.menus ?? []).filter((m) => m.startsWith('/system/')).sort();
    assert(
      finSystemMenus.join(',') === '/system/download-center',
      'A2 finance 的 /system/* 仅 download-center（运营账号管理等其余系统页对其不可见）',
      `menus=${JSON.stringify(finSystemMenus)}`,
    );

    const finOnAccounts = await call('GET', '/admin/system/accounts', { token: fin.token });
    const finOnLogs = await call('GET', '/admin/system/logs', { token: fin.token });
    assert(
      finOnAccounts.body?.code === 10003 && finOnLogs.body?.code === 10003,
      'M3 验收① finance token 打系统管理（类级 @Roles）→ 10003（前端菜单过滤只是体验层）',
      `accounts=${finOnAccounts.body?.code} logs=${finOnLogs.body?.code}`,
    );
    assert(
      typeof finOnLogs.body?.message === 'string' &&
        finOnLogs.body.message !== '' &&
        finOnLogs.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(finOnLogs.body?.message)}`,
    );
    assert(
      typeof finOnAccounts.body?.message === 'string' &&
        finOnAccounts.body.message !== '' &&
        finOnAccounts.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(finOnAccounts.body?.message)}`,
    );
  }

  // ==========================================================================
  // §4 双主体隔离（最容易静默出错的点）
  // ==========================================================================
  log('\n§4 双主体隔离');

  const u = await userLogin('dev:1001');
  assert(u.token && u.userId, '前置：小程序用户登录成功', `userId=${u.userId}`);

  const userOnAdmin = await call('GET', '/admin/system/accounts', { token: u.token });
  assert(
    userOnAdmin.body?.code === 10003,
    '小程序 token 打 /admin/* → 10003（ab_user.id 与 ab_admin_user.id 会撞号，不隔离即静默越权）',
    `code=${userOnAdmin.body?.code}`,
  );
  assert(
    typeof userOnAdmin.body?.message === 'string' &&
      userOnAdmin.body.message !== '' &&
      userOnAdmin.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(userOnAdmin.body?.message)}`,
  );

  const adminOnOrders = await call('GET', '/orders', { token: adminToken });
  assert(
    adminOnOrders.body?.code === 10002,
    '后台 token 打小程序端点（/orders）→ 10002（反方向同样必须拦）',
    `code=${adminOnOrders.body?.code}`,
  );
  assert(
    typeof adminOnOrders.body?.message === 'string' &&
      adminOnOrders.body.message !== '' &&
      adminOnOrders.body.message !== '业务异常',
    '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(adminOnOrders.body?.message)}`,
  );

  const adminOnLeader = await call('GET', '/leader/profile', { token: adminToken });
  assert(
    adminOnLeader.body?.code === 10002,
    '后台 token 打小程序团长端点（/leader/profile）→ 10002',
    `code=${adminOnLeader.body?.code}`,
  );
  assert(
    typeof adminOnLeader.body?.message === 'string' &&
      adminOnLeader.body.message !== '' &&
      adminOnLeader.body.message !== '业务异常',
    '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(adminOnLeader.body?.message)}`,
  );

  const noToken = await call('GET', '/admin/system/accounts');
  assert(noToken.body?.code === 10002, '缺 Authorization 头 → 10002', `code=${noToken.body?.code}`);

  // ==========================================================================
  // §5 A5 / A4
  // ==========================================================================
  log('\n§5 A5 当前登录者 / A4 登出');

  const adminProfile = await call('GET', '/auth/profile', { token: adminToken });
  assert(
    adminProfile.body?.code === 0 && adminProfile.body?.data?.menus?.includes('*'),
    'A5（后台主体）→ 返回 account 且含 menus（前端刷新页面重建侧边栏的唯一来源）',
    `role=${adminProfile.body?.data?.role}`,
  );
  assert(
    typeof noToken.body?.message === 'string' &&
      noToken.body.message !== '' &&
      noToken.body.message !== '业务异常',
    '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(noToken.body?.message)}`,
  );
  assert(
    adminProfile.body?.data?.passwordHash === undefined,
    'A5 出参**不含 passwordHash**（口令哈希绝不出网关）',
  );

  const userProfile = await call('GET', '/auth/profile', { token: u.token });
  assert(
    userProfile.body?.code === 0 && userProfile.body?.data?.id === u.userId,
    'A5（用户主体）→ 按 typ 分流返回用户资料（同一路径服务两套主体）',
    `id=${userProfile.body?.data?.id}`,
  );

  const logout = await call('POST', '/auth/logout', { token: adminToken });
  assert(
    logout.body?.code === 0 && logout.body?.data === null,
    'A4 登出 → code 0 / data null（服务端无状态，仅前端清态）',
    `code=${logout.body?.code}`,
  );
  const afterLogout = await call('GET', '/auth/profile', { token: adminToken });
  assert(
    afterLogout.body?.code === 0,
    'A4 登出**不吊销令牌**（JWT 无状态；明文记录此非缺陷，避免后人反复「修」）',
    `code=${afterLogout.body?.code}`,
  );

  // ==========================================================================
  // §6 D51 账号列表
  // ==========================================================================
  log('\n§6 D51 账号列表');

  const list = await call('GET', '/admin/system/accounts', { token: adminToken });
  assert(
    list.body?.code === 0 && list.body?.data?.total >= 3,
    'D51 账号列表返回分页结构（total ≥ 3 个种子账号）',
    `total=${list.body?.data?.total}`,
  );
  assert(
    !JSON.stringify(list.body?.data ?? {}).includes('passwordHash'),
    'D51 列表**不含 passwordHash**（整个响应体里搜不到该字段）',
  );
  const listItem = list.body?.data?.list?.[0];
  assert(
    !!listItem?.roleLabel && Array.isArray(listItem?.menus),
    'D51 每行带 roleLabel 与 menus（账号管理页可直接预览该角色可见菜单）',
    `roleLabel=${listItem?.roleLabel} menus=${listItem?.menus?.length} 项`,
  );

  const filtered = await call('GET', '/admin/system/accounts?role=supplier', { token: adminToken });
  assert(
    filtered.body?.code === 0 &&
      filtered.body?.data?.list?.every((x) => x.role === 'supplier') &&
      (filtered.body?.data?.list ?? []).length >= 1,
    'D51 按 role=supplier 过滤有效（且供应商行带 supplierName）',
    `count=${filtered.body?.data?.list?.length}`,
  );

  // ==========================================================================
  // §7 D52 新增账号
  // ==========================================================================
  log('\n§7 D52 新增账号');

  const created = await call('POST', '/admin/system/accounts', {
    token: adminToken,
    body: { username: userA, password: PWD, role: 'operator', realName: 'e2e 运营' },
  });
  assert(
    created.body?.code === 0 && created.body?.data?.role === 'operator',
    'D52 新增 operator 账号成功',
    `id=${created.body?.data?.id}`,
  );
  assert(
    created.body?.data?.passwordHash === undefined,
    'D52 返回体**不含 passwordHash**（只回账号视图）',
  );
  const newId = created.body?.data?.id;

  const dup = await call('POST', '/admin/system/accounts', {
    token: adminToken,
    body: { username: userA, password: PWD, role: 'operator' },
  });
  assert(
    dup.body?.code === 20009,
    'D52 登录名重复 → 20009（不静默创建第二个同名账号）',
    `code=${dup.body?.code}`,
  );
  assert(
    typeof dup.body?.message === 'string' &&
      dup.body.message !== '' &&
      dup.body.message !== '业务异常',
    '错误码 20009 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(dup.body?.message)}`,
  );

  const supNoBind = await call('POST', '/admin/system/accounts', {
    token: adminToken,
    body: { username: `${userA}_s`, password: PWD, role: 'supplier' },
  });
  assert(
    supNoBind.body?.code === 10001,
    'D52 role=supplier 却缺 supplierId → 10001（否则该账号登录后处处空白，形同故障）',
    `code=${supNoBind.body?.code} msg=${supNoBind.body?.message}`,
  );

  const weakPwd = await call('POST', '/admin/system/accounts', {
    token: adminToken,
    body: { username: `${userA}_w`, password: '12345678', role: 'operator' },
  });
  assert(
    weakPwd.body?.code === 10001,
    'D52 纯数字弱口令（12345678）→ 10001（口令需同时含字母与数字）',
    `code=${weakPwd.body?.code}`,
  );
  assert(
    typeof weakPwd.body?.message === 'string' &&
      weakPwd.body.message !== '' &&
      weakPwd.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(weakPwd.body?.message)}`,
  );

  const hashRow = readDb('SELECT password_hash FROM ab_admin_user WHERE username = ?', [userA]);
  assert(
    typeof hashRow?.password_hash === 'string' && hashRow.password_hash.startsWith('scrypt:'),
    'D52 口令以 `scrypt:<salt>:<hash>` 入库（非明文、非 dev_plain 占位）',
    `prefix=${String(hashRow?.password_hash).slice(0, 7)}`,
  );

  // 登录一次，拿到「将被吊销」的令牌
  const opLogin = await adminLogin(userA, PWD);
  assert(
    opLogin.code === 0 && opLogin.account?.role === 'operator' && !!opLogin.token,
    'D52 新账号可立即登录（scrypt 校验通路打通）',
    `code=${opLogin.code}`,
  );
  /**
   * ⚠️ 判据修正（2026-10-03）：原判据是「不含**任何** `/system/`」，随 10-02 的
   *    `OPERATOR_EXTRA_MENUS` 引入 `/system/queue` 后**恒红** —— 那条断言写在 09-15，
   *    当时还没有这个例外。
   *
   *    代码侧是对的：`QueueAdminController` 的 `@Roles` 本就含 `operator`
   *    （运维要第一时间知道退款任务在重试），菜单必须跟着放行，否则「能调但进不去」。
   *    故正确判据不是「一个 /system/ 都没有」，而是「**只有**那个刻意放行的例外」——
   *    这样既守住「运营不进系统管理」，又能盯住将来有人把别的 /system/* 漏给运营。
   */
  const opMenus = opLogin.account?.menus ?? [];
  const opSystemMenus = (opMenus.filter((m) => m.startsWith('/system/')) ?? []).slice().sort();
  // ⭐ 期望值必须与真源 `common/constants/admin-role.ts::OPERATOR_EXTRA_MENUS` 同步：
  //    「/system/ 下运营该看的」目前是 queue（队列状态）、sales-pause（一键停售）与
  //    download-center（下载中心，2026-11-21 加），三者控制器类级 `@Roles` 都**含 operator**
  //    （写端点仍收窄到 super_admin/admin）。
  //    写死三项而非必须 >0：将来有人把别的 /system/* 漏给运营，这里照样报红。
  const OPERATOR_EXTRA_MENUS = ['/system/download-center', '/system/queue', '/system/sales-pause'].sort();
  assert(
    opMenus.length > 0 &&
      opSystemMenus.length === OPERATOR_EXTRA_MENUS.length &&
      opSystemMenus.join(',') === OPERATOR_EXTRA_MENUS.join(','),
    'D52 operator 菜单 = 运营菜单去掉 /system/*，仅保留刻意放行的 queue / sales-pause / download-center',
    `menus=${opMenus.length} 项 · /system/ 命中=${JSON.stringify(opSystemMenus)}`,
  );
  const opToken = opLogin.token;

  // ==========================================================================
  // §8 失败锁定（用新账号跑，不污染 admin）
  // ==========================================================================
  log('\n§8 后台登录失败锁定');

  for (let i = 0; i < 5; i++) {
    await adminLogin(userA, 'definitely-wrong');
  }
  const lockedNow = await adminLogin(userA, 'definitely-wrong');
  assert(
    lockedNow.code === 20005 && /锁定/.test(String(lockedNow.message)),
    'A2 连续失败达阈值 → 20005 且文案变为「已锁定 15 分钟」',
    `code=${lockedNow.code} msg=${lockedNow.message}`,
  );

  const lockedWithRightPwd = await adminLogin(userA, PWD);
  assert(
    lockedWithRightPwd.code === 20005,
    'A2 锁定期内**即使口令正确**也拒绝（锁定闸门先于口令校验，否则响应差异会变成密码 oracle）',
    `code=${lockedWithRightPwd.code}`,
  );
  assert(
    typeof lockedWithRightPwd?.message === 'string' &&
      lockedWithRightPwd.message !== '' &&
      lockedWithRightPwd.message !== '业务异常',
    '错误码 20005 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(lockedWithRightPwd?.message)}`,
  );

  // ==========================================================================
  // §9 D53 编辑停用 + 令牌吊销
  // ==========================================================================
  log('\n§9 D53 编辑停用 / 令牌吊销');

  const opCanList = await call('GET', '/admin/system/accounts', { token: opToken });
  assert(
    opCanList.body?.code === 10003,
    'D51 operator 打系统管理 → 10003（连自己账号列表都看不到，@Roles 未放行 operator）',
    `code=${opCanList.body?.code}`,
  );
  assert(
    typeof opCanList.body?.message === 'string' &&
      opCanList.body.message !== '' &&
      opCanList.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(opCanList.body?.message)}`,
  );

  const disable = await call('PUT', `/admin/system/accounts/${newId}`, {
    token: adminToken,
    body: { status: 2 },
  });
  assert(
    disable.body?.code === 0 && disable.body?.data?.status === 2,
    'D53 停用账号成功（status=2）',
    `status=${disable.body?.data?.status}`,
  );

  const revoked = await call('GET', '/admin/system/roles', { token: opToken });
  assert(
    revoked.body?.code === 10002,
    'D53 停用后**旧令牌打后台业务端点立即失效** → 10002（AdminGuard 比对 iat 与吊销标记，把 12h 滞留窗口压到 0）',
    `code=${revoked.body?.code} msg=${revoked.body?.message}`,
  );
  assert(
    typeof revoked.body?.message === 'string' &&
      revoked.body.message !== '' &&
      revoked.body.message !== '业务异常',
    '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(revoked.body?.message)}`,
  );
  assert(
    revoked.body?.code !== 10003,
    'D53 吊销检查**先于** @Roles 白名单（否则 operator 的 10003 会掩盖吊销判定，令人误以为「只是权限不够」）',
    `code=${revoked.body?.code}`,
  );

  // A5 是「主体无关端点」（不在 /admin/* 路径下，JwtAuthGuard 不做单边拦截），
  // 因此它**绕过 AdminGuard** 的吊销校验，改由 adminProfile 自己每次查库判状态。
  // 两条路径防护点不同但结论一致（令牌已失效），故分别断言。
  const revokedProfile = await call('GET', '/auth/profile', { token: opToken });
  assert(
    revokedProfile.body?.code === 20006,
    'D53 停用后旧令牌打 A5 → 20006（A5 每次查库，是独立于 AdminGuard 的第二条防线）',
    `code=${revokedProfile.body?.code} msg=${revokedProfile.body?.message}`,
  );
  assert(
    typeof revokedProfile.body?.message === 'string' &&
      revokedProfile.body.message !== '' &&
      revokedProfile.body.message !== '业务异常',
    '错误码 20006 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(revokedProfile.body?.message)}`,
  );

  const disabledLogin = await adminLogin(userA, PWD);
  assert(
    disabledLogin.code === 20005,
    'A2 被停用账号登录 → 20005（该账号因前面的锁定用例仍在锁定期，锁定闸门先命中）',
    `code=${disabledLogin.code}`,
  );
  assert(
    typeof disabledLogin?.message === 'string' &&
      disabledLogin.message !== '' &&
      disabledLogin.message !== '业务异常',
    '错误码 20005 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(disabledLogin?.message)}`,
  );

  // 另起一个账号单独验证「停用 → 20006」
  const createdB = await call('POST', '/admin/system/accounts', {
    token: adminToken,
    body: { username: userB, password: PWD, role: 'viewer', realName: 'e2e 只读' },
  });
  const idB = createdB.body?.data?.id;
  await call('PUT', `/admin/system/accounts/${idB}`, { token: adminToken, body: { status: 2 } });
  const loginDisabled = await adminLogin(userB, PWD);
  assert(
    loginDisabled.code === 20006,
    'A2 口令正确但账号已停用 → 20006（此时才透露账号存在：运营需要明确反馈）',
    `code=${loginDisabled.code} msg=${loginDisabled.message}`,
  );

  // ==========================================================================
  // §10 三条防自锁规则
  // ==========================================================================
  log('\n§10 防自锁（20010）');

  const selfDisable = await call('PUT', `/admin/system/accounts/${seedAdmin.id}`, {
    token: adminToken,
    body: { status: 2 },
  });
  assert(
    selfDisable.body?.code === 20010,
    'D53 停用自己 → 20010（当场自锁在门外，只能改库救场）',
    `code=${selfDisable.body?.code}`,
  );
  assert(
    typeof selfDisable.body?.message === 'string' &&
      selfDisable.body.message !== '' &&
      selfDisable.body.message !== '业务异常',
    '错误码 20010 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(selfDisable.body?.message)}`,
  );

  const selfDemote = await call('PUT', `/admin/system/accounts/${seedAdmin.id}`, {
    token: adminToken,
    body: { role: 'viewer' },
  });
  assert(
    selfDemote.body?.code === 20010,
    'D53 降级自己 → 20010（改完连账号管理菜单都没了）',
    `code=${selfDemote.body?.code}`,
  );
  assert(
    typeof selfDemote.body?.message === 'string' &&
      selfDemote.body.message !== '' &&
      selfDemote.body.message !== '业务异常',
    '错误码 20010 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(selfDemote.body?.message)}`,
  );

  // 注：第 ③ 条「不能动最后一个启用的 super_admin」在**当前种子下不可独立触发** ——
  //     唯一的超管就是操作人自己，必先被 ①② 拦下。它是超管≥2 时的防线，
  //     由单测覆盖分支语义，这里不断言（避免制造一个永远跑不到的用例）。
  const adminStillActive = readDb('SELECT status, role FROM ab_admin_user WHERE id = ?', [
    seedAdmin.id,
  ]);
  assert(
    Number(adminStillActive?.status) === 1 && adminStillActive?.role === 'super_admin',
    'D53 两次被拒后 admin 账号**未被改动**（拒绝是真拒绝，不是「先写后报错」）',
    `status=${adminStillActive?.status} role=${adminStillActive?.role}`,
  );

  // 正常路径：改名不涉及角色 → 不应触发吊销
  const renameOk = await call('PUT', `/admin/system/accounts/${idB}`, {
    token: adminToken,
    body: { realName: 'e2e 只读（已改名）' },
  });
  assert(
    renameOk.body?.code === 0 && renameOk.body?.data?.name === 'e2e 只读（已改名）',
    'D53 仅改姓名 → 成功且**不写吊销标记**（权限未变就不必踢人）',
    `name=${renameOk.body?.data?.name}`,
  );

  // ==========================================================================
  // §10b C1 授权边界：只有 super_admin 能授予 / 撤销 super_admin
  // ==========================================================================
  // 背景：`@Roles('super_admin','admin')` 挂在**类**上，而 `ADMIN_ROLES`（= Object.keys(ROLE_MENUS)）
  //   里**含** `super_admin` ⇒ 缺此闸门时，一个 `admin` 可以把任意账号（含自己）改成超管，
  //   一举绕过全部角色边界，且改动**永久生效**（不是临时越权）。
  //   ⚠️ 种子只有 super_admin / finance / supplier，**没有 admin 角色账号** ⇒ 先自建一个把面打开。
  //   本段两个方向都验：**违规必须红**（20010）**且合规必须绿**（超管同动作成功）——
  //   只验「会红」不验「会绿」的检查，等于没有检查。
  log('\n§10b C1 授权边界（20010 第 ④ 条）');

  const mkAdminC = await call('POST', '/admin/system/accounts', {
    token: adminToken,
    body: { username: userC, password: PWD, role: 'admin', realName: 'e2e 管理员' },
  });
  const idC = mkAdminC.body?.data?.id;
  assert(
    mkAdminC.body?.code === 0 && mkAdminC.body?.data?.role === 'admin',
    '前置：超管令牌建一个 admin 账号成功（种子无 admin 角色 → 本步把提权面打开）',
    `code=${mkAdminC.body?.code} id=${idC}`,
  );

  const adminCLogin = await adminLogin(userC, PWD);
  const adminCToken = adminCLogin.token;
  const adminCSysMenus = (adminCLogin.account?.menus ?? []).filter((m) => m.startsWith('/system/'));
  assert(
    adminCLogin.code === 0 &&
      adminCLogin.account?.role === 'admin' &&
      !!adminCToken &&
      adminCSysMenus.length > 0,
    '前置：该 admin 可登录，且菜单**含 `/system/*`** → 提权面在前端 UI 里也点得到（不只是 API）',
    `role=${adminCLogin.account?.role} sysMenus=${JSON.stringify(adminCSysMenus)}`,
  );

  // ④-a 授予方向：把**已有账号**改成超管
  const grantByAdmin = await call('PUT', `/admin/system/accounts/${idB}`, {
    token: adminCToken,
    body: { role: 'super_admin' },
  });
  assert(
    grantByAdmin.body?.code === 20010,
    'C1 ④-a admin 把已有账号提为超管 → 20010（否则等于绕开全部角色边界）',
    `code=${grantByAdmin.body?.code} msg=${grantByAdmin.body?.message}`,
  );

  // ④-b 创建方向：直接造一个新的超管账号
  const makeSuperByAdmin = await call('POST', '/admin/system/accounts', {
    token: adminCToken,
    body: { username: `${userC}_sup`, password: PWD, role: 'super_admin' },
  });
  assert(
    makeSuperByAdmin.body?.code === 20010,
    'C1 ④-b admin 直接创建一个超管账号 → 20010（否则可先造超管、再用它完成提权）',
    `code=${makeSuperByAdmin.body?.code} msg=${makeSuperByAdmin.body?.message}`,
  );

  // 正向对照：**同一个动作**换成超管令牌必须成功（有绿才有红的意义）
  const secondSuper = await call('POST', '/admin/system/accounts', {
    token: adminToken,
    body: {
      username: `${userC}_sup2`,
      password: PWD,
      role: 'super_admin',
      realName: 'e2e 第二超管',
    },
  });
  const idSup2 = secondSuper.body?.data?.id;
  assert(
    secondSuper.body?.code === 0 && secondSuper.body?.data?.role === 'super_admin',
    'C1 正向对照：超管令牌建超管账号**成功**（同上两个动作在 admin 令牌下必须是 20010）',
    `code=${secondSuper.body?.code} id=${idSup2}`,
  );

  // ④-c 撤销方向：必须先让「启用超管」≥ 2，否则会被规则 ③「最后一个超管」抢先命中 ——
  //      那样本断言就是**因为错误的原因而通过**（code 相同、根因不同），是最难发现的自欺。
  const activeSupers = readDb(
    "SELECT COUNT(*) AS n FROM ab_admin_user WHERE role = 'super_admin' AND status = 1",
  );
  assert(
    Number(activeSupers?.n) >= 2,
    'C1 隔离前提：启用超管数 ≥ 2 ⇒ 规则 ③ 在下一步不可能命中，故 20010 只可能来自第 ④ 条',
    `启用超管数=${activeSupers?.n}`,
  );

  const disableSuperByAdmin = await call('PUT', `/admin/system/accounts/${idSup2}`, {
    token: adminCToken,
    body: { status: 2 },
  });
  assert(
    disableSuperByAdmin.body?.code === 20010,
    `C1 ④-c admin 停用超管 → 20010（此时启用超管=${activeSupers?.n} ≥ 2，规则 ③ 已排除，必为第 ④ 条）`,
    `code=${disableSuperByAdmin.body?.code} msg=${disableSuperByAdmin.body?.message}`,
  );

  const demoteSuperByAdmin = await call('PUT', `/admin/system/accounts/${idSup2}`, {
    token: adminCToken,
    body: { role: 'viewer' },
  });
  assert(
    demoteSuperByAdmin.body?.code === 20010,
    'C1 ④-c admin 把超管降级 → 20010（撤销方向的另一半：夺权，不是降级自己）',
    `code=${demoteSuperByAdmin.body?.code} msg=${demoteSuperByAdmin.body?.message}`,
  );

  // 边界：闸门只判「角色是否等于 super_admin」，**不该**管与权限无关的字段
  const renameSuperByAdmin = await call('PUT', `/admin/system/accounts/${idSup2}`, {
    token: adminCToken,
    body: { realName: 'e2e 第二超管（被改名）' },
  });
  assert(
    renameSuperByAdmin.body?.code === 0,
    'C1 边界正确：admin 改超管的**姓名仍可**（闸门不误伤与权限无关的字段，否则是过度封锁）',
    `code=${renameSuperByAdmin.body?.code} name=${renameSuperByAdmin.body?.data?.name}`,
  );

  // 落库复核：被拒的停用 / 降级**一个字段都没写进去**
  const sup2Row = readDb('SELECT role, status, real_name FROM ab_admin_user WHERE id = ?', [
    idSup2,
  ]);
  assert(
    sup2Row?.role === 'super_admin' &&
      Number(sup2Row?.status) === 1 &&
      sup2Row?.real_name === 'e2e 第二超管（被改名）',
    'C1 被拒的停用 / 降级**均无副作用**（拒绝是真拒绝，不是「先写后报错」）',
    `role=${sup2Row?.role} status=${sup2Row?.status} name=${sup2Row?.real_name}`,
  );

  // 收尾：删掉本段自建的第二超管，别让每次 e2e 都往库里留一个**启用中的超管**
  writeDb('DELETE FROM ab_admin_user WHERE id = ?', [idSup2]);
  const supersAfterClean = readDb(
    "SELECT COUNT(*) AS n FROM ab_admin_user WHERE role = 'super_admin' AND status = 1",
  );
  assert(
    Number(supersAfterClean?.n) === 1,
    'C1 收尾：清掉自建第二超管后启用超管回到 **1**（本段不向库中留脏）',
    `启用超管数=${supersAfterClean?.n}`,
  );

  // ==========================================================================
  // §11 D54 / D55 角色矩阵
  // ==========================================================================
  log('\n§11 D54 角色矩阵 / D55 一期不支持');

  const roles = await call('GET', '/admin/system/roles', { token: adminToken });
  const roleList = roles.body?.data?.list ?? [];
  assert(
    roles.body?.code === 0 && roleList.length === 7,
    'D54 角色矩阵返回 7 个内置角色（super_admin/admin/operator/finance/viewer/supplier/staff）',
    `count=${roleList.length}`,
  );
  // ⭐ 2026-12-08：`staff`（现场员工）是新增角色，断言必须跟着枚举走 ——
  //    只改数量不改内容的话，等哪天 staff 被误塞进一个后台菜单，这条仍然全绿。
  const staffMenus = roleList.find((r) => r.role === 'staff')?.menus ?? [];
  assert(
    staffMenus.length === 1 && staffMenus[0] === '/staff/delivery',
    'D54 现场员工只有 `/staff/delivery` 一项（多一项就等于把后台页面给了他）',
    `staffMenus=${JSON.stringify(staffMenus)}`,
  );
  const supplierMenus = roleList.find((r) => r.role === 'supplier')?.menus ?? [];
  assert(
    roleList.find((r) => r.role === 'super_admin')?.menus?.includes('*') &&
      supplierMenus.length === 6 &&
      supplierMenus.includes('/supplier/settlement') &&
      !supplierMenus.includes('/supplier/packing') &&
      supplierMenus.every((m) => m === '/dashboard' || m.startsWith('/supplier/')),
    'D54 矩阵内容正确（超管通配；供应商 **6** 项且每一项都在 `/supplier/*` 内 —— M4-0 起 `/supplier/packing` 已移除，角色矩阵与前端 `SUPPLIER_NAV` 必须逐项对齐）',
    `supplierMenus=${JSON.stringify(supplierMenus)}`,
  );
  assert(
    roleList.every((r) => r.isSystem === true) && !!roles.body?.data?.note,
    'D54 全部标为系统内置，并附「一期不支持在线改权限」的口径说明',
  );

  const d55 = await call('PUT', '/admin/system/roles/operator', {
    token: adminToken,
    body: {},
  });
  assert(
    d55.body?.code === 10001,
    'D55 一期**明确不支持** → 10001（而非返回「保存成功」的假象：权限改了却不生效最危险）',
    `code=${d55.body?.code}`,
  );
  assert(
    typeof d55.body?.message === 'string' &&
      d55.body.message !== '' &&
      d55.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(d55.body?.message)}`,
  );

  // ==========================================================================
  // §12 D56 操作日志（含脱敏）
  // ==========================================================================
  log('\n§12 D56 操作日志');

  const logs = await call('GET', '/admin/system/logs?pageSize=100', { token: adminToken });
  const logRows = logs.body?.data?.list ?? [];
  assert(
    logs.body?.code === 0 && logRows.length >= 4,
    'D56 操作日志可查（前面 D52/D53 的写操作已落库）',
    `count=${logRows.length}`,
  );

  const createLog = logRows.find((r) => r.action === '新增后台账号');
  assert(
    !!createLog && createLog.operatorName === '超级管理员' && createLog.module === 'system',
    'D56 日志带操作人姓名与角色（左连 ab_admin_user）',
    `operator=${createLog?.operatorName}/${createLog?.operatorRoleLabel}`,
  );

  const rawLogText = JSON.stringify(logRows.map((r) => r.requestData));
  assert(
    rawLogText.includes('[redacted]') && !rawLogText.includes(PWD),
    'D56 请求体里的口令**已脱敏**（出现 [redacted]，且全量日志里搜不到明文口令）',
    `hasRedacted=${rawLogText.includes('[redacted]')}`,
  );

  const failedLog = logRows.find((r) => r.failed === true);
  assert(
    !!failedLog,
    'D56 失败的请求**也记日志**（审计要回答「谁试图做了什么但被拒」）',
    `action=${failedLog?.action} code=${failedLog?.responseData?.error?.code}`,
  );

  const byOperator = await call('GET', `/admin/system/logs?operatorId=${seedAdmin.id}`, {
    token: adminToken,
  });
  assert(
    byOperator.body?.code === 0 &&
      (byOperator.body?.data?.list ?? []).every((r) => r.operatorId === seedAdmin.id),
    'D56 按 operatorId 过滤有效',
    `count=${byOperator.body?.data?.list?.length}`,
  );

  const operators = logs.body?.data?.operators ?? [];
  assert(
    operators.length >= 3 && operators.every((o) => !!o.roleLabel),
    'D56 出参带 operators 下拉（含 roleLabel）',
    `count=${operators.length}`,
  );

  const seeded = readDb('SELECT COUNT(*) AS n FROM ab_operation_log');
  assert(Number(seeded?.n) >= 4, 'D56 直查 ab_operation_log 有记录（非内存态）', `n=${seeded?.n}`);

  // ==========================================================================
  // §13 A3 刷新令牌
  // ==========================================================================
  log('\n§13 A3 刷新令牌');

  const refreshed = await call('POST', '/auth/refresh', { body: { refreshToken: adminRefresh } });
  assert(
    refreshed.body?.code === 0 && !!refreshed.body?.data?.token,
    'A3 用 refreshToken 换取新令牌成功',
    `code=${refreshed.body?.code}`,
  );
  const newToken = refreshed.body?.data?.token;
  const newTokenWorks = await call('GET', '/auth/profile', { token: newToken });
  assert(
    newTokenWorks.body?.code === 0 && newTokenWorks.body?.data?.menus?.includes('*'),
    'A3 新令牌可正常访问（且带上最新 menus）',
    `code=${newTokenWorks.body?.code}`,
  );

  const accessAsRefresh = await call('POST', '/auth/refresh', {
    body: { refreshToken: adminToken },
  });
  assert(
    accessAsRefresh.body?.code === 10003,
    'A3 用 **access token** 调刷新接口 → 10003（否则「快过期的令牌换新令牌」= 永不过期）',
    `code=${accessAsRefresh.body?.code}`,
  );
  assert(
    typeof accessAsRefresh.body?.message === 'string' &&
      accessAsRefresh.body.message !== '' &&
      accessAsRefresh.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(accessAsRefresh.body?.message)}`,
  );

  const refreshOnBusiness = await call('GET', '/admin/system/accounts', { token: adminRefresh });
  assert(
    refreshOnBusiness.body?.code === 10002,
    'A3 刷新令牌**不能**当访问令牌用（rt=true 在守卫里被拦）',
    `code=${refreshOnBusiness.body?.code}`,
  );
  assert(
    typeof refreshOnBusiness.body?.message === 'string' &&
      refreshOnBusiness.body.message !== '' &&
      refreshOnBusiness.body.message !== '业务异常',
    '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(refreshOnBusiness.body?.message)}`,
  );

  const badRefresh = await call('POST', '/auth/refresh', { body: { refreshToken: 'not-a-jwt' } });
  assert(
    badRefresh.body?.code === 10002,
    'A3 伪造 refreshToken → 10002',
    `code=${badRefresh.body?.code}`,
  );
  assert(
    typeof badRefresh.body?.message === 'string' &&
      badRefresh.body.message !== '' &&
      badRefresh.body.message !== '业务异常',
    '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(badRefresh.body?.message)}`,
  );

  // ==========================================================================
  // §14 M3-2 套餐编排 D1–D7
  // ==========================================================================
  log('\n§14 M3-2 套餐编排（D1–D7）');

  const d0 = bjToday();
  const dPlus1 = addDaysStr(d0, 1); // 种子里 5 个楼群都已排期（3 active + 2 pending）
  const dPlus3 = addDaysStr(d0, 3); // 空白日，用于 D2/D4/D5
  const dPlus4 = addDaysStr(d0, 4);
  const dPlus5 = addDaysStr(d0, 5);
  const dMinus1 = addDaysStr(d0, -1); // 已截单日，用于 30013

  // ---------------------------------------------------------- D1 矩阵
  const matrix = await call('GET', `/admin/meal/matrix?startDate=${dPlus1}&endDate=${dPlus3}`, {
    token: adminToken,
  });
  const m = matrix.body?.data;
  assert(matrix.body?.code === 0 && m, 'D1 矩阵可查询', `code=${matrix.body?.code}`);

  assert(
    m?.cells?.length === m?.dates?.length * m?.groups?.length && m?.groups?.length === 5,
    'D1 返回**完整网格**（cells = dates × groups，空格子也在内 —— 空格子本身就是信息）',
    `dates=${m?.dates?.length} groups=${m?.groups?.length} cells=${m?.cells?.length}`,
  );

  const g1 = m?.groups?.find((x) => x.id === 1);
  assert(
    JSON.stringify(g1?.assignedBuildings) === '[1,2,4]' &&
      JSON.stringify(g1?.emptyBuildings) === '[3]',
    'D1 assignedBuildings / emptyBuildings 口径正确（国贸组：C 座 status=2 → 未分配）',
    `assigned=${JSON.stringify(g1?.assignedBuildings)} empty=${JSON.stringify(g1?.emptyBuildings)}`,
  );

  const seededCell = m?.cells?.find((c) => c.mealDate === dPlus1 && c.groupId === 1);
  assert(
    seededCell?.assignmentId &&
      seededCell?.status === 'active' &&
      seededCell?.setMealName &&
      seededCell?.itemCount > 0,
    'D1 种子分配落在正确格子里（日期 × 楼群 → 套餐名 / 菜品数 / 状态）',
    `#${seededCell?.assignmentId} ${seededCell?.setMealName} status=${seededCell?.status}`,
  );

  const pendingCell = m?.cells?.find((c) => c.mealDate === dPlus1 && c.groupId === 4);
  assert(
    pendingCell?.status === 'pending' && pendingCell?.canPublish === true,
    'D1 pending（已排期未上架）与 active 在同一天并存 —— 两步分离是设计而非 bug',
    `status=${pendingCell?.status} canPublish=${pendingCell?.canPublish}`,
  );

  const stats = m?.stats;
  assert(
    stats?.assignedCells === 5 &&
      stats?.publishedCells === 3 &&
      stats?.emptyCells === stats.cellCount - stats.assignedCells,
    'D1 stats 自洽（已排期 5 / 已上架 3 / 未排期 = 总格 − 已排期）',
    `assigned=${stats?.assignedCells} published=${stats?.publishedCells} empty=${stats?.emptyCells}`,
  );

  const histMatrix = await call(
    'GET',
    `/admin/meal/matrix?startDate=${dMinus1}&endDate=${dPlus1}`,
    { token: adminToken },
  );
  const pastCells = (histMatrix.body?.data?.cells ?? []).filter((c) => c.cutoffPassed);
  assert(
    pastCells.length > 0 &&
      pastCells.some((c) => c.assignmentId) &&
      pastCells.every((c) => c.canPublish === false),
    'D1 已过截单的格子 canPublish=false（UI 靠这个把「上架」按钮置灰）',
    `cutoffPassed=${pastCells.length} withAssignment=${
      pastCells.filter((c) => c.assignmentId).length
    } canPublishTrue=${pastCells.filter((c) => c.canPublish).length}`,
  );
  assert(
    (matrix.body?.data?.note ?? '').includes('emptyBuildings'),
    'D1 出参带 note 说明口径（前端不用猜 assignedBuildings 是什么意思）',
  );

  // ---------------------------------------------------------- 选择器（D7 前置）
  const dishOpts = await call('GET', '/admin/meal/dishes', { token: adminToken });
  assert(
    dishOpts.body?.code === 0 &&
      dishOpts.body?.data?.list?.length > 0 &&
      dishOpts.body?.data?.list?.every((d) => d.status === 1),
    'D7 前置 · 菜品选择器**只回上架菜品**（选到已下架的菜，提交必被拒 —— 不如不给选）',
    `total=${dishOpts.body?.data?.total}`,
  );
  assert(
    (dishOpts.body?.data?.slots ?? []).length === 5,
    'D7 前置 · 档位选项由**服务端下发**（端上不维护第二份「1=主荤…」映射）',
    `slots=${JSON.stringify(dishOpts.body?.data?.slots)}`,
  );
  const dcOpts = await call('GET', '/admin/meal/distribution-centers', { token: adminToken });
  assert(
    dcOpts.body?.code === 0 && dcOpts.body?.data?.list?.length >= 4,
    'D2/D3 前置 · 集散中心选择器可选',
    `total=${dcOpts.body?.data?.total}`,
  );

  // ---------------------------------------------------------- D2 创建
  const createP = await call('POST', '/admin/meal/assignments', {
    token: adminToken,
    body: { mealDate: dPlus3, buildingGroupId: 1, setMealId: 1, distributionCenterId: 1 },
  });
  assert(
    createP.body?.code === 0 && createP.body?.data?.status === 'pending',
    'D2 创建出来的是 **pending 未上架**（创建 ≠ 开团，两步分离）',
    `code=${createP.body?.code} status=${createP.body?.data?.status}`,
  );
  assert(
    createP.body?.data?.publishAt === null && !!createP.body?.data?.cutoffAt,
    'D2 pending 阶段不写 publishAt（它记录「实际开团时刻」），但先冗余落 cutoffAt',
    `publishAt=${createP.body?.data?.publishAt} cutoffAt=${createP.body?.data?.cutoffAt}`,
  );
  const pId = createP.body?.data?.id;

  const dupCreate = await call('POST', '/admin/meal/assignments', {
    token: adminToken,
    body: { mealDate: dPlus3, buildingGroupId: 1, setMealId: 1 },
  });
  assert(
    dupCreate.body?.code === 30011 && /编辑/.test(String(dupCreate.body?.message)),
    'D2 同「出餐日 × 楼群」重复创建 → 30011（唯一索引 uk_meal_assignment_date_group 的业务化）',
    `code=${dupCreate.body?.code} msg=${dupCreate.body?.message}`,
  );

  const badSetMeal = await call('POST', '/admin/meal/assignments', {
    token: adminToken,
    body: { mealDate: dPlus4, buildingGroupId: 1, setMealId: 999999 },
  });
  assert(
    badSetMeal.body?.code === 30008,
    'D2 套餐不存在 → 30008（不是 500，也不是「创建成功但查不到」）',
    `code=${badSetMeal.body?.code}`,
  );
  assert(
    typeof badSetMeal.body?.message === 'string' &&
      badSetMeal.body.message !== '' &&
      badSetMeal.body.message !== '业务异常',
    '错误码 30008 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(badSetMeal.body?.message)}`,
  );
  const badGroup = await call('POST', '/admin/meal/assignments', {
    token: adminToken,
    body: { mealDate: dPlus4, buildingGroupId: 999999, setMealId: 1 },
  });
  assert(badGroup.body?.code === 10004, 'D2 楼群不存在 → 10004', `code=${badGroup.body?.code}`);

  // ---------------------------------------------------------- D3 编辑
  const editOk = await call('PUT', `/admin/meal/assignments/${pId}`, {
    token: adminToken,
    body: { setMealId: 2, distributionCenterId: 2 },
  });
  assert(
    editOk.body?.code === 0 &&
      editOk.body?.data?.setMealId === 2 &&
      editOk.body?.data?.distributionCenterId === 2,
    'D3 只改「套餐 + 集散中心」成功',
    `setMealId=${editOk.body?.data?.setMealId} dc=${editOk.body?.data?.distributionCenterId}`,
  );
  assert(
    typeof badGroup.body?.message === 'string' &&
      badGroup.body.message !== '' &&
      badGroup.body.message !== '业务异常',
    '错误码 10004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(badGroup.body?.message)}`,
  );

  // ⚠️ 用**楼群 2** 而不是楼群 1：种子里 T-1（昨天）已经有楼群 1 的归档分配，
  //    再用楼群 1 建会撞唯一索引变成 30011，后面 30003 / 30013 两条断言会连锁失败。
  const pastP = await call('POST', '/admin/meal/assignments', {
    token: adminToken,
    body: { mealDate: dMinus1, buildingGroupId: 2, setMealId: 1 },
  });
  assert(
    pastP.body?.code === 0,
    'D2 建「过去日期」的分配是允许的（补录 / 复盘场景）',
    `code=${pastP.body?.code} msg=${pastP.body?.message}`,
  );
  const pastId = pastP.body?.data?.id;

  const editPast = await call('PUT', `/admin/meal/assignments/${pastId}`, {
    token: adminToken,
    body: { setMealId: 2 },
  });
  assert(
    editPast.body?.code === 30003,
    'D3 已截单的分配不可修改 → 30003（订单已产生，改套餐会让「用户买到的」≠「后台记的」）',
    `code=${editPast.body?.code}`,
  );
  assert(
    typeof editPast.body?.message === 'string' &&
      editPast.body.message !== '' &&
      editPast.body.message !== '业务异常',
    '错误码 30003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(editPast.body?.message)}`,
  );

  const editMissing = await call('PUT', '/admin/meal/assignments/999999', {
    token: adminToken,
    body: { setMealId: 2 },
  });
  assert(
    editMissing.body?.code === 30012,
    'D3 目标 id 不存在 → 30012',
    `code=${editMissing.body?.code}`,
  );
  assert(
    typeof editMissing.body?.message === 'string' &&
      editMissing.body.message !== '' &&
      editMissing.body.message !== '业务异常',
    '错误码 30012 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(editMissing.body?.message)}`,
  );

  // ---------------------------------------------------------- D4 上架 / 下架
  const pubPast = await call('POST', `/admin/meal/assignments/${pastId}/publish`, {
    token: adminToken,
    body: { action: 'publish' },
  });
  assert(
    pubPast.body?.code === 30013,
    'D4 **已过截单时刻不许上架** → 30013（放行 = 运营亲手造一个「看得见点不动」的套餐）',
    `code=${pubPast.body?.code}`,
  );
  assert(
    typeof pubPast.body?.message === 'string' &&
      pubPast.body.message !== '' &&
      pubPast.body.message !== '业务异常',
    '错误码 30013 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(pubPast.body?.message)}`,
  );

  const pubOk = await call('POST', `/admin/meal/assignments/${pId}/publish`, {
    token: adminToken,
    body: { action: 'publish' },
  });
  assert(
    pubOk.body?.code === 0 &&
      pubOk.body?.data?.status === 'active' &&
      !!pubOk.body?.data?.publishAt,
    'D4 publish：pending → active，并写 publishAt',
    `status=${pubOk.body?.data?.status}`,
  );
  const pubAgain = await call('POST', `/admin/meal/assignments/${pId}/publish`, {
    token: adminToken,
    body: { action: 'publish' },
  });
  assert(
    pubAgain.body?.code === 0 && pubAgain.body?.data?.status === 'active',
    'D4 重复上架**幂等**（运营双击按钮不该看到红字）',
    `code=${pubAgain.body?.code}`,
  );
  const badAction = await call('POST', `/admin/meal/assignments/${pId}/publish`, {
    token: adminToken,
    body: { action: 'nonsense' },
  });
  assert(
    badAction.body?.code === 10001,
    'D4 action 只接受 publish / unpublish → 其他值 10001',
    `code=${badAction.body?.code}`,
  );
  assert(
    typeof badAction.body?.message === 'string' &&
      badAction.body.message !== '' &&
      badAction.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(badAction.body?.message)}`,
  );

  // 上架 → 用户端可见（U1）。dPlus3 距离现在 ≥2 天，尚未到 T-1 14:00 开团时刻，
  // 因此 canOrder 应为 false 且文案是「开团时间」而**不是**「距截单不足」——
  // 这正是 M3-2 修掉的一个真缺陷（原写法只判 status，会把未开团说成快截单了）。
  const uDailyFuture = await call('GET', `/home/daily?mealDate=${dPlus3}`, { token: u.token });
  assert(
    uDailyFuture.body?.code === 0 && uDailyFuture.body?.data?.mealDate === dPlus3,
    'D4 上架后 U1 能查到该出餐日的套餐（后台改完，用户端下一个请求就看到）',
    `code=${uDailyFuture.body?.code}`,
  );
  assert(
    uDailyFuture.body?.data?.canOrder === false &&
      /开团/.test(String(uDailyFuture.body?.data?.reason)),
    'D4 未到开团时刻（T-1 14:00）时 U1 文案是「待开团」而非「距截单不足」',
    `canOrder=${uDailyFuture.body?.data?.canOrder} reason=${uDailyFuture.body?.data?.reason}`,
  );

  // 明日（已开团、未截单）这一格用种子 active 分配做「可见性开关」往返。
  // ⚠️ 不写死 `assignments/1`：种子的自增 id 取决于 sqlite_sequence 是否被重置，
  //    重复 seed 后就不是 1 了。从矩阵里取实际 id。
  const seedAsgId = seededCell?.assignmentId;
  const unpubSeed = await call('POST', `/admin/meal/assignments/${seedAsgId}/publish`, {
    token: adminToken,
    body: { action: 'unpublish' },
  });
  const uDailyOff = await call('GET', `/home/daily?mealDate=${dPlus1}`, { token: u.token });
  assert(
    unpubSeed.body?.code === 0 &&
      unpubSeed.body?.data?.status === 'pending' &&
      uDailyOff.body?.data?.canOrder === false &&
      /未开团/.test(String(uDailyOff.body?.data?.reason)),
    'D4 下架 → 用户端 canOrder=false 且文案为「今日未开团」',
    `status=${unpubSeed.body?.data?.status} reason=${uDailyOff.body?.data?.reason}`,
  );

  const repubSeed = await call('POST', `/admin/meal/assignments/${seedAsgId}/publish`, {
    token: adminToken,
    body: { action: 'publish' },
  });
  const uDailyOn = await call('GET', `/home/daily?mealDate=${dPlus1}`, { token: u.token });
  // ⚠️ 窗口感知（见 `inOrderWindowBj`）：窗口内看 `canOrder`，窗口外看「是否回到可下单前态」。
  //    两种分支都在证明同一件事 —— 上架后那一格**重新可见**（不是「今日未开团」）。
  const windowOpen = inOrderWindowBj();
  const onReason = String(uDailyOn.body?.data?.reason ?? '');
  const repubVisible = windowOpen
    ? uDailyOn.body?.data?.canOrder === true
    : uDailyOn.body?.data?.canOrder === false && /开团/.test(onReason) && !/未开团/.test(onReason);
  assert(
    repubSeed.body?.code === 0 && repubSeed.body?.data?.status === 'active' && repubVisible,
    'D4 重新上架 → 用户端 canOrder=true（可见性开关闭环，且已还原种子状态）',
    `canOrder=${uDailyOn.body?.data?.canOrder} reason=${onReason} bjWindow=${windowOpen}` +
      ` countdown=${uDailyOn.body?.data?.countdownSec}s`,
  );

  // ---------------------------------------------------------- D5 批量复制
  const copy1 = await call('POST', '/admin/meal/assignments/copy', {
    token: adminToken,
    body: { fromDate: dPlus3, targetDates: [dPlus4, dPlus5], buildingGroupIds: [1] },
  });
  assert(
    copy1.body?.code === 0 && copy1.body?.data?.createdCount === 2,
    'D5 批量复制：源日 → 两个目标日',
    `created=${copy1.body?.data?.createdCount}`,
  );
  assert(
    (copy1.body?.data?.created ?? []).every((c) => c.assignmentId > 0) &&
      (
        await call('GET', `/admin/meal/matrix?startDate=${dPlus4}&endDate=${dPlus4}`, {
          token: adminToken,
        })
      ).body?.data?.cells?.find((c) => c.groupId === 1)?.status === 'pending',
    'D5 复制出的分配**一律 pending**（绝不能把源日的 active 一起复制 —— 那会绕过 D4 开团）',
  );

  const copy2 = await call('POST', '/admin/meal/assignments/copy', {
    token: adminToken,
    body: { fromDate: dPlus3, targetDates: [dPlus4, dPlus5], buildingGroupIds: [1] },
  });
  assert(
    copy2.body?.code === 0 &&
      copy2.body?.data?.createdCount === 0 &&
      copy2.body?.data?.skippedCount === 2 &&
      (copy2.body?.data?.skipped ?? []).every((s) => s.reason === '已存在分配'),
    'D5 **不覆盖**已存在的分配 —— 跳过并在 skipped[] 说明（运营最怕「覆盖了我昨天调好的排期」）',
    `created=${copy2.body?.data?.createdCount} skipped=${copy2.body?.data?.skippedCount}`,
  );

  const copyPast = await call('POST', '/admin/meal/assignments/copy', {
    token: adminToken,
    body: { fromDate: dPlus3, targetDates: [dMinus1], buildingGroupIds: [1] },
  });
  assert(
    copyPast.body?.code === 0 &&
      copyPast.body?.data?.createdCount === 0 &&
      (copyPast.body?.data?.skipped ?? []).some((s) => s.reason === '已截单'),
    'D5 已截单的目标日跳过（给过去的日期补排餐没有意义）',
    `skipped=${JSON.stringify(copyPast.body?.data?.skipped)}`,
  );

  const copySelf = await call('POST', '/admin/meal/assignments/copy', {
    token: adminToken,
    body: { fromDate: dPlus3, targetDates: [dPlus3], buildingGroupIds: [1] },
  });
  assert(
    copySelf.body?.code === 0 && copySelf.body?.data?.createdCount === 0,
    'D5 目标日 = 源日 → 无操作（不报错，也不该算创建）',
    `created=${copySelf.body?.data?.createdCount}`,
  );

  const copyNoSource = await call('POST', '/admin/meal/assignments/copy', {
    token: adminToken,
    body: { fromDate: addDaysStr(d0, 20), targetDates: [dPlus4], buildingGroupIds: [1] },
  });
  assert(
    copyNoSource.body?.code === 30012,
    'D5 源日没有可复制的分配 → 30012',
    `code=${copyNoSource.body?.code}`,
  );
  assert(
    typeof copyNoSource.body?.message === 'string' &&
      copyNoSource.body.message !== '' &&
      copyNoSource.body.message !== '业务异常',
    '错误码 30012 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(copyNoSource.body?.message)}`,
  );

  // ---------------------------------------------------------- D6 模板库
  const tpls = await call('GET', '/admin/meal/templates?page=1&pageSize=50', { token: adminToken });
  const tpl1 = (tpls.body?.data?.list ?? []).find((t) => t.id === 1);
  assert(tpls.body?.code === 0 && !!tpl1, 'D6 模板库可查询', `total=${tpls.body?.data?.total}`);
  /**
   * ⚠️ **2026-12-04 起种子模板 1 / 2 已按现行构成修正**为「三菜 + 主食」
   *    （主件 / 辅品 / 素品 + slot5 米饭，见 `seed.ts` 的模板明细段）。
   *    改前它们是没有主食的**旧四档** `[1,2,3,4]`，而那正是「首页主食行整行不渲染」的现场：
   *    `splitStapleRow(rawItems)` 只认 `slot === 5` ⇒ `rice = null` ⇒ 端上 `v-if="daily.rice"` 整行消失。
   *    ⇒ 本行现在验的是**现行构成**的读取，不再是「旧数据兼容」。
   *
   * 旧数据兼容的覆盖**没有丢**，由紧随其后的两条承接：
   *   · 「存量旧四档仍可读」指向模板 3（故意保留的历史构成样本）；
   *   · 「必须有 slot5」是本缺陷的**直接回归守卫**。
   */
  const tpl1Slots = (tpl1?.items ?? []).map((i) => `${i.slot}:${i.slotLabel}`);
  assert(
    tpl1?.itemCount === 4 &&
      (tpl1?.items ?? []).length === 4 &&
      (tpl1?.items ?? []).every((i) => !!i.slotLabel) &&
      JSON.stringify((tpl1?.items ?? []).map((i) => i.slot)) === JSON.stringify([1, 2, 3, 5]),
    'D6 模板带菜品明细与档位文案（现行构成：三菜 + 主食 · 种子模板 1 已按 2026-11-26 口径修正）',
    `itemCount=${tpl1?.itemCount} items=${JSON.stringify(tpl1Slots)}`,
  );
  /**
   * ⛔ **本缺陷的直接回归守卫** —— 别删、别放宽、别改成「有 4 项就算过」。
   *
   * 端上首页「主食行」的唯一数据来源就是模板里的 `slot === 5`：
   *   `GET /home/daily` → `meal.service.ts` 的 `splitStapleRow(rawItems)` → 只认 `slot === 5` → `rice`。
   *
   * 一旦有人把种子模板 1 的 slot5 删掉、或退回 slot4（旧「一饭四菜」里的汤），
   * **没有任何接口会报错**：`rice` 变 `null`，端上 `v-if="daily.rice"` 整行静默不渲染。
   * 「静默功能丢失」只能靠这条断言守 —— 端上代码不在这条链路的测试范围里。
   */
  const tpl1Staple = (tpl1?.items ?? []).find((i) => i.slot === 5);
  assert(
    !!tpl1Staple && /随附/.test(String(tpl1Staple.slotLabel)),
    'D6 ⛔ 种子模板 1 必须有 slot5（随附 = 主食）—— 缺了它首页主食行整行不渲染，且接口不报错（静默功能丢失只能靠这条守）',
    `slots=${JSON.stringify((tpl1?.items ?? []).map((i) => i.slot))} staple=${JSON.stringify(tpl1Staple)}`,
  );
  /**
   * **存量旧四档仍可读**：模板 3（宫保鸡丁，`[1,2,3,4]`、明日 pending 未发布）**故意保留**旧构成，
   * 不跟着 1/2 一起改 —— 它验的是「后台模板库要把**不合新口径的历史模板**也照实列出来」：
   * 不得按新口径过滤、也不得报错。旧的「旧数据兼容」覆盖就落在这里。
   * ⛔ 谁把模板 3 也改成三菜 + 主食，本行立刻红 —— 换样本前先想清楚谁承接兼容覆盖。
   */
  const tpl3 = (tpls.body?.data?.list ?? []).find((t) => t.id === 3);
  const tpl3Slots = (tpl3?.items ?? []).map((i) => `${i.slot}:${i.slotLabel}`);
  assert(
    tpl3?.itemCount === 4 &&
      (tpl3?.items ?? []).length === 4 &&
      (tpl3?.items ?? []).every((i) => !!i.slotLabel) &&
      (tpl3?.items ?? []).some((i) => String(i.slotLabel) === '附品'),
    'D6 存量旧四档仍可读（模板 3 是故意保留的历史构成样本：后台模板库须照实列出不合新口径的模板）',
    `itemCount=${tpl3?.itemCount} items=${JSON.stringify(tpl3Slots)}`,
  );
  assert(
    typeof tpl1?.usedCount === 'number' && tpl1.usedCount >= 2,
    'D6 usedCount = 被多少个**未取消**的分配引用（模板库里最有用的一列）',
    `usedCount=${tpl1?.usedCount}`,
  );

  const tplFiltered = await call('GET', '/admin/meal/templates?keyword=红烧', {
    token: adminToken,
  });
  assert(
    tplFiltered.body?.code === 0 &&
      (tplFiltered.body?.data?.list ?? []).every((t) => String(t.name).includes('红烧')),
    'D6 keyword 过滤有效',
    `count=${tplFiltered.body?.data?.list?.length}`,
  );

  // ---------------------------------------------------------- D7 存为模板
  // ⚠️ 2026-11-26 起构成是「**三菜 + 主食**」（不是旧口径的「一饭四菜」）：
  //    必选档位 `REQUIRED_SLOTS=[1,2,3]`（主件/辅品/素品）各一道，
  //    外加**必填**的 slot 5（随附 = 主食，饭类缺它首页主食行整行不渲染）。
  //    slot 4（附品）已从必选里拿掉，**不再是被允许的档位**（见 `meal-template.ts` 的 `extra`）。
  //    故本用例入参 = 红烧肉 / 卤蛋 / 清炒时蔬 / 米饭（种子 item 13，`category='staple'`）。
  const newTpl = await call('POST', '/admin/meal/templates', {
    token: adminToken,
    body: {
      name: `E2E 套餐 ${stamp}`,
      oneLiner: 'e2e 自动生成',
      items: [
        { itemId: 1, slot: 1 },
        { itemId: 6, slot: 2 },
        { itemId: 4, slot: 3 },
        { itemId: 13, slot: 5 },
      ],
    },
  });
  assert(
    newTpl.body?.code === 0 && !!newTpl.body?.data?.id,
    'D7 存为模板成功（三菜 + 主食）',
    `id=${newTpl.body?.data?.id} code=${newTpl.body?.code} msg=${newTpl.body?.message}`,
  );
  assert(
    newTpl.body?.data?.costPriceFen === 1300,
    'D7 成本 = 各菜品**供价求和**（红烧肉 7.50 + 卤蛋 1.50 + 清炒时蔬 3.00 + 米饭 1.00 = 13.00）',
    `costPriceFen=${newTpl.body?.data?.costPriceFen}`,
  );
  assert(
    JSON.stringify((newTpl.body?.data?.items ?? []).map((i) => i.supplierId)) ===
      JSON.stringify([1, 3, 2, 10]),
    'D7 supplierId 由菜品**反查**（不由前端提交），且档位顺序与入参一致',
    `suppliers=${JSON.stringify(newTpl.body?.data?.items?.map((i) => i.supplierId))}`,
  );
  assert(
    newTpl.body?.data?.priceFen === 2580,
    'D7 未传 price → 回落系统配置售价（C1 锁定 ¥25.80）',
    `priceFen=${newTpl.body?.data?.priceFen}`,
  );

  // ---- 三菜 + 主食：缺档位 / 多出附品档 / 缺主食 都要被拦 ----
  const missingSlot = await call('POST', '/admin/meal/templates', {
    token: adminToken,
    body: { name: `E2E 缺档 ${stamp}`, items: [{ itemId: 1, slot: 1 }] },
  });
  assert(
    missingSlot.body?.code === 10001 && /三菜|缺少档位/.test(String(missingSlot.body?.message)),
    'D7 三菜 + 主食强制：只给 1 道 → 10001 且说明缺哪个档位',
    `code=${missingSlot.body?.code} msg=${missingSlot.body?.message}`,
  );

  // ① 多出**附品**档（slot 4）：2026-11-26 起必选由 [1,2,3,4] 收为 [1,2,3]，
  //    slot 4 不再是合法档位 —— 传了要被「多了不允许的档位 附品」拦掉。
  const extraSlot = await call('POST', '/admin/meal/templates', {
    token: adminToken,
    body: {
      name: `E2E 多档 ${stamp}`,
      items: [
        { itemId: 1, slot: 1 },
        { itemId: 6, slot: 2 },
        { itemId: 4, slot: 3 },
        { itemId: 13, slot: 5 },
        { itemId: 5, slot: 4 },
      ],
    },
  });
  assert(
    extraSlot.body?.code === 10001 && /附品/.test(String(extraSlot.body?.message)),
    'D7 三菜 + 主食强制：多出附品档（slot 4 已废止）→ 10001，文案点名「附品」',
    `code=${extraSlot.body?.code} msg=${extraSlot.body?.message}`,
  );

  // ② 缺**主食**档（slot 5）：饭类必填随附档 —— 三菜齐了但没挂米饭，「一饭」不成立。
  //    ⚠️ 这条与上面那条是**两个方向**：旧口径把 slot 5 当「禁止」，新口径把它当「必填」，
  //    只留一条断言就会漏掉「必填」这一半。
  const missingStaple = await call('POST', '/admin/meal/templates', {
    token: adminToken,
    body: {
      name: `E2E 缺主食 ${stamp}`,
      items: [
        { itemId: 1, slot: 1 },
        { itemId: 6, slot: 2 },
        { itemId: 4, slot: 3 },
      ],
    },
  });
  assert(
    missingStaple.body?.code === 10001 && /主食/.test(String(missingStaple.body?.message)),
    'D7 三菜 + 主食强制：三菜齐但缺随附档（没挂米饭）→ 10001，文案点名「主食」',
    `code=${missingStaple.body?.code} msg=${missingStaple.body?.message}`,
  );

  const dupDish = await call('POST', '/admin/meal/templates', {
    token: adminToken,
    body: {
      name: `E2E 重复菜 ${stamp}`,
      items: [
        { itemId: 1, slot: 1 },
        { itemId: 1, slot: 2 },
      ],
    },
  });
  assert(
    dupDish.body?.code === 10001,
    'D7 同一道菜重复占两个档位 → 10001（「两道素菜」得是两道**不同**的素菜）',
    `code=${dupDish.body?.code} msg=${dupDish.body?.message}`,
  );

  const offShelfDish = await call('POST', '/admin/meal/templates', {
    token: adminToken,
    body: { name: `E2E 下架菜 ${stamp}`, items: [{ itemId: 999999, slot: 1 }] },
  });
  assert(
    offShelfDish.body?.code === 30008,
    'D7 菜品不存在 → 30008（**优先于**构成校验：不能拿"缺了半荤"盖住"菜都不存在"）',
    `code=${offShelfDish.body?.code} msg=${offShelfDish.body?.message}`,
  );
  assert(
    typeof offShelfDish.body?.message === 'string' &&
      offShelfDish.body.message !== '' &&
      offShelfDish.body.message !== '业务异常',
    '错误码 30008 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(offShelfDish.body?.message)}`,
  );

  /**
   * ⚠️ 另存的**源模板**必须是「合法构成」（三菜 + 主食）—— 因为 `resolvePlanAndDishes`
   *    对 `sourceSetMealId` 这一支走的是**同一份**构成校验（新建 / 编辑 / 另存三处同源，
   *    见该方法的注释：「两个调用点必须走同一份实现」）。
   *
   * ## 拿种子模板当源会 10001，根因是一个**独立的种子数据缺陷** —— ✅ 2026-12-04 已修
   *
   * 📌 **修了什么**：种子模板 1（红烧肉）/ 2（东坡肉）的明细已按现行构成改为「三菜 + 主食」——
   *    原来那第四项 `itemId 7`（酸辣汤，slot 4）换成了 `itemId 13`（米饭，slot 5），
   *    `costPrice` 同步为逐菜供价求和（13.00 / 14.00）。缺陷现场是端上首页「主食行」整行
   *    静默不渲染（`splitStapleRow` 只认 `slot === 5`，接口不报错），回归守卫见 D6 的
   *    「⛔ 种子模板 1 必须有 slot5」那条。
   *
   * ## 那为什么本段**仍然**拿 `newTpl` 当源、不改成拿模板 1？
   *
   * 因为模板 **3–7 仍是旧四档** `[1,2,3,4]`（#4 清真牛肉连 slot2 都没有，只有 `[1,3,4]`），
   * 而它们是**故意保留的存量样本**（D6 靠模板 3 验「后台模板库要把不合新口径的历史模板
   * 也照实列出来」）。对它们来说结论不变：
   *   · slot4 已**不在允许档位内** ⇒ 判「多了不允许的档位」（`SET_MEAL_COMPOSITION.requiredSlots=[1,2,3]`
   *     + `stapleRequiredFor=['meal']`，真源 `packages/shared-utils/src/biz.ts`）；
   *   · 缺 slot5 ⇒ 判「缺少随附档位（随附）」。
   *
   * 「拿当前合法的模板当源」本来就是这个用例要验的姿势：源由**当次构造**（`newTpl` =
   * 红烧肉 / 卤蛋 / 清炒时蔬 / 米饭）给出，不依赖种子里某个模板恰好合法 —— 种子再调整，
   * 本段都不该跟着抖。⛔ 别改成 `sourceSetMealId: 3`（旧四档）：那会红在构成校验上，
   * 而红的原因与本用例要守的「另存复制明细」无关。
   */
  const cloneTpl = await call('POST', '/admin/meal/templates', {
    token: adminToken,
    body: { name: `E2E 另存 ${stamp}`, sourceSetMealId: newTpl.body?.data?.id },
  });
  assert(
    cloneTpl.body?.code === 0 && cloneTpl.body?.data?.itemCount === 4,
    'D7 用 sourceSetMealId 另存（复制其菜品明细）',
    `itemCount=${cloneTpl.body?.data?.itemCount} code=${cloneTpl.body?.code} msg=${cloneTpl.body?.message}`,
  );

  // ---------------------------------------------------------- D7b 编辑模板（M5-15 新增）
  // ① 未被排期引用的模板：构成 / 售价 / 展示类**全可改**
  const editId = newTpl.body?.data?.id;
  const edited = await call('PUT', `/admin/meal/templates/${editId}`, {
    token: adminToken,
    body: {
      name: `E2E 套餐改 ${stamp}`,
      price: 26.8,
      oneLiner: null,
      items: [
        { itemId: 2, slot: 1 },
        { itemId: 6, slot: 2 },
        { itemId: 4, slot: 3 },
        { itemId: 13, slot: 5 },
      ],
    },
  });
  assert(
    edited.body?.code === 0 &&
      edited.body?.data?.name === `E2E 套餐改 ${stamp}` &&
      edited.body?.data?.priceFen === 2680 &&
      edited.body?.data?.oneLiner === null,
    'D7b 未被排期引用 → 可改名称 / 售价 / 构成（oneLiner 传 null = 清空）',
    `code=${edited.body?.code} name=${edited.body?.data?.name} priceFen=${edited.body?.data?.priceFen} oneLiner=${edited.body?.data?.oneLiner}`,
  );
  assert(
    edited.body?.data?.itemCount === 4 &&
      edited.body?.data?.costPriceFen === 1400 &&
      JSON.stringify((edited.body?.data?.items ?? []).map((i) => i.itemId)) ===
        JSON.stringify([2, 6, 4, 13]),
    'D7b items 是**整组替换**（不是增量）：4 项、成本按新菜重算（东坡肉 8.50 + 卤蛋 1.50 + 清炒时蔬 3.00 + 米饭 1.00 = 14.00）',
    `itemCount=${edited.body?.data?.itemCount} cost=${edited.body?.data?.costPriceFen} items=${JSON.stringify(edited.body?.data?.items?.map((i) => i.itemId))}`,
  );

  // ② 已被排期引用的模板（种子模板 1 被 2 条未取消分配引用）：构成 / 售价冻结
  const frozenItems = await call('PUT', '/admin/meal/templates/1', {
    token: adminToken,
    body: {
      items: [
        { itemId: 1, slot: 1 },
        { itemId: 6, slot: 2 },
        { itemId: 4, slot: 3 },
        { itemId: 7, slot: 4 },
      ],
    },
  });
  assert(
    frozenItems.body?.code === 30019 &&
      Number(frozenItems.body?.data?.usedCount) >= 2 &&
      Array.isArray(frozenItems.body?.data?.assignmentDates),
    'D7b 已排期的模板改构成 → 30019，并回带 usedCount / assignmentDates（运营据此知道被哪几天占着）',
    `code=${frozenItems.body?.code} data=${JSON.stringify(frozenItems.body?.data)}`,
  );
  assert(
    typeof frozenItems.body?.message === 'string' &&
      frozenItems.body.message !== '' &&
      frozenItems.body.message !== '业务异常',
    '错误码 30019 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(frozenItems.body?.message)}`,
  );

  const frozenPrice = await call('PUT', '/admin/meal/templates/1', {
    token: adminToken,
    body: { price: 9.9 },
  });
  assert(
    frozenPrice.body?.code === 30019,
    'D7b 已排期的模板改售价 → 30019（同一天同一份饭不能出现两个展示价）',
    `code=${frozenPrice.body?.code}`,
  );
  assert(
    typeof frozenPrice.body?.message === 'string' &&
      frozenPrice.body.message !== '' &&
      frozenPrice.body.message !== '业务异常',
    '错误码 30019 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(frozenPrice.body?.message)}`,
  );

  // ③ 闸门**不过度**：展示类字段与上下架状态在已排期时仍可改
  const metaOnly = await call('PUT', '/admin/meal/templates/1', {
    token: adminToken,
    body: { name: '红烧肉套餐', status: 1 },
  });
  assert(
    metaOnly.body?.code === 0 && metaOnly.body?.data?.name === '红烧肉套餐',
    'D7b 闸门只锁「构成 / 售价」：名称与 status 在已排期时仍可改（原值回写，不污染后续断言）',
    `code=${metaOnly.body?.code} name=${metaOnly.body?.data?.name}`,
  );

  const editTemplateMissing = await call('PUT', '/admin/meal/templates/999999', {
    token: adminToken,
    body: { name: 'E2E 不存在' },
  });
  assert(
    editTemplateMissing.body?.code === 30008,
    'D7b 目标模板不存在 → 30008',
    `code=${editTemplateMissing.body?.code}`,
  );
  assert(
    typeof editTemplateMissing.body?.message === 'string' &&
      editTemplateMissing.body.message !== '' &&
      editTemplateMissing.body.message !== '业务异常',
    '错误码 30008 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(editTemplateMissing.body?.message)}`,
  );

  const editNoField = await call('PUT', `/admin/meal/templates/${editId}`, {
    token: adminToken,
    body: {},
  });
  assert(
    editNoField.body?.code === 10001,
    'D7b 空请求体（没有任何要改的字段）→ 10001，而不是"成功但什么也没发生"',
    `code=${editNoField.body?.code} msg=${editNoField.body?.message}`,
  );

  // ---------------------------------------------------------- 权限边界
  const fin2 = await adminLogin('finance', 'finance123');
  const finOnMeal = await call('GET', '/admin/meal/matrix', { token: fin2.token });
  assert(
    finOnMeal.body?.code === 10003,
    '类级 @Roles 兜底：finance 打 /admin/meal/* → 10003（前端菜单过滤只是体验层）',
    `code=${finOnMeal.body?.code}`,
  );
  assert(
    typeof finOnMeal.body?.message === 'string' &&
      finOnMeal.body.message !== '' &&
      finOnMeal.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(finOnMeal.body?.message)}`,
  );
  const sup2 = await adminLogin('sanweiwu', 'supplier123');
  const supOnMeal = await call('GET', '/admin/meal/matrix', { token: sup2.token });
  assert(
    supOnMeal.body?.code === 10003,
    '类级 @Roles 兜底：supplier 打 /admin/meal/* → 10003',
    `code=${supOnMeal.body?.code}`,
  );
  assert(
    typeof supOnMeal.body?.message === 'string' &&
      supOnMeal.body.message !== '' &&
      supOnMeal.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(supOnMeal.body?.message)}`,
  );
  const userOnMeal = await call('GET', '/admin/meal/matrix', { token: u.token });
  assert(
    userOnMeal.body?.code === 10003,
    '双主体隔离：小程序 token 打 /admin/meal/* → 10003',
    `code=${userOnMeal.body?.code}`,
  );
  assert(
    typeof userOnMeal.body?.message === 'string' &&
      userOnMeal.body.message !== '' &&
      userOnMeal.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(userOnMeal.body?.message)}`,
  );

  // ---------------------------------------------------------- 声明式操作日志
  const mealLogs = await call('GET', '/admin/system/logs?module=meal&page=1&pageSize=20', {
    token: adminToken,
  });
  const mealActions = (mealLogs.body?.data?.list ?? []).map((r) => r.action);
  assert(
    mealActions.some((a) => a.includes('上架')) &&
      mealActions.some((a) => a.includes('批量复制')) &&
      mealActions.some((a) => a.includes('模板')),
    '声明式 @OperationLog() 生效：meal 模块的写操作自动落库（业务模块零侵入）',
    `actions=${JSON.stringify([...new Set(mealActions)])}`,
  );
  const failInMeal = (mealLogs.body?.data?.list ?? []).find(
    (r) => r.failed === true && r.module === 'meal',
  );
  assert(
    !!failInMeal,
    '失败的编排请求**也记日志**（审计要回答「谁试图做了什么但被拒」）',
    `action=${failInMeal?.action} code=${failInMeal?.responseData?.error?.code}`,
  );

  // ==========================================================================
  // §15 M3-3 订单中心 D8–D12
  // ==========================================================================
  log('\n§15 M3-3 订单中心（D8–D12）');

  /**
   * ⚠️ 下单窗口依赖真实时钟：`isOrderable(T)` = `[T-1 14:00, T-1 23:00)`（截单窗口 60min）。
   *    于是**只有「明日」能下单**，且整组必须在**北京时间 14:00–23:00** 之间运行
   *    —— 与 `e2e-m1` / `e2e-m2` 同一前提（造订单只能走 U6，绕不过这个闸）。
   *    窗口外先给出**一条可读的失败**，而不是让二十条断言连锁红成一片。
   */
  const u2 = await userLogin('dev:1002'); // 王芳 · 楼 4（国贸组）· 归属团长 1
  // ⚠️ 凭邀请码下单的必须是**团长所辖的团员**，故取楼 1 的团员周敏（种子 user 1006）。
  //    早先用 dev:1005（陈强 · 楼 2）会撞 2026-11-29 的「团长只服务本楼」：
  //    `resolveLeader` 的 `leaderCode` 分支在 `leaderServesBuilding` 为假时**明确报错**
  //    `LEADER_NOT_FOUND(30007)`（「显式点了不服务本楼的团长 ⇒ 不静默改归属」）。
  //    那条报错是对的，错的是夹具 —— 换了同楼用户，「凭码下单」这条路径才真正被走到。
  const u6 = await userLogin('dev:1006'); // 周敏 · 楼 1（国贸组）· 归属团长 1
  const winCheck = await call('GET', `/home/daily?mealDate=${dPlus1}`, { token: u2.token });
  const orderWindowOpen = winCheck.body?.data?.canOrder === true;

  if (!orderWindowOpen) {
    fail(
      '§15 前置：当前不在下单窗口 —— 订单中心整组跳过',
      `canOrder=${winCheck.body?.data?.canOrder} reason=${winCheck.body?.data?.reason}` +
        '（本套件需在北京时间 14:00–23:00 之间运行）',
    );
  } else {
    // ---------------------------------------------------------- 夹具：三张订单
    // A 王芳 2 份 · 待支付 → 改单 / 异常 Tab / 导出 / 详情 / 已截单闸门
    // B 周敏 2 份 · 已支付 →（直写）今日已送达 → L9 计佣 → D11 强制退款 + 反向冲销
    // C 李明 1 份 · 下单后取消 → 证明「已取消不算异常」
    const K = (s) => `e2e-m3-ord-${stamp}-${s}`;

    const ordA = await call('POST', '/orders', {
      token: u2.token,
      idem: K('a'),
      body: { mealDate: dPlus1, quantity: 2 },
    });
    const noA = ordA.body?.data?.orderNo;
    assert(
      ordA.body?.code === 0 && !!noA,
      'D8–D12 夹具 · 王芳下单 2 份（明日 · 国贸组）',
      `orderNo=${noA} code=${ordA.body?.code}`,
    );

    const ordB = await call('POST', '/orders', {
      token: u6.token,
      idem: K('b'),
      body: { mealDate: dPlus1, quantity: 2, leaderCode: 'LDR0001' },
    });
    const noB = ordB.body?.data?.orderNo;
    assert(
      ordB.body?.code === 0 && !!noB,
      'D11 夹具 · 周敏凭邀请码 LDR0001 下单（归属团长 1）',
      `orderNo=${noB} code=${ordB.body?.code}`,
    );

    const paidB = await call('POST', '/pay/mock/paid', { body: { orderNo: noB } });
    assert(
      paidB.body?.code === 0,
      'D11 夹具 · mock 支付成功（微信实付 ¥51.60）',
      `code=${paidB.body?.code}`,
    );

    const ordC = await call('POST', '/orders', {
      token: u.token,
      idem: K('c'),
      body: { mealDate: dPlus1, quantity: 1 },
    });
    const noC = ordC.body?.data?.orderNo;
    const cancelC = await call('POST', `/orders/${noC}/cancel`, { token: u.token });
    assert(
      ordC.body?.code === 0 && cancelC.body?.code === 0 && !!noC,
      'D8 夹具 · 第三单下单后取消',
      `orderNo=${noC} cancel=${cancelC.body?.code}`,
    );

    // ---------------------------------------------------------- D8 全平台订单流
    const LIST_Q = `mealDate=${dPlus1}&groupId=1`;
    const list1 = await call('GET', `/admin/orders?${LIST_Q}&page=1&pageSize=50`, {
      token: adminToken,
    });
    const L1 = list1.body?.data;
    assert(
      list1.body?.code === 0 && Array.isArray(L1?.list) && L1.total >= 3,
      'D8 全平台订单流可查询（mealDate + groupId 过滤）',
      `code=${list1.body?.code} total=${L1?.total}`,
    );

    const rowA = (L1?.list ?? []).find((r) => r.orderNo === noA);
    assert(!!rowA, 'D8 列表命中目标订单', `orderNo=${noA}`);
    assert(
      rowA?.status === 'pending_pay' && !!rowA?.statusText,
      'D8 行含状态位与**服务端下发的中文文案**（端上不维护第二份状态映射）',
      `status=${rowA?.status} statusText=${rowA?.statusText}`,
    );
    assert(
      !!rowA?.buildingName && !!rowA?.groupName && !!rowA?.setMealName && !!rowA?.mainItemName,
      'D8 行一次补齐楼群 / 办公楼 / 套餐 / 主荤（P30 表格不再 N+1 补数据）',
      `${rowA?.groupName} · ${rowA?.buildingName} · ${rowA?.setMealName} · ${rowA?.mainItemName}`,
    );
    assert(
      rowA?.unitPriceFen === 2580 &&
        rowA?.totalAmountFen === 5160 &&
        rowA?.payAmountFen === 5160 &&
        rowA?.balanceUsedFen === 0,
      'D8 金额出参为**整数分**且与 C1 售价一致（¥25.80 × 2 = 5160 分）',
      `unit=${rowA?.unitPriceFen} total=${rowA?.totalAmountFen} pay=${rowA?.payAmountFen}`,
    );
    assert(
      typeof rowA?.phoneMasked === 'string' && rowA.phoneMasked.includes('****'),
      'D8 后台列表**同样脱敏**（全号只有 D12 导出一条路 —— 不给后台开后门）',
      `phoneMasked=${rowA?.phoneMasked}`,
    );
    const rawPhonesOnList = JSON.stringify(L1?.list ?? []).match(/1[3-9]\d{9}/g) ?? [];
    assert(
      rawPhonesOnList.length === 0,
      'D8 出参整包不含任何完整手机号（脱敏纪律）',
      `found=${rawPhonesOnList.join(',') || '无'}`,
    );

    // summary：断言**不变量**而非魔数 —— 库里还有 m1/m2 留下的历史单，
    // 写死「共 3 单」在 verify 串跑时必红（这与 M3-2 学到的教训同源）。
    const sum50 = L1?.summary;
    const listP1 = await call('GET', `/admin/orders?${LIST_Q}&page=1&pageSize=1`, {
      token: adminToken,
    });
    assert(
      JSON.stringify(listP1.body?.data?.summary) === JSON.stringify(sum50) &&
        listP1.body?.data?.list?.length === 1,
      'D8 summary 按**同一过滤条件的全量**统计，不受分页影响（与 L10/L19 同一约定）',
      `pageSize=1 → total=${listP1.body?.data?.total} validQty=${listP1.body?.data?.summary?.validQuantity}`,
    );
    assert(
      sum50?.totalCount >= 3 &&
        sum50?.validCount >= 2 &&
        sum50.validCount < sum50.totalCount &&
        sum50?.validQuantity >= 4 &&
        sum50?.validAmountFen === sum50?.validQuantity * 2580,
      'D8 summary 自洽：已取消不进「有效单」，且有效金额 = 有效份数 × 单价',
      `total=${sum50?.totalCount} valid=${sum50?.validCount} qty=${sum50?.validQuantity} amount=${sum50?.validAmountFen}`,
    );
    assert(
      sum50?.abnormalCount >= 1 && sum50?.pendingPayCount >= 1 && sum50?.refundingCount === 0,
      'D8 summary 单列出异常单 / 待支付单（运营一眼知道今天有多少单要追）',
      `abnormal=${sum50?.abnormalCount} pendingPay=${sum50?.pendingPayCount} refunding=${sum50?.refundingCount}`,
    );

    const abn = await call('GET', `/admin/orders?${LIST_Q}&tab=abnormal&pageSize=50`, {
      token: adminToken,
    });
    const abnList = abn.body?.data?.list ?? [];
    const ABNORMAL_OK = ['pending_pay', 'refund_applying', 'refunding'];
    assert(
      abn.body?.code === 0 &&
        abnList.length > 0 &&
        abnList.every((r) => ABNORMAL_OK.includes(r.status)),
      'D8 tab=abnormal 只含「待支付 / 退款待审批 / 退款中」',
      `count=${abnList.length} statuses=${JSON.stringify([...new Set(abnList.map((r) => r.status))])}`,
    );
    assert(
      abnList.some((r) => r.orderNo === noA) && !abnList.some((r) => r.orderNo === noC),
      'D8 已取消**不算异常**（它是正常终态，算进去这个 Tab 会永远噪杂）',
      `含A=${abnList.some((r) => r.orderNo === noA)} 含C=${abnList.some((r) => r.orderNo === noC)}`,
    );

    const byStatus = await call('GET', `/admin/orders?${LIST_Q}&status=pending_pay&pageSize=50`, {
      token: adminToken,
    });
    assert(
      byStatus.body?.code === 0 &&
        (byStatus.body?.data?.list ?? []).length > 0 &&
        (byStatus.body?.data?.list ?? []).every((r) => r.status === 'pending_pay'),
      'D8 status 过滤有效',
      `count=${byStatus.body?.data?.list?.length}`,
    );

    const byKwNo = await call('GET', `/admin/orders?keyword=${noA}&pageSize=50`, {
      token: adminToken,
    });
    assert(
      byKwNo.body?.code === 0 &&
        byKwNo.body?.data?.list?.length === 1 &&
        byKwNo.body?.data?.list?.[0]?.orderNo === noA,
      'D8 keyword 命中订单号（精确到一单）',
      `count=${byKwNo.body?.data?.list?.length}`,
    );
    const byKwName = await call(
      'GET',
      `/admin/orders?keyword=${encodeURIComponent('王芳')}&pageSize=50`,
      {
        token: adminToken,
      },
    );
    assert(
      byKwName.body?.code === 0 &&
        (byKwName.body?.data?.list ?? []).length > 0 &&
        (byKwName.body?.data?.list ?? []).every((r) => r.userName === '王芳'),
      'D8 keyword 也能命中下单用户昵称（昵称要走子查询，无法只靠 o.* 表达）',
      `count=${byKwName.body?.data?.list?.length}`,
    );

    const badTab = await call('GET', '/admin/orders?tab=nope', { token: adminToken });
    assert(
      badTab.body?.code === 10001,
      'D8 tab 只接受 all / abnormal → 其它值 10001（枚举白名单）',
      `code=${badTab.body?.code}`,
    );
    assert(
      typeof badTab.body?.message === 'string' &&
        badTab.body.message !== '' &&
        badTab.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(badTab.body?.message)}`,
    );

    const page2 = await call('GET', `/admin/orders?${LIST_Q}&page=2&pageSize=2`, {
      token: adminToken,
    });
    assert(
      page2.body?.code === 0 &&
        (page2.body?.data?.list ?? []).length <= 2 &&
        page2.body?.data?.total === listP1.body?.data?.total,
      'D8 翻页只改当前页数据，不动 total',
      `page2 len=${page2.body?.data?.list?.length} total=${page2.body?.data?.total}`,
    );

    const opt = await call('GET', '/admin/orders/filter-options', { token: adminToken });
    assert(
      opt.body?.code === 0 &&
        (opt.body?.data?.groups ?? []).length >= 5 &&
        (opt.body?.data?.buildings ?? []).length >= 5 &&
        (opt.body?.data?.leaders ?? []).length >= 5 &&
        (opt.body?.data?.statuses ?? []).length === 11,
      'D8 前置 · 筛选下拉（楼群 / 办公楼 / 团长 / 11 态）由**服务端**下发',
      `groups=${opt.body?.data?.groups?.length} buildings=${opt.body?.data?.buildings?.length} statuses=${opt.body?.data?.statuses?.length}`,
    );
    assert(
      (opt.body?.data?.buildings ?? []).length > 0 &&
        (opt.body?.data?.buildings ?? []).every((b) => typeof b.groupId !== 'undefined'),
      'D8 前置 · 办公楼下拉带 groupId（改单弹窗据此只列**同楼群**候选）',
      `sample=${JSON.stringify(opt.body?.data?.buildings?.[0])}`,
    );

    // ---------------------------------------------------------- D9 详情
    const detA = await call('GET', `/admin/orders/${noA}`, { token: adminToken });
    const dA = detA.body?.data;
    assert(
      detA.body?.code === 0 &&
        dA?.items?.length === 4 &&
        dA.dishes.every((x) => !!x.slotLabel && !!x.name),
      'D9 详情含明细与档位文案（订单明细快照落的是「三菜 + 主食」4 项，与现行构成一致）',
      `items=${dA?.items?.length} slots=${JSON.stringify(dA?.items?.map((x) => x.slotLabel))}`,
    );
    assert(
      Array.isArray(dA?.timeline) &&
        dA.timeline.length >= 4 &&
        dA.timeline.every((n) => typeof n.done === 'boolean'),
      'D9 时间线按状态机产出（含 done 标记，端上不自己推演）',
      `nodes=${dA?.timeline?.length}`,
    );
    assert(
      dA?.actions?.canAdjust === true &&
        dA?.actions?.canForceRefund === false &&
        /未支付/.test(String(dA?.actions?.refundBlockReason)) &&
        dA?.actions?.refundableFen === 5160,
      'D9 actions 由**服务端**裁定按钮可用性与可退金额（待支付：可改单 / 不可退款）',
      `canAdjust=${dA?.actions?.canAdjust} canForceRefund=${dA?.actions?.canForceRefund} refundable=${dA?.actions?.refundableFen}`,
    );
    assert(
      dA?.payment === null && (dA?.commission ?? []).length === 0,
      'D9 未支付单无支付流水、无佣金明细',
      `payment=${dA?.payment} commission=${dA?.commission?.length}`,
    );

    const missDet = await call('GET', '/admin/orders/AB99999999999999', { token: adminToken });
    assert(missDet.body?.code === 30010, 'D9 订单不存在 → 30010', `code=${missDet.body?.code}`);

    // ---------------------------------------------------------- D10 手动改单
    const adj1 = await call('POST', '/admin/orders/manual-adjust', {
      token: adminToken,
      body: {
        orderNo: noA,
        action: 'change_quantity',
        quantity: 3,
        reason: 'e2e 用户电话要求加 1 份',
      },
    });
    assert(
      adj1.body?.code === 0 &&
        adj1.body?.data?.changed === true &&
        adj1.body?.data?.before?.quantity === 2 &&
        adj1.body?.data?.after?.quantity === 3 &&
        adj1.body?.data?.after?.totalAmountFen === 7740 &&
        adj1.body?.data?.after?.payAmountFen === 7740,
      'D10 改份数按**目标值**生效（2 → 3 份，金额同步 3 × ¥25.80 = 7740 分）',
      `before=${adj1.body?.data?.before?.quantity} after=${adj1.body?.data?.after?.quantity} total=${adj1.body?.data?.after?.totalAmountFen}`,
    );
    assert(
      typeof missDet.body?.message === 'string' &&
        missDet.body.message !== '' &&
        missDet.body.message !== '业务异常',
      '错误码 30010 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(missDet.body?.message)}`,
    );

    const adjAgain = await call('POST', '/admin/orders/manual-adjust', {
      token: adminToken,
      body: { orderNo: noA, action: 'change_quantity', quantity: 3, reason: 'e2e 重放同一目标值' },
    });
    assert(
      adjAgain.body?.code === 0 &&
        adjAgain.body?.data?.changed === false &&
        adjAgain.body?.data?.after?.quantity === 3,
      'D10 目标值语义**天然幂等**：重放同一目标 → changed=false 且不翻倍（增量语义会变 4 份）',
      `changed=${adjAgain.body?.data?.changed} qty=${adjAgain.body?.data?.after?.quantity}`,
    );

    const adjOver = await call('POST', '/admin/orders/manual-adjust', {
      token: adminToken,
      // 50：大于业务上限（`ab_config.order.max_quantity` = 20）但小于 DTO 硬顶 100，
      // 因此命中的是**业务闸门**而非 DTO 白名单 —— 两者是两层，别混为一谈。
      body: { orderNo: noA, action: 'change_quantity', quantity: 50, reason: 'e2e 超上限' },
    });
    assert(
      adjOver.body?.code === 30002 && /20/.test(String(adjOver.body?.message)),
      'D10 改份数超业务上限 → 30002（上限读 `ab_config`，与下单共用同一配置）',
      `code=${adjOver.body?.code} msg=${adjOver.body?.message}`,
    );

    const adjDtos = await call('POST', '/admin/orders/manual-adjust', {
      token: adminToken,
      body: { orderNo: noA, action: 'change_quantity', quantity: 999, reason: 'e2e 超 DTO 硬顶' },
    });
    assert(
      adjDtos.body?.code === 10001,
      'D10 份数超出 DTO 硬顶（100）→ 10001：**两层闸门各司其职**（白名单拦荒唐值，业务闸门拦超配）',
      `code=${adjDtos.body?.code}`,
    );
    assert(
      typeof adjDtos.body?.message === 'string' &&
        adjDtos.body.message !== '' &&
        adjDtos.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(adjDtos.body?.message)}`,
    );

    const adjShort = await call('POST', '/admin/orders/manual-adjust', {
      token: adminToken,
      body: { orderNo: noA, action: 'change_quantity', quantity: 3, reason: 'x' },
    });
    assert(
      adjShort.body?.code === 10001,
      'D10 改单原因过短 → 10001（DTO 白名单，不给「无理由改单」留口子）',
      `code=${adjShort.body?.code}`,
    );
    assert(
      typeof adjShort.body?.message === 'string' &&
        adjShort.body.message !== '' &&
        adjShort.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(adjShort.body?.message)}`,
    );

    const adjPaidQty = await call('POST', '/admin/orders/manual-adjust', {
      token: adminToken,
      body: { orderNo: noB, action: 'change_quantity', quantity: 3, reason: 'e2e 已支付改份数' },
    });
    assert(
      adjPaidQty.body?.code === 30003 && /退款|补收/.test(String(adjPaidQty.body?.message)),
      'D10 已支付订单改份数 → 30003 且**讲清正确路径**（补收/退款是支付通道动作，一期引导「先退款再下单」）',
      `code=${adjPaidQty.body?.code} msg=${adjPaidQty.body?.message}`,
    );

    const adjBld = await call('POST', '/admin/orders/manual-adjust', {
      token: adminToken,
      body: {
        orderNo: noB,
        action: 'change_building',
        buildingId: 4,
        reason: 'e2e 取餐点变更（同楼群）',
      },
    });
    assert(
      adjBld.body?.code === 0 &&
        adjBld.body?.data?.changed === true &&
        adjBld.body?.data?.after?.buildingId === 4,
      'D10 改取餐楼同楼群放行（已支付单也允许 —— 只改取餐地、不涉金额）',
      `building=${adjBld.body?.data?.before?.buildingId} → ${adjBld.body?.data?.after?.buildingId}`,
    );

    const adjCross = await call('POST', '/admin/orders/manual-adjust', {
      token: adminToken,
      body: {
        orderNo: noB,
        action: 'change_building',
        buildingId: 5,
        reason: 'e2e 跨楼群改单',
      },
    });
    assert(
      adjCross.body?.code === 30015 && /楼群/.test(String(adjCross.body?.message)),
      'D10 跨楼群改单 → 30015（跨群等于连套餐与集散一起换，请走「取消 + 重新下单」）',
      `code=${adjCross.body?.code}`,
    );

    // ------------------------------------------- D10-E 并发改单（真乐观锁）
    /**
     * ⭐ E · **并发改单**（2026-10-09 首跑实测后**据实改写** —— 改写理由写在下面）
     *
     * 原写法断言「两路**必有一路被拒** `30022`」⇒ **首跑实测失败**，`codes=[0,0]`：
     * 两路**都成功了**。回源取证：`ab_operation_log` 里「并发改单 A 路」「B 路」
     * **两条都在、且都没有 `error` 字段**。
     *   根因：better-sqlite3 是**同步单连接**，两个请求被**整段串行化** ——
     *   B 路是在 A 路写完之后才去读订单的 ⇒ 两路各自拿到的都是**当时的最新 version**，
     *   **压根没产生过期快照** ⇒ 没有可被拦住的对象。
     *   ⇒ 「必有一路 30022」在**本机结构性跑不出来**，**不是**锁没生效。
     *
     * 故拆成两层，各司其职：
     *   ① **确定性机理探针**（**不依赖竞态**）：在事务里用**过期 version** 直写订单行，
     *      断言 **0 行受影响**；再用**当前 version** 写一次作**对照组**断言 1 行 ——
     *      没有对照组，上一条的「0 行」可能只是 SQL 写错，而不是谓词拦住。
     *      两条都在 `BEGIN … ROLLBACK` 里跑 ⇒ **零落库副作用**。
     *      这才是 `30022` 得以触发的**机理**。
     *   ② **HTTP 并发对**（保留并发形状）：只断言 **不丢更新** ——
     *      `version` 增量 == 成功路数。真发生「后写者整行覆盖」时
     *      （2 路成功 / version 只 +1）当场红。
     *
     * ⚠️ 如实标注各自能拦住什么（**不许把不变量说成竞态**）：
     *   · ① 证明「**谓词真会拦住过期快照**」，确定性、每次都跑；
     *   · ② 在 SQLite 下实测是「2 成功 / +2」，**拦不住**装饰性锁 ——
     *     装饰性锁由静态门禁 `lock:version` 兜（它直接扫源码里的 `version: (x ?? 0) + 1`）；
     *   · 「真 MySQL 下竞态被触发并拦住」仍需 CI 的 MySQL job，本机造不出来。
     * ⚠️ 目标值取 **4** 而不是 3：前文「电话要求加 1 份」已把本单改成 3，
     *    再用 3 是**空操作**（实测 `changed:false`）⇒ 断言会是空的。
     */
    const ordRow0 = readDb('SELECT id, version FROM ab_order WHERE order_no = ?', [noA]);
    assert(
      Number(ordRow0?.version) > 0,
      'D10-E① 前置守卫：被测订单的 version 必须 > 0 —— 若 version=0 则 staleV=-1，`WHERE version = -1` 恒 0 行 ⇒ E① 的「0 行受影响」无条件成立，退化成恒绿（假绿），与「CAS 谓词真生效」在汇总里同形。`ab_order.version` 是 INT UNSIGNED NOT NULL DEFAULT 0，新建的单就是 0，不是理论风险。',
      `version=${Number(ordRow0?.version)}`,
    );
    const casProbe = (() => {
      const db = fixtureDb();
      try {
        db.exec('BEGIN');
        const stale = db
          .prepare('UPDATE ab_order SET version = version + 1 WHERE id = ? AND version = ?')
          .run(Number(ordRow0?.id), Number(ordRow0?.version) - 1).changes;
        const live = db
          .prepare('UPDATE ab_order SET version = version + 1 WHERE id = ? AND version = ?')
          .run(Number(ordRow0?.id), Number(ordRow0?.version)).changes;
        return { stale, live };
      } finally {
        db.exec('ROLLBACK'); // ⭐ 探针不留痕：整段回滚，version 保持原值
        db.close();
      }
    })();
    assert(
      casProbe.stale === 0,
      'D10-E① CAS 谓词探针：携带**过期 version** 的更新**必须 0 行受影响**（`WHERE version = :v` 真会拦住过期快照 —— 这正是 `30022` 得以触发的机理）',
      `staleV=${Number(ordRow0?.version) - 1} changes=${casProbe.stale}`,
    );
    assert(
      casProbe.live === 1,
      'D10-E① 对照组：携带**当前 version** 的更新**恰好 1 行受影响**（没有对照组，上一条的「0 行」可能只是 SQL 写错而非谓词拦住）',
      `changes=${casProbe.live}`,
    );

    const vBeforeRace = Number(
      readDb('SELECT version FROM ab_order WHERE order_no = ?', [noA])?.version,
    );
    const [race1, race2] = await Promise.all([
      call('POST', '/admin/orders/manual-adjust', {
        token: adminToken,
        body: { orderNo: noA, action: 'change_quantity', quantity: 4, reason: 'e2e 并发改单 A 路' },
      }),
      call('POST', '/admin/orders/manual-adjust', {
        token: adminToken,
        body: { orderNo: noA, action: 'change_quantity', quantity: 4, reason: 'e2e 并发改单 B 路' },
      }),
    ]);
    const raceCodes = [race1.body?.code, race2.body?.code];
    const raceOk = raceCodes.filter((c) => c === 0).length;
    const raceRej = raceCodes.filter((c) => c === 30022).length;
    const vAfterRace = Number(
      readDb('SELECT version FROM ab_order WHERE order_no = ?', [noA])?.version,
    );
    assert(
      raceOk + raceRej === 2,
      'D10-E② 并发改单的返回码**只允许 `0` 或 `30022`**（冒出第三类码 = 并发路径走了别的分支，多半是状态闸门或 DTO 先红了）',
      `codes=${JSON.stringify(raceCodes)}`,
    );
    assert(
      vAfterRace - vBeforeRace === raceOk,
      'D10-E② **不丢更新**：`version` 增量 == 成功路数（每成功一路恰好 +1；真发生「后写者整行覆盖」时会是 2 路成功 / 只 +1 ⇒ 当场红）',
      `Δversion=${vAfterRace - vBeforeRace} 成功路数=${raceOk} codes=${JSON.stringify(raceCodes)}`,
    );
    assert(
      raceOk >= 1,
      'D10-E② 至少一路改单成功（两路都被拒 = 并发路径被别的闸门挡住了 —— 那本身就是回归）',
      `codes=${JSON.stringify(raceCodes)}`,
    );
    const qtyAfterRace = readDb('SELECT quantity FROM ab_order WHERE order_no = ?', [noA]);
    assert(
      Number(qtyAfterRace?.quantity) === 4,
      'D10-E② 并发改单后份数 = 目标值 4（赢的那路写进去的是目标值，不是被覆盖成别的值）',
      `quantity=${qtyAfterRace?.quantity}`,
    );

    // ------------------------------------------- D10-F · 30022 / 30023 拆码对偶
    /**
     * ⭐ F · **拆码对偶**（λ 批次 / #38-A）
     *
     * ## 为什么有这段
     * `30022 ORDER_CONCURRENT_MODIFIED` 原先是**四个**抛出点共用一个码，而四点分属
     * **两类语义**：
     *   · A 类（**真并发**）：`order-admin.service.ts` 的改份数 / 改楼 —— 手上快照过期，
     *     刷新重试**有用**；
     *   · B 类（**调用方违约**）：`order.service.ts#syncFrozenBalance` 两处 —— 调用方
     *     漏做 CAS 或凭证不对，是**编程错误**，重试**无用**。
     * 同一个码下，这两类在日志 / 监控 / 告警里**完全同形** ⇒ 「真有人在并发改单」与
     * 「某个调用点写错了」看不出来。故拆出 `30023 ORDER_FROZEN_SYNC_CAS_VIOLATION`。
     *
     * ## ⚠️ 为什么对偶断言落在**源码层**（如实标注 —— 不许写成「HTTP 层已验」）
     * 本机 SQLite 下这两个码的 **HTTP 返回结构性拿不到**：
     *   · A 类要求「两路并发撞出过期快照」，而 better-sqlite3 是同步单连接，两路被
     *     整段串行化 ⇒ **压根不产生过期快照**（E 段首跑实测 `codes=[0,0]`）；
     *   · B 类要求调用方交错的 `versionBeforeCas`，而唯一调用点在同一事务里
     *     **现读现传** ⇒ 只有**改源码**才造得出来。
     *   故 HTTP 层**不是「已排除」，是本机造不出来** ⇒ 改在**可达的层**上断言：
     *   ① 源码判据（本段：确定性、每次都跑）；② 变异实测（一次性取证，见报告）。
     *
     * ## 源码判据能拦住什么（不是「数一数」而已）
     *   · 谁把 B 类两处改回 `30022` ⇒ F① 当场红（拆分被撤销）；
     *   · 谁新增抛点用错码 ⇒ 计数不符 ⇒ F① / F② 红；
     *   · 谁把两条文案写成一样 ⇒ F④ 红（用户可见层面等于没拆）。
     */
    const ORDER_SVC = join(ROOT, 'apps/api-server/src/modules/order/order.service.ts');
    const ADMIN_SVC = join(ROOT, 'apps/api-server/src/modules/order/order-admin.service.ts');
    const ERRCODE_SRC = join(ROOT, 'apps/api-server/src/common/constants/error-code.ts');
    /** 字面量计数（**刻意不用正则**：码名里的 `.` 会被当通配符，判据会松一档） */
    const nOf = (file, token) => readFileSync(file, 'utf8').split(token).length - 1;
    /**
     * ⛔ token **必须带尾逗号 + 换行**，即只数「**抛点形态**」`ErrorCode.X,\n`。
     *   注释里提到码名**不算** —— 否则判据会被注释牵着走：实测在 `order.service.ts`
     *   的头注里写一次码名，计数就从 2 变 3，F① 当场红，而红的**原因与拆分无关**。
     *   （这正是「判据要挑形态、不要挑名字」的例子。）
     */
    const THROW_VIOLATION = 'ErrorCode.ORDER_FROZEN_SYNC_CAS_VIOLATION,\n';
    const THROW_CONCURRENT = 'ErrorCode.ORDER_CONCURRENT_MODIFIED,\n';
    const msgOf = (code) => {
      const m = new RegExp(`\\[ErrorCode\\.${code}\\]:\\s*'([^']*)'`).exec(
        readFileSync(ERRCODE_SRC, 'utf8'),
      );
      return m?.[1] ?? null;
    };

    const nViolation = nOf(ORDER_SVC, THROW_VIOLATION);
    const nAdminConcurrent = nOf(ADMIN_SVC, THROW_CONCURRENT);
    const nSvcConcurrent = nOf(ORDER_SVC, THROW_CONCURRENT);

    assert(
      nViolation === 2,
      'D10-F① 违约码 `30023` **恰好**挂在 `order.service.ts` 的 2 处（`syncFrozenBalance` 的入口断言 + 写回 0 行）' +
        ' —— 少于 2 = 拆分被撤销，多于 2 = 有新抛点误用了它',
      `order.service.ts 命中 ${nViolation} 处`,
    );
    assert(
      nAdminConcurrent === 2,
      'D10-F② 真并发码 `30022` **恰好**留在 `order-admin.service.ts` 的 2 处（改份数 / 改楼）' +
        ' —— 拆码不许把老语义一起挪走',
      `order-admin.service.ts 命中 ${nAdminConcurrent} 处`,
    );
    assert(
      nSvcConcurrent === 0,
      'D10-F③ `order.service.ts` 里**不再**残留 `30022`（违约路径与并发路径已彻底分开）',
      `残留 ${nSvcConcurrent} 处`,
    );
    const msgConcurrent = msgOf('ORDER_CONCURRENT_MODIFIED');
    const msgViolation = msgOf('ORDER_FROZEN_SYNC_CAS_VIOLATION');
    assert(
      !!msgConcurrent && !!msgViolation && msgConcurrent !== msgViolation,
      'D10-F④ 两码文案**都存在且互不相同**（文案相同 = 用户可见层面等于没拆）',
      `30022=${JSON.stringify(msgConcurrent)} 30023=${JSON.stringify(msgViolation)}`,
    );
    // 自证：判据**不是恒绿** —— 构造一份「拆分被撤销」的同源文本（把 30023 全换回 30022），
    // 同一支计数字面量函数必须数出 0 ⇒ 真有人改回去时 F① 才会由绿转红。
    // （不是拿写死的样本自证：底本仍是**真源码**，只在内存里换码名。）
    const asIfReverted = readFileSync(ORDER_SVC, 'utf8')
      .split('ErrorCode.ORDER_FROZEN_SYNC_CAS_VIOLATION')
      .join('ErrorCode.ORDER_CONCURRENT_MODIFIED');
    const nIfReverted = asIfReverted.split(THROW_VIOLATION).length - 1;
    assert(
      nViolation === 2 && nIfReverted === 0,
      'D10-F⑤ 自证：判据**有判别力** —— 真源码数出 2 处、若拆分被撤销则同一函数数出 0 处' +
        '（⇒ F① 会由绿转红，不是恒绿）',
      `真源码 ${nViolation} 处 → 撤销后 ${nIfReverted} 处`,
    );

    const detA2 = await call('GET', `/admin/orders/${noA}`, { token: adminToken });
    assert(
      (detA2.body?.data?.operationLogs ?? []).some((l) => String(l.action).includes('手动改单')),
      'D9 详情带出该单的后台操作日志（P31 审计折叠面板直接用，不用另调 D56）',
      `logs=${detA2.body?.data?.operationLogs?.length}`,
    );

    const ordLogs = await call('GET', '/admin/system/logs?module=order&pageSize=100', {
      token: adminToken,
    });
    const adjLog = (ordLogs.body?.data?.list ?? []).find(
      (r) => String(r.action).includes('手动改单') && r.targetId === noA,
    );
    assert(
      !!adjLog && adjLog.operatorId != null,
      'D10 改单自动写操作日志，且 targetId = 订单号（目标取自**请求体**，路径里没有订单号）',
      `targetId=${adjLog?.targetId} operator=${adjLog?.operatorName}`,
    );
    assert(
      (ordLogs.body?.data?.list ?? []).some((r) => r.failed === true && r.module === 'order'),
      '被拒的改单**也记日志**（审计要回答「谁试图做了什么但被拒」）',
      `failed=${(ordLogs.body?.data?.list ?? []).filter((r) => r.failed).length}`,
    );

    // ---------------------------------------------------------- D12 导出
    const exp = await call('GET', `/admin/orders/export?${LIST_Q}`, { token: adminToken });
    const eD = exp.body?.data;
    assert(
      exp.body?.code === 0 &&
        Array.isArray(eD?.headers) &&
        eD.headers.length >= 15 &&
        (eD?.list ?? []).length >= 3,
      'D12 导出返回「表头 + 二维数组」（端上拼 CSV；服务端不引 exceljs，也不在内存里多留一份全号）',
      `headers=${eD?.headers?.length} rows=${eD?.list?.length}`,
    );
    const expRowA = (eD?.list ?? []).find((r) => r[0] === noA);
    assert(
      !!expRowA && expRowA.length === eD?.headers?.length,
      'D12 每行列数与表头一致（错位会让运营把份数读成金额）',
      `列数=${expRowA?.length}/${eD?.headers?.length}`,
    );
    // ⚠️ 手机号列位置会随业务列增减而移动（2026-11-18 在昵称后插入「取餐人/工位」），
    //    按表头名定位而不是写死下标 —— 否则导出功能没坏，测试却恒红。
    const phoneIdx = (eD?.headers ?? []).indexOf('手机号');
    assert(
      phoneIdx >= 0 && expRowA?.[phoneIdx] === '18600000002',
      'D12 导出给**完整手机号**（与 D8 列表脱敏形成对照：拿到全号只有这一条路，且必须留痕）',
      `phoneIdx=${phoneIdx} phone=${expRowA?.[phoneIdx] ?? ''}`,
    );
    assert(
      eD?.truncated === false && eD?.count === (eD?.list ?? []).length && !!eD?.fileName,
      'D12 count / truncated / fileName 自洽（超 5000 行才截断并提示运营缩小范围）',
      `count=${eD?.count} truncated=${eD?.truncated} file=${eD?.fileName}`,
    );

    const expLogs = await call('GET', '/admin/system/logs?module=order&pageSize=100', {
      token: adminToken,
    });
    const expLog = (expLogs.body?.data?.list ?? []).find(
      (r) => String(r.action).includes('导出') && r.targetId === dPlus1,
    );
    assert(
      !!expLog && !!expLog.requestIp,
      'D12 导出**强制留痕**：写操作日志（含筛选条件与来源 IP）—— 含全号导出的合规底线',
      `target=${expLog?.targetId} ip=${expLog?.requestIp}`,
    );

    // ---------------------------------------------------------- D11 强制退款
    const badAmt = await call('POST', `/admin/orders/${noB}/force-refund`, {
      token: adminToken,
      body: { reason: 'e2e 金额不符', amountFen: 1234 },
    });
    assert(
      badAmt.body?.code === 40011,
      'D11 可退金额不符 → 40011（这是「防看错订单」的二次确认参数，**不是部分退款**）',
      `code=${badAmt.body?.code}`,
    );
    assert(
      typeof badAmt.body?.message === 'string' &&
        badAmt.body.message !== '' &&
        badAmt.body.message !== '业务异常',
      '错误码 40011 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(badAmt.body?.message)}`,
    );

    const refundUnpaid = await call('POST', `/admin/orders/${noA}/force-refund`, {
      token: adminToken,
      body: { reason: 'e2e 未支付退款' },
    });
    assert(
      refundUnpaid.body?.code === 30003,
      'D11 未支付订单强制退款 → 30003（没有钱可退）',
      `code=${refundUnpaid.body?.code}`,
    );
    assert(
      typeof refundUnpaid.body?.message === 'string' &&
        refundUnpaid.body.message !== '' &&
        refundUnpaid.body.message !== '业务异常',
      '错误码 30003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(refundUnpaid.body?.message)}`,
    );

    // B 单先走完 L9 计佣 —— 没有佣金行，「反向冲销」无从验证
    writeDb(
      "UPDATE ab_order SET meal_date = ?, status = 'delivered', team_leader_id = 1 WHERE order_no = ?",
      [bjToday(), noB],
    );
    const lming2 = await userLogin('dev:1001');
    const confirmB = await call('POST', '/leader/pickup/confirm', {
      token: lming2.token,
      idem: `e2e-m3-pickup-${stamp}`,
      body: { orderNos: [noB] },
    });
    assert(
      confirmB.body?.code === 0 &&
        confirmB.body?.data?.confirmedCount === 1 &&
        confirmB.body?.data?.commissionFen === 619,
      'D11 前置 · L9 一键分发计佣（2 份 × ¥25.80 × 12% = 619 分）',
      `commissionFen=${confirmB.body?.data?.commissionFen} rate=${confirmB.body?.data?.rate}`,
    );

    // 自营口径夹具（2026-09-16 裁定 1）：先造一条**该出餐日该菜品**的应付行，退款后再验它是否被动过。
    // 旧口径下这一步会被扣减至 0 并置 `reversed`，故这条夹具正是**新旧口径的判别器**
    // —— 若将来有人把冲减逻辑加回来，这条断言会立刻撞红，而不是静默通过。
    // ⚠️ 直写 SQL 而非调 S9 接口：S9 出单在 §21 单独验收，此处只做「退款副作用」的因果对照。
    const shareNoB = `E2ESK${stamp}B`;
    const dishOfB = readDb(
      'SELECT item_id FROM ab_set_meal_item WHERE set_meal_id = (SELECT set_meal_id FROM ab_order WHERE order_no = ?) LIMIT 1',
      [noB],
    );
    writeDb(
      "INSERT INTO ab_supplier_share (share_no, share_date, meal_date, payee_type, payee_id, item_id, quantity, unit_price, amount, type, channel, status) VALUES (?, ?, ?, 'supplier', 1, ?, 100, '7.50', '750.00', 'normal', 'manual', 'pending')",
      [shareNoB, bjToday(), bjToday(), Number(dishOfB?.item_id)],
    );

    const balBefore = readDb('SELECT balance FROM ab_balance WHERE user_id = 1001');
    const rf = await call('POST', `/admin/orders/${noB}/force-refund`, {
      token: adminToken,
      body: { reason: 'e2e 餐品异物 · 现场客诉', reasonType: 'quality', amountFen: 5160 },
    });
    const rfD = rf.body?.data;
    assert(
      rf.body?.code === 0 &&
        rfD?.status === 'refunded' &&
        rfD?.refundedFen === 5160 &&
        rfD?.wxRefundedFen === 5160 &&
        rfD?.balanceRefundedFen === 0,
      'D11 强制退款：微信实付走通道原路退、余额抵扣单独退回（拆两路 —— 把余额喂给通道会被拒，喂进去了就是重复出款）',
      `status=${rfD?.status} 合计=${rfD?.refundedFen} wx=${rfD?.wxRefundedFen} balance=${rfD?.balanceRefundedFen}`,
    );
    assert(
      rfD?.reversal?.commissionReversedFen === 619 &&
        rfD?.reversal?.commissionReversedQuantity === -2,
      'D11 反向结算：出参恒为「金额正、份数为负」（2 份 → −2 份 · 619 分）—— 端上据此按 `−X` 展示，**与佣金是否已入账无关**，故端上不需要分叉',
      `reversed=${rfD?.reversal?.commissionReversedFen} qty=${rfD?.reversal?.commissionReversedQuantity}`,
    );

    // ⭐ 2026-10-08（P1-10）· 后台强制退款必须**写全订单取消三列**（`source=admin`）
    // 这是「取消来源」四档里 `admin` 这一档**在门禁内的唯一断言**。此前它只存在于探针
    // `scripts/probes/deep-cancel.mjs` C28（实跑 33/33 全绿），而探针**不在 `gate.mjs` 里**
    // ⇒ 漏写时门禁全绿，而运营导出表里「后台强制退款」这一整类凭空消失（C28 原话）。
    // ⚠️ 与出参**同一笔写**：三列与订单终态必须一次落库，拆两次写会出现
    //    「已 refunded 但 cancel_source 为空」的中间态（探针 C22 已钉驳回后须清空）。
    // ⚠️ 判据必须**读库真值**，不能比对响应回显 —— 同源互比恒绿等于没断言。
    const cancelRow11 = readDb(
      'SELECT cancel_source, cancel_reason, cancel_note, status FROM ab_order WHERE order_no = ?',
      [noB],
    );
    assert(
      cancelRow11?.cancel_source === 'admin',
      'D11 后台强制退款写全订单取消三列：cancel_source = admin（漏写 ⇒ 运营取数少一整类）',
      `cancel_source=${cancelRow11?.cancel_source} reason=${cancelRow11?.cancel_reason} status=${cancelRow11?.status}`,
    );

    const commRows = readRows(
      'SELECT type, status, amount, quantity FROM ab_commission WHERE order_id = (SELECT id FROM ab_order WHERE order_no = ?) ORDER BY id',
      [noB],
    );
    assert(
      commRows.length === 1 &&
        commRows[0].type === 'normal' &&
        commRows[0].status === 'cancelled' &&
        Number(commRows[0].amount) > 0,
      '⭐⭐ C9（**两段式新增分支**）：退款落在「已计佣、尚未入账」窗口时，**只把原行作废（`pending → cancelled`）、不写负向冲销行** —— 钱**从未进过余额**，凭空写一条 −619 的冲销行反而会多记一笔支出；原行**金额保持原值**（发生额历史不可改写）',
      JSON.stringify(commRows.map((r) => `${r.type}/${r.status}/${r.amount}`)),
    );
    assert(
      String((rfD?.reversal?.notes ?? []).join('；')).includes('未动余额'),
      '⭐ D11 `notes` 如实说明「退款发生在 T 日确认计佣与 T+1 02:00 入账之间，故未动余额」—— 运营看到团长余额没变时，必须能立刻分辨这是**设计**而非漏算',
      `${String((rfD?.reversal?.notes ?? []).join('；')).slice(0, 52)}…`,
    );

    const balAfter = readDb('SELECT balance FROM ab_balance WHERE user_id = 1001');
    // ⚠️ 判据必须写成「**前后相等**」，不能写成「等于 0」：
    //    · 单跑 `seed e2e:m3` 时该用户连余额行都还没建（两个查询双 `null` → 归一到 0）；
    //    · 而 `verify` 串跑（seed → m1 → m2 → m3）时，m1/m2 已给该用户留下**非零**余额。
    //    写「必须等于 0」只在串跑下红，且失败原因与被测行为毫无关系（同《缺陷与陷阱》#48：
    //    **夹具形态变了，不变量没变**）。而「未动」本来就是**差分**语义 —— 旧实现照 `settled`
    //    路径扣，会让 after = before − 619，这条断言照样抓得到。
    const balFenOfB = (r) => (r ? Math.round(Number(r.balance) * 100) : 0);
    assert(
      balFenOfB(balBefore) === balFenOfB(balAfter),
      '⭐⭐ D11 **两段式下余额一分未动**：退款落在待入账窗口（`pending`）→ 既不扣余额、也没有「确认即入账」的 +619 —— 钱**从未入账**，不该扣；旧实现下这里会看到「余额 −619」，甚至扣成负数形成**假欠款**（余额本就允许为负），而且**没有任何地方会报错**',
      `余额行 ${balBefore || balAfter ? `${balBefore?.balance ?? '无'} → ${balAfter?.balance ?? '无'}` : '无（未建账户）'}`,
    );

    // ------------------------------------------------ 自营口径：退款不动供应商应付
    const shareAfterRefund = readDb(
      'SELECT quantity, unit_price, amount, status, type FROM ab_supplier_share WHERE share_no = ?',
      [shareNoB],
    );
    // ⚠️ 金额用**数值分**比较，不比字符串：`amount` / `unit_price` 是 decimal 列，
    //    SQLite 走 NUMERIC 亲和性 —— 写进去的 `'750.00'` 读回来是 `750`，
    //    字符串比较会得到一条与业务无关的假红。
    const fenOf = (v) => Math.round(Number(v ?? 0) * 100);
    assert(
      Number(shareAfterRefund?.quantity) === 100 &&
        fenOf(shareAfterRefund?.amount) === 75000 &&
        fenOf(shareAfterRefund?.unit_price) === 750 &&
        shareAfterRefund?.status === 'pending' &&
        shareAfterRefund?.type === 'normal',
      '自营口径（2026-09-16 裁定 1）：用户退款**不冲减**供应商采购应付 —— 半成品在出餐日已交付，钱照付；该行份数/金额/状态**逐项未变**（旧口径下这里会被扣减至 0 并置 reversed）',
      `quantity=${shareAfterRefund?.quantity} amount=${fenOf(shareAfterRefund?.amount)}分 status=${shareAfterRefund?.status}`,
    );
    const shareReversalRows = readRows(
      "SELECT id FROM ab_supplier_share WHERE type = 'reversal' AND meal_date = ?",
      [bjToday()],
    );
    assert(
      shareReversalRows.length === 0,
      '退款**不产生**任何应付冲销行（`type=reversal` 改义为「应付单生成后发现算错」的纠错冲销，不再由退款触发）',
      `rows=${shareReversalRows.length}`,
    );
    assert(
      rfD?.reversal?.supplierShareMode === 'not_applicable' &&
        rfD?.reversal?.supplierShareAdjusted === 0 &&
        Array.isArray(rfD?.reversal?.notes),
      'D11 出参**显式声明**「应付未调整」（`not_applicable` + 0 行）—— 保留该字段而非删掉，就是为了让「应付分文未动」变成一条可断言的事实',
      `mode=${rfD?.reversal?.supplierShareMode} rows=${rfD?.reversal?.supplierShareAdjusted} notes=${JSON.stringify(rfD?.reversal?.notes)}`,
    );

    const rfAgain = await call('POST', `/admin/orders/${noB}/force-refund`, {
      token: adminToken,
      body: { reason: 'e2e 重复退款' },
    });
    assert(
      rfAgain.body?.code === 40008,
      'D11 重复强制退款 → 40008（幂等闸门，不产生第二张退款单）',
      `code=${rfAgain.body?.code} msg=${rfAgain.body?.message}`,
    );
    assert(
      typeof rfAgain.body?.message === 'string' &&
        rfAgain.body.message !== '' &&
        rfAgain.body.message !== '业务异常',
      '错误码 40008 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(rfAgain.body?.message)}`,
    );

    const uBOrder = await call('GET', `/orders/${noB}`, { token: u6.token });
    assert(
      uBOrder.body?.data?.status === 'refunded' && !!uBOrder.body?.data?.statusText,
      'D11 退款落地后**用户侧立即可见**（订单转 refunded，文案由服务端下发）',
      `status=${uBOrder.body?.data?.status} statusText=${uBOrder.body?.data?.statusText}`,
    );

    const listAfterRf = await call('GET', `/admin/orders?mealDate=${bjToday()}&pageSize=50`, {
      token: adminToken,
    });
    const rowB2 = (listAfterRf.body?.data?.list ?? []).find((r) => r.orderNo === noB);
    assert(
      rowB2?.status === 'refunded' &&
        rowB2?.refund?.status === 'refunded' &&
        rowB2?.refund?.statusText === '已退款' &&
        rowB2?.refund?.applySource === 'admin',
      'D8 列表带出最新退款单（applySource=admin 后台强制 · 文案「已退款」）',
      `status=${rowB2?.status} refund=${JSON.stringify(rowB2?.refund)}`,
    );

    // ---------------------------------------------------------- D10 已截单闸门
    // 直接把 A 的出餐日回拨到「昨日」→ 截单时刻早已过去。
    // 这是唯一能触达 30014 的办法：过去日期根本下不了单（U6 先拦 30001）。
    writeDb('UPDATE ab_order SET meal_date = ? WHERE order_no = ?', [dMinus1, noA]);
    const adjPast = await call('POST', '/admin/orders/manual-adjust', {
      token: adminToken,
      body: { orderNo: noA, action: 'change_quantity', quantity: 5, reason: 'e2e 已截单改单' },
    });
    assert(
      adjPast.body?.code === 30014 && /截单/.test(String(adjPast.body?.message)),
      'D10 已过截单 → 30014（供应商已按原份数备货，再改会让备货与单据对不上）',
      `code=${adjPast.body?.code} msg=${adjPast.body?.message}`,
    );
    const detPast = await call('GET', `/admin/orders/${noA}`, { token: adminToken });
    assert(
      detPast.body?.data?.actions?.canAdjust === false &&
        /截单/.test(String(detPast.body?.data?.actions?.adjustBlockReason)),
      'D9 已截单时 canAdjust=false 且给出**原因**（P30 据此置灰按钮并挂 tooltip）',
      `canAdjust=${detPast.body?.data?.actions?.canAdjust} reason=${detPast.body?.data?.actions?.adjustBlockReason}`,
    );

    // ---------------------------------------------------------- 权限边界
    const finOnOrders = await call('GET', '/admin/orders?pageSize=1', { token: fin2.token });
    assert(
      finOnOrders.body?.code === 0,
      'D8 类级 @Roles 白名单：finance **可读**订单（对账要用）',
      `code=${finOnOrders.body?.code}`,
    );

    const viewerName = `e2e_view_${stamp}`;
    const mkViewer = await call('POST', '/admin/system/accounts', {
      token: adminToken,
      body: { username: viewerName, password: PWD, role: 'viewer', realName: 'e2e 只读观察者' },
    });
    const viewer = await adminLogin(viewerName, PWD);
    const viewerOnOrders = await call('GET', '/admin/orders?pageSize=1', { token: viewer.token });
    assert(
      mkViewer.body?.code === 0 && !!viewer.token && viewerOnOrders.body?.code === 10003,
      'D8 viewer 不在白名单 → 10003（只读观察者只有看板；菜单过滤是体验层，兜底在守卫）',
      `code=${viewerOnOrders.body?.code}`,
    );
    assert(
      typeof viewerOnOrders.body?.message === 'string' &&
        viewerOnOrders.body.message !== '' &&
        viewerOnOrders.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(viewerOnOrders.body?.message)}`,
    );
    const userOnOrders = await call('GET', '/admin/orders', { token: u.token });
    assert(
      userOnOrders.body?.code === 10003,
      '双主体隔离：小程序 token 打 /admin/orders → 10003（与 /orders 只差一个前缀，正是隔离依据）',
      `code=${userOnOrders.body?.code}`,
    );
    assert(
      typeof userOnOrders.body?.message === 'string' &&
        userOnOrders.body.message !== '' &&
        userOnOrders.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(userOnOrders.body?.message)}`,
    );
  }

  // ==========================================================================
  // §16 M3-4 退款审批（C6 第二段 · D40–D42）
  // ==========================================================================
  log('\n§16 M3-4 退款审批（C6 三段式收口 · D40–D42）');

  /**
   * 本组验的是 C6 的**第二段**：运营审批团长代退申请。
   *
   * 三段式的另外两段已在前面的批次验过（① L7 代退申请 = M2 · ③ 实际退款 =
   * M3-3 的 D11），本组要证明的是「第二段能把首尾正确接起来」：
   *   · 通过 → 走 `executeRefund` **同一个执行口**（不复制一份退款逻辑）
   *   · 驳回 → 订单回到**申请前**的状态（靠 `ab_refund.order_status_before`，不靠猜）
   *
   * ⚠️ 与 §15 同一时段前提：造订单只能走 U6，需在北京时间 14:00–23:00 之间运行。
   *
   * ## ⛔ 本节此前那句夹具说明是**事实错误**（自 2026-11-29 起就错了）
   *
   * 旧注释写：「张磊 1003（楼5）/ 赵静 1004（楼6）/ 李明 1001（楼1），**三者都归属
   * 团长 1（李明），由李明代退**」，于是直接用 `dev:1001` 的 token 发起代退申请。
   *
   * **实测这三张单的 `ab_order.team_leader_id` 全是 NULL** ⇒ `applyByLeader` 的
   * 「归属 或 自购」判据一条都不成立 ⇒ 三条代退申请**必然被拒**。错的是夹具，不是被测代码：
   *   · 1003 / 1004 —— 种子里写的那两行 `teamLeaderId: 1` 本身就是**跨楼绑定**。
   *     `resolveLeader` 的 `own` 分支最后一步是 `leaderServesBuilding(own.buildingId,
   *     user.buildingId)`：张磊在楼 5、赵静在楼 6、李明在楼 1 ⇒ **跨楼 ⇒ 视为未绑定
   *     ⇒ 落 NULL**（2026-11-29「团长只服务本楼」的口径 —— 代码是对的，种子那两行是错的）；
   *   · 1001 李明 —— 他本人就是在职团长 ⇒ 自己不能跟随自己 ⇒ 自购单 ⇒ `team_leader_id`
   *     同样落 NULL ⇒ 代退仍被拒（**与 R1/R2 那两个跨楼的种子夹具是同一个坑**）。
   * 也就是说：在「团长只服务本楼 + 一人只能跟一位团长」的口径下，「拿种子用户当某位
   * 团长的团员」**根本不成立** —— 这不是编号取错了，是那条路子本身不存在。
   *
   * ## 现做法：**动态造 3 名楼 1 的团员**（不往种子里加测试账号）
   *
   * 种子只保留真实业务角色（1006 周敏 = 「演示数据里该有一个团员」）。测试需要的临时
   * 用户由测试自己造，形状照 `e2e-m1` 的 U19 段（`dev:qa-cancel-*`）：
   *   ① `dev:qa-m3-r{1,2,3}` 登录即注册（新用户还没有楼）；
   *   ② `writeDb` 把楼挂到 1 号（不挂楼的话下单会先在「无楼」那一步失败，测到的就不是退款）；
   *   ③ `PUT /me/leader` 绑**本楼在职团长**（与真机点「选择团长」同一端点，走
   *      `resolveLeader` 的**正常归属**分支，而不是绕过它）。
   *
   * ⚠️ 团长 id **从库里查**，不写死 `1`（种子团长编号会随夹具演进变化）；代退申请用的
   *    token 也由该团长的 `user_id` 登录得到 —— 否则「#1 不再服务 1 号楼」时本组会以
   *    一个看不懂的错误失败。
   * ⚠️ 下面两条前置断言（团长 id 是整数 / 绑定返回 `code === 0`）**不是装饰**：绑不上
   *    团长时下单会撞 `30026`，而 `30026` 报出来的样子和「退款审批有问题」完全不同，
   *    会把人带到错误方向。
   * ⚠️ R2 的余额（¥20.00）仍由脚本 `writeDb` 预置：本地没有充值接口，而余额抵扣必须
   *    在下单那一刻**真的发生**，否则「退款拆两路」无从验起。
   * ⚠️ 旧注释另有一句「一个用户同一出餐日只能下一单（U6 → 30004）」也是过期的：那条
   *    判定已于 2026-10-03 从 `order.service.ts` 移除（一人一日可多单）。本组不依赖它。
   */
  if (!orderWindowOpen) {
    fail(
      '§16 前置：当前不在下单窗口 —— 退款审批整组跳过',
      '（与 §15 同一前提：北京时间 14:00–23:00）',
    );
  } else {
    const K16 = (s) => `e2e-m3-rf-${stamp}-${s}`;

    // ---------------------------------------------------------- 前置：本楼团长
    // 团长 id 从库里查（不写死 1）：种子团长编号会随夹具演进变化，
    // 写死会在「#1 不再服务 1 号楼」时以一个看不懂的错误失败。
    const bLeaderRow = readDb(
      'SELECT id, user_id FROM ab_team_leader WHERE building_id = 1 AND status = 1 ORDER BY id LIMIT 1',
    );
    const bLeaderId = Number(bLeaderRow?.id);
    assert(
      Number.isInteger(bLeaderId) && bLeaderId > 0,
      '§16 前置①：1 号楼存在在职团长（id 从 `ab_team_leader` 查得、必须是整数，不写死 1）',
      `leaderId=${bLeaderRow?.id} userId=${bLeaderRow?.user_id}`,
    );

    // 代退申请必须由**订单归属的那位团长本人**发起（`LeaderGuard` + `isOrderAttributedTo`），
    // 故 token 从团长的 `user_id` 登录取得 —— 不假定「团长 1 = 李明」。
    const ldr1 = (await userLogin(`dev:${bLeaderRow?.user_id}`)).token;
    assert(
      typeof ldr1 === 'string' && ldr1 !== '',
      '§16 前置①b：归属团长本人可登录（代退 token 由团长 `user_id` 换来，不硬编码 1001）',
      `leaderUserId=${bLeaderRow?.user_id} hasToken=${!!ldr1}`,
    );

    /**
     * 现造一名「楼 1 团员」：登录即注册 → 挂楼（并给一个可定位的昵称）→ 绑本楼在职团长。
     *
     * 返回值与种子用户同形（`{ token, userId, nickname }`），故下文只换 token 的来源，
     * 断言语义一处不动。
     * ⚠️ 用户名**固定不带时间戳**：重跑复用同一账号，不会每跑一轮就在库里攒三个用户。
     * ⚠️ 昵称也在这里落：登录注册的默认昵称恒为「微信用户」，三个现造账号**重名**，
     *    而 D40 那条「关键词可按昵称命中」必须能唯一定位到 R1 —— 故给夹具预置一个
     *    可定位的昵称（与余额同一性质：预置**输入**，不碰被测接口负责写的任何字段）。
     */
    const mkMember16 = async (label, code) => {
      const r = await userLogin(code);
      const nickname = `e2e-m3-团员${label}`;
      const hung = writeDb('UPDATE ab_user SET building_id = 1, nickname = ? WHERE id = ?', [
        nickname,
        r.userId,
      ]);
      const bound = await call('PUT', '/me/leader', {
        token: r.token,
        body: { leaderId: bLeaderId },
      });
      assert(
        Number.isInteger(Number(r.userId)) && hung === 1,
        `§16 前置②${label}：现造团员 \`${code}\` 并挂到 1 号楼（不挂楼会先在「无楼」那一步失败，就测不到退款了）`,
        `userId=${r.userId} 更新行数=${hung}`,
      );
      assert(
        bound.body?.code === 0,
        `§16 前置③${label}：绑定本楼在职团长 leaderId=${bLeaderId}（\`PUT /me/leader\`，与端上「选择团长」同一端点）`,
        `code=${bound.body?.code} msg=${bound.body?.message}`,
      );
      return { token: r.token, userId: r.userId, nickname };
    };

    // R1 = D41 审批通过（未计佣 → 无佣金冲销）· R2 = 余额抵扣拆两路 · R3 = 驳回后重申请
    const r1 = await mkMember16('R1', 'dev:qa-m3-r1');
    const r2 = await mkMember16('R2', 'dev:qa-m3-r2');
    const r3 = await mkMember16('R3', 'dev:qa-m3-r3');

    // ======================================================== 夹具 1 · R1
    // R1 1 份 · 微信全额 · 用于 D41 审批通过（未计佣 → 无佣金冲销）
    const oR1 = await call('POST', '/orders', {
      token: r1.token,
      idem: K16('r1'),
      body: { mealDate: dPlus1, quantity: 1 },
    });
    const noR1 = oR1.body?.data?.orderNo;
    const paidR1 = await call('POST', '/pay/mock/paid', { body: { orderNo: noR1 } });
    const rowR1 = await waitDb(
      'SELECT status, total_amount, pay_amount, balance_used, team_leader_id FROM ab_order WHERE order_no = ?',
      [noR1],
      (r) => r.status === 'paid',
    );
    assert(
      oR1.body?.code === 0 &&
        paidR1.body?.code === 0 &&
        rowR1?.status === 'paid' &&
        Number(rowR1?.pay_amount) === 25.8,
      '§16 夹具 R1 · 现造团员 R1 的 1 份已支付（微信实付 ¥25.80 · 等异步回调落地）',
      `orderNo=${noR1} status=${rowR1?.status} pay=${rowR1?.pay_amount}`,
    );
    // 前置的闭环：绑了团长 ⇒ 单子归属他。若不成立，下面第一条代退必然 10003，
    // 而 10003 的文案说的是「只能对自己团内的订单发起」—— 会把人指去查权限代码。
    assert(
      Number(rowR1?.team_leader_id) === bLeaderId,
      '§16 前置④R1：这张单归属 = 绑定的那位团长（`team_leader_id` 落值，代退才有「自己团内」可言）',
      `order.team_leader_id=${rowR1?.team_leader_id} 期望=${bLeaderId}`,
    );

    const apR1 = await call('POST', `/orders/${noR1}/refund-apply`, {
      token: ldr1,
      body: { reasonType: 'quality', reason: 'e2e · 菜品有异味' },
    });
    const rfR1 = readDb(
      'SELECT id, refund_no, status, amount, order_status_before FROM ab_refund WHERE order_no = ? ORDER BY id DESC LIMIT 1',
      [noR1],
    );
    assert(
      apR1.body?.code === 0 && rfR1?.status === 'applying' && Number(rfR1?.amount) === 25.8,
      'C6 第一段（回归）：代退申请只登记，退款单金额 = 用户实际付出去的钱',
      `applyCode=${apR1.body?.code} refundNo=${rfR1?.refund_no} status=${rfR1?.status} amount=${rfR1?.amount}`,
    );
    assert(
      rfR1?.order_status_before === 'paid',
      'C6 第二段可执行性：申请时落「申请前的订单状态」（状态机对退款分支只有单向箭头，不记就无家可回）',
      `order_status_before=${rfR1?.order_status_before}`,
    );

    // ======================================================== 夹具 2 · R2
    // R2 1 份 · **余额抵扣 ¥5.00** · 用于验证「退款拆两路」
    // 余额账户由佣金入账 / 后台充值产生（本地无充值接口），故用 SQL 预置**输入**；
    // 退款接口负责写的字段（余额变动、流水）一律不碰。
    const cqBal = readDb('SELECT id FROM ab_balance WHERE user_id = ?', [r2.userId]);
    if (cqBal) {
      writeDb("UPDATE ab_balance SET balance = '20.00', version = version + 1 WHERE user_id = ?", [
        r2.userId,
      ]);
    } else {
      writeDb(
        "INSERT INTO ab_balance (user_id, balance, frozen, total_in, total_out, version, created_at, updated_at) VALUES (?, '20.00', '0.00', '20.00', '0.00', 1, datetime('now'), datetime('now'))",
        [r2.userId],
      );
    }
    const balBeforeR2 = readDb('SELECT balance, frozen FROM ab_balance WHERE user_id = ?', [
      r2.userId,
    ]);

    const oR2 = await call('POST', '/orders', {
      token: r2.token,
      idem: K16('r2'),
      body: { mealDate: dPlus1, quantity: 1, useBalanceFen: 500 },
    });
    const noR2 = oR2.body?.data?.orderNo;
    // 显式传 `amountFen` = 实付额（2080），别依赖「省略即取订单实付」的约定 ——
    // 金额一旦对不上，回调会被判为异常而不落库，症状是「订单金额全对但状态不动」
    const paidR2 = await call('POST', '/pay/mock/paid', {
      body: { orderNo: noR2, amountFen: 2080 },
    });
    const rowR2 = await waitDb(
      'SELECT status, total_amount, pay_amount, balance_used FROM ab_order WHERE order_no = ?',
      [noR2],
      (r) => r.status === 'paid',
    );
    assert(
      oR2.body?.code === 0 &&
        paidR2.body?.code === 0 &&
        rowR2?.status === 'paid' &&
        Number(rowR2?.total_amount) === 25.8 &&
        Number(rowR2?.pay_amount) === 20.8 &&
        Number(rowR2?.balance_used) === 5,
      '§16 夹具 R2 · 用余额抵扣 ¥5.00 下单（总额 ¥25.80 = 微信 ¥20.80 + 余额 ¥5.00）',
      `orderNo=${noR2} status=${rowR2?.status} total=${rowR2?.total_amount} pay=${rowR2?.pay_amount} balance=${rowR2?.balance_used}`,
    );

    const apR2 = await call('POST', `/orders/${noR2}/refund-apply`, {
      token: ldr1,
      body: { reasonType: 'missing', reason: 'e2e · 少送一份' },
    });
    const rfR2 = readDb(
      'SELECT id, refund_no, amount FROM ab_refund WHERE order_no = ? ORDER BY id DESC LIMIT 1',
      [noR2],
    );
    assert(
      apR2.body?.code === 0 && Number(rfR2?.amount) === 25.8,
      '退款单金额 = `total_amount − discount_amount`（**不是** pay_amount —— 只退微信那段会让用户少了抵扣）',
      `applyCode=${apR2.body?.code} amount=${rfR2?.amount}`,
    );

    // ======================================================== 夹具 3 · R3
    // R3 1 份 · 用于 D42 驳回 → 回原状态 → 重新申请
    // ⚠️ 归属由 `PUT /me/leader` 写进 `ab_user.team_leader_id` 定下，故**不再传 `leaderCode`**：
    //    硬编码邀请码既绑死「#1 还在服务 1 号楼」，也和上面「团长 id 从库里查」自相矛盾。
    const oR3 = await call('POST', '/orders', {
      token: r3.token,
      idem: K16('r3'),
      body: { mealDate: dPlus1, quantity: 1 },
    });
    const noR3 = oR3.body?.data?.orderNo;
    const paidR3 = await call('POST', '/pay/mock/paid', { body: { orderNo: noR3 } });
    const rowR3Paid = await waitDb(
      'SELECT status FROM ab_order WHERE order_no = ?',
      [noR3],
      (r) => r.status === 'paid',
    );
    const apR3 = await call('POST', `/orders/${noR3}/refund-apply`, {
      token: ldr1,
      body: { reasonType: 'late', reason: 'e2e · 送达延误' },
    });
    const rfR3 = readDb(
      'SELECT id, refund_no, status, order_status_before FROM ab_refund WHERE order_no = ? ORDER BY id DESC LIMIT 1',
      [noR3],
    );
    assert(
      oR3.body?.code === 0 &&
        paidR3.body?.code === 0 &&
        rowR3Paid?.status === 'paid' &&
        apR3.body?.code === 0 &&
        rfR3?.status === 'applying',
      '§16 夹具 R3 · 现造团员 R3 的已支付订单进入代退申请',
      `orderNo=${noR3} status=${rowR3Paid?.status} refundNo=${rfR3?.refund_no} applyCode=${apR3.body?.code}`,
    );

    // ======================================================== A · D40 列表
    const pend40 = await call('GET', '/admin/finance/refunds?tab=pending&pageSize=100', {
      token: adminToken,
    });
    const pendList = pend40.body?.data?.list ?? [];
    assert(
      pend40.body?.code === 0 &&
        pendList.length > 0 &&
        pendList.every((r) => r.status === 'applying'),
      'D40 tab=pending 只含「待审批」（状态集合由服务端展开，端上不自己拼）',
      `code=${pend40.body?.code} count=${pendList.length} statuses=${JSON.stringify([
        ...new Set(pendList.map((r) => r.status)),
      ])}`,
    );
    assert(
      pendList.some((r) => r.refundNo === rfR1.refund_no) &&
        pendList.some((r) => r.refundNo === rfR2.refund_no) &&
        pendList.some((r) => r.refundNo === rfR3.refund_no),
      'D40 三张夹具单都在待审批队列里（每次 verify 跑完都遗留 apply 记录属正常，故用 refundNo 定位而非条数）',
      `含R1=${pendList.some((r) => r.refundNo === rfR1.refund_no)} 含R2/R3同理`,
    );

    const rowPendR2 = pendList.find((r) => r.refundNo === rfR2.refund_no);
    assert(
      rowPendR2?.wxAmountFen === 2080 &&
        rowPendR2?.balanceAmountFen === 500 &&
        rowPendR2?.amountFen === 2580,
      'D40 行内**拆两路**金额：微信 ¥20.80 走通道 + 余额 ¥5.00 单独退回（审批前就能看清钱去哪）',
      `wx=${rowPendR2?.wxAmountFen} balance=${rowPendR2?.balanceAmountFen} total=${rowPendR2?.amountFen}`,
    );
    assert(
      rowPendR2?.canApprove === true &&
        rowPendR2?.canReject === true &&
        rowPendR2?.blockReason === null &&
        rowPendR2?.orderStatusBefore === 'paid' &&
        !!rowPendR2?.orderStatusBeforeText,
      'D40/D42 按钮可用性与「驳回将回到哪」由服务端下发（端上不自行判断状态机）',
      `canApprove=${rowPendR2?.canApprove} before=${rowPendR2?.orderStatusBeforeText}`,
    );

    const kw40 = await call('GET', `/admin/finance/refunds?tab=all&keyword=${noR3}&pageSize=50`, {
      token: adminToken,
    });
    assert(
      kw40.body?.code === 0 &&
        (kw40.body?.data?.list ?? []).length === 1 &&
        kw40.body?.data?.list[0]?.orderNo === noR3,
      'D40 关键词可按**订单号**命中（运营往往是拿着订单号来查退款的）',
      `total=${kw40.body?.data?.total}`,
    );
    // 昵称取 R1 自己的（夹具预置的可定位昵称），不写死「张磊」—— R1 已不是种子用户
    const kwNick = await call(
      'GET',
      `/admin/finance/refunds?tab=all&keyword=${encodeURIComponent(r1.nickname)}&pageSize=50`,
      { token: adminToken },
    );
    assert(
      kwNick.body?.code === 0 && (kwNick.body?.data?.list ?? []).some((r) => r.orderNo === noR1),
      'D40 关键词可按**用户昵称**命中（子查询 ab_user，不靠端上先查用户）',
      `keyword=${r1.nickname} total=${kwNick.body?.data?.total}`,
    );

    const rawPhones40 = JSON.stringify(pendList).match(/1[3-9]\d{9}/g) ?? [];
    assert(
      rawPhones40.length === 0 &&
        pendList.every(
          (r) => r.user?.phoneMasked === null || String(r.user.phoneMasked).includes('****'),
        ),
      'D40 手机号脱敏（后台列表不给全号 —— 完整号只有 D12 导出那条受审计的通道）',
      `found=${rawPhones40.join(',') || '无'}`,
    );
    assert(
      (pend40.body?.data?.statusOptions ?? []).some((s) => s.value === 'refunded') &&
        (pend40.body?.data?.sourceOptions ?? []).some((s) => s.value === 'leader'),
      'D40 枚举映射由服务端下发（状态 / 来源两张表，端上不维护第二份）',
      `statuses=${(pend40.body?.data?.statusOptions ?? []).length} sources=${
        (pend40.body?.data?.sourceOptions ?? []).length
      }`,
    );

    const pg1 = await call('GET', '/admin/finance/refunds?tab=all&page=1&pageSize=1', {
      token: adminToken,
    });
    const pg50 = await call('GET', '/admin/finance/refunds?tab=all&page=1&pageSize=50', {
      token: adminToken,
    });
    assert(
      JSON.stringify(pg1.body?.data?.summary) === JSON.stringify(pg50.body?.data?.summary) &&
        pg1.body?.data?.list?.length === 1,
      'D40 summary 按**同一过滤条件的全量**统计，不受分页影响（与 D8/L10/L19 同一约定）',
      `pending=${pg50.body?.data?.summary?.pendingCount}`,
    );
    assert(
      pg50.body?.data?.summary?.pendingCount === pendList.length,
      'D40 summary 与列表自洽：待审批数 = tab=pending 的总数',
      `summary=${pg50.body?.data?.summary?.pendingCount} list=${pendList.length}`,
    );

    const rfDetail = await call('GET', `/admin/finance/refunds/detail/${rfR1.id}`, {
      token: adminToken,
    });
    assert(
      rfDetail.body?.code === 0 &&
        rfDetail.body?.data?.refundNo === rfR1.refund_no &&
        rfDetail.body?.data?.amountFen === 2580,
      'D40 单条详情可用（通过弹窗里的金额来自服务端，不接受端上计算）',
      `amountFen=${rfDetail.body?.data?.amountFen}`,
    );

    // ======================================================== B · D41 通过
    const appr1 = await call('POST', `/admin/finance/refunds/${rfR1.id}/approve`, {
      token: adminToken,
      body: { remark: 'e2e 已核实，同意退款' },
    });
    const ap1 = appr1.body?.data;
    assert(
      appr1.body?.code === 0 &&
        ap1?.status === 'refunded' &&
        ap1?.refundedFen === 2580 &&
        ap1?.wxRefundedFen === 2580 &&
        ap1?.balanceRefundedFen === 0,
      'D41 审批通过 → 实际退款（全额微信实付走通道原路退）',
      `code=${appr1.body?.code} status=${ap1?.status} wx=${ap1?.wxRefundedFen} balance=${ap1?.balanceRefundedFen}`,
    );
    assert(
      ap1?.orderStatusBefore === 'paid' && ap1?.order?.status === 'refunded',
      'D41 通过后订单收口 refunded，并回带「申请前状态」（审计要知道这一单从哪来）',
      `before=${ap1?.orderStatusBefore} after=${ap1?.order?.status}`,
    );
    assert(
      ap1?.reversal?.commissionReversedFen === 0 && ap1?.reversal?.commissionReversedQuantity === 0,
      'D41 未计佣的订单退款**不产生佣金负行**（反冲逻辑与 D11 完全共用 —— 唯一执行口）',
      `reversed=${ap1?.reversal?.commissionReversedFen}`,
    );
    assert(
      ap1?.reversal?.supplierShareMode === 'not_applicable' &&
        ap1?.reversal?.supplierShareAdjusted === 0,
      'D41 与 D11 **同口径**（唯一执行口 = ReversalService）：不论走审批通过还是后台强制，退款**都不冲减**供应商采购应付',
      `mode=${ap1?.reversal?.supplierShareMode} rows=${ap1?.reversal?.supplierShareAdjusted}`,
    );

    const rfR1After = readDb(
      'SELECT status, auditor_id, audit_at, audit_remark, wx_refund_no, refunded_at, reversed FROM ab_refund WHERE id = ?',
      [rfR1.id],
    );
    assert(
      rfR1After?.status === 'refunded' &&
        Number(rfR1After?.auditor_id) > 0 &&
        !!rfR1After?.audit_at &&
        String(rfR1After?.audit_remark).includes('同意退款') &&
        !!rfR1After?.wx_refund_no &&
        Number(rfR1After?.reversed) === 1,
      'D41 落库：审批人 / 审批时刻 / 审批备注 / 微信退款单号 / 反向结算位全部写实（谁批的、什么时候批的、钱退到哪）',
      `status=${rfR1After?.status} auditor=${rfR1After?.auditor_id} wxNo=${rfR1After?.wx_refund_no} reversed=${rfR1After?.reversed}`,
    );
    const commR1 = readRows(
      'SELECT id FROM ab_commission WHERE order_id = (SELECT id FROM ab_order WHERE order_no = ?)',
      [noR1],
    );
    assert(
      commR1.length === 0,
      'D41 该单从未计佣 → 库里也无佣金行（不存在「凭空写一条反向冲销」）',
      `rows=${commR1.length}`,
    );

    const apAgain = await call('POST', `/admin/finance/refunds/${rfR1.id}/approve`, {
      token: adminToken,
      body: {},
    });
    assert(
      apAgain.body?.code === 40013,
      'D41 幂等闸门：已退款的单再审批 → 40013（不产生第二笔出款）',
      `code=${apAgain.body?.code} msg=${apAgain.body?.message}`,
    );
    const rejAgain = await call('POST', `/admin/finance/refunds/${rfR1.id}/reject`, {
      token: adminToken,
      body: { reason: 'e2e 已终态' },
    });
    assert(
      rejAgain.body?.code === 40013,
      'D42 已终态的单也不可驳回 → 40013（终态不可逆，状态位是唯一依据）',
      `code=${rejAgain.body?.code}`,
    );
    assert(
      typeof rejAgain.body?.message === 'string' &&
        rejAgain.body.message !== '' &&
        rejAgain.body.message !== '业务异常',
      '错误码 40013 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(rejAgain.body?.message)}`,
    );
    const apMissing = await call('POST', '/admin/finance/refunds/99999999/approve', {
      token: adminToken,
      body: {},
    });
    assert(
      apMissing.body?.code === 40012,
      'D41 不存在的退款单 → 40012（与「状态不对」区分，便于端上提示不同话术）',
      `code=${apMissing.body?.code}`,
    );
    assert(
      typeof apMissing.body?.message === 'string' &&
        apMissing.body.message !== '' &&
        apMissing.body.message !== '业务异常',
      '错误码 40012 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(apMissing.body?.message)}`,
    );

    // ======================================================== C · D41 两路退款
    const appr2 = await call('POST', `/admin/finance/refunds/${rfR2.id}/approve`, {
      token: fin2.token, // 财务也能审批（类/方法级白名单都含 finance）
      body: { remark: 'e2e 财务审批' },
    });
    const ap2 = appr2.body?.data;
    assert(
      appr2.body?.code === 0 &&
        ap2?.wxRefundedFen === 2080 &&
        ap2?.balanceRefundedFen === 500 &&
        ap2?.refundedFen === 2580,
      'D41 退款**拆两路**：微信实付 ¥20.80 原路退 + 余额抵扣 ¥5.00 退回余额（把余额喂给通道会被微信拒，喂进去了就是重复出款）',
      `wx=${ap2?.wxRefundedFen} balance=${ap2?.balanceRefundedFen} 合计=${ap2?.refundedFen}`,
    );

    const balAfterR2 = readDb('SELECT balance, frozen FROM ab_balance WHERE user_id = ?', [
      r2.userId,
    ]);
    assert(
      Number(balAfterR2?.balance) === Number(balBeforeR2?.balance),
      'D41 余额回到下单前（下单冻结 → 支付消费 → 退款退回可用余额，三段闭环）',
      `${balBeforeR2?.balance} → ${balAfterR2?.balance}`,
    );
    const refundLog = readDb(
      "SELECT type, direction, amount, related_id FROM ab_balance_log WHERE type = 'refund' AND related_id = ? ORDER BY id DESC LIMIT 1",
      [rfR2.refund_no],
    );
    assert(
      !!refundLog && Number(refundLog?.direction) === 1 && Number(refundLog?.amount) === 5,
      'D41 余额退回写流水（type=refund · direction=+1 · 关联退款单号）—— 与 L19 余额流水同一本账',
      `type=${refundLog?.type} dir=${refundLog?.direction} amount=${refundLog?.amount}`,
    );
    const appr2Again = await call('POST', `/admin/finance/refunds/${rfR2.id}/approve`, {
      token: adminToken,
      body: {},
    });
    assert(
      appr2Again.body?.code === 40013,
      'D41 财务审批后 admin 重复审批同样被拦（幂等与角色无关）',
      `code=${appr2Again.body?.code}`,
    );
    assert(
      typeof appr2Again.body?.message === 'string' &&
        appr2Again.body.message !== '' &&
        appr2Again.body.message !== '业务异常',
      '错误码 40013 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(appr2Again.body?.message)}`,
    );

    // ======================================================== D · D42 驳回
    const rej3 = await call('POST', `/admin/finance/refunds/${rfR3.id}/reject`, {
      token: adminToken,
      body: { reason: 'e2e 已补送，不予退款' },
    });
    const rj3 = rej3.body?.data;
    assert(
      rej3.body?.code === 0 &&
        rj3?.refundStatus === 'rejected' &&
        rj3?.orderStatus === 'paid' &&
        rj3?.orderStatusText === '已支付' &&
        rj3?.fundsMoved === false,
      'D42 驳回 → 订单回到**申请前**状态（paid），且回执明确「资金零变动」',
      `refund=${rj3?.refundStatus} order=${rj3?.orderStatus}/${rj3?.orderStatusText} fundsMoved=${rj3?.fundsMoved}`,
    );
    const rowR3AfterRej = readDb('SELECT status FROM ab_order WHERE order_no = ?', [noR3]);
    const rfR3AfterRej = readDb('SELECT status, audit_remark FROM ab_refund WHERE id = ?', [
      rfR3.id,
    ]);
    assert(
      rowR3AfterRej?.status === 'paid' &&
        rfR3AfterRej?.status === 'rejected' &&
        String(rfR3AfterRej?.audit_remark).includes('已补送'),
      'D42 落库：订单回 paid + 退款单 rejected + 驳回理由入审计（不做无理由驳回）',
      `order=${rowR3AfterRej?.status} refund=${rfR3AfterRej?.status} remark=${rfR3AfterRej?.audit_remark}`,
    );
    const balLogR3 = readDb('SELECT COUNT(*) AS c FROM ab_balance_log WHERE related_id = ?', [
      rfR3.refund_no,
    ]);
    assert(
      Number(balLogR3?.c) === 0,
      'D42 驳回**不产生任何资金流水**（第一段没冻钱、第二段驳回也不可能退钱 —— 资金零变动要用账来证）',
      `balance_log(related=${rfR3.refund_no})=${balLogR3?.c}`,
    );

    // 驳回不是终局：团长可以重新提交（真实场景：原因填错被驳回）
    const apR3b = await call('POST', `/orders/${noR3}/refund-apply`, {
      token: ldr1,
      body: { reasonType: 'quality', reason: 'e2e · 重新提交（原因更正）' },
    });
    const rfR3b = readDb(
      'SELECT id, refund_no, status, order_status_before FROM ab_refund WHERE order_no = ? ORDER BY id DESC LIMIT 1',
      [noR3],
    );
    assert(
      apR3b.body?.code === 0 &&
        rfR3b?.status === 'applying' &&
        rfR3b?.refund_no !== rfR3.refund_no &&
        rfR3b?.order_status_before === 'paid',
      'D42 驳回后可**重新申请**（生成新退款单，原驳回单保留备查；旧的 rejected 不占幂等位）',
      `refundNo=${rfR3b?.refund_no} before=${rfR3b?.order_status_before}`,
    );

    // ======================================================== E · 缺原状态 → 40014
    writeDb('UPDATE ab_refund SET order_status_before = NULL WHERE id = ?', [rfR3b.id]);
    const rejNoOrigin = await call('POST', `/admin/finance/refunds/${rfR3b.id}/reject`, {
      token: adminToken,
      body: { reason: 'e2e 缺原状态' },
    });
    assert(
      rejNoOrigin.body?.code === 40014 && /原状态/.test(String(rejNoOrigin.body?.message)),
      'D42 缺「申请前状态」→ 40014 并拒绝执行（**fail-closed**：猜一个状态比操作失败更糟）',
      `code=${rejNoOrigin.body?.code} msg=${rejNoOrigin.body?.message}`,
    );
    const rowR3NoOrigin = readDb('SELECT status FROM ab_order WHERE order_no = ?', [noR3]);
    const rfR3bNoOrigin = readDb('SELECT status FROM ab_refund WHERE id = ?', [rfR3b.id]);
    assert(
      rowR3NoOrigin?.status === 'refund_applying' && rfR3bNoOrigin?.status === 'applying',
      'D42 40014 时订单与退款单**双双原地不动**（不产生「驳回失败但状态已改」的半截结果）',
      `order=${rowR3NoOrigin?.status} refund=${rfR3bNoOrigin?.status}`,
    );

    // 补齐数据后照常执行 —— 40014 是「数据闸门」，不是「把单据永久锁死」
    writeDb('UPDATE ab_refund SET order_status_before = ? WHERE id = ?', ['paid', rfR3b.id]);
    const rejFixed = await call('POST', `/admin/finance/refunds/${rfR3b.id}/reject`, {
      token: adminToken,
      body: { reason: 'e2e 补齐原状态后驳回' },
    });
    assert(
      rejFixed.body?.code === 0 &&
        rejFixed.body?.data?.orderStatus === 'paid' &&
        rejFixed.body?.data?.refundStatus === 'rejected',
      'D42 补齐原状态后可正常驳回（fail-closed 只在缺数据时拦，不误伤正常流程）',
      `code=${rejFixed.body?.code} order=${rejFixed.body?.data?.orderStatus}`,
    );
    const apOnRejected = await call('POST', `/admin/finance/refunds/${rfR3b.id}/approve`, {
      token: adminToken,
      body: {},
    });
    assert(
      apOnRejected.body?.code === 40013,
      'D42 已驳回的单**不可再通过** → 40013（终态不可逆：要退就重新申请，留痕才清楚）',
      `code=${apOnRejected.body?.code}`,
    );
    assert(
      typeof apOnRejected.body?.message === 'string' &&
        apOnRejected.body.message !== '' &&
        apOnRejected.body.message !== '业务异常',
      '错误码 40013 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(apOnRejected.body?.message)}`,
    );

    // 第三张：驳回**不消耗申请次数**，最终收口为已退款
    const apR3c = await call('POST', `/orders/${noR3}/refund-apply`, {
      token: ldr1,
      body: { reasonType: 'quality', reason: 'e2e · 二度更正后提交' },
    });
    const rfR3c = readDb(
      'SELECT id, refund_no, status FROM ab_refund WHERE order_no = ? ORDER BY id DESC LIMIT 1',
      [noR3],
    );
    assert(
      apR3c.body?.code === 0 &&
        rfR3c?.status === 'applying' &&
        rfR3c?.refund_no !== rfR3.refund_no &&
        rfR3c?.refund_no !== rfR3b.refund_no,
      '同一个订单可**反复申请**（每次生成新退款单，前两张 rejected 留在库里备查 —— 审计看得到「提了几次、为什么被拒」）',
      `三次单号=${rfR3.refund_no}/${rfR3b.refund_no}/${rfR3c?.refund_no}`,
    );
    const appr3 = await call('POST', `/admin/finance/refunds/${rfR3c.id}/approve`, {
      token: adminToken,
      body: { remark: 'e2e 三度往来后通过' },
    });
    assert(
      appr3.body?.code === 0 &&
        appr3.body?.data?.status === 'refunded' &&
        appr3.body?.data?.refundedFen === 2580 &&
        appr3.body?.data?.orderStatusBefore === 'paid',
      'D41 三度往来后最终退款成功（审批与「申请过几次」无关，只看当前这张单的状态）',
      `code=${appr3.body?.code} refunded=${appr3.body?.data?.refundedFen}`,
    );

    // ======================================================== F · 权限边界
    const opName = `e2e_ops_${stamp}`;
    const mkOp = await call('POST', '/admin/system/accounts', {
      token: adminToken,
      body: { username: opName, password: PWD, role: 'operator', realName: 'e2e 运营专员' },
    });
    const op = await adminLogin(opName, PWD);
    const opRead = await call('GET', '/admin/finance/refunds?tab=pending&pageSize=1', {
      token: op.token,
    });
    assert(
      mkOp.body?.code === 0 && opRead.body?.code === 0,
      'D40 类级白名单含 operator：运营**能看**待审批队列（要跟进用户，不能两眼一抹黑）',
      `code=${opRead.body?.code}`,
    );
    const opApprove = await call('POST', `/admin/finance/refunds/${rfR1.id}/approve`, {
      token: op.token,
      body: {},
    });
    assert(
      opApprove.body?.code === 10003,
      'D41/D42 **方法级收窄**：operator 能看不能批 → 10003（决定「钱退不退」是资金动作，不该由运营拍板）',
      `code=${opApprove.body?.code}`,
    );
    assert(
      typeof opApprove.body?.message === 'string' &&
        opApprove.body.message !== '' &&
        opApprove.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(opApprove.body?.message)}`,
    );

    const viewerName16 = `e2e_vw_${stamp}`;
    await call('POST', '/admin/system/accounts', {
      token: adminToken,
      body: { username: viewerName16, password: PWD, role: 'viewer', realName: 'e2e 只读观察者' },
    });
    const viewer16 = await adminLogin(viewerName16, PWD);
    const viewRead = await call('GET', '/admin/finance/refunds?tab=all&pageSize=1', {
      token: viewer16.token,
    });
    assert(
      viewRead.body?.code === 10003,
      'D40 viewer 两级白名单都进不来 → 10003（只读观察者只有看板）',
      `code=${viewRead.body?.code}`,
    );
    assert(
      typeof viewRead.body?.message === 'string' &&
        viewRead.body.message !== '' &&
        viewRead.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(viewRead.body?.message)}`,
    );
    const userReadRefund = await call('GET', '/admin/finance/refunds', { token: u.token });
    assert(
      userReadRefund.body?.code === 10003,
      '双主体隔离：小程序 token 打 /admin/finance/refunds → 10003（与 /leader/* 天然分开）',
      `code=${userReadRefund.body?.code}`,
    );
    assert(
      typeof userReadRefund.body?.message === 'string' &&
        userReadRefund.body.message !== '' &&
        userReadRefund.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(userReadRefund.body?.message)}`,
    );
    const finApproveDone = await call('POST', `/admin/finance/refunds/${rfR1.id}/approve`, {
      token: fin2.token,
      body: {},
    });
    assert(
      finApproveDone.body?.code === 40013,
      'finance 有审批权限：拿到的是**业务层**的 40013（守卫放行，状态闸门拦下）—— 与 operator 的 10003 区分开',
      `code=${finApproveDone.body?.code}`,
    );
    assert(
      typeof finApproveDone.body?.message === 'string' &&
        finApproveDone.body.message !== '' &&
        finApproveDone.body.message !== '业务异常',
      '错误码 40013 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(finApproveDone.body?.message)}`,
    );

    // ======================================================== G · 操作日志
    const finLogs = await call('GET', '/admin/system/logs?module=finance&page=1&pageSize=50', {
      token: adminToken,
    });
    const finActions = (finLogs.body?.data?.list ?? []).map((r) => r.action);
    assert(
      finActions.some((a) => a.includes('退款审批通过')) &&
        finActions.some((a) => a.includes('退款审批驳回')),
      'D41/D42 声明式 @OperationLog() 生效：通过 / 驳回都自动落库（业务模块零侵入）',
      `actions=${JSON.stringify([...new Set(finActions)])}`,
    );
    const approveLog = (finLogs.body?.data?.list ?? []).find(
      (r) => r.action.includes('退款审批通过') && String(r.targetId) === String(rfR1.id),
    );
    assert(
      !!approveLog,
      'D41 操作日志的 targetId = **退款单 id**（可按退款单号追溯「谁批的」，与 D10 的 targetParam 同一机制）',
      `targetId=${approveLog?.targetId} 期望=${rfR1.id}`,
    );

    // ======================================================== H · 与 D8/D9 联动
    const listAfterAll = await call('GET', `/admin/orders?mealDate=${dPlus1}&pageSize=100`, {
      token: adminToken,
    });
    const d8R1 = (listAfterAll.body?.data?.list ?? []).find((r) => r.orderNo === noR1);
    const d8R3 = (listAfterAll.body?.data?.list ?? []).find((r) => r.orderNo === noR3);
    assert(
      d8R1?.status === 'refunded' &&
        d8R1?.refund?.status === 'refunded' &&
        d8R1?.refund?.statusText === '已退款',
      'D8 订单列表反映最新退款单（审批通过后运营在订单中心也看得到结果）',
      `status=${d8R1?.status} refund=${d8R1?.refund?.statusText}`,
    );
    assert(
      d8R3?.status === 'refunded' && d8R3?.refund?.statusText === '已退款',
      'D8 同一订单的「驳回 → 重新申请 → 通过」最终收口为已退款（多张退款单时取最新一张）',
      `status=${d8R3?.status} refund=${d8R3?.refund?.statusText}`,
    );
    const detAfter = await call('GET', `/admin/orders/${noR1}`, { token: adminToken });
    assert(
      detAfter.body?.data?.actions?.canForceRefund === false &&
        /退款/.test(String(detAfter.body?.data?.actions?.refundBlockReason)),
      'D9 已退款订单的 canForceRefund=false 且给出原因（D11 不会再被误点）',
      `reason=${detAfter.body?.data?.actions?.refundBlockReason}`,
    );
  }

  // ==========================================================================
  // §17 M3-5 团长名录 / 任命 / 变更 / 资质补录（D19–D22）
  // ==========================================================================
  log('\n§17 M3-5 后台团长管理（D19–D22）');

  /**
   * 本组**不依赖下单窗口** —— 团长域是主数据，与订单链路无关，故随时可跑。
   *
   * 【夹具为何全部自造】`verify` 串跑时 `e2e-m1` / `e2e-m2` 已经写过库
   *   （m2 的 L20 退出团长会改 `ab_team_leader.status`，L22 会改 `invited_formal_count`），
   *   若拿种子团长做**写**操作的断言，「单跑绿、串跑红」几乎必然发生。
   *   因此本组：
   *     · 名册/详情/筛选只读种子（`李明`/`王芳` 等人的档案不会被 m1/m2 改）；
   *     · 一切写操作（任命 / 转交 / 改级 / 停用 / 恢复）都落在**自造**的团长身上；
   *     · 断言只用「自己造出来的数据」与**相对变化**，不硬编码总数。
   *
   * 【为什么不用固定手机号】`ab_team_leader.phone` 唯一 —— 写死 `13900000001`
   *   在第二次跑（不重新 seed）时会撞上上一轮留下的团长 → 20004 假红。
   *   故手机号用 `139${stamp}` 这类「11 位 + 时间戳」拼法，天然幂等。
   */
  const lAdmin = adminToken;
  const tag = `e2e_ld_${stamp}`;

  // ---------------------------------------------------------- 前置：挑两栋空楼
  const emptyBuildings = readRows(
    `SELECT b.id, b.name, b.building_group_id AS gid FROM ab_building b
      WHERE b.status = 1 AND b.deleted_at IS NULL
        AND b.id NOT IN (
          SELECT building_id FROM ab_team_leader WHERE status = 1 AND deleted_at IS NULL
        )
      ORDER BY b.id`,
  );
  const emptyA = Number(emptyBuildings[0]?.id ?? 0);
  const emptyB = Number(emptyBuildings[1]?.id ?? 0);
  assert(
    emptyA > 0 && emptyB > 0 && emptyA !== emptyB,
    '§17 前置：存在至少 2 栋「在用且无在职团长」的办公楼（D20 任命与 D21 换楼的靶子）',
    `A=${emptyA}(${emptyBuildings[0]?.name}) B=${emptyB}(${emptyBuildings[1]?.name})`,
  );
  /**
   * ⚠️ 原来这里还取过一栋「已有在职团长」的种子楼，专门给 `20012 BUILDING_LEADER_OCCUPIED`
   *    那条断言用。**2026-12-03 起 20012 不再抛出**（用户口径：「一栋楼可以有多位团长」），
   *    于是「已有多位团长的楼」不再是异常场景、而是一个**必须能用**的正常状态 ——
   *    本组改为**自造**：`x` / `w` 先后被任命到 `emptyA`（纯新增，两位并存），
   *    需要「换到有人的楼」时把 `w` 从 `emptyA` 挪到 `emptyB`（此时 `y` 已在 `emptyB`）。
   *    自造而不是借种子，理由与本节开头一致：种子团长在串跑时可能已被 m1/m2 改动，
   *    拿它当靶子必然「单跑绿、串跑红」。
   */

  // ======================================================== A · D19 名录
  const rosterAll = await call('GET', '/admin/leaders?pageSize=100', { token: lAdmin });
  const rosterData = rosterAll.body?.data ?? {};
  assert(
    rosterAll.body?.code === 0 && rosterData.view === 'roster' && Array.isArray(rosterData.list),
    'D19 默认视图 = roster（团长名册），返回 list / summary / 选项下发',
    `code=${rosterAll.body?.code} view=${rosterData.view} n=${rosterData.list?.length}`,
  );

  const sumA = rosterData.summary ?? {};
  assert(
    sumA.totalCount >= 5 &&
      sumA.activeCount + sumA.suspendedCount === sumA.totalCount &&
      sumA.traineeCount + sumA.formalCount + sumA.goldCount + sumA.chiefCount === sumA.totalCount,
    'D19 summary 口径自洽：在职+停职 = 总数，四级人数之和 = 总数（写死数字会被串跑打翻）',
    `total=${sumA.totalCount} 在职=${sumA.activeCount} 停职=${sumA.suspendedCount} 等级和=${
      sumA.traineeCount + sumA.formalCount + sumA.goldCount + sumA.chiefCount
    }`,
  );
  assert(
    sumA.pendingAuditCount === 0,
    'D19 **C3 口径表达**：pendingAuditCount 恒为 0 —— 团长「申请即生效」，不存在待审核队列',
    `pending=${sumA.pendingAuditCount}`,
  );

  const rosterPaged = await call('GET', '/admin/leaders?page=1&pageSize=1', { token: lAdmin });
  assert(
    rosterPaged.body?.data?.summary?.totalCount === sumA.totalCount &&
      (rosterPaged.body?.data?.list ?? []).length === 1,
    'D19 summary 是**同一过滤条件的全量**，不受分页影响（翻页时 KPI 卡不跳）',
    `分页后 summary=${rosterPaged.body?.data?.summary?.totalCount} / 全量=${sumA.totalCount}`,
  );

  const row0 = rosterData.list?.[0] ?? {};
  assert(
    /^\d{3}\*{4}\d{4}$/.test(String(row0.phoneMasked)) && !/\d{11}/.test(JSON.stringify(row0)),
    'D19 手机号**一律脱敏**（运营看名录不需要完整号；去 D12 导出才给全号且留痕）',
    `phoneMasked=${row0.phoneMasked}`,
  );
  assert(
    typeof row0.levelLabel === 'string' &&
      row0.levelLabel.length > 0 &&
      /%$/.test(String(row0.commissionRateText)),
    "D19 行内自带文案：levelLabel + commissionRateText（如 '12%'），端上不拼字符串",
    `level=${row0.level}/${row0.levelLabel} rate=${row0.commissionRate} → ${row0.commissionRateText}`,
  );
  assert(
    rosterData.actions?.canManage === true && rosterData.actions?.canAudit === true,
    'D19 按钮可用性口径唯一在服务端：admin 下发 canManage/canAudit = true',
    `actions=${JSON.stringify(rosterData.actions)}`,
  );
  assert(
    (rosterData.levelOptions ?? []).length === 4 &&
      (rosterData.statusOptions ?? []).length === 2 &&
      (rosterData.levelOptions ?? []).every((o) => o.rateText && o.monthlyOrders !== undefined),
    'D19 下拉下发：四级各带费率与 C2 双条件（月单 + 介绍转正数），端上不维护第二份',
    `levels=${(rosterData.levelOptions ?? []).map((o) => `${o.key}/${o.rateText}`).join(',')}`,
  );

  const byLevel = await call('GET', '/admin/leaders?level=chief&pageSize=100', { token: lAdmin });
  const chiefRows = byLevel.body?.data?.list ?? [];
  assert(
    byLevel.body?.code === 0 &&
      chiefRows.length > 0 &&
      chiefRows.every((r) => r.level === 'chief') &&
      byLevel.body?.data?.summary?.totalCount === chiefRows.length &&
      byLevel.body?.data?.summary?.chiefCount === chiefRows.length,
    'D19 等级过滤：命中行全是该等级，且 summary 同步收窄（汇总跟着筛选走，不是全量汇总）',
    `n=${chiefRows.length} summary.total=${byLevel.body?.data?.summary?.totalCount}`,
  );

  const byGroup = await call('GET', '/admin/leaders?groupId=1&pageSize=100', { token: lAdmin });
  const g1Rows = byGroup.body?.data?.list ?? [];
  assert(
    byGroup.body?.code === 0 &&
      g1Rows.length > 0 &&
      g1Rows.every((r) => Number(r.groupId) === 1) &&
      g1Rows.length === byGroup.body?.data?.summary?.totalCount,
    'D19 楼群过滤：经 ab_building.building_group_id 归属（子查询而非 JOIN，避免 total 虚高）',
    `n=${g1Rows.length} groups=${JSON.stringify([...new Set(g1Rows.map((r) => r.groupId))])}`,
  );

  const bySuspended = await call('GET', '/admin/leaders?status=2&pageSize=100', { token: lAdmin });
  assert(
    bySuspended.body?.code === 0 &&
      (bySuspended.body?.data?.list ?? []).every((r) => r.status === 2) &&
      bySuspended.body?.data?.summary?.activeCount === 0,
    'D19 状态过滤：只出停职，且过滤后 activeCount = 0（汇总与列表同源同过滤）',
    `n=${bySuspended.body?.data?.list?.length} active=${bySuspended.body?.data?.summary?.activeCount}`,
  );

  const byKwName = await call('GET', `/admin/leaders?keyword=${encodeURIComponent('李明')}`, {
    token: lAdmin,
  });
  assert(
    (byKwName.body?.data?.list ?? []).some((r) => r.realName === '李明'),
    'D19 关键词命中**姓名**',
    `n=${byKwName.body?.data?.list?.length}`,
  );
  const byKwPhone = await call('GET', '/admin/leaders?keyword=18600000001', { token: lAdmin });
  assert(
    (byKwPhone.body?.data?.list ?? []).some((r) => Number(r.userId) === 1001),
    'D19 关键词命中**完整手机号**（库里存明文，脱敏只发生在出参）',
    `n=${byKwPhone.body?.data?.list?.length}`,
  );
  const byKwNick = await call('GET', `/admin/leaders?keyword=${encodeURIComponent('微信用户')}`, {
    token: lAdmin,
  });
  const nickTotal = await call('GET', '/admin/leaders?pageSize=1', { token: lAdmin });
  assert(
    byKwNick.body?.code === 0 &&
      (byKwNick.body?.data?.summary?.totalCount ?? 0) <=
        (nickTotal.body?.data?.summary?.totalCount ?? 0),
    'D19 关键词也可命中**微信昵称**（子查询 ab_user，只列允许字段）',
    `昵称命中=${byKwNick.body?.data?.summary?.totalCount} 全量=${nickTotal.body?.data?.summary?.totalCount}`,
  );

  const badStatus = await call('GET', '/admin/leaders?status=9', { token: lAdmin });
  const badLevel = await call('GET', '/admin/leaders?level=nope', { token: lAdmin });
  const badView = await call('GET', '/admin/leaders?view=xxx', { token: lAdmin });
  assert(
    badStatus.body?.code === 10001 && badLevel.body?.code === 10001 && badView.body?.code === 10001,
    'D19 DTO 白名单：status / level / view 非法值一律 10001（挡在业务层之前）',
    `status=${badStatus.body?.code} level=${badLevel.body?.code} view=${badView.body?.code}`,
  );
  assert(
    typeof badStatus.body?.message === 'string' &&
      badStatus.body.message !== '' &&
      badStatus.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(badStatus.body?.message)}`,
  );
  assert(
    typeof badLevel.body?.message === 'string' &&
      badLevel.body.message !== '' &&
      badLevel.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(badLevel.body?.message)}`,
  );
  assert(
    typeof badView.body?.message === 'string' &&
      badView.body.message !== '' &&
      badView.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(badView.body?.message)}`,
  );

  const opts = await call('GET', '/admin/leaders/filter-options', { token: lAdmin });
  assert(
    opts.body?.code === 0 &&
      (opts.body?.data?.groups ?? []).length > 0 &&
      (opts.body?.data?.buildings ?? []).length > 0 &&
      opts.body?.data?.id === undefined,
    '路由顺序：GET /admin/leaders/filter-options 未被 GET :id 吞掉；筛选器自带楼群/楼（不反向依赖 M3-6）',
    `code=${opts.body?.code} groups=${opts.body?.data?.groups?.length} buildings=${opts.body?.data?.buildings?.length}`,
  );

  // ================================================ B · D19 申请流水
  const apps = await call('GET', '/admin/leaders?view=applications&days=90&pageSize=100', {
    token: lAdmin,
  });
  const appRows = apps.body?.data?.list ?? [];
  assert(
    apps.body?.code === 0 && apps.body?.data?.view === 'applications' && appRows.length > 0,
    'D19 view=applications 申请流水（与名册同一接口，靠 view 分流而非另开一个端点）',
    `code=${apps.body?.code} n=${appRows.length}`,
  );
  assert(
    appRows.every((r) => !('wechatId' in r) && !('wechat_id' in r)) &&
      appRows.some((r) => r.openidTail),
    'D19 申请流水**不返回微信号**（数据模型从未采集）—— 造假值比留空更危险',
    `keys=${JSON.stringify(Object.keys(appRows[0] ?? {}))}`,
  );
  assert(
    typeof apps.body?.data?.notes?.wechatId === 'string' &&
      apps.body?.data?.notes?.wechatId.length > 10 &&
      apps.body?.data?.summary?.pendingAuditCount === 0,
    'D19 notes.wechatId 如实写明偏差（本期以昵称 + openid 后 6 位代替，界面不得假装有微信号）',
    `note=${String(apps.body?.data?.notes?.wechatId).slice(0, 24)}…`,
  );
  assert(
    appRows.some((r) => r.inviterText && r.inviterText !== '—（直接申请）') &&
      appRows.some((r) => r.inviterText === '—（直接申请）'),
    'D19 流水带推荐人（C2 晋级审计的原始依据），无邀请人时显示「直接申请」',
    `sample=${JSON.stringify([...new Set(appRows.map((r) => r.inviterText))].slice(0, 3))}`,
  );
  const apps1 = await call('GET', '/admin/leaders?view=applications&days=1&pageSize=100', {
    token: lAdmin,
  });
  assert(
    apps1.body?.code === 0 &&
      (apps1.body?.data?.list ?? []).length <= appRows.length &&
      apps1.body?.data?.summary?.days === 1,
    'D19 days 回溯天数生效（days=1 的结果是 days=90 的子集）',
    `d1=${apps1.body?.data?.list?.length} d90=${appRows.length}`,
  );

  // ======================================================== C · D19 详情
  const det1 = await call('GET', '/admin/leaders/1', { token: lAdmin });
  const p1 = det1.body?.data?.profile ?? {};
  assert(
    det1.body?.code === 0 &&
      p1.realName === '李明' &&
      Number(p1.commissionRate).toFixed(4) === '0.1200' &&
      p1.commissionRateText === '12%',
    'D19 详情：档案含等级与费率（首次席 12%）—— 费率是钱，等级只是标签',
    `code=${det1.body?.code} name=${p1.realName} rate=${p1.commissionRate} → ${p1.commissionRateText}`,
  );
  assert(
    (det1.body?.data?.invitees ?? []).length >= 3,
    'D19 详情含**裂变链下行**（李明推荐了王芳/张磊/赵静 —— 种子 3 条邀请关系）',
    `invitees=${det1.body?.data?.invitees?.length}`,
  );
  assert(
    Array.isArray(det1.body?.data?.commissions) &&
      Array.isArray(det1.body?.data?.operationLogs) &&
      p1.payoutBound !== undefined,
    'D19 详情含佣金流水（含反向冲销负行）、操作日志、收款绑定状态',
    `commissions=${det1.body?.data?.commissions?.length} logs=${det1.body?.data?.operationLogs?.length}`,
  );
  const det3 = await call('GET', '/admin/leaders/3', { token: lAdmin });
  assert(
    det3.body?.code === 0 &&
      Number(det3.body?.data?.inviter?.leaderId) === 1 &&
      det3.body?.data?.inviteChannel === 'link',
    'D19 详情含**裂变链上行**（张磊由李明以「分享链接」推荐 —— channel 落 qrcode/link/poster/self）',
    `inviter=${JSON.stringify(det3.body?.data?.inviter)} channel=${det3.body?.data?.inviteChannel}`,
  );
  const detMiss = await call('GET', '/admin/leaders/9999999', { token: lAdmin });
  assert(
    detMiss.body?.code === 10004,
    'D19 不存在的团长 → 10004（NOT_FOUND，不是 500）',
    `code=${detMiss.body?.code}`,
  );
  assert(
    typeof detMiss.body?.message === 'string' &&
      detMiss.body.message !== '' &&
      detMiss.body.message !== '业务异常',
    '错误码 10004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(detMiss.body?.message)}`,
  );

  // ==================================================== D · D20 任命 / 转交
  const lxU = await userLogin(`dev:${tag}_x`);
  const lyU = await userLogin(`dev:${tag}_y`);
  const lzU = await userLogin(`dev:${tag}_z`);
  /**
   * ⭐ 第 4 位夹具用户 —— 「**纯新增不占位**」这条不变量必须有一位**还没被任命过**的人来演：
   *   · `y` 要留给「转交」（他被任命 = 继任者），任命过之后再加就撞 20007；
   *   · `z` 要留到 H 段的越权断言（`lzStillFree === null`）当「没建档」的对照。
   * 故「目标楼已有在职团长、不传 `transferFromLeaderId` ⇒ 任命成功」只能用新人。
   */
  const lwU = await userLogin(`dev:${tag}_w`);
  assert(
    !!lxU.userId &&
      !!lyU.userId &&
      !!lzU.userId &&
      !!lwU.userId &&
      lxU.userId !== lyU.userId &&
      new Set([lxU.userId, lyU.userId, lzU.userId, lwU.userId]).size === 4,
    '§17 夹具：4 名新注册用户（`dev:` 前缀 → 稳定 openid，反复跑得到同一账号）',
    `x=${lxU.userId} y=${lyU.userId} z=${lzU.userId} w=${lwU.userId}`,
  );
  const phoneX = `139${stamp}`;
  const phoneY = `138${stamp}`;
  const phoneZ = `137${stamp}`;
  const phoneW = `135${stamp}`;
  /** 某团长的状态留痕行数（`ab_leader_status_log` 是佣金判据的时间轴，多写一行就是假事实） */
  const statusLogCount = (leaderId) =>
    Number(
      readDb('SELECT COUNT(*) AS c FROM ab_leader_status_log WHERE team_leader_id = ?', [
        leaderId,
      ])?.c ?? -1,
    );

  const apX = await call('POST', '/admin/leaders', {
    token: lAdmin,
    body: {
      userId: lxU.userId,
      buildingId: emptyA,
      realName: `${tag} · 甲`,
      phone: phoneX,
      floor: '9F',
      reason: '新任楼长（e2e）',
    },
  });
  const lx = apX.body?.data?.leader ?? {};
  assert(
    apX.body?.code === 0 &&
      Number(lx.userId) === lxU.userId &&
      lx.status === 1 &&
      lx.level === 'trainee' &&
      lx.commissionRateText === '8%',
    'D20 任命成功：默认**见习 8%** —— 后台不替 C2 双条件做决定，不会一上任就给高费率',
    `code=${apX.body?.code} level=${lx.level} rate=${lx.commissionRateText}`,
  );
  const lxLeaderRow = readDb(
    'SELECT id, building_id, status, commission_rate FROM ab_team_leader WHERE user_id = ?',
    [lxU.userId],
  );
  const lxUserRow = readDb('SELECT building_id FROM ab_user WHERE id = ?', [lxU.userId]);
  const lxLeaderId = Number(lxLeaderRow?.id ?? 0);
  assert(
    Number(lxLeaderRow?.building_id) === emptyA && Number(lxUserRow?.building_id) === emptyA,
    'D20 落库**两边同步**：ab_team_leader.building_id 与 ab_user.building_id（后者决定下单归属团长）',
    `leader=${lxLeaderRow?.building_id} user=${lxUserRow?.building_id} target=${emptyA}`,
  );
  /**
   * 基线：`x` 此刻的状态留痕**恰好 1 行**（首次建档 `NULL → 1`）。
   * 后面两条断言都以它为准 —— 不写死数字，是因为重跑时这一位可能是**复用停职档案复职**
   * （那时基线是 2 行，`from_status=2`）；写死会让「重跑不重新 seed」直接红。
   */
  const lxLogBefore = statusLogCount(lxLeaderId);
  assert(
    lxLogBefore >= 1,
    '§17 前置：新任命团长的状态留痕已落库（`ab_leader_status_log` 是佣金判据的唯一时间轴来源）',
    `x 的留痕行数=${lxLogBefore}`,
  );
  /**
   * 「别栋楼的在职团长」靶子 —— 用于断言「传别栋楼的 id 不许停人」。
   * 动态取而不是写死 id：写死 `#2` 在串跑时可能已被 m1/m2 停职。
   * `emptyA` 按定义就是「无在职团长」的楼，故这里取到的一定是**别栋楼**。
   */
  const otherBuildingLeader = readDb(
    `SELECT id, building_id FROM ab_team_leader
      WHERE status = 1 AND deleted_at IS NULL AND building_id <> ?
      ORDER BY id LIMIT 1`,
    [emptyA],
  );
  const otherBuildingLeaderId = Number(otherBuildingLeader?.id ?? 0);
  assert(
    otherBuildingLeaderId > 0 && Number(otherBuildingLeader?.building_id) !== emptyA,
    '§17 前置：存在至少 1 位**别栋楼的在职团长**（D20「传别栋楼 id → 20013 且不停人」的靶子）',
    `id=${otherBuildingLeaderId} building=${Number(otherBuildingLeader?.building_id)} 本次 target=${emptyA}`,
  );

  const apAgain = await call('POST', '/admin/leaders', {
    token: lAdmin,
    body: {
      userId: lxU.userId,
      buildingId: emptyB,
      realName: `${tag} · 甲`,
      phone: phoneX,
      reason: '重复任命（e2e）',
    },
  });
  assert(
    apAgain.body?.code === 20007,
    'D20 已是在职团长再任命 → 20007（不静默改档案：改档案走 D21，两件事不能混）',
    `code=${apAgain.body?.code}`,
  );
  assert(
    typeof apAgain.body?.message === 'string' &&
      apAgain.body.message !== '' &&
      apAgain.body.message !== '业务异常',
    '错误码 20007 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(apAgain.body?.message)}`,
  );

  const apGhost = await call('POST', '/admin/leaders', {
    token: lAdmin,
    body: {
      userId: 9999999,
      buildingId: emptyA,
      realName: '幽灵用户',
      phone: `136${stamp}`,
      reason: '不存在的用户（e2e）',
    },
  });
  assert(
    apGhost.body?.code === 20011,
    'D20 被任命者不是已注册用户 → 20011（团长是叠加身份：没有 ab_user 就收不到提醒、登不进小程序）',
    `code=${apGhost.body?.code}`,
  );
  assert(
    typeof apGhost.body?.message === 'string' &&
      apGhost.body.message !== '' &&
      apGhost.body.message !== '业务异常',
    '错误码 20011 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(apGhost.body?.message)}`,
  );

  const apClosed = await call('POST', '/admin/leaders', {
    token: lAdmin,
    body: {
      userId: lyU.userId,
      buildingId: 3,
      realName: `${tag} · 乙`,
      phone: phoneY,
      reason: '停用楼（e2e）',
    },
  });
  assert(
    apClosed.body?.code === 10004,
    'D20 目标办公楼未开通（楼 3 status=2）→ 10004',
    `code=${apClosed.body?.code}`,
  );
  assert(
    typeof apClosed.body?.message === 'string' &&
      apClosed.body.message !== '' &&
      apClosed.body.message !== '业务异常',
    '错误码 10004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(apClosed.body?.message)}`,
  );

  /**
   * ==========================================================================
   * ⭐⭐ **D20 语义变更（2026-12-03 · P0-2）：默认 = 新增，不再是「占位转交」**
   *
   * 改前的整套用例建立在旧口径「一栋楼只能有一位在职团长」上：任命到有人的楼先期待
   * `20012 BUILDING_LEADER_OCCUPIED`，再带上 `transferFromLeaderId` 重试。
   * 该口径已被用户明确废止（「一栋楼多个团长，每人带自己的熟人小团」），
   * `leader-admin.service.ts::appoint()` 的头注写着新语义，`error-code.ts` 里
   * `20012` 也标注了「保留号位、**不再抛出**」。
   *
   * 故本段**不是把断言删掉**，而是把它们改造成钉住新语义的**更强**不变量：
   *   ① 目标楼已有在职团长 + **不传** `transferFromLeaderId` ⇒ **任命成功**，
   *      且原团长 `status` 仍 ACTIVE、`ab_leader_status_log` **不新增行**
   *      （新增不占位：不许在任何人的状态轴上留痕 —— 那是佣金判据的时间轴）；
   *   ② 传了 `transferFromLeaderId` 但它不合格（不存在 / 别栋楼 / 已停职）⇒
   *      `20013 LEADER_STATUS_ILLEGAL`，**且必须断言不是 20012**：
   *      老端上仍会按 20012 弹「楼被占了，要确认吗」的确认框，
   *      跑批若又抛回 20012 就是**契约回退**（端上会去停一位管理员根本没点名的人）；
   *   ③ 传**正确**的 `transferFromLeaderId` ⇒ 成功，且原团长停职**恰好留 1 行痕**。
   * ==========================================================================
   */
  const apAdd = await call('POST', '/admin/leaders', {
    token: lAdmin,
    body: {
      userId: lwU.userId,
      buildingId: emptyA,
      realName: `${tag} · 丁`,
      phone: phoneW,
      reason: '同楼第二位团长（e2e）',
    },
  });
  const lxAfterAdd = readDb('SELECT status FROM ab_team_leader WHERE id = ?', [lxLeaderId]);
  const lxLogAfterAdd = statusLogCount(lxLeaderId);
  assert(
    apAdd.body?.code === 0 &&
      Number(apAdd.body?.data?.leader?.userId) === lwU.userId &&
      apAdd.body?.data?.transferredFrom === null,
    '⭐⭐ D20 目标楼**已有在职团长**且未传 `transferFromLeaderId` ⇒ **任命成功**（2026-12-03 起「一栋楼多个团长」是合法模型；改前这里恒 20012，第 2 位团长在后台**根本无法落地**）。`transferredFrom=null` 是结构证据：**没有停职任何人**',
    `code=${apAdd.body?.code} leader=${apAdd.body?.data?.leader?.userId} transferredFrom=${JSON.stringify(apAdd.body?.data?.transferredFrom)}`,
  );
  assert(
    Number(lxAfterAdd?.status) === 1 && lxLogAfterAdd === lxLogBefore,
    '⭐⭐ D20 **新增不占位**：纯新增任命后，楼里原有在职团长 `status` 仍为 ACTIVE(1)，`ab_leader_status_log` **一行都没多** —— 多写一行 `1 → 1` 的假留痕会把他的佣金时间轴切错一格（判据是 `isLeaderActiveAt`，见 `common/utils/leader-status-log.ts`）',
    `原团长 status=${lxAfterAdd?.status} 留痕=${lxLogAfterAdd}（任命前=${lxLogBefore}）`,
  );

  const apStale = await call('POST', '/admin/leaders', {
    token: lAdmin,
    body: {
      userId: lyU.userId,
      buildingId: emptyA,
      realName: `${tag} · 乙`,
      phone: phoneY,
      transferFromLeaderId: 999999,
      reason: '传不存在的现任 id（e2e）',
    },
  });
  assert(
    apStale.body?.code === 20013 && apStale.body?.code !== 20012,
    '⭐⭐ D20 转交确认传**不存在的 id** → `20013`（**且明确不是 20012**）—— 20012 的语义是「这栋楼被占了、得先确认」，而新语义下这栋楼**根本不需要腾位置**；传错 id 与「楼被占」不是同一件事，运维排查入口也不同。老端上若还能收到 20012，就会去停一位管理员根本没说的人',
    `code=${apStale.body?.code}（期望 20013，禁止 20012）`,
  );
  assert(
    typeof apStale.body?.message === 'string' &&
      apStale.body.message !== '' &&
      apStale.body.message !== '业务异常',
    '错误码 20013 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(apStale.body?.message)}`,
  );

  const apStaleCross = await call('POST', '/admin/leaders', {
    token: lAdmin,
    body: {
      userId: lyU.userId,
      buildingId: emptyA,
      realName: `${tag} · 乙`,
      phone: phoneY,
      transferFromLeaderId: otherBuildingLeaderId,
      reason: '传别栋楼的团长 id（e2e）',
    },
  });
  const otherLeaderAfter = readDb('SELECT status FROM ab_team_leader WHERE id = ?', [
    otherBuildingLeaderId,
  ]);
  assert(
    apStaleCross.body?.code === 20013 && apStaleCross.body?.code !== 20012,
    '⭐⭐ D20 转交确认传**别栋楼的在职团长** → `20013`（**不是 20012**）。这条挡的是「一次误填就停掉别栋楼的团长」—— 而他名下的单还在跑',
    `code=${apStaleCross.body?.code} 别栋楼团长=#${otherBuildingLeaderId}`,
  );
  assert(
    typeof apStaleCross.body?.message === 'string' &&
      apStaleCross.body.message !== '' &&
      apStaleCross.body.message !== '业务异常',
    '错误码 20013 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(apStaleCross.body?.message)}`,
  );
  assert(
    Number(otherLeaderAfter?.status) === 1,
    '⭐ D20 转交校验**在事务之前**拒（一笔都不许写）：别栋楼那位团长 `status` 仍是 ACTIVE(1) —— 校验若放在停职之后，「拒绝」也会留下一个真的停职副作用',
    `status=${otherLeaderAfter?.status}`,
  );

  const apTransfer = await call('POST', '/admin/leaders', {
    token: lAdmin,
    body: {
      userId: lyU.userId,
      buildingId: emptyA,
      realName: `${tag} · 乙`,
      phone: phoneY,
      transferFromLeaderId: lxLeaderId,
      reason: '原团长调岗，转交（e2e）',
    },
  });
  assert(
    apTransfer.body?.code === 0 &&
      Number(apTransfer.body?.data?.transferredFrom?.leaderId) === lxLeaderId &&
      Number(apTransfer.body?.data?.leader?.userId) === lyU.userId,
    'D20 显式点名转交（传**正确**的 `transferFromLeaderId`）⇒ 成功并回带 `transferredFrom`，写清「从谁手上接的」—— 停职某人**只该是「我明确点名要停他」**，新语义下没有任何「按楼自动挑一个」的分支',
    `code=${apTransfer.body?.code} from=${apTransfer.body?.data?.transferredFrom?.leaderId}`,
  );
  const lxAfter = readDb('SELECT status, total_commission FROM ab_team_leader WHERE id = ?', [
    lxLeaderId,
  ]);
  const lxLogAfterTransfer = statusLogCount(lxLeaderId);
  assert(
    Number(lxAfter?.status) === 2 && lxAfter?.total_commission !== undefined,
    'D20 转交落库：原团长 status=2（**停职而非删除** —— 历史佣金 / 推荐关系仍在他名下，换人不抹账）',
    `status=${lxAfter?.status} totalCommission=${lxAfter?.total_commission}`,
  );
  assert(
    lxLogAfterTransfer === lxLogBefore + 1,
    '⭐⭐ D20 转交**恰好新增 1 行**状态留痕（`1 → 2`）—— 不是「至少一行」而是**恰好一行**：`2 → 2` 这类假留痕会让佣金区间边界错一格（判据 `isLeaderActiveAt` 把最后一行的 `to_status` 当成那一刻的状态），而错一格就是多发/少发一笔佣金',
    `转交前=${lxLogBefore} 转交后=${lxLogAfterTransfer}`,
  );

  /**
   * ⭐ 第三种「不合格的 `transferFromLeaderId`」：**已停职**的团长。
   * 这一步只能放在转交之后（此刻 `x` 刚被停职），且必须用一位**还没被任命过**的人来发起
   * —— 故用 `z`（他本节只接「应当失败」的调用，不会留下 `ab_team_leader` 行，
   * 后面 H 段的越权断言 `lzStillFree === null` 仍然成立）。
   */
  const apStaleSuspended = await call('POST', '/admin/leaders', {
    token: lAdmin,
    body: {
      userId: lzU.userId,
      buildingId: emptyA,
      realName: `${tag} · 丙`,
      phone: phoneZ,
      transferFromLeaderId: lxLeaderId,
      reason: '传已停职的团长 id（e2e）',
    },
  });
  const lzAfterStale = readDb('SELECT id FROM ab_team_leader WHERE user_id = ?', [lzU.userId]);
  assert(
    apStaleSuspended.body?.code === 20013 && apStaleSuspended.body?.code !== 20012,
    '⭐⭐ D20 转交确认传**已停职**的团长 → `20013`（**不是 20012**）—— 已停职的人再停一次会多写一行 `2 → 2` 的假留痕，而留痕正是佣金判据的时间轴',
    `code=${apStaleSuspended.body?.code} 传的是已停职的 #${lxLeaderId}`,
  );
  assert(
    lzAfterStale === null,
    '⭐ D20 转交被拒时**不建档**：`z` 名下没有团长档案（校验在事务之前，一笔都不写）',
    `z 的档案=${lzAfterStale ? `已存在 #${lzAfterStale.id}（异常）` : '无'}`,
  );

  const apPhone = await call('POST', '/admin/leaders', {
    token: lAdmin,
    body: {
      userId: lzU.userId,
      buildingId: emptyB,
      realName: `${tag} · 丙`,
      phone: phoneX,
      reason: '撞号（e2e）',
    },
  });
  assert(
    apPhone.body?.code === 20004,
    'D20 手机号已被**另一位团长**占用 → 20004（到楼提醒靠它找人，不能一号两人）',
    `code=${apPhone.body?.code}`,
  );
  assert(
    typeof apPhone.body?.message === 'string' &&
      apPhone.body.message !== '' &&
      apPhone.body.message !== '业务异常',
    '错误码 20004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(apPhone.body?.message)}`,
  );

  // ======================================================== E · D21 变更
  /**
   * ⚠️ D21/D22 的靶子换成**转交后的继任者** `lyLeaderId`，而不是 D20 里被顶掉的那位：
   *    转交已把原团长置为**停职**（这正是「转交」的语义），而 D21/D22 验的是
   *    「对**在职**团长的常规变更与例外处理」。拿停职者当靶子，D22 的 suspend
   *    会直接撞 20013 —— 首轮就是这两条红的。
   */
  const lyLeaderRow = readDb('SELECT id FROM ab_team_leader WHERE user_id = ?', [lyU.userId]);
  const lyLeaderId = Number(lyLeaderRow?.id ?? 0);
  assert(
    lyLeaderId > 0 && lyLeaderId !== lxLeaderId,
    '§17 夹具：继任者**单独建档**（转交不改写原档案，故两者 id 不同）',
    `lyId=${lyLeaderId} lxId=${lxLeaderId}`,
  );

  const upLevel = await call('PUT', `/admin/leaders/${lyLeaderId}`, {
    token: lAdmin,
    body: { level: 'gold', reason: '金牌考核达标（e2e）' },
  });
  assert(
    upLevel.body?.code === 0 &&
      upLevel.body?.data?.leader?.level === 'gold' &&
      upLevel.body?.data?.leader?.commissionRateText === '10%' &&
      (upLevel.body?.data?.changes ?? []).some((c) => String(c).includes('等级')),
    'D21 改等级**同步写费率**（8% → 10%）—— 只改标签不改费率，佣金会按旧费率算且界面看不出矛盾',
    `code=${upLevel.body?.code} rate=${upLevel.body?.data?.leader?.commissionRateText} changes=${JSON.stringify(
      upLevel.body?.data?.changes,
    )}`,
  );
  const upRateRow = readDb('SELECT level, commission_rate FROM ab_team_leader WHERE id = ?', [
    lyLeaderId,
  ]);
  assert(
    upRateRow?.level === 'gold' && Number(upRateRow?.commission_rate).toFixed(4) === '0.1000',
    'D21 费率**落库**校验（不是只改内存对象后原样返回 —— M2 踩过「算出来了没落库」）',
    `level=${upRateRow?.level} rate=${upRateRow?.commission_rate}`,
  );

  const upBuilding = await call('PUT', `/admin/leaders/${lyLeaderId}`, {
    token: lAdmin,
    body: { buildingId: emptyB, reason: '换楼（e2e）' },
  });
  const lxUserAfterMove = readDb('SELECT building_id FROM ab_user WHERE id = ?', [lyU.userId]);
  assert(
    upBuilding.body?.code === 0 &&
      Number(upBuilding.body?.data?.leader?.buildingId) === emptyB &&
      Number(lxUserAfterMove?.building_id) === emptyB,
    'D21 换楼同步 ab_user.building_id（用户今后的归属跟着变；回带 before/changes 便于审计）',
    `code=${upBuilding.body?.code} building=${upBuilding.body?.data?.leader?.buildingId}`,
  );

  /**
   * ⭐⭐ **D21 换楼不再看「目标楼有没有人」（2026-12-03 · P0-2）**
   *
   * 改前换楼会 `findOne({ buildingId, status: ACTIVE })`，命中就报 `20012`，理由是
   * 「一栋楼不能有两个在职团长」。该闸门已被**显式删除**（`leader-admin.service.ts`
   * 750–764 行注释：「这不是漏了校验，别加回来」）—— 用户口径是一栋楼**可以**多位团长。
   *
   * 故这里从「期待 20012」改成钉住**新语义下的成功 + 副作用隔离**：
   *   · 把 `w` 从 `emptyA` 挪到 `emptyB`（此时 `y` 已在 `emptyB` 在职）⇒ **成功**；
   *   · **目标楼原有在职团长（`y`）的 `status` 与状态留痕均不受影响** ——
   *     换楼是「我调进来」，不是「我把他停掉」，不该在别人的状态轴上留痕。
   *
   * ⚠️ 靶子用 `w` 而不是 `y` 本人：`y` 是 D21/D22 后续所有断言（含 I 段的
   *    「详情反映最终状态 = 空楼 B + 金牌」）的主语，动他会把一节断言串成多米诺。
   */
  const lwLeaderRow = readDb('SELECT id FROM ab_team_leader WHERE user_id = ?', [lwU.userId]);
  const lwLeaderId = Number(lwLeaderRow?.id ?? 0);
  const lyLogBeforeMoveIn = statusLogCount(lyLeaderId);
  const upOccupied = await call('PUT', `/admin/leaders/${lwLeaderId}`, {
    token: lAdmin,
    body: { buildingId: emptyB, reason: '调入已有多位团长的楼（e2e）' },
  });
  const lyAfterMoveIn = readDb('SELECT status FROM ab_team_leader WHERE id = ?', [lyLeaderId]);
  const lyLogAfterMoveIn = statusLogCount(lyLeaderId);
  assert(
    lwLeaderId > 0 &&
      upOccupied.body?.code === 0 &&
      Number(upOccupied.body?.data?.leader?.buildingId) === emptyB,
    '⭐⭐ D21 换到**已有在职团长**的楼 ⇒ **成功**（2026-12-03 起多团长合法；改前这里恒 20012「楼被占了」，导致楼里有人时任何团长都调不进来、后台无法落地多团长）',
    `code=${upOccupied.body?.code} w=#${lwLeaderId} → 楼 ${upOccupied.body?.data?.leader?.buildingId}（目标 ${emptyB}，y 已在职）`,
  );
  assert(
    Number(lyAfterMoveIn?.status) === 1 && lyLogAfterMoveIn === lyLogBeforeMoveIn,
    '⭐⭐ D21 换楼**不触碰**目标楼原有在职团长：`status` 仍 ACTIVE(1)，`ab_leader_status_log` **一行都没多** —— 换楼是「我调进来」，不是「我把他停掉」；在他状态轴上多写一行，佣金判据就会把区间切错',
    `y status=${lyAfterMoveIn?.status} 留痕=${lyLogAfterMoveIn}（换楼前=${lyLogBeforeMoveIn}）`,
  );

  const upNoop = await call('PUT', `/admin/leaders/${lyLeaderId}`, {
    token: lAdmin,
    body: { level: 'gold', reason: '空变更（e2e）' },
  });
  assert(
    upNoop.body?.code === 10001,
    'D21 空变更 → 10001（不写库也不写日志，否则审计里全是「改了但什么都没改」）',
    `code=${upNoop.body?.code}`,
  );
  assert(
    typeof upNoop.body?.message === 'string' &&
      upNoop.body.message !== '' &&
      upNoop.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(upNoop.body?.message)}`,
  );

  const upStatusAttempt = await call('PUT', `/admin/leaders/${lyLeaderId}`, {
    token: lAdmin,
    body: { status: 2, reason: '试图从 D21 停用（e2e）' },
  });
  assert(
    upStatusAttempt.body?.code === 10001,
    'D21 **刻意不吃 status**：停用/复职只有 D22 一个入口（forbidNonWhitelisted 直接拒，不给第二个入口）',
    `code=${upStatusAttempt.body?.code}`,
  );
  assert(
    typeof upStatusAttempt.body?.message === 'string' &&
      upStatusAttempt.body.message !== '' &&
      upStatusAttempt.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(upStatusAttempt.body?.message)}`,
  );

  // ==================================================== F · D22 资质补录
  const auNote = await call('POST', `/admin/leaders/${lyLeaderId}/audit`, {
    token: lAdmin,
    body: { action: 'note', reason: '资质材料待补（e2e）' },
  });
  assert(
    auNote.body?.code === 0 &&
      auNote.body?.data?.actionLabel === '资质备注' &&
      auNote.body?.data?.before?.status === auNote.body?.data?.after?.status,
    'D22 note 只留痕不动字段（审计链上留一条「有人看过这份档案」）',
    `code=${auNote.body?.code} label=${auNote.body?.data?.actionLabel}`,
  );

  // ⚠️ 字面量**镜像** `@abox/shared-types` 的 `LEADER_AGREEMENT_VERSION`（当前 v1.0）。
  //    `.mjs` 无法 import TS 真源 —— 改那边常量时必须同步改这里 3 处
  //    （body / after.agreeVersion / readDb 的 agree_version）。
  const auSign = await call('POST', `/admin/leaders/${lyLeaderId}/audit`, {
    token: lAdmin,
    body: { action: 'sign_agreement', agreementVersion: 'v1.0', reason: '协议升级重签（e2e）' },
  });
  const auSignRow = readDb('SELECT agree_version FROM ab_team_leader WHERE id = ?', [lyLeaderId]);
  assert(
    auSign.body?.code === 0 &&
      auSign.body?.data?.after?.agreeVersion === 'v1.0' &&
      auSignRow?.agree_version === 'v1.0',
    'D22 协议补签写 agreed_at / agree_version（历史团长未留痕 / 协议升级重签都靠它）',
    `code=${auSign.body?.code} ver=${auSignRow?.agree_version}`,
  );
  const auSignNoVer = await call('POST', `/admin/leaders/${lyLeaderId}/audit`, {
    token: lAdmin,
    body: { action: 'sign_agreement', reason: '缺版本号（e2e）' },
  });
  assert(
    auSignNoVer.body?.code === 10001,
    'D22 协议补签缺版本号 → 10001（参数缺失，与「状态不支持」的 20013 区分开）',
    `code=${auSignNoVer.body?.code}`,
  );
  assert(
    typeof auSignNoVer.body?.message === 'string' &&
      auSignNoVer.body.message !== '' &&
      auSignNoVer.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(auSignNoVer.body?.message)}`,
  );

  // ⭐ 白名单回归（后台补签）：`agree_version` 由运营**手填**，曾无任何校验 ——
  //    手填错版本号同样让留痕失去举证价值。此处钉死「未知版本号一律拒、且不入库」。
  const auSignBadVer = await call('POST', `/admin/leaders/${lyLeaderId}/audit`, {
    token: lAdmin,
    body: { action: 'sign_agreement', agreementVersion: 'v9.9', reason: '非法版本号（e2e）' },
  });
  assert(
    auSignBadVer.body?.code === 10001,
    'D22 协议补签传未知版本号 v9.9 → 10001（白名单拒绝，与「状态不支持」的 20013 区分开）',
    `code=${auSignBadVer.body?.code} message=${JSON.stringify(auSignBadVer.body?.message)}`,
  );
  const auSignBadRow = readDb('SELECT agree_version FROM ab_team_leader WHERE id = ?', [
    lyLeaderId,
  ]);
  assert(
    auSignBadRow?.agree_version !== 'v9.9',
    'D22 非法版本号**未落库** —— agree_version 仍是上一次补签的合法值 v1.0',
    `agree_version=${auSignBadRow?.agree_version}`,
  );

  // 「停用要清 user.team_leader_id」——先造出「他归属于某位团长」这一事实（真实场景：团长由上级推荐加入）
  const inviterL = readDb(
    'SELECT id FROM ab_team_leader WHERE status = 1 AND deleted_at IS NULL AND id <> ? ORDER BY id LIMIT 1',
    [lyLeaderId],
  );
  writeDb('UPDATE ab_user SET team_leader_id = ? WHERE id = ?', [
    Number(inviterL?.id ?? 0),
    lyU.userId,
  ]);
  const boundBefore = readDb('SELECT team_leader_id FROM ab_user WHERE id = ?', [lyU.userId]);
  const auSuspend = await call('POST', `/admin/leaders/${lyLeaderId}/audit`, {
    token: lAdmin,
    body: { action: 'suspend', reason: '连续 3 次无故爽约（e2e）' },
  });
  const auSuspendRow = readDb('SELECT status FROM ab_team_leader WHERE id = ?', [lyLeaderId]);
  const auSuspendUser = readDb('SELECT team_leader_id FROM ab_user WHERE id = ?', [lyU.userId]);
  assert(
    boundBefore?.team_leader_id !== null &&
      auSuspend.body?.code === 0 &&
      auSuspend.body?.data?.after?.status === 2 &&
      Number(auSuspendRow?.status) === 2,
    'D22 例外停用 → status=2（停职后无法接单、无法访问团长端）',
    `code=${auSuspend.body?.code} status=${auSuspendRow?.status}`,
  );
  assert(
    auSuspendUser?.team_leader_id === null,
    'D22 停用**同时清 ab_user.team_leader_id**（撤销「我归属于某团长」，与 L20 退出同一处理）',
    `teamLeaderId=${auSuspendUser?.team_leader_id}（停用前=${boundBefore?.team_leader_id}）`,
  );
  const auSuspendAgain = await call('POST', `/admin/leaders/${lyLeaderId}/audit`, {
    token: lAdmin,
    body: { action: 'suspend', reason: '重复停用（e2e）' },
  });
  assert(
    auSuspendAgain.body?.code === 20013,
    'D22 对已停职者再停 → 20013（**不是幂等成功**：审计链上要能分清「是谁停的」）',
    `code=${auSuspendAgain.body?.code}`,
  );
  assert(
    typeof auSuspendAgain.body?.message === 'string' &&
      auSuspendAgain.body.message !== '' &&
      auSuspendAgain.body.message !== '业务异常',
    '错误码 20013 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(auSuspendAgain.body?.message)}`,
  );

  const auRestore = await call('POST', `/admin/leaders/${lyLeaderId}/audit`, {
    token: lAdmin,
    body: { action: 'restore', reason: '复核后恢复（e2e）' },
  });
  const auRestoreRow = readDb(
    'SELECT status, level, commission_rate FROM ab_team_leader WHERE id = ?',
    [lyLeaderId],
  );
  assert(
    auRestore.body?.code === 0 &&
      Number(auRestoreRow?.status) === 1 &&
      auRestoreRow?.level === 'gold' &&
      Number(auRestoreRow?.commission_rate).toFixed(4) === '0.1000',
    'D22 恢复在职且**不重置等级**（纠错 ≠ 重新入行：L17 停职者重新申请才重置为见习）',
    `code=${auRestore.body?.code} level=${auRestoreRow?.level} rate=${auRestoreRow?.commission_rate}`,
  );
  const auRestoreAgain = await call('POST', `/admin/leaders/${lyLeaderId}/audit`, {
    token: lAdmin,
    body: { action: 'restore', reason: '重复恢复（e2e）' },
  });
  assert(
    auRestoreAgain.body?.code === 20013,
    'D22 对已在职者再恢复 → 20013（两个方向都拦，不只是单向）',
    `code=${auRestoreAgain.body?.code}`,
  );
  assert(
    typeof auRestoreAgain.body?.message === 'string' &&
      auRestoreAgain.body.message !== '' &&
      auRestoreAgain.body.message !== '业务异常',
    '错误码 20013 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(auRestoreAgain.body?.message)}`,
  );

  // ======================================================== G · 权限边界
  const opL = `e2e_ldop_${stamp}`;
  const vwL = `e2e_ldvw_${stamp}`;
  await call('POST', '/admin/system/accounts', {
    token: lAdmin,
    body: { username: opL, password: PWD, role: 'operator', realName: 'e2e 团长运营' },
  });
  await call('POST', '/admin/system/accounts', {
    token: lAdmin,
    body: { username: vwL, password: PWD, role: 'viewer', realName: 'e2e 团长观察者' },
  });
  const opTokenL = (await adminLogin(opL, PWD)).token;
  const vwTokenL = (await adminLogin(vwL, PWD)).token;

  const opReadL = await call('GET', '/admin/leaders?pageSize=1', { token: opTokenL });
  assert(
    opReadL.body?.code === 0 && opReadL.body?.data?.actions?.canManage === false,
    'D19 **类级白名单含 operator**：运营能看名录与流水，但 actions.canManage=false（看得见、点不了）',
    `code=${opReadL.body?.code} actions=${JSON.stringify(opReadL.body?.data?.actions)}`,
  );
  const opAppointL = await call('POST', '/admin/leaders', {
    token: opTokenL,
    body: {
      userId: lzU.userId,
      buildingId: emptyB,
      realName: `${tag} · 丙`,
      phone: phoneZ,
      reason: '运营越权任命（e2e）',
    },
  });
  const opUpdateL = await call('PUT', `/admin/leaders/${lyLeaderId}`, {
    token: opTokenL,
    body: { floor: '20F', reason: '运营越权改档（e2e）' },
  });
  const opAuditL = await call('POST', `/admin/leaders/${lyLeaderId}/audit`, {
    token: opTokenL,
    body: { action: 'note', reason: '运营越权补录（e2e）' },
  });
  assert(
    opAppointL.body?.code === 10003 &&
      opUpdateL.body?.code === 10003 &&
      opAuditL.body?.code === 10003,
    'D20/D21/D22 **方法级收窄到 super_admin/admin**：operator 一律 10003（任命决定「谁拿哪个楼的佣金」）',
    `D20=${opAppointL.body?.code} D21=${opUpdateL.body?.code} D22=${opAuditL.body?.code}`,
  );
  assert(
    typeof opAuditL.body?.message === 'string' &&
      opAuditL.body.message !== '' &&
      opAuditL.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(opAuditL.body?.message)}`,
  );
  assert(
    typeof opUpdateL.body?.message === 'string' &&
      opUpdateL.body.message !== '' &&
      opUpdateL.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(opUpdateL.body?.message)}`,
  );
  assert(
    typeof opAppointL.body?.message === 'string' &&
      opAppointL.body.message !== '' &&
      opAppointL.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(opAppointL.body?.message)}`,
  );
  // 越权被拒后不应留下任何副作用
  const lzStillFree = readDb('SELECT id FROM ab_team_leader WHERE user_id = ?', [lzU.userId]);
  const floorAfterDeny = readDb('SELECT floor FROM ab_team_leader WHERE id = ?', [lyLeaderId]);
  assert(
    lzStillFree === null && floorAfterDeny?.floor !== '20F',
    '越权请求被守卫**拦在业务层之前**：没建档、没改字段（不是「执行了再回滚」）',
    `丙的团长档案=${lzStillFree ? '已存在(异常)' : '无'} floor=${floorAfterDeny?.floor}`,
  );

  const vwReadL = await call('GET', '/admin/leaders', { token: vwTokenL });
  const finL = await adminLogin('finance', 'finance123');
  const supL = await adminLogin('sanweiwu', 'supplier123');
  const finReadL = await call('GET', '/admin/leaders', { token: finL.token });
  const supReadL = await call('GET', '/admin/leaders', { token: supL.token });
  assert(
    vwReadL.body?.code === 10003 && finReadL.body?.code === 10003 && supReadL.body?.code === 10003,
    'D19 viewer / finance / supplier 都不进团长域 → 10003（财务管钱不管人；供应商更不该看见同业名录）',
    `viewer=${vwReadL.body?.code} finance=${finReadL.body?.code} supplier=${supReadL.body?.code}`,
  );
  assert(
    typeof supReadL.body?.message === 'string' &&
      supReadL.body.message !== '' &&
      supReadL.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(supReadL.body?.message)}`,
  );
  assert(
    typeof finReadL.body?.message === 'string' &&
      finReadL.body.message !== '' &&
      finReadL.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(finReadL.body?.message)}`,
  );
  assert(
    typeof vwReadL.body?.message === 'string' &&
      vwReadL.body.message !== '' &&
      vwReadL.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(vwReadL.body?.message)}`,
  );
  const userReadL = await call('GET', '/admin/leaders', { token: u.token });
  assert(
    userReadL.body?.code === 10003,
    '双主体隔离：小程序 token 打 /admin/leaders → 10003（与 C 端 /leader/* 名字像、权限天差地别）',
    `code=${userReadL.body?.code}`,
  );
  assert(
    typeof userReadL.body?.message === 'string' &&
      userReadL.body.message !== '' &&
      userReadL.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(userReadL.body?.message)}`,
  );

  // ======================================================== H · 操作日志
  const lLogs = await call('GET', '/admin/system/logs?module=leader&page=1&pageSize=50', {
    token: lAdmin,
  });
  const lActions = (lLogs.body?.data?.list ?? []).map((r) => r.action);
  assert(
    lActions.some((a) => String(a).includes('任命或转交团长')) &&
      lActions.some((a) => String(a).includes('变更团长档案')) &&
      lActions.some((a) => String(a).includes('团长资质补录/例外处理')),
    'D20/D21/D22 声明式 @OperationLog() 全部生效（业务模块零侵入，连 reason 一起落库）',
    `actions=${JSON.stringify([...new Set(lActions)])}`,
  );
  const apLog = (lLogs.body?.data?.list ?? []).find(
    (r) => String(r.action).includes('任命或转交团长') && String(r.targetId) === String(lxU.userId),
  );
  assert(
    !!apLog,
    'D20 日志 targetId = **被任命用户 id**（请求体里没有团长 id，拦截器只能取到它）',
    `targetId=${apLog?.targetId} 期望=${lxU.userId}`,
  );
  const auLog = (lLogs.body?.data?.list ?? []).find(
    (r) =>
      String(r.action).includes('团长资质补录/例外处理') &&
      String(r.targetId) === String(lyLeaderId),
  );
  assert(
    !!auLog && !!auLog.requestData,
    'D22 日志 targetId = 团长 id 且带 requestData（含 reason —— 事后可复核「为什么停的他」）',
    `targetId=${auLog?.targetId} requestData=${JSON.stringify(auLog?.requestData)?.slice(0, 60)}`,
  );

  // ============================================ I · 与名录 / 详情交叉回看
  const rosterX = await call(
    'GET',
    `/admin/leaders?keyword=${encodeURIComponent(tag)}&pageSize=50`,
    { token: lAdmin },
  );
  const xRows = rosterX.body?.data?.list ?? [];
  assert(
    xRows.some((r) => Number(r.userId) === lxU.userId) &&
      xRows.some((r) => Number(r.userId) === lyU.userId),
    '交叉：新造的两位团长都落在名录里（含已转交停职的那位）—— 停职不等于消失',
    `n=${xRows.length} names=${JSON.stringify(xRows.map((r) => r.realName))}`,
  );
  const detLx = await call('GET', `/admin/leaders/${lyLeaderId}`, { token: lAdmin });
  assert(
    (detLx.body?.data?.operationLogs ?? []).some((o) => String(o.targetId) === String(lyU.userId)),
    'D19 详情**双键查日志**：D20 转交那条日志的 targetId 是**继任者用户 id**，只按团长 id 查会漏掉「他是怎么上任的」',
    `logs=${JSON.stringify((detLx.body?.data?.operationLogs ?? []).map((o) => o.targetId))}`,
  );
  assert(
    Number(detLx.body?.data?.profile?.buildingId) === emptyB &&
      detLx.body?.data?.profile?.level === 'gold',
    '交叉：详情反映 D21 变更后的最终状态（换到空楼 B + 金牌）',
    `building=${detLx.body?.data?.profile?.buildingId} level=${detLx.body?.data?.profile?.level}`,
  );
  const lyLeaders = readRows(
    'SELECT id, status, building_id FROM ab_team_leader WHERE user_id = ?',
    [lyU.userId],
  );
  assert(
    lyLeaders.length === 1 &&
      Number(lyLeaders[0].status) === 1 &&
      Number(lyLeaders[0].id) !== lxLeaderId &&
      Number(lyLeaders[0].building_id) === emptyB,
    '交叉：转交是**新建继任者档案**而非改写原档案（原团长保留自己的历史，两人 id 不同）',
    `ly=${JSON.stringify(lyLeaders)} 原档案 id=${lxLeaderId}`,
  );

  // ==========================================================================
  // §18 M3-6 供应商管理 + 集散（D23–D32）
  // ==========================================================================
  log('\n§18 M3-6 供应商管理 / 集散（D23–D32）');

  /** 拼查询串：只带上真有值的参数，空值一律不发（避免 `?type=` 被当成筛选条件） */
  const qs = (o) =>
    Object.entries(o)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join('&');

  // ---------------------------------------------------------- 前置：自造夹具
  // 供应商是小体量主数据：用**带时间戳**的名称/手机号新建，重复跑不撞唯一约束，
  // 也不与种子（4 出餐 + 6 备选）以及其他 § 的写入互相覆盖。
  const supA = `e2e供A_${stamp}`;
  const supB = `e2e供B_${stamp}`;
  const mkPhone = (n) => `139${stamp.slice(0, 4)}${String(n).padStart(4, '0')}`;
  const pastDate = addDaysStr(bjToday(), -10);
  const soonDate = addDaysStr(bjToday(), 10);
  const futureDate = addDaysStr(bjToday(), 365);

  // 权限夹具：§9 已把 §7 的 operator（userA）停用并吊销其令牌，此处必须另起账号
  const supOpUser = `e2e_supop_${stamp}`;
  const supViewUser = `e2e_supview_${stamp}`;
  await call('POST', '/admin/system/accounts', {
    token: adminToken,
    body: { username: supOpUser, password: PWD, role: 'operator', realName: 'e2e 供应商运营' },
  });
  await call('POST', '/admin/system/accounts', {
    token: adminToken,
    body: { username: supViewUser, password: PWD, role: 'viewer', realName: 'e2e 供应商只读' },
  });
  const supOpLogin = await adminLogin(supOpUser, PWD);
  const supViewLogin = await adminLogin(supViewUser, PWD);
  const finLogin2 = await adminLogin('finance', 'finance123');
  const supOpToken = supOpLogin.token;
  const supViewToken = supViewLogin.token;
  const finToken2 = finLogin2.token;
  ok(
    '前置：§18 账号夹具就位（operator / viewer / finance）',
    `op=${supOpLogin.code} viewer=${supViewLogin.code} finance=${finLogin2.code}`,
  );

  // ======================================================== A · D23 名录
  const sList = await call('GET', `/admin/suppliers?${qs({ pageSize: 100 })}`, {
    token: adminToken,
  });
  const sRows = sList.body?.data?.list ?? [];
  const sSum = sList.body?.data?.summary ?? {};
  const sTotal = sList.body?.data?.total;

  assert(
    sList.body?.code === 0 && Array.isArray(sRows) && sTotal >= 10,
    'D23 名录返回成功，且至少含种子 10 家（4 出餐 + 6 备选）',
    `code=${sList.body?.code} total=${sTotal}`,
  );
  assert(
    sSum.totalCount === sTotal,
    'D23 summary 按**同一过滤条件的全量**统计（翻页不跳 KPI：totalCount 恒等于 total，与本页条数无关）',
    `summary=${sSum.totalCount} total=${sTotal} 本页=${sRows.length}`,
  );
  assert(
    sRows.every((r) => r.licenseState && r.licenseStateLabel && r.statusLabel),
    'D23 每行带派生值 licenseState / licenseStateLabel / statusLabel（文案由服务端统一，端上不维护第二份）',
    `sample=${JSON.stringify(sRows[0]?.licenseState)}/${sRows[0]?.licenseStateLabel}`,
  );
  assert(
    new Set(sRows.map((r) => r.licenseState)).has('unknown') &&
      sRows.some((r) => r.licenseState === 'normal'),
    'D23 证照档位派生真实生效：备选供应商未登记 → unknown（**未登记 ≠ 已过期**，后置收集合法）；4 家演示供应商已核验 → normal',
    `states=${JSON.stringify([...new Set(sRows.map((r) => r.licenseState))])}`,
  );
  assert(
    sRows.every((r) => !String(r.contactPhoneMasked ?? '').includes('0000')),
    'D23 列表手机号**一律脱敏**（形如 139****0001，中间位不在响应里）',
    `sample=${sRows[0]?.contactPhoneMasked}`,
  );
  assert(
    sRows.every((r) => r.contactPhone === undefined),
    'D23 列表**不回真实手机号**（连字段都不出现；只有详情才给，见 B 段）',
    `keys=${Object.keys(sRows[0] ?? {})
      .filter((k) => /phone/i.test(k))
      .join(',')}`,
  );
  assert(
    sList.body?.data?.typeOptions === undefined &&
      (sList.body?.data?.auditStatusOptions ?? []).length === 3 &&
      (sList.body?.data?.statusOptions ?? []).length === 2,
    'D23 下发两个枚举选择器（审核状态 3 / 合作状态 2），**不下发类型** —— M4-0 自营口径下供应商只有「半成品供货方」一种角色，三分法失效',
    `typeOptions=${JSON.stringify(sList.body?.data?.typeOptions)} audit=${sList.body?.data?.auditStatusOptions?.length}`,
  );
  assert(
    sList.body?.data?.categoryOptions === undefined,
    'D23 不再下发 `categoryOptions`（去餐化：供应商主营品类标签已从系统移除，且非白名单字段）',
    `categoryOptions=${JSON.stringify(sList.body?.data?.categoryOptions)}`,
  );
  assert(
    sList.body?.data?.actions?.canManage === true,
    'D23 actions.canManage=true（super_admin）；该判据由服务端下发，前端不自己判角色',
    `canManage=${sList.body?.data?.actions?.canManage}`,
  );

  // ⚠️ M4-0：`type` 已从 DTO 白名单移除 → 带 `type` 筛选**直接 10001**（`forbidNonWhitelisted`），
  //    而不是静默忽略后返回全量 —— 后者会让调用方以为筛选生效了。
  const onlyBoth = await call('GET', `/admin/suppliers?${qs({ type: 'both', pageSize: 100 })}`, {
    token: adminToken,
  });
  assert(
    onlyBoth.body?.code === 10001,
    'D23 传已下线的 `type` 筛选 → 10001（**显式拒绝**，不是静默忽略后返回全量）',
    `code=${onlyBoth.body?.code} msg=${onlyBoth.body?.message}`,
  );

  const onlyExpired = await call(
    'GET',
    `/admin/suppliers?${qs({ licenseState: 'expired', pageSize: 100 })}`,
    {
      token: adminToken,
    },
  );
  assert(
    onlyExpired.body?.code === 0 &&
      (onlyExpired.body?.data?.list ?? []).every((r) => r.licenseState === 'expired'),
    'D23 按证照有效期筛选有效（expired 档**逐条复核**，不是「拿筛选当装饰」）',
    `count=${onlyExpired.body?.data?.list?.length}`,
  );

  const kwByName = await call('GET', `/admin/suppliers?${qs({ keyword: '三味屋' })}`, {
    token: adminToken,
  });
  assert(
    kwByName.body?.code === 0 && (kwByName.body?.data?.list ?? []).some((r) => r.id === 1),
    'D23 关键词命中供应商名（三味屋 · id=1）',
    `names=${JSON.stringify((kwByName.body?.data?.list ?? []).map((r) => r.name))}`,
  );
  // ⚠️ M4-0：加工场所已不归属供应商 → 关键词**不再跨表**搜集散中心名。
  //    搜场地名若还能找回 id=1，反而说明「场所挂在供应商名下」的旧关系没清干净。
  const kwByDc = await call('GET', `/admin/suppliers?${qs({ keyword: '集散中心 1' })}`, {
    token: adminToken,
  });
  assert(
    kwByDc.body?.code === 0 && !(kwByDc.body?.data?.list ?? []).some((r) => r.id === 1),
    'D23 关键词**不再跨表命中**集散中心名（加工场所属 ABox 自有，不作为供应商的检索维度）',
    `ids=${JSON.stringify((kwByDc.body?.data?.list ?? []).map((r) => r.id))}`,
  );

  const filterOpts = await call('GET', '/admin/suppliers/filter-options', { token: adminToken });
  assert(
    filterOpts.body?.code === 0 &&
      filterOpts.body?.data?.typeOptions === undefined &&
      Array.isArray(filterOpts.body?.data?.auditStatusOptions),
    'D23 filter-options 未被 `:id` 参数路由吃掉（**静态路由必须声明在参数路由之前**），且不再下发 `typeOptions`',
    `code=${filterOpts.body?.code} typeOptions=${JSON.stringify(filterOpts.body?.data?.typeOptions)}`,
  );

  const noSuch = await call('GET', '/admin/suppliers/999999', { token: adminToken });
  assert(
    noSuch.body?.code === 50006,
    'D23 详情查不存在的供应商 → 50006（不是 500；错误码要能区分「不存在」与「系统挂了」）',
    `code=${noSuch.body?.code}`,
  );
  assert(
    typeof noSuch.body?.message === 'string' &&
      noSuch.body.message !== '' &&
      noSuch.body.message !== '业务异常',
    '错误码 50006 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(noSuch.body?.message)}`,
  );

  // ======================================================== B · D23 详情
  const detSup1 = await call('GET', '/admin/suppliers/1', { token: adminToken });
  const detSup1d = detSup1.body?.data ?? {};
  assert(
    detSup1.body?.code === 0 &&
      !!detSup1d.supplier &&
      !!detSup1d.bank &&
      Array.isArray(detSup1d.items) &&
      Array.isArray(detSup1d.recentShares) &&
      Array.isArray(detSup1d.operationLogs) &&
      !!detSup1d.takeout &&
      detSup1d.distributionCenters === undefined,
    'D23 详情一次性带齐 6 块（档案 / 银行 / 菜品 / 近 30 条分账 / 日志 / 外卖链接），**不再回集散中心**（M4-0：场所不挂在供应商名下）',
    `keys=${Object.keys(detSup1d).join(',')}`,
  );
  assert(
    detSup1d.contactPhone === '13900000001' && detSup1d.contactPhoneMasked === '139****0001',
    'D23 详情**才**回真实手机号（与列表脱敏形成对照；两个字段同时给出，端上不必自己脱敏）',
    `phone=${detSup1d.contactPhone} masked=${detSup1d.contactPhoneMasked}`,
  );
  assert(
    detSup1d.bank.bankAccountMasked === null,
    'D23 种子供应商未登记对公账号 → bankAccountMasked=null（**不是空串**，前端据此显示「未登记」）',
    `masked=${JSON.stringify(detSup1d.bank.bankAccountMasked)}`,
  );
  assert(
    detSup1d.dishes.length >= 4 &&
      detSup1d.dishes.every((d) => d.supplierId === 1) &&
      detSup1d.supplier.itemCount === detSup1d.dishes.length,
    'D23 详情菜品全属本家，且 itemCount 与列表口径一致（两处若不同源，就会「列表 4 道、详情 3 道」）',
    `items=${detSup1d.dishes.length} itemCount=${detSup1d.supplier.itemCount}`,
  );
  // ⚠️ M4-0：`dcCount` / `distributionCenters` 已随「场所不归属供应商」一并移除；
  //    上一条「7 块 → 6 块」的断言已覆盖「详情不再回集散中心」，此处不必再叠一条。

  // ================================================ C · D24 新增 / D25 编辑
  const cSupA = await call('POST', '/admin/suppliers', {
    token: adminToken,
    body: {
      name: supA,
      contactName: 'e2e 联系人A',
      contactPhone: mkPhone(1),
      address: '朝阳区测试路 1 号',
      capacityPerDay: 300,
      payeeType: 'corporate',
    },
  });
  const supAId = Number(cSupA.body?.data?.id ?? 0);
  assert(cSupA.body?.code === 0 && supAId > 0, 'D24 新增供应商成功', `id=${supAId}`);
  assert(
    cSupA.body?.data?.auditStatus === 'pending' && cSupA.body?.data?.status === 1,
    'D24 新建即 `audit_status=pending` 且 `status=1`（**创建 ≠ 可出餐**：资质未核验前 canServe=false）',
    `audit=${cSupA.body?.data?.auditStatus} status=${cSupA.body?.data?.status}`,
  );
  const supADb = readDb('SELECT audit_status, status, payee_type FROM ab_supplier WHERE id = ?', [
    supAId,
  ]);
  assert(
    supADb?.audit_status === 'pending' && Number(supADb?.status) === 1,
    'D24 落库值与出参一致（接口回什么，库里就是什么）',
    `db=${JSON.stringify(supADb)}`,
  );

  const cSupB = await call('POST', '/admin/suppliers', {
    token: adminToken,
    body: {
      name: supB,
      contactName: 'e2e 联系人B',
      contactPhone: mkPhone(2),
      payeeType: 'personal',
    },
  });
  const supBId = Number(cSupB.body?.data?.id ?? 0);
  assert(cSupB.body?.code === 0 && supBId > 0, 'D24 第二家（出餐型）新建成功', `id=${supBId}`);

  const uSupA = await call('PUT', `/admin/suppliers/${supAId}`, {
    token: adminToken,
    body: { name: `${supA}改`, capacityPerDay: 520 },
  });
  assert(
    uSupA.body?.code === 0 && uSupA.body?.data?.unpublishedDishCount === 0,
    'D25 编辑（改名 + 产能）成功，且未触发联动下架时 `unpublishedDishCount=0`（**显式回报「没发生」**，与不回报是两回事）',
    `code=${uSupA.body?.code} unpublished=${uSupA.body?.data?.unpublishedDishCount}`,
  );
  const uSupADb = readDb('SELECT name, capacity_per_day FROM ab_supplier WHERE id = ?', [supAId]);
  assert(
    uSupADb?.name === `${supA}改` && Number(uSupADb?.capacity_per_day) === 520,
    'D25 编辑落库（部分更新：只改传了的字段）',
    `db=${JSON.stringify(uSupADb)}`,
  );

  // 给 A 建两道菜，供「证照过期 → 联动下架」使用
  const mkDish = async (supplierId, name, fen, category = 'main') =>
    call('POST', '/admin/dishes', {
      token: adminToken,
      body: { supplierId, name, category, costPriceFen: fen, description: 'e2e 菜品' },
    });
  const dA1 = await mkDish(supAId, `e2e菜A1_${stamp}`, 750);
  const dA2 = await mkDish(supAId, `e2e菜A2_${stamp}`, 300, 'veg');
  const dA1Id = Number(dA1.body?.data?.id ?? 0);
  const dA2Id = Number(dA2.body?.data?.id ?? 0);
  assert(
    dA1.body?.code === 0 && dA2.body?.code === 0 && dA1Id > 0 && dA2Id > 0,
    '前置：为 A 建两道菜（供 D25 联动下架与 G 段批量操作使用）',
    `ids=${dA1Id},${dA2Id}`,
  );

  const uExpired = await call('PUT', `/admin/suppliers/${supAId}`, {
    token: adminToken,
    body: { licenseExpireAt: pastDate },
  });
  assert(
    uExpired.body?.code === 0 &&
      uExpired.body?.data?.licenseState === 'expired' &&
      uExpired.body?.data?.unpublishedDishCount === 2,
    'D25 把证照有效期改成**过去** → 同步下架关联菜品，并回报 `unpublishedDishCount=2`（不做「偷偷改了却不说」）',
    `state=${uExpired.body?.data?.licenseState} unpublished=${uExpired.body?.data?.unpublishedDishCount}`,
  );
  const dishAfterExpire = readRows('SELECT id, status FROM ab_item WHERE supplier_id = ?', [
    supAId,
  ]);
  assert(
    dishAfterExpire.length === 2 && dishAfterExpire.every((d) => Number(d.status) === 0),
    'D25 联动下架**真的落库**（123 号令：证照过期不得出餐 —— 不是只改个标记给前端看）',
    `items=${JSON.stringify(dishAfterExpire)}`,
  );
  assert(
    uExpired.body?.data?.canServe === false,
    'D25 证照过期后 canServe=false（合作中 ∧ 资质通过 ∧ 证照未过期，三项缺一即否）',
    `canServe=${uExpired.body?.data?.canServe}`,
  );

  // ======================================================== D · D26 资质审核
  const auditNoLicense = await call('POST', `/admin/suppliers/${supBId}/audit`, {
    token: adminToken,
    body: { result: 'approved' },
  });
  assert(
    auditNoLicense.body?.code === 50001,
    'D26 通过审核但**无任何证照有效期** → 50001（C11 允许银行账户后置收集，但**证照有效期不能后置**）',
    `code=${auditNoLicense.body?.code} msg=${auditNoLicense.body?.message}`,
  );
  const auditPast = await call('POST', `/admin/suppliers/${supBId}/audit`, {
    token: adminToken,
    body: { result: 'approved', licenseExpireAt: pastDate },
  });
  assert(
    auditPast.body?.code === 50001,
    'D26 通过审核但证照**已过期** → 50001（不能明知过期还放行出餐）',
    `code=${auditPast.body?.code} msg=${auditPast.body?.message}`,
  );
  const auditSoon = await call('POST', `/admin/suppliers/${supBId}/audit`, {
    token: adminToken,
    body: { result: 'approved', licenseExpireAt: soonDate, remark: 'e2e 资质通过' },
  });
  assert(
    auditSoon.body?.code === 0 &&
      auditSoon.body?.data?.auditStatus === 'approved' &&
      auditSoon.body?.data?.licenseState === 'expiring',
    'D26 有效期在 30 天内 → 审核通过，且 licenseState=expiring（派生值实时算，不落库）',
    `audit=${auditSoon.body?.data?.auditStatus} state=${auditSoon.body?.data?.licenseState}`,
  );
  assert(
    auditSoon.body?.data?.status === 1,
    'D26 **审核不影响合作状态**：通过审核后 status 仍为 1（审核是事实判定，停用是经营决策）',
    `status=${auditSoon.body?.data?.status}`,
  );
  assert(
    auditSoon.body?.data?.canServe === true,
    'D26 三项齐备后 canServe=true（合作中 ∧ 资质通过 ∧ 未过期）',
    `canServe=${auditSoon.body?.data?.canServe}`,
  );
  const auditDb = readDb(
    'SELECT audit_status, audit_remark, audited_at, audited_by FROM ab_supplier WHERE id = ?',
    [supBId],
  );
  assert(
    auditDb?.audit_status === 'approved' &&
      auditDb?.audit_remark === 'e2e 资质通过' &&
      !!auditDb?.audited_at &&
      Number(auditDb?.audited_by) > 0,
    'D26 审核三件套落库：状态 / 意见 / 审核时刻 + 审核人（「谁批的」必须留痕，不能只记「批了」）',
    `db=${JSON.stringify(auditDb)}`,
  );
  const rejectNoRemark = await call('POST', `/admin/suppliers/${supBId}/audit`, {
    token: adminToken,
    body: { result: 'rejected' },
  });
  assert(
    rejectNoRemark.body?.code === 10001,
    'D26 驳回但未填审核意见 → 10001（驳回要能给商家一个理由）',
    `code=${rejectNoRemark.body?.code}`,
  );
  assert(
    typeof rejectNoRemark.body?.message === 'string' &&
      rejectNoRemark.body.message !== '' &&
      rejectNoRemark.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(rejectNoRemark.body?.message)}`,
  );
  const rejectOk = await call('POST', `/admin/suppliers/${supBId}/audit`, {
    token: adminToken,
    body: { result: 'rejected', remark: 'e2e 营业执照与线上主体不一致' },
  });
  assert(
    rejectOk.body?.code === 0 &&
      rejectOk.body?.data?.auditStatus === 'rejected' &&
      rejectOk.body?.data?.status === 1 &&
      rejectOk.body?.data?.canServe === false,
    'D26 驳回后 **status 仍为 1（不自动停用）**、canServe=false —— 阈值分开：审核管资格，停用管合作',
    `audit=${rejectOk.body?.data?.auditStatus} status=${rejectOk.body?.data?.status}`,
  );

  // ============================================ E · D27（已下线）/ D28 结算账户
  //
  // ⚠️ M4-0：`PUT /admin/suppliers/:id/type` **整条路由已删除**（不是返回固定值）。
  //    这里断言它确实「查无此路」——用 10004（框架 404 经全局异常过滤器翻译）而不是
  //    「返回 0 但什么也没做」：留一个「点了没区别」的按钮，运营会以为类型还在起作用。
  const setTypeGone = await call('PUT', '/admin/suppliers/1/type', {
    token: adminToken,
    body: { type: 'dish' },
  });
  assert(
    setTypeGone.body?.code === 10004,
    'D27 设置类型端点**已下线** → 10004（路由不存在，不是「返回成功但没改」）',
    `code=${setTypeGone.body?.code} msg=${setTypeGone.body?.message}`,
  );
  assert(
    typeof setTypeGone.body?.message === 'string' &&
      setTypeGone.body.message !== '' &&
      setTypeGone.body.message !== '业务异常',
    '错误码 10004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(setTypeGone.body?.message)}`,
  );
  const setTypeOnUpdate = await call('PUT', `/admin/suppliers/${supAId}`, {
    token: adminToken,
    body: { type: 'distribute' },
  });
  assert(
    setTypeOnUpdate.body?.code === 10001,
    'D27 编辑接口也不再收 `type` → 10001（类型是历史字段，任何写入口都拒收；`ab_supplier.type` 列保留仅供历史数据对照）',
    `code=${setTypeOnUpdate.body?.code} msg=${setTypeOnUpdate.body?.message}`,
  );

  const settleNoAccount = await call('PUT', `/admin/suppliers/${supAId}/settle-account`, {
    token: adminToken,
    body: { payeeType: 'corporate' },
  });
  assert(
    settleNoAccount.body?.code === 10001,
    'D28 选「对公」却不给开户行/账号 → 10001（服务层校验，不是 DTO 硬顶：否则结算单生成了却无处可付）',
    `code=${settleNoAccount.body?.code} msg=${settleNoAccount.body?.message}`,
  );
  const settleOk = await call('PUT', `/admin/suppliers/${supAId}/settle-account`, {
    token: adminToken,
    body: {
      payeeType: 'corporate',
      bankName: '中国银行北京分行',
      bankAccount: '6217000000001234',
      invoiceTitle: `${supA}（发票抬头）`,
    },
  });
  assert(
    settleOk.body?.code === 0 &&
      settleOk.body?.data?.bankAccountMasked === '**** **** **** 1234' &&
      !JSON.stringify(settleOk.body?.data ?? {}).includes('6217000000001234'),
    'D28 **回带即脱敏**：响应里绝不含账号原文（连刚填过也不给，防日志/截图泄露）',
    `masked=${settleOk.body?.data?.bankAccountMasked}`,
  );
  const detA = await call('GET', `/admin/suppliers/${supAId}`, { token: adminToken });
  assert(
    detA.body?.data?.bank?.bankAccountMasked === '**** **** **** 1234' &&
      detA.body?.data?.bank?.bankName === '中国银行北京分行' &&
      !JSON.stringify(detA.body?.data ?? {}).includes('6217000000001234'),
    'D28 详情里账号同样只有脱敏号（**账号原文任何后台接口都不回**，付款登记由财务线下核对）',
    `detail=${detA.body?.data?.bank?.bankAccountMasked}`,
  );
  const settlePersonal = await call('PUT', `/admin/suppliers/${supBId}/settle-account`, {
    token: adminToken,
    body: { payeeType: 'personal' },
  });
  assert(
    settlePersonal.body?.code === 0,
    'D28 对私可不填账号（C11 允许信息后置收集 —— 只有「选了对公」才强制成对）',
    `code=${settlePersonal.body?.code}`,
  );

  // ============================================ F · 扩展 · 外卖平台店铺链接
  const tk1 = await call('PUT', `/admin/suppliers/${supAId}/takeout-links`, {
    token: adminToken,
    body: {
      meituan: { url: 'pages/shop/index?shop_id=e2e', shopId: 'e2e-mt' },
      recommended: 'meituan',
    },
  });
  assert(
    tk1.body?.code === 0 &&
      (tk1.body?.data?.links ?? []).length === 3 &&
      tk1.body?.data?.configuredCount === 1,
    '外卖链接：**三个平台一律返回**（未入驻的 configured=false），而不是把未配置项筛掉 —— 否则「缺京东」这件事在界面上看不见',
    `links=${tk1.body?.data?.links?.length} configured=${tk1.body?.data?.configuredCount}`,
  );
  assert(
    tk1.body?.data?.recommended === 'meituan',
    '外卖链接：推荐平台可设（`recommended` 回带的是**平台 key**，不是 URL）',
    `recommended=${tk1.body?.data?.recommended}`,
  );
  const tk2 = await call('PUT', `/admin/suppliers/${supAId}/takeout-links`, {
    token: adminToken,
    body: { taobao: { url: 'pages/shop/index?shop_id=e2e-tb' } },
  });
  const mtAfter = (tk2.body?.data?.links ?? []).find((l) => l.platform === 'meituan');
  assert(
    tk2.body?.code === 0 && mtAfter?.configured === true && tk2.body?.data?.configuredCount === 2,
    '外卖链接：**未传的保持原值**（只想改一家不必把另外两家回传一遍；否则漏传=静默清空）',
    `configured=${tk2.body?.data?.configuredCount}`,
  );
  const tk3 = await call('PUT', `/admin/suppliers/${supAId}/takeout-links`, {
    token: adminToken,
    body: { meituan: { url: '' } },
  });
  assert(
    tk3.body?.code === 0 &&
      tk3.body?.data?.configuredCount === 1 &&
      tk3.body?.data?.recommended === null,
    '外卖链接：显式传空串 = 清空该平台（「未入驻」是合法状态），且**推荐被自动撤销** —— 悬空推荐比没有推荐更糟',
    `configured=${tk3.body?.data?.configuredCount} recommended=${JSON.stringify(tk3.body?.data?.recommended)}`,
  );
  const tkBad = await call('PUT', `/admin/suppliers/${supAId}/takeout-links`, {
    token: adminToken,
    body: { recommended: 'pinduoduo' },
  });
  assert(
    tkBad.body?.code === 10001,
    '外卖链接：不存在的平台作为推荐 → 10001（枚举白名单）',
    `code=${tkBad.body?.code}`,
  );
  assert(
    typeof tkBad.body?.message === 'string' &&
      tkBad.body.message !== '' &&
      tkBad.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(tkBad.body?.message)}`,
  );
  const supplierTakeout = readDb('SELECT takeout_links FROM ab_supplier WHERE id = ?', [supAId]);
  assert(
    !!supplierTakeout?.takeout_links &&
      !String(supplierTakeout.takeout_links).includes('__recommended'),
    '外卖链接：悬空推荐**已从库里删掉**（不是只在出参里过滤 —— 那会让下个读的人又看到它）',
    `json=${String(supplierTakeout?.takeout_links).slice(0, 80)}`,
  );

  // ================================================ G · 扩展 · 菜品库
  const dishList = await call('GET', `/admin/dishes?${qs({ pageSize: 100 })}`, {
    token: adminToken,
  });
  const dSum = dishList.body?.data?.summary ?? {};
  assert(
    dishList.body?.code === 0 && Array.isArray(dishList.body?.data?.list),
    '菜品库列表可用',
    `total=${dishList.body?.data?.total}`,
  );
  assert(
    dSum.totalCount === dishList.body?.data?.total &&
      dSum.onSaleCount + dSum.offSaleCount === dSum.totalCount,
    '菜品库 summary 同过滤条件全量，且「上架 + 下架 = 总数」（两个 KPI 加不齐就是漏统计）',
    `total=${dSum.totalCount} on=${dSum.onSaleCount} off=${dSum.offSaleCount}`,
  );
  assert(
    (dishList.body?.data?.categoryOptions ?? []).length === 5,
    '菜品库下发 5 个档位（main/half/veg/soup/staple）',
    `cats=${JSON.stringify((dishList.body?.data?.categoryOptions ?? []).map((o) => o.value))}`,
  );
  /**
   * ⚠️ 2026-09-21 改写判据（α 批 · 缺陷 D1/D2 收口）：
   *   本条原断言出参 note 里出现字符串 `DishSlot` —— 那时仓库里真有一个
   *   `shared-types/src/enums/dish-slot.ts`（`vegetable`/`side`），而它**全仓零消费**、
   *   且标签 `DISH_SLOT_LABEL` 与真源漂移；4 处注释把它描述成真实存在，
   *   于是「同一件事有了两份表述」（正是本批在收的病根）。该枚举已**整文件删除**。
   *   ⇒ 断言改为盯**真正要承诺的那件事**：出参必须把「品类轴」与「档位轴」**显式说清**，
   *     并**逐字点名两条轴的物理落点**（`ab_item.category` / `ab_set_meal_item.slot`）——
   *     这才是「写在契约里，而不是留给下一个人去猜」；
   *     断言一个**已删除的枚举名**只会让下一个读的人去找一个不存在的东西。
   *   ⚠️ 断言总数不变（仍 1066）—— 这是**改写**不是新增。
   */
  assert(
    typeof dishList.body?.data?.notes?.category === 'string' &&
      dishList.body.data.notes.category.includes('两条轴') &&
      dishList.body.data.notes.category.includes('ab_item.category') &&
      dishList.body.data.notes.category.includes('ab_set_meal_item.slot'),
    '菜品库出参**显式标注**「品类轴（`ab_item.category`）」与「档位轴（`ab_set_meal_item.slot`）」是两条轴（写在契约里，而不是留给下一个人去猜）',
    `note=${dishList.body?.data?.notes?.category?.slice(0, 30)}…`,
  );
  assert(
    (dishList.body?.data?.list ?? []).every((d) => !!d.costPriceYuan && !!d.categoryLabel),
    '菜品行同时给「分」与「元串」与中文档位（元串专供输入框回填，避免端上各写一遍 /100）',
    `sample=${(dishList.body?.data?.list ?? [])[0]?.costPriceFen}/${(dishList.body?.data?.list ?? [])[0]?.costPriceYuan}`,
  );

  const dishBySup = await call(
    'GET',
    `/admin/dishes?${qs({ supplierId: supAId, pageSize: 100 })}`,
    {
      token: adminToken,
    },
  );
  assert(
    dishBySup.body?.code === 0 &&
      (dishBySup.body?.data?.list ?? []).length === 2 &&
      (dishBySup.body?.data?.list ?? []).every((d) => d.supplierId === supAId),
    '菜品库按供应商筛选有效（且只返回本家的菜）',
    `count=${dishBySup.body?.data?.list?.length}`,
  );

  const dishDb = readDb('SELECT cost_price FROM ab_item WHERE id = ?', [dA1Id]);
  assert(
    Math.abs(Number(dishDb?.cost_price) - 7.5) < 1e-9,
    '菜品供价以「分」入参 → 落库为 **7.50 元整**（750 分 ÷ 100，不出现 7.4999…）',
    `cost_price=${JSON.stringify(dishDb?.cost_price)} typeof=${typeof dishDb?.cost_price}`,
  );

  const dishUpdate = await call('PUT', `/admin/dishes/${dA1Id}`, {
    token: adminToken,
    body: { costPriceFen: 880, category: 'half' },
  });
  assert(
    dishUpdate.body?.code === 0 &&
      dishUpdate.body?.data?.costPriceFen === 880 &&
      dishUpdate.body?.data?.categoryLabel === '辅品',
    '菜品改供价 + 改档位成功（供价是 C9 等式的输入项，改一个数字就改了供应商应付与平台毛利）',
    `fen=${dishUpdate.body?.data?.costPriceFen} cat=${dishUpdate.body?.data?.categoryLabel}`,
  );

  const batchNoReason = await call('POST', '/admin/dishes/batch-status', {
    token: adminToken,
    body: { ids: [dA1Id], status: 0 },
  });
  assert(
    batchNoReason.body?.code === 10001,
    '批量下架**必填原因** → 缺原因 10001（批量下架是「一道菜在多个楼群同时消失」，复盘要能回答为什么）',
    `code=${batchNoReason.body?.code}`,
  );
  assert(
    typeof batchNoReason.body?.message === 'string' &&
      batchNoReason.body.message !== '' &&
      batchNoReason.body.message !== '业务异常',
    '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(batchNoReason.body?.message)}`,
  );
  const batchUp = await call('POST', '/admin/dishes/batch-status', {
    token: adminToken,
    body: { ids: [dA1Id, dA2Id], status: 1, reason: 'e2e 恢复上架' },
  });
  assert(
    batchUp.body?.code === 0 &&
      batchUp.body?.data?.changed === 2 &&
      batchUp.body?.data?.skipped === 0 &&
      batchUp.body?.data?.changed + batchUp.body?.data?.skipped === batchUp.body?.data?.requested,
    '批量上架：两道都从下架→上架，changed=2 且 **changed + skipped = requested**（运营才能核对）',
    `changed=${batchUp.body?.data?.changed} skipped=${batchUp.body?.data?.skipped}`,
  );
  const batchMixed = await call('POST', '/admin/dishes/batch-status', {
    token: adminToken,
    body: { ids: [dA1Id, dA2Id], status: 0, reason: 'e2e 批量下架' },
  });
  assert(
    batchMixed.body?.code === 0 && batchMixed.body?.data?.changed === 2,
    '批量下架：原因齐备时正常执行',
    `changed=${batchMixed.body?.data?.changed}`,
  );
  const batchSame = await call('POST', '/admin/dishes/batch-status', {
    token: adminToken,
    body: { ids: [dA1Id, dA2Id], status: 0, reason: 'e2e 重复下架' },
  });
  assert(
    batchSame.body?.code === 10001,
    '批量操作**全部已是目标态** → 10001（与 D27 同一纪律：目标态重复 ≠ 幂等成功）',
    `code=${batchSame.body?.code} msg=${batchSame.body?.message}`,
  );
  const batchGhost = await call('POST', '/admin/dishes/batch-status', {
    token: adminToken,
    body: { ids: [dA1Id, 99999999], status: 1, reason: 'e2e 含不存在' },
  });
  assert(
    batchGhost.body?.code === 10004,
    '批量操作含不存在 id → **整体拒绝**（10004 不存在），不做「部分成功」—— 否则运营会以为全成功了',
    `code=${batchGhost.body?.code}`,
  );
  assert(
    typeof batchGhost.body?.message === 'string' &&
      batchGhost.body.message !== '' &&
      batchGhost.body.message !== '业务异常',
    '错误码 10004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(batchGhost.body?.message)}`,
  );
  const dishStill = readDb('SELECT status FROM ab_item WHERE id = ?', [dA1Id]);
  assert(
    Number(dishStill?.status) === 0,
    '批量整体拒绝时**一行都没改**（不是「改了一半再报错」）',
    `status=${dishStill?.status}`,
  );

  // ==================================================== H · D29–D32 集散中心
  const dcList = await call('GET', `/admin/distribution-centers?${qs({ pageSize: 100 })}`, {
    token: adminToken,
  });
  const dcRows = dcList.body?.data?.list ?? [];
  const dcSum = dcList.body?.data?.summary ?? {};
  assert(
    dcList.body?.code === 0 && dcSum.totalCount === dcList.body?.data?.total,
    'D29 集散中心列表可用，summary 与 total 同源',
    `total=${dcSum.totalCount}`,
  );
  assert(
    dcSum.totalRiceFeeFen === 0 && dcSum.totalPackFeeFen === 0,
    'D29 种子场所**场地费与打包费全为 0**（自营口径：场所是 ABox 自有、打包是自身成本，二者**不出付款单**；0 表示「**未登记**」而非免费）',
    `rice=${dcSum.totalRiceFeeFen} pack=${dcSum.totalPackFeeFen}`,
  );
  assert(
    dcRows.every(
      (r) =>
        !!r.statusLabel && Array.isArray(r.serviceGroups) && Array.isArray(r.serviceGroupNames),
    ),
    'D29 行内带状态文案、服务楼群 id 与**名称**（端上显示名字，不显示 #3）',
    `sample=${JSON.stringify(dcRows[0]?.serviceGroupNames)}`,
  );
  assert(
    dcRows.every((r) => typeof r.canDelete === 'boolean' && typeof r.shareAmountFen === 'number'),
    'D29 两道删除前置（历史应付 / 被分配引用）合成 `canDelete` 下发 —— 前端据此禁用按钮，而不是点了才知道不行',
    `canDelete=${dcRows.filter((r) => r.canDelete).length}/${dcRows.length}`,
  );
  const dcByGroup = await call(
    'GET',
    `/admin/distribution-centers?${qs({ groupId: 1, pageSize: 100 })}`,
    {
      token: adminToken,
    },
  );
  assert(
    dcByGroup.body?.code === 0 &&
      (dcByGroup.body?.data?.list ?? []).length > 0 &&
      (dcByGroup.body?.data?.list ?? []).every((r) => r.serviceGroups.includes(1)),
    'D29 按服务楼群筛选有效（**在服务端内存完成**：JSON 列跨库字符串连接语义不同，但对外行为与 SQL 筛选一致）',
    `count=${dcByGroup.body?.data?.list?.length}`,
  );
  const dcByKw = await call('GET', `/admin/distribution-centers?${qs({ keyword: '建国路' })}`, {
    token: adminToken,
  });
  assert(
    dcByKw.body?.code === 0 && (dcByKw.body?.data?.list ?? []).some((r) => r.id === 1),
    'D29 集散中心关键词命中地址',
    `ids=${JSON.stringify((dcByKw.body?.data?.list ?? []).map((r) => r.id))}`,
  );

  // ⚠️ M4-0：`supplierId` 已从 D30 入参白名单移除 —— 场所属 ABox 自有，不归属供应商。
  //    原「往出餐型供应商名下挂 → 50008」的闸门随之删除，改为**入参层直接拒收**（10001）。
  const dcUnderDish = await call('POST', '/admin/distribution-centers', {
    token: adminToken,
    body: { name: `e2e错挂_${stamp}`, supplierId: supBId, address: '朝阳区测试路 9 号' },
  });
  assert(
    dcUnderDish.body?.code === 10001,
    'D30 传已下线的 `supplierId` → 10001（旧「错挂」闸门随 50008 一并删除，入参层就拒收）',
    `code=${dcUnderDish.body?.code} msg=${dcUnderDish.body?.message}`,
  );

  const dcCreated = await call('POST', '/admin/distribution-centers', {
    token: adminToken,
    body: {
      name: `e2e集散_${stamp}`,
      address: '朝阳区测试路 2 号',
      contactName: 'e2e 场地',
      contactPhone: mkPhone(3),
      serviceGroups: [1, 2],
    },
  });
  const dcId = Number(dcCreated.body?.data?.id ?? 0);
  assert(
    dcCreated.body?.code === 0 && dcId > 0 && dcCreated.body?.data?.status === 1,
    'D30 新建集散中心成功（ABox 自有加工场所，不挂任何供应商）',
    `id=${dcId}`,
  );
  const dcDb = readDb(
    'SELECT rice_fee, pack_fee, service_groups FROM ab_distribution_center WHERE id = ?',
    [dcId],
  );
  assert(
    Number(dcDb?.rice_fee) === 0 && Number(dcDb?.pack_fee) === 0,
    'D30 场地费 / 打包费**不填即为 0**（C9 默认，不是「必须显式传 0」）',
    `db=${JSON.stringify(dcDb)}`,
  );

  const dcUpdate = await call('PUT', `/admin/distribution-centers/${dcId}`, {
    token: adminToken,
    body: { serviceGroups: [3], riceFeeFen: 200 },
  });
  assert(
    dcUpdate.body?.code === 0 &&
      JSON.stringify(dcUpdate.body?.data?.serviceGroups) === '[3]' &&
      dcUpdate.body?.data?.riceFeeFen === 200,
    'D31 编辑：`serviceGroups` 是**整体替换**语义（传 [3] 后只剩 3，不是追加）',
    `groups=${JSON.stringify(dcUpdate.body?.data?.serviceGroups)} fee=${dcUpdate.body?.data?.riceFeeFen}`,
  );
  const dcClear = await call('PUT', `/admin/distribution-centers/${dcId}`, {
    token: adminToken,
    body: { serviceGroups: [] },
  });
  assert(
    dcClear.body?.code === 0 && JSON.stringify(dcClear.body?.data?.serviceGroups) === '[]',
    'D31 **传空数组即清空**（若实现成「空值=保持原值」，运营会以为解绑了、实际还挂着）',
    `groups=${JSON.stringify(dcClear.body?.data?.serviceGroups)}`,
  );
  const dcMoveBad = await call('PUT', `/admin/distribution-centers/${dcId}`, {
    token: adminToken,
    body: { supplierId: supBId },
  });
  assert(
    dcMoveBad.body?.code === 10001,
    'D31 编辑也不收 `supplierId` → 10001（与 D30 是同一关系的两个入口，都从入参层拒收）',
    `code=${dcMoveBad.body?.code} msg=${dcMoveBad.body?.message}`,
  );

  const dcSuspend = await call('PUT', `/admin/distribution-centers/${dcId}`, {
    token: adminToken,
    body: { status: 0 },
  });
  assert(
    dcSuspend.body?.code === 0 && dcSuspend.body?.data?.status === 0,
    'D31 `status=0` 即**停用**（保留记录、退出新分配、随时可恢复）',
    `status=${dcSuspend.body?.data?.status}`,
  );
  const dcAfterSuspend = await call(
    'GET',
    `/admin/distribution-centers?${qs({ status: 0, pageSize: 100 })}`,
    {
      token: adminToken,
    },
  );
  assert(
    (dcAfterSuspend.body?.data?.list ?? []).some((r) => r.id === dcId),
    'D31 **停用 ≠ 删除**：停用后仍出现在列表里（这才是「可恢复」的前提）',
    `ids=${(dcAfterSuspend.body?.data?.list ?? []).map((r) => r.id).join(',')}`,
  );

  // 制造「有历史应付」的前置：插一条集散中心应付流水（财务域夹具，非被测接口自身写入的字段）
  // ⚠️ 自营后 `payee_type=distribution_center` 已**冻结**（场所摊销不出付款单），
  //    此处刻意造一条 legacy 行来验证「历史应付 ⇒ 不可删」这条前置仍然生效。
  writeDb(
    'INSERT INTO ab_supplier_share (share_no, share_date, meal_date, payee_type, payee_id, quantity, unit_price, amount) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [`E2E${stamp}${dcId}`, bjToday(), bjToday(), 'distribution_center', dcId, 100, '0.00', '0.00'],
  );
  const dcLocked = await call('DELETE', `/admin/distribution-centers/${dcId}`, {
    token: adminToken,
  });
  assert(
    dcLocked.body?.code === 50002,
    'D32 删除**有历史应付**的集散中心 → 50002，且错误信息给出「改用停用」的出路（不是只说不行）',
    `code=${dcLocked.body?.code} msg=${dcLocked.body?.message?.slice(0, 40)}…`,
  );
  const dcStillThere = readDb(
    'SELECT deleted_at, status FROM ab_distribution_center WHERE id = ?',
    [dcId],
  );
  assert(
    dcStillThere?.deleted_at === null,
    'D32 被拒绝时**没有落 deleted_at**（软删标记只在两道前置都通过时才写）',
    `deleted_at=${JSON.stringify(dcStillThere?.deleted_at)}`,
  );

  const dcFresh = await call('POST', '/admin/distribution-centers', {
    token: adminToken,
    body: { name: `e2e临时_${stamp}`, address: '朝阳区测试路 3 号' },
  });
  const dcFreshId = Number(dcFresh.body?.data?.id ?? 0);
  const dcDeleted = await call('DELETE', `/admin/distribution-centers/${dcFreshId}`, {
    token: adminToken,
  });
  assert(
    dcDeleted.body?.code === 0 && dcDeleted.body?.data?.deleted === true,
    'D32 无历史应付、未被引用的「建错了」记录可软删（这才是 DELETE 的用武之地）',
    `deleted=${dcDeleted.body?.data?.deleted}`,
  );
  const dcGone = await call(
    'GET',
    `/admin/distribution-centers?${qs({ keyword: `e2e临时_${stamp}` })}`,
    {
      token: adminToken,
    },
  );
  assert(
    dcGone.body?.code === 0 && (dcGone.body?.data?.list ?? []).length === 0,
    'D32 软删后不再出现在任何列表（`deleted_at IS NULL` 是列表的硬条件）',
    `count=${dcGone.body?.data?.list?.length}`,
  );

  // ======================================================== I · 权限边界
  const opRead = await call('GET', `/admin/suppliers?${qs({ pageSize: 5 })}`, {
    token: supOpToken,
  });
  assert(
    opRead.body?.code === 0 && opRead.body?.data?.actions?.canManage === false,
    '两级白名单①：operator **能读**名录，但 `actions.canManage=false` —— 权限按「能不能动钱」分层，不按页面分层',
    `code=${opRead.body?.code} canManage=${opRead.body?.data?.actions?.canManage}`,
  );
  const beforeName = readDb('SELECT name FROM ab_supplier WHERE id = ?', [supBId]);
  const opWrite = await call('PUT', `/admin/suppliers/${supBId}`, {
    token: supOpToken,
    body: { name: 'e2e 越权改名' },
  });
  assert(
    opWrite.body?.code === 10003,
    '两级白名单②：operator 改供应商档案 → 10003（供应商档案决定「钱付给谁」，属资金动作）',
    `code=${opWrite.body?.code}`,
  );
  assert(
    typeof opWrite.body?.message === 'string' &&
      opWrite.body.message !== '' &&
      opWrite.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(opWrite.body?.message)}`,
  );
  const opCreate = await call('POST', '/admin/suppliers', {
    token: supOpToken,
    body: { name: 'e2e 越权新建', type: 'dish', contactName: 'x', contactPhone: mkPhone(4) },
  });
  assert(
    opCreate.body?.code === 10003 &&
      !readDb('SELECT id FROM ab_supplier WHERE name = ?', ['e2e 越权新建']),
    '两级白名单③：operator 新建被拒**且库里没有这条记录**—— @Roles 挡在业务层之前，不是「先执行再回滚」',
    `code=${opCreate.body?.code}`,
  );
  assert(
    typeof opCreate.body?.message === 'string' &&
      opCreate.body.message !== '' &&
      opCreate.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(opCreate.body?.message)}`,
  );
  const afterName = readDb('SELECT name FROM ab_supplier WHERE id = ?', [supBId]);
  assert(
    beforeName?.name === afterName?.name,
    '两级白名单④：operator 越权编辑被拒后**字段一字未改**（越权请求必须零副作用）',
    `name=${afterName?.name}`,
  );
  const opDc = await call('POST', '/admin/distribution-centers', {
    token: supOpToken,
    body: { name: 'e2e 越权集散', address: 'x' },
  });
  assert(
    opDc.body?.code === 10003,
    '两级白名单⑤：operator 新增集散中心 → 10003（集散中心决定「哪些楼群的餐从哪发」，改它等于改履约路线）',
    `code=${opDc.body?.code}`,
  );
  assert(
    typeof opDc.body?.message === 'string' &&
      opDc.body.message !== '' &&
      opDc.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(opDc.body?.message)}`,
  );
  const viewerRead = await call('GET', '/admin/suppliers', { token: supViewToken });
  assert(
    viewerRead.body?.code === 10003,
    '两级白名单⑥：viewer 连名录都读不到 → 10003（只读观察者仅看板）',
    `code=${viewerRead.body?.code}`,
  );
  assert(
    typeof viewerRead.body?.message === 'string' &&
      viewerRead.body.message !== '' &&
      viewerRead.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(viewerRead.body?.message)}`,
  );
  const finRead = await call('GET', '/admin/suppliers', { token: finToken2 });
  assert(
    finRead.body?.code === 10003,
    '两级白名单⑦：finance 也读不到 → 10003（菜单矩阵里财务本就没有 /supplier/*；若 API 放行而菜单没有，会变成「能调但进不去」的诡异状态）',
    `code=${finRead.body?.code}`,
  );
  assert(
    typeof finRead.body?.message === 'string' &&
      finRead.body.message !== '' &&
      finRead.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(finRead.body?.message)}`,
  );
  const miniRead = await call('GET', '/admin/suppliers', { token: u.token });
  assert(
    miniRead.body?.code === 10003,
    '双主体隔离：小程序 token 打 /admin/suppliers → 10003（两套账号表 id 各自自增，不隔离就是静默越权）',
    `code=${miniRead.body?.code}`,
  );
  assert(
    typeof miniRead.body?.message === 'string' &&
      miniRead.body.message !== '' &&
      miniRead.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(miniRead.body?.message)}`,
  );
  const opDish = await call('POST', '/admin/dishes', {
    token: supOpToken,
    body: { supplierId: supAId, name: 'e2e 越权菜品', category: 'main', costPriceFen: 100 },
  });
  assert(
    opDish.body?.code === 10003 &&
      !readDb('SELECT id FROM ab_item WHERE name = ?', ['e2e 越权菜品']),
    '两级白名单⑧：operator 改菜品（供价是 C9 输入项）→ 10003 且无记录',
    `code=${opDish.body?.code}`,
  );
  assert(
    typeof opDish.body?.message === 'string' &&
      opDish.body.message !== '' &&
      opDish.body.message !== '业务异常',
    '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
    `message=${JSON.stringify(opDish.body?.message)}`,
  );

  // ======================================================== J · 操作日志
  const supLogs = await call('GET', `/admin/system/logs?${qs({ pageSize: 100 })}`, {
    token: adminToken,
  });
  const supLogRows = supLogs.body?.data?.list ?? [];
  assert(
    supLogRows.some((l) => l.action === '新增供应商' && String(l.targetId) === String(supAId)),
    'D24 自动落操作日志，且 `targetId` = **新供应商 id** —— 新建接口的请求里没有 id（服务端生成），只靠 params/body 会记成 null，日志就再也挂不到这家供应商上',
    `hit=${supLogRows.filter((l) => l.action === '新增供应商').length} targetIds=${JSON.stringify(
      supLogRows.filter((l) => l.action === '新增供应商').map((l) => l.targetId),
    )} 期望含 ${supAId}`,
  );
  assert(
    supLogRows.some((l) => l.action === '供应商资质审核' && String(l.targetId) === String(supBId)),
    'D26 资质审核留痕（`targetId` = 供应商 id；审核是合规动作，必须能回答「谁在什么时候批的」）',
    `hit=${supLogRows.filter((l) => l.action === '供应商资质审核').length}`,
  );
  assert(
    supLogRows.some((l) => l.action === '删除集散中心' && String(l.targetId) === String(dcFreshId)),
    'D32 软删留痕（`targetId` = 集散中心 id）',
    `hit=${supLogRows.filter((l) => l.action === '删除集散中心').length}`,
  );

  // ==========================================================================
  // §19 M3-7 办公楼 / 楼群（D13–D18）
  //
  // ⚠️ **不依赖下单窗口**：办公楼与楼群是纯主数据，任何时刻都能跑。
  //
  // ⚠️ 夹具纪律：楼名 / 楼群名一律带 `stamp`（重复跑不撞重名校验 60005/60004），
  //    且**不往种子楼群里塞楼** —— 种子 5 个楼群的成员数被 §14/§17 依赖，
  //    动它会连坐前面几节的断言。本节的楼一律挂在本节自建的楼群上。
  //
  // ⚠️ 整节包在**独立块作用域**里：`bList` / `gRows` / `finRead` 这类通用名在前 18 节
  //    大概率已用过，`const` 重复声明是语法错误。用块把名字关起来，比给 60 个变量
  //    逐个加前缀更不容易出错，也让「本节自带的夹具不泄漏到后面」成为语法保证。
  // ==========================================================================
  {
    log('\n§19 M3-7 办公楼 / 楼群（D13–D18）');

    const bldA = `e2e楼A_${stamp}`;
    const bldB = `e2e楼B_${stamp}`;
    const grpA = `e2e群A_${stamp}`;
    const grpB = `e2e群B_${stamp}`;

    // ---------------------------------------------------------- A · D13 列表
    const bList = await call('GET', `/admin/buildings?${qs({ pageSize: 100 })}`, {
      token: adminToken,
    });
    const bRows = bList.body?.data?.list ?? [];
    const bSum = bList.body?.data?.summary ?? {};
    const bTotal = bList.body?.data?.total;
    const bById = new Map(bRows.map((b) => [b.id, b]));

    assert(
      bList.body?.code === 0 && Array.isArray(bRows) && bTotal >= 12,
      'D13 办公楼列表返回成功，且至少含种子 12 栋',
      `code=${bList.body?.code} total=${bTotal}`,
    );
    assert(
      bSum.totalCount === bTotal,
      'D13 summary 按**同一过滤条件的全量**统计（翻页不跳 KPI：totalCount 恒等于 total）',
      `summary=${bSum.totalCount} total=${bTotal} 本页=${bRows.length}`,
    );
    assert(
      bRows.every((b) => b.statusLabel && b.gapLabel),
      'D13 每行带派生文案 statusLabel / gapLabel（文案由服务端统一，端上不维护第二份）',
      `sample=${JSON.stringify(bRows[0]?.statusLabel)}/${JSON.stringify(bRows[0]?.gapLabel)}`,
    );

    // 三态修复：M3-7 之前「待开通」与「已暂停」都写成 status=2（一值两义）
    assert(
      bById.get(3)?.status === 2 && bById.get(3)?.statusLabel === '待开通',
      'D13 种子「国贸三期 C 座」= status 2 **待开通**（三态扩展：2 待开通 ≠ 3 已暂停）',
      `status=${bById.get(3)?.status} label=${bById.get(3)?.statusLabel}`,
    );
    assert(
      bById.get(10)?.status === 3 && bById.get(10)?.statusLabel === '已暂停',
      'D13 种子「华贸 3 号楼」= status 3 **已暂停** —— 与 C 座区分开（旧数据两者都是 2）',
      `status=${bById.get(10)?.status} label=${bById.get(10)?.statusLabel}`,
    );

    // 派生：种子 4 个集散中心覆盖 1–5 全部楼群 → 种子楼无缺口
    assert(
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].every((id) => bById.get(id)?.gap === 'none'),
      'D13 覆盖缺口派生：种子 5 个楼群均被集散中心覆盖 → 12 栋种子楼 gap 全部为 none',
      `gaps=${JSON.stringify([...new Set(bRows.slice(0, 12).map((b) => b.gap))])}`,
    );
    assert(
      bById.get(1)?.mainDcName === '集散中心 1（国贸/建外）' && bById.get(1)?.routeNo === 'R1',
      'D13 主集散中心与路线号**由「集散中心 → 服务楼群」实时派生**（主 = 服务该楼群、启用中 id 最小者）',
      `main=${bById.get(1)?.mainDcName} route=${bById.get(1)?.routeNo}`,
    );
    assert(
      bById.get(4)?.backupDcName === '集散中心 3（国贸/远洋）',
      'D13 备用集散中心 = 服务同一楼群的其他启用集散中心（国贸三期组被 DC1 与 DC3 同时服务）',
      `backup=${bById.get(4)?.backupDcName}`,
    );
    assert(
      bRows.every((b) => b.canAssign === (b.status === 1 && b.buildingGroupId !== null)),
      'D13 `canAssign` = 营业中 ∧ 已归群 ∧ 楼群未被暂停 —— 未归群的楼无法分配套餐，不能算「可开团」。⚠️ 后台侧字段名是 `canAssign`（2026-10-28 批 `6b37218` 由 `canOrder` 改名）：**管家端没有时间维度**，用 `canOrder` 会让运营夜里看列表因为「过了截单」看到 false，把周期性状态误报成配置缺口。用户端 `/home/daily` 的 `canOrder` 是另一回事（含时间层），两者不可互换。种子 5 个楼群全部营业中 ⇒ 本轮等价于「营业中 ∧ 已归群」',
      `mismatch=${JSON.stringify(bRows.filter((b) => b.canAssign !== (b.status === 1 && b.buildingGroupId !== null)).map((b) => b.id))}`,
    );

    const bActive = await call('GET', `/admin/buildings?${qs({ status: 1, pageSize: 100 })}`, {
      token: adminToken,
    });
    assert(
      (bActive.body?.data?.list ?? []).every((b) => b.status === 1) &&
        (bActive.body?.data?.list ?? []).length > 0,
      'D13 状态筛选生效（status=1 只回营业中）',
      `count=${(bActive.body?.data?.list ?? []).length}`,
    );
    const bVacant = await call(
      'GET',
      `/admin/buildings?${qs({ leaderState: 'unassigned', pageSize: 100 })}`,
      {
        token: adminToken,
      },
    );
    assert(
      (bVacant.body?.data?.list ?? []).every((b) => b.leaderId === null) &&
        (bVacant.body?.data?.list ?? []).length > 0,
      'D13 团长归属筛选生效（unassigned 只回无在职团长的楼）',
      `count=${(bVacant.body?.data?.list ?? []).length}`,
    );
    const bKw = await call('GET', `/admin/buildings?${qs({ keyword: '国贸', pageSize: 100 })}`, {
      token: adminToken,
    });
    assert(
      (bKw.body?.data?.list ?? []).length > 0 &&
        (bKw.body?.data?.list ?? []).every(
          (b) => b.name.includes('国贸') || b.address.includes('国贸'),
        ),
      'D13 关键词命中楼名或地址',
      `count=${(bKw.body?.data?.list ?? []).length}`,
    );
    const bPaged = await call('GET', `/admin/buildings?${qs({ pageSize: 3, page: 1 })}`, {
      token: adminToken,
    });
    assert(
      (bPaged.body?.data?.list ?? []).length === 3 &&
        bPaged.body?.data?.summary.totalCount === bSum.totalCount,
      'D13 分页只影响本页条数，summary 仍是全量（与 D8/D19/D23 同一约定）',
      `本页=${(bPaged.body?.data?.list ?? []).length} summary=${bPaged.body?.data?.summary?.totalCount}`,
    );

    // ---------------------------------------------------------- B · D14 新增
    const grpACreate = await call('POST', '/admin/building-groups', {
      token: adminToken,
      body: { name: grpA, description: 'e2e 办公楼夹具楼群' },
    });
    const grpAId = grpACreate.body?.data?.id;
    assert(
      grpACreate.body?.code === 0 && grpAId > 0,
      'D17 新建空楼群成功',
      `code=${grpACreate.body?.code} id=${grpAId}`,
    );
    assert(
      grpACreate.body?.data?.coverageState === 'empty',
      'D17 空楼群 coverageState=empty（**空不是异常**：新群还没挂楼）',
      `state=${grpACreate.body?.data?.coverageState}`,
    );

    const bldACreate = await call('POST', '/admin/buildings', {
      token: adminToken,
      body: { name: bldA, address: 'e2e 测试路 1 号', population: 300, buildingGroupId: grpAId },
    });
    const bldAId = bldACreate.body?.data?.id;
    assert(
      bldACreate.body?.code === 0 &&
        bldAId > 0 &&
        bldACreate.body?.data?.buildingGroupId === grpAId,
      'D14 新增办公楼（已归群）成功',
      `code=${bldACreate.body?.code} id=${bldAId} group=${bldACreate.body?.data?.buildingGroupId}`,
    );
    assert(
      bldACreate.body?.data?.gap === 'no_center' &&
        (bldACreate.body?.data?.warnings ?? []).some((w) => w.includes('集散中心')),
      'D14 新建楼群尚无集散中心服务 → gap=no_center，且出参 warnings **逐条说明**「还差什么才能开团」',
      `gap=${bldACreate.body?.data?.gap} warnings=${JSON.stringify(bldACreate.body?.data?.warnings)}`,
    );

    const bldBCreate = await call('POST', '/admin/buildings', {
      token: adminToken,
      body: { name: bldB, address: 'e2e 测试路 2 号', population: 200 },
    });
    const bldBId = bldBCreate.body?.data?.id;
    assert(
      bldBCreate.body?.code === 0 && bldBCreate.body?.data?.buildingGroupId === null,
      'D14 不传 buildingGroupId 即「未归群」（楼能建档，但不参与任何套餐分配）',
      `group=${bldBCreate.body?.data?.buildingGroupId}`,
    );
    assert(
      bldBCreate.body?.data?.canAssign === false && bldBCreate.body?.data?.gap === 'no_group',
      'D14 未归群楼 canAssign=false 且 gap=no_group（未归群与「楼群无集散」是两种成因，不能合并）',
      `canAssign=${bldBCreate.body?.data?.canAssign} gap=${bldBCreate.body?.data?.gap}`,
    );

    const bDup = await call('POST', '/admin/buildings', {
      token: adminToken,
      body: { name: bldA, address: 'e2e 测试路 9 号' },
    });
    assert(
      bDup.body?.code === 60005,
      'D14 楼名重复 → 60005（同名楼会让「按楼筛选」变成歧义操作）',
      `code=${bDup.body?.code}`,
    );
    assert(
      typeof bDup.body?.message === 'string' &&
        bDup.body.message !== '' &&
        bDup.body.message !== '业务异常',
      '错误码 60005 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(bDup.body?.message)}`,
    );
    const bBadGroup = await call('POST', '/admin/buildings', {
      token: adminToken,
      body: { name: `e2e楼C_${stamp}`, address: 'e2e 测试路 3 号', buildingGroupId: 999999 },
    });
    assert(
      bBadGroup.body?.code === 60002,
      'D14 楼群不存在 → 60002（不静默落成「未归群」：运营以为挂上了，实际没挂）',
      `code=${bBadGroup.body?.code}`,
    );
    assert(
      typeof bBadGroup.body?.message === 'string' &&
        bBadGroup.body.message !== '' &&
        bBadGroup.body.message !== '业务异常',
      '错误码 60002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(bBadGroup.body?.message)}`,
    );

    // ---------------------------------------------------------- C · D15 编辑
    const bNoop = await call('PUT', `/admin/buildings/${bldAId}`, {
      token: adminToken,
      body: { name: bldA },
    });
    assert(
      bNoop.body?.code === 10001,
      'D15 空变更 → 10001（不写库、不写日志；否则审计里全是「改了但什么都没改」）',
      `code=${bNoop.body?.code}`,
    );
    assert(
      typeof bNoop.body?.message === 'string' &&
        bNoop.body.message !== '' &&
        bNoop.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(bNoop.body?.message)}`,
    );
    assert(
      bNoop.body?.code === 10001 ||
        readRows('SELECT id FROM ab_building WHERE name = ?', [bldA]).length === 1,
      'D15 空变更不产生重复记录',
      `rows=${readRows('SELECT id FROM ab_building WHERE name = ?', [bldA]).length}`,
    );

    const bLeaderField = await call('PUT', `/admin/buildings/${bldAId}`, {
      token: adminToken,
      body: { leaderId: 1 },
    });
    assert(
      bLeaderField.body?.code === 10001,
      'D15 **刻意不收 leaderId** → 10001（改团长只有 D20/D21 一个入口：任命的转交要写状态留痕、换楼要同步 `ab_user.building_id`，从办公楼端点改会把这些副作用全绕掉）',
      `code=${bLeaderField.body?.code}`,
    );
    assert(
      typeof bLeaderField.body?.message === 'string' &&
        bLeaderField.body.message !== '' &&
        bLeaderField.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(bLeaderField.body?.message)}`,
    );

    const bRename = await call('PUT', `/admin/buildings/${bldAId}`, {
      token: adminToken,
      body: { name: `${bldA}_改`, population: 350 },
    });
    assert(
      bRename.body?.code === 0 && bRename.body?.data?.name === `${bldA}_改`,
      'D15 部分更新生效（改名 + 改覆盖人数）',
      `code=${bRename.body?.code} name=${bRename.body?.data?.name}`,
    );

    const bDetach = await call('PUT', `/admin/buildings/${bldAId}`, {
      token: adminToken,
      body: { buildingGroupId: null },
    });
    assert(
      bDetach.body?.code === 0 &&
        bDetach.body?.data?.buildingGroupId === null &&
        bDetach.body?.data?.gap === 'no_group',
      'D15 `buildingGroupId: null` = **移出楼群**（否则永远无法把楼摘出去，只能建空壳楼群当垃圾桶）',
      `code=${bDetach.body?.code} group=${bDetach.body?.data?.buildingGroupId} gap=${bDetach.body?.data?.gap}`,
    );
    assert(
      readDb('SELECT id FROM ab_building WHERE id = ? AND building_group_id IS NULL', [bldAId]) !==
        null,
      'D15 移出楼群落库为 NULL（不是 0，也不是保持原值）',
      `hit=${readDb('SELECT id FROM ab_building WHERE id = ? AND building_group_id IS NULL', [bldAId]) ? 'yes' : 'no'}`,
    );

    const bReattach = await call('PUT', `/admin/buildings/${bldAId}`, {
      token: adminToken,
      body: { buildingGroupId: grpAId },
    });
    assert(
      bReattach.body?.code === 0 && bReattach.body?.data?.buildingGroupId === grpAId,
      'D15 重新归群生效',
      `group=${bReattach.body?.data?.buildingGroupId}`,
    );

    const bMissing = await call('PUT', '/admin/buildings/99999999', {
      token: adminToken,
      body: { population: 1 },
    });
    assert(bMissing.body?.code === 60001, 'D15 楼栋不存在 → 60001', `code=${bMissing.body?.code}`);
    assert(
      typeof bMissing.body?.message === 'string' &&
        bMissing.body.message !== '' &&
        bMissing.body.message !== '业务异常',
      '错误码 60001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(bMissing.body?.message)}`,
    );

    // ---------------------------------------------------------- D · D16 楼群列表
    const gList = await call('GET', `/admin/building-groups?${qs({ pageSize: 100 })}`, {
      token: adminToken,
    });
    const gRows = gList.body?.data?.list ?? [];
    const gSum = gList.body?.data?.summary ?? {};
    assert(
      gList.body?.code === 0 && gRows.length >= 5 && gList.body?.data?.total >= 5,
      'D16 楼群列表返回成功，且至少含种子 5 个',
      `code=${gList.body?.code} total=${gList.body?.data?.total}`,
    );
    assert(
      gSum.totalCount === gList.body?.data?.total,
      'D16 summary 为全量统计（翻页不跳 KPI）',
      `summary=${gSum.totalCount} total=${gList.body?.data?.total}`,
    );
    const gA = gRows.find((g) => g.id === grpAId);
    assert(
      gA?.memberCount === 1 && (gA?.members ?? []).length === 1,
      'D16 `memberCount` 与 `members` 数组**同一次查询得出**（分两处算必然出现「列表 2 栋、详情 1 栋」）',
      `memberCount=${gA?.memberCount} members=${(gA?.members ?? []).length}`,
    );
    assert(
      gA?.coverageState === 'uncovered' && gA?.mainDcName === null,
      'D16 覆盖状态派生：有成员楼但无集散中心服务 → uncovered（**下单能成立、履约断链**）',
      `state=${gA?.coverageState} main=${gA?.mainDcName}`,
    );
    const gSeed1 = gRows.find((g) => g.id === 1);
    assert(
      gSeed1?.mainDcName === '集散中心 1（国贸/建外）' &&
        gSeed1?.backupDcName === '集散中心 3（国贸/远洋）' &&
        gSeed1?.coverageState === 'covered',
      'D16 种子楼群主/备集散中心派生正确（国贸三期组：主 DC1 / 备 DC3）',
      `main=${gSeed1?.mainDcName} backup=${gSeed1?.backupDcName} state=${gSeed1?.coverageState}`,
    );
    const gKw = await call(
      'GET',
      `/admin/building-groups?${qs({ keyword: bldA, pageSize: 100 })}`,
      {
        token: adminToken,
      },
    );
    assert(
      (gKw.body?.data?.list ?? []).some((g) => g.id === grpAId),
      'D16 关键词可命中**成员楼名**（运营记得楼名、未必记得楼群名）',
      `hits=${(gKw.body?.data?.list ?? []).map((g) => g.id).join(',')}`,
    );

    // ---------------------------------------------------------- E · D17 / D18
    const gDup = await call('POST', '/admin/building-groups', {
      token: adminToken,
      body: { name: grpA },
    });
    assert(gDup.body?.code === 60004, 'D17 楼群名重复 → 60004', `code=${gDup.body?.code}`);
    assert(
      typeof gDup.body?.message === 'string' &&
        gDup.body.message !== '' &&
        gDup.body.message !== '业务异常',
      '错误码 60004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(gDup.body?.message)}`,
    );

    const gBadMember = await call('POST', '/admin/building-groups', {
      token: adminToken,
      body: { name: grpB, buildingIds: [99999999] },
    });
    assert(
      gBadMember.body?.code === 60001,
      'D17 `buildingIds` 含不存在的楼 → 60001（不静默跳过：运营以为挂上了 3 栋，实际只挂上 2 栋）',
      `code=${gBadMember.body?.code}`,
    );
    assert(
      typeof gBadMember.body?.message === 'string' &&
        gBadMember.body.message !== '' &&
        gBadMember.body.message !== '业务异常',
      '错误码 60001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(gBadMember.body?.message)}`,
    );

    const gBCreate = await call('POST', '/admin/building-groups', {
      token: adminToken,
      body: { name: grpB, buildingIds: [bldBId] },
    });
    const grpBId = gBCreate.body?.data?.id;
    assert(
      gBCreate.body?.code === 0 && gBCreate.body?.data?.memberCount === 1,
      'D17 新建楼群并**整体设置**初始成员楼',
      `code=${gBCreate.body?.code} id=${grpBId} members=${gBCreate.body?.data?.memberCount}`,
    );
    assert(
      readDb('SELECT building_group_id AS g FROM ab_building WHERE id = ?', [bldBId])?.g === grpBId,
      'D17 成员楼落库：`ab_building.building_group_id` 指向新楼群（一楼一群，单值即覆盖）',
      `dbG=${readDb('SELECT building_group_id AS g FROM ab_building WHERE id = ?', [bldBId])?.g}`,
    );

    const gStopNonEmpty = await call('PUT', `/admin/building-groups/${grpBId}`, {
      token: adminToken,
      body: { status: 2 },
    });
    assert(
      gStopNonEmpty.body?.code === 60003,
      'D18 停用**仍有成员楼**的楼群 → 60003 —— 停用会让成员楼静默失去开团能力，而楼自身状态仍是「营业中」，列表上看不出异常（fail-closed）',
      `code=${gStopNonEmpty.body?.code} remaining=${gStopNonEmpty.body?.data?.remaining}`,
    );
    assert(
      typeof gStopNonEmpty.body?.message === 'string' &&
        gStopNonEmpty.body.message !== '' &&
        gStopNonEmpty.body.message !== '业务异常',
      '错误码 60003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(gStopNonEmpty.body?.message)}`,
    );
    assert(
      readDb('SELECT status FROM ab_building_group WHERE id = ?', [grpBId])?.status === 1,
      'D18 被 60003 拦下时**零副作用**（状态没被动成 2 —— 「先改再校验」会留下停了一半的楼群）',
      `dbStatus=${readDb('SELECT status FROM ab_building_group WHERE id = ?', [grpBId])?.status}`,
    );

    const gClearAndStop = await call('PUT', `/admin/building-groups/${grpBId}`, {
      token: adminToken,
      body: { buildingIds: [], status: 2 },
    });
    assert(
      gClearAndStop.body?.code === 0 &&
        gClearAndStop.body?.data?.memberCount === 0 &&
        gClearAndStop.body?.data?.status === 2,
      'D18 **一次请求内「清空成员 + 停用」应当放行**（先搬楼再判闸门；否则运营必须分两次调用，中间态毫无意义）',
      `code=${gClearAndStop.body?.code} members=${gClearAndStop.body?.data?.memberCount} status=${gClearAndStop.body?.data?.status}`,
    );
    assert(
      readDb('SELECT building_group_id AS g FROM ab_building WHERE id = ?', [bldBId])?.g === null,
      'D18 整体替换语义：传 `[]` = 清空成员楼（不是「保持原值」—— 那样运营会以为解绑了、实际还挂着）',
      `dbG=${readDb('SELECT building_group_id AS g FROM ab_building WHERE id = ?', [bldBId])?.g}`,
    );

    const gMissing = await call('PUT', '/admin/building-groups/99999999', {
      token: adminToken,
      body: { name: 'e2e 不存在群' },
    });
    assert(gMissing.body?.code === 60002, 'D18 楼群不存在 → 60002', `code=${gMissing.body?.code}`);
    assert(
      typeof gMissing.body?.message === 'string' &&
        gMissing.body.message !== '' &&
        gMissing.body.message !== '业务异常',
      '错误码 60002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(gMissing.body?.message)}`,
    );

    // ---------------------------------------------------------- F · 派生联动 + 视图聚合
    // 给 grpA 挂一个**新建**集散中心 → 覆盖状态应由 uncovered 翻成 covered（跨批次联动：M3-6 D30/D31 → M3-7 派生）
    // ⚠️ M4-0：场所不再归属供应商（`supplierId` 已从入参移除），本节只需一个能服务 grpA 的场所。
    const dcCreate = await call('POST', '/admin/distribution-centers', {
      token: adminToken,
      body: {
        name: `e2e集散_${stamp}`,
        address: 'e2e 集散地址',
        serviceGroups: [grpAId],
        status: 1,
      },
    });
    const dcxId = dcCreate.body?.data?.id;
    assert(
      dcCreate.body?.code === 0 && dcxId > 0,
      'D30 新建集散中心并服务本节的楼群（跨批次夹具：M3-6 的配置驱动 M3-7 的派生）',
      `code=${dcCreate.body?.code} id=${dcxId}`,
    );

    const bAfterDc = await call(
      'GET',
      `/admin/buildings?${qs({ groupId: grpAId, pageSize: 100 })}`,
      {
        token: adminToken,
      },
    );
    const bA2 = (bAfterDc.body?.data?.list ?? []).find((b) => b.id === bldAId);
    assert(
      bA2?.gap === 'none' && bA2?.mainDcName === `e2e集散_${stamp}` && bA2?.routeNo !== null,
      'D13 派生随配置**实时变化**：集散中心挂上该楼群后，该楼的 gap 立刻由 no_center 翻成 none（不是落库快照）',
      `gap=${bA2?.gap} main=${bA2?.mainDcName} route=${bA2?.routeNo}`,
    );
    assert(
      bA2?.canAssign === true,
      'D13 覆盖补齐后 canAssign=true（营业中 ∧ 已归群 ∧ 楼群未暂停）',
      `canAssign=${bA2?.canAssign}`,
    );

    const dcDisable = await call('PUT', `/admin/distribution-centers/${dcxId}`, {
      token: adminToken,
      body: { status: 0 },
    });
    assert(
      dcDisable.body?.code === 0,
      'D31 停用（非删除）集散中心',
      `code=${dcDisable.body?.code}`,
    );

    const bAfterDisable = await call(
      'GET',
      `/admin/buildings?${qs({ groupId: grpAId, pageSize: 100 })}`,
      {
        token: adminToken,
      },
    );
    const bA3 = (bAfterDisable.body?.data?.list ?? []).find((b) => b.id === bldAId);
    assert(
      bA3?.gap === 'all_center_disabled' && bA3?.mainDcName === null,
      'D13 「集散中心已停用」是**第三种**覆盖缺口（≠ 楼群无集散中心）—— 三种成因三种修法，合成一个「未覆盖」运营只能猜',
      `gap=${bA3?.gap} main=${bA3?.mainDcName}`,
    );

    // 视图聚合一致性：overview / delivery-map 与 D13 必须同源
    const ovw = await call('GET', '/admin/buildings/overview', { token: adminToken });
    const ovwData = ovw.body?.data ?? {};
    assert(
      ovw.body?.code === 0 && ovwData.buildings?.totalCount >= 12,
      'P37 总览接口返回成功（主数据健康度聚合）',
      `code=${ovw.body?.code} total=${ovwData.buildings?.totalCount}`,
    );
    const gapFiltered = await call(
      'GET',
      `/admin/buildings?${qs({ gap: 'no_group', pageSize: 100 })}`,
      {
        token: adminToken,
      },
    );
    const gapRows2 = gapFiltered.body?.data?.list ?? [];
    assert(
      gapRows2.every((b) => b.gap === 'no_group') && gapRows2.length > 0,
      'D13 覆盖缺口筛选生效（gap=no_group 只回未归群的楼）',
      `count=${gapRows2.length}`,
    );
    assert(
      (ovwData.uncoveredBuildings ?? []).some((b) => b.id === bldAId) &&
        !(ovwData.uncoveredBuildings ?? []).some((b) => b.gap === 'none'),
      'P37 总览的「未覆盖楼栋」清单与 D13 的 gap 判定**同源**（总览不另算一套）',
      `uncovered=${(ovwData.uncoveredBuildings ?? []).length}`,
    );
    assert(
      ovwData.groupDistribution?.find((g) => g.groupId === grpAId)?.coverageState === 'uncovered',
      'P37 总览的楼群分布沿用 D16 的覆盖状态派生（停用集散中心后该楼群回到 uncovered）',
      `state=${ovwData.groupDistribution?.find((g) => g.groupId === grpAId)?.coverageState}`,
    );

    const dmap = await call('GET', '/admin/buildings/delivery-map', { token: adminToken });
    const dm = dmap.body?.data ?? {};
    const dmStops = (dm.routes ?? []).flatMap((r) => r.stops ?? []);
    assert(
      dmap.body?.code === 0 && Array.isArray(dm.routes),
      '配送映射接口返回成功',
      `code=${dmap.body?.code}`,
    );
    assert(
      dm.summary?.coveredBuildingCount + dm.summary?.uncoveredBuildingCount ===
        dm.summary?.totalBuildingCount,
      '配送映射守恒：已覆盖楼栋 + 未覆盖楼栋 = 楼栋总数（派生视图最容易在这里漏行）',
      `covered=${dm.summary?.coveredBuildingCount} uncovered=${dm.summary?.uncoveredBuildingCount} total=${dm.summary?.totalBuildingCount}`,
    );
    assert(
      (dm.unassigned ?? []).some((u) => u.buildingId === bldAId && u.gap === 'all_center_disabled'),
      '配送映射的「未分配」清单带上**缺口原因**（让运营知道去改哪里，而不是只看到「未分配」）',
      `unassigned=${(dm.unassigned ?? []).map((u) => u.buildingId).join(',')}`,
    );
    assert(
      dmStops.every((s) => typeof s.seq === 'number' && s.buildingName) &&
        (dm.routes ?? []).every((r) => (r.stops ?? []).every((x, i) => x.seq === i + 1)),
      '配送映射：站点序号在**同一路线内**从 1 递增（路线内顺序 = 楼栋 id 升序）',
      `maxSeq=${Math.max(0, ...dmStops.map((s) => s.seq))}`,
    );
    assert(
      dmStops.every((s) => s.distanceKm === undefined && s.durationMin === undefined) &&
        (dm.routes ?? []).every((r) => r.distanceKm === undefined),
      '配送映射**不返回距离与单段时长**（需地图与真实路况数据，一期不具备；原型上的 km/分钟是演示值，不当成交付口径）',
      `keys=${Object.keys(dmStops[0] ?? {}).join(',')}`,
    );
    assert(
      (dm.routes ?? []).every(
        (r) => new Set((r.stops ?? []).map((s) => s.buildingId)).size === (r.stops ?? []).length,
      ),
      '配送映射：一条路线内不出现重复楼栋',
      `routes=${(dm.routes ?? []).length}`,
    );

    // ---------------------------------------------------------- G · 权限（两级白名单）
    const opRead = await call('GET', `/admin/buildings?${qs({ pageSize: 5 })}`, {
      token: supOpToken,
    });
    assert(
      opRead.body?.code === 0,
      '两级白名单①：operator 可读办公楼列表',
      `code=${opRead.body?.code}`,
    );
    const opWrite = await call('POST', '/admin/buildings', {
      token: supOpToken,
      body: { name: `e2e越权楼_${stamp}`, address: 'e2e 越权地址' },
    });
    assert(
      opWrite.body?.code === 10003 &&
        readRows('SELECT id FROM ab_building WHERE name = ?', [`e2e越权楼_${stamp}`]).length === 0,
      '两级白名单②：operator 新建办公楼 → 10003 且**无记录**（守卫挡在业务层之前，不是「执行了再回滚」）',
      `code=${opWrite.body?.code}`,
    );
    assert(
      typeof opWrite.body?.message === 'string' &&
        opWrite.body.message !== '' &&
        opWrite.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(opWrite.body?.message)}`,
    );
    const viewRead = await call('GET', '/admin/buildings', { token: supViewToken });
    assert(
      viewRead.body?.code === 10003,
      '两级白名单③：viewer 类级就不放（菜单矩阵里没有 /building/*，API 放行会出现「能调但进不去」的诡异状态）',
      `code=${viewRead.body?.code}`,
    );
    assert(
      typeof viewRead.body?.message === 'string' &&
        viewRead.body.message !== '' &&
        viewRead.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(viewRead.body?.message)}`,
    );
    const finRead = await call('GET', '/admin/building-groups', { token: finToken2 });
    assert(
      finRead.body?.code === 10003,
      '两级白名单④：finance 同样收窄（财务不改楼栋主数据）',
      `code=${finRead.body?.code}`,
    );
    assert(
      typeof finRead.body?.message === 'string' &&
        finRead.body.message !== '' &&
        finRead.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(finRead.body?.message)}`,
    );

    // ---------------------------------------------------------- H · 主体隔离 + 日志
    const miniBld = await call('GET', '/admin/buildings', { token: u.token });
    assert(
      miniBld.body?.code === 10003,
      '双主体隔离：小程序 token 打 /admin/buildings → 10003',
      `code=${miniBld.body?.code}`,
    );
    assert(
      typeof miniBld.body?.message === 'string' &&
        miniBld.body.message !== '' &&
        miniBld.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(miniBld.body?.message)}`,
    );
    const bldLogs = await call('GET', `/admin/system/logs?${qs({ pageSize: 100 })}`, {
      token: adminToken,
    });
    const bldLogRows = bldLogs.body?.data?.list ?? [];
    assert(
      bldLogRows.some((l) => l.action === '新增办公楼' && String(l.targetId) === String(bldAId)),
      'D14 自动落操作日志且 `targetId` = **新楼 id**（新建接口请求里没有 id，靠响应体兜底取得 —— 否则日志永远挂不到这栋楼上）',
      `targetIds=${JSON.stringify(bldLogRows.filter((l) => l.action === '新增办公楼').map((l) => l.targetId))} 期望含 ${bldAId}`,
    );
    assert(
      bldLogRows.some((l) => l.action === '编辑楼群' && String(l.targetId) === String(grpBId)),
      'D18 编辑楼群留痕（`targetId` = 楼群 id）',
      `hit=${bldLogRows.filter((l) => l.action === '编辑楼群').length}`,
    );
  }

  // ==========================================================================
  // §20 M3-8 出餐确认 S1–S2（原型 P21/P22 · 供应商端）
  //      + M4-0 加工场所打包任务（原 S3 · 已迁运营后台 `GET /admin/packing-tasks`）
  // ==========================================================================
  //
  // ⚠️ **本节刻意不依赖下单窗口**（与 §18/§19 同纪律），且更进一步：
  //    「超时」用例一律用**昨日**，不用今日 —— 「今日是否已过 09:30」依运行时刻而定，
  //    凌晨 00:00–09:30 跑就会翻。昨日一定过点，断言与时钟无关。
  //    「应成功」用例一律用**明日**（T+1），此时截止点尚未到达 —— 这正是
  //    「09:30 是 deadline 而非 earliest」的实现语义：提前确认允许。
  {
    const TMR = addDaysStr(bjToday(), 1);
    const YST = addDaysStr(bjToday(), -1);
    const FAR = addDaysStr(bjToday(), 60);

    const supLogin = await adminLogin('sanweiwu', 'supplier123');
    const supToken = supLogin.token;
    const supAccountId = Number(seedSupplier?.id ?? 0);
    const guest = await userLogin(`e2e_sup_${stamp}`);

    // ---- A. 主体隔离（三个主体，三套账号体系） ----
    assert(
      supLogin.code === 0 && !!supToken,
      '前置：种子供应商账号 sanweiwu 可登录（role=supplier，绑定 ab_supplier.id=1）',
      `code=${supLogin.code} role=${supLogin.account?.role} supplierId=${supLogin.account?.supplierId}`,
    );
    const centOnSup = await call('GET', '/supplier/workbench', { token: guest.token });
    assert(
      centOnSup.body?.code === 10003,
      '双主体隔离：小程序 token 打 /supplier/workbench → 10003（C 端与后台 id 各自自增，不隔离即静默越权）',
      `code=${centOnSup.body?.code}`,
    );
    assert(
      typeof centOnSup.body?.message === 'string' &&
        centOnSup.body.message !== '' &&
        centOnSup.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(centOnSup.body?.message)}`,
    );
    const adminOnSup = await call('GET', '/supplier/workbench', { token: adminToken });
    assert(
      adminOnSup.body?.code === 10003,
      '双主体隔离：运营账号（role=super_admin）打 /supplier/* → 10003（供应商端点只对 role=supplier 开放）',
      `code=${adminOnSup.body?.code}`,
    );
    assert(
      typeof adminOnSup.body?.message === 'string' &&
        adminOnSup.body.message !== '' &&
        adminOnSup.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(adminOnSup.body?.message)}`,
    );

    // ---- B. S1 工作台 ----
    const wb = await call('GET', '/supplier/workbench', { token: supToken });
    const wbData = wb.body?.data;
    assert(
      wb.body?.code === 0 && wbData?.supplier?.name === '三味屋',
      'S1 工作台返回本主体（三味屋）—— 数据范围由 token 里的 supplierId 收窄，请求体**不收** supplierId',
      `code=${wb.body?.code} name=${wbData?.supplier?.name}`,
    );
    assert(
      wbData?.supplier?.canServe === true,
      'S1 下发 `canServe` 派生值（合作中 ∧ 资质已通过 ∧ 证照未过期）—— 端上先提示再放按钮，别让供应商点了才发现被拦',
      `canServe=${wbData?.supplier?.canServe} audit=${wbData?.supplier?.auditStatus} license=${wbData?.supplier?.licenseState}`,
    );
    assert(
      wbData?.date === TMR,
      'S1 `date` 缺省 = 本主体最近一个有生产计划的出餐日（种子在 T+1，故为明日）—— 不写死 tomorrowBj()',
      `date=${wbData?.date} 期望=${TMR}`,
    );
    assert(
      (wbData?.items ?? []).length === 1 &&
        wbData?.items?.[0]?.itemId === 1 &&
        wbData?.items?.[0]?.itemName === '红烧肉',
      'S1 列出本主体当日菜品（三味屋 = 红烧肉，一道）',
      `items=${JSON.stringify((wbData?.items ?? []).map((d) => d.itemName))}`,
    );
    assert(
      wbData?.items?.[0]?.planQuantity === 45 && wbData?.summary?.planQuantity === 45,
      'S1 计划份数与「楼群已售份数」同源（种子里 bg1 已售 45 → 45 份）—— 派生自 ab_meal_assignment，不是另算一份',
      `plan=${wbData?.items?.[0]?.planQuantity} summary=${wbData?.summary?.planQuantity}`,
    );
    assert(
      (wbData?.items?.[0]?.centers ?? []).length === 1 &&
        wbData?.items?.[0]?.centers?.[0]?.distributionCenterId === 1 &&
        wbData?.items?.[0]?.centers?.[0]?.planQuantity === 45,
      'S1 明细按**集散中心**拆分（原型 P22 的交互粒度：一道菜分别送到 N 个中心，各中心单独确认）',
      `centers=${JSON.stringify((wbData?.items?.[0]?.centers ?? []).map((c) => `${c.centerName}:${c.planQuantity}`))}`,
    );
    assert(
      wbData?.deadline?.text === '09:30' &&
        wbData?.deadline?.overdue === false &&
        wbData?.deadline?.canConfirm === true,
      'S1 下发确认截止（出餐日当天 09:30）与是否已过点 —— 明日未到点，`canConfirm=true`',
      `text=${wbData?.deadline?.text} overdue=${wbData?.deadline?.overdue} canConfirm=${wbData?.deadline?.canConfirm}`,
    );
    assert(
      (wbData?.items?.[0]?.unitPriceFen ?? 0) > 0 &&
        Number.isInteger(wbData?.items?.[0]?.unitPriceFen),
      'S1 金额出参为**整数分**（unitPriceFen 取 ab_item.cost_price = 7.50 → 750）',
      `unitPriceFen=${wbData?.items?.[0]?.unitPriceFen}`,
    );
    assert(
      !!wbData?.notes?.confirmRule && !!wbData?.notes?.planFrozen,
      'S1 下发口径说明（确认规则 / 计划冻结 / 非结算依据）—— 端上直接渲染，不自己编文案',
      `keys=${Object.keys(wbData?.notes ?? {}).join(',')}`,
    );

    // 惰性生成落库：父行 + 分中心明细
    const lazyDaily = readDb(
      'SELECT id, plan_quantity, status FROM ab_supplier_item_daily WHERE supplier_id = 1 AND item_id = 1 AND produce_date = ?',
      [TMR],
    );
    const lazyDetail = readDb(
      'SELECT id, plan_quantity, status FROM ab_supplier_item_center_daily WHERE supplier_id = 1 AND item_id = 1 AND produce_date = ? AND distribution_center_id = 1',
      [TMR],
    );
    assert(
      !!lazyDaily &&
        !!lazyDetail &&
        Number(lazyDetail.plan_quantity) === 45 &&
        lazyDetail.status === 'pending',
      'S1 首次访问**惰性生成**生产计划（父行 + 分中心明细）并落库 —— 计划是给供应商的承诺数，生成即冻结，不能每次实时重算',
      `daily=${lazyDaily?.plan_quantity} detail=${lazyDetail?.plan_quantity}/${lazyDetail?.status}`,
    );

    const emptyWb = await call('GET', `/supplier/workbench?date=${FAR}`, { token: supToken });
    assert(
      emptyWb.body?.code === 0 &&
        emptyWb.body?.data?.summary?.empty === true &&
        (emptyWb.body?.data?.items ?? []).length === 0,
      'S1 远期无计划日 → `summary.empty=true` 且 items 为空（端上走空态，而不是显示一张全 0 的表格）',
      `empty=${emptyWb.body?.data?.summary?.empty} items=${(emptyWb.body?.data?.items ?? []).length}`,
    );

    // ---- C. 加工场所打包任务：闸门未就绪（原 S3 · M4-0 迁运营后台） ----
    const pk1 = await call('GET', `/admin/packing-tasks?date=${TMR}`, { token: adminToken });
    const pk1Data = pk1.body?.data;
    const pk1Center = (pk1Data?.centers ?? []).find((c) => c.centerId === 1);
    assert(
      pk1.body?.code === 0 && pk1Data?.visible === true && !!pk1Center,
      '打包任务由**运营后台**读取，一次返回**全部启用中的加工场所** —— 判据不再是「本主体名下有没有集散中心」（自营下场所属 ABox 自有，`supplier_id` 已停用，该判据已失效）',
      `visible=${pk1Data?.visible} centers=${JSON.stringify((pk1Data?.centers ?? []).map((c) => `#${c.centerId}`))}`,
    );
    assert(
      pk1Center?.ready === false && (pk1Center?.blockers ?? []).length === 4,
      '打包前置闸门：该场所当日菜品**未全部确认送达** → `ready=false`，blockers 列出欠的 4 家（此刻三味屋也还没确认）—— 未到齐就开包会包出缺菜的餐',
      `ready=${pk1Center?.ready} blockers=${JSON.stringify((pk1Center?.blockers ?? []).map((b) => b.supplierName))}`,
    );
    const allDetailsTmr = readRows(
      'SELECT supplier_id, plan_quantity FROM ab_supplier_item_center_daily WHERE produce_date = ? AND distribution_center_id = 1',
      [TMR],
    );
    assert(
      allDetailsTmr.length === 4,
      '打包任务**全量派生**（跨所有供应商）：闸门要看到所有供应商的到位情况，漏掉任何一家「已到齐」都是假象 —— 正因如此这份数据不能开给供应商（I1）',
      `rows=${allDetailsTmr.length} suppliers=${JSON.stringify(allDetailsTmr.map((r) => r.supplier_id))}`,
    );
    assert(
      (pk1Center?.routes ?? []).length === 2 &&
        (pk1Center?.routes ?? []).every((r) => r.routeNo && r.stops.length > 0),
      '打包路线派生：加工场所 1 服务楼群 1/2 → 两条路线，各带 R 编号与站点链（按楼栋 id 升序）',
      `routes=${JSON.stringify((pk1Center?.routes ?? []).map((r) => `${r.routeNo}:${r.groupName}:${r.quantity}`))}`,
    );
    assert(
      pk1Center?.summary?.batchQuantity === 45 && pk1Center?.summary?.stopCount > 0,
      '打包份数 = 该场所所服务楼群当日已售份数之和（bg1 45 + bg2 0 = 45）',
      `batch=${pk1Center?.summary?.batchQuantity} stops=${pk1Center?.summary?.stopCount}`,
    );
    assert(
      pk1Center?.distanceKm === undefined && pk1Center?.durationMin === undefined,
      '打包任务**不返回距离与单段时长**（无地图数据，原型上的 km/分钟是演示值，写进接口就是对外承诺）',
      `keys=${Object.keys(pk1Center ?? {}).join(',')}`,
    );
    assert(
      !!pk1Data?.notes?.scopeRule && !!pk1Data?.notes?.gateRule && !!pk1Data?.notes?.routeRule,
      '打包任务下发**范围口径**（跨供应商 · 不对供应商端开放）与闸门 / 路线口径说明',
      `keys=${Object.keys(pk1Data?.notes ?? {}).join(',')}`,
    );

    // ---- D. 原供应商端 S3 已下线 + 新端点的权限边界（M4-0） ----
    const pkGone = await call('GET', `/supplier/packing-tasks?date=${TMR}`, { token: supToken });
    assert(
      pkGone.body?.code === 10004,
      'S3 供应商端打包任务**已下线** → 10004（路由不存在，不是返回空壳 `visible=false`）—— 闸门含他方到货明细，不得开给供应商（I1）',
      `code=${pkGone.body?.code} msg=${pkGone.body?.message}`,
    );
    assert(
      typeof pkGone.body?.message === 'string' &&
        pkGone.body.message !== '' &&
        pkGone.body.message !== '业务异常',
      '错误码 10004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(pkGone.body?.message)}`,
    );
    const pkOp = await call('GET', `/admin/packing-tasks?date=${TMR}`, { token: supOpToken });
    assert(
      pkOp.body?.code === 0 && pkOp.body?.data?.visible === true,
      '打包任务类级白名单**含 `operator`**（打包是运营的日常作业，必须能看）',
      `code=${pkOp.body?.code}`,
    );
    const pkViewer = await call('GET', `/admin/packing-tasks?date=${TMR}`, { token: supViewToken });
    assert(
      pkViewer.body?.code === 10003,
      '打包任务**不含 `viewer`** → 10003（只读观察者仅看板 —— 与 D47–D50 刻意含 viewer 正好相反）',
      `code=${pkViewer.body?.code}`,
    );
    assert(
      typeof pkViewer.body?.message === 'string' &&
        pkViewer.body.message !== '' &&
        pkViewer.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(pkViewer.body?.message)}`,
    );
    const pkFin = await call('GET', `/admin/packing-tasks?date=${TMR}`, { token: finToken2 });
    assert(
      pkFin.body?.code === 10003,
      '打包任务**不含 `finance`** → 10003（菜单矩阵里财务没有这一页；API 放行而菜单没有 = 「能调但进不去」）',
      `code=${pkFin.body?.code}`,
    );
    assert(
      typeof pkFin.body?.message === 'string' &&
        pkFin.body.message !== '' &&
        pkFin.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(pkFin.body?.message)}`,
    );
    const pkMini = await call('GET', `/admin/packing-tasks?date=${TMR}`, { token: u.token });
    assert(
      pkMini.body?.code === 10003,
      '双主体隔离：小程序 token 打 /admin/packing-tasks → 10003（与 /admin/suppliers 同一隔离依据）',
      `code=${pkMini.body?.code}`,
    );
    assert(
      typeof pkMini.body?.message === 'string' &&
        pkMini.body.message !== '' &&
        pkMini.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(pkMini.body?.message)}`,
    );
    const pkAnon = await call('GET', `/admin/packing-tasks?date=${TMR}`);
    assert(
      pkAnon.body?.code === 10002,
      '未登录打 /admin/packing-tasks → 10002',
      `code=${pkAnon.body?.code}`,
    );
    assert(
      typeof pkAnon.body?.message === 'string' &&
        pkAnon.body.message !== '' &&
        pkAnon.body.message !== '业务异常',
      '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(pkAnon.body?.message)}`,
    );

    // ---- E. 资质闸门优先于时间闸门 ----
    writeDb("UPDATE ab_supplier SET audit_status = 'rejected' WHERE id = 1");
    const notQualified = await call('POST', '/supplier/meal/cook-confirm', {
      token: supToken,
      body: { date: TMR, items: [{ itemId: 1, distributionCenterId: 1 }] },
    });
    writeDb("UPDATE ab_supplier SET audit_status = 'approved' WHERE id = 1");
    assert(
      notQualified.body?.code === 50001,
      'S2 资质闸门：`audit_status=rejected` → 50001（**未过点也要拦** —— 先判「有没有资格」，再判「来不来得及」）',
      `code=${notQualified.body?.code} msg=${notQualified.body?.message}`,
    );

    // ---- F. S2 出餐确认（成功 + 幂等） ----
    const cf1 = await call('POST', '/supplier/meal/cook-confirm', {
      token: supToken,
      body: { date: TMR, items: [{ itemId: 1, distributionCenterId: 1 }] },
    });
    assert(
      cf1.body?.code === 0 &&
        (cf1.body?.data?.confirmed ?? []).length === 1 &&
        cf1.body?.data?.summary?.allDone === true,
      'S2 出餐确认成功（明日 = 提前确认，09:30 是 **deadline 不是 earliest**）→ 全部分中心确认后 allDone=true',
      `code=${cf1.body?.code} confirmed=${(cf1.body?.data?.confirmed ?? []).length} allDone=${cf1.body?.data?.summary?.allDone}`,
    );
    const cfDetailDb = readDb(
      'SELECT status, actual_quantity, confirmed_by, confirmed_at FROM ab_supplier_item_center_daily WHERE supplier_id = 1 AND produce_date = ? AND distribution_center_id = 1',
      [TMR],
    );
    assert(
      cfDetailDb?.status === 'confirmed' &&
        Number(cfDetailDb?.actual_quantity) === 45 &&
        Number(cfDetailDb?.confirmed_by) === supAccountId &&
        !!cfDetailDb?.confirmed_at,
      'S2 明细落库四要素（status=confirmed · actual_quantity · confirmed_by=操作账号 · confirmed_at）—— 出餐确认是**责任动作**，必须留痕',
      `status=${cfDetailDb?.status} actual=${cfDetailDb?.actual_quantity} by=${cfDetailDb?.confirmed_by} 期望by=${supAccountId}`,
    );
    const cfDailyDb = readDb(
      'SELECT status, actual_quantity, completed_at FROM ab_supplier_item_daily WHERE supplier_id = 1 AND item_id = 1 AND produce_date = ?',
      [TMR],
    );
    assert(
      cfDailyDb?.status === 'done' &&
        Number(cfDailyDb?.actual_quantity) === 45 &&
        !!cfDailyDb?.completed_at,
      'S2 父行状态由明细**派生**（全部分中心确认 → `done` + completed_at；部分 → `cooking`）—— 沿用既有三值域，不新增 partial',
      `status=${cfDailyDb?.status} actual=${cfDailyDb?.actual_quantity}`,
    );
    const cfAgain = await call('POST', '/supplier/meal/cook-confirm', {
      token: supToken,
      body: { date: TMR, items: [{ itemId: 1, distributionCenterId: 1 }] },
    });
    assert(
      cfAgain.body?.code === 0 &&
        (cfAgain.body?.data?.skipped ?? []).length === 1 &&
        (cfAgain.body?.data?.confirmed ?? []).length === 0,
      'S2 **幂等**：重复提交已确认项 → 进 skipped、不报错、不改时间戳（网络重试是常态，不该显示「失败」）',
      `skipped=${(cfAgain.body?.data?.skipped ?? []).length} confirmed=${(cfAgain.body?.data?.confirmed ?? []).length}`,
    );
    const supLogs = await call('GET', '/admin/system/logs?pageSize=100', { token: adminToken });
    assert(
      (supLogs.body?.data?.list ?? []).some((l) => l.action === '出餐确认'),
      'S2 写操作自动落操作日志（GET 的 S1 / 打包任务不打日志 —— 否则列表接口会把日志表刷爆）',
      `hit=${(supLogs.body?.data?.list ?? []).filter((l) => l.action === '出餐确认').length}`,
    );

    // ---- G. 闸门翻转：其余 3 家到位后 ready=true ----
    writeDb(
      "UPDATE ab_supplier_item_center_daily SET status = 'confirmed', actual_quantity = plan_quantity, confirmed_at = datetime('now') WHERE produce_date = ? AND distribution_center_id = 1 AND supplier_id <> 1",
      [TMR],
    );
    const pk2 = await call('GET', `/admin/packing-tasks?date=${TMR}`, { token: adminToken });
    const pk2Center = (pk2.body?.data?.centers ?? []).find((c) => c.centerId === 1);
    assert(
      pk2Center?.ready === true && (pk2Center?.blockers ?? []).length === 0,
      '打包闸门翻转：其余 3 家确认后 → `ready=true`、blockers 清空（与 §19 同款的**跨批次实时性证明**：上游一动，下游派生值立刻变）',
      `ready=${pk2Center?.ready} blockers=${(pk2Center?.blockers ?? []).length} confirmed=${pk2Center?.summary?.confirmedDishCount}/${pk2Center?.summary?.itemCount}`,
    );

    // ---- H. S2 三类错误码 ----
    const wrongCenter = await call('POST', '/supplier/meal/cook-confirm', {
      token: supToken,
      body: { date: TMR, items: [{ itemId: 1, distributionCenterId: 2 }] },
    });
    assert(
      wrongCenter.body?.code === 50011,
      'S2 集散中心不在配送范围 → 50011（否则供应商能把 A 片的份数确认到 B 片头上，B 片显示「已到齐」而实物没到）',
      `code=${wrongCenter.body?.code} msg=${wrongCenter.body?.message}`,
    );
    const noPlan = await call('POST', '/supplier/meal/cook-confirm', {
      token: supToken,
      body: { date: TMR, items: [{ itemId: 999, distributionCenterId: 1 }] },
    });
    assert(
      noPlan.body?.code === 50010,
      'S2 当日无该菜品生产计划 → 50010（不属于本供应商 / 该日无计划，都不能默默接受）',
      `code=${noPlan.body?.code}`,
    );
    assert(
      typeof noPlan.body?.message === 'string' &&
        noPlan.body.message !== '' &&
        noPlan.body.message !== '业务异常',
      '错误码 50010 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(noPlan.body?.message)}`,
    );
    const overdue = await call('POST', '/supplier/meal/cook-confirm', {
      token: supToken,
      body: { date: YST, items: [{ itemId: 1, distributionCenterId: 1 }] },
    });
    assert(
      overdue.body?.code === 50009,
      'S2 超过出餐日 09:30 → 50009 **fail-closed**（用昨日构造，与运行时刻无关；不接受「补确认」把错过的时点抹平）',
      `code=${overdue.body?.code} msg=${overdue.body?.message}`,
    );

    // ---- I. 短送留痕 ----
    writeDb(
      "UPDATE ab_supplier_item_center_daily SET status = 'pending', actual_quantity = NULL, confirmed_at = NULL, confirmed_by = NULL WHERE supplier_id = 1 AND produce_date = ? AND distribution_center_id = 1",
      [TMR],
    );
    const shortShip = await call('POST', '/supplier/meal/cook-confirm', {
      token: supToken,
      body: {
        date: TMR,
        items: [
          { itemId: 1, distributionCenterId: 1, actualQuantity: 40, remark: 'e2e 短送 5 份' },
        ],
      },
    });
    const shortDb = readDb(
      'SELECT status, plan_quantity, actual_quantity, remark FROM ab_supplier_item_center_daily WHERE supplier_id = 1 AND produce_date = ? AND distribution_center_id = 1',
      [TMR],
    );
    assert(
      shortShip.body?.code === 0 &&
        Number(shortDb?.actual_quantity) === 40 &&
        Number(shortDb?.plan_quantity) === 45 &&
        String(shortDb?.remark ?? '').includes('短送'),
      'S2 实送份数**不传 = 足额**、传了则以申报值为准（短送 40/45 与原因一并留痕）—— 对账必须看得见差额',
      `plan=${shortDb?.plan_quantity} actual=${shortDb?.actual_quantity} remark=${shortDb?.remark}`,
    );

    // ---- J. 校验顺序与入参纪律 ----
    const emptyItems = await call('POST', '/supplier/meal/cook-confirm', {
      token: supToken,
      body: { date: TMR, items: [] },
    });
    assert(
      emptyItems.body?.code === 10001,
      'S2 `items=[]` → 10001（至少一项；空数组静默成功会让「确认了」与「什么都没做」不可区分）',
      `code=${emptyItems.body?.code}`,
    );
    assert(
      typeof emptyItems.body?.message === 'string' &&
        emptyItems.body.message !== '' &&
        emptyItems.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(emptyItems.body?.message)}`,
    );
    const badDate = await call('POST', '/supplier/meal/cook-confirm', {
      token: supToken,
      body: { date: '2026/09/16', items: [{ itemId: 1, distributionCenterId: 1 }] },
    });
    assert(
      badDate.body?.code === 10001,
      'S2 日期格式非法 → 10001（服务端不猜日期）',
      `code=${badDate.body?.code}`,
    );
    assert(
      typeof badDate.body?.message === 'string' &&
        badDate.body.message !== '' &&
        badDate.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(badDate.body?.message)}`,
    );
    const withSupplierId = await call('POST', '/supplier/meal/cook-confirm', {
      token: supToken,
      body: { date: TMR, supplierId: 2, items: [{ itemId: 1, distributionCenterId: 1 }] },
    });
    assert(
      withSupplierId.body?.code === 10001,
      'S2 请求体带 `supplierId` → 10001（**主体由 token 决定**，收下这个字段就等于允许「A 供应商改 B 的计划」）',
      `code=${withSupplierId.body?.code}`,
    );
    assert(
      typeof withSupplierId.body?.message === 'string' &&
        withSupplierId.body.message !== '' &&
        withSupplierId.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(withSupplierId.body?.message)}`,
    );
  }

  // ==========================================================================
  // §21 M3-9 应付结算 S9（采购应付出单 / 付款登记 / 未出单异常 / 供应商自查）
  // ==========================================================================
  //
  // 口径：《ABox一盒自营结算口径定义v1.0.md》
  //   · 计费基数 = **实收量**（`actual_quantity`，未申报 = 计划量）→ **短送即少付**
  //   · 应付对象**只剩供应商**（`payee_type=distribution_center` 已冻结）
  //   · ⭐ 用户退款**不冲减**应付（已在 §15 D11 断言，本节不重复）
  //   · fail-closed：该菜出餐确认未完成 / 资质异常 → 不出单，进「未出单异常清单」
  //
  // ⚠️ **本节不依赖下单窗口**（与 §18/§19/§20 同纪律），夹具**全部自造**：
  //    出餐日取「今天 + 90 天」（刻意远离 §20 的 +60 天，两者互不污染），
  //    并在节首 `DELETE` 该日的生产计划与应付行 —— **保证可重复跑**。
  {
    const S9D = addDaysStr(bjToday(), 90);
    const supAId = 1; // 三味屋（种子 · 资质已核验 · canServe=true）
    const supBId = 2; // 四季鲜蔬
    const dishRows = readRows('SELECT id FROM ab_item ORDER BY id LIMIT 2');
    const dish1 = Number(dishRows[0]?.id ?? 1);
    const dish2 = Number(dishRows[1]?.id ?? dish1);

    /** 生产计划父行夹具（S9 只读父行的实收量，不读分中心明细） */
    const DAILY_INSERT =
      'INSERT INTO ab_supplier_item_daily (supplier_id, item_id, produce_date, plan_quantity, actual_quantity, unit_price, status) VALUES (?, ?, ?, ?, ?, ?, ?)';

    // 幂等清理：删掉本日出餐计划与应付行（两处都要删 —— 只删计划的话，
    // 上一次跑留下的应付行会让幂等闸门一直跳过，断言永远看不到 created）。
    // ⚠️ 应付行还要多删 S9D-1：I 段会**自造**一条「另一出餐日」的 pending 行，
    //    用来证明供应商端的待付合计**跨日期**（不删的话重跑会累加，合计断言必红）。
    writeDb('DELETE FROM ab_supplier_item_daily WHERE produce_date = ?', [S9D]);
    writeDb('DELETE FROM ab_supplier_share WHERE meal_date IN (?, ?)', [S9D, addDaysStr(S9D, -1)]);

    // ---------------------------------------------------------- A. 空日基线
    const genEmpty = await call('POST', '/admin/supplier-shares/generate', {
      token: adminToken,
      body: { date: S9D },
    });
    assert(
      genEmpty.body?.code === 0 && genEmpty.body?.data?.summary?.createdCount === 0,
      'S9 空日（无生产计划）→ 出单 0 条且不报错（「这天没有要付的」是正常状态，不该走报错分支）',
      `code=${genEmpty.body?.code} created=${genEmpty.body?.data?.summary?.createdCount}`,
    );

    // ---------------------------------------------------------- B. 夹具：三条父行，三种情形
    //  ① supA/dish1：done + 实收 96（计划 100）→ **应出单，且按 96 计**
    //  ② supB/dish1：cooking（部分中心已确认）→ **fail-closed 不出单**
    //  ③ supB/dish2：done 但实收 0 → **不出单**（没有采购事实）
    //  ⚠️ 夹具单价刻意取 ¥9.90 —— 与菜品当前成本价不同，用来证明出单取的是
    //     「出餐计划生成时**冻结**的价」，而不是出单时刻的 `ab_item.cost_price`。
    const FROZEN = '9.90';
    writeDb(DAILY_INSERT, [supAId, dish1, S9D, 100, 96, FROZEN, 'done']);
    writeDb(DAILY_INSERT, [supBId, dish1, S9D, 80, null, FROZEN, 'cooking']);
    writeDb(DAILY_INSERT, [supBId, dish2, S9D, 0, 0, FROZEN, 'done']);

    const dishCost = readDb('SELECT cost_price FROM ab_item WHERE id = ?', [dish1]);
    assert(
      Math.round(Number(dishCost?.cost_price) * 100) !== 990,
      'S9 前置：夹具单价 ¥9.90 ≠ 菜品当前成本价（否则「冻结价优先」这条断言就验证不到任何东西）',
      `cost_price=${dishCost?.cost_price}`,
    );

    // ---------------------------------------------------------- C. 出单
    const gen1 = await call('POST', '/admin/supplier-shares/generate', {
      token: adminToken,
      body: { date: S9D },
    });
    const gen1D = gen1.body?.data;
    const createdA = (gen1D?.created ?? []).find(
      (r) => r.supplierId === supAId && r.itemId === dish1,
    );
    assert(
      gen1.body?.code === 0 && gen1D?.summary?.createdCount === 1 && !!createdA,
      'S9 出单：3 条生产计划里**只有 1 条可出**（另两条分别因「未确认完成」「实收 0」被拦）',
      `created=${gen1D?.summary?.createdCount} exceptions=${gen1D?.summary?.exceptionCount}`,
    );
    assert(
      createdA?.quantity === 96 && createdA?.planQuantity === 100 && createdA?.amountFen === 95040,
      '⭐ 计费基数 = **实收量**（96 份 × ¥9.90 = ¥950.40），**不是计划量**（100 份）—— 自营采购是「交多少付多少」，短送自动少付，无需人工对账',
      `qty=${createdA?.quantity} plan=${createdA?.planQuantity} amountFen=${createdA?.amountFen}`,
    );
    assert(
      createdA?.unitPriceFen === 990,
      '单价取**出餐计划生成时冻结的快照**（夹具 ¥9.90 ≠ 菜品当前成本价）—— 否则会出现「T 日按旧价交货、结算按新价付」，供应商对账必然拒绝',
      `unitPriceFen=${createdA?.unitPriceFen} cost=${dishCost?.cost_price}`,
    );
    assert(
      !!createdA?.id,
      'S9 出单出参回填 `id` —— 运营拿到 created 要能**直接对某条登记付款**，只给单号等于让人再去列表里搜一遍',
      `id=${createdA?.id} shareNo=${createdA?.shareNo}`,
    );

    const shareRow = readDb(
      'SELECT payee_type, type, channel, status, quantity, unit_price, amount FROM ab_supplier_share WHERE share_no = ?',
      [createdA?.shareNo],
    );
    assert(
      shareRow?.payee_type === 'supplier' &&
        shareRow?.type === 'normal' &&
        shareRow?.channel === 'manual' &&
        shareRow?.status === 'pending',
      'S9 落库口径：`payee_type=supplier`（distribution_center 已冻结）· `type=normal` · `channel=manual`（人工对公转账，**不接支付通道**）· `status=pending`',
      JSON.stringify(shareRow),
    );

    // ---------------------------------------------------------- D. 幂等
    const gen2 = await call('POST', '/admin/supplier-shares/generate', {
      token: adminToken,
      body: { date: S9D },
    });
    assert(
      gen2.body?.code === 0 &&
        gen2.body?.data?.summary?.createdCount === 0 &&
        gen2.body?.data?.summary?.skippedCount === 1,
      'S9 幂等：同一（供应商 · 菜品 · 出餐日）重跑 → 新增 0 / 跳过 1（运营补跑不会重复出单，财务不会付两遍）',
      `created=${gen2.body?.data?.summary?.createdCount} skipped=${gen2.body?.data?.summary?.skippedCount}`,
    );

    // ---------------------------------------------------------- E. 未出单异常清单
    const exc = await call('GET', `/admin/supplier-shares/exceptions?date=${S9D}`, {
      token: adminToken,
    });
    const excList = exc.body?.data?.list ?? [];
    assert(
      exc.body?.code === 0 &&
        excList.some(
          (e) => e.reason === 'incomplete' && e.supplierId === supBId && e.itemId === dish1,
        ) &&
        excList.some(
          (e) => e.reason === 'zero_quantity' && e.supplierId === supBId && e.itemId === dish2,
        ),
      'S9 未出单异常清单逐条给出**原因**（未确认完成 / 实收 0）—— 运营点完按钮最想知道的是「哪些单没出来、为什么」',
      `count=${excList.length} reasons=${JSON.stringify(excList.map((e) => `${e.supplierId}:${e.reason}`))}`,
    );
    assert(
      excList.every((e) => !!e.reasonText) && !!exc.body?.data?.summary?.byReason,
      'S9 异常项带**人话说明**（reasonText）+ 按原因计数（byReason）—— 只给 `incomplete` 这种机器码，运营没法处理',
      `byReason=${JSON.stringify(exc.body?.data?.summary?.byReason)}`,
    );
    assert(
      !excList.some((e) => e.supplierId === supAId),
      'S9 异常清单**过滤掉已出单的行** —— 「先 fail-closed → 补确认 → 重跑出单」是**正常路径**，残留会让运营反复做无用功',
      `containsA=${excList.some((e) => e.supplierId === supAId)}`,
    );
    assert(
      !excList.some((e) => e.reason === 'license_invalid'),
      'S9 资质正常的供应商不进异常清单（三味屋/四季鲜蔬种子已核验通过）—— 闸门只在真异常时才拦',
      `reasons=${JSON.stringify([...new Set(excList.map((e) => e.reason))])}`,
    );

    // ---------------------------------------------------------- F. 资质闸门 + 补齐后重跑
    const supBAuditBefore = readDb('SELECT audit_status FROM ab_supplier WHERE id = ?', [supBId]);
    writeDb("UPDATE ab_supplier SET audit_status = 'pending' WHERE id = ?", [supBId]);
    // 把 supB/dish1 补成「已确认完成 · 实收 80」→ 若非资质问题，它本该能出单
    writeDb(
      "UPDATE ab_supplier_item_daily SET status = 'done', actual_quantity = 80 WHERE supplier_id = ? AND item_id = ? AND produce_date = ?",
      [supBId, dish1, S9D],
    );
    const excLic = await call('GET', `/admin/supplier-shares/exceptions?date=${S9D}`, {
      token: adminToken,
    });
    assert(
      (excLic.body?.data?.list ?? []).some(
        (e) => e.reason === 'license_invalid' && e.supplierId === supBId && e.itemId === dish1,
      ),
      'S9 资质闸门：供应商资质未通过核验 → **不出单**（资质未核验期间的供货不进结算，与 S2 的 50001 同判据）',
      `reasons=${JSON.stringify((excLic.body?.data?.list ?? []).map((e) => `${e.supplierId}:${e.reason}`))}`,
    );

    // 恢复资质 → 补齐的输入已就位 → 重跑应能补出（fail-closed 是「等一等」不是「永久拒绝」）
    writeDb('UPDATE ab_supplier SET audit_status = ? WHERE id = ?', [
      supBAuditBefore?.audit_status ?? 'approved',
      supBId,
    ]);
    const gen3 = await call('POST', '/admin/supplier-shares/generate', {
      token: adminToken,
      body: { date: S9D },
    });
    const createdB = (gen3.body?.data?.created ?? []).find((r) => r.supplierId === supBId);
    assert(
      gen3.body?.code === 0 && createdB?.quantity === 80 && createdB?.amountFen === 79200,
      'S9 补齐后重跑**能补出**先前被拦的单（80 份 × ¥9.90 = ¥792.00）—— fail-closed 的出路是「补输入再跑」，不是人工绕过',
      `created=${JSON.stringify((gen3.body?.data?.created ?? []).map((r) => `${r.supplierId}:${r.quantity}`))}`,
    );

    // ---------------------------------------------------------- G. 付款登记
    const badIdPay = await call('POST', '/admin/supplier-shares/99999999/payment', {
      token: adminToken,
      body: { paymentVoucherNo: 'E2E-BAD-0001' },
    });
    assert(
      badIdPay.body?.code === 50012,
      'S9 付款登记：应付单不存在 → 50012（不存在的单不能「付」）',
      `code=${badIdPay.body?.code}`,
    );
    assert(
      typeof badIdPay.body?.message === 'string' &&
        badIdPay.body.message !== '' &&
        badIdPay.body.message !== '业务异常',
      '错误码 50012 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(badIdPay.body?.message)}`,
    );
    const noVoucher = await call('POST', `/admin/supplier-shares/${createdA?.id}/payment`, {
      token: adminToken,
      body: {},
    });
    assert(
      noVoucher.body?.code === 10001,
      'S9 付款登记**缺银行回单号** → 10001（入参层就拦 —— 回单号是「这笔钱确实付了」的唯一凭证）',
      `code=${noVoucher.body?.code}`,
    );
    assert(
      typeof noVoucher.body?.message === 'string' &&
        noVoucher.body.message !== '' &&
        noVoucher.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(noVoucher.body?.message)}`,
    );

    const voucher = `E2E${stamp}-V1`;
    const pay1 = await call('POST', `/admin/supplier-shares/${createdA?.id}/payment`, {
      token: adminToken,
      body: { paymentVoucherNo: voucher, invoiceNo: `INV${stamp}` },
    });
    assert(
      pay1.body?.code === 0 &&
        pay1.body?.data?.status === 'success' &&
        pay1.body?.data?.paymentVoucherNo === voucher &&
        !!pay1.body?.data?.paidAt,
      'S9 付款登记成功 → `status=success` + 回单号/发票号/付款时刻写实（C10：系统**只记账**，不发起任何通道付款）',
      `status=${pay1.body?.data?.status} voucher=${pay1.body?.data?.paymentVoucherNo} paidAt=${pay1.body?.data?.paidAt}`,
    );
    assert(
      pay1.body?.data?.canRegisterPayment === false && !!pay1.body?.data?.blockReason,
      'S9 已付款的行下发 `canRegisterPayment=false` + `blockReason`（按钮口径唯一在服务端，端上不自算）',
      `blockReason=${pay1.body?.data?.blockReason}`,
    );

    const payAgain = await call('POST', `/admin/supplier-shares/${createdA?.id}/payment`, {
      token: adminToken,
      body: { paymentVoucherNo: 'E2E-SECOND' },
    });
    assert(
      payAgain.body?.code === 50012,
      'S9 已付款再登记 → 50012（重复登记就是**重复出款**，钱转出去追不回来 —— fail-closed）',
      `code=${payAgain.body?.code} msg=${String(payAgain.body?.message ?? '').slice(0, 40)}…`,
    );

    const dupVoucher = await call('POST', `/admin/supplier-shares/${createdB?.id}/payment`, {
      token: adminToken,
      body: { paymentVoucherNo: voucher },
    });
    assert(
      dupVoucher.body?.code === 10001,
      'S9 同一银行回单号用于两笔应付 → 10001（一个回单只能对应一笔付款，否则两笔支出挂同一凭证，对账时分不清哪笔真付了）',
      `code=${dupVoucher.body?.code}`,
    );
    assert(
      typeof dupVoucher.body?.message === 'string' &&
        dupVoucher.body.message !== '' &&
        dupVoucher.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(dupVoucher.body?.message)}`,
    );

    // ---------------------------------------------------------- H. 列表 / 汇总
    const s9List = await call('GET', `/admin/supplier-shares?date=${S9D}&pageSize=100`, {
      token: adminToken,
    });
    const s9Rows = s9List.body?.data?.list ?? [];
    const s9Sum = s9List.body?.data?.summary ?? {};
    assert(
      s9List.body?.code === 0 && s9Rows.length === 2,
      'S9 列表按出餐日过滤（2 条：三味屋 96 份 + 四季鲜蔬 80 份 —— 实收 0 的那条不出单）',
      `rows=${s9Rows.length} total=${s9List.body?.data?.total}`,
    );
    assert(
      s9Sum.amountFen === 174240 &&
        s9Sum.pendingAmountFen === 79200 &&
        s9Sum.paidAmountFen === 95040 &&
        s9Sum.pendingCount === 1 &&
        s9Sum.paidCount === 1,
      'S9 汇总按**同一过滤条件的全量**统计并按状态拆分（合计 ¥1,742.40 = 待付 ¥792.00 + 已付 ¥950.40）—— 否则页面会把「本页合计」当成「全部合计」',
      `all=${s9Sum.amountFen} pending=${s9Sum.pendingAmountFen} paid=${s9Sum.paidAmountFen}`,
    );
    assert(
      s9Rows.every(
        (r) =>
          Number.isInteger(r.amountFen) &&
          Number.isInteger(r.unitPriceFen) &&
          r.amountFen > 0 &&
          r.totalAmountFen === undefined &&
          r.platformGrossProfitFen === undefined,
      ),
      'S9 金额一律**整数分**（`Fen` 结尾），且**不含**售价/佣金/毛利字段 —— 应付单只有采购口径（不变量 I1 在**数据结构层面**成立，不靠前端隐藏）',
      `sample=${JSON.stringify({ qty: s9Rows[0]?.quantity, unitPriceFen: s9Rows[0]?.unitPriceFen, amountFen: s9Rows[0]?.amountFen })}`,
    );
    assert(
      Array.isArray(s9List.body?.data?.statusOptions) &&
        s9List.body?.data?.statusOptions?.length === 4,
      'S9 状态枚举由服务端下发（端上不维护第二份文案，避免漂移）',
      `options=${JSON.stringify(s9List.body?.data?.statusOptions)}`,
    );

    const kwHit = await call(
      'GET',
      `/admin/supplier-shares?keyword=${encodeURIComponent(voucher)}`,
      { token: adminToken },
    );
    assert(
      kwHit.body?.code === 0 &&
        (kwHit.body?.data?.list ?? []).length === 1 &&
        kwHit.body?.data?.list?.[0]?.paymentVoucherNo === voucher,
      'S9 关键词命中**银行回单号**（财务对账最常用的入口：拿着回单找单子）',
      `rows=${(kwHit.body?.data?.list ?? []).length}`,
    );

    const s9All = await call('GET', '/admin/supplier-shares?pageSize=100', { token: adminToken });
    assert(
      (s9All.body?.data?.list ?? []).every((r) => r.payeeType === 'supplier'),
      'S9 `payee_type=distribution_center` 已**冻结**：历史行仍可读（§18 直插过一条集散中心应付），但不出现在供应商列表里 —— 自营下加工场所属 ABox，付场地费给自己没有财务意义',
      `types=${JSON.stringify([...new Set((s9All.body?.data?.list ?? []).map((r) => r.payeeType))])}`,
    );

    // ---------------------------------------------------------- I. 供应商端自查（P25）
    const supS9 = await adminLogin('sanweiwu', 'supplier123');
    const self = await call('GET', `/supplier/settlement?date=${S9D}`, { token: supS9.token });
    const selfD = self.body?.data;
    assert(
      self.body?.code === 0 &&
        (selfD?.list ?? []).length === 1 &&
        selfD?.list?.[0]?.quantity === 96 &&
        selfD?.supplier?.id === supAId,
      'S9 供应商自查只看得到**自己的**行（三味屋 96 份）—— 数据范围由 token 内的 `supplierId` 收窄，请求体不收该字段',
      `rows=${(selfD?.list ?? []).length} supplierId=${selfD?.supplier?.id}`,
    );
    const FORBIDDEN_KEYS = [
      'totalAmountFen',
      'payAmountFen',
      'commissionFen',
      'commissionRate',
      'grossProfitFen',
      'platformGrossProfitFen',
      'siteFeeFen',
      'packingLaborFeeFen',
      'deliveryFeeFen',
      'salePriceFen',
      'costTotalFen',
    ];
    const selfKeys = JSON.stringify(Object.keys(selfD?.list?.[0] ?? {}));
    const leaked = FORBIDDEN_KEYS.filter((k) => selfKeys.includes(k));
    assert(
      leaked.length === 0,
      '⭐ 不变量 I1：供应商端出参**不含**终端售价 ¥25.80 / 佣金 / 毛利 / 成本项 —— B2B 采购关系下供应商只该知道「我的协商价 × 我的交付量」；让人看见整条利润结构，下一轮谈价就没有筹码了',
      `keys=${selfKeys} leaked=${JSON.stringify(leaked)}`,
    );
    // ⭐ 跨日期待付合计：**自造**一条不同出餐日的 pending 行（¥50.00）做增量对照。
    //    刻意不写死金额 —— 本节的数一旦写死，就会被别的章节的夹具变动连带撞红；
    //    也刻意不依赖别处留下的数据（§21 的纪律是「夹具全部自造」）。
    //    同日那条 ¥950.40 已付款 → 当日待付 = 0，而跨日期合计必须 +¥50.00：
    //    两个数**不相等**才证明「合计没有被日期过滤」。
    const CROSS_DAY = addDaysStr(S9D, -1);
    writeDb(
      "INSERT INTO ab_supplier_share (share_no, share_date, meal_date, payee_type, payee_id, item_id, quantity, unit_price, amount, type, channel, status) VALUES (?, ?, ?, 'supplier', ?, ?, 10, '5.00', '50.00', 'normal', 'manual', 'pending')",
      [`E2ESK${stamp}CROSS`, CROSS_DAY, CROSS_DAY, supAId, dish1],
    );
    const dbPending = readDb(
      "SELECT COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS cnt FROM ab_supplier_share WHERE payee_type = 'supplier' AND type = 'normal' AND payee_id = ? AND status = 'pending'",
      [supAId],
    );
    const selfSum = (await call('GET', `/supplier/settlement?date=${S9D}`, { token: supS9.token }))
      .body?.data?.summary;
    assert(
      selfD?.summary?.empty === false &&
        selfSum?.pendingTotalAmountFen === (selfD?.summary?.pendingTotalAmountFen ?? 0) + 5000 &&
        selfSum?.pendingTotalRowCount === (selfD?.summary?.pendingTotalRowCount ?? 0) + 1 &&
        selfSum?.pendingTotalAmountFen === Math.round(Number(dbPending?.amount ?? 0) * 100) &&
        selfSum?.pendingTotalRowCount === Number(dbPending?.cnt ?? 0) &&
        selfSum?.pendingAmountFen === 0,
      'S9 汇总给出**跨日期的待付合计**：补一条「另一出餐日」的待付行后合计 +¥50.00，而当日待付仍为 0 —— 供应商真正关心的是「平台还欠我多少」，不是「某一天多少钱」（写死金额的断言会被别处夹具牵连，故此处以**增量 + 库内对照**双口径验证）',
      `before=${selfD?.summary?.pendingTotalAmountFen} after=${selfSum?.pendingTotalAmountFen} 当日=${selfSum?.pendingAmountFen} 库内=${Math.round(Number(dbPending?.amount ?? 0) * 100)}(${dbPending?.cnt}行)`,
    );
    const selfOther = await call('GET', `/supplier/settlement?date=${addDaysStr(S9D, 1)}`, {
      token: supS9.token,
    });
    assert(
      selfOther.body?.code === 0 && selfOther.body?.data?.summary?.empty === true,
      'S9 无单日 → `empty=true` + 空列表（HTTP 200）—— 「今天还没出单」是正常状态（应付 T+1 凌晨才出），端上给空态说明而非报错',
      `empty=${selfOther.body?.data?.summary?.empty}`,
    );

    // ---------------------------------------------------------- J. 主体隔离 + 两级权限
    const guestS9 = await userLogin(`e2e_s9_${stamp}`);
    const centOnShares = await call('GET', '/admin/supplier-shares', { token: guestS9.token });
    assert(
      centOnShares.body?.code === 10003,
      '双主体隔离：小程序 token 打 /admin/supplier-shares → 10003（C 端与后台 id 各自自增，不隔离即静默越权）',
      `code=${centOnShares.body?.code}`,
    );
    assert(
      typeof centOnShares.body?.message === 'string' &&
        centOnShares.body.message !== '' &&
        centOnShares.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(centOnShares.body?.message)}`,
    );
    const supOnShares = await call('GET', '/admin/supplier-shares', { token: supS9.token });
    assert(
      supOnShares.body?.code === 10003,
      '双主体隔离：供应商 token 打 /admin/* → 10003（后台与供应商是两套账号体系）',
      `code=${supOnShares.body?.code}`,
    );
    assert(
      typeof supOnShares.body?.message === 'string' &&
        supOnShares.body.message !== '' &&
        supOnShares.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(supOnShares.body?.message)}`,
    );
    const adminOnSelf = await call('GET', `/supplier/settlement?date=${S9D}`, {
      token: adminToken,
    });
    assert(
      adminOnSelf.body?.code === 10003,
      '双主体隔离：运营 token 打 /supplier/settlement → 10003（供应商端点只对 role=supplier 开放）',
      `code=${adminOnSelf.body?.code}`,
    );
    assert(
      typeof adminOnSelf.body?.message === 'string' &&
        adminOnSelf.body.message !== '' &&
        adminOnSelf.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(adminOnSelf.body?.message)}`,
    );

    const s9OpUser = `e2e_s9op_${stamp}`;
    const s9ViewUser = `e2e_s9view_${stamp}`;
    await call('POST', '/admin/system/accounts', {
      token: adminToken,
      body: { username: s9OpUser, password: PWD, role: 'operator', realName: 'e2e 应付运营' },
    });
    await call('POST', '/admin/system/accounts', {
      token: adminToken,
      body: { username: s9ViewUser, password: PWD, role: 'viewer', realName: 'e2e 应付只读' },
    });
    const s9OpToken = (await adminLogin(s9OpUser, PWD)).token;
    const s9ViewToken = (await adminLogin(s9ViewUser, PWD)).token;
    const s9FinToken = (await adminLogin('finance', 'finance123')).token;

    const opReadShares = await call('GET', `/admin/supplier-shares?date=${S9D}`, {
      token: s9OpToken,
    });
    assert(
      opReadShares.body?.code === 0,
      '两级白名单：`operator` 能**读**应付单（运营要跟进「为什么没出单」，菜单不该是「看得见点不开」）',
      `code=${opReadShares.body?.code} rows=${(opReadShares.body?.data?.list ?? []).length}`,
    );
    const opGenShares = await call('POST', '/admin/supplier-shares/generate', {
      token: s9OpToken,
      body: { date: S9D },
    });
    assert(
      opGenShares.body?.code === 10003,
      '两级白名单：`operator` **不能出单** → 10003（决定「欠供应商多少」是资金动作，方法级收窄到 admin/finance）',
      `code=${opGenShares.body?.code}`,
    );
    assert(
      typeof opGenShares.body?.message === 'string' &&
        opGenShares.body.message !== '' &&
        opGenShares.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(opGenShares.body?.message)}`,
    );
    const opPayShares = await call('POST', `/admin/supplier-shares/${createdB?.id}/payment`, {
      token: s9OpToken,
      body: { paymentVoucherNo: 'E2E-NOPE-0001' },
    });
    assert(
      opPayShares.body?.code === 10003,
      '两级白名单：`operator` **不能登记付款** → 10003（决定「钱付了没有」同样是资金动作）',
      `code=${opPayShares.body?.code}`,
    );
    assert(
      typeof opPayShares.body?.message === 'string' &&
        opPayShares.body.message !== '' &&
        opPayShares.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(opPayShares.body?.message)}`,
    );
    const viewReadShares = await call('GET', '/admin/supplier-shares', { token: s9ViewToken });
    assert(
      viewReadShares.body?.code === 10003,
      '权限：`viewer`（只读观察者）两级都进不来 → 10003',
      `code=${viewReadShares.body?.code}`,
    );
    assert(
      typeof viewReadShares.body?.message === 'string' &&
        viewReadShares.body.message !== '' &&
        viewReadShares.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(viewReadShares.body?.message)}`,
    );
    const finGenShares = await call('POST', '/admin/supplier-shares/generate', {
      token: s9FinToken,
      body: { date: S9D },
    });
    assert(
      finGenShares.body?.code === 0 && finGenShares.body?.data?.summary?.createdCount === 0,
      '权限：`finance` 有出单权限（拿到业务层结果 created=0 而非 10003）—— 此时该出的都已出，幂等闸门返回 0',
      `code=${finGenShares.body?.code} created=${finGenShares.body?.data?.summary?.createdCount}`,
    );

    // ---------------------------------------------------------- K. 入参纪律
    const s9BadDate = await call('POST', '/admin/supplier-shares/generate', {
      token: adminToken,
      body: { date: '2026/09/16' },
    });
    assert(
      s9BadDate.body?.code === 10001,
      'S9 日期格式非法 → 10001（服务端不猜日期）',
      `code=${s9BadDate.body?.code}`,
    );
    assert(
      typeof s9BadDate.body?.message === 'string' &&
        s9BadDate.body.message !== '' &&
        s9BadDate.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(s9BadDate.body?.message)}`,
    );
    const s9NoDate = await call('GET', '/admin/supplier-shares/exceptions', { token: adminToken });
    assert(
      s9NoDate.body?.code === 10001,
      'S9 异常清单 **date 必填** → 10001（不给日期等于问「历史上所有没出单的原因」，那不是一份可执行的清单）',
      `code=${s9NoDate.body?.code}`,
    );
    assert(
      typeof s9NoDate.body?.message === 'string' &&
        s9NoDate.body.message !== '' &&
        s9NoDate.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(s9NoDate.body?.message)}`,
    );
    const s9BadStatus = await call('GET', '/admin/supplier-shares?status=paid', {
      token: adminToken,
    });
    assert(
      s9BadStatus.body?.code === 10001,
      'S9 状态过滤值域收口 → 10001（`paid` 不是本表状态；用错值静默返回空列表会让人以为「今天没单」）',
      `code=${s9BadStatus.body?.code}`,
    );
    assert(
      typeof s9BadStatus.body?.message === 'string' &&
        s9BadStatus.body.message !== '' &&
        s9BadStatus.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(s9BadStatus.body?.message)}`,
    );
  }

  // ==========================================================================
  // §22 M3-10 系统配置 D57–D58（后台 P36）
  // ==========================================================================
  //
  // 口径唯一真相：`apps/api-server/src/modules/admin/config/config.specs.ts`
  //   · D57 读：分组下发 + 值归一（percent 出参为**百分数**）+ **如实标注「未接线」**
  //   · D58 写：白名单 · 整批原子 · **写完同步刷新配置缓存**
  //
  // ⚠️ 本节不依赖下单窗口（同 §18–§21 纪律）。
  // ⚠️ 配置是**全局**的：本节写入的每一项都在节末**还原为原值** ——
  //    否则「把费率改成 8.5」这类副作用会留给下一次重跑。
  {
    log('\n§22 M3-10 系统配置 D57–D58');

    /**
     * ⭐ 2026-11-11：基数不再是常量 8 / 38。`config.specs.ts` 是**唯一真相**，
     *    新增 `catalog` / `compliance` 两组后写死的期望值就会让本脚本假红（verify 5/6）。
     *    ⇒ 改为按声明符号切段、数形态；解析器取空即红，不会恒绿。
     */
    const CONFIG_SPECS_SRC57 = join(
      ROOT,
      'apps/api-server/src/modules/admin/config/config.specs.ts',
    );
    const specSrc57 = readFileSync(CONFIG_SPECS_SRC57, 'utf8');
    const iG57 = specSrc57.indexOf('export const CONFIG_GROUPS');
    const iS57 = specSrc57.indexOf('export const CONFIG_SPECS');
    const iM57 = specSrc57.indexOf('export const CONFIG_SPEC_MAP');
    const groupsBlock57 = iG57 >= 0 && iS57 > iG57 ? specSrc57.slice(iG57, iS57) : '';
    const specsBlock57 = iS57 >= 0 && iM57 > iS57 ? specSrc57.slice(iS57, iM57) : '';
    const countIn57 = (src, re) => [...src.matchAll(re)].length;
    const G_RE57 = /^\s*group:\s*'/gm;
    const K_RE57 = /^\s*key:\s*'/gm;
    const expectedGroups57 = countIn57(groupsBlock57, G_RE57);
    const expectedItems57 = countIn57(specsBlock57, K_RE57);
    // 自证（必报）：真实源码必须能数出「组数 > 0 且 项数 > 组数」，取空/切段错即红
    assert(
      expectedGroups57 > 0 && expectedItems57 > expectedGroups57,
      'D57 基数解析器自证·必报样本：CONFIG_GROUPS / CONFIG_SPECS 两段都要取到内容（防恒绿）',
      `groups=${expectedGroups57} items=${expectedItems57}`,
    );
    // 自证（必不报）：抽掉 group 字面量后计数必须归零，证明解析器真在读源码而非返回常量
    assert(
      countIn57(groupsBlock57.replace(/group:\s*'/g, "groupRemoved: '"), G_RE57) === 0,
      'D57 基数解析器自证·必不报样本：扰动后计数必须归零',
      `after=${countIn57(groupsBlock57.replace(/group:\s*'/g, "groupRemoved: '"), G_RE57)}`,
    );

    const cfgList = await call('GET', '/admin/system/configs', { token: adminToken });
    const d57 = cfgList.body?.data;
    const flatItems = (d57?.groups ?? []).flatMap((g) => g.items ?? []);
    const cfg = Object.fromEntries(flatItems.map((i) => [i.key, i]));

    assert(
      cfgList.body?.code === 0 && (d57?.groups ?? []).length === expectedGroups57,
      'D57 按**分组**下发，且组数与 `config.specs.ts` 的 `CONFIG_GROUPS` 同基数（源码是唯一真相；新增 `catalog` / `compliance` 等组时本断言自动跟随，不再写死 8 组）—— 分组的业务语义仍在源码里逐条给出：套餐与价格 / 团长佣金 / 履约成本 / 交易规则 / 楼宇与楼群 / 业务时刻 / 客服入口 / 口径记录与遗留 / 商品目录 / 合规公示',
      `code=${cfgList.body?.code} groups=${d57?.groups?.length} expected=${expectedGroups57}`,
    );
    assert(
      flatItems.length === d57?.meta?.wiringSummary?.total &&
        flatItems.length === expectedItems57,
      'D57 出参**自洽**：明细条数 = 汇总总数 = `CONFIG_SPECS` 项数（三处同源；写死 38 项会在新增配置项后假红，故改为从源码解析）',
      `items=${flatItems.length} total=${d57?.meta?.wiringSummary?.total} expected=${expectedItems57}`,
    );

    // ---------------------------------------------------------- A. 「未接线」如实标注
    const unwired = flatItems.filter((i) => i.wiring === 'unwired');
    const policyItems = flatItems.filter((i) => i.wiring === 'policy');
    assert(
      unwired.length === 5 && unwired.every((i) => i.editable === false && !!i.unwiredReason),
      '⭐ 5 项「配了但代码从不读取」的键**如实标注未接线**且不可写 —— 让运营改一个不生效的值，比不给他改更糟（另 5 项时刻类配置已接线，见下条）。5 项 = `supplier.settle_cycle` / `distribution_center.default_count` / `distribution_center.rice_fee` / `distribution_center.pack_fee`（口径已表驱动）+ `building.suspend_reason_min_length`（字数下限由 DTO `@MinLength(10)` 编译期固定，要可配就得自造第二份运行时校验）',
      `unwired=${unwired.length} 缺原因=${unwired.filter((i) => !i.unwiredReason).length}`,
    );
    assert(
      policyItems.length === 2 && policyItems.every((i) => i.editable === false),
      'D57 两项**策略标识**（`negotiated` / `residual`）标为不可写 —— 它们记录的是策略名，塞个金额进去就把口径记录污染了',
      `policy=${policyItems.length}（${policyItems.map((i) => i.key).join(', ')}）`,
    );

    // ---------------------------------------------------------- A2. ⭐ 缺陷 #49：# 时刻配置真的接线了
    const timelineGroup = (d57?.groups ?? []).find((g) => g.group === 'timeline');
    const timelineItems = timelineGroup?.items ?? [];
    assert(
      timelineItems.length === 5 &&
        timelineItems.every((i) => i.wiring === 'live' && i.editable === true),
      '⭐ **#49 已接线**：5 个时刻类配置（开团 / 截单 / 送达 / 自动确认 / 佣金结算）由「未接线」升为 `live` 且可写 —— 它们现在真的驱动下单窗口与跑批时刻，而不是只作口径记录',
      `timeline=${timelineItems.length} live=${timelineItems.filter((i) => i.wiring === 'live').length} 可写=${timelineItems.filter((i) => i.editable).length}`,
    );
    assert(
      timelineItems.every((i) => !!i.consumedBy && i.consumedBy.includes('currentTimeline')),
      '⭐ 接线键的 `consumedBy` 必须指向**生效值的唯一读法** `currentTimeline()`（写 `DEFAULT_TIMELINE` 就是把「出厂值」当「正在生效的值」，等于再造一层漂移）',
      `未指向 currentTimeline=${
        timelineItems
          .filter((i) => !i.consumedBy?.includes('currentTimeline'))
          .map((i) => i.key)
          .join(',') || '无'
      }`,
    );

    // ⭐⭐ 端到端证据：写新时刻 → **跑批时刻必须跟着变**。
    //    这是「真接线」与「只是把 wiring 标成 live」的分水岭 ——
    //    若只在启动时读一次配置，这里会读到旧的 `0 0 0 * * *`。
    const tlWrite = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'set_meal.cutoff_time', value: '23:30' }] },
    });
    const schedAfterTl = await call('GET', '/admin/schedule', { token: adminToken });
    const cutoffRow23 = (schedAfterTl.body?.data?.list ?? []).find((t) => t.task === 'cutoff');
    assert(
      tlWrite.body?.code === 0 &&
        cutoffRow23?.effectiveAt === '23:30' &&
        cutoffRow23?.registeredCron === '0 30 23 * * *',
      '⭐⭐ 时刻配置**真的驱动了跑批时刻**（端到端）：改 `set_meal.cutoff_time=23:30` → `GET /admin/schedule` 的 `effectiveAt` 与**实际注册的 cron** 同步变为 `0 30 23 * * *`（热重载，无需重启）',
      `code=${tlWrite.body?.code} effectiveAt=${cutoffRow23?.effectiveAt} registeredCron=${cutoffRow23?.registeredCron}`,
    );
    // ⭐⭐ 截单时刻一旦**不跨午夜**，跑批就落在 **T-1 日** —— 目标日期必须随之变成「次日」。
    //    写死 `today` 的后果是**静默锁错日期**（锁的是 T-1 的订单，而 T-1 的团早已截完），
    //    表现为「跑批成功、但当天订单一张都没锁」，没有任何报错。
    assert(
      cutoffRow23?.dateKind === 'tomorrow',
      '⭐⭐ 截单时刻不跨午夜（`23:30`）时，`dateKind` 自动变为 **`tomorrow`** —— 目标日期**由时间轴派生**而非写死（写死 `today` 会让「把截单改到 23:30」变成静默锁错日期）',
      `dateKind=${cutoffRow23?.dateKind} label=${cutoffRow23?.dateKindLabel}`,
    );

    // ⭐⭐ 跨键自洽性：开团必须早于截单 —— 逐项合法但**组合起来是空窗口**
    const badPair = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'set_meal.publish_time', value: '23:50' }] },
    });
    assert(
      badPair.body?.code === 10001 &&
        (badPair.body?.data?.fields ?? []).some((f) => String(f).includes('早于截单')),
      '⭐⭐ **跨键矛盾被拦下**：把开团配到 `23:50`（晚于当时的截单 `23:30`）→ `10001` 且点名「开团必须早于截单」—— 逐项校验全过、系统照跑、**没有任何报错**才是这类配置的真危险（下单窗口成了空区间，谁都下不了单）',
      `code=${badPair.body?.code} fields=${JSON.stringify(badPair.body?.data?.fields ?? [])}`,
    );
    assert(
      typeof badPair.body?.message === 'string' &&
        badPair.body.message !== '' &&
        badPair.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(badPair.body?.message)}`,
    );

    // ⭐⭐ `24:00` 是合法截单时刻（= T 日 0 点）：模型必须能表达它
    const tlBack = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'set_meal.cutoff_time', value: '24:00' }] },
    });
    const schedBack = await call('GET', '/admin/schedule', { token: adminToken });
    const cutoffRow24 = (schedBack.body?.data?.list ?? []).find((t) => t.task === 'cutoff');
    assert(
      tlBack.body?.code === 0 &&
        cutoffRow24?.effectiveAt === '24:00' &&
        cutoffRow24?.registeredCron === '0 0 0 * * *' &&
        cutoffRow24?.dateKind === 'today',
      '⭐⭐ 截单时刻**接受 `24:00`**（= 次日 0 点）并折算为 cron `0 0 0 * * *`、`dateKind` 回到 `today`，展示仍原样写 `24:00`（**不折算成 00:00** —— 折算会让人以为截单在当天早上）。早期模型表达不了 24:00，种子只能写 `23:59` 近似值，1 分钟偏差就此固化（#49 的成因）',
      `code=${tlBack.body?.code} effectiveAt=${cutoffRow24?.effectiveAt} cron=${cutoffRow24?.registeredCron} dateKind=${cutoffRow24?.dateKind}`,
    );

    // ---------------------------------------------------------- B. 值归一
    assert(
      cfg['commission.rate.trainee']?.value === '8' && cfg['commission.rate.chief']?.value === '12',
      '⭐ 佣金费率**出参为百分数**（`8` / `12`，库内是 `0.0800` / `0.1200`）—— 端上若拿到 0.08 让人填，极易填成 8（= 800%）',
      `trainee=${cfg['commission.rate.trainee']?.value} chief=${cfg['commission.rate.chief']?.value}`,
    );
    assert(
      cfg['set_meal.default_price']?.value === '25.80',
      'D57 金额类保持两位小数原样（`25.80`）',
      `v=${cfg['set_meal.default_price']?.value}`,
    );

    // ---------------------------------------------------------- C. 兜底值来源
    assert(
      cfg['order.pay_timeout_minutes']?.valueSource === 'fallback' &&
        cfg['order.pay_timeout_minutes']?.value === '30',
      '⭐ 库中**没有**的键要显示「取代码兜底值 30」而非空白 —— 空白会让运营以为「配置丢了」，而系统其实正按 30 在跑',
      `source=${cfg['order.pay_timeout_minutes']?.valueSource} value=${cfg['order.pay_timeout_minutes']?.value}`,
    );
    assert(
      flatItems.every((i) => !!i.consumedBy),
      'D57 每项都给出 `consumedBy`（改了谁受影响）—— 这是运营改配置前最需要知道的事',
      `缺 consumedBy 的项=${flatItems.filter((i) => !i.consumedBy).length}`,
    );

    // ---------------------------------------------------------- D. 履约成本未登记
    const costMeta = d57?.meta?.settlementCost;
    assert(
      costMeta?.allRegistered === false && (costMeta?.missingLabels ?? []).length === 3,
      '⭐ 三项履约成本均未登记（值 0）→ `allRegistered=false` 且列出三项中文名',
      `missing=${costMeta?.missingLabels?.join('/')}`,
    );
    assert(
      typeof costMeta?.warning === 'string' && costMeta.warning.includes('上限值'),
      '⭐ 未登记时必须提示「经营毛利只是**上限值**、会被系统性高估」（D47 看板复用同一句，两处口径不分家）',
      `warning=${costMeta?.warning ? '有' : '无'}`,
    );

    // ---------------------------------------------------------- E. 写入纪律
    const unknownKey = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'not.exist.key', value: '1' }] },
    });
    assert(
      unknownKey.body?.code === 10001,
      '⭐ D58 **白名单**：未知键 → 10001（静默忽略更糟 —— 运营以为改了，实际什么都没发生）',
      `code=${unknownKey.body?.code}`,
    );
    assert(
      typeof unknownKey.body?.message === 'string' &&
        unknownKey.body.message !== '' &&
        unknownKey.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(unknownKey.body?.message)}`,
    );

    const unwiredWrite = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'distribution_center.default_count', value: '5' }] },
    });
    assert(
      unwiredWrite.body?.code === 10001,
      '⭐ 未接线项**拒绝写入**（而非「写了但不生效」）—— 后者等于给假承诺（`distribution_center.default_count` 是表驱动之前的遗留计数，无消费方）',
      `code=${unwiredWrite.body?.code}`,
    );
    assert(
      typeof unwiredWrite.body?.message === 'string' &&
        unwiredWrite.body.message !== '' &&
        unwiredWrite.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(unwiredWrite.body?.message)}`,
    );

    const policyWrite = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'settlement.gross_profit_policy', value: 'fixed' }] },
    });
    assert(
      policyWrite.body?.code === 10001,
      'D58 策略标识不可写 → 10001',
      `code=${policyWrite.body?.code}`,
    );
    assert(
      typeof policyWrite.body?.message === 'string' &&
        policyWrite.body.message !== '' &&
        policyWrite.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(policyWrite.body?.message)}`,
    );

    const emptyItems = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [] },
    });
    assert(
      emptyItems.body?.code === 10001,
      'D58 空 items → 10001（「什么都不改」不该走成功分支，否则日志里全是无意义记录）',
      `code=${emptyItems.body?.code}`,
    );
    assert(
      typeof emptyItems.body?.message === 'string' &&
        emptyItems.body.message !== '' &&
        emptyItems.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(emptyItems.body?.message)}`,
    );

    const blankMoney = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'settlement.site_fee', value: '' }] },
    });
    assert(
      blankMoney.body?.code === 10001,
      '⭐ 清空金额输入 → 10001（`Number("")` 是 0，若不拦会被**静默存成 0.00** —— 对成本项就是「悄悄变回未登记」且毫无提示）',
      `code=${blankMoney.body?.code}`,
    );
    assert(
      typeof blankMoney.body?.message === 'string' &&
        blankMoney.body.message !== '' &&
        blankMoney.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(blankMoney.body?.message)}`,
    );

    const outOfRange = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'set_meal.default_price', value: '0' }] },
    });
    assert(
      outOfRange.body?.code === 10001,
      'D58 超范围取值 → 10001（售价不得为 0）',
      `code=${outOfRange.body?.code}`,
    );
    assert(
      typeof outOfRange.body?.message === 'string' &&
        outOfRange.body.message !== '' &&
        outOfRange.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(outOfRange.body?.message)}`,
    );

    const badEnum = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'commission.payout_channel', value: 'WECHAT_TRANSFER' }] },
    });
    assert(
      badEnum.body?.code === 10001,
      'D58 枚举取值收口 → 10001（`WECHAT_TRANSFER` 是预留值；放行会让出款走进没有实现的分支）',
      `code=${badEnum.body?.code}`,
    );
    assert(
      typeof badEnum.body?.message === 'string' &&
        badEnum.body.message !== '' &&
        badEnum.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(badEnum.body?.message)}`,
    );

    // ⭐ 整批原子：1 合法 + 1 非法 → 合法的那项**也不得写入**
    const siteFeeBefore = readDb(
      "SELECT config_value FROM ab_config WHERE config_key = 'settlement.site_fee'",
    )?.config_value;
    const mixed = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: {
        items: [
          { key: 'settlement.site_fee', value: '1.50' },
          { key: 'not.exist.key', value: '1' },
        ],
      },
    });
    const siteFeeAfterMixed = readDb(
      "SELECT config_value FROM ab_config WHERE config_key = 'settlement.site_fee'",
    )?.config_value;
    assert(
      mixed.body?.code === 10001 && siteFeeAfterMixed === siteFeeBefore,
      '⭐ D58 **整批原子**：一批里有一项不合法 → 整批不写入（部分成功会让「二次确认」失去意义：确认 5 项、只生效 3 项且看不出是哪 3 项）',
      `code=${mixed.body?.code} before=${siteFeeBefore} after=${siteFeeAfterMixed}`,
    );
    assert(
      typeof mixed.body?.message === 'string' &&
        mixed.body.message !== '' &&
        mixed.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(mixed.body?.message)}`,
    );

    // ---------------------------------------------------------- F. 成功写入 + 即时生效
    const writeOk = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: {
        items: [
          { key: 'settlement.site_fee', value: '1.50' },
          { key: 'service.hours', value: '工作日 8:30 – 19:00' },
        ],
      },
    });
    assert(
      writeOk.body?.code === 0 && (writeOk.body?.data?.changed ?? []).length === 2,
      'D58 合法更新 → 成功并回带 `changed[]`（供前端二次确认后展示「改了什么」）',
      `code=${writeOk.body?.code} changed=${(writeOk.body?.data?.changed ?? []).length}`,
    );
    const siteFeeChange = (writeOk.body?.data?.changed ?? []).find(
      (c) => c.key === 'settlement.site_fee',
    );
    assert(
      siteFeeChange?.before === '0.00' && siteFeeChange?.after === '1.50',
      'D58 `changed` 给出**变更前 → 变更后**（前端弹窗要能列 diff，而不是只说「保存成功」）',
      `before=${siteFeeChange?.before} after=${siteFeeChange?.after}`,
    );

    const siteFeeRow = readDb(
      "SELECT config_value FROM ab_config WHERE config_key = 'settlement.site_fee'",
    );
    assert(
      siteFeeRow?.config_value === '1.50',
      'D58 money 类型按两位小数落库（`1.50`）',
      `db=${siteFeeRow?.config_value}`,
    );

    // ⭐ 立刻重读 D57：meta 走 `BizConfigService` 的**进程内缓存**
    const cfgReload = await call('GET', '/admin/system/configs', { token: adminToken });
    const costAfter = cfgReload.body?.data?.meta?.settlementCost;
    assert(
      costAfter?.registered?.siteFee === true && costAfter?.allRegistered === false,
      '⭐⭐ **写入后即时生效**：D57 的 meta 走配置缓存，若 D58 不同步 `invalidate()`，这里会读到旧的「未登记」—— 这正是「配置页已改、业务按旧值跑」的成因',
      `registered=${JSON.stringify(costAfter?.registered)}`,
    );
    assert(
      costAfter?.total === 1.5,
      '成本登记合计随写入变化（1.50 + 0 + 0）',
      `total=${costAfter?.total}`,
    );

    // ---------------------------------------------------------- G. percent 换算（防 100 倍错误）
    const rateWrite = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'commission.rate.trainee', value: '8.5' }] },
    });
    const rateRow = readDb(
      "SELECT config_value FROM ab_config WHERE config_key = 'commission.rate.trainee'",
    );
    assert(
      rateWrite.body?.code === 0 && rateRow?.config_value === '0.0850',
      '⭐⭐ 费率**入参百分数 → 库内比率**（`8.5` → `0.0850`）且只此一处换算 —— 若把 8.5 直接写进费率列，佣金会算错 100 倍',
      `db=${rateRow?.config_value}`,
    );
    const rateReload = await call('GET', '/admin/system/configs', { token: adminToken });
    const rateItem = (rateReload.body?.data?.groups ?? [])
      .flatMap((g) => g.items ?? [])
      .find((i) => i.key === 'commission.rate.trainee');
    assert(
      rateItem?.value === '8.5',
      'percent 回读仍是百分数（`8.5`）—— 出参与入参同一口径，端上不做换算',
      `value=${rateItem?.value}`,
    );

    // ---------------------------------------------------------- H. 幂等
    const noop = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'service.hours', value: '工作日 8:30 – 19:00' }] },
    });
    assert(
      noop.body?.code === 0 &&
        (noop.body?.data?.changed ?? []).length === 0 &&
        (noop.body?.data?.unchanged ?? []).length === 1,
      'D58 幂等：提交相同值 → `changed=[]` + `unchanged` 列出该项（不写库、不产生假变更记录）',
      `changed=${(noop.body?.data?.changed ?? []).length} unchanged=${(noop.body?.data?.unchanged ?? []).length}`,
    );

    // ---------------------------------------------------------- I. 库中缺失的键 → 新建
    const insertMissing = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: 'order.pay_timeout_minutes', value: '45' }] },
    });
    const timeoutRow = readDb(
      "SELECT config_value FROM ab_config WHERE config_key = 'order.pay_timeout_minutes'",
    );
    assert(
      insertMissing.body?.code === 0 && timeoutRow?.config_value === '45',
      '⭐ 种子缺失的键首次被调整时**新建记录**（`UPDATE` 不到就当失败，会让运营永远改不了这个值）',
      `code=${insertMissing.body?.code} db=${timeoutRow?.config_value}`,
    );

    // ---------------------------------------------------------- J. 审计
    const cfgLog = await waitDb(
      "SELECT action FROM ab_operation_log WHERE module = 'system' AND action = '更新系统配置' ORDER BY id DESC LIMIT 1",
      [],
      (r) => !!r,
      { timeout: 4000 },
    );
    assert(
      !!cfgLog,
      'D58 由 `@OperationLog()` 落 `ab_operation_log`（改了全局口径必须能回答「谁在什么时候改的」）',
      `action=${cfgLog?.action ?? '未落库'}`,
    );

    // ---------------------------------------------------------- K. 权限与主体隔离
    const finCfgToken = (await adminLogin('finance', 'finance123')).token;
    const finOnCfg = await call('GET', '/admin/system/configs', { token: finCfgToken });
    assert(
      finOnCfg.body?.code === 10003,
      'D57 `finance` 越权 → 10003（系统配置是全局资金口径，类级白名单只放 super_admin / admin）',
      `code=${finOnCfg.body?.code}`,
    );
    assert(
      typeof finOnCfg.body?.message === 'string' &&
        finOnCfg.body.message !== '' &&
        finOnCfg.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(finOnCfg.body?.message)}`,
    );
    const finCfgWrite = await call('PUT', '/admin/system/configs', {
      token: finCfgToken,
      body: { items: [{ key: 'service.hours', value: 'x' }] },
    });
    assert(
      finCfgWrite.body?.code === 10003,
      'D58 越权写 → 10003（守卫挡在业务层之前，不是「执行了再回滚」）',
      `code=${finCfgWrite.body?.code}`,
    );
    assert(
      typeof finCfgWrite.body?.message === 'string' &&
        finCfgWrite.body.message !== '' &&
        finCfgWrite.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(finCfgWrite.body?.message)}`,
    );
    const cfgNoToken = await call('GET', '/admin/system/configs');
    assert(cfgNoToken.body?.code === 10002, 'D57 未登录 → 10002', `code=${cfgNoToken.body?.code}`);

    // ---------------------------------------------------------- L. 还原（配置是全局的）
    const restore = await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: {
        items: [
          { key: 'settlement.site_fee', value: siteFeeBefore ?? '0.00' },
          { key: 'service.hours', value: '工作日 9:00 – 18:00' },
          { key: 'commission.rate.trainee', value: '8' },
        ],
      },
    });
    writeDb("DELETE FROM ab_config WHERE config_key = 'order.pay_timeout_minutes'");
    assert(
      restore.body?.code === 0,
      'D58 夹具还原（把本节改动的配置写回原值）—— 配置是**全局**的，不还原会把副作用留给后续重跑',
      `code=${restore.body?.code} restored=${(restore.body?.data?.changed ?? []).length}`,
    );
    assert(
      typeof cfgNoToken.body?.message === 'string' &&
        cfgNoToken.body.message !== '' &&
        cfgNoToken.body.message !== '业务异常',
      '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(cfgNoToken.body?.message)}`,
    );
    assert(
      !readDb("SELECT id FROM ab_config WHERE config_key = 'order.pay_timeout_minutes'"),
      'D58 还原：本节新建的兜底键已删除（回到「种子里没有」的初始状态）',
      '',
    );
    assert(
      readDb("SELECT config_value FROM ab_config WHERE config_key = 'commission.rate.trainee'")
        ?.config_value === '0.0800',
      'D58 还原校验：费率回到 `0.0800`（本节的百分数换算不能把原值改坏）',
      `db=${readDb("SELECT config_value FROM ab_config WHERE config_key = 'commission.rate.trainee'")?.config_value}`,
    );
    // ⭐ 截单时刻必须回到出厂口径 `24:00` —— 本节拿它做过「时刻配置真的驱动跑批」的探针，
    //    残留会**改变全平台下单窗口**，把副作用留给后续章节（配置是全局的）。
    assert(
      readDb("SELECT config_value FROM ab_config WHERE config_key = 'set_meal.cutoff_time'")
        ?.config_value === '24:00',
      '⭐ 还原校验：截单时刻回到 `24:00`（= T 日 0 点）—— 时刻配置的探针若残留，会改动全平台下单窗口',
      `db=${readDb("SELECT config_value FROM ab_config WHERE config_key = 'set_meal.cutoff_time'")?.config_value}`,
    );
  }

  // ==========================================================================
  // §23 M3-11 数据看板 D47–D50（后台 P35 · 模块 M36）
  // ==========================================================================
  //
  // 口径唯一真相：`apps/api-server/src/modules/stats/stats.constants.ts`
  //   · 统计基准 = **出餐日**（`ab_order.meal_date`）；区间只给 today / 7d / 30d 三档
  //   · GMV = Σ `unit_price` × `quantity`；**排除** 未支付 / 已取消 / 已退款
  //   · 经营毛利 = GMV − 采购款 − 履约成本 − 佣金（**结果值**，可能为负）
  //
  // ⚠️ 本节**不依赖下单窗口**（同 §18–§22 纪律）：订单夹具一律直插 `ab_order`。
  //    API 下单只能下「明日」且要求北京时间 14:00–23:00，靠它会让本节在窗口外整组变红。
  // ⚠️ 断言口径 = **增量对照 + 结构不变量**，不写死累计值：库里本来就有别处留下的订单，
  //    写死绝对值等于把别处的行为绑进本节（见《缺陷与陷阱》#31）。
  // ⚠️ 夹具以 `order_no` / `share_no` 前缀标记，**节首与节末各清一次** → 可重复跑。
  {
    log('\n§23 M3-11 数据看板 D47–D50');

    const PREFIX = `E2ESTATS${stamp}`;
    const D0 = bjToday();
    const D1 = addDaysStr(D0, -1);
    const D2 = addDaysStr(D0, -2);
    const UP = '25.80'; // 锁定售价
    const toFen = (v) => Math.round(Number(v ?? 0) * 100);

    const cleanFixtures = () => {
      writeDb('DELETE FROM ab_order WHERE order_no LIKE ?', [`${PREFIX}%`]);
      writeDb('DELETE FROM ab_commission WHERE order_no LIKE ?', [`${PREFIX}%`]);
      writeDb('DELETE FROM ab_supplier_share WHERE share_no LIKE ?', [`${PREFIX}%`]);
    };
    cleanFixtures(); // 上一次失败留下的残留先清掉

    // ---- 夹具原料：一律取自库内真实行，避免裸 id 在 MySQL 下撞外键 ----
    const freeUsers = readRows(
      'SELECT id FROM ab_user WHERE id NOT IN (SELECT DISTINCT user_id FROM ab_order) ORDER BY id DESC LIMIT 4',
    );
    const bRows = readRows(
      'SELECT id, building_group_id FROM ab_building WHERE building_group_id IS NOT NULL ORDER BY id LIMIT 2',
    );
    const mRows = readRows('SELECT id FROM ab_set_meal ORDER BY id LIMIT 2');
    const assignRow = readDb('SELECT id FROM ab_meal_assignment ORDER BY id LIMIT 1');
    const leaderRow = readDb('SELECT id FROM ab_team_leader ORDER BY id LIMIT 1');
    const supRow = readDb('SELECT id FROM ab_supplier ORDER BY id LIMIT 1');

    const ready =
      freeUsers.length >= 4 &&
      bRows.length >= 2 &&
      mRows.length >= 2 &&
      !!assignRow &&
      !!leaderRow &&
      !!supRow;
    assert(
      ready,
      '§23 前置：夹具原料齐备（≥4 个「从未下过单」的用户 / ≥2 栋有楼群的楼 / ≥2 个套餐 / 1 条分配行 / 1 名团长 / 1 家供应商）',
      `users=${freeUsers.length} buildings=${bRows.length} meals=${mRows.length} assign=${!!assignRow} leader=${!!leaderRow} supplier=${!!supRow}`,
    );

    if (ready) {
      const u1 = Number(freeUsers[0].id);
      const u2 = Number(freeUsers[1].id);
      const u3 = Number(freeUsers[2].id);
      const u4 = Number(freeUsers[3].id);
      const b1 = { id: Number(bRows[0].id), gid: Number(bRows[0].building_group_id) };
      const b2 = { id: Number(bRows[1].id), gid: Number(bRows[1].building_group_id) };
      const m1 = Number(mRows[0].id);
      const m2 = Number(mRows[1].id);
      const assignId = Number(assignRow.id);
      const leaderId = Number(leaderRow.id);

      // ---------------------------------------------------------- A. 区间（三档 + 回显 + 缺省 + 非法值）
      const before = (await call('GET', '/admin/stats/dashboard?range=7d', { token: adminToken }))
        .body?.data;
      const beforeHeat = (
        await call('GET', '/admin/stats/dish-heat?range=7d&topN=50', { token: adminToken })
      ).body?.data;
      const beforeRet = (
        await call('GET', '/admin/stats/retention?range=7d', { token: adminToken })
      ).body?.data;

      assert(
        before?.range?.range === '7d' && before?.range?.days === 7,
        'D47 区间回显：`range=7d` → days=7，且**回带起止日**（同档 = 同区间，端上不再自己算日期）',
        `range=${before?.range?.range} days=${before?.range?.days}`,
      );
      assert(
        before.range.endDate === D0 && before.range.startDate === addDaysStr(D0, -6),
        '区间**含末日**：近 7 日 = [今日−6, 今日] —— 少算一天会静默丢掉昨天的数据，看板上完全看不出来',
        `${before.range.startDate} ~ ${before.range.endDate}`,
      );
      const rToday = (
        await call('GET', '/admin/stats/dashboard?range=today', { token: adminToken })
      ).body?.data;
      assert(
        rToday?.range?.days === 1 && rToday.range.startDate === D0 && rToday.range.endDate === D0,
        '`range=today` → 单日出餐日区间',
        `days=${rToday?.range?.days}`,
      );
      const r30 = (await call('GET', '/admin/stats/dashboard?range=30d', { token: adminToken }))
        .body?.data;
      assert(
        r30?.range?.days === 30 && r30.range.startDate === addDaysStr(D0, -29),
        '`range=30d` → [今日−29, 今日]',
        `days=${r30?.range?.days} start=${r30?.range?.startDate}`,
      );
      const rDefault = (await call('GET', '/admin/stats/dashboard', { token: adminToken })).body
        ?.data;
      assert(
        rDefault?.range?.range === '7d',
        '`range` 缺省 = 7d（与原型 P35 首屏「近 7 日」一致，不让端上决定默认口径）',
        `range=${rDefault?.range?.range}`,
      );
      const rBad = await call('GET', '/admin/stats/dashboard?range=90d', { token: adminToken });
      assert(
        rBad.body?.code === 10001,
        '⭐ 非法 `range` → **10001**，不静默回落默认档 —— 否则运营以为在看 90 天，实际看的是 7 天',
        `code=${rBad.body?.code}`,
      );
      assert(
        typeof rBad.body?.message === 'string' &&
          rBad.body.message !== '' &&
          rBad.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(rBad.body?.message)}`,
      );

      // ---------------------------------------------------------- B. 夹具：7 单（4 有效 / 3 无效）
      const INS_ORDER =
        'INSERT INTO ab_order (order_no, user_id, team_leader_id, building_id, building_group_id, set_meal_id, assignment_id, meal_date, quantity, unit_price, total_amount, balance_used, discount_amount, pay_amount, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, ?, ?)';
      const addOrder = (no, userId, leadId, b, mealId, date, qty, status) => {
        const total = (25.8 * qty).toFixed(2);
        writeDb(INS_ORDER, [
          no,
          userId,
          leadId,
          b.id,
          b.gid,
          mealId,
          assignId,
          date,
          qty,
          UP,
          total,
          total,
          status,
          `${date} 12:00:00`,
          `${date} 12:00:00`,
        ]);
      };

      addOrder(`${PREFIX}O1`, u1, leaderId, b1, m1, D0, 2, 'paid');
      addOrder(`${PREFIX}O2`, u1, leaderId, b1, m2, D0, 1, 'completed');
      addOrder(`${PREFIX}O3`, u2, leaderId, b2, m1, D1, 3, 'delivered');
      // 在途退款（钱还没退、佣金尚未冲销）→ **计入** GMV
      addOrder(`${PREFIX}O7`, u3, null, b1, m2, D1, 2, 'refund_applying');
      // 以下三单均**不计入** GMV
      addOrder(`${PREFIX}O4`, u4, null, b2, m1, D2, 1, 'pending_pay');
      addOrder(`${PREFIX}O5`, u4, null, b1, m1, D2, 1, 'refunded');
      addOrder(`${PREFIX}O6`, u2, null, b2, m2, D2, 1, 'cancelled');

      const o1 = readDb('SELECT id FROM ab_order WHERE order_no = ?', [`${PREFIX}O1`]);
      const o1Id = Number(o1?.id ?? 0);
      const o2 = readDb('SELECT id FROM ab_order WHERE order_no = ?', [`${PREFIX}O2`]);
      const o2Id = Number(o2?.id ?? 0);

      // ---------------------------------------------------------- C. 成本侧净额（佣金 / 采购）
      const INS_COMM =
        'INSERT INTO ab_commission (order_id, order_no, team_leader_id, leader_level, rate, base_amount, quantity, amount, type, status, meal_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
      writeDb(INS_COMM, [
        o1Id,
        `${PREFIX}O1`,
        leaderId,
        'formal',
        '0.0900',
        '51.60',
        2,
        '5.00',
        'normal',
        'pending',
        D0,
      ]);
      writeDb(INS_COMM, [
        o1Id,
        `${PREFIX}O1`,
        leaderId,
        'formal',
        '0.0900',
        '51.60',
        2,
        '-2.00',
        'reversal',
        'pending',
        D0,
      ]);
      // ⚠️ `ab_commission` 上有 **`uk_commission_order_type` UNIQUE(order_id, type)** ——
      //    一单最多一条 `normal` + 一条 `reversal`（这正是 C9 冲销的形状：原行 + 负行）。
      //    所以「已被冲销的 normal 行」这条夹具**必须挪到另一单**上，否则直插就撞唯一约束。
      //    status='cancelled' 的 normal 行 → 必须被排除，否则净额会算成 5.00 + 1.00
      writeDb(INS_COMM, [
        o2Id,
        `${PREFIX}O2`,
        leaderId,
        'formal',
        '0.0900',
        '25.80',
        1,
        '1.00',
        'normal',
        'cancelled',
        D0,
      ]);

      const supId = Number(supRow.id);
      const INS_SHARE =
        "INSERT INTO ab_supplier_share (share_no, share_date, meal_date, payee_type, payee_id, item_id, quantity, unit_price, amount, type, channel, status) VALUES (?, ?, ?, 'supplier', ?, ?, ?, ?, ?, ?, 'manual', ?)";
      writeDb(INS_SHARE, [
        `${PREFIX}S1`,
        D0,
        D0,
        supId,
        null,
        10,
        '10.00',
        '100.00',
        'normal',
        'pending',
      ]);
      writeDb(INS_SHARE, [
        `${PREFIX}S2`,
        D0,
        D0,
        supId,
        null,
        10,
        '4.00',
        '-40.00',
        'reversal',
        'pending',
      ]);
      // 已被纠错冲销的行（status='reversed'）→ 必须排除
      writeDb(INS_SHARE, [
        `${PREFIX}S3`,
        D0,
        D0,
        supId,
        null,
        10,
        '999.00',
        '999.00',
        'normal',
        'reversed',
      ]);

      // ---------------------------------------------------------- D. D47 增量
      const after = (await call('GET', '/admin/stats/dashboard?range=7d', { token: adminToken }))
        .body?.data;
      const g = after?.metrics;
      const b0 = before?.metrics;
      const d = (k) => Number(g?.[k] ?? 0) - Number(b0?.[k] ?? 0);

      assert(
        d('orderCount') === 4,
        '⭐ GMV 口径：4 条有效单计入（paid / completed / delivered / refund_applying）—— 含**在途退款**：钱还没退、佣金也尚未冲销，此时剔除会造成「钱已收但 GMV 不计、佣金却还在支出」的双向错配',
        `ΔorderCount=${d('orderCount')}`,
      );
      assert(d('quantity') === 8, '份数增量 = 2+1+3+2 = 8', `Δquantity=${d('quantity')}`);
      assert(
        d('gmvFen') === 20640,
        '⭐ GMV = Σ `unit_price` × `quantity` = 8 × ¥25.80 = ¥206.40（**不是** `pay_amount`：折扣与余额抵扣不进 GMV，否则「收入」会随支付方式变化）',
        `ΔgmvFen=${d('gmvFen')}`,
      );
      assert(
        d('totalOrderCount') === 7,
        '退款率分母 = **全部**订单数（含未支付 / 已取消 / 已退款），增量 7 —— 分母只取有效单会让退款率翻倍虚高',
        `ΔtotalOrderCount=${d('totalOrderCount')}`,
      );
      assert(
        d('pendingPayCount') === 1,
        '未支付单独计数（既不算进 GMV，也不从分母里藏掉）',
        `Δ=${d('pendingPayCount')}`,
      );
      assert(
        d('refundCount') === 2,
        '退款订单数 = `refund_applying` + `refunded` = 2；**`cancelled` 不算退款**（截单前自助取消不是事故）',
        `ΔrefundCount=${d('refundCount')}`,
      );
      assert(
        d('activeUserCount') === 3,
        '活跃用户去重：u4 只有无效单（未支付 + 已退款）→ 不计入',
        `ΔactiveUserCount=${d('activeUserCount')}`,
      );
      assert(
        d('repeatUserCount') === 1,
        '复购用户 = 区间内有效单 ≥2 次者（u1 两单）；u2 的第二单是 cancelled → 不算复购',
        `ΔrepeatUserCount=${d('repeatUserCount')}`,
      );
      // ⚠️ 下面两条**刻意不写增量 Δ**：Δ 隐含前提「这些主体在本节之前**不活跃**」，而
      //    e2e:m1 / m2（以及本节之前的章节）会在同一 7d 区间留下**同一** leader / 楼栋的
      //    有效单 → Δ 被吃掉，于是「`seed → e2e:m3` 单跑全绿、`verify`（seed→m1→m2→m3）
      //    串跑两条红」—— 一条与被测产物完全无关的**顺序脆弱型假红**（实测 Δ 由 1/2 变成
      //    0/1）。改成**库内对照**：用同一条口径的 SQL 在库里独立算一遍当 oracle，等式两侧
      //    同源，与「之前活跃与否」无关。⚠️ 断言仍必须能钉住原来的缺陷 —— 右侧的
      //    `IS NOT NULL` 正是「`team_leader_id` 为空的那单不虚增」的判据。
      const NOT_VALID = `'pending_pay','cancelled','refunded'`;
      const oracleLeaders = readDb(
        `SELECT COUNT(DISTINCT team_leader_id) AS c FROM ab_order
          WHERE meal_date BETWEEN ? AND ? AND status NOT IN (${NOT_VALID})
            AND team_leader_id IS NOT NULL`,
        [addDaysStr(D0, -6), D0],
      );
      const oracleBuildings = readDb(
        `SELECT COUNT(DISTINCT building_id) AS c FROM ab_order
          WHERE meal_date BETWEEN ? AND ? AND status NOT IN (${NOT_VALID})`,
        [addDaysStr(D0, -6), D0],
      );
      assert(
        g.activeLeaderCount === Number(oracleLeaders?.c ?? -1),
        '⭐ 活跃团长去重 = **库内独立算一遍**（oracle 对照，不用增量 Δ —— 增量对串跑顺序脆弱）—— 右侧 `IS NOT NULL` 同时钉住「`team_leader_id` 为空的那单不虚增」',
        `api=${g.activeLeaderCount} oracle=${oracleLeaders?.c}`,
      );
      assert(
        g.activeBuildingCount === Number(oracleBuildings?.c ?? -1),
        '⭐ 活跃楼栋去重 = **库内独立算一遍**（oracle 对照，同上）—— 楼栋**不排除空值**（订单必有取餐楼），少判一次就少一栋',
        `api=${g.activeBuildingCount} oracle=${oracleBuildings?.c}`,
      );
      // 覆盖实质约束：若夹具没贡献「2 栋不同楼栋 + 1 名团长」，上面两条 oracle 等式两边
      // 同为 0 也能过 —— 所以补一条只针对**本节夹具**的结构断言，保证等式有约束力。
      const fixtureScope = readDb(
        `SELECT COUNT(DISTINCT building_id) AS b,
                COUNT(DISTINCT CASE WHEN team_leader_id IS NOT NULL THEN team_leader_id END) AS l
           FROM ab_order WHERE order_no LIKE ?`,
        [`${PREFIX}%`],
      );
      assert(
        Number(fixtureScope?.b ?? 0) === 2 && Number(fixtureScope?.l ?? 0) === 1,
        '⭐ 本节夹具自身贡献 **2 栋不同楼栋 + 1 名团长**（其中一单 `team_leader_id` 为空）—— 这条保证上面两条 oracle 等式对「去重」有实质约束',
        `buildings=${fixtureScope?.b} leaders=${fixtureScope?.l}`,
      );

      // ---------------------------------------------------------- E. 结构不变量（比率 / 均价 / 等式闭合）
      assert(
        g.refundRate === Number((g.refundCount / g.totalOrderCount).toFixed(4)),
        '退款率 = 退款单数 ÷ 总订单数（服务端算好下发，端上不再算第二遍）',
        `rate=${g.refundRate} ${g.refundCount}/${g.totalOrderCount}`,
      );
      assert(
        g.repeatRate === Number((g.repeatUserCount / g.activeUserCount).toFixed(4)),
        '复购率 = 复购用户 ÷ 活跃用户',
        `rate=${g.repeatRate} ${g.repeatUserCount}/${g.activeUserCount}`,
      );
      assert(
        g.avgUnitPriceFen === Math.round(g.gmvFen / g.quantity),
        '单份均价 = GMV ÷ 份数',
        `${g.avgUnitPriceFen}`,
      );
      assert(
        g.avgOrderAmountFen === Math.round(g.gmvFen / g.orderCount),
        '⭐ 客单价 = GMV ÷ **订单数**，且与「单份均价」**并列下发** —— 一单可多份，只给一个数必定被读错（§6.6 原文的括号里「份数 / 订单量」表述含糊，故两个都出）',
        `客单价=${g.avgOrderAmountFen} 单份均价=${g.avgUnitPriceFen}`,
      );
      assert(
        g.grossProfitFen === g.gmvFen - g.purchaseFen - g.fulfillmentFen - g.commissionFen,
        '⭐⭐ 等式闭合：经营毛利 = GMV − 采购款 − 履约成本 − 佣金（**结果值** · 四个数放进同一等式才算得平，任一项口径漂移都会在这里现形）',
        `${g.grossProfitFen} vs ${g.gmvFen - g.purchaseFen - g.fulfillmentFen - g.commissionFen}`,
      );

      // ---------------------------------------------------------- F. 成本侧净额
      assert(
        d('commissionFen') === 300,
        '⭐ 佣金支出取**净额**：`normal +¥5.00` 与 `reversal −¥2.00` 相加 = ¥3.00；`status=cancelled` 的 ¥1.00 必须排除（含进去就变成 ¥5.00，凭空多出 66%）',
        `ΔcommissionFen=${d('commissionFen')}`,
      );
      assert(
        d('purchaseFen') === 6000,
        '⭐ 采购款取**净额**：`normal ¥100.00` + `reversal −¥40.00` = ¥60.00；`status=reversed` 的 ¥999.00 行必须排除',
        `ΔpurchaseFen=${d('purchaseFen')}`,
      );
      assert(
        after.purchaseGenerated === (after.metrics.purchaseFen !== 0),
        '`purchaseGenerated` 与 `purchaseFen` **同进同出**（前者是后者是否非零的显式标记，供前端标「毛利未扣采购款」）',
        `purchaseGenerated=${after.purchaseGenerated} purchaseFen=${after.metrics.purchaseFen}`,
      );
      assert(
        g.fulfillmentFen ===
          (toFen(after.costItems.siteFee) +
            toFen(after.costItems.packingLaborFee) +
            toFen(after.costItems.deliveryFee)) *
            g.quantity,
        '⭐ 履约成本 = 三项配置单价之和 × 份数，且**不含** `supplierTotal` —— 采购款走实际应付单，若把兜底示例值 14.00 也扣一遍就是重复计成本',
        `fulfillmentFen=${g.fulfillmentFen}`,
      );
      assert(
        after.costRegistration.allRegistered === (after.costRegistration.missingKeys.length === 0),
        '`costRegistration` 自洽（**与 P36 系统配置页共用同一份 `summarizeCostRegistration()`** —— 两处各自实现必然出现「配置页说已登记、看板说未登记」）',
        `allRegistered=${after.costRegistration.allRegistered} missing=${after.costRegistration.missingKeys.length}`,
      );

      // ---------------------------------------------------------- G. 毛利可靠性提示（上限值）
      const expectWarning =
        (g.gmvFen > 0 && !after.costRegistration.allRegistered) ||
        (g.quantity > 0 && !after.purchaseGenerated);
      assert(
        after.warnings.length > 0 === expectWarning,
        '⚠️ 毛利可靠性提示与判据**同源**：履约成本未登记 / 采购单未出 → 必须出现「上限值」提示。任何一个减项缺失都会让经营毛利虚高，不给提示等于让运营拿虚高的数做决策',
        `warnings=${after.warnings.length} expect=${expectWarning}`,
      );

      // ---------------------------------------------------------- H. 逐日趋势
      assert(
        after.trend.length === 7 && after.trend.reduce((s, t) => s + t.gmvFen, 0) === g.gmvFen,
        '⭐ 趋势与总额**同一份口径**：`trend.length` = 区间天数（无单日补 0，端上不必自己补空洞），且 Σ 逐日 GMV = 区间 GMV',
        `len=${after.trend.length} Σ=${after.trend.reduce((s, t) => s + t.gmvFen, 0)} gmv=${g.gmvFen}`,
      );
      const d0Before = before.trend.find((t) => t.date === D0)?.orderCount ?? 0;
      const d0After = after.trend.find((t) => t.date === D0)?.orderCount ?? 0;
      assert(
        d0After - d0Before === 2,
        '趋势按**出餐日**归集：D0 当日新增 2 单（O1/O2）',
        `Δ=${d0After - d0Before}`,
      );

      // ---------------------------------------------------------- I. D48 楼群 / 楼栋榜单
      const rank = (await call('GET', '/admin/stats/building-rank?range=7d', { token: adminToken }))
        .body?.data;
      assert(
        rank.groups.reduce((s, r) => s + r.gmvFen, 0) === rank.totalGmvFen,
        '⭐ D48 楼群维度**分项之和 = 合计 GMV** —— 分项加起来对不上总额，运营从此不再信任任何一个数',
        `Σ=${rank.groups.reduce((s, r) => s + r.gmvFen, 0)} total=${rank.totalGmvFen}`,
      );
      assert(
        rank.buildings.reduce((s, r) => s + r.gmvFen, 0) === rank.totalGmvFen,
        '⭐ D48 楼栋维度分项之和 = 合计 GMV（楼栋被停用/软删也要保留行，否则两个维度对不上）',
        `Σ=${rank.buildings.reduce((s, r) => s + r.gmvFen, 0)}`,
      );
      assert(
        rank.totalGmvFen === after.metrics.gmvFen,
        '⭐⭐ D48 与 D47 的 GMV **同源**（同一份「有效订单」判定）—— 两处各算一套必然出现「看板 ¥4,798、榜单加起来 ¥4,301」',
        `rank=${rank.totalGmvFen} dashboard=${after.metrics.gmvFen}`,
      );
      assert(
        rank.groups.every((r) => r.gmvShare === Number((r.gmvFen / rank.totalGmvFen).toFixed(4))),
        'D48 占比 = 行 GMV ÷ 合计（服务端算，端上不做除法）',
        '',
      );
      assert(
        rank.buildings.every(
          (b) => typeof b.buildingGroupName === 'string' && b.buildingGroupName.length > 0,
        ),
        'D48 楼栋行必带所属楼群名（找不到时回退「未分组」/`楼群#id`，**不丢行**）',
        '',
      );

      // ---------------------------------------------------------- J. D49 菜品热度
      const heat = (
        await call('GET', '/admin/stats/dish-heat?range=7d&topN=5', { token: adminToken })
      ).body?.data;
      assert(
        heat.topN === 5 && heat.items.length === Math.min(5, heat.itemCount),
        'D49 `topN` 生效：`items` 条数 = min(topN, 菜品数)，不是「有多少给多少」',
        `items=${heat.items.length} itemCount=${heat.itemCount}`,
      );
      assert(
        heat.items.every(
          (it) => it.share === Number((it.quantity / heat.totalQuantity).toFixed(4)),
        ),
        '⭐ D49 占比分母 = 区间内**全部**菜品份数，不是 topN 之和 —— 按 topN 之和算，排行末位的占比会凭空虚高',
        `totalQuantity=${heat.totalQuantity}`,
      );
      assert(
        heat.items.reduce((s, it) => s + it.quantity, 0) <= heat.totalQuantity,
        'D49 topN 份数之和 ≤ 全部份数',
        '',
      );
      assert(
        new Set(heat.items.map((it) => it.itemId)).size === heat.items.length,
        'D49 同一菜品不出现两行（一个菜被多个套餐引用时必须合并，否则热度被拆散）',
        '',
      );
      const badTop = await call('GET', '/admin/stats/dish-heat?topN=999', { token: adminToken });
      assert(
        badTop.body?.code === 10001,
        'D49 `topN` 上限收口 → 10001（不放开的话一次查询就能拉全量菜品）',
        `code=${badTop.body?.code}`,
      );
      assert(
        typeof badTop.body?.message === 'string' &&
          badTop.body.message !== '' &&
          badTop.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(badTop.body?.message)}`,
      );

      const heatFull = (
        await call('GET', '/admin/stats/dish-heat?range=7d&topN=50', { token: adminToken })
      ).body?.data;
      const m1Dishes = readRows('SELECT item_id FROM ab_set_meal_item WHERE set_meal_id = ?', [m1]);
      const gained = m1Dishes.filter((dd) =>
        heatFull.items.some((it) => it.itemId === Number(dd.item_id)),
      );
      assert(
        gained.length >= 1,
        'D49 前置：套餐 m1 的菜品出现在 TOP 50（否则下面的份数增量无从校验）',
        `m1Dishes=${m1Dishes.length} inTop50=${gained.length}`,
      );

      // 期望值**从库里推导**，不写死数字：套餐 m1 与 m2 的菜品有重叠
      // （m1 = 1,6,4,13 / m2 = 2,6,4,13 —— 6、4、13 是「一菜多套餐」的常见形状；
      //   13 = 米饭：2026-12-04 种子模板 1/2 改成「三菜 + 主食」后它同时出现在两个模板里）。
      // 若把 m1 的菜一律按「只属于 m1」期望 +5，共享菜就会红：实测 #4/#6/#13 是 8 而不是 5。
      // ⭐ 这恰恰是 D49 必须**按菜品合并**而非按套餐展开的直接证据 —— 拆开就两行各 5。
      const dishSetOf = (mealId) =>
        new Set(
          readRows('SELECT item_id FROM ab_set_meal_item WHERE set_meal_id = ?', [mealId]).map(
            (r) => Number(r.item_id),
          ),
        );
      // 本节**有效**夹具订单（与 D47 计入 GMV 的 4 条同集合；未支付/已退款/已取消三单不计）
      const validFixtures = [
        { no: 'O1', items: dishSetOf(m1), qty: 2 },
        { no: 'O2', items: dishSetOf(m2), qty: 1 },
        { no: 'O3', items: dishSetOf(m1), qty: 3 },
        { no: 'O7', items: dishSetOf(m2), qty: 2 },
      ];
      const expectDelta = (itemId) =>
        validFixtures.reduce((s, o) => s + (o.items.has(itemId) ? o.qty : 0), 0);

      for (const dd of gained.slice(0, 3)) {
        const id = Number(dd.item_id);
        const qBefore = beforeHeat.items.find((it) => it.itemId === id)?.quantity ?? 0;
        const qAfter = heatFull.items.find((it) => it.itemId === id)?.quantity ?? 0;
        const expect = expectDelta(id);
        const from = validFixtures
          .filter((o) => o.items.has(id))
          .map((o) => `${o.no}×${o.qty}`)
          .join(' + ');
        assert(
          qAfter - qBefore === expect,
          `⭐ D49 菜品份数 = 「套餐展开 × 订单份数」累加：菜品 #${id} 应 +${expect} 份（${from}）—— 一个菜被多个套餐引用时**必须合并到同一行**，拆成两行热度就被腰斩了`,
          `Δ=${qAfter - qBefore} expect=${expect}`,
        );
      }

      // ---------------------------------------------------------- K. D50 留存
      const ret = (await call('GET', '/admin/stats/retention?range=7d', { token: adminToken })).body
        ?.data;
      assert(
        ret.summary.activeUserCount === ret.summary.newUserCount + ret.summary.returningUserCount,
        '⭐ D50 不变量：活跃用户 = 新客 + 回流（两数相加必须等于总数，否则「新客 / 回流」的定义漏了一种人）',
        `${ret.summary.activeUserCount} vs ${ret.summary.newUserCount}+${ret.summary.returningUserCount}`,
      );
      assert(
        ret.summary.repeatRate ===
          Number((ret.summary.repeatUserCount / ret.summary.activeUserCount).toFixed(4)),
        'D50 复购率与 D47 同口径（分子分母同源，不是各算一套）',
        `rate=${ret.summary.repeatRate}`,
      );
      assert(
        ret.summary.newUserCount - (beforeRet?.summary?.newUserCount ?? 0) === 3,
        '⭐ 新客判定看**全历史**首单：这 3 位此前从未有过订单 → 计入新客（只看区间内的话，所有人都会显得像新客）',
        `ΔnewUser=${ret.summary.newUserCount - (beforeRet?.summary?.newUserCount ?? 0)}`,
      );
      assert(
        ret.cohorts.length === 4,
        'D50 cohort = 最近 4 个自然周（**周一为始**，不是「最近 4 个 7 天窗口」——后者与日历周对不上，运营无法与周报对齐）',
        `len=${ret.cohorts.length}`,
      );
      assert(
        ret.cohorts.every((c) => {
          // 两个条件同时成立才有留存数字，否则 `retainedWeek1` / `retentionRate1` **成对为 null**：
          //   (1) 观察窗口已走完；(2) 该群非空（0 人时 0/0 无意义，给 0 会被读成「0% 留存 = 新客质量差」）
          const canRate = c.observable && c.newUserCount > 0;
          return canRate
            ? c.retainedWeek1 !== null && c.retentionRate1 !== null
            : c.retainedWeek1 === null && c.retentionRate1 === null;
        }),
        '⭐ 留存数字**成对下发**：观察窗口未走完的 cohort、以及当周 0 新客的 cohort，两个字段都必须是 null —— 前者算出来只是「数据还没长出来」，后者是 0/0；任一种被兜底成 0，运营都会读成「新客质量差」',
        ret.cohorts
          .map(
            (c) =>
              `${c.cohortStart}:${c.newUserCount}人${
                c.retentionRate1 === null
                  ? c.observable
                    ? '/空群→null'
                    : '/观察中'
                  : `/${c.retentionRate1}`
              }`,
          )
          .join(' '),
      );
      // 上一条只证明「该 null 时是 null」；再补一组**历史周**夹具证明「该有数时有数」，
      // 两条合起来才真正锁住「成对下发」的语义（只测一边，服务端整体返回 null 也能蒙过去）。
      const weekStartOf = (ds) => {
        const [y, m, d] = ds.split('-').map(Number);
        const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=周日
        return addDaysStr(ds, -((dow + 6) % 7)); // 回退到本周一
      };
      const wkNow = weekStartOf(D0);
      const wkBack3 = addDaysStr(wkNow, -21); // = cohortStarts[0]，观察窗口（+7…+13）已走完
      // u3 首单落在三周前的那一周（cohort 起点），次周再下一单 → 次周留存 1 人
      addOrder(`${PREFIX}O8`, u3, null, b1, m2, wkBack3, 1, 'completed');
      addOrder(`${PREFIX}O9`, u3, null, b1, m2, addDaysStr(wkBack3, 8), 1, 'completed');
      const ret2 = (await call('GET', '/admin/stats/retention?range=7d', { token: adminToken }))
        .body?.data;
      const c3 = ret2?.cohorts?.find((c) => c.cohortStart === wkBack3);
      assert(
        !!c3 &&
          c3.observable &&
          c3.newUserCount >= 1 &&
          c3.retainedWeek1 >= 1 &&
          c3.retentionRate1 === Number((c3.retainedWeek1 / c3.newUserCount).toFixed(4)),
        '⭐ 观察窗口**已走完且群非空**的 cohort 必须下发真实留存数字：`observable=true` + 两个字段非 null，且率 = 留存人数 ÷ 新客数（服务端算好，端上不做除法）',
        c3
          ? `observable=${c3.observable} 新客=${c3.newUserCount} 留存=${c3.retainedWeek1} 率=${c3.retentionRate1}`
          : '未找到该 cohort',
      );
      const curCohort = ret.cohorts[ret.cohorts.length - 1];
      assert(
        curCohort.cohortStart === wkNow &&
          !curCohort.observable &&
          curCohort.retainedWeek1 === null &&
          curCohort.retentionRate1 === null,
        '⭐ 本周（cohort 末群）**必定「观察中」**：它的观察窗口要等到下周日才走完 —— 判定锚在「窗口末日 vs 今天」，不是「这个群老不老」；两种 null 也不可混用（`observable=false` = 观察中，`observable=true` + 率为 null = 空群），混成一个就会把「没人来」错说成「数据还没长出来」',
        `${curCohort.cohortStart} observable=${curCohort.observable} retained=${curCohort.retainedWeek1} 末群应=${wkNow}`,
      );
      assert(
        ret.cohorts.every((c) => c.cohortStart <= c.cohortEnd),
        'D50 cohort 起止有序（首单周 周一 ≤ 周日）',
        '',
      );
      assert(
        typeof ret.note === 'string' && ret.note.includes('有效订单'),
        'D50 出参自带口径说明（端上不复制第二份文案，口径改了只改一处）',
        '',
      );

      // ---------------------------------------------------------- L. 主体隔离 + 白名单
      const s23Op = `e2e_s23op_${stamp}`;
      const s23View = `e2e_s23view_${stamp}`;
      await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: { username: s23Op, password: PWD, role: 'operator', realName: 'e2e 看板运营' },
      });
      await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: { username: s23View, password: PWD, role: 'viewer', realName: 'e2e 看板只读' },
      });
      const s23OpToken = (await adminLogin(s23Op, PWD)).token;
      const s23ViewToken = (await adminLogin(s23View, PWD)).token;
      const s23FinToken = (await adminLogin('finance', 'finance123')).token;

      assert(
        (await call('GET', '/admin/stats/dashboard', { token: s23OpToken })).body?.code === 0,
        '看板对 `operator` 开放（运营要能看经营数据跟进业务，不该「看得见点不开」）',
        '',
      );
      assert(
        (await call('GET', '/admin/stats/dashboard', { token: s23FinToken })).body?.code === 0,
        '看板对 `finance` 开放',
        '',
      );
      assert(
        (await call('GET', '/admin/stats/dashboard', { token: s23ViewToken })).body?.code === 0,
        '⭐ 看板对 `viewer` **必须**开放 —— `admin-role.ts` 里 viewer 的菜单**只有这 4 个看板页**；接口白名单若漏了他，该角色会在自己唯一拥有的页面上拿 10003（「菜单能点、点了报无权限」，最容易被当成 bug 的一类不一致）',
        '',
      );
      const guest23 = await userLogin(`e2e_s23_${stamp}`);
      const probeMsg7464 = await call('GET', '/admin/stats/dashboard', { token: guest23.token });
      assert(
        probeMsg7464.body?.code === 10003,
        '双主体隔离：小程序 token 打 `/admin/stats/*` → 10003（C 端与后台 id 各自自增，不隔离即静默越权）',
        '',
      );
      assert(
        typeof probeMsg7464.body?.message === 'string' &&
          probeMsg7464.body.message !== '' &&
          probeMsg7464.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg7464.body?.message)}`,
      );
      const sup23 = await adminLogin('sanweiwu', 'supplier123');
      const probeMsg7471 = await call('GET', '/admin/stats/dashboard', { token: sup23.token });
      assert(
        probeMsg7471.body?.code === 10003,
        '双主体隔离：供应商 token 打 `/admin/stats/*` → 10003 —— 不变量 I1（供应商端不得出现终端定价信息）在看板上同样成立：GMV / 佣金 / 毛利一个都不能漏给供应商',
        '',
      );
      assert(
        typeof probeMsg7471.body?.message === 'string' &&
          probeMsg7471.body.message !== '' &&
          probeMsg7471.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg7471.body?.message)}`,
      );
      const probeMsg7476 = await call('GET', '/admin/stats/dashboard');
      assert(
        probeMsg7476.body?.code === 10002,
        '未登录 → 10002',
        '',
      );
      assert(
        typeof probeMsg7476.body?.message === 'string' &&
          probeMsg7476.body.message !== '' &&
          probeMsg7476.body.message !== '业务异常',
        '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg7476.body?.message)}`,
      );

      // ---------------------------------------------------------- M. 夹具还原
      cleanFixtures();
      const restored = (await call('GET', '/admin/stats/dashboard?range=7d', { token: adminToken }))
        .body?.data;
      assert(
        restored.metrics.orderCount === before.metrics.orderCount &&
          restored.metrics.gmvFen === before.metrics.gmvFen &&
          restored.metrics.commissionFen === before.metrics.commissionFen &&
          restored.metrics.purchaseFen === before.metrics.purchaseFen &&
          restored.metrics.totalOrderCount === before.metrics.totalOrderCount,
        'D47 夹具还原：删掉本节订单 / 佣金 / 应付后**各项增量归零** —— 看板是**全局**聚合，不还原会把副作用（凭空多出的 GMV、佣金、采购款）留给后续重跑',
        `orderCount ${before.metrics.orderCount}→${restored.metrics.orderCount} gmv ${before.metrics.gmvFen}→${restored.metrics.gmvFen}`,
      );
      assert(
        !readDb('SELECT id FROM ab_order WHERE order_no LIKE ?', [`${PREFIX}%`]) &&
          !readDb('SELECT id FROM ab_commission WHERE order_no LIKE ?', [`${PREFIX}%`]) &&
          !readDb('SELECT id FROM ab_supplier_share WHERE share_no LIKE ?', [`${PREFIX}%`]),
        'D47 还原校验：三类夹具行均已清空（回到可重复跑的初始状态）',
        '',
      );
    }
  }

  // ==========================================================================
  // §24 M3-12 通知模板 D59–D60（后台 P36 · 模块 M37）
  // ==========================================================================
  //
  // 口径唯一真相：`apps/api-server/src/modules/admin/template/message-template.specs.ts`
  //   · D59 读：场景清单（**以代码声明为准**）+ 接线状态 + 启用闸门现状
  //   · D60 写：只可改 3 个字段 + 变量白名单 + ⭐ **启用闸门 fail-closed**
  //
  // 本节的三个核心不变量：
  //   ① 「接线状态」必须**如实**（live 的场景真有投递点，pending 的附具体原因）
  //   ② 「启用」必须 **fail-closed**（缺必要条件就拒绝启用，杜绝「已启用但发不出去」）
  //   ③ 只读字段**拒绝**而非静默忽略（`forbidNonWhitelisted`）
  //
  // ⚠️ 本节不依赖下单窗口（同 §18–§23 纪律）：订单夹具直插 `ab_order`。
  // ⚠️ 模板是**全局**的：本节改动在节末逐条还原为快照值。
  {
    log('\n§24 M3-12 通知模板 D59–D60');

    // ⚠️ 块作用域：`D0` 定义在 §23 的 `{ }` 里，本块看不见，必须自己再取一次
    const D0 = bjToday();

    const TPL = '/admin/system/templates';
    const PREFIX24 = `E2ETPL${stamp}`;
    const getList = async () => (await call('GET', TPL, { token: adminToken })).body?.data;
    const pick = (list, scene) => (list ?? []).find((t) => t.scene === scene);

    const list0 = await getList();
    const snap = Object.fromEntries(
      (list0?.list ?? []).map((t) => [
        t.scene,
        {
          id: t.id,
          enabled: t.enabled ? 1 : 0,
          wechatTemplateId: t.wechatTemplateId,
          groupContent: t.groupContent,
        },
      ]),
    );

    // ---------------------------------------------------------- A. 清单结构
    assert(
      list0?.list?.length === 14,
      '⭐ D59 场景清单 = **14 个场景** —— 原型 P36 是 5 行；其后依次追加 `commission_settled` / `cutoff_remind` / 两条楼宇停用告知（M4-3 · F5 · N2），以及 2026-11-18 上线的五条团长与资金通知：`group_open` / `leader_promoted` / `trainee_expiring` / `leader_suspended` / `withdraw_result`。⚠️ 新增行**一律追加在末尾**，以保持「前 5 行 = 原型 P36」这一结构的可核对性',
      `count=${list0?.list?.length}`,
    );
    assert(
      list0?.summary?.total === (list0?.list ?? []).length &&
        list0.summary.enabled === (list0.list ?? []).filter((t) => t.enabled).length &&
        list0.summary.live === (list0.list ?? []).filter((t) => t.wiring === 'live').length &&
        list0.summary.pending === (list0.list ?? []).filter((t) => t.wiring === 'pending').length,
      '⭐ D59 概览与明细**同源可复算**（总数 / 已启用 / 已接线 / 待接入四项）—— 分两处各算一遍，迟早出现「汇总 5、列表 4」',
      `total=${list0?.summary?.total} enabled=${list0?.summary?.enabled} live=${list0?.summary?.live} pending=${list0?.summary?.pending}`,
    );
    assert(
      (list0?.list ?? []).every(
        (t) =>
          t.label &&
          t.audience &&
          t.trigger &&
          t.channels.length > 0 &&
          t.consumedBy &&
          Array.isArray(t.variables),
      ),
      'D59 每条都带 场景名 / 触达对象 / 触发时机 / 渠道 / 消费点 / 变量清单（端上不维护第二份文案）',
      '',
    );
    const mandatory = (list0?.list ?? []).filter((t) => t.mandatory);
    assert(
      mandatory.length === 3 &&
        ['refund_result', 'building_suspend_fulfill', 'building_suspend_refund'].every((s) =>
          mandatory.some((t) => t.scene === s),
        ),
      '⭐ **必推项共 3 条**：`refund_result`（退款结果）+ `building_suspend_fulfill` / `building_suspend_refund`（楼宇停用）。前者是原型口径（用户端常规状态不推送，退款结果属必推）；后两条由 M5 楼宇停用新增 —— 停用会**连带取消当日已下的单**，钱退了、饭没了，用户却只能自己发现，属「必须主动告知」的另一类。⚠️ 断言写成「集合包含」而不是「恰好 3 条」是为了让**漏掉某一条**也红（只判条数的话，换掉一项仍然绿）',
      `mandatory=${mandatory.map((t) => t.scene).join(',')}`,
    );
    const orderStatusTpl = pick(list0?.list, 'user_order_status');
    assert(
      orderStatusTpl?.mandatory === false && orderStatusTpl?.enabled === false,
      '⭐「用户端常规状态推送」默认**关闭且非必推**（原型的「简化原则」）—— 这一行留着是为了让「用户为什么收不到出餐提醒」有据可查：它是设计选择，不是漏了',
      `enabled=${orderStatusTpl?.enabled} mandatory=${orderStatusTpl?.mandatory}`,
    );
    const deliveryTpl = pick(list0?.list, 'leader_delivery');
    assert(
      deliveryTpl?.channels?.length === 1 && deliveryTpl.channels[0].key === 'wechat_group',
      '⭐「团长送达通知」渠道**只有微信群**（2026-12-08 起由群机器人自动投递，不再是人工复制）；原型的「服务通知」属二期替代方案 —— 若声明成双渠道，本场景在种子里启用后必然缺订阅消息模板 ID，「已启用」与「启用闸门」就会互相矛盾',
      `channels=${deliveryTpl?.channels?.map((c) => c.key).join('+')}`,
    );

    // ---------------------------------------------------------- B. 接线状态如实标注
    const liveTpl = (list0?.list ?? []).filter((t) => t.wiring === 'live');
    const pendingTpl = (list0?.list ?? []).filter((t) => t.wiring === 'pending');
    const liveScenes = liveTpl
      .map((t) => t.scene)
      .sort()
      .join(',');
    assert(
      liveTpl.length === 12 &&
        liveScenes ===
          'building_suspend_fulfill,building_suspend_refund,commission_settled,cutoff_remind,group_open,leader_apply,leader_delivery,leader_promoted,leader_suspended,refund_result,trainee_expiring,withdraw_result' &&
        liveTpl.every((t) => String(t.consumedBy).includes('.service')),
      '⭐⭐ **接线状态如实**：**12 个场景**有真实投递点 —— `refund_result`（M3-12）·' +
        '`leader_apply`（M4-3）· `commission_settled`（M4-3）· `cutoff_remind`（F5 ——' +
        '执行口是编排端点 `POST /admin/messages/orchestrate`，与未来的「截单提醒自动跑批」' +
        '**共用同一服务方法**）· `building_suspend_fulfill` / `building_suspend_refund`' +
        '（N2 —— 执行口是 `building-admin.service.ts::notifySuspendAffected()`）·' +
        '`leader_delivery`（2026-12-08 —— 执行口是 `delivery.service.ts::notifyArrived()`，' +
        '配送单推进到 `arrived` 后按 `group_content` 渲染推企微群）·' +
        '`group_open` / `leader_promoted` / `trainee_expiring` / `leader_suspended` / `withdraw_result`' +
        '（2026-11-18 团长激活三件套，执行口在 `meal-admin.service.ts` / `promotion.service.ts` / `withdraw-admin.service.ts`）；其余 2 个仍标 `pending`。' +
        '⚠️ 里程碑 4.10 原文列的是「支付成功 / 出餐提醒 / 取餐通知 / 退款结果」，本批**刻意收窄**：' +
        '`user_order_status` 按原型「简化原则」不推、' +
        '`merchant_cook` 收件人是供应商（非用户小程序身份）—— 二者「接了也没有真实收件人」，' +
        '接了反而是假绿。**宁可如实标 pending，也不假装已贯通**',
      `live=${liveScenes || '无'} pending=${pendingTpl.length}`,
    );
    assert(
      pendingTpl.every((t) => !!t.pendingReason),
      '⭐ `pending` 必须附**具体原因**（「没有投递点」与「为什么没有」是两件事）—— 只标状态不给原因，运营仍不知道下一步该做什么',
      `缺原因=${pendingTpl.filter((t) => !t.pendingReason).length}`,
    );
    const refundTpl = pick(list0?.list, 'refund_result');
    assert(
      refundTpl?.fieldWiring?.enabled === 'live' &&
        refundTpl?.fieldWiring?.wechatTemplateId === 'live' &&
        refundTpl?.fieldWiring?.groupContent === 'record_only',
      '⭐ **字段级接线状态**：`enabled` / `wechatTemplateId` 真生效，`groupContent` 标 `record_only`（微信群文案供人工复制，不是程序行为）',
      `enabled=${refundTpl?.fieldWiring?.enabled} id=${refundTpl?.fieldWiring?.wechatTemplateId} content=${refundTpl?.fieldWiring?.groupContent}`,
    );
    assert(
      String(list0?.note ?? '').includes('微信公众平台'),
      '⭐ 页面口径明说「**微信订阅消息的实际文案由微信公众平台侧的模板定义**」—— 不写明，运营会以为改了本页文案用户就能看到新内容（本项目反复栽过的那类「给了输入框却没接上线」）',
      `note 含关键词=${String(list0?.note ?? '').includes('微信公众平台')}`,
    );

    // ---------------------------------------------------------- C. 种子状态与闸门现状
    assert(
      deliveryTpl?.enabled === true && (deliveryTpl?.blockers ?? []).length === 0,
      '⭐ 种子里**只有「团长送达通知」启用**：它只有微信群渠道（群机器人只需文案，不依赖尚未申请的微信模板 ID）—— 2026-12-08 起由 `notifyArrived` 自动投递，同样不需要订阅模板',
      `enabled=${deliveryTpl?.enabled} blockers=${deliveryTpl?.blockers?.length}`,
    );
    assert(
      (list0?.list ?? [])
        .filter((t) => t.scene !== 'leader_delivery')
        .every((t) => t.enabled === false),
      '⭐ 其余 6 个场景**均未启用** —— 一期没有微信订阅消息模板 ID，启用必然发不出去；如实显示「未启用」远好过假装已启用（M4-3 接线 `leader_apply` / `commission_settled`、F5 接线 `cutoff_remind` 之后**仍是 0**，**接线与启用是两件事**：代码接好了，配置还没到）',
      `已启用的其余场景=${
        (list0?.list ?? [])
          .filter((t) => t.scene !== 'leader_delivery' && t.enabled)
          .map((t) => t.scene)
          .join(',') || '无'
      }`,
    );
    assert(
      (refundTpl?.blockers ?? []).some((b) => b.includes('微信订阅消息模板 ID')),
      '⭐ D59 给出**启用还缺什么**（`blockers` 点名字段）—— 「不能启用」与「缺什么才能启用」是两件事，只有后者可执行',
      `blockers=${refundTpl?.blockers?.join('；') ?? '无'}`,
    );

    // ---------------------------------------------------------- D. ⭐ 启用闸门 fail-closed
    /**
     * ⚠️⚠️ **靶子为什么从 `merchant_cook` 换成 `leader_apply`**（2026-11-25 / 2026-12-03 口径）
     *
     * 本段验的是「**缺微信订阅消息模板 ID 就不许启用**」这条闸门。
     * 而 `merchant_cook` 在 `message-template.specs.ts` 里是
     * `channels: ['wechat_subscribe']` + `wiring: 'pending'`，其 `pendingReason` 明写
     * 「**这条不是「等模板下来就能开」**」—— 供应商不是本小程序的用户身份、没有 openid，
     * 订阅消息通道**结构上不可达**。于是 `missingForEnable()` 的第一条
     * （`wiring === 'pending' && channels.includes('wechat_subscribe')` ⇒ 直接判不可启用）
     * 会**永久**把它挡死：
     *   · 「补齐模板 ID 后即可启用」**恒红**（填了 ID 仍被 `wiring=pending` 挡）；
     *   · 「启用中清空模板 ID → 10001」跟着红（它其实从未启用成功）；
     *   · 更糟的是「缺模板 ID 时启用 → 10001」变成**假绿** —— 它靠的是 `wiring=pending`
     *     那条拒绝，根本没验到「缺 ID」这一条。一个结构上不可能启用的场景，
     *     拿来验「启用闸门」等于验了个空。
     *
     * 换成 `wiring: 'live'` 且含 `wechat_subscribe` 渠道的场景：`leader_apply`
     * （`team-leader.service.ts` 有真实投递点 · 种子 `enabled: 0` / `wechatTemplateId: null`）。
     * 它在 `missingForEnable()` 里只剩「缺模板 ID」这一条会拦 ⇒ 下面的断言这才**真的**
     * 在验「缺模板 ID」，而不是在验「没有投递点」。
     */
    const gateTpl = snap.leader_apply;
    assert(
      !!gateTpl?.id && gateTpl.enabled === 0 && gateTpl.wechatTemplateId === null,
      '§24 前置：启用闸门的靶子取 `leader_apply`（`wiring=live` + 订阅消息渠道 + 种子未启用/无模板 ID）—— 靶子若换回 `wiring=pending` 的场景（如 `merchant_cook`），本段全部断言退化成**验「没有投递点」**、而不是验「缺模板 ID」',
      `id=${gateTpl?.id} enabled=${gateTpl?.enabled} tplId=${gateTpl?.wechatTemplateId ?? 'NULL'}`,
    );

    const enableNoId = await call('PUT', `${TPL}/${gateTpl.id}`, {
      token: adminToken,
      body: { enabled: 1 },
    });
    assert(
      enableNoId.body?.code === 10001,
      '⭐⭐ **启用闸门 fail-closed**：缺微信模板 ID 时启用 → 10001 —— 放行的后果是页面显示「已启用」而投递必然失败，用户那边永远静默收不到，且**没有任何地方显示异常**。⚠️ 这里必须真的在验「缺模板 ID」：靶子是 `wiring=live` 的场景，故 10001 **只可能**来自缺 ID（`wiring=pending` 那条拒绝对它不成立）',
      `code=${enableNoId.body?.code} scene=leader_apply wiring=live`,
    );
    assert(
      typeof enableNoId.body?.message === 'string' &&
        enableNoId.body.message !== '' &&
        enableNoId.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(enableNoId.body?.message)}`,
    );
    assert(
      JSON.stringify(enableNoId.body?.data ?? {}).includes('微信订阅消息模板 ID') &&
        !JSON.stringify(enableNoId.body?.data ?? {}).includes('尚无代码投递点'),
      '⭐ 拒绝理由点名**缺哪个字段**（不是一个笼统的「参数错误」）—— 运营据此直接知道去填什么。⚠️ 同时断言拒绝理由里**没有**「尚无代码投递点」：那说明靶子退回了 `wiring=pending` 的场景，这条 10001 就不再是「缺 ID」的证据',
      `data=${JSON.stringify(enableNoId.body?.data ?? {}).slice(0, 160)}`,
    );

    const fillIdFirst = await call('PUT', `${TPL}/${gateTpl.id}`, {
      token: adminToken,
      body: { wechatTemplateId: 'E2E_DEMO_LEADER_APPLY_TPL' },
    });
    const thenEnable = await call('PUT', `${TPL}/${gateTpl.id}`, {
      token: adminToken,
      body: { enabled: 1 },
    });
    assert(
      fillIdFirst.body?.code === 0 && thenEnable.body?.code === 0,
      'D60 补齐必要条件后即可启用（**看的是最终状态**，不是「先启用再说」）—— 门禁不该变成死锁：对 `wiring=live` 的场景，填上模板 ID 后就必须能开',
      `fill=${fillIdFirst.body?.code} enable=${thenEnable.body?.code}`,
    );
    const enabledRow24 = readDb(
      'SELECT enabled, wechat_template_id FROM ab_message_template WHERE scene = ?',
      ['leader_apply'],
    );
    assert(
      Number(enabledRow24?.enabled) === 1 && enabledRow24?.wechat_template_id === 'E2E_DEMO_LEADER_APPLY_TPL',
      'D60 启用**落库**（不是只回一句 code=0 就算）—— `enabled=1` 与模板 ID 都要真的写进去，否则「启用成功」只是出参幻觉',
      `enabled=${enabledRow24?.enabled} tplId=${enabledRow24?.wechat_template_id}`,
    );

    const tearDownWhileOn = await call('PUT', `${TPL}/${gateTpl.id}`, {
      token: adminToken,
      body: { wechatTemplateId: null },
    });
    assert(
      tearDownWhileOn.body?.code === 10001,
      '⭐⭐ **不能「先启用、再单独拆掉条件」**：已启用状态下清空模板 ID → 10001 —— 否则可以绕过闸门，得到一个「启用但发不出」的场景（闸门按**改动后的最终状态**判，不只看本次提交的字段）',
      `code=${tearDownWhileOn.body?.code}`,
    );
    assert(
      typeof tearDownWhileOn.body?.message === 'string' &&
        tearDownWhileOn.body.message !== '' &&
        tearDownWhileOn.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(tearDownWhileOn.body?.message)}`,
    );
    const restoreApply = await call('PUT', `${TPL}/${gateTpl.id}`, {
      token: adminToken,
      body: { enabled: 0, wechatTemplateId: null },
    });
    assert(
      restoreApply.body?.code === 0,
      'D60 关闭后即可清空模板 ID（顺序反过来就合法）—— 闸门约束的是**最终状态**，不是操作次序',
      `code=${restoreApply.body?.code}`,
    );

    const emptyPatch = await call('PUT', `${TPL}/${gateTpl.id}`, {
      token: adminToken,
      body: {},
    });
    assert(
      emptyPatch.body?.code === 10001,
      'D60 空请求（三个可编辑字段一个都没传）→ 10001 —— 无意义的调用不是幂等成功，回一句「已更新」会让调用方以为改了什么',
      `code=${emptyPatch.body?.code}`,
    );
    assert(
      typeof emptyPatch.body?.message === 'string' &&
        emptyPatch.body.message !== '' &&
        emptyPatch.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(emptyPatch.body?.message)}`,
    );

    // ---------------------------------------------------------- E. 变量白名单
    const badVar = await call('PUT', `${TPL}/${snap.leader_delivery.id}`, {
      token: adminToken,
      body: { groupContent: '【ABox】{{mealDate}} 送达 {{bulidingName}}，共 {{quantity}} 份。' },
    });
    assert(
      badVar.body?.code === 10001,
      '⭐ 文案里的 `{{变量}}` 必须在**白名单**内：`{{bulidingName}}`（拼错的 `buildingName`）→ 10001 —— 写错的变量在发送时不会被替换，用户会直接看到 `{{bulidingName}}` 原文',
      `code=${badVar.body?.code}`,
    );
    assert(
      typeof badVar.body?.message === 'string' &&
        badVar.body.message !== '' &&
        badVar.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(badVar.body?.message)}`,
    );
    const okVar = await call('PUT', `${TPL}/${snap.leader_delivery.id}`, {
      token: adminToken,
      body: {
        groupContent:
          '【ABox 取餐提醒】{{mealDate}} 的午餐已于 {{arriveTime}} 送达 {{buildingName}} 楼下，共 {{quantity}} 份。',
      },
    });
    assert(
      okVar.body?.code === 0,
      'D60 合法变量写入成功（4 个变量全在白名单内）',
      `code=${okVar.body?.code}`,
    );
    const singleBrace = await call('PUT', `${TPL}/${snap.leader_delivery.id}`, {
      token: adminToken,
      body: { groupContent: '【ABox】今日共 {3} 种套餐，{{mealDate}} 送达。' },
    });
    assert(
      singleBrace.body?.code === 0,
      '变量识别的**边界**：单花括号 `{3}` 不算占位符（只有 `{{...}}` 才是）—— 否则「共 {12} 份」这类自然文本会被误判成非法变量而拒写',
      `code=${singleBrace.body?.code}`,
    );

    // ---------------------------------------------------------- F. 只读字段拒绝（不静默忽略）
    const writeScene = await call('PUT', `${TPL}/${snap.leader_delivery.id}`, {
      token: adminToken,
      body: { scene: 'hacked_scene', enabled: 1 },
    });
    assert(
      writeScene.body?.code === 10001,
      '⭐⭐ **只读字段拒绝而非静默忽略**：传 `scene` → 10001（`forbidNonWhitelisted`）—— `scene` 是代码分派投递的键，改了这条模板就再也投不出去；静默忽略更糟：调用方以为改成功了',
      `code=${writeScene.body?.code}`,
    );
    assert(
      typeof writeScene.body?.message === 'string' &&
        writeScene.body.message !== '' &&
        writeScene.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(writeScene.body?.message)}`,
    );
    const writeChannels = await call('PUT', `${TPL}/${snap.leader_delivery.id}`, {
      token: adminToken,
      body: { channels: ['wechat_subscribe'] },
    });
    assert(
      writeChannels.body?.code === 10001,
      'D60 渠道组合同样不可改（渠道是**代码事实**：代码按它决定走哪条通道）',
      `code=${writeChannels.body?.code}`,
    );
    assert(
      typeof writeChannels.body?.message === 'string' &&
        writeChannels.body.message !== '' &&
        writeChannels.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(writeChannels.body?.message)}`,
    );

    // ---------------------------------------------------------- G. 目标不存在
    const ghost = await call('PUT', `${TPL}/999999`, {
      token: adminToken,
      body: { enabled: 0 },
    });
    assert(
      ghost.body?.code === 10004,
      'D60 目标 id 不存在 → 10004（不是 10001：请求本身合法，是**资源不存在**）',
      `code=${ghost.body?.code}`,
    );
    assert(
      typeof ghost.body?.message === 'string' &&
        ghost.body.message !== '' &&
        ghost.body.message !== '业务异常',
      '错误码 10004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(ghost.body?.message)}`,
    );

    // ---------------------------------------------------------- H. 幂等 + 审计
    // ⚠️ 要用**当前值**去比，不能用 `snap`（快照是本节开始前的值，E 段已经改过文案了）——
    //    拿快照去提交，得到的是一次**真实变更**（改回快照），断言会误报。
    const curDelivery = pick((await getList())?.list, 'leader_delivery');
    const noop = await call('PUT', `${TPL}/${snap.leader_delivery.id}`, {
      token: adminToken,
      body: { groupContent: curDelivery.groupContent },
    });
    assert(
      noop.body?.code === 0 && (noop.body?.data?.changed ?? []).length === 0,
      'D60 幂等：提交与当前值相同 → `changed=[]`，不产生假变更记录（按「请求非空」就记一笔的话，审计日志会被无意义的重复提交淹没）',
      `changed=${(noop.body?.data?.changed ?? []).length}`,
    );
    // 反面对照：只验「相同返回空」是很弱的 —— 一个**恒返回空**的 diff 也能过。
    // 必须同时验「不同时报告且点名字段」，才证明回执真的在比对。
    const oneChange = await call('PUT', `${TPL}/${snap.leader_delivery.id}`, {
      token: adminToken,
      body: { groupContent: `${curDelivery.groupContent}（校对）` },
    });
    assert(
      oneChange.body?.code === 0 &&
        (oneChange.body?.data?.changed ?? []).length === 1 &&
        oneChange.body?.data?.changed?.[0]?.field === 'groupContent' &&
        oneChange.body?.data?.changed?.[0]?.before !== oneChange.body?.data?.changed?.[0]?.after,
      '⭐ 变更回执**真的在逐字段比对**：提交不同内容 → 恰好 1 项变更、点名字段、且 before≠after（与上一条配对，否则「恒返回空」的实现也能骗过测试）',
      `changed=${JSON.stringify(oneChange.body?.data?.changed ?? []).slice(0, 120)}`,
    );
    const tplLog = await waitDb(
      "SELECT action FROM ab_operation_log WHERE module = 'system' AND action = '编辑通知模板' ORDER BY id DESC LIMIT 1",
      [],
      (r) => !!r,
      { timeout: 4000 },
    );
    assert(
      !!tplLog,
      'D60 由 `@OperationLog()` 落 `ab_operation_log`（改通知开关必须能回答「谁在什么时候关掉了退款通知」）',
      `action=${tplLog?.action ?? '未落库'}`,
    );

    // ---------------------------------------------------------- I. ⭐ 真消费点（退款结果通知）
    const users24 = readRows(
      'SELECT id, openid FROM ab_user WHERE openid IS NOT NULL ORDER BY id LIMIT 2',
    );
    const b24 = readDb(
      'SELECT id, building_group_id FROM ab_building WHERE building_group_id IS NOT NULL ORDER BY id LIMIT 1',
    );
    const m24 = readDb('SELECT id FROM ab_set_meal ORDER BY id LIMIT 1');
    const a24 = readDb('SELECT id FROM ab_meal_assignment ORDER BY id LIMIT 1');
    const l24 = readDb('SELECT id FROM ab_team_leader ORDER BY id LIMIT 1');
    const ready24 = users24.length >= 2 && !!b24 && !!m24 && !!a24 && !!l24;

    assert(
      ready24,
      '§24 前置：退款通知消费点的夹具原料齐备（≥2 个有 openid 的用户 / 1 栋有楼群的楼 / 1 套餐 / 1 分配行 / 1 团长）',
      `users=${users24.length} building=${!!b24} meal=${!!m24} assign=${!!a24} leader=${!!l24}`,
    );

    if (ready24) {
      const INS24 =
        'INSERT INTO ab_order (order_no, user_id, team_leader_id, building_id, building_group_id, set_meal_id, assignment_id, meal_date, quantity, unit_price, total_amount, balance_used, discount_amount, pay_amount, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, 0, ?, ?, 0, ?, ?)';
      const addOrder24 = (no, userId) =>
        writeDb(INS24, [
          no,
          userId,
          Number(l24.id),
          Number(b24.id),
          Number(b24.building_group_id),
          Number(m24.id),
          Number(a24.id),
          D0,
          '25.80',
          '25.80',
          '25.80',
          'paid',
          `${D0} 12:00:00`,
          `${D0} 12:00:00`,
        ]);

      addOrder24(`${PREFIX24}O1`, Number(users24[0].id));
      addOrder24(`${PREFIX24}O2`, Number(users24[1].id));

      const msgMax = () =>
        Number(readDb('SELECT COALESCE(MAX(id), 0) AS m FROM ab_message')?.m ?? 0);

      // ① 场景「未启用」→ 不投递、不留日志
      const msgBefore = msgMax();
      const refund1 = await call('POST', `/admin/orders/${PREFIX24}O1/force-refund`, {
        token: adminToken,
        body: { reason: 'e2e 通知模板用例（场景未启用）' },
      });
      assert(
        refund1.body?.code === 0,
        'D11 强制退款成功（此时「退款结果通知」处于**未启用**态）',
        `code=${refund1.body?.code}`,
      );
      assert(
        msgMax() === msgBefore,
        '⭐⭐ **未启用 = 不投递且不留日志**：`ab_message` 的语义是「发过什么」，把「因为没启用所以没发」也写进去，这张表就失去了查询价值',
        `before=${msgBefore} after=${msgMax()}`,
      );

      // ② 配置并启用后 → 真投递 + 落日志
      const setTplId = await call('PUT', `${TPL}/${snap.refund_result.id}`, {
        token: adminToken,
        body: { wechatTemplateId: 'E2E_DEMO_REFUND_TPL' },
      });
      assert(
        setTplId.body?.code === 0,
        'D60 先填微信模板 ID（仍为关闭态）→ 成功',
        `code=${setTplId.body?.code}`,
      );
      const enableRefund = await call('PUT', `${TPL}/${snap.refund_result.id}`, {
        token: adminToken,
        body: { enabled: 1 },
      });
      assert(
        enableRefund.body?.code === 0,
        'D60 再启用「退款结果通知」→ 成功（**必推项**从「发不出去」变为「真会发」）',
        `code=${enableRefund.body?.code}`,
      );

      const refund2 = await call('POST', `/admin/orders/${PREFIX24}O2/force-refund`, {
        token: adminToken,
        body: { reason: 'e2e 通知模板用例（场景已启用）' },
      });
      assert(
        refund2.body?.code === 0,
        'D11 强制退款成功（「退款结果通知」**已启用**）',
        `code=${refund2.body?.code}`,
      );
      const sentRow = await waitDb(
        'SELECT id, status, template_id, payload FROM ab_message WHERE id > ? ORDER BY id DESC LIMIT 1',
        [msgBefore],
        (r) => !!r,
        { timeout: 5000 },
      );
      assert(
        !!sentRow && sentRow.status === 'success',
        '⭐⭐ **启用后真的投递了**并落 `ab_message` 日志（status=success）—— 这是本批次唯一被真实消费的字段，也正是「接线状态标 live」的事实依据',
        `found=${!!sentRow} status=${sentRow?.status}`,
      );
      assert(
        sentRow?.template_id === 'E2E_DEMO_REFUND_TPL',
        '⭐ 日志 `template_id` = 后台刚配置的值 —— 配置**真的被用上了**，不是写死在代码里的常量',
        `template_id=${sentRow?.template_id}`,
      );
      let payload24 = null;
      try {
        payload24 = sentRow?.payload ? JSON.parse(sentRow.payload) : null;
      } catch {
        payload24 = null;
      }
      assert(
        payload24?.scene === 'refund_result',
        '日志 `payload.scene` 标明来源场景（事后能回答「这条通知是哪个场景发的」，多场景共用一张日志表时这条是刚需）',
        `scene=${payload24?.scene}`,
      );

      // 清理本节订单与日志
      writeDb('DELETE FROM ab_message WHERE id > ?', [msgBefore]);
      writeDb('DELETE FROM ab_refund WHERE order_no LIKE ?', [`${PREFIX24}%`]);
      writeDb('DELETE FROM ab_order WHERE order_no LIKE ?', [`${PREFIX24}%`]);
      assert(
        msgMax() === msgBefore &&
          !readDb('SELECT id FROM ab_order WHERE order_no LIKE ?', [`${PREFIX24}%`]),
        '§24 夹具还原：本节产生的推送日志与订单已清空（`ab_message` 是**只增**表，不清理会让下次重跑的对照失去基准）',
        `msg=${msgBefore}→${msgMax()}`,
      );
    }

    // ---------------------------------------------------------- J. 权限与主体隔离
    const ok24Op = `e2e_s24op_${stamp}`;
    const ok24View = `e2e_s24view_${stamp}`;
    await call('POST', '/admin/system/accounts', {
      token: adminToken,
      body: { username: ok24Op, password: PWD, role: 'operator', realName: 'e2e 模板运营' },
    });
    await call('POST', '/admin/system/accounts', {
      token: adminToken,
      body: { username: ok24View, password: PWD, role: 'viewer', realName: 'e2e 模板只读' },
    });
    const t24Op = (await adminLogin(ok24Op, PWD)).token;
    const t24View = (await adminLogin(ok24View, PWD)).token;
    const t24Fin = (await adminLogin('finance', 'finance123')).token;

    const probeMsg7966 = await call('GET', TPL, { token: t24Op });
    assert(
      probeMsg7966.body?.code === 10003,
      'D59 `operator` → 10003（`admin-role.ts` 里 operator 的菜单**不含 `/system/*`**；接口白名单与菜单矩阵一致，否则「菜单看不到、接口却能调」）',
      '',
    );
    assert(
      typeof probeMsg7966.body?.message === 'string' &&
        probeMsg7966.body.message !== '' &&
        probeMsg7966.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg7966.body?.message)}`,
    );
    const probeMsg7971 = await call('GET', TPL, { token: t24Fin });
    assert(
      probeMsg7971.body?.code === 10003,
      'D59 `finance` → 10003（通知模板属系统管理，不在财务职责内）',
      '',
    );
    assert(
      typeof probeMsg7971.body?.message === 'string' &&
        probeMsg7971.body.message !== '' &&
        probeMsg7971.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg7971.body?.message)}`,
    );
    const probeMsg7976 = await call('GET', TPL, { token: t24View });
    assert(
      probeMsg7976.body?.code === 10003,
      '⭐ D59 `viewer` → 10003 —— 这是**反向**的「两个真相」检查：viewer 的菜单只有 4 个看板页，若他在这里被放行，说明白名单比菜单更宽（M3-11 遇到的镜像问题）',
      '',
    );
    assert(
      typeof probeMsg7976.body?.message === 'string' &&
        probeMsg7976.body.message !== '' &&
        probeMsg7976.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg7976.body?.message)}`,
    );
    assert(
      (
        await call('PUT', `${TPL}/${snap.leader_delivery.id}`, {
          token: t24Op,
          body: { enabled: 0 },
        })
      ).body?.code === 10003,
      'D60 越权写 → 10003（守卫挡在业务层之前，不是「执行了再回滚」）',
      '',
    );
    const sup24 = await adminLogin('sanweiwu', 'supplier123');
    const probeMsg7992 = await call('GET', TPL, { token: sup24.token });
    assert(
      probeMsg7992.body?.code === 10003,
      '双主体隔离：供应商 token 打 `/admin/system/*` → 10003',
      '',
    );
    assert(
      typeof probeMsg7992.body?.message === 'string' &&
        probeMsg7992.body.message !== '' &&
        probeMsg7992.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg7992.body?.message)}`,
    );
    const guest24 = await userLogin(`e2e_s24_${stamp}`);
    const probeMsg7998 = await call('GET', TPL, { token: guest24.token });
    assert(
      probeMsg7998.body?.code === 10003,
      '双主体隔离：小程序 token 打 `/admin/system/*` → 10003（C 端与后台 id 各自自增，不隔离即静默越权）',
      '',
    );
    assert(
      typeof probeMsg7998.body?.message === 'string' &&
        probeMsg7998.body.message !== '' &&
        probeMsg7998.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg7998.body?.message)}`,
    );
    const probeMsg8003 = await call('GET', TPL);
    assert(probeMsg8003.body?.code === 10002, 'D59 未登录 → 10002', '');
    assert(
      typeof probeMsg8003.body?.message === 'string' &&
        probeMsg8003.body.message !== '' &&
        probeMsg8003.body.message !== '业务异常',
      '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg8003.body?.message)}`,
    );

    // ---------------------------------------------------------- K. 夹具还原（模板是全局的）
    const restoreFail = [];
    for (const [scene, s] of Object.entries(snap)) {
      if (!s.id) continue;
      const r = await call('PUT', `${TPL}/${s.id}`, {
        token: adminToken,
        body: {
          enabled: s.enabled,
          wechatTemplateId: s.wechatTemplateId,
          groupContent: s.groupContent,
        },
      });
      if (r.body?.code !== 0) restoreFail.push(`${scene}:${r.body?.code}`);
    }
    assert(
      restoreFail.length === 0,
      'D60 夹具还原（逐条写回快照）—— 模板是**全局**的，不还原会把「退款通知已启用」这类副作用留给后续重跑',
      `失败=${restoreFail.join(',') || '无'}`,
    );
    const listEnd = await getList();
    assert(
      (listEnd?.list ?? []).every((t) => {
        const s = snap[t.scene];
        return (
          s &&
          (t.enabled ? 1 : 0) === s.enabled &&
          (t.wechatTemplateId ?? null) === s.wechatTemplateId &&
          (t.groupContent ?? null) === s.groupContent
        );
      }),
      'D60 还原校验：**全部场景**逐字段回到初始值（三项都比对 —— 少比一项就会留下脏状态，且它以「下一次偶发失败」的形式出现）',
      '',
    );
  }

  // §25 M3-13 财务端点 D33–D35（后台 P34 · 模块 M35）
  //
  // ⚠️ 本节不依赖下单窗口（同 §18–§24 纪律）：订单与佣金夹具一律直插
  //    `ab_order` / `ab_commission`。
  //
  // 本节钉死五条**不变量**（都是「以后改坏了会立刻红」的那种）：
  //   ① D33 的收入/成本/毛利与 D47 看板**逐项相等**（同一服务端函数）—— 两页数字不一致
  //      是运营最先发现、也最致命的信任问题
  //   ② D33 逐日分项之和 === 区间总额（同一份数据的两种切法，互为正反面）
  //   ③ 余额 / 冻结 / 待入账佣金是**时点量**：换 `range` 不应变化
  //   ④ D34 行内等级/费率是**结算快照**（C2），不是团长当前值
  //   ⑤ D35 真入账：余额增 + 流水落痕 + `total_orders` 不动 + 幂等 + 无归属不猜
  {
    log('\n§25 M3-13 财务端点 D33–D35');

    const D0 = bjToday();
    const D1 = addDaysStr(D0, -1);
    const PREFIX25 = `E2E25${stamp}`;
    const FIN25 = '/admin/finance';

    // ---------------------------------------------------------- A. 夹具
    const l25 = readDb(
      'SELECT id, user_id, level, total_commission, total_orders, last_order_at FROM ab_team_leader ORDER BY id LIMIT 1',
    );
    const b25 = readDb(
      'SELECT id, building_group_id FROM ab_building WHERE building_group_id IS NOT NULL ORDER BY id LIMIT 1',
    );
    const m25 = readDb('SELECT id FROM ab_set_meal ORDER BY id LIMIT 1');
    const a25 = readDb('SELECT id FROM ab_meal_assignment ORDER BY id LIMIT 1');
    const u25 = readDb('SELECT id FROM ab_user ORDER BY id LIMIT 1');
    const ready25 = !!l25 && !!b25 && !!m25 && !!a25 && !!u25;

    assert(
      ready25,
      '§25 前置：财务夹具原料齐备（1 团长 / 1 有楼群的楼 / 1 套餐 / 1 分配行 / 1 用户）',
      `leader=${!!l25} building=${!!b25} meal=${!!m25} assign=${!!a25} user=${!!u25}`,
    );

    if (ready25) {
      const uid25 = Number(l25.user_id);
      const balBefore = readDb('SELECT balance, total_in FROM ab_balance WHERE user_id = ?', [
        uid25,
      ]);
      const lBefore = readDb(
        'SELECT total_commission, total_orders, last_order_at FROM ab_team_leader WHERE id = ?',
        [Number(l25.id)],
      );

      const INS_O25 =
        'INSERT INTO ab_order (order_no, user_id, team_leader_id, building_id, building_group_id, set_meal_id, assignment_id, meal_date, quantity, unit_price, total_amount, balance_used, discount_amount, pay_amount, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, 0, ?, ?, 0, ?, ?)';
      const INS_C25 =
        'INSERT INTO ab_commission (order_id, order_no, team_leader_id, leader_level, rate, base_amount, quantity, amount, type, status, settled_at, meal_date, payout_channel, payout_batch_no, tax_withheld_amount, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)';

      const mkOrder25 = (no) =>
        writeDb(INS_O25, [
          no,
          uid25,
          Number(l25.id),
          Number(b25.id),
          Number(b25.building_group_id),
          Number(m25.id),
          Number(a25.id),
          D0,
          '25.80',
          '25.80',
          '25.80',
          'completed',
          `${D0} 12:00:00`,
          `${D0} 12:00:00`,
        ]);

      // 三条 pending 佣金：**同一团长、三个不同等级/费率快照** ——
      // 这正是「行内展示的是快照而非团长当前值」的证据（一个团长只有一个当前等级）。
      const credit25 = [
        { lv: 'trainee', rate: '0.0800', amount: '2.06' },
        { lv: 'formal', rate: '0.0900', amount: '2.32' },
        { lv: 'chief', rate: '0.1200', amount: '3.10' },
      ];
      for (let i = 0; i < credit25.length; i += 1) {
        const no = `${PREFIX25}C${i + 1}`;
        mkOrder25(no);
        const oid = Number(readDb('SELECT id FROM ab_order WHERE order_no = ?', [no])?.id ?? 0);
        const c = credit25[i];
        writeDb(INS_C25, [
          oid,
          no,
          Number(l25.id),
          c.lv,
          c.rate,
          '25.80',
          c.amount,
          'normal',
          'pending',
          D0,
          'FLEX_MANUAL',
          '0.00',
          `${D0} 12:00:00`,
          `${D0} 12:00:00`,
        ]);
      }
      // 第四条：团长档案**不存在** → D35 必须跳过并说明原因（不猜、不静默丢弃）
      writeDb(INS_C25, [
        999000001,
        `${PREFIX25}CX`,
        999999,
        'trainee',
        '0.0800',
        '25.80',
        '2.06',
        'normal',
        'pending',
        D0,
        'FLEX_MANUAL',
        '0.00',
        `${D0} 12:00:00`,
        `${D0} 12:00:00`,
      ]);

      // 库内 oracle：pending 全量 / 其中有归属的那部分（D35 出参必须与它能对上）
      const pendingOra = readDb(
        "SELECT COUNT(*) AS c, COALESCE(SUM(CAST(ROUND(amount * 100) AS INTEGER)), 0) AS s FROM ab_commission WHERE status = 'pending' AND meal_date = ?",
        [D0],
      );
      const pendingOraMine = readDb(
        "SELECT COUNT(*) AS c, COALESCE(SUM(CAST(ROUND(amount * 100) AS INTEGER)), 0) AS s FROM ab_commission WHERE status = 'pending' AND meal_date = ? AND team_leader_id = ?",
        [D0, Number(l25.id)],
      );
      assert(
        Number(pendingOra?.c ?? 0) >= 4,
        '§25 夹具：4 条 pending 佣金已入库（3 条有归属 + 1 条团长档案不存在）',
        `pending=${pendingOra?.c} sum=${pendingOra?.s}`,
      );

      // 权限矩阵用的账号（固定名 —— 每天重跑只累积 2 个，不再翻倍）
      const ok25Op = 'e2e_s25op';
      const ok25View = 'e2e_s25view';
      await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: { username: ok25Op, password: PWD, role: 'operator', realName: 'e2e 财务运营' },
      });
      await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: { username: ok25View, password: PWD, role: 'viewer', realName: 'e2e 财务只读' },
      });
      const t25Op = (await adminLogin(ok25Op, PWD)).token;
      const t25View = (await adminLogin(ok25View, PWD)).token;
      const t25Fin = (await adminLogin('finance', 'finance123')).token;

      // ---------------------------------------------------------- B. D33 资金总览
      const ov7 = await call('GET', `${FIN25}/overview?range=7d`, { token: adminToken });
      const ov7d = ov7.body?.data;
      assert(
        ov7.body?.code === 0 &&
          ov7d?.range?.range === '7d' &&
          typeof ov7d?.income?.gmvFen === 'number' &&
          typeof ov7d?.expense?.purchaseFen === 'number' &&
          typeof ov7d?.payable?.unpaidFen === 'number' &&
          typeof ov7d?.liability?.balanceFen === 'number' &&
          typeof ov7d?.profit?.grossProfitFen === 'number' &&
          Array.isArray(ov7d?.daily) &&
          Array.isArray(ov7d?.warnings) &&
          !!ov7d?.note,
        'D33 出参结构齐备（range / income / expense / payable / liability / profit / daily / warnings / note）',
        `code=${ov7.body?.code}`,
      );

      const dash7 = (await call('GET', '/admin/stats/dashboard?range=7d', { token: adminToken }))
        .body?.data;
      assert(
        ov7d?.income?.gmvFen === dash7?.metrics?.gmvFen &&
          ov7d?.income?.orderCount === dash7?.metrics?.orderCount &&
          ov7d?.expense?.commissionFen === dash7?.metrics?.commissionFen &&
          ov7d?.expense?.purchaseFen === dash7?.metrics?.purchaseFen &&
          ov7d?.profit?.grossProfitFen === dash7?.metrics?.grossProfitFen,
        '⭐⭐ D33 的收入/成本/毛利与 D47 看板**逐项相等**（同一服务端函数）—— 两页各算一套，迟早出现「财务页 ¥4,798、看板 ¥4,301」，而运营从此不再信任任何一个数',
        `gmv ${ov7d?.income?.gmvFen}/${dash7?.metrics?.gmvFen} · commission ${ov7d?.expense?.commissionFen}/${dash7?.metrics?.commissionFen} · purchase ${ov7d?.expense?.purchaseFen}/${dash7?.metrics?.purchaseFen}`,
      );

      const sumDaily = (k) => (ov7d?.daily ?? []).reduce((acc, r) => acc + Number(r[k] ?? 0), 0);
      assert(
        sumDaily('gmvFen') === ov7d?.income?.gmvFen &&
          sumDaily('commissionFen') === ov7d?.expense?.commissionFen &&
          sumDaily('purchaseFen') === ov7d?.expense?.purchaseFen,
        '⭐ D33 逐日分项之和 === 区间总额（同一份数据的两种切法）—— 分项与总额各算一套，就是「加不起来」的经典来源',
        `gmv ${sumDaily('gmvFen')}/${ov7d?.income?.gmvFen} · commission ${sumDaily('commissionFen')}/${ov7d?.expense?.commissionFen} · purchase ${sumDaily('purchaseFen')}/${ov7d?.expense?.purchaseFen}`,
      );

      assert(
        (ov7d?.daily ?? []).length === ov7d?.range?.days,
        'D33 `daily` 与区间**等长**（无单日补 0 —— 端上不必自己补齐空洞，图表不会断档）',
        `daily=${ov7d?.daily?.length} days=${ov7d?.range?.days}`,
      );

      const ov30 = (await call('GET', `${FIN25}/overview?range=30d`, { token: adminToken })).body
        ?.data;
      assert(
        ov30?.liability?.balanceFen === ov7d?.liability?.balanceFen &&
          ov30?.liability?.frozenFen === ov7d?.liability?.frozenFen &&
          !!ov30?.liability?.asOf,
        '⭐⭐ 余额 / 冻结 / 待入账佣金是**时点量**：`range` 从 7d 换到 30d 完全不变。把时点量算成区间量，会让运营把「平台此刻欠用户多少钱」读成「本期新增负债」',
        `7d=${ov7d?.liability?.balanceFen} 30d=${ov30?.liability?.balanceFen} asOf=${ov30?.liability?.asOf}`,
      );

      const ovAnchor = (
        await call('GET', `${FIN25}/overview?range=7d&date=${D1}`, { token: adminToken })
      ).body?.data;
      assert(
        ovAnchor?.range?.endDate === D1 && ovAnchor?.range?.startDate === addDaysStr(D1, -6),
        'D33 `date` 是区间**终点锚点**（起止仍由 `range` 推导，不是自由起止）：期末对账要看已经过完的那一天',
        `end=${ovAnchor?.range?.endDate} start=${ovAnchor?.range?.startDate}`,
      );

      const probeMsg8252 = await call('GET', `${FIN25}/overview?range=90d`, { token: adminToken });
      assert(
        probeMsg8252.body?.code === 10001,
        'D33 非法 `range` → 10001（**不静默回落到默认档** —— 静默回落会让运营以为看的是 90 天）',
        '',
      );
      assert(
        typeof probeMsg8252.body?.message === 'string' &&
          probeMsg8252.body.message !== '' &&
          probeMsg8252.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg8252.body?.message)}`,
      );

      // ---------------------------------------------------------- C. D34 佣金明细
      const cmAll = (
        await call('GET', `${FIN25}/commissions?date=${D0}&pageSize=100`, { token: adminToken })
      ).body?.data;
      assert(
        cmAll?.summary?.count === cmAll?.total &&
          (cmAll?.list ?? []).length > 0 &&
          typeof cmAll?.date === 'string',
        'D34 `summary` 与分页 `total` 同源（同一过滤条件的全量）—— 分页里的合计是「本页合计」，运营会拿它对账',
        `summary=${cmAll?.summary?.count} total=${cmAll?.total}`,
      );

      const cmP1 = (
        await call('GET', `${FIN25}/commissions?date=${D0}&page=1&pageSize=1`, {
          token: adminToken,
        })
      ).body?.data;
      assert(
        cmP1?.summary?.count === cmAll?.summary?.count &&
          cmP1?.summary?.netFen === cmAll?.summary?.netFen &&
          (cmP1?.list ?? []).length === 1,
        '⭐ D34 汇总**不受分页影响**（pageSize=1 时合计不变）：翻页跳 KPI 是列表页最常见的低级错觉',
        `count ${cmP1?.summary?.count}/${cmAll?.summary?.count} net ${cmP1?.summary?.netFen}/${cmAll?.summary?.netFen}`,
      );

      const byLevelSum = (cmAll?.summary?.byLevel ?? []).reduce(
        (acc, r) => acc + Number(r.amountFen ?? 0),
        0,
      );
      assert(
        byLevelSum === cmAll?.summary?.netFen && (cmAll?.summary?.byLevel ?? []).length >= 1,
        'D34 按等级拆分之和 === 佣金净额（同源可复算）',
        `byLevel=${byLevelSum} net=${cmAll?.summary?.netFen}`,
      );

      const myNos = credit25.map((_, i) => `${PREFIX25}C${i + 1}`);
      const myRows = (cmAll?.list ?? []).filter((r) => myNos.includes(r.orderNo));
      assert(
        myRows.length === 3 &&
          new Set(myRows.map((r) => r.leaderId)).size === 1 &&
          new Set(myRows.map((r) => r.leaderLevel)).size === 3 &&
          new Set(myRows.map((r) => r.rate)).size === 3,
        '⭐⭐ D34 行内 `leaderLevel` / `rate` 是**结算快照**（C2）：**同一个团长**的三条佣金分别显示见习 8% / 正式 9% / 首席 12% —— 一个团长只有一个当前等级，故这不可能是「当前值」',
        `levels=${myRows.map((r) => r.leaderLevel).join('/')} rates=${myRows.map((r) => r.rate).join('/')}`,
      );

      const cmPending = (
        await call('GET', `${FIN25}/commissions?date=${D0}&status=pending&pageSize=100`, {
          token: adminToken,
        })
      ).body?.data;
      assert(
        (cmPending?.list ?? []).length > 0 &&
          (cmPending?.list ?? []).every((r) => r.status === 'pending') &&
          Number(cmPending?.summary?.count ?? 0) >= 4,
        'D34 `status` 过滤（M3-13 登记的扩展入参）生效：待入账 = 4 条（含 1 条无归属）',
        `count=${cmPending?.summary?.count}`,
      );

      const cmKw = (
        await call('GET', `${FIN25}/commissions?date=${D0}&keyword=${PREFIX25}`, {
          token: adminToken,
        })
      ).body?.data;
      assert(
        (cmKw?.list ?? []).length >= 3 &&
          (cmKw?.list ?? []).every((r) => r.orderNo.includes(PREFIX25)),
        'D34 `keyword` 命中订单号（对账时按单号定位的常用入口）',
        `count=${cmKw?.list?.length}`,
      );

      const cmLeader = (
        await call(
          'GET',
          `${FIN25}/commissions?date=${D0}&leaderId=${Number(l25.id)}&pageSize=100`,
          {
            token: adminToken,
          },
        )
      ).body?.data;
      assert(
        (cmLeader?.list ?? []).length > 0 &&
          (cmLeader?.list ?? []).every((r) => r.leaderId === Number(l25.id)),
        'D34 `leaderId` 过滤生效',
        `count=${cmLeader?.list?.length}`,
      );

      const probeMsg8346 = await call('GET', `${FIN25}/commissions?date=${D0}&status=bad`, {
        token: adminToken,
      });
      assert(
        probeMsg8346.body?.code === 10001,
        'D34 非法 `status` → 10001（枚举白名单，不静默忽略成「全部」）',
        '',
      );
      assert(
        typeof probeMsg8346.body?.message === 'string' &&
          probeMsg8346.body.message !== '' &&
          probeMsg8346.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg8346.body?.message)}`,
      );

      // ---------------------------------------------------------- D. D35 佣金入账
      assert(
        (
          await call('POST', `${FIN25}/commissions/settle`, {
            token: t25Op,
            body: { date: D0 },
          })
        ).body?.code === 10003,
        'D35 `operator` → 10003（**两级白名单**：运营要能看资金与佣金，但「把钱记进团长余额」是资金动作，不该由运营专员拍板 —— 同 D41）',
        '',
      );
      assert(
        (await call('GET', `${FIN25}/commissions?date=${D0}`, { token: t25Op })).body?.code === 0,
        '⭐ 同一控制器内：`operator` 的 GET → 0、POST settle → 10003 —— 白名单按**方法**收窄，不是一刀切把人挡在门外',
        '',
      );

      const settle1 = (
        await call('POST', `${FIN25}/commissions/settle`, {
          token: adminToken,
          body: { date: D0 },
        })
      ).body;
      const s1 = settle1?.data;
      assert(
        settle1?.code === 0 &&
          s1?.scanned === Number(pendingOra?.c ?? -1) &&
          s1?.settled === Number(pendingOraMine?.c ?? -1) &&
          s1?.skipped === 1,
        'D35 扫描全量、只入账有归属的：`scanned` = 库里 pending 条数、`settled` = 有归属条数、无归属那条进 `skipped`（**不猜、不静默丢弃**）',
        `scanned=${s1?.scanned}/${pendingOra?.c} settled=${s1?.settled}/${pendingOraMine?.c} skipped=${s1?.skipped}`,
      );
      assert(
        s1?.amountFen === Number(pendingOraMine?.s ?? -1) &&
          s1?.quantity === Number(pendingOraMine?.c ?? -1),
        'D35 入账金额 === **库内 oracle**（同口径 SQL 独立算一遍，不是拿接口自己的数当期望值）',
        `api=${s1?.amountFen} oracle=${pendingOraMine?.s}`,
      );
      assert(
        (s1?.skippedReasons ?? []).length === 1 && /不存在/.test(String(s1?.skippedReasons?.[0])),
        'D35 跳过原因**下发给操作人**（`skippedReasons`）：脏数据不该只体现为一个数字',
        `${s1?.skippedReasons?.[0] ?? '无'}`,
      );

      const fenOf = (v) => Math.round(Number(v ?? 0) * 100);
      const balAfter = readDb('SELECT balance, total_in FROM ab_balance WHERE user_id = ?', [
        uid25,
      ]);
      assert(
        fenOf(balAfter?.balance) - fenOf(balBefore?.balance) === Number(s1?.amountFen ?? -1),
        '⭐⭐ D35 **真入账**：`ab_balance.balance` 增量 === 出参 `amountFen`（不是「返回成功但钱没动」）',
        `Δ=${fenOf(balAfter?.balance) - fenOf(balBefore?.balance)} api=${s1?.amountFen}`,
      );

      const logRows25 = readRows(
        'SELECT related_id, type, balance_after FROM ab_balance_log WHERE related_id LIKE ? ORDER BY id',
        [`${PREFIX25}C%`],
      );
      assert(
        logRows25.length === Number(pendingOraMine?.c ?? -1) &&
          logRows25.every((r) => r.type === 'commission') &&
          Number(logRows25[logRows25.length - 1]?.balance_after ?? -1) ===
            Number(balAfter?.balance ?? -2),
        '⭐ D35 每笔落一条 `ab_balance_log`（含 `balance_after` 逐步落痕），末条余额 === 账户余额 —— 账本与快照可相互验算（与 L11 / L19 同源）',
        `logs=${logRows25.length} lastAfter=${logRows25[logRows25.length - 1]?.balance_after} balance=${balAfter?.balance}`,
      );

      const lAfter = readDb(
        'SELECT total_commission, total_orders, last_order_at FROM ab_team_leader WHERE id = ?',
        [Number(l25.id)],
      );
      assert(
        String(lAfter?.total_orders ?? '') === String(lBefore?.total_orders ?? '') &&
          String(lAfter?.last_order_at ?? '') === String(lBefore?.last_order_at ?? '') &&
          fenOf(lAfter?.total_commission) - fenOf(lBefore?.total_commission) ===
            Number(s1?.amountFen ?? -1),
        '⭐⭐ 补账**只改账、不改事实**：`total_commission` 增加，但 `total_orders` / `last_order_at` 一动不动 —— 补结算不是新下单，顺手刷活跃度会污染 C2 晋级审计（按 `month_orders`）',
        `orders ${lBefore?.total_orders}→${lAfter?.total_orders} lastAtChanged=${String(lBefore?.last_order_at) !== String(lAfter?.last_order_at)}`,
      );

      const settle2 = (
        await call('POST', `${FIN25}/commissions/settle`, {
          token: adminToken,
          body: { date: D0 },
        })
      ).body;
      const balAfter2 = readDb('SELECT balance FROM ab_balance WHERE user_id = ?', [uid25]);
      // 无归属的那条**仍停在 pending** —— 这正是「不猜、不静默丢弃」的可观测后果：
      // 它不会被重复入账，也不会被悄悄改状态。故第二跑的 scanned 恒 = 1（不是 0），
      // 而 settled 恒 = 0、余额一分未变。断言必须钉这个，而不是钉 scanned=0。
      const orphanStillPending = readDb(
        "SELECT COUNT(*) AS c FROM ab_commission WHERE status = 'pending' AND meal_date = ?",
        [D0],
      );
      assert(
        settle2?.code === 0 &&
          settle2?.data?.settled === 0 &&
          Number(settle2?.data?.amountFen ?? -1) === 0 &&
          settle2?.data?.scanned === settle2?.data?.skipped &&
          Number(orphanStillPending?.c ?? -1) === Number(settle2?.data?.scanned ?? -2) &&
          fenOf(balAfter2?.balance) === fenOf(balAfter?.balance),
        '⭐⭐ D35 **幂等**：重复执行 `settled=0` / 余额一分未变，且无归属那条**仍停在 `pending`**（剩下的 `scanned` 恰好等于 `skipped`）—— 跑批补跑可以放心重复点，脏数据既不重复入账也不被静默吞掉',
        `scanned=${settle2?.data?.scanned} settled=${settle2?.data?.settled} 仍pending=${orphanStillPending?.c} Δbal=${fenOf(balAfter2?.balance) - fenOf(balAfter?.balance)}`,
      );
      assert(
        !!settle2?.data?.note && /两段式/.test(String(settle2.data.note)),
        '⭐ D35 `note` **每次都下发**（不只在 0 条时）—— 它要说明「**佣金两段式**：确认收货即计佣写 `pending`、T+1 02:00 跑批入账，故 `pending` 是每天的常态、不是故障」，否则「点了按钮 0 条」一定被当成故障报上来',
        `${String(settle2?.data?.note ?? '').slice(0, 36)}…`,
      );

      const settleFin = (
        await call('POST', `${FIN25}/commissions/settle`, {
          token: t25Fin,
          body: { date: D0 },
        })
      ).body;
      assert(
        settleFin?.code === 0,
        'D35 `finance` → 0（财务是资金动作的合法执行人；此时已无可入账的行 —— 唯一 pending 是无归属那条 → 空跑成功而非报错）',
        `code=${settleFin?.code}`,
      );

      const d35Log = await waitDb(
        "SELECT action FROM ab_operation_log WHERE module = 'finance' AND action = '佣金入账补跑' ORDER BY id DESC LIMIT 1",
        [],
        (r) => !!r,
        { timeout: 4000 },
      );
      assert(
        !!d35Log,
        'D35 由 `@OperationLog()` 落 `ab_operation_log`（把佣金记进团长余额必须能回答「谁在什么时候补的」）',
        `action=${d35Log?.action ?? '未落库'}`,
      );

      const probeMsg8487 = await call('POST', `${FIN25}/commissions/settle`, {
        body: { date: D0 },
      });
      assert(
        probeMsg8487.body?.code === 10002,
        'D35 未登录 → 10002',
        '',
      );
      assert(
        typeof probeMsg8487.body?.message === 'string' &&
          probeMsg8487.body.message !== '' &&
          probeMsg8487.body.message !== '业务异常',
        '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg8487.body?.message)}`,
      );
      const probeMsg8493 = await call('GET', `${FIN25}/overview`, { token: t25View });
      assert(
        probeMsg8493.body?.code === 10003,
        '⭐ D33 `viewer` → 10003 —— `admin-role.ts` 里 viewer 的菜单只有 4 个看板页（财务页不在其中）。白名单比菜单宽，就会造出「菜单看不到、接口却能调」',
        '',
      );
      assert(
        typeof probeMsg8493.body?.message === 'string' &&
          probeMsg8493.body.message !== '' &&
          probeMsg8493.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg8493.body?.message)}`,
      );
      const sup25 = await adminLogin('sanweiwu', 'supplier123');
      const probeMsg8499 = await call('GET', `${FIN25}/overview`, { token: sup25.token });
      assert(
        probeMsg8499.body?.code === 10003,
        '双主体隔离：供应商 token 打 `/admin/finance/*` → 10003',
        '',
      );
      assert(
        typeof probeMsg8499.body?.message === 'string' &&
          probeMsg8499.body.message !== '' &&
          probeMsg8499.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg8499.body?.message)}`,
      );

      // ---------------------------------------------------------- E. 夹具还原
      // ⚠️ 顺序：先删流水（它引用 orderNo），再删佣金与订单；最后把被 D35 真改过的
      //    余额与团长统计快照**逐字段写回** —— 不还原就等于给下一次重跑「凭空多出一笔钱」。
      writeDb('DELETE FROM ab_balance_log WHERE related_id LIKE ?', [`${PREFIX25}C%`]);
      writeDb('DELETE FROM ab_commission WHERE order_no LIKE ?', [`${PREFIX25}%`]);
      writeDb('DELETE FROM ab_order WHERE order_no LIKE ?', [`${PREFIX25}%`]);
      writeDb(
        'UPDATE ab_balance SET balance = ?, total_in = ?, version = version + 1 WHERE user_id = ?',
        [String(balBefore?.balance ?? '0.00'), String(balBefore?.total_in ?? '0.00'), uid25],
      );
      writeDb(
        'UPDATE ab_team_leader SET total_commission = ?, total_orders = ?, last_order_at = ? WHERE id = ?',
        [
          String(lBefore?.total_commission ?? '0.00'),
          Number(lBefore?.total_orders ?? 0),
          lBefore?.last_order_at ?? null,
          Number(l25.id),
        ],
      );

      const cleared25 = readDb(
        'SELECT (SELECT COUNT(*) FROM ab_commission WHERE order_no LIKE ?) AS c, (SELECT COUNT(*) FROM ab_order WHERE order_no LIKE ?) AS o, (SELECT COUNT(*) FROM ab_balance_log WHERE related_id LIKE ?) AS l',
        [`${PREFIX25}%`, `${PREFIX25}%`, `${PREFIX25}C%`],
      );
      assert(
        Number(cleared25?.c ?? -1) === 0 &&
          Number(cleared25?.o ?? -1) === 0 &&
          Number(cleared25?.l ?? -1) === 0,
        '§25 夹具还原：注入的订单 / 佣金 / 余额流水已清空，余额与团长统计快照已写回（D35 真改过余额，不还原会把「多出来的钱」留给下一次重跑）',
        `commission=${cleared25?.c} order=${cleared25?.o} log=${cleared25?.l}`,
      );
    }
  }

  // §26 M3-14 余额账户管理与调整 D38–D39（后台 P34 · 模块 M35-04）
  //
  // ⚠️ 本节不依赖下单窗口（同 §18–§25 纪律）：账户夹具直接读 `ab_balance`、直插一个新用户；
  //    D39 的**被测写入一律走 HTTP**，不由夹具代劳。
  //
  // 本节钉死六条**不变量**：
  //   ① ⭐ **D38 负债合计 === D33 资金总览的 `liability`**（必须来自同一服务端函数）。
  //      各算一套时漂移**不会报任何错**，只会让「资金总览」与「余额账户」报出不同的数。
  //   ② ⭐ 负债是**时点量**：换 `pageSize`、换 `accountType` 都不应改变它。
  //   ③ ⭐ **冻结 / 解冻不改动 `total_in` / `total_out`** —— 钱没进出平台，只是换了位置。
  //   ④ ⭐ **余额不得为负**：扣减 / 冻结越界 → `40002`；解冻越界 → `40015`
  //      （两码刻意分开：前者「钱不够花」，后者「冻结账对不上」属账实不符信号）。
  //   ⑤ ⭐ **幂等**：同键重复提交 → `10006` + 首次结果，余额一分不再动。
  //   ⑥ 每次调账在同一事务里留下：余额快照 + `ab_balance_log`
  //      （`type='adjust'`、`balance_after` 逐步落痕、`related_id` = `AJ…` 可追溯）。
  {
    log('\n§26 M3-14 余额账户管理与调整 D38–D39');

    const FIN26 = '/admin/finance';
    const PREFIX26 = `E2E26${stamp}`;
    const OPENID26 = `${PREFIX26}OPENID`;
    const fenOf26 = (v) => Math.round(Number(v ?? 0) * 100);

    // ---------------------------------------------------------- A. 夹具
    // 只用**新造用户自己的账户**做金额断言：它的余额完全由本节控制（从 0 开始），
    // 可以放心用绝对值与 Δ。种子里既有账户只用于「对账」类只读断言 ——
    // 对它做金额断言就是 #108「共享维度不能用 Δ」的翻版（别的章节会改它）。
    const nowIso26 = `${bjToday()} 10:00:00`;
    writeDb(
      'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
      [OPENID26, `${PREFIX26}新用户`, nowIso26, nowIso26],
    );
    const fresh26 = readDb('SELECT id FROM ab_user WHERE openid = ?', [OPENID26]);
    const uid26 = Number(fresh26?.id ?? 0);
    const ready26 = uid26 > 0 && !!readDb('SELECT id FROM ab_balance ORDER BY id LIMIT 1');

    assert(
      ready26,
      '§26 前置：新用户已建（`ab_balance` 尚无其行）+ 库内至少有一个既有余额账户',
      `新用户=${uid26}`,
    );

    if (ready26) {
      const bal26 = () =>
        readDb('SELECT balance, frozen, total_in, total_out FROM ab_balance WHERE user_id = ?', [
          uid26,
        ]);
      const one26 = async (uid, token) =>
        (await call('GET', `${FIN26}/balances?userId=${uid}`, { token })).body;
      const row26 = (res) => res?.data?.list?.[0] ?? null;
      const adj26 = async (body, token, idem) =>
        (await call('POST', `${FIN26}/balances/adjust`, { token, body, idem })).body;

      // 权限矩阵账号（固定名 —— 每天重跑只累积 2 个，不翻倍）
      const ok26Op = 'e2e_s26op';
      const ok26View = 'e2e_s26view';
      await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: { username: ok26Op, password: PWD, role: 'operator', realName: 'e2e 余额运营' },
      });
      await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: { username: ok26View, password: PWD, role: 'viewer', realName: 'e2e 余额只读' },
      });
      const t26Op = (await adminLogin(ok26Op, PWD)).token;
      const t26View = (await adminLogin(ok26View, PWD)).token;
      const t26Fin = (await adminLogin('finance', 'finance123')).token;

      // ---------------------------------------------------- B. D38 空视图（无账户）
      const empty26 = await one26(uid26, adminToken);
      assert(
        empty26?.code === 0 &&
          empty26?.data?.view === 'single' &&
          row26(empty26)?.hasAccount === false &&
          row26(empty26)?.balanceFen === 0 &&
          row26(empty26)?.netFen === 0 &&
          Array.isArray(empty26?.data?.logs) &&
          empty26.data.logs.length === 0,
        '⭐ D38 按 `userId` 精确查**无账户用户** → 仍返回一行 `hasAccount=false`（余额全 0）且 `logs=[]` —— 否则运营「搜不到人 → 以为查无此用户 → 不敢充值」，而 D39 恰恰支持给无账户用户首充建户',
        `code=${empty26?.code} hasAccount=${row26(empty26)?.hasAccount} logs=${empty26?.data?.logs?.length}`,
      );

      // ---------------------------------------------------- C. ⭐ 跨页对账（写入前）
      const ov26a = (await call('GET', `${FIN26}/overview`, { token: adminToken })).body?.data;
      const lb26a = (await call('GET', `${FIN26}/balances`, { token: adminToken })).body?.data;
      assert(
        !!ov26a?.liability?.asOf &&
          lb26a?.liability?.balanceFen === ov26a?.liability?.balanceFen &&
          lb26a?.liability?.frozenFen === ov26a?.liability?.frozenFen &&
          Number(lb26a?.liability?.accountCount ?? -1) > 0,
        '⭐⭐ D38 的 `liability` 与 D33 资金总览的 `liability` **逐项相等**（同一个 `FinanceService.loadLiability()`）—— 两页各算一套 `SUM(ab_balance)` 时漂移**不报任何错**，只会让运营看到两个不同的「平台欠用户多少钱」。把 D38 改回自己 SUM 会立刻红',
        `D33=${ov26a?.liability?.balanceFen}/${ov26a?.liability?.frozenFen} D38=${lb26a?.liability?.balanceFen}/${lb26a?.liability?.frozenFen}`,
      );
      assert(
        lb26a?.liability?.netFen === lb26a?.liability?.balanceFen + lb26a?.liability?.frozenFen &&
          Number(lb26a?.liability?.leaderAccountCount ?? -1) >= 0,
        'D38 `liability.netFen` = 可用 + 冻结（负债合计自洽），且下发团长账户数（时点量）',
        `net=${lb26a?.liability?.netFen} 团长账户=${lb26a?.liability?.leaderAccountCount}`,
      );

      // ---------------------------------------------------- D. 权限矩阵
      const opGet26 = await call('GET', `${FIN26}/balances`, { token: t26Op });
      assert(
        opGet26.body?.code === 0 && opGet26.body?.data?.actions?.canAdjust === false,
        '⭐ D38 类级白名单含 `operator`（运营要能看「这个用户余额为什么异常」），但 `actions.canAdjust=false` —— 它**不准调账**。`actions` 与服务端 `@Roles(...BALANCE_ADJUST_ROLES)` **共用同一角色常量**，结构上不会出现「按钮亮着、点了 10003」或反之',
        `code=${opGet26.body?.code} canAdjust=${opGet26.body?.data?.actions?.canAdjust}`,
      );
      const probeMsg8646 = await call('GET', `${FIN26}/balances`, { token: t26View });
      assert(
        probeMsg8646.body?.code === 10003,
        '⭐ D38 `viewer` → 10003 —— `admin-role.ts` 里 viewer 的菜单只有 4 个看板页（财务页不在其中）。白名单比菜单宽，就会造出「菜单看不到、接口却能调」',
        '',
      );
      assert(
        typeof probeMsg8646.body?.message === 'string' &&
          probeMsg8646.body.message !== '' &&
          probeMsg8646.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg8646.body?.message)}`,
      );
      const probeMsg8651 = await call('GET', `${FIN26}/balances`, {});
      assert(
        probeMsg8651.body?.code === 10002,
        'D38 未登录 → 10002',
        '',
      );
      assert(
        typeof probeMsg8651.body?.message === 'string' &&
          probeMsg8651.body.message !== '' &&
          probeMsg8651.body.message !== '业务异常',
        '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg8651.body?.message)}`,
      );
      const sup26 = await adminLogin('sanweiwu', 'supplier123');
      const probeMsg8657 = await call('GET', `${FIN26}/balances`, { token: sup26.token });
      assert(
        probeMsg8657.body?.code === 10003,
        '双主体隔离：供应商 token 打 `/admin/finance/balances` → 10003',
        '',
      );
      assert(
        typeof probeMsg8657.body?.message === 'string' &&
          probeMsg8657.body.message !== '' &&
          probeMsg8657.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg8657.body?.message)}`,
      );

      // ---------------------------------------------------- E. D39 四动作
      const rc26 = await adj26(
        { userId: uid26, action: 'recharge', amountFen: 10000, reason: 'e2e 首充建户' },
        adminToken,
        `${PREFIX26}R1`,
      );
      const b1 = bal26();
      assert(
        rc26?.code === 0 &&
          rc26?.data?.balanceFen === 10000 &&
          rc26?.data?.totalInFen === 10000 &&
          rc26?.data?.totalOutFen === 0 &&
          /^AJ\d{16}$/.test(String(rc26?.data?.adjustNo)) &&
          Number(rc26?.data?.logId) > 0 &&
          fenOf26(b1?.balance) === 10000 &&
          fenOf26(b1?.total_in) === 10000,
        '⭐ D39 `recharge` **首充建户**：无账户用户在充值那一刻自动建户（`ab_balance` 原本没有该行）—— 若因「无账户」而失败，「给从没下过单的用户发补偿」这条运营刚需就走不通；同时返回 `AJ…` 调整单号与流水 id 供追溯',
        `code=${rc26?.code} bal=${fenOf26(b1?.balance)} in=${fenOf26(b1?.total_in)} no=${rc26?.data?.adjustNo}`,
      );

      const dc26 = await adj26(
        { userId: uid26, action: 'deduct', amountFen: 3000, reason: 'e2e 扣减' },
        adminToken,
        `${PREFIX26}D1`,
      );
      const b2 = bal26();
      assert(
        dc26?.code === 0 &&
          dc26?.data?.balanceFen === 7000 &&
          dc26?.data?.totalOutFen === 3000 &&
          fenOf26(b2?.balance) === 7000 &&
          fenOf26(b2?.total_out) === 3000,
        'D39 `deduct`：可用余额 ↓、`total_out` ↑（扣减是真正的支出，与充值对称）',
        `bal=${fenOf26(b2?.balance)} out=${fenOf26(b2?.total_out)}`,
      );

      const fz26 = await adj26(
        { userId: uid26, action: 'freeze', amountFen: 2000, reason: 'e2e 冻结' },
        adminToken,
        `${PREFIX26}F1`,
      );
      const b3 = bal26();
      assert(
        fz26?.code === 0 &&
          fz26?.data?.balanceFen === 5000 &&
          fz26?.data?.frozenFen === 2000 &&
          fenOf26(b3?.total_in) === 10000 &&
          fenOf26(b3?.total_out) === 3000,
        '⭐⭐ D39 `freeze`：可用 ↓2000、冻结 ↑2000，而 `total_in` / `total_out` **一分未动** —— 钱没有进出平台，只是从「可用」挪到「冻结」。若把冻结记成支出，`total_out` 会随冻结/解冻来回跳，并与提现累计互相污染（L12 也刻意「申请阶段不计入累计支出」）',
        `bal=${fenOf26(b3?.balance)} frozen=${fenOf26(b3?.frozen)} in=${fenOf26(b3?.total_in)} out=${fenOf26(b3?.total_out)}`,
      );

      const uf26 = await adj26(
        { userId: uid26, action: 'unfreeze', amountFen: 500, reason: 'e2e 解冻' },
        adminToken,
        `${PREFIX26}U1`,
      );
      const b4 = bal26();
      assert(
        uf26?.code === 0 &&
          uf26?.data?.balanceFen === 5500 &&
          uf26?.data?.frozenFen === 1500 &&
          fenOf26(b4?.total_in) === 10000 &&
          fenOf26(b4?.total_out) === 3000,
        '⭐⭐ D39 `unfreeze`：可用 ↑500、冻结 ↓500，`total_in` / `total_out` 同样**不动**（与 freeze 对称）。⚠️ 没有解冻的冻结就是死钱 —— 故 `unfreeze` 是对规范「充/扣/冻」三动作的**必要补充**',
        `bal=${fenOf26(b4?.balance)} frozen=${fenOf26(b4?.frozen)} in=${fenOf26(b4?.total_in)} out=${fenOf26(b4?.total_out)}`,
      );

      // ---------------------------------------------------- F. 余额不得为负
      const overD26 = await adj26(
        { userId: uid26, action: 'deduct', amountFen: 99900, reason: 'e2e 越界扣减' },
        adminToken,
        `${PREFIX26}X1`,
      );
      const b5 = bal26();
      assert(
        overD26?.code === 40002 &&
          fenOf26(b5?.balance) === 5500 &&
          Number(overD26?.data?.availableFen ?? -1) === 5500,
        '⭐ D39 扣减超出可用额 → `40002`（fail-closed：**余额不得为负**），余额一分未动 —— 越界不是「扣到 0 为止」，且 `data.availableFen` 把「实际有多少」明确告知',
        `code=${overD26?.code} bal=${fenOf26(b5?.balance)}`,
      );
      assert(
        typeof overD26?.message === 'string' &&
          overD26.message !== '' &&
          overD26.message !== '业务异常',
        '错误码 40002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(overD26?.message)}`,
      );
      const overF26 = await adj26(
        { userId: uid26, action: 'freeze', amountFen: 99900, reason: 'e2e 越界冻结' },
        adminToken,
        `${PREFIX26}X2`,
      );
      const b6 = bal26();
      assert(
        overF26?.code === 40002 && fenOf26(b6?.frozen) === 1500 && fenOf26(b6?.balance) === 5500,
        'D39 冻结超出可用额 → `40002`（冻结也只能从**可用余额**里挪，不能凭空冻；用冻结掩盖「钱不够」会造出账面上有钱、实际调不动的账户）',
        `code=${overF26?.code} frozen=${fenOf26(b6?.frozen)}`,
      );
      assert(
        typeof overF26?.message === 'string' &&
          overF26.message !== '' &&
          overF26.message !== '业务异常',
        '错误码 40002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(overF26?.message)}`,
      );
      const overU26 = await adj26(
        { userId: uid26, action: 'unfreeze', amountFen: 99900, reason: 'e2e 越界解冻' },
        adminToken,
        `${PREFIX26}X3`,
      );
      const b7 = bal26();
      assert(
        overU26?.code === 40015 && fenOf26(b7?.balance) === 5500 && fenOf26(b7?.frozen) === 1500,
        '⭐⭐ D39 解冻超出冻结额 → **`40015`**（而非复用 `40002`）—— 两者运维含义完全不同：`40002` 是「钱不够花」（充值 / 等回款即可），`40015` 是「**冻结账对不上**」的账实不符信号，要查的是数据结构而不是让人去充钱。合成一个码就把这条线索埋掉了',
        `code=${overU26?.code} bal=${fenOf26(b7?.balance)} frozen=${fenOf26(b7?.frozen)}`,
      );
      assert(
        typeof overU26?.message === 'string' &&
          overU26.message !== '' &&
          overU26.message !== '业务异常',
        '错误码 40015 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(overU26?.message)}`,
      );

      // ---------------------------------------------------- G. ⭐ 幂等
      const IDEM26 = `${PREFIX26}IDEM`;
      const idemBody = { userId: uid26, action: 'recharge', amountFen: 111, reason: 'e2e 幂等' };
      const idem1 = await adj26(idemBody, adminToken, IDEM26);
      const bIdem1 = bal26();
      const idem2 = await adj26(idemBody, adminToken, IDEM26);
      const bIdem2 = bal26();
      assert(
        idem1?.code === 0 &&
          idem2?.code === 10006 &&
          !!idem1?.data?.adjustNo &&
          idem2?.data?.adjustNo === idem1?.data?.adjustNo &&
          fenOf26(bIdem2?.balance) === fenOf26(bIdem1?.balance),
        '⭐⭐ D39 **幂等**：同一 `Idempotency-Key` 重复提交 → `10006` + **首次结果原样返回**（`adjustNo` 相同），余额**不再增加** —— 调账没有业务单号可供判重，网络超时后重试若再加一次就是真金白银的事故',
        `code1=${idem1?.code} code2=${idem2?.code} sameNo=${idem2?.data?.adjustNo === idem1?.data?.adjustNo} Δbal=${fenOf26(bIdem2?.balance) - fenOf26(bIdem1?.balance)}`,
      );
      assert(
        typeof idem2?.message === 'string' && idem2.message !== '' && idem2.message !== '业务异常',
        '错误码 10006 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(idem2?.message)}`,
      );
      assert(
        (
          await adj26(
            { userId: uid26, action: 'recharge', amountFen: 100, reason: 'e2e 无幂等键' },
            adminToken,
            undefined,
          )
        ).code === 10001,
        'D39 **缺幂等键** → `10001`（资金接口的幂等键是**必填**，不能寄望端上自觉）',
        '',
      );

      // ---------------------------------------------------- H. 入参校验
      const bads26 = [
        [{ userId: uid26, action: 'recharge', amountFen: 0, reason: 'e2e 零金额' }, '金额 0'],
        [{ userId: uid26, action: 'recharge', amountFen: -100, reason: 'e2e 负金额' }, '负数金额'],
        [
          { userId: uid26, action: 'recharge', amountFen: 100000001, reason: 'e2e 超上限' },
          '超单笔上限',
        ],
        [{ userId: uid26, action: 'recharge', amountFen: 100, reason: 'x' }, '原因过短'],
        [{ userId: uid26, action: 'recharge', amountFen: 100 }, '缺原因'],
        [
          { userId: uid26, action: 'transfer', amountFen: 100, reason: 'e2e 非法动作' },
          '非法 action',
        ],
        [{ userId: uid26, amountFen: 100, reason: 'e2e 缺动作' }, '缺 action'],
        [{ action: 'recharge', amountFen: 100, reason: 'e2e 缺用户' }, '缺 userId'],
      ];
      let badOk26 = 0;
      for (let i = 0; i < bads26.length; i += 1) {
        const r = await adj26(bads26[i][0], adminToken, `${PREFIX26}BAD${i}`);
        if (r?.code === 10001) badOk26 += 1;
        else log(`  … 期望 10001 但得到 ${r?.code}：${bads26[i][1]}`);
      }
      assert(
        badOk26 === bads26.length,
        `D39 入参校验：${bads26.length} 组非法入参（金额 0 / 负数 / 超单笔上限 / 原因过短 / 缺原因 / 非法 action / 缺 action / 缺 userId）**全部** → 10001`,
        `${badOk26}/${bads26.length}`,
      );

      const nou26 = await adj26(
        { userId: 99999999, action: 'recharge', amountFen: 100, reason: 'e2e 不存在用户' },
        adminToken,
        `${PREFIX26}NOU`,
      );
      assert(
        nou26?.code === 10004,
        'D39 `userId` 不存在 → `10004`（余额只能挂在真实用户上，不静默建号）',
        `code=${nou26?.code}`,
      );
      assert(
        typeof nou26?.message === 'string' && nou26.message !== '' && nou26.message !== '业务异常',
        '错误码 10004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(nou26?.message)}`,
      );

      // ---------------------------------------------------- I. 无账户用户的非充值动作
      writeDb(
        'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
        [`${OPENID26}B`, `${PREFIX26}无账户`, nowIso26, nowIso26],
      );
      const ghost26 = readDb('SELECT id FROM ab_user WHERE openid = ?', [`${OPENID26}B`]);
      const gid26 = Number(ghost26?.id ?? 0);
      const gDeduct26 = await adj26(
        { userId: gid26, action: 'deduct', amountFen: 100, reason: 'e2e 无账户扣减' },
        adminToken,
        `${PREFIX26}G1`,
      );
      const gUnf26 = await adj26(
        { userId: gid26, action: 'unfreeze', amountFen: 100, reason: 'e2e 无账户解冻' },
        adminToken,
        `${PREFIX26}G2`,
      );
      assert(
        gDeduct26?.code === 40002 &&
          gDeduct26?.data?.hasAccount === false &&
          gUnf26?.code === 40015 &&
          !readDb('SELECT id FROM ab_balance WHERE user_id = ?', [gid26]),
        '⭐ D39 无账户用户做「扣减 / 解冻」→ `40002` / `40015`，且 `data.hasAccount=false` 点明原因**不是**「余额不足」而是「还没有账户」；**不会**先建一个 0 余额账户再报错（否则库里会积一堆空账户）',
        `deduct=${gDeduct26?.code} unfreeze=${gUnf26?.code} 建户=${!!readDb('SELECT id FROM ab_balance WHERE user_id = ?', [gid26])}`,
      );
      assert(
        typeof gDeduct26?.message === 'string' &&
          gDeduct26.message !== '' &&
          gDeduct26.message !== '业务异常',
        '错误码 40002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(gDeduct26?.message)}`,
      );
      assert(
        typeof gUnf26?.message === 'string' &&
          gUnf26.message !== '' &&
          gUnf26.message !== '业务异常',
        '错误码 40015 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(gUnf26?.message)}`,
      );

      // ---------------------------------------------------- J. 操作日志与账本
      const adjLog26 = await waitDb(
        "SELECT action FROM ab_operation_log WHERE module = 'finance' AND action = '余额调整' ORDER BY id DESC LIMIT 1",
        [],
        (r) => !!r,
        { timeout: 4000 },
      );
      assert(
        !!adjLog26,
        'D39 由 `@OperationLog({ module:finance, action:余额调整 })` 落 `ab_operation_log` —— 必须能回答「谁在什么时候给谁调了多少钱、为什么」',
        `action=${adjLog26?.action ?? '未落库'}`,
      );

      const logs26 = readRows(
        'SELECT type, direction, amount, balance_after, related_id, remark FROM ab_balance_log WHERE user_id = ? ORDER BY id ASC',
        [uid26],
      );
      const cur26 = bal26();
      const tail26 = logs26[logs26.length - 1];
      assert(
        logs26.length === 5 &&
          logs26.every((r) => r.type === 'adjust') &&
          JSON.stringify(logs26.map((r) => Number(r.direction))) ===
            JSON.stringify([1, -1, -1, 1, 1]) &&
          logs26.every((r) => /^AJ\d{16}$/.test(String(r.related_id))) &&
          String(tail26?.remark ?? '').includes('操作人'),
        '⭐ D39 账本自洽：5 条流水**全部** `type=adjust` 且带 `AJ…` 单号；`direction` 依次为 +1/−1/−1/+1/+1（充 / 扣 / 冻 / 解 / 幂等那条首跑）—— **冻结记 `direction=-1`** 与 L12 提现同口径；`remark` 里带操作人（用户在自己的余额明细里能看到「谁动过我的钱」）',
        `logs=${logs26.length} dirs=${JSON.stringify(logs26.map((r) => Number(r.direction)))}`,
      );
      assert(
        fenOf26(tail26?.balance_after) === fenOf26(cur26?.balance),
        '⭐⭐ 快照与账本**同源**：末条流水的 `balance_after` === 当前 `ab_balance.balance`（这正是 L11 余额与 L19 流水「可相互验算」的落点；两条写入不同步时这里必红）',
        `末条after=${fenOf26(tail26?.balance_after)} 当前=${fenOf26(cur26?.balance)}`,
      );

      // ---------------------------------------------------- K. ⭐ 写后重读对账
      const ov26b = (await call('GET', `${FIN26}/overview`, { token: adminToken })).body?.data;
      const lb26b = (await call('GET', `${FIN26}/balances`, { token: adminToken })).body?.data;
      const dBal26 =
        Number(lb26b?.liability?.balanceFen ?? 0) - Number(lb26a?.liability?.balanceFen ?? 0);
      const dFrz26 =
        Number(lb26b?.liability?.frozenFen ?? 0) - Number(lb26a?.liability?.frozenFen ?? 0);
      assert(
        lb26b?.liability?.balanceFen === ov26b?.liability?.balanceFen &&
          lb26b?.liability?.frozenFen === ov26b?.liability?.frozenFen &&
          dBal26 === 5611 &&
          dFrz26 === 1500,
        '⭐⭐ 调账**写后重读**：D38 与 D33 的负债**仍然逐项相等**，且都比调账前正好多「可用 +5611 分 / 冻结 +1500 分」（10000−3000−2000+500+111 与 2000−500）—— 「同一函数」不只是签名相同，而是两边**同时**看到本次写入',
        `Δ可用=${dBal26} Δ冻结=${dFrz26} D33=${ov26b?.liability?.balanceFen} D38=${lb26b?.liability?.balanceFen}`,
      );

      // ---------------------------------------------------- L. D38 筛选与时点量
      const p1_26 = (await call('GET', `${FIN26}/balances?pageSize=1`, { token: adminToken })).body
        ?.data;
      const p100_26 = (await call('GET', `${FIN26}/balances?pageSize=100`, { token: adminToken }))
        .body?.data;
      assert(
        p1_26?.liability?.balanceFen === p100_26?.liability?.balanceFen &&
          p1_26?.liability?.frozenFen === p100_26?.liability?.frozenFen &&
          p1_26?.liability?.accountCount === p100_26?.liability?.accountCount,
        '⭐⭐ D38 负债是**时点量**：`pageSize=1` 与 `pageSize=100` 的 `liability` **完全相同**（`total` 才随筛选/分页变化）—— 「平台还欠用户多少钱」不该因为翻页而变。把 `liability` 做成「当前页求和」是最容易犯的错',
        `p1=${p1_26?.liability?.balanceFen}/${p1_26?.liability?.accountCount} p100=${p100_26?.liability?.balanceFen}/${p100_26?.liability?.accountCount}`,
      );

      // ⚠️ `code` 在 `.body` 上、**不在** `.body.data` 里。写成 `data?.code === 0` 会恒等于
      //    `undefined === 0` —— 断言静默失败，而诊断行照旧打印出「看起来正常」的数据。
      const leaderRes26 = await call('GET', `${FIN26}/balances?accountType=leader`, {
        token: adminToken,
      });
      const userRes26 = await call('GET', `${FIN26}/balances?accountType=user`, {
        token: adminToken,
      });
      const leaderOnly26 = leaderRes26.body?.data;
      const userOnly26 = userRes26.body?.data;
      const leaderAll26 = (leaderOnly26?.list ?? []).every((r) => r.isLeader === true);
      const userAll26 = (userOnly26?.list ?? []).every((r) => r.isLeader === false);
      assert(
        leaderRes26.body?.code === 0 &&
          userRes26.body?.code === 0 &&
          (leaderOnly26?.list ?? []).length > 0 &&
          leaderAll26 &&
          userAll26 &&
          leaderOnly26?.liability?.balanceFen === p100_26?.liability?.balanceFen,
        'D38 `accountType=leader` / `user` 分流正确（`leader` 侧每行 `isLeader=true`），且**两种筛选下的 `liability` 相同** —— 它按全量算，不随账户类型缩放',
        `leader=${leaderOnly26?.list?.length}(全真=${leaderAll26}) user=${userOnly26?.list?.length}(全假=${userAll26}) liab=${leaderOnly26?.liability?.balanceFen}/${p100_26?.liability?.balanceFen}`,
      );
      const probeMsg8948 = await call('GET', `${FIN26}/balances?accountType=staff`, {
        token: adminToken,
      });
      assert(
        probeMsg8948.body?.code === 10001,
        'D38 非法 `accountType` → `10001`（不静默回落成 `all` —— 静默回落会让「筛选没生效」看起来像「没有这类账户」）',
        '',
      );
      assert(
        typeof probeMsg8948.body?.message === 'string' &&
          probeMsg8948.body.message !== '' &&
          probeMsg8948.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg8948.body?.message)}`,
      );
      const probeMsg8954 = await call('GET', `${FIN26}/balances?userId=99999999`, {
        token: adminToken,
      });
      assert(
        probeMsg8954.body?.code === 10004,
        'D38 `userId` 不存在 → `10004`（不是「返回一行空账户」—— 查无此人要能被区分出来）',
        '',
      );
      assert(
        typeof probeMsg8954.body?.message === 'string' &&
          probeMsg8954.body.message !== '' &&
          probeMsg8954.body.message !== '业务异常',
        '错误码 10004 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg8954.body?.message)}`,
      );

      const kwRes26 = await call('GET', `${FIN26}/balances?keyword=${PREFIX26}`, {
        token: adminToken,
      });
      const kw26 = kwRes26.body?.data;
      const kwHit26 = (kw26?.list ?? []).find((r) => r.userId === uid26) ?? null;
      assert(
        kwRes26.body?.code === 0 && !!kwHit26,
        'D38 `keyword` 按昵称模糊匹配到目标账户',
        `命中=${kw26?.total} 目标uid=${uid26} 样例昵称=${kwHit26?.nickname ?? '未命中'}`,
      );
      assert(
        (p100_26?.list ?? []).every((r) => !r.phoneMasked || /\*{2,}/.test(String(r.phoneMasked))),
        'D38 手机号**列表一律脱敏**（同 M3-6 纪律）—— 余额页不是查人资料的地方',
        `样本=${(p100_26?.list ?? []).find((r) => r.phoneMasked)?.phoneMasked ?? '无'}`,
      );

      // ---------------------------------------------------- M. 角色 × 动作
      const finAdj26 = await adj26(
        { userId: uid26, action: 'freeze', amountFen: 100, reason: 'e2e 财务冻结' },
        t26Fin,
        `${PREFIX26}F2`,
      );
      assert(
        finAdj26?.code === 0,
        'D39 `finance` → 0（财务是资金动作的合法执行人，与 D35 入账同一档）',
        `code=${finAdj26?.code}`,
      );
      assert(
        (
          await adj26(
            { userId: uid26, action: 'freeze', amountFen: 100, reason: 'e2e 运营越权' },
            t26Op,
            `${PREFIX26}F3`,
          )
        ).code === 10003,
        '⭐⭐ D39 `operator` → `10003` —— 类级白名单含 operator（**能看**），方法级收窄到 super_admin/admin/finance（**能改**）。「能看资金」与「能动资金」是两件事，前者是跟进问题的前提，后者是拍板',
        '',
      );

      // ---------------------------------------------------- N. single 视图完整性
      const single26 = await one26(uid26, adminToken);
      const s26 = row26(single26);
      const curF26 = bal26();
      assert(
        single26?.code === 0 &&
          single26?.data?.view === 'single' &&
          s26?.hasAccount === true &&
          s26?.balanceFen === fenOf26(curF26?.balance) &&
          s26?.frozenFen === fenOf26(curF26?.frozen) &&
          s26?.netFen === s26?.balanceFen + s26?.frozenFen &&
          (single26?.data?.logs ?? []).length > 0 &&
          (single26?.data?.logs ?? []).every((l) => !!l.typeText && !!l.createdAt),
        'D38 `view=single` 明细：账户字段与库内快照逐项一致，且**附带最近流水**（`logs` 非空、每条都有服务端给的中文 `typeText`）—— 没有流水，「他这 ¥150 是哪来的」当场答不出来，运营只能去翻后台操作日志（那是「谁调了接口」，不是「钱怎么动的」）',
        `bal=${s26?.balanceFen} frozen=${s26?.frozenFen} logs=${single26?.data?.logs?.length}`,
      );

      // ---------------------------------------------------- O. 夹具还原
      // ⚠️ 本节**只在新造用户上动钱**，故还原 = 删掉该用户及其余额行与流水。
      //    种子里既有账户**一分未改**（仅只读用于对账断言），无需写回。
      writeDb(
        'DELETE FROM ab_balance_log WHERE user_id IN (SELECT id FROM ab_user WHERE openid LIKE ?)',
        [`${PREFIX26}%`],
      );
      writeDb(
        'DELETE FROM ab_balance WHERE user_id IN (SELECT id FROM ab_user WHERE openid LIKE ?)',
        [`${PREFIX26}%`],
      );
      writeDb('DELETE FROM ab_user WHERE openid LIKE ?', [`${PREFIX26}%`]);
      const left26 = readDb(
        'SELECT (SELECT COUNT(*) FROM ab_user WHERE openid LIKE ?) AS u, (SELECT COUNT(*) FROM ab_balance WHERE user_id NOT IN (SELECT id FROM ab_user)) AS orphan',
        [`${PREFIX26}%`],
      );
      assert(
        Number(left26?.u ?? -1) === 0 && Number(left26?.orphan ?? -1) === 0,
        '§26 夹具还原：新造用户与其余额 / 流水全部清除，且**没有留下孤儿余额行** —— 余额行不还原，下一次重跑的平台负债就会凭空多出 ¥56.11，并让 D38↔D33 的对账断言在「两次读之间」产生假绿',
        `user=${left26?.u} orphan=${left26?.orphan}`,
      );
    }
  }

  // §27 M3-15 对账 D43 + 发票 D44（后台 P34 · 模块 M35-06 / M35-07）
  //
  // ⚠️ 本节不依赖下单窗口（同 §18–§26 纪律）：订单 / 支付流水 / 退款 / 应付单夹具**全部直插**。
  //
  // ⚠️ 本节使用**隔离支付日**（`bjToday() − 200 天`）：该日不可能有其它章节的数据，
  //    故汇总类断言可以取**绝对值**（不必用 Δ）。代价是必须**彻底还原**（见节末）。
  //
  // 本节钉死五条**不变量**：
  //   ① ⭐ 三角恒等式 `diffFen === orderFen − logFen`，且**五类差异逐类可被检出**
  //      （只报「不平」而不说「哪一类」，运营无从下手）。
  //   ② ⭐ `balanced` 同时要求**金额相等**与**无结构差异** —— 重复交易号 / 缺交易号
  //      可能不影响合计金额，却是重复入账的前兆。
  //   ③ ⭐ `date` 锚 = **支付日**（`anchor='paidAt'`），不是出餐日（对账对象是微信账单）。
  //   ④ ⭐⭐ **一期不许假装已与微信对平**：`channel.source='local_only'` +
  //      `billAvailable=false` + note 明说「不等于已与微信侧对平」。若把它报成
  //      「已对平」，真正的差异（微信收了钱、系统不知道）将永远不可见。
  //   ⑤ ⭐ D44 三态（`none`/`partial`/`full`）+ 开票分母**只含已付款行**。
  {
    log('\n§27 M3-15 对账 D43 + 发票 D44');

    const D27 = addDaysStr(bjToday(), -200);
    const PREFIX27 = `E2E27${stamp}`;
    const FIN27 = '/admin/finance';
    /**
     * ⚠️ 直插 datetime 必须是 **UTC 格式** `YYYY-MM-DD HH:mm:ss.SSS`：
     *    TypeORM 的 `DateUtils.mixedDateToUtcDatetimeString` 按 UTC 落库、
     *    查询参数也走同一函数。夹具若写北京时间会整体错 8 小时（本地看着「对」，
     *    换驱动或跨零点时才炸）。`02:00:00.000` UTC = 北京 10:00。
     */
    const AT27 = `${D27} 02:00:00.000`;
    /** 下一个月（`YYYY-MM`），用于 D44 的隔离月份 */
    const nextMon27 = (ym) => {
      const [y, m] = ym.split('-').map(Number);
      return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
    };
    const MON27A = D27.slice(0, 7);
    const MON27B = nextMon27(MON27A);
    const MON27C = nextMon27(MON27B);

    // ---------------------------------------------------------- A. 夹具原料
    const l27 = readDb('SELECT id, user_id FROM ab_team_leader ORDER BY id LIMIT 1');
    const b27 = readDb(
      'SELECT id, building_group_id FROM ab_building WHERE building_group_id IS NOT NULL ORDER BY id LIMIT 1',
    );
    const m27 = readDb('SELECT id FROM ab_set_meal ORDER BY id LIMIT 1');
    const a27 = readDb('SELECT id FROM ab_meal_assignment ORDER BY id LIMIT 1');
    const s27 = readDb('SELECT id, invoice_title FROM ab_supplier ORDER BY id LIMIT 1');
    const ready27 = !!l27 && !!b27 && !!m27 && !!a27 && !!s27;

    assert(
      ready27,
      '§27 前置：对账 / 发票夹具原料齐备（1 团长 / 1 有楼群的楼 / 1 套餐 / 1 分配行 / 1 供应商）',
      `leader=${!!l27} building=${!!b27} meal=${!!m27} assign=${!!a27} supplier=${!!s27}`,
    );

    if (ready27) {
      const uid27 = Number(l27.user_id);
      const supId27 = Number(s27.id);

      const INS_O27 =
        'INSERT INTO ab_order (order_no, user_id, team_leader_id, building_id, building_group_id, set_meal_id, assignment_id, meal_date, quantity, unit_price, total_amount, balance_used, discount_amount, pay_amount, status, version, paid_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, 0, ?, ?, 0, ?, ?, ?)';
      const INS_P27 =
        "INSERT INTO ab_payment_log (order_id, order_no, transaction_id, pay_amount, pay_method, status, paid_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'wxpay_jsapi', ?, ?, ?, ?)";
      const INS_R27 =
        "INSERT INTO ab_refund (refund_no, order_id, order_no, user_id, team_leader_id, apply_source, amount, reason_type, reason, status, reversed, version, refunded_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'leader', ?, 'quality', 'e2e 对账夹具', 'refunded', 0, 0, ?, ?, ?)";
      const INS_S27 =
        "INSERT INTO ab_supplier_share (share_no, share_date, meal_date, payee_type, payee_id, quantity, unit_price, amount, type, channel, status, invoice_no, paid_at, created_at, updated_at) VALUES (?, ?, ?, 'supplier', ?, 10, ?, ?, ?, 'manual', ?, ?, ?, ?, ?)";

      /** 造一张「已付款」订单并返回其 id */
      const mkOrder27 = (no, payAmount) => {
        writeDb(INS_O27, [
          no,
          uid27,
          Number(l27.id),
          Number(b27.id),
          Number(b27.building_group_id),
          Number(m27.id),
          Number(a27.id),
          D27,
          '25.80',
          '25.80',
          payAmount,
          'completed',
          AT27,
          AT27,
          AT27,
        ]);
        return Number(readDb('SELECT id FROM ab_order WHERE order_no = ?', [no])?.id ?? 0);
      };
      /** 造一条成功支付流水 */
      const mkPay27 = (orderId, no, amount, txn) =>
        writeDb(INS_P27, [orderId, no, txn, amount, 'success', AT27, AT27, AT27]);

      // ---- 六张订单，覆盖五类差异 + 一条「完全匹配」的对照组 ----
      // A1 匹配（不该出现在差异清单里）；B1 无流水；C1 少收 ¥5.80；
      // D1 缺交易号；E1/E2 共享同一交易号（重复）；F 流水无对应订单。
      const o27A = mkOrder27(`${PREFIX27}A`, '25.80');
      const o27B = mkOrder27(`${PREFIX27}B`, '25.80');
      const o27C = mkOrder27(`${PREFIX27}C`, '25.80');
      const o27D = mkOrder27(`${PREFIX27}D`, '25.80');
      const o27E1 = mkOrder27(`${PREFIX27}E1`, '25.80');
      const o27E2 = mkOrder27(`${PREFIX27}E2`, '25.80');

      mkPay27(o27A, `${PREFIX27}A`, '25.80', `${PREFIX27}TXA`);
      // B 故意不建流水
      mkPay27(o27C, `${PREFIX27}C`, '20.00', `${PREFIX27}TXC`);
      mkPay27(o27D, `${PREFIX27}D`, '25.80', null);
      mkPay27(o27E1, `${PREFIX27}E1`, '25.80', `${PREFIX27}TXDUP`);
      mkPay27(o27E2, `${PREFIX27}E2`, '25.80', `${PREFIX27}TXDUP`);
      // F：流水指向一个**不存在**的订单（微信收了钱、系统没有这笔单）
      mkPay27(999000027, `${PREFIX27}F`, '25.80', `${PREFIX27}TXF`);

      // 一笔当日已退款（只为验证退款侧被纳入 `refundFen` / `netFen`）
      writeDb(INS_R27, [
        `${PREFIX27}R1`,
        o27A,
        `${PREFIX27}A`,
        uid27,
        Number(l27.id),
        '25.80',
        AT27,
        AT27,
        AT27,
      ]);

      // ---- D44 应付单夹具：三个隔离月份 × 三态 + 一行未付款 + 一行纠错冲销 ----
      const mkShare27 = (no, date, type, status, invoiceNo, paidAt = AT27) =>
        writeDb(INS_S27, [
          no,
          date,
          date,
          supId27,
          '7.50',
          type === 'reversal' ? '-75.00' : '75.00',
          type,
          status,
          invoiceNo,
          paidAt,
          `${date} 02:00:00.000`,
          `${date} 02:00:00.000`,
        ]);

      // A 月：两行全开票 → full（另加一行 reversal，只作换票提示）
      mkShare27(`${PREFIX27}SA1`, `${MON27A}-05`, 'normal', 'success', `${PREFIX27}INV-A1`);
      mkShare27(`${PREFIX27}SA2`, `${MON27A}-06`, 'normal', 'success', `${PREFIX27}INV-A2`);
      mkShare27(`${PREFIX27}SAR`, `${MON27A}-07`, 'reversal', 'success', null);
      // B 月：一行开票、一行未开 → partial（**按行展示时完全看不出来的那个状态**）
      mkShare27(`${PREFIX27}SB1`, `${MON27B}-05`, 'normal', 'success', `${PREFIX27}INV-B1`);
      mkShare27(`${PREFIX27}SB2`, `${MON27B}-06`, 'normal', 'success', null);
      // C 月：两行都没票 → none；再加一行**未付款**（不得进开票分母）
      mkShare27(`${PREFIX27}SC1`, `${MON27C}-05`, 'normal', 'success', null);
      mkShare27(`${PREFIX27}SC2`, `${MON27C}-06`, 'normal', 'success', null);
      writeDb(INS_S27, [
        `${PREFIX27}SC3`,
        `${MON27C}-07`,
        `${MON27C}-07`,
        supId27,
        '7.50',
        '75.00',
        'normal',
        'pending',
        null,
        null,
        `${MON27C}-07 02:00:00.000`,
        `${MON27C}-07 02:00:00.000`,
      ]);

      const fix27 = readDb(
        'SELECT (SELECT COUNT(*) FROM ab_order WHERE order_no LIKE ?) AS o, (SELECT COUNT(*) FROM ab_payment_log WHERE order_no LIKE ?) AS p, (SELECT COUNT(*) FROM ab_supplier_share WHERE share_no LIKE ?) AS sh',
        [`${PREFIX27}%`, `${PREFIX27}%`, `${PREFIX27}%`],
      );
      assert(
        Number(fix27?.o ?? 0) === 6 && Number(fix27?.p ?? 0) === 6 && Number(fix27?.sh ?? 0) === 8,
        '§27 夹具：6 张订单 + 6 条支付流水（含 1 条指向不存在订单）+ 8 行应付单已入库',
        `order=${fix27?.o} pay=${fix27?.p} share=${fix27?.sh}`,
      );

      // 权限矩阵账号（固定名 —— 每天重跑只累积 2 个）
      const ok27Op = 'e2e_s27op';
      const ok27View = 'e2e_s27view';
      await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: { username: ok27Op, password: PWD, role: 'operator', realName: 'e2e 对账运营' },
      });
      await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: { username: ok27View, password: PWD, role: 'viewer', realName: 'e2e 对账只读' },
      });
      const t27Op = (await adminLogin(ok27Op, PWD)).token;
      const t27View = (await adminLogin(ok27View, PWD)).token;
      const t27Fin = (await adminLogin('finance', 'finance123')).token;

      // ================================================== B. D43 汇总与恒等式
      const rec27 = (
        await call('GET', `${FIN27}/reconciliation?date=${D27}`, { token: adminToken })
      ).body;
      const r27 = rec27?.data;
      const sum27 = r27?.summary ?? {};
      /** 6 单 × ¥25.80 */
      const ORDER_FEN27 = 6 * 2580;
      /** A1 + C1(¥20.00) + D1 + E1 + E2 + F */
      const LOG_FEN27 = 2580 + 2000 + 2580 + 2580 + 2580 + 2580;

      assert(
        rec27?.code === 0 &&
          r27?.date === D27 &&
          r27?.anchor === 'paidAt' &&
          r27?.anchorLabel === '支付日',
        "⭐ D43 `date` 锚 = **支付日**（`anchor='paidAt'` + `anchorLabel='支付日'`）—— 对账对象是微信账单、微信按支付日切日。**这是财务域里唯一一个 `date` 不指出餐日的端点**，故必须显式回显，否则运营会拿它对 D33/D34/D36 的出餐日数字（两个时间轴，不是 bug）",
        `code=${rec27?.code} date=${r27?.date} anchor=${r27?.anchor}`,
      );
      assert(
        Number(sum27.orderFen) === ORDER_FEN27 && Number(sum27.orderCount) === 6,
        `D43 订单侧 = 6 单 × ¥25.80 = ${ORDER_FEN27} 分`,
        `orderFen=${sum27.orderFen} count=${sum27.orderCount}`,
      );
      assert(
        Number(sum27.logFen) === LOG_FEN27 && Number(sum27.logCount) === 6,
        `D43 流水侧 = 6 笔成功流水（含 F 那笔**无订单**的）= ${LOG_FEN27} 分`,
        `logFen=${sum27.logFen} count=${sum27.logCount}`,
      );
      assert(
        Number(sum27.diffFen) === ORDER_FEN27 - LOG_FEN27 &&
          Number(sum27.diffFen) === Number(sum27.orderFen) - Number(sum27.logFen),
        '⭐⭐ D43 三角恒等式：`diffFen === orderFen − logFen`（= ¥5.80：B1 缺流水 +¥25.80、C1 少收 −¥5.80、F 多收 −¥25.80）—— 差额不是「算出来的另一个数」，而是两侧的直接差',
        `diffFen=${sum27.diffFen} order−log=${Number(sum27.orderFen) - Number(sum27.logFen)}`,
      );
      assert(
        Number(sum27.refundFen) === 2580 &&
          Number(sum27.refundCount) === 1 &&
          Number(sum27.netFen) === ORDER_FEN27 - 2580 &&
          Number(sum27.netFen) === Number(sum27.orderFen) - Number(sum27.refundFen),
        'D43 退款侧被纳入：`refundFen` = ¥25.80（按 `refunded_at` 切日）、`netFen` = 订单侧 − 退款（**收款与退款分开列**，净额才是真正落袋）',
        `refundFen=${sum27.refundFen} netFen=${sum27.netFen}`,
      );
      assert(
        Number(sum27.matchedCount) === 4 && Number(sum27.diffCount) === 6,
        'D43 逐笔匹配 4 单（A1 / D1 / E1 / E2 —— 金额一致即算匹配，**凭证类差异另行单独报**）· 差异 6 条（B1 + C1 + D1 + E1 + E2 + F）',
        `matched=${sum27.matchedCount} diff=${sum27.diffCount}`,
      );
      assert(
        sum27.balanced === false && Number(sum27.diffFen) !== 0,
        '⭐ `balanced=false`：金额有差（¥5.80）**且**存在结构差异 —— 两者**同时**要求才判平',
        `balanced=${sum27.balanced}`,
      );

      // ================================================== C. ⭐⭐ 渠道诚实标注
      assert(
        r27?.channel?.source === 'local_only' &&
          r27?.channel?.billAvailable === false &&
          /不等于已与微信侧对平/.test(String(r27?.channel?.note)) &&
          /微信支付账单下载/.test(String(r27?.channel?.note)),
        "⭐⭐ D43 **不许假装已与微信对平**：`channel.source='local_only'` + `billAvailable=false` + note **明写**「本页只对了本地三头、**不等于已与微信侧对平**」。一期无商户号 → 拿不到微信账单；若实现成「内部两表对平 → balanced=true」，运营会以为微信侧也平了，而真正的差异（微信收了钱、系统不知道）将**永远不可见**",
        `source=${r27?.channel?.source} billAvailable=${r27?.channel?.billAvailable}`,
      );

      // ================================================== D. 五类差异逐类命中
      const list27 = r27?.list ?? [];
      const hit27 = (no) => list27.filter((x) => x.orderNo === no);
      const stat27 = (t) =>
        Number((r27?.diffTypeStats ?? []).find((x) => x.type === t)?.count ?? -1);

      assert(
        hit27(`${PREFIX27}B`).length === 1 &&
          hit27(`${PREFIX27}B`)[0]?.type === 'order_paid_no_log' &&
          hit27(`${PREFIX27}B`)[0]?.orderFen === 2580 &&
          hit27(`${PREFIX27}B`)[0]?.logFen === null &&
          stat27('order_paid_no_log') === 1,
        '⭐ 差异①`order_paid_no_log`（订单说付了、账上没有）：B1 命中，`logFen=null` —— 微信回调丢失时**最该抓**的一类（钱可能真的没到，或者到了系统不知道）',
        `hits=${hit27(`${PREFIX27}B`).length} type=${hit27(`${PREFIX27}B`)[0]?.type}`,
      );
      assert(
        hit27(`${PREFIX27}C`).length === 1 &&
          hit27(`${PREFIX27}C`)[0]?.type === 'amount_mismatch' &&
          hit27(`${PREFIX27}C`)[0]?.diffFen === 580,
        '⭐ 差异②`amount_mismatch`：C1 应付 ¥25.80 / 实收 ¥20.00，`diffFen=580`（**带符号差额**，方向与 `summary.diffFen` **一致**（订单侧 − 流水侧）：正数 = 少收）',
        `diff=${hit27(`${PREFIX27}C`)[0]?.diffFen}`,
      );
      assert(
        hit27(`${PREFIX27}D`).length === 1 &&
          hit27(`${PREFIX27}D`)[0]?.type === 'no_transaction_id' &&
          hit27(`${PREFIX27}D`)[0]?.logFen === 2580,
        '⭐ 差异③`no_transaction_id`：D1 本地记成功但**无微信交易号** —— 金额对得上，但缺的是**凭证**（不能作为税前扣除凭证）',
        `type=${hit27(`${PREFIX27}D`)[0]?.type}`,
      );
      assert(
        hit27(`${PREFIX27}E1`).length === 1 &&
          hit27(`${PREFIX27}E2`).length === 1 &&
          hit27(`${PREFIX27}E1`)[0]?.type === 'duplicate_transaction' &&
          hit27(`${PREFIX27}E2`)[0]?.type === 'duplicate_transaction' &&
          stat27('duplicate_transaction') === 2,
        '⭐ 差异④`duplicate_transaction`：E1/E2 共享同一微信交易号，**两条都被列出**（每条一个 `transactionId` 冗余、可直接对账）—— 金额完全一致却仍未平：这正是「只比金额」会漏掉、而「重复入账」一定会留下痕迹的那类',
        `e1=${hit27(`${PREFIX27}E1`)[0]?.type} e2=${hit27(`${PREFIX27}E2`)[0]?.type}`,
      );
      assert(
        list27.filter((x) => x.type === 'log_success_no_order').length === 1 &&
          list27.find((x) => x.type === 'log_success_no_order')?.orderFen === null &&
          stat27('log_success_no_order') === 1,
        '⭐ 差异⑤`log_success_no_order`：F 那笔成功流水指向**不存在的订单**（微信收了钱、系统没有这笔单）—— `orderFen=null` 表明它只存在于账的一侧',
        `count=${stat27('log_success_no_order')}`,
      );
      assert(
        hit27(`${PREFIX27}A`).length === 0,
        '⭐ 对照组：A1（金额一致 + 有交易号 + 交易号唯一）**不出现在差异清单里** —— 「只列差异」是这一页的全部价值（否则就是又一个流水列表）',
        `hits=${hit27(`${PREFIX27}A`).length}`,
      );
      assert(
        list27.length > 0 &&
          list27.every((x) => typeof x.nextAction === 'string' && x.nextAction.length > 10),
        '每条差异都带服务端下发的 `nextAction`（**人话的下一步**）—— 「对账不平」四个字无法执行，「去商户平台按订单号查该笔是否真实收款」可以',
        `list=${list27.length}`,
      );
      assert(
        typeof r27?.note === 'string' &&
          /不提供「一键平账」/.test(r27.note) &&
          /支付日/.test(r27.note),
        'D43 `note` 明写「**刻意不提供一键平账**」（对账的作用是暴露差异，不是把差异抹掉）与「`date` 是支付日」',
        '',
      );

      // ================================================== E. D43 权限与入参
      assert(
        (await call('GET', `${FIN27}/reconciliation?date=${D27}`, { token: t27Fin })).body?.code ===
          0,
        'D43 类级白名单含 `finance`（财务做对账是本职）',
        '',
      );
      assert(
        (await call('GET', `${FIN27}/reconciliation?date=${D27}`, { token: t27Op })).body?.code ===
          0,
        'D43 类级白名单含 `operator`（运营要能跟进「今天哪几笔对不上」）—— 且它是**纯读**接口，不额外收窄（不改一分钱）',
        '',
      );
      const probeMsg9374 = await call('GET', `${FIN27}/reconciliation?date=${D27}`, {
        token: t27View,
      });
      assert(
        probeMsg9374.body?.code === 10003,
        'D43 `viewer` → 10003（`admin-role.ts` 里 viewer 的菜单只有 4 个看板页）',
        '',
      );
      assert(
        typeof probeMsg9374.body?.message === 'string' &&
          probeMsg9374.body.message !== '' &&
          probeMsg9374.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg9374.body?.message)}`,
      );
      const probeMsg9380 = await call('GET', `${FIN27}/reconciliation`, {});
      assert(
        probeMsg9380.body?.code === 10002,
        'D43 未登录 → 10002',
        '',
      );
      assert(
        typeof probeMsg9380.body?.message === 'string' &&
          probeMsg9380.body.message !== '' &&
          probeMsg9380.body.message !== '业务异常',
        '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg9380.body?.message)}`,
      );
      const sup27 = await adminLogin('sanweiwu', 'supplier123');
      const probeMsg9386 = await call('GET', `${FIN27}/reconciliation`, { token: sup27.token });
      assert(
        probeMsg9386.body?.code === 10003,
        '双主体隔离：供应商 token 打 `/admin/finance/reconciliation` → 10003',
        '',
      );
      assert(
        typeof probeMsg9386.body?.message === 'string' &&
          probeMsg9386.body.message !== '' &&
          probeMsg9386.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg9386.body?.message)}`,
      );
      const probeMsg9391 = await call('GET', `${FIN27}/reconciliation?date=2026-13-01`, {
        token: adminToken,
      });
      assert(
        probeMsg9391.body?.code === 10001,
        'D43 非法日期（`2026-13-01`）→ 10001（**不是**静默当成今天 —— 那样运营会以为自己在看 13 月的数据）',
        '',
      );
      assert(
        typeof probeMsg9391.body?.message === 'string' &&
          probeMsg9391.body.message !== '' &&
          probeMsg9391.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg9391.body?.message)}`,
      );

      // ================================================== F. D44 发票三态
      const inv27 = async (qs) =>
        (await call('GET', `${FIN27}/invoices?${qs}`, { token: adminToken })).body;
      const invA = await inv27(`supplierId=${supId27}&month=${MON27A}`);
      const rowA = invA?.data?.list?.[0];
      assert(
        invA?.code === 0 &&
          rowA?.status === 'full' &&
          rowA?.statusText === '已开票' &&
          rowA?.paidAmountFen === 15000 &&
          rowA?.invoicedFen === 15000 &&
          rowA?.uninvoicedFen === 0 &&
          rowA?.invoiceNos?.length === 2 &&
          rowA?.reversalFen === -7500,
        '⭐⭐ D44 三态之 `full`：A 月两行应付**全开票** → `已开票`、`uninvoicedFen=0`、`invoiceNos` 两条；⭐ 同时下发的 `reversalFen=-7500` 是当月纠错冲销额（**冲销行不进开票分母**，但必须提示「若已按原金额开票需另行换票」）',
        `status=${rowA?.status} paid=${rowA?.paidAmountFen} inv=${rowA?.invoicedFen} rev=${rowA?.reversalFen}`,
      );
      const invB = await inv27(`supplierId=${supId27}&month=${MON27B}`);
      const rowB = invB?.data?.list?.[0];
      assert(
        rowB?.status === 'partial' &&
          rowB?.statusText === '部分开票' &&
          rowB?.invoicedFen === 7500 &&
          rowB?.uninvoicedFen === 7500,
        '⭐⭐ D44 三态之 `partial`（**本页存在的理由**）：B 月两行只开了一张票 → `部分开票`。⚠️ 若按**单条应付行**展示，运营看到的是「同一发票号重复出现」，**完全看不出**「这家这个月只开了一半」',
        `status=${rowB?.status} inv=${rowB?.invoicedFen} unin=${rowB?.uninvoicedFen}`,
      );
      const invC = await inv27(`supplierId=${supId27}&month=${MON27C}`);
      const rowC = invC?.data?.list?.[0];
      assert(
        rowC?.status === 'none' &&
          rowC?.statusText === '未开票' &&
          rowC?.paidAmountFen === 15000 &&
          rowC?.uninvoicedFen === 15000 &&
          rowC?.paidRowCount === 2 &&
          rowC?.unpaidRowCount === 1 &&
          rowC?.unpaidAmountFen === 7500,
        '⭐⭐ D44 三态之 `none` + **分母只含已付款**：C 月两行已付全未开票 → `未开票`；第三行是 **pending（未付款）**，只进 `unpaidAmountFen` / `unpaidRowCount`，**不进开票分母** —— 未付款就要票供应商不会给，且让它进分母会把「刚出单的日子」渲染成满屏未开票，把真正该催的欠票淹没',
        `status=${rowC?.status} paid=${rowC?.paidAmountFen} unpaid=${rowC?.unpaidAmountFen}`,
      );
      assert(
        rowC?.paidAmountFen === rowC?.invoicedFen + rowC?.uninvoicedFen &&
          invC?.data?.summary?.paidAmountFen ===
            Number(invC?.data?.summary?.invoicedFen) + Number(invC?.data?.summary?.uninvoicedFen),
        'D44 恒等式：`paidAmountFen === invoicedFen + uninvoicedFen`（行内 + 汇总两侧都自洽）',
        `行=${rowC?.paidAmountFen}/${rowC?.invoicedFen}/${rowC?.uninvoicedFen}`,
      );
      assert(
        rowA?.titleMissing === (rowA?.invoiceTitle === null) &&
          typeof rowA?.overdue === 'boolean' &&
          Number(invA?.data?.summary?.overdueDays) > 0,
        'D44 下发 `titleMissing`（未登记开票抬头 → 引导去 D28 补，**没有抬头票开不出来**）、`overdue` 与 `overdueDays`（已付超 N 天仍无票 = 税务风险）',
        `title=${rowA?.invoiceTitle} missing=${rowA?.titleMissing} overdueDays=${invA?.data?.summary?.overdueDays}`,
      );
      const invP1 = await inv27(`supplierId=${supId27}&month=${MON27C}&pageSize=1`);
      assert(
        Number(invP1?.data?.summary?.uninvoicedFen) ===
          Number(invC?.data?.summary?.uninvoicedFen) &&
          Number(invP1?.data?.summary?.paidAmountFen) ===
            Number(invC?.data?.summary?.paidAmountFen),
        'D44 `summary` 取**筛选后全量**、不受 `pageSize` 影响（与 D8/D34/D36/D40 同一约定）—— 否则运营翻到第 2 页会发现合计变小',
        `p1=${invP1?.data?.summary?.uninvoicedFen} 全量=${invC?.data?.summary?.uninvoicedFen}`,
      );
      assert(
        (await inv27(`supplierId=${supId27}&month=${MON27C}&status=partial`)).data?.list?.length ===
          0 &&
          (await inv27(`supplierId=${supId27}&month=${MON27B}&status=partial`)).data?.list
            ?.length === 1,
        'D44 `status` 是**派生值**（库里只有 pending/success），故**必须先聚合后筛**：C 月筛 `partial` → 0 行、B 月筛 `partial` → 1 行',
        '',
      );
      const probeMsg9469 = await call('GET', `${FIN27}/invoices?status=nope`, {
        token: adminToken,
      });
      const probeMsg9469b = await call('GET', `${FIN27}/invoices?month=2026-13`, {
        token: adminToken,
      });
      assert(
        probeMsg9469.body?.code === 10001 && probeMsg9469b.body?.code === 10001,
        'D44 非法枚举 / 非法月份 → 10001（**不静默回落成「全部」** —— 回落会让运营以为自己看的是「未开票」，实际是全部，从而漏催一批票）',
        '',
      );
      assert(
        typeof probeMsg9469.body?.message === 'string' &&
          probeMsg9469.body.message !== '' &&
          probeMsg9469.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg9469.body?.message)}`,
      );
      assert(
        typeof probeMsg9469b.body?.message === 'string' &&
          probeMsg9469b.body.message !== '' &&
          probeMsg9469b.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg9469b.body?.message)}`,
      );
      const probeMsg9477 = await call('GET', `${FIN27}/invoices`, { token: t27View });
      const probeMsg9477b = await call('GET', `${FIN27}/invoices`, {});
      const probeMsg9477c = await call('GET', `${FIN27}/invoices`, { token: sup27.token });
      assert(
        (await call('GET', `${FIN27}/invoices`, { token: t27Fin })).body?.code === 0 &&
          (await call('GET', `${FIN27}/invoices`, { token: t27Op })).body?.code === 0 &&
          probeMsg9477.body?.code === 10003 &&
          probeMsg9477b.body?.code === 10002 &&
          probeMsg9477c.body?.code === 10003,
        'D44 权限矩阵与 D43 一致（finance / operator 可读 · viewer 10003 · 未登录 10002 · 供应商 10003）—— 催票是 `finance` 角色的日常工作，故 `/finance/invoices` 同时进了 `ADMIN_MENU_KEYS` 与 finance 角色菜单',
        '',
      );
      assert(
        typeof probeMsg9477.body?.message === 'string' &&
          probeMsg9477.body.message !== '' &&
          probeMsg9477.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg9477.body?.message)}`,
      );
      assert(
        typeof probeMsg9477b.body?.message === 'string' &&
          probeMsg9477b.body.message !== '' &&
          probeMsg9477b.body.message !== '业务异常',
        '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg9477b.body?.message)}`,
      );
      assert(
        typeof probeMsg9477c.body?.message === 'string' &&
          probeMsg9477c.body.message !== '' &&
          probeMsg9477c.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(probeMsg9477c.body?.message)}`,
      );

      // ================================================== G. 夹具还原
      //
      // ⚠️ D27 是**隔离日**，但夹具必须清干净：`ab_supplier_share` 的隔离月份行若不删，
      //    下次重跑时「同一供应商 × 同一月」的组会与本轮数据混在一起，`full`/`partial`
      //    /`none` 三种状态全部串味（比如此轮的 `partial` 行会让下轮的 `full` 变成 `partial`）。
      writeDb('DELETE FROM ab_payment_log WHERE order_no LIKE ? OR order_id = ?', [
        `${PREFIX27}%`,
        999000027,
      ]);
      writeDb('DELETE FROM ab_refund WHERE refund_no LIKE ?', [`${PREFIX27}%`]);
      writeDb('DELETE FROM ab_order WHERE order_no LIKE ?', [`${PREFIX27}%`]);
      writeDb('DELETE FROM ab_supplier_share WHERE share_no LIKE ?', [`${PREFIX27}%`]);
      const left27 = readDb(
        'SELECT (SELECT COUNT(*) FROM ab_order WHERE order_no LIKE ?) AS o, (SELECT COUNT(*) FROM ab_payment_log WHERE order_no LIKE ? OR order_id = ?) AS p, (SELECT COUNT(*) FROM ab_refund WHERE refund_no LIKE ?) AS r, (SELECT COUNT(*) FROM ab_supplier_share WHERE share_no LIKE ?) AS s',
        [`${PREFIX27}%`, `${PREFIX27}%`, 999000027, `${PREFIX27}%`, `${PREFIX27}%`],
      );
      assert(
        Number(left27?.o ?? -1) === 0 &&
          Number(left27?.p ?? -1) === 0 &&
          Number(left27?.r ?? -1) === 0 &&
          Number(left27?.s ?? -1) === 0,
        '§27 夹具还原：订单 / 支付流水 / 退款 / 应付单全部清除 —— 应付单不删，下一次重跑三种开票状态会互相串味（本轮 `partial` 会把下轮 `full` 拉成 `partial`）',
        `o=${left27?.o} p=${left27?.p} r=${left27?.r} s=${left27?.s}`,
      );
    }
  }

  // ==========================================================================
  // §28 M4-1 日切链路（调度基座 + 4.1 开团 / 4.2 截单 / 4.3 配送单）
  //
  // ⚠️ 本节**不依赖下单窗口**（同 §18–§27 纪律）：订单 / 分配行夹具**全部直插**，
  //    三个任务一律经**补跑接口**用**显式日期**驱动 —— 不等真实时刻、不依赖 cron 触发。
  //
  // ⚠️ 本节使用四个**隔离出餐日**（避开其它章节用过的 today ± {1,10,60,90,200,365}）：
  //    · D28F = today + 130  未来日 → 「开团」正例（未过截单才允许上架）
  //    · D28P = today − 205  过去日 → 「截单」+「配送单」（须已过截单时刻才跑得动）
  //    · D28X = today − 212  过去日 → 「已过截单即拒绝开团」（其分配行须保持 pending）
  //    · D28W = today − 190  过去日 → 「配送单可信度告警」（有单却一单没截 → 必须报警）
  //    隔离日的意义：汇总类断言可以取**绝对值**而非差值；代价是必须**彻底还原**（见节末）。
  //
  // 本节钉死九条不变量：
  //   ① ⭐ **同刻不同日**是声明式防线：`meal-publish` 与 `auto-confirm` 的 cron 完全相同
  //      （14:00），但 `dateKind` 分别是「次日」与「当日」—— 必须由接口如实下发。
  //      这是 M4 头号陷阱：cron 只写「几点跑」、不写「动哪一天」，写反了照样编译通过、
  //      甚至部分断言仍然是绿的。
  //   ② M4-2 后任务全部实装（现 11 个，含 11-18 `trainee-warn`、12-17 `withdraw-transfer-reconcile`；`implemented=true` + `pendingNote=null`）——
  //      `implemented` 是执行口 `runners.has()` 的**派生值**、不是手写常量：
  //      将来只往声明表加任务却不写执行口，接口会**如实降级**为未实装，
  //      而不是让「只打了一行日志」的占位任务冒充已上线。
  //   ③ ⭐ 补跑与跑批**共用同一执行口**：不传日期时按声明表推导，与跑批同一天。
  //   ④ ⭐ 截单三分支一次跑全：未支付→`cancelled`（**且解冻余额**）、已支付→`cut_off`
  //      （不可逆）、备料量基数**定格**。第三项是本次修的真实缺口 —— `sold_count`
  //      全仓无累加点，跑批推给供应商的份数此前**恒为 0**，而没有任何地方会报错。
  //   ⑤ ⭐ 备料量**不含**未支付 / 已取消，否则供应商按虚数备货。
  //   ⑥ ⭐ 生产计划按**截单后定格**的量覆盖：截单前生成的「预估」必须被「承诺」取代。
  //   ⑦ ⭐ 开团**已过截单即整批不动**：上架了用户也下不了单，静默置 `active` 会做出
  //      「看起来开了团、实际没人能下单」的假象。
  //   ⑧ ⭐ 跑批路径（**无 HTTP 请求**）也必须落 `ab_operation_log`（source=system）——
  //      全局拦截器在这条路上不生效，否则状态机 §2.1.5「每次迁移留痕」是空的。
  //   ⑨ ⭐ 三个任务重复触发**都不产生重复数据**；配送单**不覆盖**已存在行
  //      （司机 / 车牌是人工录入的，跑批抹掉就找不回来 —— 当前也没有修正入口）。
  // ==========================================================================
  {
    log('\n§28 M4-1 日切链路（调度基座 + 开团 / 截单 / 配送单）');

    const SCH28 = '/admin/schedule';
    const PREFIX28 = `E2E28${stamp}`;
    const D28F = addDaysStr(bjToday(), 130);
    const D28P = addDaysStr(bjToday(), -205);
    const D28X = addDaysStr(bjToday(), -212);
    const D28W = addDaysStr(bjToday(), -190);
    /** 直插 datetime 一律 **UTC** 格式（理由同 §27：TypeORM 按 UTC 落库与查询） */
    const AT28 = `${bjToday()} 02:00:00.000`;

    // ---------------------------------------------------------- A. 夹具原料
    // 模板分配行必须同时满足：有「加工场所」（否则聚合不出计划）+ 有菜品明细
    // + 明细的 `supplier_id` 齐全（否则聚合会造出 `supplier_id=NULL` 的行 → 建表约束报错）
    const tpl28 = readDb(
      `SELECT a.building_group_id AS gid, a.set_meal_id AS smid, a.distribution_center_id AS dcid, b.id AS bid
         FROM ab_meal_assignment a
         JOIN ab_building b ON b.building_group_id = a.building_group_id
        WHERE a.distribution_center_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM ab_set_meal_item i WHERE i.set_meal_id = a.set_meal_id)
          AND NOT EXISTS (SELECT 1 FROM ab_set_meal_item i WHERE i.set_meal_id = a.set_meal_id AND i.supplier_id IS NULL)
        ORDER BY a.id LIMIT 1`,
    );
    const grp28 = tpl28
      ? readDb('SELECT id, name FROM ab_building_group WHERE id <> ? ORDER BY id LIMIT 1', [
          tpl28.gid,
        ])
      : null;
    const bld28 = grp28
      ? readDb('SELECT id FROM ab_building WHERE building_group_id = ? ORDER BY id LIMIT 1', [
          grp28.id,
        ])
      : null;
    const l28 = readDb('SELECT id, user_id FROM ab_team_leader ORDER BY id LIMIT 1');
    const openid28 = `${PREFIX28}u`;

    assert(
      !!tpl28 && !!grp28 && !!bld28 && !!l28,
      '§28 前置：日切夹具原料齐备（1 个「有加工场所 + 菜品明细齐全」的分配模板 / 2 个楼群 / 1 团长）',
      `tpl=${!!tpl28} grp=${Number(grp28?.id)} bld=${Number(bld28?.id)} leader=${!!l28}`,
    );

    if (tpl28 && grp28 && bld28 && l28) {
      const G28A = Number(tpl28.gid);
      const G28B = Number(grp28.id);
      const B28A = Number(tpl28.bid);
      const SM28 = Number(tpl28.smid);
      const DC28 = Number(tpl28.dcid);
      const L28 = Number(l28.id);

      // 夹具用户**专供**解冻断言：不能借用既有团长账号 —— 它可能已有余额行，
      // 事后删除会把别人的账一起抹掉（§26 的同一条教训）。
      writeDb(
        'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
        [openid28, `${PREFIX28}日切用户`, AT28, AT28],
      );
      const uid28 = Number(readDb('SELECT id FROM ab_user WHERE openid = ?', [openid28])?.id ?? 0);
      // 账户里先摆好 5.80 的**冻结**（模拟「下单冻结（余额抵扣）」的落点）
      writeDb(
        "INSERT INTO ab_balance (user_id, balance, frozen, total_in, total_out, version, created_at, updated_at) VALUES (?, '0.00', '5.80', '0.00', '0.00', 0, ?, ?)",
        [uid28, AT28, AT28],
      );

      const INS_A28 =
        'INSERT INTO ab_meal_assignment (meal_date, building_group_id, set_meal_id, distribution_center_id, status, publish_at, cutoff_at, sold_count, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?)';
      const mkAssign28 = (date, gid, status) => {
        writeDb(INS_A28, [date, gid, SM28, DC28, status, AT28, AT28]);
        return Number(
          readDb(
            'SELECT id FROM ab_meal_assignment WHERE meal_date = ? AND building_group_id = ?',
            [date, gid],
          )?.id ?? 0,
        );
      };

      mkAssign28(D28F, G28A, 'pending'); // 开团正例 ×2
      mkAssign28(D28F, G28B, 'pending');
      const aP28 = mkAssign28(D28P, G28A, 'active'); // 截单 / 配送：有单
      mkAssign28(D28P, G28B, 'active'); //                   G28B 一单没有
      const aX28 = mkAssign28(D28X, G28A, 'pending'); // 已过截单拒绝开团（须保持 pending）
      const aW28 = mkAssign28(D28W, G28A, 'active'); // 可信度告警：有「已支付但未截单」的单

      const INS_O28 =
        'INSERT INTO ab_order (order_no, user_id, team_leader_id, building_id, building_group_id, set_meal_id, assignment_id, meal_date, quantity, unit_price, total_amount, balance_used, discount_amount, pay_amount, status, version, paid_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?)';
      const mkOrder28 = (no, date, assignId, status, qty, balanceUsedFen = 0) => {
        const total = qty * 25.8;
        writeDb(INS_O28, [
          no,
          uid28,
          L28,
          B28A,
          G28A,
          SM28,
          assignId,
          date,
          qty,
          '25.80',
          total.toFixed(2),
          (balanceUsedFen / 100).toFixed(2),
          (total - balanceUsedFen / 100).toFixed(2),
          status,
          status === 'pending_pay' ? null : AT28,
          AT28,
          AT28,
        ]);
        return Number(readDb('SELECT id FROM ab_order WHERE order_no = ?', [no])?.id ?? 0);
      };

      // 截单夹具：未支付 ×2（其一有余额冻结）/ 已支付 ×2（共 5 份）/ 已取消 ×9 份
      const o28P1 = mkOrder28(`${PREFIX28}P1`, D28P, aP28, 'pending_pay', 2, 580);
      const o28P2 = mkOrder28(`${PREFIX28}P2`, D28P, aP28, 'pending_pay', 1);
      const o28P3 = mkOrder28(`${PREFIX28}P3`, D28P, aP28, 'paid', 3);
      const o28P4 = mkOrder28(`${PREFIX28}P4`, D28P, aP28, 'paid', 2);
      mkOrder28(`${PREFIX28}P5`, D28P, aP28, 'cancelled', 9);
      // 告警夹具：已支付、但**没有**任何 cut_off 订单
      mkOrder28(`${PREFIX28}W1`, D28W, aW28, 'paid', 4);

      // ------------------------------------------------------ B. 调度基座：时刻表
      const sched28 = await call('GET', SCH28, { token: adminToken });
      const rows28 = sched28.body?.data?.list ?? [];
      const t28 = (n) => rows28.find((r) => r.task === n) ?? null;
      assert(
        sched28.body?.code === 0 && rows28.length === 11,
        '§28 时刻表一次列出全部 11 个定时任务（含未实装项 —— 不隐藏；第 9 个是 `pay-reconcile` 每 30 分钟高频补单，第 10 个是 `trainee-warn` 每日 10:00 固定跑批，第 11 个是 `withdraw-transfer-reconcile` 每 30 分钟提现转账自动查单）',
        `code=${sched28.body?.code} rows=${rows28.length}`,
      );
      const pub28 = t28('meal-publish');
      const conf28 = t28('auto-confirm');
      assert(
        !!pub28 &&
          !!conf28 &&
          pub28.cron === conf28.cron &&
          pub28.dateKind === 'tomorrow' &&
          conf28.dateKind === 'today',
        '⭐⭐ §28 **同刻不同日**：`meal-publish` 与 `auto-confirm` 的 cron 完全相同（14:00），但目标日期分别是「次日」与「当日」—— M4 头号陷阱的唯一防线，必须由接口如实下发',
        `cron=${pub28?.cron} vs ${conf28?.cron} · dateKind=${pub28?.dateKind} vs ${conf28?.dateKind}`,
      );
      assert(
        t28('leader-expire')?.dateKind === null && t28('leader-expire')?.implemented === true,
        '§28 全量扫描型任务（`leader-expire`）`dateKind=null`（与出餐日无关）且已实装',
        `dateKind=${JSON.stringify(t28('leader-expire')?.dateKind)} implemented=${t28('leader-expire')?.implemented}`,
      );
      const allTasks28 = [
        'meal-publish',
        'cutoff',
        'delivery-generate',
        'auto-confirm',
        'commission-settle',
        'supplier-share',
        'reconciliation',
        'leader-expire',
        // P3（2026-10-29）：支付查单补齐 —— 第 9 个任务，唯一的高频（每 30 分钟）任务
        'pay-reconcile',
        // 2026-11-18：见习到期预警 —— 第 10 个任务，固定 10:00 全量扫描
        'trainee-warn',
        // 2026-12-17：提现转账自动查单补齐 —— 第 11 个任务，每 30 分钟（:15/:45）只查单不重发
        'withdraw-transfer-reconcile',
      ];
      const notImpl28 = allTasks28.filter((n) => t28(n)?.implemented !== true);
      assert(
        sched28.body?.data?.summary?.implemented === allTasks28.length && notImpl28.length === 0,
        '⭐ §28 M4-2 后 **11 个任务全部实装**（`summary.implemented = 11/11`，无 `pendingNote` 残留）—— `implemented` 是执行口 `runners.has()` 的**派生值**而非手写常量：将来只往声明表加任务却不写执行口，这里会如实暴露，而不是让占位任务冒充已上线',
        `implemented=${sched28.body?.data?.summary?.implemented} 未实装：${notImpl28.join(',') || '无'}`,
      );

      // ⭐⭐ #49 接线后的新防线：cron 改为**运行时注册**，必须证明「真的注册上了」
      const notReg28 = allTasks28.filter((n) => !t28(n)?.registeredCron);
      assert(
        sched28.body?.data?.summary?.registered === allTasks28.length && notReg28.length === 0,
        '⭐⭐ §28 **11 个任务的 cron 全部真的注册进了调度器**（`registeredCron` 非空）—— cron 改由 `ScheduleRegistrar` 运行时注册（#49）后，「注册环节坏了」的表现是**任务永远不跑、且没有任何报错**（e2e 全走补跑接口，发现不了）；故把**实际注册值**下发出来作外部可观测证据。⚠️ 高频任务 `pay-reconcile` / `withdraw-transfer-reconcile` 也在此列 —— 它们 `timelineKey: null`，注册值直接来自声明表的 cron 字面量',
        `registered=${sched28.body?.data?.summary?.registered} 未注册：${notReg28.join(',') || '无'}`,
      );
      assert(
        t28('cutoff')?.registeredCron === '0 0 0 * * *' && t28('cutoff')?.effectiveAt === '24:00',
        '⭐ §28 截单任务的**实际注册 cron 由生效时间轴派生**（`24:00` → `0 0 0 * * *`）而非写死 —— `cron` 是出厂口径、`registeredCron` 是按配置生成并注册的值，两者不同即证明「配置能改跑批时刻」',
        `cron=${t28('cutoff')?.cron} registeredCron=${t28('cutoff')?.registeredCron} effectiveAt=${t28('cutoff')?.effectiveAt}`,
      );

      // ------------------------------------------------------ C. 补跑闸门
      const unknown28 = await call('POST', `${SCH28}/no-such-task/run`, {
        token: adminToken,
        body: {},
      });
      assert(
        unknown28.body?.code === 10001,
        '§28 未知任务名补跑 → 10001（不静默什么都不做）',
        `code=${unknown28.body?.code} msg=${unknown28.body?.message}`,
      );
      // M4-2 后已无「尚未实装」的拒绝分支 —— 补跑必须回显**真实结果**（该隔离日无订单 → 空结果是正常）
      const run28 = await call('POST', `${SCH28}/auto-confirm/run`, {
        token: adminToken,
        body: { date: D28F },
      });
      const run28d = run28.body?.data?.result;
      assert(
        run28.body?.code === 0 && run28d?.confirmedCount === 0 && run28d?.notDelivered?.count === 0,
        '⭐ §28 已实装任务补跑 → `code=0` 且回显**真实结果**（隔离日无订单，`confirmedCount=0`）—— 空结果**不是故障**：静默报错会让运营以为跑批挂了，静默返回假「完成」会让运营以为已经跑过',
        `code=${run28.body?.code} confirmed=${run28d?.confirmedCount} msg=${String(run28.body?.message ?? '').slice(0, 30)}`,
      );
      const badDate28 = await call('POST', `${SCH28}/cutoff/run`, {
        token: adminToken,
        body: { date: '2026-02-30' },
      });
      assert(
        badDate28.body?.code === 10001 &&
          String(badDate28.body?.message ?? '').includes('不是合法日期'),
        '⭐⭐ §28 日历上**不存在**的日期（2026-02-30）被拒 → 10001 —— 放行会让 `Date.UTC` **静默滚动**到 2026-03-02：运营以为在补跑「2 月 30 日」并看到「完成」，实际批量改了 3 月 2 日的订单',
        `code=${badDate28.body?.code} msg=${badDate28.body?.message}`,
      );

      // ------------------------------------------------------ D. 截单（4.2）
      const cut28 = await call('POST', `${SCH28}/cutoff/run`, {
        token: adminToken,
        body: { date: D28P },
      });
      const cut28d = cut28.body?.data?.result?.cut;
      const plan28 = cut28.body?.data?.result?.plan;
      assert(
        cut28.body?.code === 0 && cut28.body?.data?.date === D28P,
        '§28 补跑接口按**传入日期**执行并回显 `date`（与跑批共用同一执行口，故补跑算出来的数与跑批一致）',
        `code=${cut28.body?.code} date=${cut28.body?.data?.date}`,
      );
      assert(
        cut28d?.autoCancelled?.count === 2 &&
          cut28d?.locked?.count === 2 &&
          cut28d?.locked?.totalQuantity === 5,
        '⭐ §28 截单三分支一次跑全：未支付 2 单 → 取消 / 已支付 2 单 → 锁定 **5 份** / 原本 `cancelled` 的 9 份**不计入锁定**',
        `取消=${cut28d?.autoCancelled?.count} 锁定=${cut28d?.locked?.count} 份=${cut28d?.locked?.totalQuantity}`,
      );
      const st28 = readRows(
        'SELECT order_no, status FROM ab_order WHERE order_no LIKE ? ORDER BY order_no',
        [`${PREFIX28}P%`],
      );
      const st28of = new Map(st28.map((r) => [String(r.order_no), String(r.status)]));
      assert(
        st28of.get(`${PREFIX28}P1`) === 'cancelled' &&
          st28of.get(`${PREFIX28}P2`) === 'cancelled' &&
          st28of.get(`${PREFIX28}P3`) === 'cut_off' &&
          st28of.get(`${PREFIX28}P4`) === 'cut_off' &&
          st28of.get(`${PREFIX28}P5`) === 'cancelled',
        '⭐ §28 状态已落库：`pending_pay → cancelled`、`paid → cut_off`（**不可逆**锁定），原本已取消的不受影响',
        st28.map((r) => `${String(r.order_no).slice(-2)}=${r.status}`).join(' '),
      );
      // ⭐ 2026-10-07 复查（报告 3.3）：`cancel_source` 三来源此前只测了 `user`，
      //    `system`（截单清未支付）**零回归** —— 而它是取消统计的**核心维度**。
      const src28 = readRows(
        'SELECT order_no, cancel_source, cancel_reason FROM ab_order WHERE order_no LIKE ? ORDER BY order_no',
        [`${PREFIX28}P%`],
      );
      const src28of = new Map(src28.map((r) => [String(r.order_no), r]));
      assert(
        src28of.get(`${PREFIX28}P1`)?.cancel_source === 'system' &&
          src28of.get(`${PREFIX28}P1`)?.cancel_reason === 'timeout_unpaid' &&
          src28of.get(`${PREFIX28}P2`)?.cancel_source === 'system' &&
          src28of.get(`${PREFIX28}P2`)?.cancel_reason === 'timeout_unpaid' &&
          (src28of.get(`${PREFIX28}P3`)?.cancel_source ?? null) === null,
        '⭐ §28 截单取消**写全**取消三列（`cancel_source=system` + `cancel_reason=timeout_unpaid`），而 `cut_off` 不是取消 ⇒ 三列保持 NULL —— 后台口径「取消来源空白 = 未取消」，漏写会让这一整类在运营取数时凭空消失',
        src28
          .map(
            (r) =>
              `${String(r.order_no).slice(-2)}=${r.cancel_source ?? 'NULL'}/${r.cancel_reason ?? 'NULL'}`,
          )
          .join(' '),
      );
      const bal28 = readDb('SELECT balance, frozen FROM ab_balance WHERE user_id = ?', [uid28]);
      assert(
        cut28d?.autoCancelled?.releasedBalanceFen === 580 &&
          Number(bal28?.frozen) === 0 &&
          Number(bal28?.balance) === 5.8,
        '⭐⭐ §28 未支付兜底取消**同时解冻余额**（冻结 5.80 → 可用）—— 只改状态不解冻，用户的钱会被永久锁在一张已取消的订单上',
        `解冻分=${cut28d?.autoCancelled?.releasedBalanceFen} 账户可用/冻结=${bal28?.balance}/${bal28?.frozen}`,
      );
      const balLog28 = readDb(
        'SELECT type, direction, amount FROM ab_balance_log WHERE user_id = ? AND related_id = ?',
        [uid28, `${PREFIX28}P1`],
      );
      assert(
        balLog28?.type === 'order_pay' &&
          Number(balLog28?.direction) === 1 &&
          Number(balLog28?.amount) === 5.8,
        '§28 解冻留流水（`ab_balance_log` type=order_pay / direction=+1）—— 余额每一次变动都要有据可查',
        `type=${balLog28?.type} dir=${balLog28?.direction} amount=${balLog28?.amount}`,
      );
      const oplog28 = readDb(
        `SELECT SUM(CASE WHEN action = '截单取消' THEN 1 ELSE 0 END) AS c,
                SUM(CASE WHEN action = '截单锁定' THEN 1 ELSE 0 END) AS l
           FROM ab_operation_log
          WHERE module = 'order' AND target_id IN (?, ?, ?, ?)`,
        [String(o28P1), String(o28P2), String(o28P3), String(o28P4)],
      );
      assert(
        Number(oplog28?.c) === 2 && Number(oplog28?.l) === 2,
        '⭐⭐ §28 状态机 §2.1.5：**跑批路径（无 HTTP 请求）也落了操作日志**（全局拦截器不生效，必须显式写入）—— 否则「每次迁移留痕」在跑批这条路上是空的',
        `截单取消=${oplog28?.c} 截单锁定=${oplog28?.l}`,
      );
      const sold28 = readDb('SELECT sold_count FROM ab_meal_assignment WHERE id = ?', [aP28]);
      assert(
        Number(sold28?.sold_count) === 5,
        '⭐⭐ §28 备料量基数**定格** = 5 份（计入生产 = 既非未支付、也非已取消）—— 此前 `sold_count` 全仓无累加点，跑批推给供应商的份数**恒为 0** 且不报任何错',
        `sold_count=${sold28?.sold_count}`,
      );
      const plan28row = readDb(
        'SELECT COUNT(*) AS c, COUNT(DISTINCT plan_quantity) AS d, MIN(plan_quantity) AS mn, MAX(plan_quantity) AS mx, COALESCE(SUM(plan_quantity), 0) AS s FROM ab_supplier_item_daily WHERE produce_date = ?',
        [D28P],
      );
      assert(
        Number(plan28row?.c) > 0 && Number(plan28row?.d) === 1 && Number(plan28row?.mn) === 5,
        '⭐⭐ §28 生产计划按**截单后定格**的量覆盖（每道菜都 = 5 份，且**不生成 0 份行**）—— 截单前顺手生成的「预估」必须被「承诺」取代，否则备料量系统性偏小',
        `行数=${plan28row?.c} 取值数=${plan28row?.d} min=${plan28row?.mn} max=${plan28row?.mx}`,
      );
      assert(
        Number(plan28?.totalQuantity) === Number(plan28row?.s) &&
          Number(plan28?.supplierCount) >= 1,
        '§28 截单出参的供应商侧合计与落库的 `ab_supplier_item_daily` 合计**相等**（出参一份口径、落库另一份口径时，运营看到的「今天要备 N 份」与表里的数会对不上，且**不报任何错**）',
        `出参=${plan28?.totalQuantity} 落库=${plan28row?.s} 供应商数=${plan28?.supplierCount}`,
      );

      const cut28b = await call('POST', `${SCH28}/cutoff/run`, {
        token: adminToken,
        body: { date: D28P },
      });
      const cut28bd = cut28b.body?.data?.result?.cut;
      const sold28b = readDb('SELECT sold_count FROM ab_meal_assignment WHERE id = ?', [aP28]);
      assert(
        cut28b.body?.code === 0 &&
          cut28bd?.autoCancelled?.count === 0 &&
          cut28bd?.locked?.count === 0,
        '⭐ §28 截单**幂等**：重跑不产生重复动作（以 `meal_date` 为键，不需要额外幂等占位表）',
        `取消=${cut28bd?.autoCancelled?.count} 锁定=${cut28bd?.locked?.count}`,
      );
      assert(
        Number(sold28b?.sold_count) === 5,
        '§28 重跑后备料量仍为 5（**定格**而非累加）—— 若改成实时累加，这里会变成 10，而供应商会被多备一倍',
        `sold_count=${sold28b?.sold_count}`,
      );

      // ------------------------------------------------------ E. 开团（4.1）
      const pubs28 = await call('POST', `${SCH28}/meal-publish/run`, {
        token: adminToken,
        body: { date: D28F },
      });
      const pubd28 = pubs28.body?.data?.result;
      assert(
        pubs28.body?.code === 0 &&
          pubd28?.total === 2 &&
          pubd28?.published === 2 &&
          pubd28?.blockedByCutoff === false,
        '§28 开团：未来日的 2 个 `pending` 分配 → `active`（D 日 14:00 开的正是 D+1 的团）',
        `total=${pubd28?.total} published=${pubd28?.published} blocked=${pubd28?.blockedByCutoff}`,
      );
      const act28 = readDb(
        'SELECT COUNT(*) AS c FROM ab_meal_assignment WHERE meal_date = ? AND status = ?',
        [D28F, 'active'],
      );
      const tm28 = readDb(
        'SELECT publish_at, cutoff_at FROM ab_meal_assignment WHERE meal_date = ? ORDER BY id LIMIT 1',
        [D28F],
      );
      assert(
        Number(act28?.c) === 2 && !!tm28?.publish_at && !!tm28?.cutoff_at,
        '§28 上架同时落 `publish_at` 与实际 `cutoff_at`（截单时刻冗余 —— 用户端倒计时与团长端展示都读它）',
        `active=${act28?.c} publish_at=${tm28?.publish_at} cutoff_at=${tm28?.cutoff_at}`,
      );
      const pubs28b = await call('POST', `${SCH28}/meal-publish/run`, {
        token: adminToken,
        body: { date: D28F },
      });
      const pubd28b = pubs28b.body?.data?.result;
      assert(
        pubs28b.body?.code === 0 && pubd28b?.published === 0 && pubd28b?.alreadyActive === 2,
        '⭐ §28 开团**幂等**：重跑 `published=0 / alreadyActive=2` —— 重复触发**不产生任何写入**',
        `published=${pubd28b?.published} alreadyActive=${pubd28b?.alreadyActive}`,
      );
      const pubs28x = await call('POST', `${SCH28}/meal-publish/run`, {
        token: adminToken,
        body: { date: D28X },
      });
      const pubd28x = pubs28x.body?.data?.result;
      const xrow28 = readDb('SELECT status FROM ab_meal_assignment WHERE id = ?', [aX28]);
      assert(
        pubs28x.body?.code === 0 &&
          pubd28x?.blockedByCutoff === true &&
          pubd28x?.published === 0 &&
          String(xrow28?.status) === 'pending',
        '⭐⭐ §28 **已过截单即整批不动**：`blockedByCutoff=true` 且分配行仍是 `pending` —— 静默置 `active` 会做出「看起来开了团、实际没人能下单」的假象（`isOrderable` 恒假）',
        `blocked=${pubd28x?.blockedByCutoff} published=${pubd28x?.published} status=${xrow28?.status}`,
      );

      // ------------------------------------------------------ F. 配送单（4.3）
      const dg28 = await call('POST', `${SCH28}/delivery-generate/run`, {
        token: adminToken,
        body: { date: D28P },
      });
      const dgd28 = dg28.body?.data?.result;
      assert(
        dg28.body?.code === 0 &&
          dgd28?.created === 1 &&
          dgd28?.emptyGroups === 1 &&
          dgd28?.totalQuantity === 5 &&
          dgd28?.warning === null,
        '⭐ §28 配送单按**楼群**生成（唯一键 `meal_date`+`building_group_id`）：有单的楼群建 1 张 / 5 份，**无单楼群不建单**（计入 `emptyGroups`）',
        `created=${dgd28?.created} empty=${dgd28?.emptyGroups} qty=${dgd28?.totalQuantity} warning=${dgd28?.warning ?? 'null'}`,
      );
      const dr28 = readDb(
        'SELECT total_quantity, expected_at, status FROM ab_delivery_record WHERE meal_date = ? AND building_group_id = ?',
        [D28P, G28A],
      );
      assert(
        Number(dr28?.total_quantity) === 5 &&
          String(dr28?.expected_at ?? '').startsWith(`${D28P} 03:30:00`),
        '§28 配送单份数与备料量**同口径**（5 份），预计送达锚在 T 日 11:30（UTC 03:30）—— 两者不一致会出现「供应商做了 120 份、配送只送 100 份」，而**两边都不报错**',
        `qty=${dr28?.total_quantity} expected_at=${dr28?.expected_at}`,
      );

      // 人工录入司机 / 车牌后重跑
      // ⚠️ M5-1 起改**走 D62 接口**（原先直写 `UPDATE`）：直写只能验证「跑批不覆盖」，
      //    走接口才能同时验证「修正真的落到了库里」—— 否则「接口写了别处」这种错误
      //    会被下面的不覆盖断言**放过**（跑批不覆盖一个从没被改过的行，也是绿的）。
      const dr28id = Number(
        readDb('SELECT id FROM ab_delivery_record WHERE meal_date = ? AND building_group_id = ?', [
          D28P,
          G28A,
        ])?.id ?? 0,
      );
      const p28 = await call('PUT', `/admin/deliveries/${dr28id}`, {
        token: adminToken,
        body: {
          version: 0,
          reason: 'e2e §28 人工录入司机 / 车牌 / 份数',
          driverName: '张三',
          driverPhone: '13800000000',
          plateNo: '京A12345',
          totalQuantity: 99,
        },
      });
      assert(
        p28.body?.code === 0 && p28.body?.data?.changed?.length === 4,
        '⭐ §28 人工录入配送信息走 D62 接口且四项一次生效（M5-1）—— 直写库只能验证「跑批不覆盖」，走接口才能同时验证「修正真的落到库里」',
        `code=${p28.body?.code} changed=${p28.body?.data?.changed?.length} v=${p28.body?.data?.version}`,
      );

      const dg28b = await call('POST', `${SCH28}/delivery-generate/run`, {
        token: adminToken,
        body: { date: D28P },
      });
      const dgd28b = dg28b.body?.data?.result;
      const dr28b = readDb(
        'SELECT driver_name, plate_no, total_quantity FROM ab_delivery_record WHERE meal_date = ? AND building_group_id = ?',
        [D28P, G28A],
      );
      assert(
        dg28b.body?.code === 0 && dgd28b?.created === 0 && dgd28b?.skipped === 1,
        '⭐ §28 配送单**幂等**：重跑 `created=0 / skipped=1`（同一楼群当日已建过即跳过）',
        `created=${dgd28b?.created} skipped=${dgd28b?.skipped}`,
      );
      assert(
        dr28b?.driver_name === '张三' &&
          dr28b?.plate_no === '京A12345' &&
          Number(dr28b?.total_quantity) === 99,
        '⭐⭐ §28 幂等**不覆盖**已存在行：人工录入的司机 / 车牌必须保留 —— 跑批把它抹掉就找不回来（M5-1 起「改回来」的入口 = D62 `PUT /admin/deliveries/{id}`，断言见 §32；在此之前该口子只在 DBA 手里）',
        `driver=${dr28b?.driver_name} plate=${dr28b?.plate_no} qty=${dr28b?.total_quantity}`,
      );

      // 可信度告警：有单却**一张都没截**（截单可能没跑成）→ 必须报警而非静默给出偏小的数
      const dg28w = await call('POST', `${SCH28}/delivery-generate/run`, {
        token: adminToken,
        body: { date: D28W },
      });
      const dgd28w = dg28w.body?.data?.result;
      assert(
        dg28w.body?.code === 0 &&
          dgd28w?.created === 1 &&
          typeof dgd28w?.warning === 'string' &&
          dgd28w.warning.includes('截单'),
        '⭐⭐ §28 配送单**可信度告警**：该日有单却没有一张 `cut_off` → 明确提示「截单可能没跑成，份数可能偏小」—— 否则份数偏小且**没有任何报错**，一直错到有人发现货不够',
        `created=${dgd28w?.created} warning=${String(dgd28w?.warning ?? '').slice(0, 36)}…`,
      );

      // ------------------------------------------------------ G. 不传日期：按声明表推导
      const dg28n = await call('POST', `${SCH28}/delivery-generate/run`, {
        token: adminToken,
        body: {},
      });
      const dgd28n = dg28n.body?.data?.result;
      assert(
        dg28n.body?.code === 0 && dg28n.body?.data?.date === bjToday(),
        '⭐⭐ §28 补跑**不传日期**时按声明表推导（`delivery-generate` 的 `dateKind=今日`）—— 与跑批走同一个 `targetDate()`，从根上杜绝「补跑动的不是同一天」',
        `date=${dg28n.body?.data?.date} 期望=${bjToday()}`,
      );

      // ------------------------------------------------------ H. 夹具还原
      // 本次推导调用可能给「今日」造了配送单（取决于种子是否排了今日餐）—— 按返回的 id 精确删，
      // 不用 `WHERE meal_date = 今日`：那会误删**不是本节造的**行。
      const dgIds28 = (dgd28n?.list ?? []).map((x) => x.id).filter((x) => x != null);
      if (dgIds28.length) {
        writeDb(
          `DELETE FROM ab_delivery_record WHERE id IN (${dgIds28.map(() => '?').join(',')})`,
          dgIds28,
        );
      }
      writeDb('DELETE FROM ab_delivery_record WHERE meal_date IN (?, ?)', [D28P, D28W]);
      writeDb('DELETE FROM ab_supplier_item_center_daily WHERE produce_date = ?', [D28P]);
      writeDb('DELETE FROM ab_supplier_item_daily WHERE produce_date = ?', [D28P]);
      writeDb('DELETE FROM ab_meal_assignment WHERE meal_date IN (?, ?, ?, ?)', [
        D28F,
        D28P,
        D28X,
        D28W,
      ]);
      writeDb('DELETE FROM ab_balance_log WHERE user_id = ?', [uid28]);
      writeDb('DELETE FROM ab_balance WHERE user_id = ?', [uid28]);
      writeDb('DELETE FROM ab_order WHERE order_no LIKE ?', [`${PREFIX28}%`]);
      writeDb('DELETE FROM ab_user WHERE openid LIKE ?', [`${PREFIX28}%`]);
      // M5-1 起 §28 的「人工录入」改走 D62 接口 → 会落一条 `module='delivery'` 操作日志，
      // 一并还原：不还原只会留噪音，但会让后续按 `module='delivery'` 做的计数断言随重跑漂移。
      writeDb('DELETE FROM ab_operation_log WHERE module = ? AND target_id = ?', [
        'delivery',
        String(dr28id),
      ]);

      const left28 = {
        o: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_order WHERE order_no LIKE ?', [`${PREFIX28}%`])?.c ??
            -1,
        ),
        a: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_meal_assignment WHERE meal_date IN (?, ?, ?, ?)', [
            D28F,
            D28P,
            D28X,
            D28W,
          ])?.c ?? -1,
        ),
        d: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_delivery_record WHERE meal_date IN (?, ?)', [
            D28P,
            D28W,
          ])?.c ?? -1,
        ),
        p: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_supplier_item_daily WHERE produce_date = ?', [D28P])
            ?.c ?? -1,
        ),
        b: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_balance WHERE user_id = ?', [uid28])?.c ?? -1,
        ),
        u: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_user WHERE openid LIKE ?', [`${PREFIX28}%`])?.c ??
            -1,
        ),
        g: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = ? AND target_id = ?', [
            'delivery',
            String(dr28id),
          ])?.c ?? -1,
        ),
      };
      assert(
        Object.values(left28).every((v) => v === 0),
        '§28 夹具还原：订单 / 分配行 / 配送单 / 生产计划 / 余额行 / 夹具用户全部清除 —— 余额行与用户不还原，下一次重跑的平台负债就会凭空多出 ¥5.80，并让 D38↔D33 的对账断言在「两次读之间」产生假绿',
        `o=${left28.o} a=${left28.a} d=${left28.d} p=${left28.p} b=${left28.b} u=${left28.u} g=${left28.g}`,
      );
    }
  }

  // ==========================================================================
  // §29 M4-2 结算链路（4.4 自动确认 + 4.5 佣金入账 + 4.7 对账）
  //
  // ⚠️ 同样**不依赖下单窗口**（同 §18–§28 纪律）：订单 / 佣金 / 余额夹具**全部直插**，
  //    三个任务一律经**补跑接口**用**显式日期**驱动。
  //
  // ⚠️ 三个**隔离日期**（避开 §18–§28 已占用的 today ± {1,10,60,90,130,190,200,205,212,365}）：
  //    · D29C = today − 208  结算日出餐日 → 4.4 自动确认 + 4.5 佣金入账
  //    · D29R = today − 209  **对账不平**（有订单、无流水）
  //    · D29B = today − 210  **对账已平**（订单与流水一一匹配）
  //
  // 本节钉死十条不变量：
  //   ① ⭐⭐ **佣金两段式**（2026-09-17 用户裁定）：4.4 计佣**只写 `pending`、不动余额**；
  //      「事实」（`total_orders`）在**计佣**时累加，「钱」（`total_commission` / 余额）
  //      在**入账**时累加。两者记在一起会让「补入账」把单数重复加上去。
  //   ② ⭐ 4.4 **只转 `delivered`**：`paid`/`cut_off`/`cooked`/`delivering` 是**履约异常**，
  //      如实计数、**不改状态** —— 缺关键事实时不猜（fail-closed）。
  //   ③ 无归属团长（`team_leader_id` 为空）的单**收口但不计佣**。
  //   ④ 三个任务重复触发**都不产生重复数据**（幂等）。
  //   ⑤ 4.5 与 D35 是**同一执行口**；两段式后 `pending` 是常态、`scanned=0` 不是故障。
  //   ⑥ ⭐ #52 停职守卫**自 M4-2 起才真正触发**：有 `pending` 佣金时**拒绝退团**，
  //      入账后该条**自动解除** —— 此前生产链路里 `pending` 恒为 0，这条守卫是**死代码**。
  //   ⑦ ⭐ 对账锚的是**支付日**（`paid_at`），不是出餐日（财务域唯一例外）。
  //   ⑧ ⭐ 对账**不平才写操作日志**（`module='finance'` / `action='对账不平'` / `target_id=日期`）；
  //      平的日期**不写**（否则一年 365 条噪音把操作日志页淹掉）。
  //   ⑨ ⭐ 告警里必须带「**仅本地三头、不等于已与微信侧对平**」的 caveat（#55）——
  //      一期无商户号 / 无账单，把「内部对平」说成「与微信对平」是最危险的一类假绿。
  //   ⑩ ⭐ `monthOrdersOf` 只数**正常行**（`type='normal'` 且 `pending|settled`）：
  //      计入 `pending`（否则晋级晚一天），**排除冲销行**（否则退款把月单**加回**、可刷晋级）。
  // ==========================================================================
  {
    log('\n§29 M4-2 结算链路（自动确认 / 佣金入账 / 对账）');

    const SCH29 = '/admin/schedule';
    const PREFIX29 = `E2E29${stamp}`;
    const D29C = addDaysStr(bjToday(), -208);
    const D29R = addDaysStr(bjToday(), -209);
    const D29B = addDaysStr(bjToday(), -210);
    /** 直插 datetime 一律 **UTC** 格式（理由同 §27/§28：TypeORM 按 UTC 落库与查询） */
    const AT29 = `${bjToday()} 02:00:00.000`;
    /** 支付日锚点：对账按 `paid_at` 切日，故每张单的 `paid_at` 必须落在自己的目标日期上 */
    const PAID29 = (d) => `${d} 02:00:00.000`;

    // ---------------------------------------------------------- A. 夹具原料
    const base29 = readDb(
      `SELECT b.id AS bid, b.building_group_id AS gid, m.id AS smid, a.id AS aid
         FROM ab_building b, ab_set_meal m, ab_meal_assignment a
        WHERE b.building_group_id IS NOT NULL
        ORDER BY b.id, m.id, a.id LIMIT 1`,
    );
    assert(
      !!base29,
      '§29 前置：结算夹具原料齐备（1 个有楼群的楼 / 1 套餐 / 1 分配行）',
      `bid=${Number(base29?.bid)} gid=${Number(base29?.gid)} smid=${Number(base29?.smid)} aid=${Number(base29?.aid)}`,
    );

    if (base29) {
      const B29 = Number(base29.bid);
      const G29 = Number(base29.gid);
      const SM29 = Number(base29.smid);
      const A29 = Number(base29.aid);

      // 夹具团长：**专用账号**。不能借既有团长 —— 既有团长账上可能已有余额 / 佣金行，
      // 「入账前余额不变」这类断言会因为别人的钱而**假绿**（§26/§28 同一条教训）。
      // `openid` 走 mock 前缀，故可用 `dev:<code>` 反查登录，拿到 token 打 `/leader/*`。
      const L29CODE = `${PREFIX29}l`;
      const L29OPENID = `mock_openid_${L29CODE}`;
      writeDb(
        'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
        [L29OPENID, `${PREFIX29}结算团长`, AT29, AT29],
      );
      const uid29 = Number(readDb('SELECT id FROM ab_user WHERE openid = ?', [L29OPENID])?.id ?? 0);
      writeDb(
        'INSERT INTO ab_team_leader (user_id, building_id, phone, real_name, level, commission_rate, status, total_orders, total_commission, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0.00, 0, ?, ?)',
        [uid29, B29, '1380013****', `${PREFIX29}结算团长`, 'formal', '0.0900', AT29, AT29],
      );
      const lid29 = Number(
        readDb('SELECT id FROM ab_team_leader WHERE user_id = ?', [uid29])?.id ?? 0,
      );
      /**
       * ⭐ **专用买手**（与 §35 的 `buyCode35` 同款手法）—— **这一行不能省**。
       *
       * 本节 16 条断言全部依赖「佣金真的产生了」（`ab_commission` 有 6 行、
       * 份数 7、金额 ¥16.24、余额 ¥16.24、流水 6 条…）。
       * 而计佣的**第一条闸门**是自购闸门：
       *   `commission.service.ts::accrueForOrders` ① 在职 + ② 解锁 ——
       *   ② 判据是 `isSelfPurchase(order.userId, leader.userId)`（`common/utils/leader-scope.ts`），
       *   即「**下单人 == 计佣团长本人**」。
       *
       * 夹具若让 `ab_order.user_id = uid29`（团长自己的用户 id），每张单都会被判成**自购单**，
       * 而 `ab_team_leader.self_unlocked_at` 为空（本节没有任何「他人成交」）⇒
       * `selfSkipped += 1; continue` ⇒ **佣金一行都不产生**，本节 16 条断言集体转红
       * （实测汇总行：`确认 6 单（0 份 / 1 个团长）计佣 ¥0.00`）。
       *
       * ⚠️ 别用 `uid29`「省一个用户」：那不是省事，是把本节要验的东西（他人单计佣）
       *    悄悄换成另一件事（自购单被跳过），变成一组**永远验不到钱**的断言。
       */
      const buy29Code = `${PREFIX29}b`;
      const buy29Openid = `mock_openid_${buy29Code}`;
      writeDb(
        'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
        [buy29Openid, `${PREFIX29}结算买手`, AT29, AT29],
      );
      const buy29Uid = Number(
        readDb('SELECT id FROM ab_user WHERE openid = ?', [buy29Openid])?.id ?? 0,
      );
      writeDb('UPDATE ab_user SET building_id = ? WHERE id = ?', [B29, buy29Uid]);
      const l29 = await userLogin(`dev:${L29CODE}`);

      const INS_O29 =
        'INSERT INTO ab_order (order_no, user_id, team_leader_id, building_id, building_group_id, set_meal_id, assignment_id, meal_date, quantity, unit_price, total_amount, balance_used, discount_amount, pay_amount, status, version, paid_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, ?, ?, ?)';
      /** 造一张订单；`leaderId` 传 `null` 造「无归属团长」的单 */
      const mkOrder29 = (no, date, status, qty, leaderId = lid29) => {
        const total = qty * 25.8;
        writeDb(INS_O29, [
          no,
          // ⚠️ **买手 uid，不是 `uid29`** —— 写成团长自己的 id 会使每张单被判成自购单，
          //    未解锁时全被 `selfSkipped` 拦掉、佣金一行不产生（见上面 buy29 那段）。
          buy29Uid,
          leaderId,
          B29,
          G29,
          SM29,
          A29,
          date,
          qty,
          '25.80',
          total.toFixed(2),
          total.toFixed(2),
          status,
          PAID29(date),
          AT29,
          AT29,
        ]);
        return Number(readDb('SELECT id FROM ab_order WHERE order_no = ?', [no])?.id ?? 0);
      };
      const INS_P29 =
        "INSERT INTO ab_payment_log (order_id, order_no, transaction_id, pay_amount, pay_method, status, paid_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'wxpay_jsapi', 'success', ?, ?, ?)";
      const mkPay29 = (orderId, no, amount, txn, date) =>
        writeDb(INS_P29, [orderId, no, txn, amount, PAID29(date), AT29, AT29]);

      // ---- 结算日出餐日（D29C）：9 张单，覆盖 4.4 的四类分支 ----
      const o29D1 = mkOrder29(`${PREFIX29}D1`, D29C, 'delivered', 2); // 应确认 + 计佣
      // 补一条支付流水：J2 段要对这张单走「已入账佣金被退款」的 settled 路径，退款服务需要支付通道凭证
      mkPay29(o29D1, `${PREFIX29}D1`, '51.60', `${PREFIX29}TXD1`, D29C);
      const o29D2 = mkOrder29(`${PREFIX29}D2`, D29C, 'delivered', 1); // 应确认 + 计佣
      mkOrder29(`${PREFIX29}P1`, D29C, 'paid', 1); // 履约异常：未送达
      mkOrder29(`${PREFIX29}C1`, D29C, 'cut_off', 1); // 履约异常：已截单未送达
      mkOrder29(`${PREFIX29}V1`, D29C, 'delivering', 1); // 履约异常：配送中
      mkOrder29(`${PREFIX29}K1`, D29C, 'cooked', 1); // 履约异常：已出餐未送达
      mkOrder29(`${PREFIX29}X1`, D29C, 'completed', 1); // 已终态：不该被再动
      mkOrder29(`${PREFIX29}N1`, D29C, 'delivered', 1, null); // 无归属团长：收口不计佣
      mkOrder29(`${PREFIX29}Z1`, D29C, 'cancelled', 1); // 已取消：不该被再动

      // ---- 对账不平日（D29R）：1 张已付款订单，**故意不建流水** ----
      mkOrder29(`${PREFIX29}R1`, D29R, 'completed', 1);
      // ---- 对账已平日（D29B）：1 张订单 + 1 条一一匹配的成功流水 ----
      const o29B1 = mkOrder29(`${PREFIX29}B1`, D29B, 'completed', 1);
      mkPay29(o29B1, `${PREFIX29}B1`, '25.80', `${PREFIX29}TXB`, D29B);

      /** 佣金行夹具（供 `monthOrdersOf` 口径断言，`meal_date` 落**当月**才有意义） */
      const INS_CM29 =
        "INSERT INTO ab_commission (order_id, order_no, team_leader_id, leader_level, rate, base_amount, quantity, amount, type, status, settled_at, meal_date, payout_channel, tax_withheld_amount, created_at, updated_at) VALUES (?, ?, ?, 'formal', '0.0900', ?, ?, ?, ?, ?, ?, ?, 'FLEX_MANUAL', '0.00', ?, ?)";

      const cm29 = (no) =>
        readDb(
          'SELECT status, settled_at, amount, quantity FROM ab_commission WHERE order_no = ?',
          [no],
        );
      const leader29 = () =>
        readDb(
          'SELECT total_orders, total_commission, month_orders FROM ab_team_leader WHERE id = ?',
          [lid29],
        );

      // -------------------------------------------------------- B. 4.4 自动确认（第一段）
      const conf29 = await call('POST', `${SCH29}/auto-confirm/run`, {
        token: adminToken,
        body: { date: D29C },
      });
      const c29 = conf29.body?.data?.result;
      /**
       * ⚠️ **2026-12-03 口径变更**：自动确认的判据与手动确认（L9）**同源**
       *    （`CONFIRMABLE_FROM_STATUSES` + `mealDate <= 今天`），不再是「只转 delivered」。
       *    用户口径：「团长不手动确认时，自动兜底要能兜住，且与手动判据同源。」
       *    故本节断言随之改写：`paid/cut_off/cooked/delivering` 四单**也会被收口**，
       *    但**仍报为履约异常**（异常快照取在确认之前）—— 见下方两条 assert。
       */
      assert(
        conf29.body?.code === 0 && conf29.body?.data?.date === D29C && c29?.confirmedCount === 6,
        '§29 4.4 补跑按**传入日期**执行并回显 `date`（补跑与跑批共用同一执行口，故补跑的数与跑批一致）',
        `code=${conf29.body?.code} date=${conf29.body?.data?.date} confirmed=${c29?.confirmedCount}`,
      );
      assert(
        c29?.confirmedQuantity === 7 && c29?.commissionFen === 1624,
        '⭐ §29 4.4 确认 **6 单 / 7 份** 并计佣 **¥16.24**（= round2(51.60×9%) + 5×round2(25.80×9%)）—— 费率取**计佣时的等级快照**（正式 9%），不是「当前费率」',
        `份数=${c29?.confirmedQuantity} 佣金分=${c29?.commissionFen}`,
      );
      assert(
        c29?.notDelivered?.count === 4 &&
          c29?.notDelivered?.byStatus?.paid === 1 &&
          c29?.notDelivered?.byStatus?.cut_off === 1 &&
          c29?.notDelivered?.byStatus?.delivering === 1 &&
          c29?.notDelivered?.byStatus?.cooked === 1 &&
          c29?.abnormalConfirmed === 4,
        '⭐⭐ §29 4.4 **异常快照取在确认之前**：`paid`/`cut_off`/`cooked`/`delivering` 共 4 单报为**履约异常**（其中 4 单本次已被兜底收口）—— 若确认后才统计，计数会恒为 0，出餐/配送掉链子这事就永远看不见了',
        `异常=${c29?.notDelivered?.count} 已收口=${c29?.abnormalConfirmed} byStatus=${JSON.stringify(c29?.notDelivered?.byStatus)}`,
      );
      assert(
        c29?.orphanConfirmed === 1,
        '§29 4.4 无归属团长的 `delivered` 单：**收口但不计佣** —— 履约已发生必须闭环；但没有佣金对象时不猜团长（佣金归零比佣金错付安全）',
        `orphan=${c29?.orphanConfirmed}`,
      );

      const st29 = readRows(
        'SELECT order_no, status FROM ab_order WHERE order_no LIKE ? ORDER BY order_no',
        [`${PREFIX29}%`],
      );
      const st29of = new Map(st29.map((r) => [String(r.order_no), String(r.status)]));
      const tag29 = (s) => (st29of.get(`${PREFIX29}${s}`) ?? '缺失').padEnd(9);
      assert(
        st29of.get(`${PREFIX29}D1`) === 'completed' &&
          st29of.get(`${PREFIX29}D2`) === 'completed' &&
          st29of.get(`${PREFIX29}P1`) === 'completed' &&
          st29of.get(`${PREFIX29}C1`) === 'completed' &&
          st29of.get(`${PREFIX29}V1`) === 'completed' &&
          st29of.get(`${PREFIX29}K1`) === 'completed' &&
          st29of.get(`${PREFIX29}X1`) === 'completed' &&
          st29of.get(`${PREFIX29}N1`) === 'completed' &&
          st29of.get(`${PREFIX29}Z1`) === 'cancelled',
        '⭐ §29 状态已落库：可确认的六单（含卡在 `paid`/`cut_off`/`cooked`/`delivering` 的那四单）→ `completed`；已终态 / 已取消的**不被再动**',
        ['D1', 'D2', 'P1', 'C1', 'V1', 'K1', 'X1', 'N1', 'Z1']
          .map((k) => `${k}=${tag29(k)}`)
          .join(' '),
      );

      const cmD1 = cm29(`${PREFIX29}D1`);
      const cmD2 = cm29(`${PREFIX29}D2`);
      assert(
        String(cmD1?.status) === 'pending' &&
          cmD1?.settled_at === null &&
          Number(cmD1?.amount) === 4.64 &&
          String(cmD2?.status) === 'pending' &&
          cmD2?.settled_at === null &&
          Number(cmD2?.amount) === 2.32,
        '⭐⭐ §29 **两段式第一段**：计佣只写 `ab_commission(status=pending)` 且 `settled_at` 为空 —— 钱**没有**进余额，为退款留出约 12 小时冷静期（自营下退款不冲减供应商采购款，佣金若已提走即平台双亏）',
        `D1=${cmD1?.status}/${cmD1?.settled_at}/${cmD1?.amount} D2=${cmD2?.status}/${cmD2?.settled_at}/${cmD2?.amount}`,
      );
      assert(
        Number(cm29(`${PREFIX29}N1`)?.amount ?? 0) === 0 &&
          Number(
            readDb('SELECT COUNT(*) AS c FROM ab_commission WHERE order_id = ?', [
              Number(
                readDb('SELECT id FROM ab_order WHERE order_no = ?', [`${PREFIX29}N1`])?.id ?? 0,
              ),
            ])?.c ?? -1,
          ) === 0,
        '§29 无归属团长的单**不产生佣金行**（`ab_commission` 里查无此单）',
        `佣金行数=0`,
      );
      /**
       * ⭐ 2026-12-03 新增：「卡在履约途中的单」这次**真的计了佣**，且金额按各自份数算。
       * 只断言总额会放过「某一单漏计佣但另一单多计」这类错，故逐单点一下。
       */
      const cm29of = new Map(
        readRows(
          'SELECT order_no, amount, quantity FROM ab_commission WHERE team_leader_id = ?',
          [lid29],
        ).map((r) => [String(r.order_no), r]),
      );
      assert(
        cm29of.size === 6 &&
          Number(cm29of.get(`${PREFIX29}C1`)?.amount) === 2.32 &&
          Number(cm29of.get(`${PREFIX29}K1`)?.quantity) === 1,
        '⭐ §29 卡在 `paid`/`cut_off`/`cooked`/`delivering` 的四单**与已送达单同源计佣**（共 6 条佣金行，`cut_off` 那单 ¥2.32）—— 改前判据只认 `delivered`，这四单会一直卡着、佣金一分不产生',
        `佣金行=${cm29of.size} C1=${cm29of.get(`${PREFIX29}C1`)?.amount}`,
      );

      const ld29a = leader29();
      assert(
        Number(ld29a?.total_orders) === 7 &&
          Number(ld29a?.total_commission) === 0 &&
          !readDb('SELECT balance FROM ab_balance WHERE user_id = ?', [uid29]),
        '⭐⭐ §29 **「事实」与「钱」分开记**：计佣后 `total_orders`=7（事实，计佣时累加；= 2+1+1+1+1+1 份）而 `total_commission`=0 且**余额账户都还没建**（钱，入账时才动）—— 若把事实也留到入账才记，补入账会把单数**重复加上去**并污染 `last_order_at`',
        `total_orders=${ld29a?.total_orders} total_commission=${ld29a?.total_commission} 余额行=${readDb('SELECT balance FROM ab_balance WHERE user_id = ?', [uid29]) ? '有' : '无'}`,
      );

      // -------------------------------------------------------- C. #52 停职守卫（复活）
      const quit29a = await call('POST', '/leader/quit', {
        token: l29.token,
        idem: `${PREFIX29}quit-pending`,
        body: { reason: 'e2e · 有 pending 佣金' },
      });
      const blk29a = (quit29a.body?.data?.blockers ?? []).map((b) => b.code);
      assert(
        quit29a.body?.code === 20008 &&
          blk29a.includes('COMMISSION_PENDING') &&
          !blk29a.includes('BALANCE_NOT_CLEARED'),
        '⭐⭐ §29 #52 守卫**自 M4-2 才真正会触发**：有 `pending` 佣金时退团被拒（且此时余额为 0，故**唯一**阻碍就是待入账佣金）—— 此前佣金在确认时就即时入账，生产链路里 `pending` 恒为 0，这条守卫是**从未被执行过的死代码**',
        `code=${quit29a.body?.code} blockers=${blk29a.join(',') || '无'}`,
      );
      assert(
        typeof quit29a.body?.message === 'string' &&
          quit29a.body.message !== '' &&
          quit29a.body.message !== '业务异常',
        '错误码 20008 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(quit29a.body?.message)}`,
      );

      // -------------------------------------------------------- D. 4.4 幂等
      const conf29b = await call('POST', `${SCH29}/auto-confirm/run`, {
        token: adminToken,
        body: { date: D29C },
      });
      const c29b = conf29b.body?.data?.result;
      const cmCount29 = Number(
        readDb('SELECT COUNT(*) AS c FROM ab_commission WHERE team_leader_id = ?', [lid29])?.c ??
          -1,
      );
      const stillAbn29 = (c29b?.notDelivered?.orderNos ?? []).filter((n) =>
        String(n).startsWith(PREFIX29),
      );
      assert(
        conf29b.body?.code === 0 &&
          c29b?.confirmedCount === 0 &&
          c29b?.abnormalConfirmed === 0 &&
          stillAbn29.length === 0 &&
          cmCount29 === 6,
        '⭐ §29 4.4 **幂等**：重跑 `confirmedCount=0`（已确认的不再动）、**本节任何单都不再进「履约异常」名单**、佣金行**仍为 6 条**（逐单条件更新 + `uk_commission_order_type` 双层保险）。' +
          '⚠️ 2026-12-03 口径变更后这里**不能再写「异常快照仍是那 4 单」**：`notDelivered` 取的是 `meal_date=当日 ∧ status ∈ NOT_DELIVERED_STATUSES` 的单，' +
          '而 `paid`/`cut_off`/`cooked`/`delivering` 那四单在**第一次跑批**时已被同一个判据收口成 `completed`、不再属于异常集合 —— ' +
          '旧断言建立在「只有 `delivered` 可确认」的旧口径上，已随该口径一起废止（异常快照本身仍在第一次跑批的断言里逐项钉死）',
        `confirmed=${c29b?.confirmedCount} 异常=${c29b?.notDelivered?.count} 本节仍在异常名单=${stillAbn29.join(',') || '无'} 佣金行=${cmCount29}`,
      );

      // -------------------------------------------------------- E. 4.5 佣金入账（第二段）
      const settle29 = await call('POST', `${SCH29}/commission-settle/run`, {
        token: adminToken,
        body: { date: D29C },
      });
      const s29 = settle29.body?.data?.result;
      assert(
        settle29.body?.code === 0 &&
          settle29.body?.data?.date === D29C &&
          s29?.scanned === 6 &&
          s29?.settled === 6 &&
          s29?.amountFen === 1624,
        '⭐ §29 4.5 佣入账：扫到 6 条 `pending` → 全部入账 **¥16.24**（与 D35 是**同一个 `settlePending()`**，不存在第二套入账逻辑）',
        `code=${settle29.body?.code} scanned=${s29?.scanned} settled=${s29?.settled} 金额分=${s29?.amountFen}`,
      );
      assert(
        String(s29?.note ?? '').includes('两段式'),
        '§29 D35 出参 `note` 如实下发**两段式**口径（旧文案写「一期即时入账、pending 常态为 0」—— 沿用会让运营把每天的常态误判成故障，去查一批正常数据）',
        `note=${String(s29?.note ?? '').slice(0, 40)}…`,
      );

      const cmD1b = cm29(`${PREFIX29}D1`);
      const bal29 = readDb('SELECT balance, total_in FROM ab_balance WHERE user_id = ?', [uid29]);
      const ld29b = leader29();
      assert(
        String(cmD1b?.status) === 'settled' &&
          cmD1b?.settled_at !== null &&
          Number(bal29?.balance) === 16.24 &&
          Number(bal29?.total_in) === 16.24 &&
          Number(ld29b?.total_commission) === 16.24,
        '⭐⭐ §29 **两段式第二段**：入账后佣金行 `settled` + `settled_at` 非空、余额 0 → **¥16.24**、`total_in` 同步、团长 `total_commission` 同步 —— 三处**同源**（`creditCommissions` 是唯一把佣金写进余额的地方）',
        `状态=${cmD1b?.status} settled_at=${cmD1b?.settled_at ? '有' : '空'} 余额=${bal29?.balance} total_in=${bal29?.total_in} total_commission=${ld29b?.total_commission}`,
      );
      const blog29 = readDb(
        "SELECT COUNT(*) AS c, COALESCE(SUM(amount), 0) AS s FROM ab_balance_log WHERE user_id = ? AND type = 'commission' AND direction = 1",
        [uid29],
      );
      assert(
        Number(blog29?.c) === 6 && Math.round(Number(blog29?.s) * 100) === 1624,
        '§29 入账**逐笔**留余额流水（6 条 `commission` / `direction=+1` / 合计 ¥16.24）—— 余额每一次变动都要有据可查（与 L11 余额、L19 流水可相互验算）',
        `流水数=${blog29?.c} 合计分=${Math.round(Number(blog29?.s) * 100)}（原值 ${blog29?.s}）`,
      );

      // -------------------------------------------------------- F. 4.5 幂等
      const settle29b = await call('POST', `${SCH29}/commission-settle/run`, {
        token: adminToken,
        body: { date: D29C },
      });
      const s29b = settle29b.body?.data?.result;
      const bal29b = readDb('SELECT balance FROM ab_balance WHERE user_id = ?', [uid29]);
      assert(
        settle29b.body?.code === 0 && s29b?.scanned === 0 && s29b?.settled === 0,
        '⭐ §29 4.5 **幂等**：重跑 `scanned=0`（无 `pending` 可入账）—— 且这个 0 是**正常**的，不是「钱没结」',
        `scanned=${s29b?.scanned} settled=${s29b?.settled}`,
      );
      assert(
        Number(bal29b?.balance) === 16.24,
        '§29 重跑**不加钱**（余额仍 ¥16.24）—— 逐行 `UPDATE ... WHERE status="pending"` 以 `affected` 判定归属，并发重复入账进 `skipped`',
        `余额=${bal29b?.balance}`,
      );

      // -------------------------------------------------------- G. #52 守卫随入账自动解除
      const quit29b = await call('POST', '/leader/quit', {
        token: l29.token,
        idem: `${PREFIX29}quit-settled`,
        body: { reason: 'e2e · 入账后' },
      });
      const blk29b = (quit29b.body?.data?.blockers ?? []).map((b) => b.code);
      assert(
        quit29b.body?.code === 20008 &&
          !blk29b.includes('COMMISSION_PENDING') &&
          blk29b.includes('BALANCE_NOT_CLEARED'),
        '⭐ §29 #52 守卫**随入账自动解除**：`COMMISSION_PENDING` 消失、转为 `BALANCE_NOT_CLEARED`（钱已入账但未清零）—— 守卫不是「永久拉黑」，而是精确表达「资金链路还没走完」',
        `blockers=${blk29b.join(',') || '无'}`,
      );
      assert(
        typeof quit29b.body?.message === 'string' &&
          quit29b.body.message !== '' &&
          quit29b.body.message !== '业务异常',
        '错误码 20008 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(quit29b.body?.message)}`,
      );

      // -------------------------------------------------------- H. monthOrders 口径（含 pending · 排冲销）
      writeDb(INS_CM29, [
        9000291,
        `${PREFIX29}MO1`,
        lid29,
        '51.60',
        2,
        '4.64',
        'normal',
        'pending',
        null,
        bjToday(),
        AT29,
        AT29,
      ]);
      const audit29a = await call('POST', '/leader/level/audit', { token: l29.token });
      const a29a = audit29a.body?.data;
      assert(
        audit29a.body?.code === 0 && a29a?.monthOrders === 2,
        '⭐ §29 `monthOrdersOf` **计入 `pending`**：当月一条 `pending` 佣金（2 份）即算 **月单 2** —— 若只数 `settled`，团长晋级会**晚一天**（确认翌日才升）',
        `monthOrders=${a29a?.monthOrders}`,
      );
      // 冲销行（同一订单号 + 负份数）：旧口径 `SUM(CASE WHEN type='reversal' THEN -quantity ELSE quantity END)`
      // 会把它**加回**成 4 —— 退款反而让月单变大、可刷晋级。
      writeDb(INS_CM29, [
        9000291,
        `${PREFIX29}MO1`,
        lid29,
        '51.60',
        -2,
        '-4.64',
        'reversal',
        'settled',
        AT29,
        bjToday(),
        AT29,
        AT29,
      ]);
      const audit29b = await call('POST', '/leader/level/audit', { token: l29.token });
      const a29b = audit29b.body?.data;
      assert(
        audit29b.body?.code === 0 && a29b?.monthOrders === 2,
        '⭐⭐ §29 `monthOrdersOf` **排除冲销行**：追加一条 `reversal`（负份数）后月单**仍为 2** —— 旧 CASE 表达式会算出 **4**，即「退款越多、月单越大」，可直接刷出金牌/首席',
        `monthOrders=${a29b?.monthOrders}（旧口径会得 4）`,
      );

      // -------------------------------------------------------- I. 4.7 对账（不平）
      const recon29 = await call('POST', `${SCH29}/reconciliation/run`, {
        token: adminToken,
        body: { date: D29R },
      });
      const r29 = recon29.body?.data?.result;
      assert(
        recon29.body?.code === 0 &&
          recon29.body?.data?.date === D29R &&
          r29?.balanced === false &&
          r29?.diffCount >= 1 &&
          r29?.alerted === true,
        '⭐ §29 4.7 对账发现**不平**（D29R 有 1 张已付款订单却无任何流水）→ `balanced=false` 且**落了告警**',
        `code=${recon29.body?.code} balanced=${r29?.balanced} 差异数=${r29?.diffCount} alerted=${r29?.alerted}`,
      );
      assert(
        r29?.channelSource === 'local_only' && r29?.billAvailable === false,
        '⭐⭐ §29 4.7 **不许假装已与微信对平**（#55）：出参强制 `channel.source=local_only` + `billAvailable=false` —— 一期无商户号 / 无账单，若报成「已对平」，真正危险的差异（微信收了钱、系统不知道）将永远不可见',
        `source=${r29?.channelSource} billAvailable=${r29?.billAvailable}`,
      );
      const alog29 = readDb(
        "SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = 'finance' AND action = '对账不平' AND target_id = ?",
        [D29R],
      );
      const asnap29 = readDb(
        "SELECT snapshot FROM ab_operation_log WHERE module = 'finance' AND action = '对账不平' AND target_id = ?",
        [D29R],
      );
      assert(
        Number(alog29?.c) === 1 && String(asnap29?.snapshot ?? '').includes('微信'),
        '⭐ §29 不平**写操作日志**（`module=finance` / `action=对账不平` / `target_id=日期`）且快照里带「**不等于已与微信侧对平**」的 caveat —— 告警必须落在运营看得见的页面上，不能只写进服务器日志（没人会主动翻）',
        `日志数=${alog29?.c} caveat=${String(asnap29?.snapshot ?? '').includes('微信') ? '有' : '无'}`,
      );

      const recon29b = await call('POST', `${SCH29}/reconciliation/run`, {
        token: adminToken,
        body: { date: D29R },
      });
      const r29b = recon29b.body?.data?.result;
      const alog29b = readDb(
        "SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = 'finance' AND action = '对账不平' AND target_id = ?",
        [D29R],
      );
      assert(
        recon29b.body?.code === 0 &&
          r29b?.alerted === false &&
          String(r29b?.alertSkippedReason ?? '').includes('已有告警') &&
          Number(alog29b?.c) === 1,
        '⭐ §29 4.7 告警**幂等**：同一天重跑不再重复写（日志仍 1 条，`alerted=false` + 原因）—— 否则每次补跑都会在操作日志里堆一串重复告警',
        `alerted=${r29b?.alerted} 日志数=${alog29b?.c} 原因=${String(r29b?.alertSkippedReason ?? '').slice(0, 24)}…`,
      );

      const recon29c = await call('POST', `${SCH29}/reconciliation/run`, {
        token: adminToken,
        body: { date: D29B },
      });
      const r29c = recon29c.body?.data?.result;
      const alog29c = readDb(
        "SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = 'finance' AND action = '对账不平' AND target_id = ?",
        [D29B],
      );
      assert(
        recon29c.body?.code === 0 &&
          r29c?.balanced === true &&
          r29c?.alerted === false &&
          Number(alog29c?.c) === 0,
        '⭐ §29 4.7 **平的日期不写日志**（D29B 订单与流水一一匹配 → `balanced=true`、`alerted=false`、操作日志 0 条）—— 一年 365 条「已平」噪音会把这一页淹掉，真正的告警反而看不见',
        `balanced=${r29c?.balanced} alerted=${r29c?.alerted} 日志数=${alog29c?.c}`,
      );

      // -------------------------------------------------------- J. 时刻表：结算三任务的目标日期语义
      const sched29 = await call('GET', SCH29, { token: adminToken });
      const rows29 = sched29.body?.data?.list ?? [];
      const t29 = (n) => rows29.find((r) => r.task === n) ?? null;
      assert(
        t29('reconciliation')?.dateKind === 'yesterday' &&
          String(t29('reconciliation')?.dateKindLabel ?? '').includes('前一日') &&
          t29('commission-settle')?.dateKind === 'yesterday' &&
          t29('auto-confirm')?.dateKind === 'today',
        '⭐⭐ §29 **`reconciliation` 对「昨日」**（M4-2 改正，文档原写 `today` 是错的）：04:00 对「今日」只能核 `00:00–04:00` 这 4 小时切片，昨日 23:00 后的流水要等**次日**才被覆盖 —— 等于每天都漏核一段',
        `recon=${t29('reconciliation')?.dateKind}/${t29('reconciliation')?.dateKindLabel} settle=${t29('commission-settle')?.dateKind} confirm=${t29('auto-confirm')?.dateKind}`,
      );

      // ------------------------------------------- J2. 已入账佣金的退款冲销（settled 路径）
      // 原 §13 的「写负行 + 扣余额」覆盖随两段式迁到这里 —— 在**隔离夹具**里跑，
      // 不再依赖 leader#1 的既有余额，也不会给后续章节留下余额漂移。
      const rf29 = await call('POST', `/admin/orders/${PREFIX29}D1/force-refund`, {
        token: adminToken,
        body: { reason: 'e2e 餐品异物 · 现场客诉', reasonType: 'quality', amountFen: 5160 },
      });
      const rf29d = rf29.body?.data;
      assert(
        rf29.body?.code === 0 && rf29d?.status === 'refunded' && rf29d?.refundedFen === 5160,
        '§29 已入账佣金对应的订单可正常退款（D29C 的 D1 单 · 可退额 5160 分 = 51.60）',
        `code=${rf29.body?.code} status=${rf29d?.status} refunded=${rf29d?.refundedFen}`,
      );
      assert(
        rf29d?.reversal?.commissionReversedFen === 464 &&
          rf29d?.reversal?.commissionReversedQuantity === -2,
        '§29 冲销出参恒为「金额正、份数为负」（4.64 → −2 份）—— 与待入账分支的**出参形态一致**（§13 已验），端上不需要分叉',
        `reversed=${rf29d?.reversal?.commissionReversedFen} qty=${rf29d?.reversal?.commissionReversedQuantity}`,
      );
      const rfRows29 = readRows(
        'SELECT type, status, amount FROM ab_commission WHERE order_id = (SELECT id FROM ab_order WHERE order_no = ?) ORDER BY id',
        [`${PREFIX29}D1`],
      );
      assert(
        rfRows29.length === 2 &&
          rfRows29[0].type === 'normal' &&
          rfRows29[0].status === 'cancelled' &&
          Number(rfRows29[0].amount) > 0 &&
          rfRows29[1].type === 'reversal' &&
          Number(rfRows29[1].amount) < 0,
        '⭐⭐ §29 **已入账**佣金被退款时走 `reversal` 路径（C9）：写负向冲销新行、原行只翻 `status=cancelled`、**原金额保留** —— 发生额永久保真，历史不可改写',
        JSON.stringify(rfRows29.map((r) => `${r.type}/${r.status}/${r.amount}`)),
      );
      const bal29c = readDb('SELECT balance FROM ab_balance WHERE user_id = ?', [uid29]);
      assert(
        Math.round(Number(bal29c?.balance) * 100) === 1160,
        '§29 已入账佣金被冲销 → 余额同步扣减（16.24 − 4.64 = **¥11.60**）—— 与 §13 的待入账分支正好构成**两条路径的分水岭**：钱进过余额才扣得回来',
        `余额=${bal29c?.balance}`,
      );
      assert(
        Number(rf29d?.reversal?.supplierShareAdjusted ?? -1) === 0 &&
          rf29d?.reversal?.supplierShareMode === 'not_applicable',
        '§29 自营口径（2026-09-16 裁定 1）：用户退款**不冲减**供应商采购应付（`supplierShareMode=not_applicable`）—— 半成品在出餐日已交付，钱照付；改了这条会立刻撞红',
        `adjusted=${rf29d?.reversal?.supplierShareAdjusted} mode=${rf29d?.reversal?.supplierShareMode}`,
      );

      // -------------------------------------------------------- K. 夹具还原
      writeDb("DELETE FROM ab_operation_log WHERE action = '对账不平' AND target_id IN (?, ?)", [
        D29R,
        D29B,
      ]);
      writeDb('DELETE FROM ab_balance_log WHERE user_id = ?', [uid29]);
      writeDb('DELETE FROM ab_balance WHERE user_id = ?', [uid29]);
      writeDb('DELETE FROM ab_commission WHERE team_leader_id = ?', [lid29]);
      writeDb('DELETE FROM ab_refund WHERE order_no LIKE ?', [`${PREFIX29}%`]);
      writeDb('DELETE FROM ab_payment_log WHERE order_no LIKE ?', [`${PREFIX29}%`]);
      writeDb('DELETE FROM ab_order WHERE order_no LIKE ?', [`${PREFIX29}%`]);
      writeDb('DELETE FROM ab_team_leader WHERE user_id = ?', [uid29]);
      writeDb('DELETE FROM ab_user WHERE openid = ?', [L29OPENID]);
      // ⚠️ 买手也要一起清（与团长同一个道理：`ab_user` 行留着，`§29 前置` 的
      //    「专用账号」假设就会在第二次重跑时变成「复用上一轮的脏账号」）
      writeDb('DELETE FROM ab_user WHERE openid = ?', [buy29Openid]);

      const left29 = {
        o: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_order WHERE order_no LIKE ?', [`${PREFIX29}%`])?.c ??
            -1,
        ),
        c: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_commission WHERE team_leader_id = ?', [lid29])?.c ??
            -1,
        ),
        b: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_balance WHERE user_id = ?', [uid29])?.c ?? -1,
        ),
        l: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_team_leader WHERE user_id = ?', [uid29])?.c ?? -1,
        ),
        /**
         * ⚠️ 计数口径**必须覆盖两个夹具账号**（团长 `L29OPENID` + 买手 `buy29Openid`）。
         *    只查团长那个 openid 的话，买手漏删也照样报 0 —— 「还原校验」自己变成假绿，
         *    而下一次重跑会在 `INSERT ab_user` 上撞唯一键，表现成「偶发红」。
         */
        u: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_user WHERE openid IN (?, ?)', [
            L29OPENID,
            buy29Openid,
          ])?.c ?? -1,
        ),
        r: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_refund WHERE order_no LIKE ?', [`${PREFIX29}%`])
            ?.c ?? -1,
        ),
      };
      assert(
        Object.values(left29).every((v) => v === 0),
        '§29 夹具还原：退款单 / 订单 / 佣金 / 余额 / 团长 / 用户全部清除 —— 佣金行与余额行不还原，下一次重跑的平台负债就会凭空多出 ¥16.24，并让 D38↔D33 的对账断言在「两次读之间」产生假绿',
        `r=${left29.r} o=${left29.o} c=${left29.c} b=${left29.b} l=${left29.l} u=${left29.u}`,
      );
    }
  }

  // ==========================================================================
  // §30 M4-3 队列消费者 + 订阅消息投递点（4.9 / 4.10）
  // ==========================================================================
  //
  // 本节的三个核心不变量：
  //   ① ⭐⭐ **外部通道调用已移出 DB 事务** —— 微信退款失败时**不回滚账务**
  //      （旧实现：事务内先调通道，失败即整笔回滚 → 「钱退了系统没记录」的反面
  //      「单子回滚了钱也没退」都能发生）。失败改为**入队退避重试**，
  //      `refundNo` 作微信幂等键保证重试不会重复出款。
  //   ② ⭐ **失败要说得出话**：重试耗尽 → 进死信 + 写 `ab_operation_log`
  //      （`module=queue`）—— 队列最大的风险不是「失败」而是「静默失效」。
  //   ③ ⭐ **接线 ≠ 启用**：`leader_apply` / `commission_settled` 已接线（`wiring=live`），
  //      但一期没有微信模板 ID → 场景仍未启用 → **不投递、不留日志、不算任务失败**。
  //
  // ⚠️ 隔离日期避开 §18–§29 已用过的 today ± {1,10,60,90,130,190,200,205,208,209,210,212,365}
  // ⚠️ 队列驱动由 gate 注入 `QUEUE_DRIVER=memory`（本机无 Redis）+ `QUEUE_BACKOFF_BASE_MS=20`
  //    （把退避压到毫秒级，否则「验证重试」要真等好几秒）。
  // ==========================================================================
  {
    log('\n§30 M4-3 队列消费者 + 订阅消息投递点（4.9 / 4.10）');

    const Q30 = '/admin/queue';
    const TPL30 = '/admin/system/templates';
    const SCH30 = '/admin/schedule';
    const PREFIX30 = `E2E30${stamp}`;
    const D30S = addDaysStr(bjToday(), -213); // 结算出餐日
    const D30R = addDaysStr(bjToday(), -214); // 通道失败注入单
    const D30K = addDaysStr(bjToday(), -215); // 通道成功对照单
    const AT30 = `${bjToday()} 02:00:00.000`;
    const PAID30 = (d) => `${d} 02:00:00.000`;

    /**
     * ⚠️ 与 `apps/api-server/src/providers/wx-pay/mock-wx-pay.provider.ts` 的
     *    `MOCK_REFUND_FAIL_MARKER` **必须字面一致**。不一致时下面的断言会
     *    **立刻红**（退款会成功 → `retryQueued=false`），不会静默跳过 ——
     *    这是「测试侧复制一个字面量」可以接受的**唯一**理由：不一致是自曝的。
     */
    const FAIL_MARK = '__mock_refund_fail__';

    const qRow = (stats, queue) => (stats?.queues ?? []).find((t) => t.queue === queue);
    /** 轮询队列计数直到条件成立（异步消费，不能读一次就断言） */
    const waitQueue30 = async (queue, pred, timeout = 5000) => {
      const deadline = Date.now() + timeout;
      let last = null;
      for (;;) {
        const r = await call('GET', Q30, { token: adminToken });
        last = qRow(r.body?.data, queue);
        if (last && pred(last)) return last;
        if (Date.now() > deadline) return last;
        await sleep(100);
      }
    };

    // ---------------------------------------------------------- A. 队列状态端点
    const q30 = await call('GET', Q30, { token: adminToken });
    const q30d = q30.body?.data;
    assert(
      q30.body?.code === 0 && q30d?.driver === 'memory' && q30d?.durable === false,
      '⭐ §30 `GET /admin/queue` **如实报告「这个队列会不会丢任务」**：e2e 走 `QUEUE_DRIVER=memory` → `driver=memory` + `durable=false` —— M4-3 刻意**不做静默降级**（`KvService` 那种「连不上就退回内存 + WARN」在队列上不成立：丢一条「退款待重试」既无报错也无处可查）',
      `code=${q30.body?.code} driver=${q30d?.driver} durable=${q30d?.durable}`,
    );
    assert(
      (q30d?.queues ?? []).length === 4 &&
        (q30d?.queues ?? [])
          .map((t) => t.queue)
          .sort()
          .join(',') === 'export-task,order-paid,refund-apply,settle-orders',
      '§30 四个队列（支付后续 / 退款后续 / 结算后续 / 导出作业）**全部在册**，且空桶也出现 —— 早期调用（健康检查早于消费者注册）不会得到「队列不存在」的错觉',
      `queues=${(q30d?.queues ?? []).map((t) => t.queue).join(',')}`,
    );
    assert(
      (q30d?.queues ?? []).every(
        (t) =>
          !!t.label &&
          ['waiting', 'active', 'delayed', 'failed', 'completed'].every(
            (k) => typeof t[k] === 'number',
          ),
      ) &&
        Number(q30d?.attempts) === 3 &&
        Number(q30d?.backoffBaseMs) > 0,
      '§30 每队列下发五项计数 + `attempts`/`backoffBaseMs` 运行参数；⭐ `attempts=3` 在两个驱动下都表示**总共执行 3 次**（不是「重试 3 次」）—— 语义对齐是「换驱动不改行为」的底线',
      `attempts=${q30d?.attempts} backoff=${q30d?.backoffBaseMs}`,
    );
    assert(
      String(q30d?.note ?? '').includes('重启即丢'),
      '⭐ 驱动说明文案随状态一起下发（端上/运维不再各写一份）：「memory = 进程内，**进程重启即丢**，且多实例部署时任务不跨实例分发」',
      `note 含关键词=${String(q30d?.note ?? '').includes('重启即丢')}`,
    );

    // ---- 权限：只读运行态，白名单**不含** finance / viewer（与 D47–D50 看板相反）
    const finOnQ30 = await call('GET', Q30, { token: fin2.token });
    const supOnQ30 = await call('GET', Q30, { token: sup2.token });
    const op30Name = `e2e_op30_${stamp}`;
    const mkOp30 = await call('POST', '/admin/system/accounts', {
      token: adminToken,
      body: {
        username: op30Name,
        password: PWD,
        role: 'operator',
        realName: 'e2e 运营（队列只读）',
      },
    });
    const op30 = await adminLogin(op30Name, PWD);
    const opOnQ30 = await call('GET', Q30, { token: op30.token });
    assert(
      finOnQ30.body?.code === 10003 && supOnQ30.body?.code === 10003,
      '⭐ §30 队列端点两级白名单：**finance / 供应商都不在白名单** → 10003 —— 与 D47–D50 看板（含 viewer）刻意相反：那边是**业务数据**（只读角色本就该看），这里是**运行态实现细节**（驱动名/积压/重试参数），给业务观察者看没有用途，只是扩大暴露面',
      `finance=${finOnQ30.body?.code} supplier=${supOnQ30.body?.code}`,
    );
    assert(
      typeof supOnQ30.body?.message === 'string' &&
        supOnQ30.body.message !== '' &&
        supOnQ30.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(supOnQ30.body?.message)}`,
    );
    assert(
      typeof finOnQ30.body?.message === 'string' &&
        finOnQ30.body.message !== '' &&
        finOnQ30.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(finOnQ30.body?.message)}`,
    );
    assert(
      mkOp30.body?.code === 0 && opOnQ30.body?.code === 0,
      '§30 白名单**含 operator**（运维要能第一时间看到「退款任务在重试」）—— 与 P39 打包任务同一考量',
      `mk=${mkOp30.body?.code} operator=${opOnQ30.body?.code}`,
    );

    // ---------------------------------------------------------- B. 夹具原料
    const base30 = readDb(
      `SELECT b.id AS bid, b.building_group_id AS gid, m.id AS smid, a.id AS aid
         FROM ab_building b, ab_set_meal m, ab_meal_assignment a
        WHERE b.building_group_id IS NOT NULL
        ORDER BY b.id, m.id, a.id LIMIT 1`,
    );
    const openB30 = readDb(
      `SELECT b.id AS bid FROM ab_building b
        WHERE b.status = 1 AND b.building_group_id IS NOT NULL
        ORDER BY b.id LIMIT 1`,
    );
    assert(
      !!base30 && !!openB30,
      '§30 前置：夹具原料齐备（有楼群的楼 / 套餐 / 分配行 + 1 个在营楼用于团长申请）',
      `bid=${Number(base30?.bid)} gid=${Number(base30?.gid)} op=${Number(openB30?.bid)}`,
    );

    if (base30 && openB30) {
      const B30 = Number(base30.bid);
      const G30 = Number(base30.gid);
      const SM30 = Number(base30.smid);
      const A30 = Number(base30.aid);
      const OPENB30 = Number(openB30.bid);

      // 专用团长账号（不能借既有团长 —— 别人账上已有余额会让「入账前余额不变」这类断言假绿）
      const L30CODE = `${PREFIX30}l`;
      const L30OPENID = `mock_openid_${L30CODE}`;
      writeDb(
        'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
        [L30OPENID, `${PREFIX30}队列团长`, AT30, AT30],
      );
      const uid30 = Number(readDb('SELECT id FROM ab_user WHERE openid = ?', [L30OPENID])?.id ?? 0);
      writeDb(
        'INSERT INTO ab_team_leader (user_id, building_id, phone, real_name, level, commission_rate, status, total_orders, total_commission, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0.00, 0, ?, ?)',
        [
          uid30,
          B30,
          `139${String(stamp).slice(-8)}`,
          `${PREFIX30}队列团长`,
          'formal',
          '0.0900',
          AT30,
          AT30,
        ],
      );
      const lid30 = Number(
        readDb('SELECT id FROM ab_team_leader WHERE user_id = ?', [uid30])?.id ?? 0,
      );

      const INS_O30 =
        'INSERT INTO ab_order (order_no, user_id, team_leader_id, building_id, building_group_id, set_meal_id, assignment_id, meal_date, quantity, unit_price, total_amount, balance_used, discount_amount, pay_amount, status, version, paid_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, ?, ?, ?)';
      const mkOrder30 = (no, date, status, qty) => {
        const total = qty * 25.8;
        writeDb(INS_O30, [
          no,
          uid30,
          lid30,
          B30,
          G30,
          SM30,
          A30,
          date,
          qty,
          '25.80',
          total.toFixed(2),
          total.toFixed(2),
          status,
          PAID30(date),
          AT30,
          AT30,
        ]);
        return Number(readDb('SELECT id FROM ab_order WHERE order_no = ?', [no])?.id ?? 0);
      };
      const INS_P30 =
        "INSERT INTO ab_payment_log (order_id, order_no, transaction_id, pay_amount, pay_method, status, paid_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'wxpay_jsapi', 'success', ?, ?, ?)";
      const mkPay30 = (orderId, no, amount, txn, date) =>
        writeDb(INS_P30, [orderId, no, txn, amount, PAID30(date), AT30, AT30]);

      // 结算日：1 张 completed 单 + 1 条 **pending** 佣金（4.5 的输入）
      const o30S1 = mkOrder30(`${PREFIX30}S1`, D30S, 'completed', 1);
      writeDb(
        "INSERT INTO ab_commission (order_id, order_no, team_leader_id, leader_level, rate, base_amount, quantity, amount, type, status, settled_at, meal_date, payout_channel, tax_withheld_amount, created_at, updated_at) VALUES (?, ?, ?, 'formal', '0.0900', ?, ?, ?, 'normal', 'pending', NULL, ?, 'FLEX_MANUAL', '0.00', ?, ?)",
        [o30S1, `${PREFIX30}S1`, lid30, '25.80', 1, '2.32', D30S, AT30, AT30],
      );

      // 退款两单：R1 走失败注入、K1 走成功对照（各 2 份 = 51.60，微信全额实付）
      const o30R1 = mkOrder30(`${PREFIX30}R1`, D30R, 'paid', 2);
      mkPay30(o30R1, `${PREFIX30}R1`, '51.60', `${PREFIX30}TXR`, D30R);
      const o30K1 = mkOrder30(`${PREFIX30}K1`, D30K, 'paid', 2);
      mkPay30(o30K1, `${PREFIX30}K1`, '51.60', `${PREFIX30}TXK`, D30K);

      // 申请团长用的干净用户（不能复用 uid30 —— 他已是团长，会撞 20007）
      const A30CODE = `${PREFIX30}a`;
      const A30OPENID = `mock_openid_${A30CODE}`;
      writeDb(
        'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
        [A30OPENID, `${PREFIX30}申请者`, AT30, AT30],
      );
      const uidA30 = Number(
        readDb('SELECT id FROM ab_user WHERE openid = ?', [A30OPENID])?.id ?? 0,
      );
      const uA30 = await userLogin(`dev:${A30CODE}`);

      // -------------------------------------------------------- C. settle-orders（真跑批）
      const cmBefore30 = readDb(
        "SELECT status FROM ab_commission WHERE order_no = ? AND status = 'pending'",
        [`${PREFIX30}S1`],
      );
      const balBefore30 = readDb('SELECT balance FROM ab_balance WHERE user_id = ?', [uid30]);
      assert(
        cmBefore30?.status === 'pending' && !balBefore30,
        '§30 前置：佣金行 `pending` 且**尚无余额账户**（入账前后对比才有意义）',
        `cm=${cmBefore30?.status} 账户=${balBefore30 ? '有' : '无'}`,
      );

      const settle30 = await call('POST', `${SCH30}/commission-settle/run`, {
        token: adminToken,
        body: { date: D30S },
      });
      const s30 = settle30.body?.data?.result;
      assert(
        settle30.body?.code === 0 && s30?.settled === 1 && s30?.leaders?.length === 1,
        '§30 4.5 佣金入账：1 条 `pending` → `settled` + 进团长余额',
        `code=${settle30.body?.code} settled=${s30?.settled} leaders=${s30?.leaders?.length}`,
      );
      assert(
        s30?.notifyQueued === 1,
        '⭐ §30 **入账后按团长逐个入队通知**（`notifyQueued=1`）—— 不按「整批一条」：订阅消息必须能寻址到具体收件人，整批载荷没有收件人，消费者只能写日志，「通知用户」实际没发生却看起来成功；拆成一人一条后独立重试、死信粒度到人',
        `notifyQueued=${s30?.notifyQueued} leaders=${s30?.leaders?.length}`,
      );

      const sq30 = await waitQueue30('settle-orders', (t) => t.completed >= 1 && t.waiting === 0);
      assert(
        !!sq30 && sq30.completed >= 1 && sq30.failed === 0 && sq30.waiting === 0,
        '⭐ §30 结算通知任务**被消费且正常结束**（`completed≥1` / `failed=0`）—— 场景 `commission_settled` 未启用（缺模板 ID）时 `notify()` 返回 `delivered=false`，这是**如实状态、不是失败**：把它当失败去重试三次再进死信，会让真正的故障淹没在「每天一条假死信」里',
        `completed=${sq30?.completed} failed=${sq30?.failed} waiting=${sq30?.waiting}`,
      );
      const msg30 = readDb('SELECT COUNT(*) AS c FROM ab_message WHERE user_id = ?', [uid30]);
      assert(
        Number(msg30?.c ?? -1) === 0,
        '⭐ §30 **未启用 = 不投递且不留日志**（`ab_message` 的语义是「发过什么」）—— 与 M3-12 同口径，本批新增的两个投递点不得开例外',
        `ab_message 行数=${msg30?.c}`,
      );

      const settle30b = await call('POST', `${SCH30}/commission-settle/run`, {
        token: adminToken,
        body: { date: D30S },
      });
      const s30b = settle30b.body?.data?.result;
      assert(
        settle30b.body?.code === 0 && s30b?.settled === 0 && s30b?.notifyQueued === 0,
        '⭐ §30 结算通知**幂等**：重跑 `settled=0` **且 `notifyQueued=0`** —— 入账是幂等的，通知也必须跟着幂等，否则重跑一次就给团长重复发一遍「你的佣金已入账」',
        `settled=${s30b?.settled} notifyQueued=${s30b?.notifyQueued}`,
      );

      // -------------------------------------------------------- D. refund-apply（失败 → 重试耗尽 → 死信）
      const dlBefore30 = Number(
        readDb(
          "SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = 'queue' AND action = '任务重试耗尽'",
        )?.c ?? 0,
      );
      const failCountBefore30 = (await call('GET', Q30, { token: adminToken })).body?.data;
      const raFailBefore30 = qRow(failCountBefore30, 'refund-apply')?.failed ?? 0;

      const rf30 = await call('POST', `/admin/orders/${PREFIX30}R1/force-refund`, {
        token: adminToken,
        body: {
          reason: `e2e 通道失败注入 ${FAIL_MARK}`,
          reasonType: 'quality',
          amountFen: 5160,
        },
      });
      const rf30d = rf30.body?.data;
      assert(
        rf30.body?.code === 0 &&
          rf30d?.wxDelivered === false &&
          rf30d?.retryQueued === true &&
          rf30d?.status === 'failed',
        '⭐⭐ §30 **外部通道调用已移出 DB 事务**：微信退款失败时接口仍返回 `code=0`（**账务已落库、绝不回滚**），并明确回带 `wxDelivered=false` + `retryQueued=true` + 单据 `failed` —— 改造前是「事务内先调通道、失败即整笔回滚（40010）」，那会同时留下两个方向的错：通道成功而事务回滚 = **钱退了系统没记录**；通道失败则整笔退款作废、运营只能从头再来',
        `code=${rf30.body?.code} wxDelivered=${rf30d?.wxDelivered} retryQueued=${rf30d?.retryQueued} status=${rf30d?.status}`,
      );
      assert(
        rf30d?.tips && String(rf30d.tips).length > 0,
        '§30 失败时**下发人话说明**（`tips`）—— 运营看到「退款失败」必须同时知道「钱到底退没退、接下来会怎样」，否则只会收到一通电话',
        `tips=${String(rf30d?.tips ?? '').slice(0, 60)}…`,
      );

      const ordRow30 = readDb('SELECT status, pay_amount FROM ab_order WHERE order_no = ?', [
        `${PREFIX30}R1`,
      ]);
      const rfRow30 = readDb(
        'SELECT status, wx_refund_no, audit_remark FROM ab_refund WHERE order_no = ?',
        [`${PREFIX30}R1`],
      );
      assert(
        ordRow30?.status === 'refunded' && rfRow30?.status === 'failed',
        '⭐⭐ §30 账务与通道**各自定稿、互不牵制**：订单已是 `refunded`（账务按「已受理」收口），退款单是 `failed`（通道那段待重试）—— 这一对正是「失败不回滚账务」的机械证据；若改成回滚，用户会看到「余额退回来了又扣走」',
        `order=${ordRow30?.status} refund=${rfRow30?.status}`,
      );
      assert(
        (rfRow30?.wx_refund_no ?? null) === null,
        '§30 未受理的通道**不写 `wx_refund_no`** —— 留空才是诚实的：写个假的单号等于伪造凭证，对账时无从分辨',
        `wx_refund_no=${rfRow30?.wx_refund_no ?? 'NULL'}`,
      );

      const dl30 = await waitDb(
        "SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = 'queue' AND action = '任务重试耗尽'",
        [],
        (r) => Number(r.c) > dlBefore30,
        { timeout: 6000, interval: 100 },
      );
      assert(
        Number(dl30?.c ?? 0) > dlBefore30,
        '⭐⭐ §30 **重试耗尽 → 进死信 + 写操作日志**（`module=queue` / `action=任务重试耗尽`）—— 队列最大的风险不是「失败」而是**静默失效**：重试耗尽的含义是「这件事已经没有人再管了」，只打一条日志（会随轮转消失）不够，必须落在运营会主动去查的表里（与 M3-15 对账告警同一张表）',
        `死信行 前=${dlBefore30} 后=${dl30?.c}`,
      );
      const dlRow30 = readDb(
        "SELECT target_id, request_data, snapshot FROM ab_operation_log WHERE module = 'queue' AND action = '任务重试耗尽' ORDER BY id DESC LIMIT 1",
      );
      const parse30 = (v) => {
        if (v === null || v === undefined) return {};
        if (typeof v === 'object') return v;
        try {
          return JSON.parse(String(v));
        } catch {
          return {};
        }
      };
      const dlPayload30 = parse30(dlRow30?.request_data);
      const dlSnap30 = parse30(dlRow30?.snapshot);
      assert(
        dlRow30?.target_id === 'refund-apply' &&
          Number(dlPayload30?.attempts) === 3 &&
          !!dlPayload30?.payload?.refundNo,
        '⭐ §30 死信日志**可人工处理**：`target_id` 指出是哪个队列、`requestData.payload` 带业务主键（`refundNo`）、`attempts=3` 证明正好执行 3 次后停止 —— 「任务失败」四个字无法执行，必须能顺着它找到**具体哪一笔退款**',
        `target=${dlRow30?.target_id} attempts=${dlPayload30?.attempts} refundNo=${dlPayload30?.payload?.refundNo ? '有' : '无'}`,
      );
      assert(
        typeof dlSnap30?.hint === 'string' && dlSnap30.hint.includes('可安全重放'),
        '§30 死信快照带**下一步指引**（「支付/退款类任务幂等，可安全重放」）—— 指引写进数据而不是只写进代码注释',
        `hint=${String(dlSnap30?.hint ?? '').slice(0, 40)}…`,
      );

      const qAfterFail30 = (await call('GET', Q30, { token: adminToken })).body?.data;
      const raFailAfter30 = qRow(qAfterFail30, 'refund-apply')?.failed ?? 0;
      assert(
        raFailAfter30 > raFailBefore30,
        '⭐ §30 队列状态里的 `failed` **= 重试耗尽进死信**（不是「失败过一次」——中间重试仍在 waiting/delayed）—— 口径写在出参里，避免运维把「重试中」读成「已经放弃」',
        `failed 前=${raFailBefore30} 后=${raFailAfter30}`,
      );

      // -------------------------------------------------------- E. 成功对照（同一条链路）
      const rfK30 = await call('POST', `/admin/orders/${PREFIX30}K1/force-refund`, {
        token: adminToken,
        body: { reason: 'e2e 通道成功对照', reasonType: 'quality', amountFen: 5160 },
      });
      const rfK30d = rfK30.body?.data;
      const rfRowK30 = readDb('SELECT status, wx_refund_no FROM ab_refund WHERE order_no = ?', [
        `${PREFIX30}K1`,
      ]);
      assert(
        rfK30.body?.code === 0 &&
          rfK30d?.wxDelivered === true &&
          rfK30d?.retryQueued === false &&
          rfK30d?.status === 'refunded',
        '⭐ §30 对照：通道正常 → `wxDelivered=true` / `retryQueued=false` / 单据 `refunded`，**同步试一次**保留（微信退款正常是秒级，用户/运营立即看到结果），只有失败才转异步',
        `wxDelivered=${rfK30d?.wxDelivered} retryQueued=${rfK30d?.retryQueued} status=${rfK30d?.status}`,
      );
      assert(
        rfRowK30?.status === 'refunded' && /^mock_refund_/.test(String(rfRowK30?.wx_refund_no)),
        '§30 成功时**收口 `refunded` + 落 `wx_refund_no`**（通道凭证）—— 与失败时的 NULL 正好构成「单据字段如实反映通道真实结果」',
        `status=${rfRowK30?.status} no=${rfRowK30?.wx_refund_no}`,
      );

      // -------------------------------------------------------- F. leader_apply 投递点
      const ap30 = await call('POST', '/leader/apply', {
        token: uA30.token,
        body: {
          buildingId: OPENB30,
          phone: `137${String(stamp).slice(-8)}`,
          realName: `${PREFIX30}申请者`,
          agreementVersion: 'v1.0',
        },
      });
      assert(
        ap30.body?.code === 0 && ap30.body?.data?.isLeader === true,
        '⭐ §30 L17 接上「团长申请确认」通知后，**通知失败不影响申请**：仍返回 `isLeader=true` —— 通知是**既成事实的告知**，绝不能把一笔成功的申请变成失败（`MessageService.notify` 不抛异常 + 服务内再兜一层 try）',
        `code=${ap30.body?.code} isLeader=${ap30.body?.data?.isLeader}`,
      );
      const apMsg30 = readDb('SELECT COUNT(*) AS c FROM ab_message WHERE user_id = ?', [uidA30]);
      const apTpl30 = readDb(
        'SELECT enabled, wechat_template_id FROM ab_message_template WHERE scene = ?',
        ['leader_apply'],
      );
      assert(
        apTpl30?.enabled === 0 && Number(apMsg30?.c ?? -1) === 0,
        '⭐ §30 场景 `leader_apply` **已接线但未启用**（缺微信模板 ID）→ 不投递、不留日志、**也不算任务失败** —— 「接线（`wiring=live`）」与「启用（`enabled=1`）」是两件事，本批把两者都如实暴露：代码接好了，配置还没到',
        `enabled=${apTpl30?.enabled} ab_message=${apMsg30?.c}`,
      );

      // -------------------------------------------------------- G. 订阅授权清单（端上真正需要的那一半）
      const sub30 = await call('GET', '/me/subscribe/templates', { token: uA30.token });
      const sub30d = sub30.body?.data;
      assert(
        sub30.body?.code === 0 && (sub30d?.list ?? []).length === 0,
        '⭐ §30 一期订阅授权清单**必然为空**：没有微信账号 → 模板 ID 全空 → 没有可授权的对象。端上此时**什么都不做**，而不是拿假 ID 去调 `requestSubscribeMessage`',
        `code=${sub30.body?.code} list=${(sub30d?.list ?? []).length}`,
      );
      assert(
        String(sub30d?.note ?? '').includes('43101') &&
          String(sub30d?.note ?? '').includes('通常是正常的'),
        '⭐⭐ §30 口径**必须下发**：「列表为空**通常是正常的**」+「微信订阅消息为**一次性授权**，没授权服务端推不出去（微信回 `43101 用户拒绝接收`）」—— 「必推项」指的是**产品意图**（原型：退款结果必推），不是「无需用户同意」；不写明，端上会把空清单当故障、运营会以为必推是自动的',
        `note 长度=${String(sub30d?.note ?? '').length}`,
      );

      // 给 commission_settled 临时配上模板 ID + 启用 → 清单里必须**恰好出现这一条**
      const tpl30 = await call('GET', TPL30, { token: adminToken });
      const t30 = (list, scene) => (list ?? []).find((t) => t.scene === scene);
      const cmTpl30 = t30(tpl30.body?.data?.list, 'commission_settled');
      const rrTpl30 = t30(tpl30.body?.data?.list, 'refund_result');
      assert(
        !!cmTpl30?.id && !!rrTpl30?.id,
        '§30 前置：模板行已持久化（D59 出参带 id）',
        `commission_settled=#${cmTpl30?.id} refund_result=#${rrTpl30?.id}`,
      );
      assert(
        cmTpl30?.requestSubscribe === true &&
          cmTpl30?.wiring === 'live' &&
          cmTpl30?.subscribeTemplateId === null,
        '§30 出参带 `requestSubscribe`（场景是否属用户端需求）+ `subscribeTemplateId`（**此刻实际可授权的模板 ID**，null = 不该请求）—— 页面据此解释「为什么后台能看到场景、用户却收不到」',
        `req=${cmTpl30?.requestSubscribe} wiring=${cmTpl30?.wiring} id=${cmTpl30?.subscribeTemplateId ?? 'NULL'}`,
      );

      const setTpl30 = await call('PUT', `${TPL30}/${cmTpl30.id}`, {
        token: adminToken,
        body: { wechatTemplateId: `E2E30_TPL_${stamp}`, enabled: 1 },
      });
      const sub30b = await call('GET', '/me/subscribe/templates', { token: uA30.token });
      const sub30bList = sub30b.body?.data?.list ?? [];
      assert(
        setTpl30.body?.code === 0 &&
          sub30bList.length === 1 &&
          sub30bList[0]?.scene === 'commission_settled' &&
          sub30bList[0]?.templateId === `E2E30_TPL_${stamp}`,
        '⭐⭐ §30 配好模板 ID + 启用后，清单**恰好出现这一条**（模板 ID 由服务端下发，端上不硬编码 —— 硬编码等于第二份真相：运营换模板后端上还在请求旧 ID，两边都不报错）',
        `code=${setTpl30.body?.code} list=${sub30bList.map((t) => t.scene).join(',') || '空'}`,
      );
      assert(
        !sub30bList.some((t) => t.scene === 'refund_result'),
        '⭐ §30 **四条件过滤真的在过滤**：`refund_result` 同样是「用户端场景 + 已接线 + 需授权」，但**没配模板 ID** → 不进清单（没有可授权的对象，请求了也白请求）',
        `包含 refund_result=${sub30bList.some((t) => t.scene === 'refund_result')}`,
      );
      assert(
        (tpl30.body?.data?.list ?? []).every(
          (t) => t.requestSubscribe !== true || t.wiring === 'live',
        ),
        '⭐ §30 结构性不变式：`requestSubscribe=true` 的场景**必须已接线**（否则就是「索权不用」—— 向用户要一个我们根本不会用的授权，微信平台明确反对）',
        '',
      );
      const restoreTpl30 = await call('PUT', `${TPL30}/${cmTpl30.id}`, {
        token: adminToken,
        body: { wechatTemplateId: null, enabled: 0 },
      });
      assert(
        restoreTpl30.body?.code === 0,
        '§30 模板还原（临时启用只为本节断言，改完立刻恢复 —— 模板是**全局**的，留着脏状态会让下一次运行偶发失败）',
        `code=${restoreTpl30.body?.code}`,
      );

      // ------------------------------------- G2. 跨端落地页一致性（机械校验）
      // ⚠️ 这条断言防的是一类**四处都不报错**的静默失效：`refund_result` 的通知落地页
      //    曾硬编码成 `pages/order/detail`，而 `pages.json` 里的真实路由是
      //    `pages/order-detail/order-detail` —— 投递日志显示「成功」，微信也照发，
      //    用户点开通知却落到一个不存在的页面，**服务端与微信两侧都不会报错**
      //    （微信不校验 `page`，服务端也不解析小程序路由）。
      //    故此处把 `NOTIFY_PAGES` 与 `pages.json` 做一次**机械对账**：
      //    凡服务端会下发给微信的落地页，端上必须真存在。
      const specSrc30 = readFileSync(
        join(ROOT, 'apps/api-server/src/modules/admin/template/message-template.specs.ts'),
        'utf8',
      );
      const notifyBlock30 =
        /export const NOTIFY_PAGES\s*=\s*\{([\s\S]*?)\}\s*as const;/.exec(specSrc30)?.[1] ?? '';
      const notifyPages30 = [...notifyBlock30.matchAll(/'([^']+)'/g)].map((m) => m[1]);
      const declaredPages30 = new Set(
        (
          JSON.parse(readFileSync(join(ROOT, 'apps/miniprogram/src/pages.json'), 'utf8')).pages ??
          []
        ).map((p) => p.path),
      );
      const dangling30 = notifyPages30.filter((p) => !declaredPages30.has(p));
      assert(
        notifyPages30.length >= 3 && dangling30.length === 0,
        '⭐⭐ §30 服务端下发的**落地页必须在小程序里真实存在**（`NOTIFY_PAGES` ⊆ `pages.json`）—— 订阅消息的 `page` 是**唯一的跨端字符串契约**，写错时微信照收、服务端照发、端上点开却落到空白页，四处都不报错；这条机械对账是它唯一的防线',
        `pages=${notifyPages30.length} dangling=${dangling30.join(',') || '无'}`,
      );

      // -------------------------------------------------------- H. 夹具还原
      writeDb("DELETE FROM ab_operation_log WHERE module = 'queue' AND action = '任务重试耗尽'");
      writeDb('DELETE FROM ab_admin_user WHERE username = ?', [op30Name]);
      // ⚠️ **不删模板行**（只还原取值）：它是种子里就有的行，删掉会让「单跑 e2e:m3」的第二次
      //    运行在这一节前置断言上红（id 取不到）。模板是全局共享状态，本节只借不改
      writeDb('DELETE FROM ab_balance_log WHERE user_id = ?', [uid30]);
      writeDb('DELETE FROM ab_balance WHERE user_id = ?', [uid30]);
      writeDb('DELETE FROM ab_commission WHERE team_leader_id = ?', [lid30]);
      writeDb('DELETE FROM ab_refund WHERE order_no LIKE ?', [`${PREFIX30}%`]);
      writeDb('DELETE FROM ab_payment_log WHERE order_no LIKE ?', [`${PREFIX30}%`]);
      writeDb('DELETE FROM ab_order WHERE order_no LIKE ?', [`${PREFIX30}%`]);
      writeDb('DELETE FROM ab_team_leader WHERE user_id = ?', [uid30]);
      writeDb('DELETE FROM ab_team_leader WHERE user_id = ?', [uidA30]);
      writeDb('DELETE FROM ab_user WHERE openid = ?', [L30OPENID]);
      writeDb('DELETE FROM ab_user WHERE openid = ?', [A30OPENID]);
      const left30 = {
        o: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_order WHERE order_no LIKE ?', [`${PREFIX30}%`])?.c ??
            -1,
        ),
        c: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_commission WHERE team_leader_id = ?', [lid30])?.c ??
            -1,
        ),
        b: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_balance WHERE user_id = ?', [uid30])?.c ?? -1,
        ),
        r: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_refund WHERE order_no LIKE ?', [`${PREFIX30}%`])
            ?.c ?? -1,
        ),
        l: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_team_leader WHERE user_id IN (?, ?)', [
            uid30,
            uidA30,
          ])?.c ?? -1,
        ),
        u: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_user WHERE openid IN (?, ?)', [L30OPENID, A30OPENID])
            ?.c ?? -1,
        ),
        q: Number(
          readDb(
            "SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = 'queue' AND action = '任务重试耗尽'",
          )?.c ?? -1,
        ),
      };
      assert(
        Object.values(left30).every((v) => v === 0),
        '§30 夹具还原：订单 / 佣金 / 余额 / 退款单 / 团长 / 用户 / 死信日志全部清除 —— 不还原会让下一次重跑的平台负债凭空多出佣金，并让 D38↔D33 的对账断言在「两次读之间」产生假绿',
        `o=${left30.o} c=${left30.c} b=${left30.b} r=${left30.r} l=${left30.l} u=${left30.u} q=${left30.q}`,
      );
    }
  }

  // ==========================================================================
  // §31 M4-4 提现审批 D45 / D46–D46c（后台 P34 · 模块 M35-08）
  // ==========================================================================
  //
  // ## 这一节测的不是「后台多了个页面」，而是**资金链的收口**
  //
  // L12 从 M2 起就把钱冻住了：申请一瞬 `balance −X / frozen +X`。而在 M4-4 之前
  // **没有任何端点能把这张单子往前推** —— 提现单永远停在 `pending`。三个后果
  // 都是用户直接看得见的：
  //   ① 团长的钱被永久锁死（`frozen` 只增不减，无任何界面/接口能让它下降）；
  //   ② `collectQuitBlockers` 以 `WITHDRAW_FROZEN_STATUS` 判定「有提现正在处理中」
  //      → **提过一次现就再也不能退出团长**，而错误文案还写着「等待提现到账」
  //      （等一个永远不会发生的到账）；
  //   ③ `ab_leader.withdrawn_amount` 永远是种子值（无写点 #69）。
  //
  // ## 钉死的七条不变量
  //   ① ⭐⭐ **状态机 fail-closed**：四动作各有前置状态，越界一律 `40017`
  //      （**不复用** `40002`/`40014`：那是别的域的语义，混用会把排查入口埋掉）
  //   ② ⭐⭐ **驳回 / 打款失败 = 原路解冻精确复原**：`balance +X / frozen −X`，
  //      且 `total_in` / `total_out` **都不动**（钱没进出平台，只换了位置）
  //   ③ ⭐⭐ **到账按申请额计支出**：`frozen −X` + `total_out +X`，其中
  //      **X = 申请额（不是实付）** —— 按实付记会永久留下一个等于代扣税额的缺口，
  //      而那个缺口看着像「平台多留了钱」，实则那笔税是平台**代缴给税务**的
  //   ④ ⭐ **到账不写 `ab_balance_log`**：该表语义是「**可用余额**每次变化」，
  //      到账那刻可用余额不变 → 条数不变是**声明**，不是漏写（e2e 把「为什么没有」钉住）
  //   ⑤ ⭐ **代扣 / 实付自洽**：两栏都传却不自洽 → `10001`；只传一栏 → 推出另一栏；
  //      都不传 → `taxSource='assumed_zero'`（把「系统替你假设了什么」显式说出来）
  //   ⑥ ⭐ **会计恒等式** `total_in − total_out === balance + frozen` 在每一步都成立
  //      —— 这一条能同时抓到「忘了减 frozen」与「把实付记进 total_out」两类错账
  //   ⑦ ⭐ **两级白名单**：读含 `operator`（不含 viewer）· 写**不含 operator** ·
  //      未登录 `10002` · 未知单号 `40016`
  //
  // ⚠️ 本节**不依赖下单窗口**（提现与出餐日无关），故无需隔离日期。
  // ⚠️ 全局量（`frozenByWithdrawFen` / `pendingCount` …）一律用 **Δ** ——
  //    别的章节与种子也会动 `ab_withdraw`（#108 教训：共享维度不能用绝对值）。
  // ==========================================================================
  {
    log('\n§31 M4-4 提现审批 D45 / D46–D46c（资金链收口）');

    const FIN31 = '/admin/finance';
    const WD31 = `${FIN31}/withdrawals`;
    const PREFIX31 = `E2E31${stamp}`;
    const fen31 = (v) => Math.round(Number(v ?? 0) * 100);

    const base31 = readDb(
      `SELECT b.id AS bid
         FROM ab_building b
        WHERE b.status = 1 AND b.building_group_id IS NOT NULL
        ORDER BY b.id LIMIT 1`,
    );
    assert(
      !!base31,
      '§31 前置：夹具原料齐备（1 个「在营 + 有楼群」的楼用于挂团长）',
      `bid=${Number(base31?.bid)}`,
    );

    if (base31) {
      const B31 = Number(base31.bid);
      const CODE31 = `${PREFIX31}l`;
      const OPENID31 = `mock_openid_${CODE31}`;
      const NAME31 = `${PREFIX31}提现团长`;
      const AT31 = `${bjToday()} 11:00:00`;

      /**
       * 专用账号。**不能借既有团长** —— 别人账上已有余额 / 提现单会让
       * 「解冻精确复原」「余额不变」这类断言因为别人的钱而**假绿**
       * （§26 / §29 / §30 同一条教训）。
       */
      writeDb(
        'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
        [OPENID31, NAME31, AT31, AT31],
      );
      const uid31 = Number(readDb('SELECT id FROM ab_user WHERE openid = ?', [OPENID31])?.id ?? 0);
      writeDb(
        'INSERT INTO ab_team_leader (user_id, building_id, phone, real_name, level, commission_rate, status, total_orders, total_commission, payout_type, payout_account, payout_name, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0.00, ?, ?, ?, 0, ?, ?)',
        [
          uid31,
          B31,
          '1380014****',
          NAME31,
          'gold',
          '0.1000',
          'bank',
          // ⭐ 全号（2026-12-09 起 `ab_team_leader.payout_account` 存全号）。
          //    此前这里塞的是脱敏值 `6222****4321`，而新判据（`checkPayoutAccount`）
          //    会把它当「把回显值当全号提交」拒掉 → 建单 40007。夹具必须与真实存储同形。
          '6222000000004321',
          NAME31,
          AT31,
          AT31,
        ],
      );
      const lid31 = Number(
        readDb('SELECT id FROM ab_team_leader WHERE user_id = ?', [uid31])?.id ?? 0,
      );
      const l31 = await userLogin(`dev:${CODE31}`);

      const acct31 = () =>
        readDb('SELECT balance, frozen, total_in, total_out FROM ab_balance WHERE user_id = ?', [
          uid31,
        ]);
      /** 会计恒等式：`total_in − total_out === balance + frozen` */
      const identity31 = () => {
        const r = acct31();
        if (!r) return false;
        return fen31(r.total_in) - fen31(r.total_out) === fen31(r.balance) + fen31(r.frozen);
      };
      const logCount31 = () =>
        Number(
          readDb('SELECT COUNT(*) AS c FROM ab_balance_log WHERE user_id = ?', [uid31])?.c ?? -1,
        );
      const wdRow31 = (id) =>
        readDb(
          'SELECT status, amount, tax_withheld_amount, actual_amount, payout_batch_no, auditor_id, audit_remark, fail_reason, paid_at FROM ab_withdraw WHERE id = ?',
          [id],
        );
      const list31 = async (qs = '') =>
        (await call('GET', `${WD31}${qs}`, { token: adminToken })).body;
      const rowOf31 = (res, no) => (res?.data?.list ?? []).find((w) => w.withdrawNo === no) ?? null;
      /**
       * L12 申请。
       *
       * ⚠️ **幂等键必填**（`@Idempotent({ scope:'withdraw' })` + `Idempotency-Key`）——
       *    提现是资金操作，缺键一律 `10001`。每笔申请必须用**不同的键**
       *    （同键第二次会命中缓存返回首次结果 → 拿到同一张单，本节会当场红）。
       */
      let seq31 = 0;
      const apply31 = async (amount) =>
        (
          await call('POST', '/leader/withdraw', {
            token: l31.token,
            idem: `${PREFIX31}wd-${++seq31}`,
            body: { amount },
          })
        ).body;
      const act31 = async (verb, id, body) =>
        (await call('POST', `${WD31}/${id}/${verb}`, { token: adminToken, body })).body;

      // 权限矩阵账号（固定名 —— 每天重跑只累积 2 个，不翻倍）
      const op31 = 'e2e_s31op';
      const view31 = 'e2e_s31view';
      await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: { username: op31, password: PWD, role: 'operator', realName: 'e2e 提现运营' },
      });
      await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: { username: view31, password: PWD, role: 'viewer', realName: 'e2e 提现只读' },
      });
      const t31Op = (await adminLogin(op31, PWD)).token;
      const t31View = (await adminLogin(view31, PWD)).token;
      const t31Fin = (await adminLogin('finance', 'finance123')).token;
      const t31Sup = (await adminLogin('sanweiwu', 'supplier123')).token;

      assert(
        uid31 > 0 && lid31 > 0 && !!l31.token,
        '§31 夹具：专用团长（含已绑定收款方式）就位，且可登录 `/leader/*`',
        `uid=${uid31} lid=${lid31} 登录=${!!l31.token}`,
      );

      if (uid31 > 0 && lid31 > 0 && l31.token) {
        // ---------------------------------------------------- A. 备资金（D39 充值建户）
        const recharge31 = await call('POST', `${FIN31}/balances/adjust`, {
          token: adminToken,
          idem: `${PREFIX31}seed`,
          body: {
            userId: uid31,
            action: 'recharge',
            amountFen: 10000,
            reason: `${PREFIX31} 提现链路夹具充值`,
          },
        });
        assert(
          recharge31.body?.code === 0 && fen31(acct31()?.balance) === 10000,
          '§31 前置：用 **D39 充值**（HTTP，不直写库）给专用团长备 ¥100.00 —— 顺带验证「只有充值能自动建户」：新用户此前没有任何资金往来',
          `code=${recharge31.body?.code} balance=${acct31()?.balance}`,
        );

        const acct0 = acct31();

        // ---------------------------------------------------- B. D45 默认 Tab = 待审批
        const l0 = await list31('?keyword=' + encodeURIComponent(PREFIX31));
        assert(
          l0?.code === 0 &&
            l0?.data?.tab === 'review' &&
            Array.isArray(l0?.data?.list) &&
            l0?.data?.list.length === 0 &&
            l0?.data?.actions?.canAudit === true,
          '⭐ D45 缺省 `tab=review`（**不是 all**）—— 运营每天打开这页的动作是「清空队列」；新团长尚无提现单 → 空列表；`actions.canAudit=true` 对 `admin`',
          `code=${l0?.code} tab=${l0?.data?.tab} 条数=${l0?.data?.list?.length} canAudit=${l0?.data?.actions?.canAudit}`,
        );
        assert(
          (l0?.data?.statusOptions ?? []).length === 6 &&
            (l0?.data?.tabOptions ?? []).map((t) => t.value).join(',') === 'review,payout,done,all',
          '§31 枚举映射由**服务端下发**（6 个状态 + 4 个 Tab）—— 端上不维护第二份，就不会出现「后台加了状态、下拉框里没有」的静默漂移',
          `statusOptions=${(l0?.data?.statusOptions ?? []).length} tabOptions=${(l0?.data?.tabOptions ?? []).map((t) => t.value).join(',')}`,
        );

        // ---------------------------------------------------- C. L12 申请 → 冻结
        const noKey31 = await call('POST', '/leader/withdraw', {
          token: l31.token,
          body: { amount: 30 },
        });
        assert(
          noKey31.body?.code === 10001,
          '⭐ L12 提现**缺幂等键 → `10001`**（资金操作不接受「可能重复提交」的请求）：没有业务单号可供判重时，缺键就是缺保险 —— 宁可拒收，也不能让一次网络重试变成两笔出款',
          `code=${noKey31.body?.code} msg=${noKey31.body?.message}`,
        );

        const f0 = Number((await list31()).data?.summary?.frozenByWithdrawFen ?? 0);
        const a1 = await apply31(30);
        const w1Id = Number(a1?.data?.id ?? 0);
        const w1No = a1?.data?.withdrawNo;
        const acctA = acct31();
        assert(
          a1?.code === 0 && w1Id > 0 && a1?.data?.status === 'pending',
          '§31 L12 提现申请 → 建单 `pending`（拿到本节的被测主单 W1）',
          `code=${a1?.code} id=${w1Id} no=${w1No} status=${a1?.data?.status} msg=${a1?.message}`,
        );
        assert(
          fen31(acctA?.balance) === 7000 && fen31(acctA?.frozen) === 3000,
          '⭐ L12 申请即**冻结**：`balance 100.00 → 70.00` / `frozen 0 → 30.00` —— 这就是 M4-4 之前「只增不减」的那个冻结额',
          `balance=${acctA?.balance} frozen=${acctA?.frozen}`,
        );

        const s1 = (await list31()).data?.summary ?? {};
        assert(
          Number(s1.frozenByWithdrawFen ?? 0) - f0 === 3000 && Number(s1.pendingCount ?? 0) >= 1,
          '⭐⭐ D45 `frozenByWithdrawFen` **恰好增加 3000 分**（Δ 口径 —— 全局量不能用绝对值）且它 = 三占用状态之和：这一项让运营能把「提现占用的冻结」与 `ab_balance.frozen` 的增量互相验算',
          `Δfrozen=${Number(s1.frozenByWithdrawFen ?? 0) - f0} pending=${s1.pendingCount}`,
        );
        assert(
          Number(s1.payingCount ?? 0) === 0,
          '⭐ 一期 `payingCount` **恒 0** —— 它是二期 `FLEX_API` 自动通道的中间态；一期人工通道没有任何动作会置 `paying`。造一个只有「多点一次按钮」没有别的效果的空状态，只会让运维以为漏了一步',
          `paying=${s1.payingCount}`,
        );

        // ---------------------------------------------------- D. 守卫：在途提现挡住退出
        //
        // ⚠️ L20 的 `@Idempotent({scope:'leader-quit'})` **要求幂等键**（缺键 `10001`），
        //    两次调用刻意用**两个不同键**：这不是为了绕过幂等，而是不让「守卫判定」
        //    与「幂等缓存」两件事混在一起（同键第二次会命中缓存，证明不了守卫又跑了一遍）。
        const qa = await call('POST', '/leader/quit', {
          token: l31.token,
          idem: `${PREFIX31}quit-a`,
          body: { reason: 'e2e 验证在途提现闸门' },
        });
        const qaCodes = (qa.body?.data?.blockers ?? []).map((b) => b.code);
        assert(
          qa.body?.code === 20008 && qaCodes.includes('WITHDRAW_IN_FLIGHT'),
          '⭐⭐ 在途提现**确实把「退出团长」挡住**（`20008` + `blockers[].code=WITHDRAW_IN_FLIGHT`）—— 这正是 M4-4 之前那条死锁：单子永远推不动 → 这道闸门永远不放手，团长的账户被自己的余额困住',
          `code=${qa.body?.code} blockers=${qaCodes.join(',') || '无'}`,
        );
        assert(
          typeof qa.body?.message === 'string' &&
            qa.body.message !== '' &&
            qa.body.message !== '业务异常',
          '错误码 20008 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(qa.body?.message)}`,
        );

        // ---------------------------------------------------- E. D45 待审批行 + 按钮口径
        const rev31 = await list31('?tab=review&keyword=' + encodeURIComponent(PREFIX31));
        const r1 = rowOf31(rev31, w1No);
        assert(
          !!r1 &&
            r1.status === 'pending' &&
            r1.statusText === '待审批' &&
            r1.canApprove === true &&
            r1.canReject === true &&
            r1.canMarkPaid === false &&
            r1.canMarkFailed === false &&
            r1.blockReason === null,
          '⭐ D45 待审批行：四动作可用性**唯一由服务端判定**（`canApprove/canReject=true`、`canMarkPaid/canMarkFailed=false`、`blockReason=null`）—— 端上照 `can*` 渲染按钮，不自己判状态，否则前端判断与后端守卫两套口径必然漂移，且漂移表现是「按钮能点、点了报错」',
          `status=${r1?.status} canApprove=${r1?.canApprove} canMarkPaid=${r1?.canMarkPaid}`,
        );
        assert(
          r1?.amountFen === 3000 &&
            r1?.actualKnown === false &&
            r1?.taxKnown === false &&
            r1?.payoutChannel === 'WECHAT_TRANSFER' &&
            r1?.payoutChannelText === '微信商家转账（平台直发）' &&
            r1?.receiveType === 'wechat' &&
            r1?.receiveTypeText === '微信零钱' &&
            (r1?.receiveAccount ?? '') === '' &&
            !!r1?.leader?.levelText &&
            typeof r1?.leader?.frozenFen === 'number',
          '⭐⭐ D45 未到账行**必须标注「实付未知」**（`actualKnown=false`）：库里 `actual_amount` 在到账登记前仍是 `apply()` 写的初值（= 申请额），若直接当结论展示，运营会以为「这笔个税为 0」。同时下发团长资产快照（驳回前用它印证确实冻结着这笔钱）+ 通道/收款方式文案（WECHAT_TRANSFER / 微信零钱），**零钱单出参不外露 openid**（receiveAccount 空串；历史卡单才脱敏）',
          `actualKnown=${r1?.actualKnown} channel=${r1?.payoutChannel}/${r1?.payoutChannelText} type=${r1?.receiveType}/${r1?.receiveTypeText} 账号=${JSON.stringify(r1?.receiveAccount)} frozen=${r1?.leader?.frozenFen}`,
        );

        // ---------------------------------------------------- F. 权限矩阵（读 / 写）
        const finGet31 = await call('GET', WD31, { token: t31Fin });
        const opGet31 = await call('GET', WD31, { token: t31Op });
        const viewGet31 = await call('GET', WD31, { token: t31View });
        const supGet31 = await call('GET', WD31, { token: t31Sup });
        const anonGet31 = await call('GET', WD31, {});
        assert(
          finGet31.body?.code === 0 && opGet31.body?.code === 0,
          '⭐ D45 类级白名单含 `finance` 与 `operator`（`FINANCE_READ_ROLES`）—— 运营要能看「这个团长的钱为什么卡住了」',
          `finance=${finGet31.body?.code} operator=${opGet31.body?.code}`,
        );
        assert(
          opGet31.body?.data?.actions?.canAudit === false,
          '⭐⭐ `operator` **可读不可批**：`actions.canAudit=false`。它与 D46 系列四个端点的 `@Roles(...FUND_ACTION_ROLES)` **共用同一角色常量**（`finance.constants.ts` 单一真相）—— 结构上不可能出现「按钮亮着、点了 10003」或「按钮灰着、其实有权限」',
          `canAudit=${opGet31.body?.data?.actions?.canAudit}`,
        );
        assert(
          viewGet31.body?.code === 10003 &&
            supGet31.body?.code === 10003 &&
            anonGet31.body?.code === 10002,
          '⭐ D45 白名单**不含 `viewer`**（与 D47–D50 看板刻意相反：那边是业务汇总，只读角色本就该看；这里是**逐笔资金明细**，含收款人与余额快照，多一个可见者就多一处泄露面）· 供应商 `10003` · 未登录 `10002`',
          `viewer=${viewGet31.body?.code} supplier=${supGet31.body?.code} anon=${anonGet31.body?.code}`,
        );
        assert(
          typeof anonGet31.body?.message === 'string' &&
            anonGet31.body.message !== '' &&
            anonGet31.body.message !== '业务异常',
          '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(anonGet31.body?.message)}`,
        );
        assert(
          typeof supGet31.body?.message === 'string' &&
            supGet31.body.message !== '' &&
            supGet31.body.message !== '业务异常',
          '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(supGet31.body?.message)}`,
        );
        assert(
          typeof viewGet31.body?.message === 'string' &&
            viewGet31.body.message !== '' &&
            viewGet31.body.message !== '业务异常',
          '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(viewGet31.body?.message)}`,
        );

        const opAct31 = await call('POST', `${WD31}/${w1Id}/approve`, {
          token: t31Op,
          body: {},
        });
        const suppAct31 = await call('POST', `${WD31}/${w1Id}/approve`, {
          token: t31Sup,
          body: {},
        });
        const anonAct31 = await call('POST', `${WD31}/${w1Id}/approve`, { body: {} });
        assert(
          opAct31.body?.code === 10003 &&
            suppAct31.body?.code === 10003 &&
            anonAct31.body?.code === 10002,
          '⭐⭐ D46 写端点**收窄去掉 `operator`**（`FUND_ACTION_ROLES`）：他看得见队列但不能动钱 —— 这与「读宽写窄」的两级白名单纪律一致；供应商 `10003`、未登录 `10002`',
          `operator=${opAct31.body?.code} supplier=${suppAct31.body?.code} anon=${anonAct31.body?.code}`,
        );
        assert(
          typeof anonAct31.body?.message === 'string' &&
            anonAct31.body.message !== '' &&
            anonAct31.body.message !== '业务异常',
          '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(anonAct31.body?.message)}`,
        );
        assert(
          typeof suppAct31.body?.message === 'string' &&
            suppAct31.body.message !== '' &&
            suppAct31.body.message !== '业务异常',
          '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(suppAct31.body?.message)}`,
        );
        assert(
          typeof opAct31.body?.message === 'string' &&
            opAct31.body.message !== '' &&
            opAct31.body.message !== '业务异常',
          '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(opAct31.body?.message)}`,
        );
        const notFound31 = await act31('approve', 999999999, {});
        assert(
          notFound31?.code === 40016,
          '⭐ 未知单号 → `40016`（**不复用 `404`/`10001`**）：提现审批的所有失败都必须能区分「单子不存在」与「状态不对」，否则运营在深夜排查时只能靠猜',
          `code=${notFound31?.code}`,
        );
        assert(
          typeof notFound31?.message === 'string' &&
            notFound31.message !== '' &&
            notFound31.message !== '业务异常',
          '错误码 40016 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(notFound31?.message)}`,
        );

        // ---------------------------------------------------- G. D46 批准（不动钱）
        const ap31 = await act31('approve', w1Id, { remark: 'e2e §31 批准' });
        const rowAp31 = wdRow31(w1Id);
        const acctAp = acct31();
        assert(
          ap31?.code === 0 &&
            ap31?.data?.status === 'approved' &&
            ap31?.data?.moneyMoved === false &&
            /^PB\d{8}$/.test(String(ap31?.data?.payoutBatchNo ?? '')) &&
            !!ap31?.data?.nextStep,
          '⭐⭐ D46 批准**不动钱**（`moneyMoved=false`）：钱早在申请时就冻结了，批准只是「同意纳入出款批次」。批次号缺省按**审批日**聚合生成 `PB{yyyyMMdd}`（**不带随机位** —— 与单号生成器刻意区分：批次是给人对着清单核的，不是用来判重的）',
          `code=${ap31?.code} status=${ap31?.data?.status} moved=${ap31?.data?.moneyMoved} batch=${ap31?.data?.payoutBatchNo}`,
        );
        assert(
          fen31(acctAp?.balance) === fen31(acct0?.balance) - 3000 &&
            fen31(acctAp?.frozen) === fen31(acct0?.frozen) + 3000 &&
            fen31(acctAp?.total_out) === 0 &&
            identity31(),
          '⭐⭐ 批准前后**四个金额字段逐一不变**（balance/frozen/total_in/total_out）—— 用「批准后仍等于申请后的快照」钉死「批准不动钱」；同时会计恒等式成立',
          `balance=${acctAp?.balance} frozen=${acctAp?.frozen} out=${acctAp?.total_out}`,
        );
        assert(
          Number(rowAp31?.auditor_id ?? 0) > 0 && !!rowAp31?.payout_batch_no,
          '§31 批准留痕落库：`auditor_id`（审批人）+ `audit_at` + `payout_batch_no` —— 事后「谁批的、进了哪个批次」必须能查',
          `auditor=${rowAp31?.auditor_id} batch=${rowAp31?.payout_batch_no}`,
        );
        const reAp31 = await act31('approve', w1Id, {});
        assert(
          reAp31?.code === 40017 && /已批准/.test(String(reAp31?.message ?? '')),
          '⭐⭐ 重复批准 → `40017`，且消息里**带当前状态中文名**（「当前状态「已批准」不支持批准」）—— 每个越界动作的后果都是**再动一次钱**，故必须给出能直接照着排查的话，而不是笼统的「操作失败」',
          `code=${reAp31?.code} msg=${reAp31?.message}`,
        );
        const rejAp31 = await act31('reject', w1Id, { reason: 'e2e 已批准不应可驳回' });
        assert(
          rejAp31?.code === 40017,
          '⭐⭐ 对 `approved` 单子驳回 → `40017`（驳回只收 `pending`）—— 否则会在「已批准」语义下把钱解冻，出现「批准了但钱回来了」的幽灵单',
          `code=${rejAp31?.code}`,
        );
        assert(
          typeof rejAp31?.message === 'string' &&
            rejAp31.message !== '' &&
            rejAp31.message !== '业务异常',
          '错误码 40017 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(rejAp31?.message)}`,
        );

        // ---------------------------------------------------- H. D45 待打款 Tab
        const pay31 = await list31('?tab=payout&keyword=' + encodeURIComponent(PREFIX31));
        const p1 = rowOf31(pay31, w1No);
        assert(
          !!p1 &&
            p1.canApprove === false &&
            p1.canMarkPaid === true &&
            p1.canMarkFailed === true &&
            Number(pay31?.data?.summary?.approvedAmountFen ?? 0) >= 3000,
          '⭐ D45 `tab=payout`（已批准 + 打款中）正确收进 W1，且按钮组**切换**为到账登记 / 打款失败 —— 同一行在两段里露出的动作集合不同，正是状态机在界面上的投影',
          `canMarkPaid=${p1?.canMarkPaid} canMarkFailed=${p1?.canMarkFailed} approvedAmount=${pay31?.data?.summary?.approvedAmountFen}`,
        );

        // ---------------------------------------------------- H2. D3 日限额：默认值下第 2 笔必须被挡
        //
        // ⚠️ 2026-10-26《D3 提现规则定稿》：`commission.withdraw_daily_count` 默认 **1**
        //    ⇒ 同一团长**当日只能有一笔非终态提现**（`DAILY_COUNTED_STATUS` 含
        //    pending/approved/paying/success —— 成功也计入，「今天提过一次」当天就再提不了）。
        //    它是本节约一半断言的**前置条件**：W2 / W3 / W4 都要在同一自然日内建单，
        //    默认值下**一笔都建不出来**（W1 此刻已是 approved）。
        //    故本节分两步，而不是把规则关掉当没看见：
        //      ① 先在**默认值**下验证拦截真的生效（下面这条，含「拒绝但没半生效」）；
        //      ② 再临时改为 0（不限）走完三条终态路径；节末复原并**断言复原**。
        const cfgItem31 = async (key) =>
          (await call('GET', '/admin/system/configs', { token: adminToken })).body?.data?.groups
            ?.flatMap((g) => g.items ?? [])
            ?.find((i) => i.key === key);
        const cntBefore31 = await cfgItem31('commission.withdraw_daily_count');
        const acctH0 = acct31();
        const dupe31 = await apply31(20);
        const acctH1 = acct31();
        assert(
          String(cntBefore31?.value) === '1' &&
            dupe31?.code === 40025 &&
            fen31(acctH1?.balance) === fen31(acctH0?.balance) &&
            fen31(acctH1?.frozen) === fen31(acctH0?.frozen),
          '⭐⭐ D3 单日笔数上限（默认 1）：同日第 2 笔申请 → `40025`，且**余额与冻结一分没动** —— 「拒绝了、但钱已经被冻住」比直接放行更难查：运营看到一条报错，转头发现账户里的钱已经不可用了。⚠️ 笔数与金额是**两道闸**，`40025`（笔数）先于 `40024`（金额），本条是笔数那道',
          `cfg=${cntBefore31?.value} code=${dupe31?.code} balance=${acctH1?.balance} frozen=${acctH1?.frozen}`,
        );

        // ② 放开笔数上限（0 = 不限）—— 只为让同一天里走完三条终态路径
        const relax31 = await call('PUT', '/admin/system/configs', {
          token: adminToken,
          body: { items: [{ key: 'commission.withdraw_daily_count', value: '0' }] },
        });
        const cntRelaxed31 = await cfgItem31('commission.withdraw_daily_count');
        assert(
          relax31.body?.code === 0 && String(cntRelaxed31?.value) === '0',
          '§31 临时放开单日笔数上限（`withdraw_daily_count=0` = 不限）—— 这是 D58 的**合法覆写入口**（运营确实可能这样配），不是绕过测试的后门；默认值 1 的拦截已由上一条单独验证。节末复原并**断言复原**',
          `code=${relax31.body?.code} cfg=${cntRelaxed31?.value}`,
        );

        // ---------------------------------------------------- I. D46a 驳回（原路解冻）
        const a2 = await apply31(20);
        const w2Id = Number(a2?.data?.id ?? 0);
        const acctB = acct31();
        const logB = logCount31();
        assert(
          a2?.code === 0 && fen31(acctB?.balance) === 5000 && fen31(acctB?.frozen) === 5000,
          '§31 第二笔申请 W2 ¥20.00 → `balance 70.00→50.00` / `frozen 30.00→50.00`（W1 的冻结与 W2 的冻结并存）',
          `balance=${acctB?.balance} frozen=${acctB?.frozen}`,
        );
        const rj31 = await act31('reject', w2Id, { reason: '收款信息与实名不符' });
        const acctC = acct31();
        const rowRj = wdRow31(w2Id);
        assert(
          rj31?.code === 0 &&
            rj31?.data?.status === 'rejected' &&
            rj31?.data?.moneyMoved === true &&
            rj31?.data?.balanceFen === 7000 &&
            rj31?.data?.frozenFen === 3000,
          '⭐⭐ D46a 驳回 → **原路解冻精确复原**：`balance 50.00→70.00` / `frozen 50.00→30.00`，出参直接回带动作后快照（运营不用去余额页核对）',
          `code=${rj31?.code} status=${rj31?.data?.status} balanceFen=${rj31?.data?.balanceFen} frozenFen=${rj31?.data?.frozenFen}`,
        );
        assert(
          fen31(acctC?.total_in) === fen31(acct0?.total_in) &&
            fen31(acctC?.total_out) === 0 &&
            fen31(acctC?.frozen) === 3000 &&
            identity31(),
          '⭐⭐⭐ 驳回**不动** `total_in` / `total_out`：钱根本没进出平台，只是从「冻结」挪回「可用」—— 若误把解冻记成 `total_out` 减少，账面会显示「平台收回了钱」，而这笔钱其实还在用户的可用余额里',
          `in=${acctC?.total_in} out=${acctC?.total_out} frozen=${acctC?.frozen}`,
        );
        assert(
          logCount31() === logB + 1 && rowRj?.status === 'rejected',
          '⭐ 驳回**写一条** `ab_balance_log`（`type=withdraw_refund`、`direction=1`）：只有它改变了**可用余额**；`related_id` = 提现单号 → 一笔提现的「冻结」与「解冻」两条流水可对着看',
          `Δ流水=${logCount31() - logB} status=${rowRj?.status}`,
        );
        const failOnRejected31 = await act31('fail', w2Id, {
          failReason: 'e2e 已驳回不应可登记失败',
        });
        assert(
          failOnRejected31?.code === 40017,
          '⭐ 对 `rejected` 单子登记打款失败 → `40017` —— 驳回与失败**都解冻**，但两者**刻意分开**（成因不同：前者「平台认为不该发」，后者「尝试发了没成功」）；若能互相覆盖，运营就再也看不出问题出在审批口径还是收款信息',
          `code=${failOnRejected31?.code}`,
        );
        assert(
          typeof failOnRejected31?.message === 'string' &&
            failOnRejected31.message !== '' &&
            failOnRejected31.message !== '业务异常',
          '错误码 40017 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(failOnRejected31?.message)}`,
        );

        // ---------------------------------------------------- J. D46c 打款失败（原路解冻）
        const a3 = await apply31(40);
        const w3Id = Number(a3?.data?.id ?? 0);
        const acctD = acct31();
        assert(
          a3?.code === 0 && fen31(acctD?.balance) === 3000 && fen31(acctD?.frozen) === 7000,
          '§31 第三笔申请 W3 ¥40.00 → `balance 30.00` / `frozen 70.00`',
          `balance=${acctD?.balance} frozen=${acctD?.frozen}`,
        );
        await act31('approve', w3Id, {});
        const fl31 = await act31('fail', w3Id, {
          failReason: '平台回执：收款账号户名不符',
        });
        const acctE = acct31();
        const rowFl = wdRow31(w3Id);
        assert(
          fl31?.code === 0 &&
            fl31?.data?.status === 'failed' &&
            fl31?.data?.balanceFen === 7000 &&
            fl31?.data?.frozenFen === 3000 &&
            !!fl31?.data?.failReason,
          '⭐⭐ D46c 打款失败 → 同样**原路解冻精确复原**（`balance 30.00→70.00` / `frozen 70.00→30.00`），`failReason` 落库 —— 团长可据此重新申请（这是与「驳回」并列的第二条退回路径）',
          `code=${fl31?.code} status=${fl31?.data?.status} balanceFen=${fl31?.data?.balanceFen}`,
        );
        assert(
          fen31(acctE?.total_out) === 0 &&
            fen31(acctE?.total_in) === fen31(acct0?.total_in) &&
            identity31(),
          '⭐⭐ 失败解冻与驳回**同口径**：`total_in` / `total_out` 都不动（钱没出平台）。三路（驳回/到账/失败）走**同一个** `releaseFrozen()` —— 各写一份的后果不是重复代码，而是**其中一路漏掉某个字段**：例如「到账忘了减 frozen」，该用户的冻结额永久虚高，而其余提现看起来都正常',
          `in=${acctE?.total_in} out=${acctE?.total_out}`,
        );
        assert(
          String(rowFl?.fail_reason ?? '').includes('户名不符') && !!rowFl?.payout_batch_no,
          '§31 失败留痕落库：`fail_reason`（照抄平台回执原话）+ 沿用批准时登记的批次号',
          `reason=${rowFl?.fail_reason} batch=${rowFl?.payout_batch_no}`,
        );

        // ---------------------------------------------------- K. D46b 到账（钱正式出平台）
        const logK = logCount31();
        const paid31 = await act31('paid', w1Id, {
          taxWithheldFen: 500,
          actualFen: 2500,
          remark: 'e2e §31 回执 PLAT-2026-0917-A',
        });
        const acctK = acct31();
        assert(
          paid31?.code === 0 &&
            paid31?.data?.status === 'success' &&
            paid31?.data?.taxWithheldFen === 500 &&
            paid31?.data?.actualFen === 2500 &&
            paid31?.data?.taxSource === 'explicit' &&
            paid31?.data?.frozenFen === 0,
          '⭐⭐ D46b 到账登记：申请 ¥30.00 − 代扣 ¥5.00 = 实付 ¥25.00，两栏同传且自洽 → `taxSource=explicit`，并发动作后快照（`frozenFen=0`）',
          `code=${paid31?.code} tax=${paid31?.data?.taxWithheldFen} actual=${paid31?.data?.actualFen} src=${paid31?.data?.taxSource}`,
        );
        assert(
          fen31(acctK?.frozen) === 0 &&
            fen31(acctK?.total_out) === 3000 &&
            fen31(acctK?.balance) === 7000,
          '⭐⭐⭐ **`total_out` 按「申请额」而非「实付」累加**：`frozen 30.00→0` + `total_out 0→30.00`（**不是 25.00**）。按实付记会永久留下一个等于代扣税额的缺口，账面上看像「平台多留了钱」—— 而实际上那 ¥5.00 是平台**代扣代缴给税务**的，不是平台留存。这条断言是整节的核心',
          `frozen=${acctK?.frozen} total_out=${acctK?.total_out} balance=${acctK?.balance}`,
        );
        assert(
          logCount31() === logK,
          '⭐⭐ 到账**不写** `ab_balance_log`（条数不变）：该表语义是「**可用余额**的每一次变化」，而到账那刻可用余额**不变**（钱早在申请时就被扣走了）。这不是「账本与快照不同源」—— `frozen` 与 `total_out` 的变化**从来**不由流水解释（D39 的 `freeze` 行就是先例）。到账这一事件由 `ab_withdraw` 自身完整记录（`paid_at`/`tax_withheld_amount`/`actual_amount`）。**把「为什么没有」变成声明**，而不是让后来人以为漏写了',
          `Δ流水=${logCount31() - logK}（应 0）`,
        );
        assert(
          paid31?.data?.totalInFen - paid31?.data?.totalOutFen ===
            paid31?.data?.balanceFen + paid31?.data?.frozenFen && identity31(),
          '⭐⭐ 到账后会计恒等式仍成立：`total_in − total_out === balance + frozen`（10000 − 3000 = 7000 = 7000 + 0）—— 这一条能同时抓到「忘了减 frozen」与「把实付记进 total_out」两类错账，是本域最省事的体检项',
          `in=${acctK?.total_in} out=${acctK?.total_out} balance=${acctK?.balance} frozen=${acctK?.frozen}`,
        );
        const rePaid31 = await act31('paid', w1Id, {});
        assert(
          rePaid31?.code === 40017,
          '⭐⭐ 重复到账 → `40017` —— 这是**最危险的一条**：重复登记会让 `frozen` 被扣两次（变负）并把 `total_out` 再加一遍。故到账只收 `approved` / `paying`，`success` 一律拒',
          `code=${rePaid31?.code} msg=${rePaid31?.message}`,
        );
        const rowPaid31 = wdRow31(w1Id);
        assert(
          fen31(rowPaid31?.tax_withheld_amount) === 500 &&
            fen31(rowPaid31?.actual_amount) === 2500 &&
            !!rowPaid31?.paid_at,
          '§31 到账落库：`tax_withheld_amount=5.00` / `actual_amount=25.00` / `paid_at` 齐备 —— 提现单自身就是这笔出款的完整凭证（这也是「不写余额流水」不丢信息的原因）',
          `tax=${fen31(rowPaid31?.tax_withheld_amount)} actual=${fen31(rowPaid31?.actual_amount)} paidAt=${!!rowPaid31?.paid_at}`,
        );

        // ---------------------------------------------------- L. 代扣 / 实付自洽校验
        const a4 = await apply31(15);
        const w4Id = Number(a4?.data?.id ?? 0);
        await act31('approve', w4Id, {});
        const bad31 = await act31('paid', w4Id, { taxWithheldFen: 200, actualFen: 1000 });
        const neg31 = await act31('paid', w4Id, { actualFen: 2000 });
        assert(
          bad31?.code === 10001 && /不自洽/.test(String(bad31?.message ?? '')),
          '⭐⭐ 两栏都传却**不自洽** → `10001`「申请 ¥15.00 − 代扣 ¥2.00 ≠ 实付 ¥10.00」—— 若允许两处各记一套，账上必然出现「代扣记 2.00、实付按另一套算」的双真相，事后无从判断哪个才是回执上的数字',
          `code=${bad31?.code} msg=${bad31?.message}`,
        );
        assert(
          neg31?.code === 10001,
          '⭐ 只传「实付 ¥20.00」> 申请 ¥15.00 → 推出的代扣为负 → `10001` —— 反推的中间值也要校验，不能推出一个负数再落库',
          `code=${neg31?.code} msg=${neg31?.message}`,
        );
        const logL = logCount31();
        const acctL0 = acct31();
        assert(
          fen31(acctL0?.frozen) === 1500 && fen31(acctL0?.total_out) === 3000,
          '⭐ 两次非法提交**一个字段都没动**（`frozen` 仍 15.00、`total_out` 仍 30.00）—— 校验必须在事务内、落账之前；写成「先减 frozen 再校验」会让一次填错就把冻结额打歪',
          `frozen=${acctL0?.frozen} out=${acctL0?.total_out}`,
        );
        const assumed31 = await act31('paid', w4Id, {});
        const acctL = acct31();
        assert(
          assumed31?.code === 0 &&
            assumed31?.data?.taxSource === 'assumed_zero' &&
            assumed31?.data?.taxWithheldFen === 0 &&
            assumed31?.data?.actualFen === 1500,
          '⭐⭐ 两栏**都不传** → `taxSource=assumed_zero`：系统替你假设了「无代扣」，并把**这个假设显式下发**。一期人工通道下运营很可能只填实付就提交，若不标明来源，「个税为 0」会被当成结论写进对账表',
          `src=${assumed31?.data?.taxSource} tax=${assumed31?.data?.taxWithheldFen} actual=${assumed31?.data?.actualFen}`,
        );
        assert(
          fen31(acctL?.frozen) === 0 &&
            fen31(acctL?.total_out) === 4500 &&
            fen31(acctL?.balance) === 5500 &&
            logCount31() === logL &&
            identity31(),
          '⭐⭐ 到账 ¥15.00 后终态自洽：`balance 55.00` / `frozen 0` / `total_in 100.00` / `total_out 45.00`（= 3000 + 1500，**按申请额**），流水条数不变，恒等式成立',
          `balance=${acctL?.balance} frozen=${acctL?.frozen} out=${acctL?.total_out} Δ流水=${logCount31() - logL}`,
        );

        // ---------------------------------------------------- M. 守卫腿真正闭合
        const qb = await call('POST', '/leader/quit', {
          token: l31.token,
          idem: `${PREFIX31}quit-b`,
          body: { reason: 'e2e 验证提现闸门已闭合' },
        });
        const qbCodes = (qb.body?.data?.blockers ?? []).map((b) => b.code);
        assert(
          qb.body?.code === 20008 &&
            !qbCodes.includes('WITHDRAW_IN_FLIGHT') &&
            qbCodes.includes('BALANCE_NOT_CLEARED'),
          '⭐⭐⭐ **守卫的提现腿真的闭合了**：全部提现单到终态后 `WITHDRAW_IN_FLIGHT` 消失，只剩「可用余额未清零」（他确实还有 ¥55.00）—— 这一对「同一接口、同一键、两种结果」才是 M4-4 的**真正交付物**：钱推得动了，C3 退出团长的死锁随之解除',
          `blockers=${qbCodes.join(',') || '无'}`,
        );
        assert(
          typeof qb.body?.message === 'string' &&
            qb.body.message !== '' &&
            qb.body.message !== '业务异常',
          '错误码 20008 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(qb.body?.message)}`,
        );

        // ---------------------------------------------------- N. 终态行 + 汇总
        const fEnd = Number((await list31()).data?.summary?.frozenByWithdrawFen ?? 0);
        const done31 = await list31('?tab=done&keyword=' + encodeURIComponent(PREFIX31));
        const all31 = await list31('?tab=all&keyword=' + encodeURIComponent(PREFIX31));
        const fin1 = rowOf31(done31, w1No);
        assert(
          fEnd === f0,
          '⭐ 全部单子到终态后 `frozenByWithdrawFen` **回到基线**（Δ=0）—— 提现占用的冻结额是可回收的；若它单调不降，就是本节开头说的「钱被永久锁死」又回来了',
          `Δfrozen=${fEnd - f0}`,
        );
        assert(
          done31?.data?.list?.length === 4 &&
            all31?.data?.list?.length === 4 &&
            fin1?.canMarkPaid === false &&
            fin1?.canMarkFailed === false &&
            fin1?.blockReason !== null,
          '⭐ D45 `tab=done`（已到账 + 已驳回 + 打款失败）**恰好收进本节 4 笔**，且终态行四动作全灰 + `blockReason` 说明为什么（「已终态，无需处理」）—— 否则运营会以为按钮坏了而反复刷新',
          `done=${done31?.data?.list?.length} all=${all31?.data?.list?.length} block=${fin1?.blockReason}`,
        );
        const w1St = wdRow31(w1Id)?.status;
        const w2St = wdRow31(w2Id)?.status;
        const w3St = wdRow31(w3Id)?.status;
        const w4St = wdRow31(w4Id)?.status;
        assert(
          w1St === 'success' && w2St === 'rejected' && w3St === 'failed' && w4St === 'success',
          '§31 四笔单子最终落三个不同终态（`success` ×2 / `rejected` / `failed` 各就各位）—— 四条动作路径全部走到，没有一条被别的动作覆盖（覆盖就意味着某条路径其实没生效）',
          `W1=${w1St} W2=${w2St} W3=${w3St} W4=${w4St}`,
        );

        // ---------------------------------------------------- N2. 复原配置并断言复原
        //
        // ⭐ 与 §36(E) 同一条纪律：**「改回去」必须自带断言**。若只复原不验，
        //    本节把「不限笔数」留给后面每一节与下一次重跑，而症状是「别的节偶发红」，
        //    因果关系几乎不可能建立。
        const restore31 = await call('PUT', '/admin/system/configs', {
          token: adminToken,
          body: { items: [{ key: 'commission.withdraw_daily_count', value: '1' }] },
        });
        const cntRestored31 = await cfgItem31('commission.withdraw_daily_count');
        assert(
          restore31.body?.code === 0 && String(cntRestored31?.value) === '1',
          '§31 复原单日笔数上限并**断言复原**（回到默认 1）—— 本节是整套脚本里唯一改过这条配置的地方，不复原就会让「同一团长当日可提多笔」悄悄成为后续所有节的运行前提',
          `code=${restore31.body?.code} cfg=${cntRestored31?.value}`,
        );

        // ---------------------------------------------------- O. 夹具还原
        writeDb(
          "DELETE FROM ab_operation_log WHERE module = 'finance' AND target_id IN (?, ?, ?, ?)",
          [w1Id, w2Id, w3Id, w4Id],
        );
        writeDb('DELETE FROM ab_admin_user WHERE username IN (?, ?)', [op31, view31]);
        writeDb('DELETE FROM ab_balance_log WHERE user_id = ?', [uid31]);
        writeDb('DELETE FROM ab_withdraw WHERE leader_id = ?', [lid31]);
        writeDb('DELETE FROM ab_balance WHERE user_id = ?', [uid31]);
        writeDb('DELETE FROM ab_team_leader WHERE id = ?', [lid31]);
        writeDb('DELETE FROM ab_user WHERE id = ?', [uid31]);
        const left31 = {
          w: Number(
            readDb('SELECT COUNT(*) AS c FROM ab_withdraw WHERE leader_id = ?', [lid31])?.c ?? -1,
          ),
          b: Number(
            readDb('SELECT COUNT(*) AS c FROM ab_balance WHERE user_id = ?', [uid31])?.c ?? -1,
          ),
          g: Number(
            readDb('SELECT COUNT(*) AS c FROM ab_balance_log WHERE user_id = ?', [uid31])?.c ?? -1,
          ),
          l: Number(
            readDb('SELECT COUNT(*) AS c FROM ab_team_leader WHERE id = ?', [lid31])?.c ?? -1,
          ),
          u: Number(readDb('SELECT COUNT(*) AS c FROM ab_user WHERE id = ?', [uid31])?.c ?? -1),
          o: Number(
            readDb(
              'SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = ? AND target_id IN (?, ?, ?, ?)',
              ['finance', w1Id, w2Id, w3Id, w4Id],
            )?.c ?? -1,
          ),
        };
        assert(
          Object.values(left31).every((v) => v === 0),
          '§31 夹具还原：提现单 / 余额 / 流水 / 团长 / 用户 / 操作日志全部清除 —— 不还原会把「多出来的钱」与在途提现留给下一次重跑，让 D38↔D33 的对账断言与守卫断言双双假绿',
          `w=${left31.w} b=${left31.b} g=${left31.g} l=${left31.l} u=${left31.u} o=${left31.o}`,
        );
      }
    }
  }

  // ==========================================================================
  // §32 M5-1 配送单查看与人工修正（D61 / D62 · 收口挂账 #61）
  //
  // ⚠️ 同样**不依赖下单窗口**（同 §18–§28 纪律）：订单 / 分配行夹具**全部直插**，
  //    配送单经**补跑接口**用**显式日期**驱动。
  //
  // ⚠️ 两个**隔离日期**（避开 §18–§31 已占用的 today ± {1,10,60,90,130,190,200,
  //    205,208,209,210,212,213,214,215,365}）：
  //    · D32A = today − 216  有单（验证查看 + 修正链路）
  //    · D32B = today − 217  无单（验证「无单楼群不建单」→ 列表空态而非报错）
  //
  // 本节钉死九条不变量：
  //   ① ⭐⭐ **人工修正后重跑跑批不覆盖**（挂账 #61 的正题）：幂等不覆盖保护了人工录入，
  //      若跑批把修正抹掉，「改过又变回去」**不会有任何报错**，直到装错货。
  //   ② ⭐⭐ **乐观锁**：用过期 `version` 重提 → `30016` 并回带 `data.current`。
  //      否则后写者用旧快照**静默覆盖**前者的修改，双方都不报错（同 #61 同族的风险形态）。
  //   ③ ⭐ **份数与订单不符 ≠ 被人改过**：成因有两种（人工修正 / 截单后订单侧退款取消），
  //      系统不假装能区分 —— 只标 `quantityMismatch` 并给出排查入口（操作日志）。
  //      而 `hasManualInput`（司机/电话/车牌/备注有值）是**可靠**标记：跑批从不写这四列。
  //   ④ ⭐ 修正出参带 **before / after 双侧快照** —— 它随响应体被操作日志整体落库，
  //      事后能回放「5 → 3、司机空 → 张三」。只回「保存成功」等于没有审计。
  //   ⑤ ⭐ **空改动不写库、不推进版本**（`changed=[]`）：否则审计链上全是假变更记录。
  //   ⑥ ⭐ 传**空字符串 = 清空该字段**（存 `null`）；未提交的字段原样保留。
  //   ⑦ ⭐ 状态枚举与中文**由服务端下发**（`statusText` / `statusOptions` 按履约顺序）——
  //      端上不维护第二份映射，就不会出现「服务端加了状态、下拉框里没有」的静默漂移。
  //   ⑧ ⭐ 两级白名单**不含 viewer**（读与写都 10003）：配送单含运力与司机电话，
  //      与 D47–D50（看板刻意含 viewer）正相反。
  //   ⑨ ⭐ 列表（GET）**不写**操作日志 —— 每次刷新都记一条会把日志表刷爆，
  //      真正要查的「谁改了份数」反而被冲掉（同 S1/S9 纪律）。
  // ==========================================================================
  {
    log('\n§32 M5-1 配送单查看与人工修正（D61 / D62 · 挂账 #61）');

    const PREFIX32 = `E2E32${stamp}`;
    const D32A = addDaysStr(bjToday(), -216);
    const D32B = addDaysStr(bjToday(), -217);
    const AT32 = `${bjToday()} 02:00:00.000`;
    const DEL32 = '/admin/deliveries';
    /** SQLite 的 json 列取出来是字符串，MySQL 可能已是对象 —— 两边都能吃 */
    const asObj32 = (v) => {
      try {
        return typeof v === 'string' ? JSON.parse(v) : v;
      } catch {
        return null;
      }
    };

    // ---------------------------------------------------------- A. 夹具原料
    const tpl32 = readDb(
      `SELECT a.building_group_id AS gid, a.set_meal_id AS smid, a.distribution_center_id AS dcid, b.id AS bid
         FROM ab_meal_assignment a
         JOIN ab_building b ON b.building_group_id = a.building_group_id
        WHERE a.distribution_center_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM ab_set_meal_item i WHERE i.set_meal_id = a.set_meal_id)
          AND NOT EXISTS (SELECT 1 FROM ab_set_meal_item i WHERE i.set_meal_id = a.set_meal_id AND i.supplier_id IS NULL)
        ORDER BY a.id LIMIT 1`,
    );
    const l32 = readDb('SELECT id FROM ab_team_leader ORDER BY id LIMIT 1');
    const openid32 = `${PREFIX32}u`;

    assert(
      !!tpl32 && !!l32,
      '§32 前置：配送单夹具原料齐备（1 个「有加工场所 + 菜品明细齐全」的分配模板 / 1 团长）',
      `tpl=${!!tpl32} leader=${!!l32}`,
    );

    if (tpl32 && l32) {
      const G32 = Number(tpl32.gid);
      const B32 = Number(tpl32.bid);
      const SM32 = Number(tpl32.smid);
      const DC32 = Number(tpl32.dcid);
      const L32 = Number(l32.id);

      writeDb(
        'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
        [openid32, `${PREFIX32}配送用户`, AT32, AT32],
      );
      const uid32 = Number(readDb('SELECT id FROM ab_user WHERE openid = ?', [openid32])?.id ?? 0);

      const INS_A32 =
        'INSERT INTO ab_meal_assignment (meal_date, building_group_id, set_meal_id, distribution_center_id, status, publish_at, cutoff_at, sold_count, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?)';
      writeDb(INS_A32, [D32A, G32, SM32, DC32, 'active', AT32, AT32]);
      const a32 = Number(
        readDb('SELECT id FROM ab_meal_assignment WHERE meal_date = ? AND building_group_id = ?', [
          D32A,
          G32,
        ])?.id ?? 0,
      );
      writeDb(INS_A32, [D32B, G32, SM32, DC32, 'active', AT32, AT32]);

      const INS_O32 =
        'INSERT INTO ab_order (order_no, user_id, team_leader_id, building_id, building_group_id, set_meal_id, assignment_id, meal_date, quantity, unit_price, total_amount, balance_used, discount_amount, pay_amount, status, version, paid_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?)';
      const mkOrder32 = (no, qty) => {
        const total = qty * 25.8;
        writeDb(INS_O32, [
          no,
          uid32,
          L32,
          B32,
          G32,
          SM32,
          a32,
          D32A,
          qty,
          '25.80',
          total.toFixed(2),
          '0.00',
          total.toFixed(2),
          // ⚠️ 直插 `cut_off` 而非 `paid`：配送单**本就在截单之后**生成（T 日 00:30），
          //    用 `paid` 会命中「该日有单却没有一张已截单订单」的可信度告警
          //    （那正是 §28 要验证的行为，不是本节要验的东西）。
          'cut_off',
          AT32,
          AT32,
          AT32,
        ]);
      };
      mkOrder32(`${PREFIX32}O1`, 3);
      mkOrder32(`${PREFIX32}O2`, 2); // 合计 5 份

      // ---------------------------------------------------- B. 生成配送单
      const dg32 = await call('POST', '/admin/schedule/delivery-generate/run', {
        token: adminToken,
        body: { date: D32A },
      });
      const dgd32 = dg32.body?.data?.result;
      const dg32b = await call('POST', '/admin/schedule/delivery-generate/run', {
        token: adminToken,
        body: { date: D32B },
      });
      const dgd32b = dg32b.body?.data?.result;
      assert(
        dg32.body?.code === 0 &&
          dgd32?.created === 1 &&
          dgd32?.totalQuantity === 5 &&
          dgd32?.warning === null &&
          dg32b.body?.code === 0 &&
          dgd32b?.created === 0 &&
          dgd32b?.emptyGroups === 1,
        '§32 前置：跑批为 D32A 建 1 张配送单（5 份 · 与订单同口径）· D32B 无单楼群**不建单**（计入 `emptyGroups`）',
        `A: created=${dgd32?.created} qty=${dgd32?.totalQuantity} / B: created=${dgd32b?.created} empty=${dgd32b?.emptyGroups}`,
      );

      const id32 = Number(
        readDb('SELECT id FROM ab_delivery_record WHERE meal_date = ? AND building_group_id = ?', [
          D32A,
          G32,
        ])?.id ?? 0,
      );

      // ---------------------------------------------------- C. D61 列表
      const list32 = await call('GET', `${DEL32}?date=${D32A}`, { token: adminToken });
      const ld32 = list32.body?.data;
      const row32 = ld32?.list?.[0];
      assert(
        list32.body?.code === 0 &&
          ld32?.date === D32A &&
          ld32?.list?.length === 1 &&
          row32?.id === id32 &&
          row32?.mealDate === D32A,
        '§32 D61 按出餐日列出配送单（粒度 = 楼群，一天一单）',
        `code=${list32.body?.code} date=${ld32?.date} n=${ld32?.list?.length}`,
      );
      assert(
        row32?.totalQuantity === 5 &&
          row32?.orderQuantity === 5 &&
          row32?.quantityDiff === 0 &&
          row32?.quantityMismatch === false &&
          row32?.hasManualInput === false &&
          row32?.version === 0 &&
          row32?.status === 'pending',
        '⭐⭐ §32 D61 出参**同时**给「配送单份数」与「按订单算出的份数」并标出差异，且初始态如实（无人工作业痕迹 / `version=0` / `pending`）—— 只给一个数，运营无法发现「单据与实物对不上」',
        `tq=${row32?.totalQuantity} oq=${row32?.orderQuantity} mismatch=${row32?.quantityMismatch} manual=${row32?.hasManualInput} v=${row32?.version}`,
      );
      assert(
        row32?.statusText === '待叫车' &&
          row32?.buildingGroupName &&
          String(row32?.expectedAt ?? '').startsWith(`${D32A}T11:30`),
        '§32 D61 状态中文 / 楼群名 / 预计送达（锚 T 日 11:30）齐备',
        `statusText=${row32?.statusText} expectedAt=${row32?.expectedAt}`,
      );
      assert(
        Array.isArray(ld32?.statusOptions) &&
          ld32.statusOptions.map((o) => o.value).join(',') === 'pending,called,en_route,arrived',
        '⭐ §32 D61 状态枚举与筛选顺序**由服务端下发**（4 态按履约顺序，非字典序）—— 端上不自己排、不维护第二份映射，就不会出现「服务端加了状态、下拉框里没有」的静默漂移',
        `opts=${JSON.stringify(ld32?.statusOptions?.map((o) => o.value))}`,
      );
      assert(
        typeof ld32?.note === 'string' &&
          ld32.note.includes('人工修正') &&
          ld32.note.includes('退款'),
        '⭐⭐ §32 D61 口径说明随出参下发且**点明两种成因**（人工修正 / 截单后退款取消）—— 不写清这一点，运营会把「截单后退款」误读成「有人改过」，进而去追一个根本不存在的责任人',
        `note=${String(ld32?.note ?? '').slice(0, 26)}…`,
      );

      const f32a = await call('GET', `${DEL32}?date=${D32A}&status=pending`, { token: adminToken });
      const f32b = await call('GET', `${DEL32}?date=${D32A}&status=arrived`, { token: adminToken });
      const bad32 = await call('GET', `${DEL32}?date=${D32A}&status=nope`, { token: adminToken });
      assert(
        f32a.body?.data?.list?.length === 1 &&
          f32b.body?.data?.list?.length === 0 &&
          bad32.body?.code === 10001,
        '⭐ §32 D61 状态筛选生效（`pending` 1 条 / `arrived` 0 条），未知 `status` → `10001` —— **不静默忽略筛选条件**：静默忽略会让运营以为「筛过了」，实际看到的是全量',
        `p=${f32a.body?.data?.list?.length} a=${f32b.body?.data?.list?.length} bad=${bad32.body?.code}`,
      );
      assert(
        typeof bad32.body?.message === 'string' &&
          bad32.body.message !== '' &&
          bad32.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(bad32.body?.message)}`,
      );
      const list32d = await call('GET', DEL32, { token: adminToken });
      assert(
        list32d.body?.code === 0 &&
          /^\d{4}-\d{2}-\d{2}$/.test(String(list32d.body?.data?.date ?? '')),
        '⭐ §32 D61 不传 `date` 时服务端取**最近一个有配送单的出餐日**（不是「今天」）—— 用「今天」会让运营在 00:30 跑批生成之前打开页面看到空页，误以为漏跑了',
        `date=${list32d.body?.data?.date} n=${list32d.body?.data?.list?.length}`,
      );
      const empty32 = await call('GET', `${DEL32}?date=${addDaysStr(bjToday(), -218)}`, {
        token: adminToken,
      });
      assert(
        empty32.body?.code === 0 && empty32.body?.data?.list?.length === 0,
        '§32 D61 该日无配送单 → `code=0` + 空列表（HTTP 200）—— 「还没有单」是正常状态，不是错误；报错会让运营以为接口挂了',
        `code=${empty32.body?.code} n=${empty32.body?.data?.list?.length}`,
      );

      // ---------------------------------------------------- D. D62 人工修正
      const p1 = await call('PUT', `${DEL32}/${id32}`, {
        token: adminToken,
        body: {
          version: 0,
          reason: 'e2e §32 实际只送出 3 份',
          totalQuantity: 3,
          driverName: '张三',
          driverPhone: '13800000000',
          plateNo: '京A12345',
        },
      });
      const p1d = p1.body?.data;
      assert(
        p1.body?.code === 0 &&
          p1d?.changed?.length === 4 &&
          p1d?.before?.totalQuantity === 5 &&
          p1d?.after?.totalQuantity === 3 &&
          p1d?.before?.driverName === null &&
          p1d?.after?.driverName === '张三' &&
          p1d?.version === 1,
        '⭐⭐ §32 D62 修正出参带 **before / after 双侧快照**（不只回「保存成功」）—— 它随响应体被操作日志整体落库，事后能回放「5 → 3、司机空 → 张三」，这是审计链的全部依据',
        `code=${p1.body?.code} changed=${p1d?.changed?.length} ${p1d?.before?.totalQuantity}→${p1d?.after?.totalQuantity} v=${p1d?.version}`,
      );
      assert(
        p1d?.quantityDiff === -2 && p1d?.orderQuantity === 5,
        '⭐ §32 D62 修正后回带与订单的差异（-2 = 比订单少送 2 份）—— 修正**不改变订单**，差异必须让运营看见，否则「少送了 2 份」这件事只存在于配送单没人看的那一列里',
        `diff=${p1d?.quantityDiff} oq=${p1d?.orderQuantity}`,
      );

      const list32c = await call('GET', `${DEL32}?date=${D32A}`, { token: adminToken });
      const row32c = list32c.body?.data?.list?.[0];
      assert(
        row32c?.quantityMismatch === true &&
          row32c?.quantityDiff === -2 &&
          row32c?.hasManualInput === true &&
          row32c?.version === 1,
        '⭐⭐ §32 修正后列表**一眼可见**：`quantityMismatch`（与订单不符）+ `hasManualInput`（人工作业痕迹，可靠标记）+ 版本已推进 —— 不必逐条点开才知道哪些单被人动过',
        `mismatch=${row32c?.quantityMismatch} manual=${row32c?.hasManualInput} v=${row32c?.version}`,
      );

      const dg32c = await call('POST', '/admin/schedule/delivery-generate/run', {
        token: adminToken,
        body: { date: D32A },
      });
      const dgd32c = dg32c.body?.data?.result;
      const dr32 = readDb(
        'SELECT total_quantity, driver_name, plate_no FROM ab_delivery_record WHERE id = ?',
        [id32],
      );
      assert(
        dgd32c?.created === 0 &&
          dgd32c?.skipped === 1 &&
          Number(dr32?.total_quantity) === 3 &&
          dr32?.driver_name === '张三' &&
          dr32?.plate_no === '京A12345',
        '⭐⭐ §32 **人工修正后重跑跑批不覆盖**（`created=0/skipped=1`，份数仍 3、司机车牌仍在）—— 这是挂账 #61 的正题：幂等不覆盖保护了人工录入，若跑批把修正抹掉，「改过又变回去」不会有任何报错，直到装错货',
        `created=${dgd32c?.created} qty=${dr32?.total_quantity} driver=${dr32?.driver_name}`,
      );

      const p2 = await call('PUT', `${DEL32}/${id32}`, {
        token: adminToken,
        body: { version: 0, reason: 'e2e §32 用过期版本重提', totalQuantity: 9 },
      });
      assert(
        p2.body?.code === 30016 &&
          p2.body?.data?.current?.version === 1 &&
          p2.body?.data?.current?.totalQuantity === 3,
        '⭐⭐ §32 D62 乐观锁：用**过期 `version`** 重提 → `30016` 且出参带 `data.current`（当前值 + 当前版本）—— 两个运营先后改同一张单时，后写者用旧快照会把前者的修改**静默覆盖**，双方都不报错，直到装错货；带 `current` 才能让端上刷新后重提',
        `code=${p2.body?.code} curV=${p2.body?.data?.current?.version} curQty=${p2.body?.data?.current?.totalQuantity}`,
      );
      assert(
        typeof p2.body?.message === 'string' &&
          p2.body.message !== '' &&
          p2.body.message !== '业务异常',
        '错误码 30016 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(p2.body?.message)}`,
      );

      const p3 = await call('PUT', `${DEL32}/${id32}`, {
        token: adminToken,
        body: {
          version: 1,
          reason: 'e2e §32 提交与原值相同的内容',
          totalQuantity: 3,
          driverName: '张三',
        },
      });
      const p3d = p3.body?.data;
      const v3db = readDb('SELECT version FROM ab_delivery_record WHERE id = ?', [id32]);
      assert(
        p3.body?.code === 0 &&
          p3d?.changed?.length === 0 &&
          p3d?.unchanged?.length === 2 &&
          p3d?.version === 1 &&
          Number(v3db?.version) === 1,
        '⭐ §32 D62 **空改动不写库、不推进版本**（`changed=[]` / `unchanged` 列出提交项 / 库里 `version` 仍为 1）—— 若一律回「保存成功」并推进版本，审计链上会充满什么都没改的假记录，真正有意义的变更被淹掉（与 D58 同一纪律）',
        `changed=${p3d?.changed?.length} unchanged=${p3d?.unchanged?.length} v=${p3d?.version}/${v3db?.version}`,
      );

      const p4 = await call('PUT', `${DEL32}/${id32}`, {
        token: adminToken,
        body: { version: 1, reason: 'e2e §32 只补一条配送备注', remark: '放前台，勿上楼' },
      });
      const p4d = p4.body?.data;
      assert(
        p4.body?.code === 0 &&
          p4d?.changed?.join(',') === 'remark' &&
          p4d?.after?.totalQuantity === 3 &&
          p4d?.after?.driverName === '张三' &&
          p4d?.version === 2,
        '§32 D62 部分更新：只提交 `remark` → `changed=[remark]`，**其余字段原样保留**（未提交 = 不动，而不是清空）',
        `changed=${p4d?.changed} qty=${p4d?.after?.totalQuantity} driver=${p4d?.after?.driverName} v=${p4d?.version}`,
      );

      const p5 = await call('PUT', `${DEL32}/${id32}`, {
        token: adminToken,
        body: {
          version: 2,
          reason: 'e2e §32 取消叫车，清空司机信息',
          driverName: '',
          driverPhone: '',
          plateNo: '',
        },
      });
      const p5d = p5.body?.data;
      assert(
        p5.body?.code === 0 &&
          p5d?.changed?.length === 3 &&
          p5d?.after?.driverName === null &&
          p5d?.after?.driverPhone === null &&
          p5d?.after?.plateNo === null &&
          p5d?.after?.remark === '放前台，勿上楼' &&
          p5d?.after?.totalQuantity === 3,
        '⭐ §32 D62 传**空字符串 = 清空该字段**（存 `null` 而非空串）—— 清不掉就会留下一个「看着有司机、其实已取消叫车」的幽灵记录；未提交的 `remark` 与份数不受影响',
        `driver=${p5d?.after?.driverName} remark=${p5d?.after?.remark} qty=${p5d?.after?.totalQuantity} v=${p5d?.version}`,
      );

      // ---------------------------------------------------- E. 入参闸门
      const noReason32 = await call('PUT', `${DEL32}/${id32}`, {
        token: adminToken,
        body: { version: 3, totalQuantity: 4 },
      });
      const shortReason32 = await call('PUT', `${DEL32}/${id32}`, {
        token: adminToken,
        body: { version: 3, reason: '改', totalQuantity: 4 },
      });
      const negQty32 = await call('PUT', `${DEL32}/${id32}`, {
        token: adminToken,
        body: { version: 3, reason: 'e2e 负数份数', totalQuantity: -1 },
      });
      const bigQty32 = await call('PUT', `${DEL32}/${id32}`, {
        token: adminToken,
        body: { version: 3, reason: 'e2e 超大份数', totalQuantity: 100000 },
      });
      const noVer32 = await call('PUT', `${DEL32}/${id32}`, {
        token: adminToken,
        body: { reason: 'e2e 缺版本号', totalQuantity: 4 },
      });
      assert(
        noReason32.body?.code === 10001 &&
          shortReason32.body?.code === 10001 &&
          negQty32.body?.code === 10001 &&
          bigQty32.body?.code === 10001 &&
          noVer32.body?.code === 10001,
        '⭐⭐ §32 D62 入参闸门：`reason` 缺失 / 太短（少于 2 个字）/ `version` 缺失 / 份数负数 / 超上限（9999）一律 `10001` —— 份数误输一位（5 → 99999）会让整条配送链按错误的量装货；`reason` 是审计的必填项，不是可选项',
        `noReason=${noReason32.body?.code} short=${shortReason32.body?.code} neg=${negQty32.body?.code} big=${bigQty32.body?.code} noVer=${noVer32.body?.code}`,
      );
      assert(
        typeof noReason32.body?.message === 'string' &&
          noReason32.body.message !== '' &&
          noReason32.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(noReason32.body?.message)}`,
      );
      assert(
        typeof shortReason32.body?.message === 'string' &&
          shortReason32.body.message !== '' &&
          shortReason32.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(shortReason32.body?.message)}`,
      );
      assert(
        typeof negQty32.body?.message === 'string' &&
          negQty32.body.message !== '' &&
          negQty32.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(negQty32.body?.message)}`,
      );
      assert(
        typeof bigQty32.body?.message === 'string' &&
          bigQty32.body.message !== '' &&
          bigQty32.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(bigQty32.body?.message)}`,
      );
      assert(
        typeof noVer32.body?.message === 'string' &&
          noVer32.body.message !== '' &&
          noVer32.body.message !== '业务异常',
        '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(noVer32.body?.message)}`,
      );
      const notFound32 = await call('PUT', `${DEL32}/99999999`, {
        token: adminToken,
        body: { version: 0, reason: 'e2e 不存在的配送单', totalQuantity: 1 },
      });
      assert(
        notFound32.body?.code === 30017,
        '⭐ §32 D62 目标 id 不存在 → `30017`（而不是「保存成功」）—— 静默成功会让运营以为改好了，实际什么都没发生；与 30010（订单不存在）/ 40012（退款单不存在）同族：每张单有自己的排查入口',
        `code=${notFound32.body?.code}`,
      );
      assert(
        typeof notFound32.body?.message === 'string' &&
          notFound32.body.message !== '' &&
          notFound32.body.message !== '业务异常',
        '错误码 30017 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(notFound32.body?.message)}`,
      );

      // ---------------------------------------------------- F. 操作日志留痕
      const logs32 = readDb(
        'SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = ? AND target_id = ?',
        ['delivery', String(id32)],
      );
      const conflictLog32 = readDb(
        "SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = ? AND target_id = ? AND response_data LIKE '%30016%'",
        ['delivery', String(id32)],
      );
      assert(
        Number(logs32?.c ?? 0) >= 4 && Number(conflictLog32?.c ?? 0) >= 1,
        '⭐⭐ §32 D62 操作日志**失败的请求也记**（乐观锁冲突 `30016` 那条也在库里；每次成功修正各一条）—— 审计要回答「谁试图做了什么但被拒」，只记成功的日志答不了（D56 纪律）；挂 `target_id` = 配送单 id 才能在 D56 反查「这单被谁改过几次」',
        `total=${logs32?.c} conflict=${conflictLog32?.c}`,
      );
      // ⚠️ 必须取**最后一次成功修正**：失败调用（`10001` 校验失败 / `30016` 冲突）**也会**留日志，
      //    但它们的 `response_data` 是 `{error:{...}}`、没有 before/after ——
      //    按 `ORDER BY id DESC` 直接取最新会取到失败那条（本批首跑即踩到）。
      const logRow32 = readDb(
        'SELECT request_data, response_data, admin_user_id FROM ab_operation_log WHERE module = ? AND target_id = ? AND response_data LIKE ? ORDER BY id DESC LIMIT 1',
        ['delivery', String(id32), '%"after":%'],
      );
      const req32 = asObj32(logRow32?.request_data);
      const res32 = asObj32(logRow32?.response_data);
      assert(
        Number(logRow32?.admin_user_id ?? 0) > 0 &&
          String(req32?.body?.reason ?? '').includes('e2e') &&
          res32?.before !== undefined &&
          res32?.after !== undefined &&
          res32?.changed !== undefined,
        '⭐⭐ §32 **成功修正**的操作日志同时含请求体（`reason`）/ 响应体（`before` + `after` + `changed`）/ 操作人 id —— 三者缺一都不叫可回放：缺 `reason` 不知为何改，缺 before/after 不知改成什么，缺操作人不知谁改的',
        `by=${logRow32?.admin_user_id} reason=${String(req32?.body?.reason ?? '').slice(0, 14)}… hasDiff=${res32?.before !== undefined && res32?.after !== undefined}`,
      );
      const getLogA32 = Number(
        readDb('SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = ? AND target_id = ?', [
          'delivery',
          String(id32),
        ])?.c ?? 0,
      );
      await call('GET', `${DEL32}?date=${D32A}`, { token: adminToken });
      await call('GET', `${DEL32}?date=${D32A}&status=pending`, { token: adminToken });
      const getLogB32 = Number(
        readDb('SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = ? AND target_id = ?', [
          'delivery',
          String(id32),
        ])?.c ?? 0,
      );
      assert(
        getLogA32 === getLogB32,
        '§32 列表接口（GET）**不写**操作日志 —— 每次刷新列表都记一条会把日志表刷爆，真正要查的「谁改了份数」反而被冲掉（同 S1/S9「列表类不打日志」纪律）',
        `${getLogA32} → ${getLogB32}`,
      );

      // ---------------------------------------------------- G. 两级白名单
      const vw32 = `e2e_dlv_vw_${stamp}`;
      const mkVw32 = await call('POST', '/admin/system/accounts', {
        token: adminToken,
        body: {
          username: vw32,
          password: PWD,
          role: 'viewer',
          realName: 'e2e 配送只读观察者',
        },
      });
      const vwt32 = await adminLogin(vw32, PWD);
      const vwRead32 = await call('GET', `${DEL32}?date=${D32A}`, { token: vwt32.token });
      const vwWrite32 = await call('PUT', `${DEL32}/${id32}`, {
        token: vwt32.token,
        body: { version: 3, reason: 'e2e viewer 越权', totalQuantity: 1 },
      });
      assert(
        mkVw32.body?.code === 0 && vwRead32.body?.code === 10003 && vwWrite32.body?.code === 10003,
        '⭐ §32 配送单页两级白名单**不含 viewer**（读与写都 `10003`）—— 只读观察者仅看板；配送单含运力安排与司机电话，与 D47–D50（看板刻意含 viewer）正好相反',
        `read=${vwRead32.body?.code} write=${vwWrite32.body?.code}`,
      );
      assert(
        typeof vwWrite32.body?.message === 'string' &&
          vwWrite32.body.message !== '' &&
          vwWrite32.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(vwWrite32.body?.message)}`,
      );
      assert(
        typeof vwRead32.body?.message === 'string' &&
          vwRead32.body.message !== '' &&
          vwRead32.body.message !== '业务异常',
        '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(vwRead32.body?.message)}`,
      );

      // ---------------------------------------------------- H. 夹具还原
      writeDb('DELETE FROM ab_operation_log WHERE module = ? AND target_id = ?', [
        'delivery',
        String(id32),
      ]);
      writeDb('DELETE FROM ab_admin_user WHERE username = ?', [vw32]);
      writeDb('DELETE FROM ab_order WHERE order_no IN (?, ?)', [`${PREFIX32}O1`, `${PREFIX32}O2`]);
      writeDb('DELETE FROM ab_delivery_record WHERE meal_date IN (?, ?)', [D32A, D32B]);
      writeDb('DELETE FROM ab_meal_assignment WHERE meal_date IN (?, ?)', [D32A, D32B]);
      writeDb('DELETE FROM ab_user WHERE id = ?', [uid32]);
      const left32 = {
        d: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_delivery_record WHERE meal_date IN (?, ?)', [
            D32A,
            D32B,
          ])?.c ?? -1,
        ),
        o: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_order WHERE order_no IN (?, ?)', [
            `${PREFIX32}O1`,
            `${PREFIX32}O2`,
          ])?.c ?? -1,
        ),
        a: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_meal_assignment WHERE meal_date IN (?, ?)', [
            D32A,
            D32B,
          ])?.c ?? -1,
        ),
        u: Number(readDb('SELECT COUNT(*) AS c FROM ab_user WHERE id = ?', [uid32])?.c ?? -1),
        g: Number(
          readDb('SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = ? AND target_id = ?', [
            'delivery',
            String(id32),
          ])?.c ?? -1,
        ),
      };
      assert(
        Object.values(left32).every((v) => v === 0),
        '§32 夹具还原：配送单 / 订单 / 分配行 / 夹具用户 / 操作日志全部清除 —— 不还原会让「按出餐日查询」命中上一轮残留，让 D61 的条数与份数断言在重跑时随机变红',
        `d=${left32.d} o=${left32.o} a=${left32.a} u=${left32.u} g=${left32.g}`,
      );
    }
  }

  // ==========================================================================
  // §33 M5-6 退款执行闸门（同一订单**不得被退两次** —— 金额层面的不变量）
  //
  // ## 这一节要守住什么
  // 退款是**唯一会让钱流出去**的流程，而它有**两道各自独立的闸门**：
  //   ① 退款单闸门 `ab_refund.status === applying`（`approveByAdmin` 第一道）
  //   ② 订单闸门   `ab_order.status === refund_applying`（`approveByAdmin` 第二道）
  // 本节的夹具刻意造出「**同一张订单、两条 `applying` 退款单**」——这是两道闸门
  // 之间唯一的缝隙：两条单各自通过自己的①，于是**只能靠②**把第二次拦住。
  // 断言落在「**余额流水条数与合计金额**」上，而不是落在某个状态位上 ——
  // 状态位只能证明"流程走完了"，流水才能证明"钱没有被退两次"。
  //
  // ## ⚠️ 本节**测不到**什么（如实标注，别把它当成并发验证）
  // 它**不是**并发（interleaving）测试：sqlite 是单连接同步驱动，两次事务会被
  // **串行化**，第二次一定读到第一次已提交的状态。故本节无法复现「两次请求都读到
  // `applying`」的窗口，也就**不能**证明「真并发下也只退一次」。
  // 真并发下的风险与已挂账项见《缺陷与陷阱》#77（`refundBalancePart` 目前是
  // 无条件 `+=`，两道闸门都是「先读后写」）—— 那一条**只能**在真机 MySQL 上验。
  // 本节的真实价值是**回归护栏**：谁把②拿掉、或让余额退回变成"每次调用都加一次"，
  // 这里立刻红。**不要把它的绿当成并发安全的证据。**
  // ==========================================================================
  {
    log('\n§33 M5-6 退款执行闸门（同一单双退款单 → 只执行一次 · 金额不变量）');

    // 取一张历史订单改造成「纯余额实付」——`pay_amount = 0` 让流程**不碰微信通道**，
    // 把断言完全聚焦在 DB 账务上（通道那段的幂等由 `refundNo` 作 `out_refund_no` 保证，
    // 与本节的关注点不同；混在一起会让失败时无法判断是哪一层出的问题）。
    const ord33 = readDb(
      `SELECT id, order_no, user_id, total_amount, discount_amount, pay_amount, balance_used, status
       FROM ab_order WHERE status IN ('refunded', 'cancelled') ORDER BY id DESC LIMIT 1`,
    );

    if (!ord33) {
      fail('§33 前置：库里没有可作为夹具的历史订单', '先跑 `seed`；本节依赖一张已终态的订单');
    } else {
      const uid33 = Number(ord33.user_id);
      const amt33 = Number(ord33.total_amount) - Number(ord33.discount_amount);

      // ---- 快照（本节结束后原样还原；不还原会污染后续小节与重跑）----
      const snap33 = {
        order: ord33,
        balance: readDb('SELECT balance, frozen FROM ab_balance WHERE user_id = ?', [uid33]),
        maxLog: readDb('SELECT MAX(id) AS mx FROM ab_balance_log')?.mx ?? 0,
        maxRefund: readDb('SELECT MAX(id) AS mx FROM ab_refund')?.mx ?? 0,
      };

      if (!snap33.balance) {
        writeDb(
          `INSERT INTO ab_balance (user_id, balance, frozen, total_in, total_out, version, created_at, updated_at)
           VALUES (?, '0.00', '0.00', '0.00', '0.00', 1, datetime('now'), datetime('now'))`,
          [uid33],
        );
      }

      writeDb(
        `UPDATE ab_order SET status = 'refund_applying', pay_amount = '0.00',
           balance_used = ?, total_amount = ?, discount_amount = '0.00' WHERE id = ?`,
        [String(amt33), String(amt33), ord33.id],
      );
      writeDb("UPDATE ab_balance SET balance = '0.00', frozen = '0.00' WHERE user_id = ?", [uid33]);

      const st33 = String(Date.now()).slice(-6);
      const mkRefund = (tag) =>
        writeDb(
          `INSERT INTO ab_refund (refund_no, order_id, order_no, user_id, amount, reason_type, reason,
             status, order_status_before, reversed, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'missing', ?, 'applying', 'paid', 0, 0, datetime('now'), datetime('now'))`,
          [`EB${tag}${st33}`, ord33.id, ord33.order_no, uid33, String(amt33), `e2e §33 ${tag}`],
        );
      mkRefund('A');
      mkRefund('B');
      const two33 = readRows(
        'SELECT id FROM ab_refund WHERE refund_no LIKE ? OR refund_no LIKE ? ORDER BY id',
        [`EB%A${st33}`, `EB%B${st33}`],
      );

      const [resA33, resB33] = await Promise.all([
        call('POST', `/admin/finance/refunds/${two33[0]?.id}/approve`, {
          token: adminToken,
          body: { remark: 'e2e §33 双单 A' },
        }),
        call('POST', `/admin/finance/refunds/${two33[1]?.id}/approve`, {
          token: adminToken,
          body: { remark: 'e2e §33 双单 B' },
        }),
      ]);

      const ok33 = [resA33, resB33].filter((r) => r.body?.code === 0).length;
      assert(
        two33.length === 2 && ok33 === 1,
        '⭐⭐ §33 同一订单挂两条 `applying` 退款单 → **恰好一条执行成功**，另一条被订单闸门挡在 `40013`。' +
          '两条都成功 = 同一张单被退两次（余额退回是无条件 `+=`，不会自己发现重复）——' +
          '这是本流程**唯一**会把钱重复送出去的方式，必须在金额层面挡住',
        `rows=${two33.length} ok=${ok33} A=${resA33.body?.code} B=${resB33.body?.code}`,
      );

      const after33 = readDb('SELECT balance FROM ab_balance WHERE user_id = ?', [uid33]);
      const led33 = readDb(
        `SELECT COUNT(*) AS c, COALESCE(SUM(amount), 0) AS s FROM ab_balance_log
         WHERE user_id = ? AND type = 'refund' AND id > ?`,
        [uid33, snap33.maxLog],
      );
      assert(
        Math.abs(Number(after33?.balance) - amt33) < 0.001 && Number(led33?.c) === 1,
        '⭐⭐ §33 断言落在**钱**上：余额恰好回到 ¥' +
          `${amt33}、退款流水**恰好 1 条** —— 这两个数字合起来才等于「只退了一次」。` +
          '只看状态位会漏掉「状态对、钱退了两遍」这种账实不符',
        `balance=${after33?.balance} logs=${led33?.c} sum=${led33?.s}`,
      );

      const ord33After = readDb('SELECT status FROM ab_order WHERE id = ?', [ord33.id]);
      assert(
        ok33 === 1 && ord33After?.status === 'refunded',
        '§33 订单最终收口 `refunded`（两次请求只推进一次状态）—— 订单闸门存在的意义：' +
          '退款单可能有多张（驳回后重新申请），而**一张订单只应有终态一次**',
        `status=${ord33After?.status}`,
      );

      // ---- 还原 ----
      writeDb('DELETE FROM ab_refund WHERE id > ?', [snap33.maxRefund]);
      writeDb('DELETE FROM ab_balance_log WHERE id > ?', [snap33.maxLog]);
      writeDb(
        `UPDATE ab_order SET status = ?, pay_amount = ?, balance_used = ?, total_amount = ?, discount_amount = ?
         WHERE id = ?`,
        [
          ord33.status,
          ord33.pay_amount,
          ord33.balance_used,
          ord33.total_amount,
          ord33.discount_amount,
          ord33.id,
        ],
      );
      writeDb('UPDATE ab_balance SET balance = ?, frozen = ? WHERE user_id = ?', [
        snap33.balance?.balance ?? '0.00',
        snap33.balance?.frozen ?? '0.00',
        uid33,
      ]);
      assert(
        readDb('SELECT balance FROM ab_balance WHERE user_id = ?', [uid33])?.balance ===
          (snap33.balance?.balance ?? 0) &&
          readDb('SELECT status FROM ab_order WHERE id = ?', [ord33.id])?.status === ord33.status,
        '§33 夹具还原：订单状态 / 余额 / 两条退款单与流水全部回到本节开始前 —— ' +
          '不还原会让后续小节读到一张「本该是终态却是 refund_applying」的订单，制造无关的假红',
        `balance=${readDb('SELECT balance FROM ab_balance WHERE user_id = ?', [uid33])?.balance} status=${readDb('SELECT status FROM ab_order WHERE id = ?', [ord33.id])?.status}`,
      );
    }
  }

  // ==========================================================================
  // §33b M5-7 资金闸门收口验证（缺陷 #80 的另一半 / #81 / #82）
  //
  // ## 为什么编号贴在 §33 后面，而不是另起 §35
  // 本节与 §33 **同族**（都验「钱只动一次」）、**共用同一套夹具造法**；且**必须排在
  // §34 之前** —— §34 会停掉主线实例、另起一台**开启限流**的服务，是整套脚本的最后
  // 一节（见其节头）。故本节编号贴在 §33 之后，**刻意不重排 §34**：缺陷账本 #78
  // 以「§34」指代限流那一节，重排会在账本、目录结构登记与本节之间造出新的对不上。
  //
  // ## 三件事（对应三条已收口缺陷）
  //   (A) **幂等键在资金端点真生效**（#80 的另一半）—— 后台请求层现在会兜底注入
  //       `Idempotency-Key`，服务端这些写端点也补了 `@Idempotent`。
  //       缺任何一半，「双击 / 网络重试」就仍然只剩「服务端读一次状态再写」这一层。
  //   (B) **余额退回真的走了乐观锁**（#81）—— `ab_balance.version` 必须**恰好 +1**。
  //       这一条能机械证明「带 `version` 的条件 UPDATE **真的执行了**」：
  //       若 `:v` 传成了 `undefined`（TypeORM 会拼出 `version = NULL`，永不命中），
  //       正常退款路径会直接抛 `40018` —— 于是「(B) 成功」本身就是「参数没传丢」的证据。
  //   (C) **无余额账户时 fail-closed**（#82）—— 返回 `40019`，且**事务整体回滚**：
  //       订单回到 `refund_applying`、退款单回到 `applying`，不留「钱没退、出参却报已退、
  //       流水无痕」的静默资损。
  //
  // ## ⚠️ 本节**仍不是并发测试**（与 §33 同一条免责，别把它读成「并发已验」）
  // `better-sqlite3` 是**单连接同步**驱动，两个事务被**串行化** —— 本节**不能**证明
  // 「真并发下只退一次 / 不丢更新」。真并发验证**只能**在真机 MySQL 上做：
  //   · 退款并发双付 → 同一单两个并发 approve（缺陷 #80，探针 `_probe-refund-concurrency.mjs`）
  //   · 余额丢更新   → 「退款退回」∥「T+1 02:00 佣金入账」（缺陷 #81）
  // 本节的价值是**机械护栏**：谁把乐观锁的 `version` 条件拿掉、把无账户分支改回静默
  // `return 0`、或把幂等注解摘掉，这里立刻红 —— 而这三件事**人工测试一次也碰不到**
  // （它们只在并发 / 异常数据下才现形），这正是它们值得写进来的理由。
  // ==========================================================================
  {
    log('\n§33b M5-7 资金闸门收口（幂等键 / 余额乐观锁 / 无账户 fail-closed）');

    // ------------------------------------------------------------------
    // (A) 幂等键：同 key 二次提交 → 10006 + 回放首次结果；换 key → 不拦
    // ------------------------------------------------------------------
    // 端点选 `POST /admin/finance/commissions/settle`：它是**幂等可重入**的跑批口
    // （跑批共用同一执行口 + 逐行 `affected`，重复跑不重复加钱），故**不需要为验幂等而改夹具**。
    // ⚠️ 这里刻意**不用**「第一次会改业务状态」的端点：那样第二次的 `10006` 就无法区分
    //    「幂等键拦住」与「业务状态机拦住」—— 把闸门测成摆设，正是本节最该避免的错。
    // `date` 给一个必然无待入账的日期 → 整批 `scanned=0`，**除 KV 占位键外零副作用**。
    const idemKey = `e2e-idem-${Date.now()}`;
    const idemBody = { date: '1970-01-01' };
    const idemFirst = await call('POST', '/admin/finance/commissions/settle', {
      token: adminToken,
      idem: idemKey,
      body: idemBody,
    });
    const idemReplay = await call('POST', '/admin/finance/commissions/settle', {
      token: adminToken,
      idem: idemKey,
      body: idemBody,
    });
    const idemOther = await call('POST', '/admin/finance/commissions/settle', {
      token: adminToken,
      idem: `${idemKey}-b`,
      body: idemBody,
    });

    assert(
      idemFirst.body?.code === 0,
      '§33b(A) 前置：首次请求**成功**（`code=0`）—— 不先证这一步，第二次的 10006 就无法区分' +
        '「幂等键生效」与「端点本来就失败」（后者是另一种红，归因错了会去查完全无关的地方）',
      `status=${idemFirst.status} code=${idemFirst.body?.code}`,
    );
    assert(
      idemReplay.status === 200 && idemReplay.body?.code === 10006,
      '⭐⭐ §33b(A) 同一 `Idempotency-Key` 二次提交 → **HTTP 200 + code 10006**（`DUPLICATE_SUBMIT`）。' +
        '它同时证明两件事：① 拦截器**真的挂在这条路由上**；② KV 占位键被正确复用。' +
        '⚠️ 「注解写在源码里」**不算证据** —— 缺陷 #78 的教训正是「机制写了、注册点错了 → 一次都不执行，' +
        '编译过、启动无告警、日志无异常」，只有发请求才看得见',
      `status=${idemReplay.status} code=${idemReplay.body?.code}`,
    );
    assert(
      typeof idemReplay.body?.message === 'string' &&
        idemReplay.body.message !== '' &&
        idemReplay.body.message !== '业务异常',
      '错误码 10006 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(idemReplay.body?.message)}`,
    );
    assert(
      idemReplay.body?.data !== null &&
        idemReplay.body?.data !== undefined &&
        JSON.stringify(idemReplay.body.data) === JSON.stringify(idemFirst.body?.data ?? null),
      '⭐⭐ §33b(A) 二次命中回放的是**首次的结果体**（`data` 非空且与首次逐字段相同）—— ' +
        '这是「**幂等回放**」与「**简单拒绝**」的分水岭：端上网络重试时应当拿到与首次一致的' +
        '**成功结果**（用户看到「已入账」），而不是一条「请勿重复提交」的报错',
      `first=${JSON.stringify(idemFirst.body?.data)?.slice(0, 140)} ` +
        `replay=${JSON.stringify(idemReplay.body?.data)?.slice(0, 140)}`,
    );
    assert(
      idemOther.body?.code === 0,
      '⭐ §33b(A) **换一个幂等键立刻放行**（`code=0`）—— 拦截键是 `idem:<scope>:<key>` 而不是' +
        '「端点级开关」；若实现退化成「同端点一律拦」，正常用户的第二次操作会被永久挡住，' +
        '而日志上看起来完全正常（无报错、无告警）',
      `code=${idemOther.body?.code}`,
    );

    // ------------------------------------------------------------------
    // (B)/(C) 夹具：一张「纯余额实付」的历史订单
    // ------------------------------------------------------------------
    // `pay_amount = 0` 让流程**完全不碰微信通道**（本环境是 mock 通道，混进来只会让
    // 失败归因变模糊）；关注点全在 DB 账务上。⚠️ 与 §33 用同一套造法但取**另一头**
    // 的订单（`ORDER BY id ASC`），两节互不依赖。
    const ord33b = readDb(
      `SELECT id, order_no, user_id, total_amount, discount_amount, pay_amount, balance_used, status
       FROM ab_order WHERE status IN ('refunded', 'cancelled') ORDER BY id ASC LIMIT 1`,
    );

    if (!ord33b) {
      fail(
        '§33b(B)(C) 前置：库里没有可作为夹具的历史订单 —— 本节 (B)/(C) 全部跳过',
        '先跑 `node scripts/gate.mjs seed`；本节依赖一张已终态的订单',
      );
    } else {
      const uid33b = Number(ord33b.user_id);
      // 金额口径与后端 `refundableYuan()` 同源：`round2(total − discount)`。
      // 写成定长两位小数（而不是浮点），是因为它要**逐字**进 SQL 与 `ab_refund.amount`；
      // 用浮点会拼出 `25.799999999999997` 这类值 → 先撞 `40011 金额不一致`，
      // 而现象看起来像「退款审批坏了」，与真正的原因（脚本自己算错）相去甚远。
      const amt33b = (
        Math.round((Number(ord33b.total_amount) - Number(ord33b.discount_amount)) * 100) / 100
      ).toFixed(2);

      // ---- 快照（本节结束原样还原；不还原会污染后续小节与重跑）----
      const snap33b = {
        order: ord33b,
        balance: readDb(
          `SELECT id, balance, frozen, total_in, total_out, version FROM ab_balance WHERE user_id = ?`,
          [uid33b],
        ),
        maxLog: readDb('SELECT MAX(id) AS mx FROM ab_balance_log')?.mx ?? 0,
        maxRefund: readDb('SELECT MAX(id) AS mx FROM ab_refund')?.mx ?? 0,
      };
      const madeAccount33b = !snap33b.balance;
      if (madeAccount33b) {
        writeDb(
          `INSERT INTO ab_balance (user_id, balance, frozen, total_in, total_out, version, created_at, updated_at)
           VALUES (?, '0.00', '0.00', '0.00', '0.00', 1, datetime('now'), datetime('now'))`,
          [uid33b],
        );
      }

      /** 把订单搬到「已申请退款 · 纯余额实付」的位置，并把余额清零（夹具基线） */
      const arm33b = () => {
        writeDb(
          `UPDATE ab_order SET status = 'refund_applying', pay_amount = '0.00',
             balance_used = ?, total_amount = ?, discount_amount = '0.00' WHERE id = ?`,
          [String(amt33b), String(amt33b), ord33b.id],
        );
        writeDb("UPDATE ab_balance SET balance = '0.00' WHERE user_id = ?", [uid33b]);
      };
      const st33b = String(Date.now()).slice(-6);
      /** 造一条 `applying` 退款单（金额 = 服务端重算的可退额，否则会先撞 40011） */
      const mkRefund33b = (tag) => {
        writeDb(
          `INSERT INTO ab_refund (refund_no, order_id, order_no, user_id, amount, reason_type, reason,
             status, order_status_before, reversed, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'missing', ?, 'applying', 'paid', 0, 0, datetime('now'), datetime('now'))`,
          [
            `E7${tag}${st33b}`,
            ord33b.id,
            ord33b.order_no,
            uid33b,
            String(amt33b),
            `e2e §33b ${tag}`,
          ],
        );
        return readDb('SELECT id FROM ab_refund WHERE refund_no = ?', [`E7${tag}${st33b}`])?.id;
      };

      // ---------------- (B) 有账户：退款成功 + 余额 ++ + version 恰好 +1 ----------------
      arm33b();
      const refundB = mkRefund33b('B');
      const ver33bBefore = Number(
        readDb('SELECT version FROM ab_balance WHERE user_id = ?', [uid33b])?.version ?? -1,
      );
      const resB33b = await call('POST', `/admin/finance/refunds/${refundB}/approve`, {
        token: adminToken,
        body: { remark: 'e2e §33b 乐观锁正向' },
      });
      const bal33b = readDb('SELECT balance, version FROM ab_balance WHERE user_id = ?', [uid33b]);
      const log33b = readDb(
        `SELECT COUNT(*) AS c, COALESCE(SUM(amount), 0) AS s FROM ab_balance_log
         WHERE user_id = ? AND type = 'refund' AND id > ?`,
        [uid33b, snap33b.maxLog],
      );

      assert(
        resB33b.body?.code === 0 &&
          Number(resB33b.body?.data?.balanceRefundedFen) === Math.round(amt33b * 100),
        '⭐ §33b(B) 有余额账户时退款成功，且出参 `balanceRefundedFen` **等于真实退回额**（缺陷 #82 的' +
          '另一半：旧写法把 `order.balanceUsed` 无条件当「已退回」报出去，现在取的是账务的返回值）',
        `code=${resB33b.body?.code} balanceRefundedFen=${resB33b.body?.data?.balanceRefundedFen} 期望=${Math.round(amt33b * 100)}`,
      );
      assert(
        Math.abs(Number(bal33b?.balance) - amt33b) < 0.001 && Number(log33b?.c) === 1,
        '§33b(B) 余额回到 ¥' +
          `${amt33b}` +
          '、退款流水恰好 1 条（同 §33 的金额层不变量，' +
          '在本节同时充当「乐观锁没有把**正常路径**挡掉」的反证）',
        `balance=${bal33b?.balance} logs=${log33b?.c} sum=${log33b?.s}`,
      );
      assert(
        Number(bal33b?.version) === ver33bBefore + 1,
        '⭐⭐ §33b(B) `ab_balance.version` **恰好 +1** —— 这是「带 `version` 的条件 UPDATE 真的执行了」' +
          '的机械证据（缺陷 #81 收口）。若 `:v` 传丢成 `undefined`，SQL 会变成 `version = NULL`' +
          '**永不命中** → 正常退款也会抛 `40018`；反之若把 `WHERE` 里的 version 条件整段删掉，' +
          '本条仍会过而**并发缺陷回来了** —— 故它必须与注释里的真机验证条目**成对存在**',
        `version=${bal33b?.version} 期望=${ver33bBefore + 1}`,
      );

      // ---------------- (C) 无账户：fail-closed 40019 + 全量回滚 ----------------
      arm33b();
      const refundC = mkRefund33b('C');
      // 抹掉余额账户行（模拟数据异常：用过余额抵扣却查不到账户）
      writeDb('DELETE FROM ab_balance WHERE user_id = ?', [uid33b]);
      const resC33b = await call('POST', `/admin/finance/refunds/${refundC}/approve`, {
        token: adminToken,
        body: { remark: 'e2e §33b 无账户 fail-closed' },
      });
      const orderC33b = readDb('SELECT status FROM ab_order WHERE id = ?', [ord33b.id]);
      const refundC33b = readDb('SELECT status FROM ab_refund WHERE id = ?', [refundC]);
      const logC33b = readDb(
        `SELECT COUNT(*) AS c FROM ab_balance_log WHERE user_id = ? AND id > ?`,
        [uid33b, snap33b.maxLog],
      );

      assert(
        resC33b.body?.code === 40019,
        '⭐⭐ §33b(C) 用户**没有余额账户**时审批退款 → `40019 BALANCE_ACCOUNT_MISSING`（fail-closed）。' +
          '旧写法是 `logger.warn + return 0`（静默跳过）：钱没退、没有流水、**出参还说「余额已退回」**，' +
          '三处同时错且**事后对账无痕**（没有流水行可比对）。⚠️ 这条是「宁可让人看到一条明确的错误，' +
          '也不能让一笔退款看起来成功了」的取舍落地 —— 运营据此走 D11 兜底通道人工处理',
        `code=${resC33b.body?.code} message=${resC33b.body?.message}`,
      );
      assert(
        orderC33b?.status === 'refund_applying' && refundC33b?.status === 'applying',
        '⭐⭐ §33b(C) 抛错后**事务整体回滚**：订单仍停在 `refund_applying`、退款单仍停在 `applying`。' +
          '这一步比 `40019` 本身更重要 —— 若只抛错却把订单留成 `refunded`，就造出「订单说已退款、' +
          '钱一分没退、且再无入口可退」的**僵尸终态**（比静默跳过更难收拾：连重试都做不了）',
        `order=${orderC33b?.status} refund=${refundC33b?.status}`,
      );
      assert(
        Number(logC33b?.c) === 1,
        '§33b(C) 无账户这一次**一条流水都没写**（计数仍是 (B) 留下的 1 条）—— ' +
          '「钱没动」必须同时体现在**流水缺席**上；只看余额列会因为「本来就没账户行」而恒真',
        `logs=${logC33b?.c}`,
      );

      // ---- 还原 ----
      writeDb('DELETE FROM ab_refund WHERE id > ?', [snap33b.maxRefund]);
      writeDb('DELETE FROM ab_balance_log WHERE id > ?', [snap33b.maxLog]);
      writeDb(
        `UPDATE ab_order SET status = ?, pay_amount = ?, balance_used = ?, total_amount = ?, discount_amount = ?
         WHERE id = ?`,
        [
          ord33b.status,
          ord33b.pay_amount,
          ord33b.balance_used,
          ord33b.total_amount,
          ord33b.discount_amount,
          ord33b.id,
        ],
      );
      if (madeAccount33b) {
        writeDb('DELETE FROM ab_balance WHERE user_id = ?', [uid33b]);
      } else {
        // ⚠️ 这里**不能**写成 `UPDATE ab_balance SET … WHERE user_id = ?`：
        //    (C) 那一步把账户行**整行删掉**了（模拟数据异常），UPDATE 会命中 0 行、
        //    静默什么都不做；若本节与 §33 恰好选中**同一张订单的用户**（库里只有一张
        //    可作夹具的历史订单时必然如此），还原断言就会在重跑时随机红 ——
        //    「同一份夹具在两个小节之间互相留痕」是这类假红唯一的来源。
        //    故一律「先删回干净、再按快照整行写回（含 id 与 version）」，与行是否还在无关。
        writeDb('DELETE FROM ab_balance WHERE user_id = ?', [uid33b]);
        writeDb(
          `INSERT INTO ab_balance (id, user_id, balance, frozen, total_in, total_out, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
          [
            snap33b.balance.id,
            uid33b,
            snap33b.balance.balance,
            snap33b.balance.frozen,
            snap33b.balance.total_in,
            snap33b.balance.total_out,
            snap33b.balance.version,
          ],
        );
      }
      const back33b = readDb('SELECT balance, version FROM ab_balance WHERE user_id = ?', [uid33b]);
      assert(
        readDb('SELECT status FROM ab_order WHERE id = ?', [ord33b.id])?.status === ord33b.status &&
          (madeAccount33b
            ? back33b === null
            : back33b !== null &&
              String(back33b.balance) === String(snap33b.balance.balance) &&
              Number(back33b.version) === Number(snap33b.balance.version)) &&
          readDb('SELECT COUNT(*) AS c FROM ab_refund WHERE id > ?', [snap33b.maxRefund])?.c === 0,
        '§33b 夹具还原：订单状态 / 余额（含 `version`）/ 退款单 / 流水全部回到本节开始前 —— ' +
          '⚠️ **必须连 `version` 一起还原**：它是 (B) 用来证明乐观锁的观测量，只还原 balance 会让' +
          '「差值恰好 +1」在重跑时随机成立，把一条硬断言变成**抛硬币**（这类「观测残留」比数据残留更难发现）',
        `order=${readDb('SELECT status FROM ab_order WHERE id = ?', [ord33b.id])?.status} ` +
          `balance=${back33b?.balance} version=${back33b?.version} 原version=${snap33b.balance?.version}`,
      );
    }
  }

  // ==========================================================================
  // §35 M5-8 履约全链路（T7 出餐 / T8 发车 / T9 送达 —— 缺陷 #79 的「补实现」验收）
  //
  // ## 为什么必须有这一节（它不是「补几条断言」，而是补一个**盲区**）
  // #79 的形态是 `ab_order` 的 `cooked` / `delivering` / `delivered` **三个状态全仓
  // 零写入点**：订单支付后永远停在 `cut_off`，团长「确认取餐」永远返回零值（**且不报错**），
  // **佣金永不产生**，自动确认跑批每天把当天全部订单报成「履约异常」。
  // 而当时 **19 道门禁 + 969 条 e2e 全绿**。为什么一条都没红：
  //   · 没有任何门禁检查「状态机声明了哪些状态 ↔ 生产代码真的写过哪些状态」；
  //   · e2e 夹具**直接 `UPDATE ab_order SET status='delivered'`** 造数据
  //     （§29 的 4.4 计佣正是这么造的）→ 测试永远从链路**中间**开始，
  //     上游那次状态推进**有没有实现，它看不见**。
  // 故 #79 的处置意见里写了一条硬约束，本节即它的落地：
  //   ⭐ **凡是用「直插某状态」造数据的套件，都必须额外有一条走完整链路的用例。**
  // 本节就是那一条 —— 除了 D 步那一处「其余三家供应商已送达」的夹具
  // （那三家在种子里没有账号，只能这么摆；§20 G 步同一手法），
  // **订单的每一次状态变化都来自真实 HTTP 调用**：
  //   U6 下单 → mock 支付 → 截单补跑 → 配送单生成 → 供应商出餐确认（T7）
  //     → D63 已叫车（**刻意不联动**）→ D63 配送中（T8）→ D63 已送达（T9）
  //     → 4.4 自动确认（T11）→ 4.5 佣金入账
  //
  // ## 三个隔离设计（否则断言会被别的章节污染）
  //   ① **专用用户**：`ab_user` 直插 + `building_id` 指向目标楼（§28/§29 同款）；
  //   ② **专用团长**（同楼 · 正式 9%）—— §29 同款理由：借既有团长会让
  //      「余额正好 +¥4.64」退化成「至少 +¥4.64」，一条硬断言变成抛硬币；
  //   ③ **楼群按「当日没有会被截单/履约牵连的订单」挑选**（见 `base35` 的 SQL）。
  //      ⚠️ 隔离日对**上游链路**不可用：U6 只能给「明日」下单（`isOrderable`），
  //      故 U6→T9 的出餐日**只能是 TMR**；隔离只能落在「用户 / 团长 / 楼群」上。
  //      ⭐ 但 **4.4 自动确认那一步（T11）必须回到「今天及以前」**（2026-12-03 口径：
  //      `canLeaderConfirm` 要求 `mealDate <= today`，封「提前拿佣金」），
  //      故 T11 之前对**本单**做一次「时间锚前移」（`meal_date` → 隔离过去日 `D35X`），
  //      详见 H 段那段注释 —— 那是**改日期**，不是**推状态**，上游链路一个字没动。
  //
  // ## 本节钉死的八条不变量
  //   ① ⭐ **T7**：出餐确认 →（事务内）该加工场所下 `cut_off` 订单 → `cooked`
  //   ② ⭐ **T8**：配送单 `en_route` → 该楼群 `cooked` → `delivering`
  //   ③ ⭐ **T9**：配送单 `arrived` → `delivering` → `delivered` + `actual_at`
  //   ④ ⭐ `called` **不动订单**（货还在加工场所）—— 出参 `orderTransition=null` 且有 `note` 说明
  //   ⑤ ⭐ D63 四道闸门：`30017` 不存在 / `30016` 版本不符（附 `current`）/
  //      `30018` 回退与原地（附 `allowed`）/ 双主体 `10003`
  //   ⑥ ⭐ D61 每行附**订单状态分布**，且其份数之和 == 该行 `orderQuantity`（两个口径同源）
  //   ⑦ ⭐⭐ **下游这才可达**：4.4 把本单从「履约异常」名单里拿出来（#79 的可见症状
  //      正是「跑批每天报履约异常」）—— 这是「上游写点补齐了」的**因果证据**
  //   ⑧ ⭐⭐ **佣金真的产生**：`pending` → 入账 `settled`，团长余额与累计佣金同步增加
  // ==========================================================================
  {
    log('\n§35 M5-8 履约全链路（T7 出餐 / T8 发车 / T9 送达 · 缺陷 #79 补实现）');

    const SCH35 = '/admin/schedule';
    const P35 = `E2E35${stamp}`;
    const TMR35 = addDaysStr(bjToday(), 1);
    const AT35 = `${bjToday()} 02:00:00.000`;
    const QTY35 = 2;
    /** round2(25.80 × 2 × 9%) = 4.64 → 464 分 */
    const FEN35 = 464;

    // 挑一个**当日不会被别的章节牵连**的楼群：active + 有加工场所 + 当日没有
    // 会被截单或履约推进动到的订单（`refunded` / `cancelled` 这类终态不算牵连）。
    // ⚠️ 这不是「随手挑一个」—— 挑错的后果是「advanced 恰好等于 1」变成「通常等于 1」，
    //    而那种「多数时候绿」的断言在真出问题时**会假装通过**。
    const base35 = readDb(
      `SELECT a.id AS aid, a.building_group_id AS gid, a.set_meal_id AS smid,
              a.distribution_center_id AS dcid, b.id AS bid
         FROM ab_meal_assignment a
         JOIN ab_building b ON b.building_group_id = a.building_group_id
        WHERE a.meal_date = ? AND a.status = 'active' AND a.distribution_center_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM ab_set_meal_item i
                       WHERE i.set_meal_id = a.set_meal_id AND i.supplier_id = 1)
          AND NOT EXISTS (SELECT 1 FROM ab_order o
                           WHERE o.meal_date = a.meal_date
                             AND o.building_group_id = a.building_group_id
                             AND o.status IN ('pending_pay','paid','cut_off','cooked','delivering','delivered'))
        ORDER BY a.id LIMIT 1`,
      [TMR35],
    );
    assert(
      !!base35,
      '§35 前置：存在一个「当日 active · 有加工场所 · 当日没有会被截单/履约牵连的订单」的楼群（本节的隔离靶子）',
      `gid=${Number(base35?.gid)} dc=${Number(base35?.dcid)} bid=${Number(base35?.bid)}`,
    );

    if (base35) {
      const G35 = Number(base35.gid);
      const B35 = Number(base35.bid);
      const DC35 = Number(base35.dcid);

      // ---- 专用用户（买方）与专用团长（同楼）--------------------------------
      const buyCode35 = `${P35}b`;
      writeDb(
        'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
        [`mock_openid_${buyCode35}`, `${P35}履约用户`, AT35, AT35],
      );
      const buyId35 = Number(
        readDb('SELECT id FROM ab_user WHERE openid = ?', [`mock_openid_${buyCode35}`])?.id ?? 0,
      );
      writeDb('UPDATE ab_user SET building_id = ? WHERE id = ?', [B35, buyId35]);

      const ldCode35 = `${P35}l`;
      writeDb(
        'INSERT INTO ab_user (openid, nickname, gender, status, version, created_at, updated_at) VALUES (?, ?, 0, 1, 0, ?, ?)',
        [`mock_openid_${ldCode35}`, `${P35}履约团长`, AT35, AT35],
      );
      const ldUid35 = Number(
        readDb('SELECT id FROM ab_user WHERE openid = ?', [`mock_openid_${ldCode35}`])?.id ?? 0,
      );
      writeDb('UPDATE ab_user SET building_id = ? WHERE id = ?', [B35, ldUid35]);
      writeDb(
        'INSERT INTO ab_team_leader (user_id, building_id, phone, real_name, level, commission_rate, status, total_orders, total_commission, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0.00, 0, ?, ?)',
        [ldUid35, B35, '1380013****', `${P35}履约团长`, 'formal', '0.0900', AT35, AT35],
      );
      const L35 = Number(
        readDb('SELECT id FROM ab_team_leader WHERE user_id = ?', [ldUid35])?.id ?? 0,
      );
      // 团长余额账户：`creditCommissions` 在**没有账户行时只写流水、不动余额**
      // （见其 `if (account)` 分支）—— 少了这一行，「余额 +4.64」会**看着像通过**。
      writeDb(
        "INSERT INTO ab_balance (user_id, balance, frozen, total_in, total_out, version, created_at, updated_at) VALUES (?, '0.00', '0.00', '0.00', '0.00', 0, ?, ?)",
        [ldUid35, AT35, AT35],
      );

      const buyer35 = await userLogin(`dev:${buyCode35}`);
      assert(
        !!buyer35.token && buyId35 > 0 && L35 > 0,
        '§35 夹具：专用买方（楼 ' + B35 + ' · 楼群 ' + G35 + '）与专用团长（正式 9%）就位',
        `buyer=${buyId35} leader=${L35} uid=${ldUid35}`,
      );

      // ------------------------------------------------------ A. T1/T3 下单 + 支付
      const ord35 = await call('POST', '/orders', {
        token: buyer35.token,
        idem: `${P35}-create`,
        body: { mealDate: TMR35, quantity: QTY35, leaderCode: String(L35) },
      });
      const no35 = ord35.body?.data?.orderNo;
      const row35new = readDb(
        'SELECT id, status, team_leader_id, building_group_id, assignment_id, quantity, total_amount FROM ab_order WHERE order_no = ?',
        [no35],
      );
      assert(
        ord35.body?.code === 0 &&
          !!no35 &&
          row35new?.status === 'pending_pay' &&
          Number(row35new?.team_leader_id) === L35 &&
          Number(row35new?.building_group_id) === G35,
        '§35 起点 · U6 下单（真实接口）→ `pending_pay`，归属本节的专用团长与楼群',
        `orderNo=${no35} code=${ord35.body?.code} status=${row35new?.status} leader=${row35new?.team_leader_id}`,
      );
      const oid35 = Number(row35new?.id ?? 0);

      const pay35 = await call('POST', '/pay/mock/paid', { body: { orderNo: no35 } });
      const row35pay = await waitDb(
        'SELECT status FROM ab_order WHERE order_no = ?',
        [no35],
        (r) => r.status === 'paid',
      );
      assert(
        pay35.body?.code === 0 && row35pay?.status === 'paid',
        '§35 T3 · mock 支付回调落地 → `paid`（异步回调，故用 `waitDb` 等而非单次读库）',
        `code=${pay35.body?.code} status=${row35pay?.status}`,
      );

      // ------------------------------------------------------ B. 截单（4.2）
      const cut35 = await call('POST', `${SCH35}/cutoff/run`, {
        token: adminToken,
        body: { date: TMR35 },
      });
      const row35cut = readDb('SELECT status FROM ab_order WHERE order_no = ?', [no35]);
      assert(
        cut35.body?.code === 0 && row35cut?.status === 'cut_off',
        '§35 T4 · 截单补跑（同一执行口）→ 本单 `paid → cut_off`（**不可逆**，此后订单才可能被上游推进）',
        `code=${cut35.body?.code} status=${row35cut?.status}`,
      );

      // ------------------------------------------------------ C. 配送单生成（4.3）
      const dg35 = await call('POST', `${SCH35}/delivery-generate/run`, {
        token: adminToken,
        body: { date: TMR35 },
      });
      const drec35 = readDb(
        'SELECT id, status, version, total_quantity FROM ab_delivery_record WHERE meal_date = ? AND building_group_id = ?',
        [TMR35, G35],
      );
      assert(
        dg35.body?.code === 0 &&
          !!drec35 &&
          drec35.status === 'pending' &&
          Number(drec35.version) === 0,
        '§35 T5 · 配送单生成 → 本楼群 `pending` / `version=0`（**必须在出餐确认之前**：`generateByDate` 只扫 `cut_off` 订单定楼群，先出餐就会漏掉本楼群）',
        `code=${dg35.body?.code} id=${Number(drec35?.id)} status=${drec35?.status} v=${drec35?.version}`,
      );

      // ------------------------------------------------------ D. T7 出餐确认 → cooked
      const sup35 = await adminLogin('sanweiwu', 'supplier123');
      // 先触发**生产计划全量派生**（幂等）：其余三家在种子里没有账号，
      // 它们的分中心明细只能靠这条派生路径生成（§20 C 步同一手法）。
      await call('GET', `/admin/packing-tasks?date=${TMR35}`, { token: adminToken });
      const swRow35 = readDb(
        'SELECT item_id AS did FROM ab_supplier_item_center_daily WHERE produce_date = ? AND distribution_center_id = ? AND supplier_id = 1 AND plan_quantity > 0 ORDER BY id LIMIT 1',
        [TMR35, DC35],
      );
      assert(
        !!swRow35 && !!sup35.token,
        '§35 前置：三味屋在目标加工场所当日有生产计划行（否则「确认」这一步无从谈起）',
        `dish=${Number(swRow35?.did)} dc=${DC35} sup=${!!sup35.token}`,
      );

      if (swRow35) {
        // 夹具：其余三家「已送达」。**只摆「上游已完成」这个前提**，
        // 不碰任何订单状态 —— 订单的推进必须由下一行的接口调用**因果地**产生。
        const others35 = writeDb(
          "UPDATE ab_supplier_item_center_daily SET status = 'confirmed', actual_quantity = plan_quantity, confirmed_at = datetime('now') WHERE produce_date = ? AND distribution_center_id = ? AND supplier_id <> 1",
          [TMR35, DC35],
        );
        const row35pre = readDb('SELECT status FROM ab_order WHERE order_no = ?', [no35]);
        assert(
          row35pre?.status === 'cut_off',
          '⭐ §35 **因果对照前置**：其余三家已送达（夹具）+ 三味屋**尚未确认** → 订单仍停在 `cut_off`。' +
            '不先证这一步，后面「调用后变 cooked」就无法排除「它早就被别的东西改过」',
          `others=${others35} status=${row35pre?.status}`,
        );

        const cf35 = await call('POST', '/supplier/meal/cook-confirm', {
          token: sup35.token,
          body: {
            date: TMR35,
            items: [{ itemId: Number(swRow35.did), distributionCenterId: DC35 }],
          },
        });
        const adv35 = cf35.body?.data?.orderAdvance;
        const row35cook = readDb('SELECT status, version FROM ab_order WHERE order_no = ?', [no35]);
        assert(
          cf35.body?.code === 0 && (adv35?.cooked ?? 0) >= 1,
          '⭐⭐ §35 **T7**：供应商出餐确认（真实接口）→ 该加工场所下的 `cut_off` 订单被推进为 `cooked`。' +
            '出参把这件事**明说**在 `orderAdvance` 里 —— #79 之所以能隐身，正是因为这条副作用**过去完全不存在、也不出现在任何出参里**',
          `code=${cf35.body?.code} cooked=${adv35?.cooked} readyCenters=${JSON.stringify(adv35?.readyCenters ?? [])} stillCutOff=${adv35?.stillCutOff}`,
        );
        assert(
          row35cook?.status === 'cooked',
          '⭐⭐ §35 T7 落库：本单 `cut_off → cooked`（**这是 #79 修复的核心证据** —— 此前该状态全仓零写入点，订单会永远停在 `cut_off`）',
          `status=${row35cook?.status} v=${row35cook?.version}`,
        );
        const cookLog35 = readDb(
          "SELECT COUNT(*) AS c FROM ab_operation_log WHERE module = 'order' AND action = '出餐推进' AND target_id = ?",
          [String(oid35)],
        );
        assert(
          Number(cookLog35?.c ?? 0) === 1,
          '§35 T7 留痕：状态机 §2.1.5「每次迁移落 `ab_operation_log`」在**事务内**也必须成立（全局拦截器在事务里不生效，故是显式写入）',
          `log=${Number(cookLog35?.c)}`,
        );

        // ------------------------------------------------ E. D61 履约可见性（新增字段）
        const list35a = await call('GET', `/admin/deliveries?date=${TMR35}`, { token: adminToken });
        const row35a = (list35a.body?.data?.list ?? []).find(
          (r) => Number(r.buildingGroupId) === G35,
        );
        const bd35 = row35a?.orderStatusBreakdown ?? [];
        assert(
          list35a.body?.code === 0 &&
            !!row35a &&
            bd35.length > 0 &&
            bd35.some((b) => b.status === 'cooked') &&
            bd35.reduce((s, b) => s + Number(b.quantity), 0) === Number(row35a?.orderQuantity),
          '⭐ §35 D61 每行附**当日订单状态分布**（M5-8 新增的履约可见性），且其份数之和 == 该行 `orderQuantity` —— ' +
            '两个口径若各写一遍 SQL，就会出现「份数对得上、分布加起来对不上」的**自相矛盾出参**（D61 份数口径的教训）',
          `bd=${JSON.stringify(bd35.map((b) => `${b.status}:${b.orderCount}/${b.quantity}`))} orderQty=${row35a?.orderQuantity}`,
        );

        // ------------------------------------------------------ F. D63 T8 / T9
        const cal35 = await call('PATCH', `/admin/deliveries/${row35a.id}/status`, {
          token: adminToken,
          body: { to: 'called', version: 0, note: 'e2e 已叫车' },
        });
        const row35cal = readDb('SELECT status FROM ab_order WHERE order_no = ?', [no35]);
        assert(
          cal35.body?.code === 0 &&
            cal35.body?.data?.to === 'called' &&
            cal35.body?.data?.orderTransition === null &&
            row35cal?.status === 'cooked',
          '⭐⭐ §35 「已叫车」**刻意不动订单**：运力安排了但货还在加工场所 —— 订单要到「配送中」才该动。' +
            '出参 `orderTransition=null` 且 `note` 写明「这不是漏了联动」，避免运营把它读成 bug',
          `code=${cal35.body?.code} to=${cal35.body?.data?.to} order=${row35cal?.status}`,
        );

        // ⭐ 跳级必须在**最危险的那个位置**上验：`called` 时直接跳 `arrived`，
        //    正是「跳过 T8」的那一步（订单还在 `cooked`，而 T9 只改 `delivering` ⇒ 一单不动、不报错）。
        const jump35 = await call('PATCH', `/admin/deliveries/${row35a.id}/status`, {
          token: adminToken,
          body: { to: 'arrived', version: 1, note: 'e2e 试图跳级' },
        });
        assert(
          jump35.body?.code === 30018 &&
            JSON.stringify(jump35.body?.data?.allowed) === JSON.stringify(['en_route']),
          '⭐⭐ §35 D63 闸门 ③ **跳级**（called → arrived）→ `30018`，且 `allowed` **恰好只有紧邻下一态**（`["en_route"]`）' +
            '—— 这一步若放行，T8 被跳过 ⇒ 订单还在 `cooked` 而 T9 只条件更新 `delivering` ⇒ **一单都不动且不报错**（正是 #79 的形状，不能在刚补好它的同一批里重开）',
          `code=${jump35.body?.code} allowed=${JSON.stringify(jump35.body?.data?.allowed)}`,
        );
        assert(
          typeof jump35.body?.message === 'string' &&
            jump35.body.message !== '' &&
            jump35.body.message !== '业务异常',
          '错误码 30018 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(jump35.body?.message)}`,
        );

        const env35 = await call('PATCH', `/admin/deliveries/${row35a.id}/status`, {
          token: adminToken,
          body: { to: 'en_route', version: 1, note: 'e2e 货拉拉发出' },
        });
        const t35env = env35.body?.data?.orderTransition;
        const row35env = readDb('SELECT status FROM ab_order WHERE order_no = ?', [no35]);
        assert(
          env35.body?.code === 0 &&
            t35env?.from === 'cooked' &&
            t35env?.to === 'delivering' &&
            t35env?.advanced === 1 &&
            row35env?.status === 'delivering',
          '⭐⭐ §35 **T8**：配送单 `en_route`（货拉拉发出）→ 该楼群 `cooked → delivering`。' +
            '出参把「配送单推进」与「订单跟没跟上」放在**同一个响应**里 —— 分成两个接口就会出现「车开走了、系统里的订单原地不动，两边都不报错」',
          `code=${env35.body?.code} advanced=${t35env?.advanced} from=${t35env?.from}→${t35env?.to} order=${row35env?.status}`,
        );

        // ⚠️ 版本号**不写死**：`version` 在**每一次**订单更新上都会 +1（支付 / 截单 / 出餐 / 发车 …），
        //    写死一个数就等于把「上游一共改过几次」也变成了断言的一部分 —— 那种断言
        //    会在无关改动里红，而真出问题时不红。故此处取**差值**。
        const v35pre = Number(
          readDb('SELECT version FROM ab_order WHERE order_no = ?', [no35])?.version ?? -1,
        );
        const arr35 = await call('PATCH', `/admin/deliveries/${row35a.id}/status`, {
          token: adminToken,
          body: { to: 'arrived', version: 2, note: 'e2e 送达楼下' },
        });
        const t35arr = arr35.body?.data?.orderTransition;
        const row35arr = readDb('SELECT status, version FROM ab_order WHERE order_no = ?', [no35]);
        const drec35b = readDb('SELECT status, actual_at FROM ab_delivery_record WHERE id = ?', [
          row35a.id,
        ]);
        assert(
          arr35.body?.code === 0 &&
            t35arr?.from === 'delivering' &&
            t35arr?.to === 'delivered' &&
            t35arr?.advanced === 1 &&
            row35arr?.status === 'delivered' &&
            !!arr35.body?.data?.actualAt &&
            !!drec35b?.actual_at,
          '⭐⭐ §35 **T9**：配送单 `arrived`（送达楼下）→ `delivering → delivered`，并写 `ab_delivery_record.actual_at`。' +
            '`delivered` 一到，下游两条路**这才可达**：T10 团长一键分发 / T11 14:00 自动确认兜底 —— 而佣金正是在那两处产生',
          `code=${arr35.body?.code} advanced=${t35arr?.advanced} order=${row35arr?.status} actualAt=${arr35.body?.data?.actualAt}`,
        );
        assert(
          row35arr?.version === v35pre + 1,
          '§35 这次订单迁移把 `version` **恰好 +1**（取差值而非写死绝对值：`version` 每次订单更新都加，写死会把「上游改过几次」也变成断言）',
          `before=${v35pre} after=${row35arr?.version}`,
        );

        // ------------------------------------------------ G. 闸门（四道 + 双主体）
        const back35 = await call('PATCH', `/admin/deliveries/${row35a.id}/status`, {
          token: adminToken,
          body: { to: 'called', version: 3 },
        });
        assert(
          back35.body?.code === 30018 &&
            Array.isArray(back35.body?.data?.allowed) &&
            back35.body.data.allowed.length === 0,
          '⭐ §35 D63 闸门 ③ **回退**（arrived → called）→ `30018`，且 `allowed=[]` 明确回答「已是终态、无处可去」—— 履约流在物理世界不可逆，接口也不该允许回退',
          `code=${back35.body?.code} allowed=${JSON.stringify(back35.body?.data?.allowed)}`,
        );
        assert(
          typeof back35.body?.message === 'string' &&
            back35.body.message !== '' &&
            back35.body.message !== '业务异常',
          '错误码 30018 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(back35.body?.message)}`,
        );
        const same35 = await call('PATCH', `/admin/deliveries/${row35a.id}/status`, {
          token: adminToken,
          body: { to: 'arrived', version: 3 },
        });
        assert(
          same35.body?.code === 30018,
          '⭐ §35 D63 闸门 ③ **原地**（arrived → arrived）→ `30018`（已终态 ⇒ `allowed=[]`）—— 否则重复点击会一路刷出假的操作日志',
          `code=${same35.body?.code}`,
        );
        assert(
          typeof same35.body?.message === 'string' &&
            same35.body.message !== '' &&
            same35.body.message !== '业务异常',
          '错误码 30018 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(same35.body?.message)}`,
        );
        const stale35 = await call('PATCH', `/admin/deliveries/${row35a.id}/status`, {
          token: adminToken,
          body: { to: 'arrived', version: 1 },
        });
        assert(
          stale35.body?.code === 30016 && stale35.body?.data?.current?.version !== undefined,
          '⭐ §35 D63 闸门 ② **版本不符** → `30016` 且附 `current`（两位运营先后推同一张单时，后写者若用旧快照会把前者一起覆盖，且双方都不报错）',
          `code=${stale35.body?.code} current=${JSON.stringify(stale35.body?.data?.current)}`,
        );
        assert(
          typeof stale35.body?.message === 'string' &&
            stale35.body.message !== '' &&
            stale35.body.message !== '业务异常',
          '错误码 30016 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(stale35.body?.message)}`,
        );
        const missing35 = await call('PATCH', '/admin/deliveries/99999999/status', {
          token: adminToken,
          body: { to: 'called', version: 0 },
        });
        assert(
          missing35.body?.code === 30017,
          '⭐ §35 D63 闸门 ① **不存在** → `30017`（不静默成功 —— 静默成功会让运营以为已经推进了）',
          `code=${missing35.body?.code}`,
        );
        assert(
          typeof missing35.body?.message === 'string' &&
            missing35.body.message !== '' &&
            missing35.body.message !== '业务异常',
          '错误码 30017 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(missing35.body?.message)}`,
        );
        const mini35 = await call('PATCH', `/admin/deliveries/${row35a.id}/status`, {
          token: buyer35.token,
          body: { to: 'called', version: 3 },
        });
        assert(
          mini35.body?.code === 10003,
          '§35 双主体隔离：小程序 token 打 `/admin/deliveries/:id/status` → `10003`（与 D61/D62 同一依据；配送推进是运营动作，不开放给 C 端）',
          `code=${mini35.body?.code}`,
        );
        assert(
          typeof mini35.body?.message === 'string' &&
            mini35.body.message !== '' &&
            mini35.body.message !== '业务异常',
          '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
          `message=${JSON.stringify(mini35.body?.message)}`,
        );

        // ------------------------------------------------ H. 下游可达性 + 佣金
        /**
         * ⚠️⚠️ **夹具「时间锚前移」—— 只改这一张单的 `meal_date`，不是状态推进**
         *
         * `canLeaderConfirm`（`order/leader-confirm-gate.ts`）自 **2026-12-03** 起要求
         * `CONFIRMABLE_FROM_STATUSES.includes(status) && mealDate <= today`
         * ——「提前拿佣金」的风险靠这一条封住（`autoConfirmByDate` 的方法头同款说明）。
         * 而 U6 下单**只能给明日**（`isOrderable`）⇒「明日出餐」与「只认今天及以前」
         * **结构上不能同时成立**：`auto-confirm/run { date: TMR35 }` 恒返回 `confirmed=0`
         * （实测日志 `自动确认 date=<明日> 确认 0 单`）。
         *
         * ⛔ **不要**为了让本节变绿去放宽 `canLeaderConfirm` —— 那是用户口径，
         *    它封的正是本节要验的那条兜底链的前提。
         *
         * 解法：**整条履约链路（U6 下单 / T3 支付 / T4 截单 / T5 配送单生成 / T7 出餐 /
         * T8 发车 / T9 送达）全部跑在 `TMR35` 的真实日期上**（这条链路的真实性是本节
         * 的全部意义，一个字都不要动），到这里把**这一张单**的 `meal_date` 前移到一个
         * **隔离的过去日**，让 4.4 可达。
         *
         * ⭐ 为什么用**隔离过去日**而不是 `bjToday()`：
         *   `autoConfirmByDate(date)` 是按 `meal_date` **全表扫**的。用「今天」会把别的章节
         *   今天下的单一并扫成 `completed` 并计佣 ⇒「本单被判为异常 / 佣金恰好 ¥4.64」
         *   这类断言退化成「通常成立」，还会污染 §36–§40 与 §34 的观察面。
         *   用隔离日（`today − 211`，避开 §18–§32 已占用的
         *   1/10/60/90/130/190/200/205/208/209/210/212→218/365）则**只扫到本单**。
         */
        const D35X = addDaysStr(bjToday(), -211);
        writeDb('UPDATE ab_order SET meal_date = ? WHERE id = ?', [D35X, oid35]);

        const conf35 = await call('POST', `${SCH35}/auto-confirm/run`, {
          token: adminToken,
          body: { date: D35X },
        });
        const c35 = conf35.body?.data?.result;
        const row35done = readDb(
          'SELECT status, completed_at, meal_date FROM ab_order WHERE order_no = ?',
          [no35],
        );
        assert(
          conf35.body?.code === 0 &&
            (c35?.confirmedCount ?? 0) >= 1 &&
            row35done?.status === 'completed',
          '⭐⭐ §35 **下游这才可达**（T11 · 4.4）：自动确认兜底把本单 `delivered → completed`。' +
            '在此之前 `delivered` 零写入点 ⇒ 这条兜底**每天扫到 0 单**，而它看起来像「今天没单」。' +
            '⚠️ 兜底只认 `mealDate <= 今天`（2026-12-03 口径，封「提前拿佣金」）—— 本节前面整条链路跑在明日，' +
            '故此处把**本单** `meal_date` 前移到隔离过去日（见上方注释），否则这条断言恒红且原因在**判据结构**里、不在代码里',
          `code=${conf35.body?.code} date=${D35X} confirmed=${c35?.confirmedCount} order=${row35done?.status}`,
        );
        assert(
          !(c35?.notDelivered?.orderNos ?? []).includes(no35),
          '⭐⭐ §35 本单**不在「履约异常」名单里** —— #79 的可见症状正是「自动确认跑批每天把当天全部订单报成履约异常」（订单永远停在 `cut_off`、两条兜底链全不可达）。' +
            '这条断言与上一条互为因果：只说「确认了 1 单」不够，必须同时证明**它不再被判为异常**',
          `notDelivered=${c35?.notDelivered?.count} 名单里有没有本单=${(c35?.notDelivered?.orderNos ?? []).includes(no35)}`,
        );

        const cm35 = readDb(
          'SELECT status, amount, rate, quantity, type, team_leader_id, meal_date FROM ab_commission WHERE order_no = ?',
          [no35],
        );
        assert(
          !!cm35 &&
            cm35.status === 'pending' &&
            Number(cm35.amount) === FEN35 / 100 &&
            Number(cm35.rate) === 0.09 &&
            Number(cm35.quantity) === QTY35 &&
            Number(cm35.team_leader_id) === L35,
          `⭐⭐ §35 **佣金真的产生了**（#79 的核心症状：佣金永不产生 —— \`accrueForOrders\` 的两个调用点此前都在不可达分支里）。` +
            `两段式：此处只写 \`pending\`、**不动余额**（事实与钱分开记，否则「补入账」会把单数重复加上）`,
          `status=${cm35?.status} amount=${cm35?.amount} expected=${(FEN35 / 100).toFixed(2)} rate=${cm35?.rate} qty=${cm35?.quantity}`,
        );

        const settle35 = await call('POST', `${SCH35}/commission-settle/run`, {
          token: adminToken,
          // ⚠️ `settlePending(date)` 是按 `ab_commission.meal_date` 过滤的
          //    （`commission.service.ts` 的 `if (date) where.mealDate = date`），
          //    而本单的 `meal_date` 已前移到 `D35X` ⇒ 这里必须跟着改，否则扫不到、`settled=0`。
          body: { date: D35X },
        });
        const s35 = settle35.body?.data?.result;
        const cm35b = readDb('SELECT status, settled_at FROM ab_commission WHERE order_no = ?', [
          no35,
        ]);
        const bal35 = readDb('SELECT balance, total_in FROM ab_balance WHERE user_id = ?', [
          ldUid35,
        ]);
        const ld35 = readDb(
          'SELECT total_orders, total_commission FROM ab_team_leader WHERE id = ?',
          [L35],
        );
        assert(
          settle35.body?.code === 0 &&
            (s35?.settled ?? 0) >= 1 &&
            cm35b?.status === 'settled' &&
            !!cm35b?.settled_at &&
            Number(bal35?.balance) === FEN35 / 100 &&
            Number(ld35?.total_commission) === FEN35 / 100 &&
            Number(ld35?.total_orders) === QTY35,
          '⭐⭐ §35 **一条真实链路走完，钱才真的到账**（4.5）：`pending → settled` + 团长余额 +¥4.64 + 累计佣金 ¥4.64 + 累计份数 2。' +
            '这是全节唯一的「钱」断言 —— 它之所以成立，是因为前面每一步（T7/T8/T9/T11）都真的发生了；任何一处缺失，这里都会是 ¥0.00',
          `settled=${s35?.settled} 佣金=${cm35b?.status} 余额=${bal35?.balance} 累计佣金=${ld35?.total_commission} 累计份数=${ld35?.total_orders}`,
        );

        const chain35 = readRows(
          "SELECT action FROM ab_operation_log WHERE module = 'order' AND target_id = ? ORDER BY id",
          [String(oid35)],
        );
        assert(
          ['出餐推进', '发车推进', '送达推进', '自动确认收货'].every((a) =>
            chain35.some((r) => r.action === a),
          ),
          '⭐ §35 全链路**四次订单迁移各自留痕**（出餐推进 / 发车推进 / 送达推进 / 自动确认收货）—— 状态机 §2.1.5 在真实链路上逐条成立，而不只是在单点断言里成立',
          `logs=${JSON.stringify(chain35.map((r) => r.action))}`,
        );
      }
    }
  }

  // ==========================================================================
  // §36 M5-12 三处时刻**黑盒机械对账**（`GET /admin/schedule` ↔ `GET /admin/system/configs`）
  //
  // ## 补的是哪一件挂账
  // 「三处时刻」（开团 `T-1 14:00` / 截单 `24:00` / 配送单生成 `00:30`）此前只有
  // **结构性派生**兜住 —— cron 与下单窗口锚点都是 `DEFAULT_TIMELINE` 的派生值，
  // 配置是它的覆写，**结构上不可能漂移**。但**没有任何断言问过**：
  // 「两个接口各自说出来的那套时刻，能不能互相推出来」。
  // §22 已经做过**点检**（改截单 → 看 schedule 跟着变、`24:00` 往返、跨键矛盾）；
  // 本节补的是**全量 + 双向**。
  //
  // ## 双向判据（本节的核心，两者缺一不可）
  //   正向：`configs` 里写进去的值 → `schedule` 里**对应任务**的 `effectiveAt` 必须等于它
  //         （少了这条 = 配置没接上，即 #49 的原形）
  //   反向：`schedule` 里**偏离出厂值**的任务，必须**恰好**能由「被覆写的配置键」解释
  //         （少了这条 = 有第二个写入点偷偷改了时刻 —— 那才是漂移的真形态：
  //          同一时刻两处各写一遍，两边都不报错）
  //
  // ## 为什么必须黑盒
  // 只读源码做静态比对（`DEFAULT_TIMELINE` vs `TASK_SCHEDULES`）证明不了**运行时真的接上了**：
  // 「配置没被读」「缓存没失效」「热重载没跑」这三种失败**静态全是绿的**。
  // 故本节只发 HTTP，两个接口的出参就是全部证据。
  //
  // ⚠️ 本节**必须排在 §34 之前**：§34 会停掉主线实例、另起一台开启限流的服务，
  //    是整套脚本的最后一节（见其节头）。
  // ⚠️ 本节末**必须复原并断言复原**：后面的节与下一次重跑都跑在「出厂时刻」下。
  // ==========================================================================
  {
    log('\n§36 M5-12 三处时刻黑盒机械对账（schedule ↔ configs 双向互推）');

    /**
     * ⭐ **出厂口径**（业务规范值）—— 刻意在测试里**写死一份**，不去 import 服务端常量。
     *
     * 测试的「期望值」本身就是规范；从实现里读期望值 = 用实现证明实现
     * （`DEFAULT_TIMELINE` 改了、测试跟着改，那条断言就永远绿）。
     * 权威来源：《订单状态机与全链路流转 v1.0》§1.2 关键锚点。
     */
    const FACTORY = {
      'meal-publish': '14:00',
      cutoff: '24:00',
      'delivery-generate': '00:30',
      'auto-confirm': '14:00',
      'commission-settle': '02:00',
      'supplier-share': '02:10',
      reconciliation: '04:00',
      'leader-expire': '03:00',
      // 2026-11-18 新增第 10 个任务：固定 10:00，不可配（与出餐日无关）
      'trainee-warn': '10:00',
    };

    /**
     * ⭐ **高频任务**表（任务名 → 出厂 cron）—— **刻意不进 `FACTORY`**
     *
     * `FACTORY` 的语义是「**每天某个时刻**」，它的值会被 `cronOf()` 翻译成 `0 m h * * *`。
     * 而分钟级节奏（支付查单 `pay-reconcile` 每 30 分钟；提现转账查单
     * `withdraw-transfer-reconcile` 每 30 分钟、错开到 :15/:45）：
     * 把「每 30 分钟」硬塞进一张 `HH:mm` 表有两条歧路：写一个假时刻（如 `'00:30'` ⇒ 断言恒真、
     * 覆盖归零），或者让 `cronOf()` 去 split 一个分钟位并非数字的串 ⇒ `NaN` 分钟（断言恒假）。
     * ⇒ 单列本表；它们的 `effectiveAt` 恒为 `null`，正是服务端 `timelineKey: null` 的直接兑现。
     */
    const HIGH_FREQ = {
      'pay-reconcile': '0 */30 * * * *',
      'withdraw-transfer-reconcile': '0 15,45 * * * *',
    };
    /** 时刻表**应有**的行数 = 每日型 9 + 高频 2 */
    const TASK_COUNT = Object.keys(FACTORY).length + Object.keys(HIGH_FREQ).length;
    /** 出厂口径的 `effectiveAt`（高频任务为 `null` —— 它不对应任何业务时刻，故不是「偏离」） */
    // `timelineKey: null` 的任务（两个高频任务 + trainee-warn 固定 10:00）
    // 在时刻表里 `effectiveAt` 恒为 null；FACTORY 里仍保留 10:00 供 factoryCronOf 派生 cron。
    const NO_TIMELINE_TASKS = new Set([...Object.keys(HIGH_FREQ), 'trainee-warn']);
    const factoryAtOf = (task) => (NO_TIMELINE_TASKS.has(task) ? null : FACTORY[task]);
    /**
     * 出厂口径的 cron。
     *
     * ⚠️ 未知任务**直接抛错**而不是返回 `undefined`：`cronOf(undefined)` 会在
     *    `undefined.split(':')` 处抛一个与本节毫无关系的 TypeError（2026-11-01 实测，
     *    整节因此**一条断言都没跑**，症状是「日志里只有一行崩溃栈」）。
     *    新任务出现时必须点名到「请同步本节出厂口径」，否则下一个人还得再查一遍。
     */
    const factoryCronOf = (task) => {
      if (HIGH_FREQ[task]) return HIGH_FREQ[task];
      const at = FACTORY[task];
      if (!at) {
        throw new Error(
          `时刻表出现未知任务 "${task}"：请同步 §36 的 FACTORY / HIGH_FREQ 出厂口径（测试的期望值就是规范）`,
        );
      }
      return cronOf(at);
    };

    /**
     * ⭐ **配置键 → 任务名** 的期望映射（本节的核心声明）
     *
     * `set_meal.delivery_arrival_time` 一栏刻意是 `null`：**送达时刻不驱动任何跑批** ——
     * 它是业务时刻（`arrivalAtOf()` 用它判「算不算已送达」、写配送单 `expected_at`），
     * 不是调度时刻。写成显式 `null` 而不是把它漏掉，是为了让
     * 「配置改了 5 项、时刻表只动了 4 项」这件事**有一个解释**，
     * 而不是看起来像漏了一个（那个疑问每次都会有人提，答案应该写在断言里）。
     */
    const TIMELINE_TASKS = [
      { configKey: 'set_meal.publish_time', task: 'meal-publish' },
      { configKey: 'set_meal.cutoff_time', task: 'cutoff' },
      { configKey: 'set_meal.delivery_arrival_time', task: null },
      { configKey: 'commission.auto_confirm_time', task: 'auto-confirm' },
      { configKey: 'commission.settle_hour', task: 'commission-settle' },
    ];

    /** 「不可配」的任务时刻（纯内部跑批节奏）—— 用于反证：**可配 ≠ 全部可配** */
    const FIXED_TASKS = [
      'delivery-generate',
      'supplier-share',
      'reconciliation',
      'leader-expire',
      'trainee-warn',
    ];

    /**
     * 送达的**出厂值**（`11:30`）—— 它是**业务时刻**，不在 `FACTORY`（那张表按**任务**索引），
     * 故单独一个常量，供「写回出厂配置」的两处（A 归一 / E 复原）共用，
     * 避免把 `'11:30'` 这个字面量在两处各写一遍（写两遍必然有一天只改一处）。
     */
    const FACTORY_ARRIVAL = '11:30';
    /** 配置键 → 写回时的**出厂值**（唯一映射处：`null` 任务走 `FACTORY_ARRIVAL`） */
    const factoryValueOf = (t) => (t.task === null ? FACTORY_ARRIVAL : FACTORY[t.task]);

    /**
     * 由 `HH:mm` 派生 cron —— 与实现**无关的独立算法**（`24:00` 折算为 `0` 点）。
     *
     * ⚠️ 这不算「复刻服务端规则」：断言必须自己算出期望值，否则就是拿服务端输出
     *    去证明服务端输出。规则本身来自 cron 语义（cron 没有「24 点」）。
     */
    const cronOf = (hhmm) => {
      const [h, m] = hhmm.split(':').map(Number);
      return `0 ${m} ${h === 24 ? 0 : h} * * *`;
    };

    const readSchedule = async () => {
      const r = await call('GET', '/admin/schedule', { token: adminToken });
      const list = r.body?.data?.list ?? [];
      return { r, list, byTask: Object.fromEntries(list.map((t) => [t.task, t])) };
    };
    const readTimelineCfg = async () => {
      const r = await call('GET', '/admin/system/configs', { token: adminToken });
      const items = (r.body?.data?.groups ?? []).flatMap((g) => g.items ?? []);
      return { r, byKey: Object.fromEntries(items.map((i) => [i.key, i])) };
    };
    const putCfg = (items) =>
      call('PUT', '/admin/system/configs', { token: adminToken, body: { items } });

    // ---------------------------------------------------------- A. 归一：先把自己置于已知起点
    // ⚠️ 本节要可**反复跑**：上一次重跑留下的覆写会让下面每条都对不上，故先写回出厂值。
    const norm = await putCfg(
      TIMELINE_TASKS.map((t) => ({ key: t.configKey, value: factoryValueOf(t) })),
    );
    const s0 = await readSchedule();
    assert(
      norm.body?.code === 0 &&
        s0.list.length === TASK_COUNT &&
        s0.list.every(
          (t) =>
            t.registeredCron !== null &&
            t.registeredCron === t.cron &&
            t.effectiveAt === factoryAtOf(t.task),
        ),
      '§36(A) 起点归一：5 个可配时刻写回出厂值后，**11 个任务（9 每日型 + 2 高频）全部处于出厂口径且全部已注册**（`registeredCron === cron` 即「无配置覆写」· `effectiveAt` 逐任务等于出厂值；高频任务的 `effectiveAt` 恒为 `null`），归一本身也是断言的一部分，否则本节不可反复跑',
      `code=${norm.body?.code} rows=${s0.list.length} 未注册=${s0.list.filter((t) => !t.registeredCron).length} 偏离=${
        s0.list
          .filter((t) => t.effectiveAt !== factoryAtOf(t.task))
          .map((t) => `${t.task}:${t.effectiveAt}`)
          .join(',') || '无'
      }`,
    );

    // ---------------------------------------------------------- B. 全量覆写（5 项，含 1 项不驱动 cron）
    const APPLIED = {
      'set_meal.publish_time': '13:45',
      'set_meal.cutoff_time': '23:30',
      'set_meal.delivery_arrival_time': '12:15',
      'commission.auto_confirm_time': '15:30',
      'commission.settle_hour': '03:20',
    };
    const w = await putCfg(Object.entries(APPLIED).map(([key, value]) => ({ key, value })));
    const c1 = await readTimelineCfg();
    const s1 = await readSchedule();

    // 正向第一跳：写进去 = 读出来（配置侧自身可往返）
    const cfgMismatch = Object.entries(APPLIED).filter(([k, v]) => c1.byKey[k]?.value !== v);
    assert(
      w.body?.code === 0 && cfgMismatch.length === 0,
      '⭐ §36(B·正向①) 5 项时刻一次批量写入 → D57 **逐键原样读回**（一个接口写、另一个接口读，中间隔着缓存刷新与时间轴重建）',
      `code=${w.body?.code} 回读不符=${cfgMismatch.map(([k]) => k).join(',') || '无'}`,
    );

    // 正向第二跳：配置值 → 时刻表的「生效时刻」与「实际注册 cron」**同时**跟着走
    const fwdBad = TIMELINE_TASKS.filter((t) => t.task)
      .map((t) => {
        const row = s1.byTask[t.task];
        return {
          task: t.task,
          effectiveAt: row?.effectiveAt,
          cron: row?.registeredCron,
          ok:
            row?.effectiveAt === APPLIED[t.configKey] &&
            row?.registeredCron === cronOf(APPLIED[t.configKey]),
        };
      })
      .filter((x) => !x.ok);
    assert(
      fwdBad.length === 0,
      '⭐⭐ §36(B·正向②) 配置值 → 时刻表**两跳同时成立**：`effectiveAt` 等于写入值，且 `registeredCron` 等于**由写入值派生的 cron**（`23:30`→`0 30 23 * * *`、`03:20`→`0 20 3 * * *`）。这一条把「配置真的驱动了跑批」与「只驱动了页面显示」区分开 —— 后者是 #49 的形态：配置页写着新时刻、跑批还在老时刻跑，两边都不报错',
      `不符=${fwdBad.map((x) => `${x.task}(eff=${x.effectiveAt} cron=${x.cron})`).join(' ') || '无'}`,
    );

    // 正向第三跳：不驱动 cron 的那一项，**在时刻表上不留任何一行**（显式 null 的兑现）
    const arrivalBleed = s1.list.filter(
      (t) => t.effectiveAt === APPLIED['set_meal.delivery_arrival_time'],
    );
    assert(
      arrivalBleed.length === 0,
      '⭐ §36(B·正向③) 送达时刻（改到 `12:15`）在时刻表上**不留任何一行** —— 映射表里它是 `null` 是**刻意的**：送达是业务时刻（判定「算不算已送达」、写配送单 `expected_at`），不是调度时刻。把它显式标成 `null` 而不是漏掉，是为了让「配了 5 项、只动了 4 项」有一个写在断言里的解释',
      `命中行=${arrivalBleed.map((t) => `${t.task}:${t.effectiveAt}`).join(',') || '无'}`,
    );

    // 反向：偏离出厂值的任务集合，必须**恰好**等于「被覆写的配置键所对应的任务」
    const drifted = s1.list
      .filter((t) => t.effectiveAt !== factoryAtOf(t.task))
      .map((t) => t.task)
      .sort();
    const expectDrifted = TIMELINE_TASKS.filter((t) => t.task)
      .map((t) => t.task)
      .sort();
    assert(
      JSON.stringify(drifted) === JSON.stringify(expectDrifted),
      '⭐⭐ §36(B·反向) 时刻表里**偏离出厂值**的任务集合，与「被覆写的配置键所对应的任务」**恰好相等** —— 没有任何时刻**凭空变过**。少了某个 = 配置没接上；多出某个 = 存在**第二个写入点**（同一时刻两处各写一遍，两边都不报错 —— 这才是漂移的真形态，也是本节唯一能抓住它的地方）',
      `偏离=${drifted.join(',') || '无'} 期望=${expectDrifted.join(',')}`,
    );

    // 出厂口径列**不被覆写污染**（三个字段各司其职，端上才能一眼看出「生没生效」）
    assert(
      s1.list.every((t) => t.cron === factoryCronOf(t.task)),
      '⭐ §36(B·出厂列不被污染) 11 行的 `cron` 字段**始终是出厂口径**（改配置只动 `effectiveAt` 与 `registeredCron`）—— 若 `cron` 也跟着变，「出没出厂 / 生没生效」就无从对照，端上那个「配置覆写」标记会自动失效',
      `不符=${
        s1.list
          .filter((t) => t.cron !== factoryCronOf(t.task))
          .map((t) => `${t.task}:${t.cron}`)
          .join(' ') || '无'
      }`,
    );

    // 反向第二跳：配置覆写后，`dateKind` 也必须跟着派生（截单不跨午夜 → 触发落在 T-1 日）
    assert(
      s1.byTask.cutoff?.dateKind === 'tomorrow' && s0.byTask.cutoff?.dateKind === 'today',
      '⭐⭐ §36(B·派生日期) 截单时刻从 `24:00` 改成 `23:30` 时，**目标日期语义由 `today` 变为 `tomorrow`**；归一后回到 `today`。同一份出参在两次读取里给出两种语义 —— 证明它是**由时间轴派生**而不是写死的常量（写死 `today` 会让「把截单改到 23:30」变成**静默锁错日期**：锁的是 T-1 的订单，而 T-1 的团早已截完，表现为「跑批成功、当天订单一张都没锁」）',
      `覆盖后=${s1.byTask.cutoff?.dateKind} 归一后=${s0.byTask.cutoff?.dateKind}`,
    );

    // ---------------------------------------------------------- C. 反证：「不可配」真的不可配
    const fixedBad = FIXED_TASKS.map((task) => ({
      task,
      effectiveAt: s1.byTask[task]?.effectiveAt,
      cron: s1.byTask[task]?.registeredCron,
    })).filter(
      (x) => x.effectiveAt !== factoryAtOf(x.task) || x.cron !== factoryCronOf(x.task),
    );
    assert(
      fixedBad.length === 0,
      '⭐⭐ §36(C·反证) 在**全部可配时刻都被改掉**的状态下，5 个「不可配」任务的 `effectiveAt` 与 `registeredCron` **仍等于出厂值**（配送单生成 / 供应商应付 / 对账 / 见习失效 / 见习到期预警 —— 纯内部节奏）。这条是「可配 ≠ 全部可配」的反证：若哪天有人把 `TIMELINE_CONFIG_KEYS` 扩到 5 个时刻全映射（现在送达时刻是显式 `null`），它会红 —— 而那种扩张会让「内部跑批节奏」变成运营可改的口径，属于要**显式裁决**的事，不该悄悄发生。⚠️ 本表只有「每日型」任务：第 9 个任务 `pay-reconcile` 是分钟级高频，压根不由时间轴派生（`timelineKey: null`），故不在 C 组的反证范围内',
      `不符=${fixedBad.map((x) => `${x.task}(eff=${x.effectiveAt} cron=${x.cron})`).join(' ') || '无'}`,
    );

    // ---------------------------------------------------------- D. 非法值：拒绝且**不半生效**
    const bad = await putCfg([{ key: 'set_meal.cutoff_time', value: '25:00' }]);
    const c2 = await readTimelineCfg();
    const s2 = await readSchedule();
    assert(
      bad.body?.code === 10001 &&
        c2.byKey['set_meal.cutoff_time']?.value === APPLIED['set_meal.cutoff_time'] &&
        s2.byTask.cutoff?.effectiveAt === APPLIED['set_meal.cutoff_time'] &&
        s2.byTask.cutoff?.registeredCron === cronOf(APPLIED['set_meal.cutoff_time']),
      '⭐⭐ §36(D·非法值 fail-closed) 写入 `25:00` → `10001` 且**两处都还是旧值**（D57 读回旧值 · 时刻表的 `effectiveAt` 与 `registeredCron` 也都没动）—— 「拒绝了、但已经改了一半」比直接接受更难查：运营会看到一条报错、然后发现时刻**其实变了**',
      `code=${bad.body?.code} cfg=${c2.byKey['set_meal.cutoff_time']?.value} eff=${s2.byTask.cutoff?.effectiveAt} cron=${s2.byTask.cutoff?.registeredCron}`,
    );
    assert(
      typeof bad.body?.message === 'string' &&
        bad.body.message !== '' &&
        bad.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(bad.body?.message)}`,
    );

    // ---------------------------------------------------------- E. 复原（并断言复原）
    const back = await putCfg(
      TIMELINE_TASKS.map((t) => ({ key: t.configKey, value: factoryValueOf(t) })),
    );
    const s3 = await readSchedule();
    const leftDrift = s3.list.filter(
      (t) => t.registeredCron !== t.cron || t.effectiveAt !== factoryAtOf(t.task),
    );
    assert(
      back.body?.code === 0 && leftDrift.length === 0,
      '⭐ §36(E) 复原并**断言复原**：11 个任务全部回到出厂口径（`registeredCron === cron` 且 `effectiveAt` 等于出厂值）—— 复原本身必须有断言。若只写「改回去」而不验，本节之后的所有节与下一次重跑都会跑在**被污染的时刻**下，而症状是「其它节偶发红」，查起来与本节的因果关系极难建立',
      `code=${back.body?.code} 残留偏离=${leftDrift.map((t) => `${t.task}:${t.effectiveAt}`).join(',') || '无'}`,
    );
  }

  // ==========================================================================
  // §37 M5-13「等级 → 费率」单一真相（真缺陷 · #63「两个真相」同族）
  // ==========================================================================
  //
  // ## 收口前的事实（本批实测，不是推测）
  // 「等级 → 费率」这个量在收口前有 **2 个来源、4 个消费点**：
  //   · 读 `ab_config.commission.rate.*` —— 只有「自动晋级审计」一条路（`promotion.service`）
  //   · 读常量 `LEADER_LEVEL_META[level].rate` —— 另外三条路（L17 建档 / D20·D21 后台改等级 /
  //     L16 出参 `rules()`）
  // 而 `config.specs.ts` 把四条费率键声明为 `wiring: 'live'`、`level.service` 的类注释还写着
  // 「费率最终以 `ab_config` 为准（运营可调）」—— **声明与实现不一致**，
  // 表现是「运营改了费率，只有 1/4 条路径生效」，而**两边都不报错**。
  //
  // ## 本节锁住的不变量
  // 费率真源 = `ab_config.commission.rate.*`；`LEADER_LEVEL_META[level].rate` 只作**出厂兜底**。
  // 判据**双向**（单向过不了下面第 3 组）：
  //   ① 改配置 → **读取侧与写入侧都必须跟着变**（少了 = 那一条没接上）
  //   ② 改回配置 → **必须都回到原值**（若实现是「读一次就缓存成常量」，①会过、②会红；
  //      ② 的绿同时就是**本节夹具的复原证据**）
  //   ③ 只改 gold → 其它三级**必须纹丝不动**（防「一个口返回同一个值」这种看似通过）
  //
  // ## 覆盖边界（如实标注）
  // `team-leader.service`（L17 建档）与 `leader-admin` 的 D20 任命走的是**同一个 accessor /
  // 同一个 `rateOf`**，本节不另造「新团长」夹具去逐一打点（造了要清理，且打的是同一段代码）。
  // ⚠️ 费率**不追溯**已存在的团长快照是**设计**（与「涨价不追改历史订单」同口径）——
  // 故本节只断言「变更时刻写入的值」，不断言历史团长被改写。
  // ⚠️ 本节**必须排在 §34 之前**：§34 会停主线实例另起一台开启限流的服务。
  // ==========================================================================
  {
    log('\n§37 M5-13「等级→费率」单一真相（配置为真源 · 常量仅作兜底）');

    const putRate = (value) =>
      call('PUT', '/admin/system/configs', {
        token: adminToken,
        body: { items: [{ key: 'commission.rate.gold', value }] },
      });

    // ---------------------------------------------------------- A. 夹具前态
    const rateRows = readRows(
      "SELECT config_key, config_value FROM ab_config WHERE config_key LIKE 'commission.rate.%' ORDER BY config_key",
    );
    const victim = readDb(
      'SELECT id, level, commission_rate FROM ab_team_leader WHERE user_id = 1003 AND deleted_at IS NULL',
    );
    const lvTok = await userLogin('dev:1003');
    assert(
      rateRows.length === 4 && !!victim && victim.level !== 'gold' && !!lvTok.token,
      '§37 夹具：4 条费率配置齐备 · 靶子团长（`dev:1003` 张磊）在职且等级不是 gold（改完能改回去）',
      `配置=${rateRows.length} level=${victim?.level} token=${!!lvTok.token}`,
    );

    // ---------------------------------------------------------- B. 改配置（gold → 11%）
    const w1 = await putRate('11');
    const goldRow = readDb(
      "SELECT config_value FROM ab_config WHERE config_key = 'commission.rate.gold'",
    );
    assert(
      w1.body?.code === 0 && goldRow?.config_value === '0.1100',
      '§37(B) 配置写入：百分数 `11` → 库内比率 `0.1100`（唯一换算点在 `config.service`）',
      `code=${w1.body?.code} db=${goldRow?.config_value}`,
    );

    // ---------------------------------------------------------- C. 三条消费点都必须跟着变
    const l16 = await call('GET', '/leader/level-rules', { token: lvTok.token });
    const l16Gold = (l16.body?.data?.levels ?? []).find((x) => x.key === 'gold');
    const l16Others = (l16.body?.data?.levels ?? [])
      .filter((x) => x.key !== 'gold')
      .map((x) => `${x.key}=${x.rate}`)
      .join(',');
    assert(
      l16.body?.code === 0 && l16Gold?.rate === 0.11,
      '⭐⭐ §37(C1) **L16 出参读配置**（`LeaderLevelService.rules()`）—— 收口前它读常量，' +
        '于是「运营改了费率、端上等级表纹丝不动」；它是 `wiring: live` 声明里被漏掉的那条路径之一',
      `code=${l16.body?.code} gold=${l16Gold?.rate}`,
    );
    assert(
      l16Others === 'trainee=0.08,formal=0.09,chief=0.12',
      '⭐ §37(C1b) **只改 gold，其它三级纹丝不动** —— 防「取费率的口退化成一个值」这种看起来通过的实现；' +
        '同时也证明映射是**按等级**取的，不是「读到第一条配置就用」',
      l16Others,
    );

    const d19 = await call('GET', '/admin/leaders?pageSize=1', { token: adminToken });
    const optGold = (d19.body?.data?.levelOptions ?? []).find((x) => x.key === 'gold');
    assert(
      d19.body?.code === 0 && Number(optGold?.rate) === 0.11 && optGold?.rateText === '11%',
      '⭐⭐ §37(C2) **D19 等级下拉读配置**（`leader-admin.levelOptions()`）—— 这一列是运营"看到"的费率：' +
        '若它读常量，就会出现「写进去的费率变了、下拉里显示的没变」，而页面上看不出谁对',
      `rate=${optGold?.rate} text=${optGold?.rateText}`,
    );

    const up = await call('PUT', `/admin/leaders/${Number(victim.id)}`, {
      token: adminToken,
      body: { level: 'gold', reason: '费率真源对账（e2e §37）' },
    });
    const victimGold = readDb('SELECT commission_rate FROM ab_team_leader WHERE id = ?', [
      Number(victim.id),
    ]);
    // ⚠️ 口径：`ab_team_leader.commission_rate` 是 DECIMAL，sqlite 读回是 **number**（`0.11`），
    // 不是 `ab_config.config_value` 那种 VARCHAR（`'0.1100'`）。这里必须按数值比、再 `toFixed(4)`
    // 对齐四位小数（与本节 3107/3245 两处既有断言同口径）——否则会拿「字符串形状」当缺陷，
    // 而真正的判据（0.11 ≠ 常量 0.10 ⇒ 确实读了配置）反倒被埋掉。
    assert(
      up.body?.code === 0 && Number(victimGold?.commission_rate).toFixed(4) === '0.1100',
      '⭐⭐ §37(C3) **D21 改等级写入的费率读配置**（`leader-admin.rateOf()`）—— 这是「钱」的那条路：' +
        '收口前它写常量，同一批里 `promotion.service` 写配置 ⇒ 同一次改等级，' +
        '后台点出来的费率与自动晋级算出来的费率**可以不一样**，而两边都不报错',
      `code=${up.body?.code} db=${victimGold?.commission_rate}`,
    );

    // ---------------------------------------------------------- D. 反证 + 复原（改回 10%）
    const w2 = await putRate('10');
    const goldRow2 = readDb(
      "SELECT config_value FROM ab_config WHERE config_key = 'commission.rate.gold'",
    );
    const l16b = await call('GET', '/leader/level-rules', { token: lvTok.token });
    const l16GoldB = (l16b.body?.data?.levels ?? []).find((x) => x.key === 'gold');
    const d19b = await call('GET', '/admin/leaders?pageSize=1', { token: adminToken });
    const optGoldB = (d19b.body?.data?.levelOptions ?? []).find((x) => x.key === 'gold');
    assert(
      w2.body?.code === 0 &&
        goldRow2?.config_value === '0.1000' &&
        l16GoldB?.rate === 0.1 &&
        Number(optGoldB?.rate) === 0.1,
      '⭐⭐ §37(D) **改回 10% 后两条读路径都回到 0.1** —— 这一条是「单向断言抓不到」的那一半：' +
        '若实现把「第一次读到的费率」缓存成了常量，第 C 组会过、这里必红',
      `db=${goldRow2?.config_value} l16=${l16GoldB?.rate} d19=${optGoldB?.rate}`,
    );

    const upBack = await call('PUT', `/admin/leaders/${Number(victim.id)}`, {
      token: adminToken,
      body: { level: String(victim.level), reason: '本节夹具复原（e2e §37）' },
    });
    const victimBack = readDb(
      'SELECT level, commission_rate FROM ab_team_leader WHERE id = ?',
      [Number(victim.id)],
    );
    assert(
      upBack.body?.code === 0 &&
        victimBack?.level === victim.level &&
        Number(victimBack?.commission_rate) === Number(victim.commission_rate),
      '⭐ §37(D2) **夹具复原并断言复原**：靶子团长的等级与费率回到本节前态 —— ' +
        '不还原会把「被改过的等级/费率」留给后续重跑（费率直接决定后续节的佣金金额）',
      `level=${victimBack?.level}/${victim.level} rate=${victimBack?.commission_rate}/${victim.commission_rate}`,
    );

    // 配置复原必须**逐键**核（只断言 gold 会漏掉「顺手改了别的键」）
    const rateAfter = readRows(
      "SELECT config_key, config_value FROM ab_config WHERE config_key LIKE 'commission.rate.%' ORDER BY config_key",
    );
    const sameRates = JSON.stringify(rateAfter) === JSON.stringify(rateRows);
    assert(
      sameRates,
      '⭐ §37(D3) **四条费率配置逐键回到本节前态**（双向断言：偏离集合必须**恰好**等于被改动的键）—— ' +
        '少了 = 没改回来；多了 = 还有第二个写入点在动费率',
      `before=${JSON.stringify(rateRows)} after=${JSON.stringify(rateAfter)}`,
    );
  }

  // ==========================================================================
  // §38 M5-16 工作台待办聚合（D66 · `GET /admin/dashboard/todos` · 登录落点）
  //
  // 本节的判据是**对账**，不是「能返回 200」。
  // D66 存在的唯一理由，就是消灭「同一件事在前端再算一遍」—— 若它自己的数字
  // 与各域列表页对不上，那它只是把漂移搬了个地方，而且**更隐蔽**：
  // 卡片上永远只有一个数，没有第二处可比。故每条计数都要拿**另一个端点**验回来：
  //   ① 退款待审     ↔ D40 `GET /admin/finance/refunds?tab=pending`（服务端同一状态集合：`applying`）
  //   ② 提现待审     ↔ D45 `GET /admin/finance/withdrawals?status=pending`
  //   ③ 明日漏排楼群 ↔ D1  `GET /admin/meal/matrix`（启用楼群数 − 明日有「未取消分配」的楼群数）
  //   ④ 今日逾期     ↔ 送达时刻闸门（**自造夹具 + 翻转配置**双向验，见该段注释）
  //
  // ⚠️ 本节**必须排在 §34 之前**：§34 会停掉主线实例、另起一台开启了限流的服务。
  // ==========================================================================
  {
    log('\n§38 M5-16 工作台待办聚合（D66 · 五个计数 · 原四个逐一对外域端点对账）');

    const today38 = bjToday();
    const tomorrow38 = addDaysStr(today38, 1);
    const EXP38 = [
      'refundApplying',
      'operationRequestsPending',
      'withdrawPending',
      'tomorrowGroupsUnassigned',
      'deliveriesLate',
    ];
    const read38 = async () => {
      const r = await call('GET', '/admin/dashboard/todos', { token: adminToken });
      const d = r.body?.data ?? {};
      return { r, d, byKey: Object.fromEntries((d.items ?? []).map((i) => [i.key, i])) };
    };

    const t38 = await read38();

    assert(
      t38.r.body?.code === 0 && t38.d.items?.length === 5,
      '§38(A) D66 返回 5 条待办 —— **count=0 也返回**：端上据此渲染「已清空」，' +
        '少一条就再也分不清「今天确实没事」与「这一项忘了查」（后者正是静默失效的典型形态）',
      `code=${t38.r.body?.code} n=${t38.d.items?.length}`,
    );
    assert(
      JSON.stringify((t38.d.items ?? []).map((i) => i.key)) === JSON.stringify(EXP38),
      '§38(A) 五条待办的 key 与**顺序**稳定（顺序即界面顺序，端上不再排序）',
      (t38.d.items ?? []).map((i) => i.key).join(','),
    );
    assert(
      (t38.d.items ?? []).every(
        (i) =>
          Number.isInteger(i.count) &&
          i.count >= 0 &&
          typeof i.path === 'string' &&
          i.path.startsWith('/') &&
          typeof i.hint === 'string' &&
          i.hint.length > 0,
      ),
      '§38(A) 每条都带 `count`（非负整数）/ `path`（处理页）/ `hint`（口径说明）—— ' +
        '`hint` 由服务端下发，端上不复制第二份口径文案（文案写两处，改一处必然漏一处）',
      JSON.stringify(t38.d.items?.[0] ?? {}),
    );
    assert(
      t38.d.businessDate === today38 && t38.d.tomorrowDate === tomorrow38,
      '§38(A) `businessDate` / `tomorrowDate` 与北京时间同日口径一致 —— 用 UTC 日会让「明日漏排」在早上 8 点前后**跨日错位**（北京 09-16 07:00 的 UTC 日还是 09-15）',
      `${t38.d.businessDate}/${t38.d.tomorrowDate} vs ${today38}/${tomorrow38}`,
    );
    assert(
      t38.d.brief?.deliveryArrived <= t38.d.brief?.deliveryTotal,
      '§38(A) `brief` 自洽：已送达 ≤ 今日配送单总数',
      `${t38.d.brief?.deliveryArrived}/${t38.d.brief?.deliveryTotal}`,
    );

    // ---------------------------------------------------------- ① 退款待审 ↔ D40
    const r40_38 = (
      await call('GET', '/admin/finance/refunds?tab=pending&pageSize=1', { token: adminToken })
    ).body?.data;
    assert(
      t38.byKey.refundApplying?.count === r40_38?.total,
      '⭐ §38(①) **退款待审 ↔ D40 列表**：`tab=pending` 在服务端的状态集合就是 `[applying]`，' +
        '两处必须是**同一个数**。这一条就是 D66 立项的全部理由 —— 卡片上的数必须能被点进去的那张列表验回来',
      `d66=${t38.byKey.refundApplying?.count} d40.total=${r40_38?.total}`,
    );

    // ---------------------------------------------------------- ② 提现待审 ↔ D45
    const w45_38 = (
      await call('GET', '/admin/finance/withdrawals?status=pending&pageSize=1', {
        token: adminToken,
      })
    ).body?.data;
    assert(
      t38.byKey.withdrawPending?.count === w45_38?.total,
      '⭐ §38(②) **提现待审 ↔ D45 列表**（`status=pending`）—— 同上：同一件事两份表述必须相等',
      `d66=${t38.byKey.withdrawPending?.count} d45.total=${w45_38?.total}`,
    );

    // ---------------------------------------------------------- ③ 明日漏排 ↔ D1 矩阵
    const m1_38 = (
      await call('GET', `/admin/meal/matrix?startDate=${tomorrow38}&endDate=${tomorrow38}`, {
        token: adminToken,
      })
    ).body?.data;
    const assigned38 = (m1_38?.cells ?? []).filter(
      (c) => c.status && c.status !== 'cancelled',
    ).length;
    const expectUnassigned38 = Math.max(0, (m1_38?.stats?.groupCount ?? 0) - assigned38);
    assert(
      t38.d.brief?.tomorrowGroupsTotal === m1_38?.stats?.groupCount,
      '⭐ §38(③) **明日启用楼群数 ↔ D1 矩阵 `stats.groupCount`**（同一个「启用楼群」定义）',
      `d66=${t38.d.brief?.tomorrowGroupsTotal} d1=${m1_38?.stats?.groupCount}`,
    );
    assert(
      t38.byKey.tomorrowGroupsUnassigned?.count === expectUnassigned38,
      '⭐⭐ §38(③b) **明日未排套餐的楼群数 ↔ D1 矩阵逐格数**（矩阵里「明日有未取消分配」的格子一减）。' +
        "⚠️ 这一条专门盯 `status != 'cancelled'`：把停团（cancelled）的楼群算成「已排」是最容易写错的一处 —— " +
        '写错的表现是「工作台显示已清空、而矩阵里那格是空的」，两份口径打架且**两边都不报错**',
      `d66=${t38.byKey.tomorrowGroupsUnassigned?.count} 期望=${expectUnassigned38}（启用 ${m1_38?.stats?.groupCount} · 已排 ${assigned38}）`,
    );

    // ---------------------------------------------------------- ④ 送达时刻闸门（自造夹具）
    /**
     * ⭐ ④ 的做法：先让「今日至少有一条未送达的配送单」成立，再**翻转送达时刻配置**，
     *    看卡片是否跟着闸门开合。
     *
     * 为什么不直接断言 `count === deliveryTotal − deliveryArrived`：那是**复述实现**
     * （实现就是这么算的），必然恒绿、毫无鉴别力。要让这条有鉴别力，必须让**两侧都能变**：
     *   · 闸门**关**（送达时刻改成 `23:59`，晚于注入的 `20:00`）⇒ 必须恒 0；
     *   · 闸门**开**（改回 `11:30`）⇒ 必须等于「未送达条数」。
     * 而基础种子是**零订单**（今日未送达条数 = 0）⇒ 两个分支都是 0，
     * 测试看起来绿、实际什么都没验（恒绿的检查比没有检查更糟），故必须先造夹具。
     */
    const ARRIVAL_KEY = 'set_meal.delivery_arrival_time';
    const cfg38 = async () => {
      const r = await call('GET', '/admin/system/configs', { token: adminToken });
      const items = (r.body?.data?.groups ?? []).flatMap((g) => g.items ?? []);
      return Object.fromEntries(items.map((i) => [i.key, i]));
    };
    const arrivalBefore38 = (await cfg38())[ARRIVAL_KEY]?.value;

    // 夹具（一）：优先**自造** —— 挑一个今日还没有配送单的启用楼群
    const freeGroup38 =
      readDb(
        'SELECT g.id AS id FROM ab_building_group g WHERE g.status = 1 AND g.deleted_at IS NULL ' +
          'AND NOT EXISTS (SELECT 1 FROM ab_delivery_record d WHERE d.meal_date = ? AND d.building_group_id = g.id) ' +
          'ORDER BY g.id LIMIT 1',
        [today38],
      )?.id ?? null;
    let created38 = null;
    let borrowed38 = null;
    if (freeGroup38) {
      writeDb(
        'INSERT INTO ab_delivery_record (meal_date, building_group_id, expected_at, total_quantity, status, version, created_at, updated_at) ' +
          'VALUES (?, ?, ?, 1, ?, 0, ?, ?)',
        [
          today38,
          freeGroup38,
          `${today38} 11:30:00.000`,
          'pending',
          `${today38} 07:00:00.000`,
          `${today38} 07:00:00.000`,
        ],
      );
      created38 =
        readDb('SELECT id FROM ab_delivery_record WHERE meal_date = ? AND building_group_id = ?', [
          today38,
          freeGroup38,
        ])?.id ?? null;
    } else {
      // 夹具（二）：今日配送单已铺满（前面的节跑过补跑）⇒ **借用**一条并记住原状态
      const row38 =
        readDb(
          "SELECT id, status FROM ab_delivery_record WHERE meal_date = ? AND status != 'arrived' ORDER BY id LIMIT 1",
          [today38],
        ) ??
        readDb(
          'SELECT id, status FROM ab_delivery_record WHERE meal_date = ? ORDER BY id LIMIT 1',
          [today38],
        );
      if (row38) {
        borrowed38 = row38;
        if (row38.status === 'arrived') {
          writeDb("UPDATE ab_delivery_record SET status = 'pending' WHERE id = ?", [row38.id]);
        }
      }
    }

    const open38 = await read38();
    const rawLate38 = open38.d.brief.deliveryTotal - open38.d.brief.deliveryArrived;
    assert(
      rawLate38 > 0,
      '§38(④·前提) 库里确有「今日未送达」的配送单（本节自造/借用夹具）—— 这一步不成立，下面的闸门断言就没有鉴别力',
      `未送达=${rawLate38}（今日共 ${open38.d.brief.deliveryTotal} · 已送达 ${open38.d.brief.deliveryArrived}）`,
    );
    assert(
      open38.byKey.deliveriesLate?.count === rawLate38,
      '⭐⭐ §38(④·闸门开) 送达时刻**已过**时的口径：e2e 注入 `ABOX_SHIFT_TO_HOUR=20`（⇒ 已过 11:30），' +
        '「今日逾期未送达」必须**恰好等于** `deliveryTotal − deliveryArrived`',
      `late=${open38.byKey.deliveriesLate?.count} 期望=${rawLate38}`,
    );

    // 翻转：送达时刻推到注入时刻（20:00）之后 ⇒ 闸门关闭
    await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: ARRIVAL_KEY, value: '23:59' }] },
    });
    const closed38 = await read38();
    assert(
      closed38.byKey.deliveriesLate?.count === 0,
      '⭐⭐ §38(④·闸门关) 把送达时刻改到 **23:59**（晚于注入的 20:00）后，「逾期」必须**恒为 0** —— ' +
        '这一条是「闸门真的接了时间轴」与「恒定返回 0」之间**唯一**的分界：' +
        '上午就报红的待办卡一周内会被学会无视（同 `ops-daily.sh` 的「恒红的检查等于没有检查」），' +
        '而永远为 0 则是另一头（真逾期那天也没人看）',
      `late=${closed38.byKey.deliveriesLate?.count}（库内未送达=${rawLate38}）`,
    );

    // 复原：送达时刻 + 夹具（复原**必须有断言**）
    await call('PUT', '/admin/system/configs', {
      token: adminToken,
      body: { items: [{ key: ARRIVAL_KEY, value: arrivalBefore38 ?? '11:30' }] },
    });
    const arrivalAfter38 = (await cfg38())[ARRIVAL_KEY]?.value;
    const restored38 = await read38();
    assert(
      restored38.byKey.deliveriesLate?.count === rawLate38 &&
        arrivalAfter38 === (arrivalBefore38 ?? '11:30'),
      '§38(④·复原) 送达时刻配置与卡片值都回到本节前态 —— 不还原会把「23:59」留给后续重跑：' +
        '送达时刻不只喂这一张卡，它还写配送单 `expected_at`，污染面比「一张卡显示错」大得多',
      `late=${restored38.byKey.deliveriesLate?.count}/${rawLate38} arrival=${arrivalAfter38}/${arrivalBefore38}`,
    );

    if (created38) writeDb('DELETE FROM ab_delivery_record WHERE id = ?', [created38]);
    if (borrowed38 && borrowed38.status === 'arrived') {
      writeDb("UPDATE ab_delivery_record SET status = 'arrived' WHERE id = ?", [borrowed38.id]);
    }
    assert(
      created38 === null ||
        readDb('SELECT id FROM ab_delivery_record WHERE id = ?', [created38]) === null,
      '§38(④·夹具清理) 自造的配送单已删除 —— `uk_delivery_date_group` 是**唯一索引**，' +
        '留着会让下一次重跑选不中那个楼群（症状是「本节偶发红」而因果关系极难建立）',
      `自造 id=${created38} · 借用 id=${borrowed38?.id ?? '无'}`,
    );

    // ---------------------------------------------------------- 角色矩阵（菜单授权 ↔ 接口授权同源）
    const s38Op = `e2e_s38op_${stamp}`;
    const s38View = `e2e_s38view_${stamp}`;
    await call('POST', '/admin/system/accounts', {
      token: adminToken,
      body: { username: s38Op, password: PWD, role: 'operator', realName: 'e2e 工作台运营' },
    });
    await call('POST', '/admin/system/accounts', {
      token: adminToken,
      body: { username: s38View, password: PWD, role: 'viewer', realName: 'e2e 工作台只读' },
    });
    const op38 = (await adminLogin(s38Op, PWD)).token;
    const view38 = (await adminLogin(s38View, PWD)).token;
    const fin38 = (await adminLogin('finance', 'finance123')).token;
    const sup38 = await adminLogin('sanweiwu', 'supplier123');
    const guest38 = await userLogin(`e2e_s38_${stamp}`);

    for (const [role38, token38] of [
      ['operator', op38],
      ['finance', fin38],
      ['viewer', view38],
    ]) {
      assert(
        (await call('GET', '/admin/dashboard/todos', { token: token38 })).body?.code === 0,
        `§38(角色) D66 对 \`${role38}\` **必须**开放 —— \`/dashboard\` 是五个运营角色的**共同菜单项**（登录落点），` +
          '把哪个角色漏在白名单外，他登录后的**第一屏**就全是 10003（「菜单能点、点了报无权限」，' +
          '最容易被当成 bug 的一类不一致）。端上仍按可见菜单过滤卡片，但那是**渲染纪律**，不是安全边界',
        '',
      );
    }
    const probeMsg14001 = await call('GET', '/admin/dashboard/todos', { token: sup38.token });
    assert(
      probeMsg14001.body?.code === 10003,
      '§38(角色) 供应商 token 打 `/admin/dashboard/*` → 10003 —— `/dashboard` 这个 key 在 `SUPPLIER_MENU_KEYS` 里**也有**，' +
        '但那是**供应商侧的概览**（另一个页面、另一套菜单），不是「同一个页面开了两个角色」',
      '',
    );
    assert(
      typeof probeMsg14001.body?.message === 'string' &&
        probeMsg14001.body.message !== '' &&
        probeMsg14001.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg14001.body?.message)}`,
    );
    const probeMsg14007 = await call('GET', '/admin/dashboard/todos', { token: guest38.token });
    assert(
      probeMsg14007.body?.code === 10003,
      '§38(角色) 小程序 token 打 `/admin/dashboard/*` → 10003（双主体隔离）',
      '',
    );
    assert(
      typeof probeMsg14007.body?.message === 'string' &&
        probeMsg14007.body.message !== '' &&
        probeMsg14007.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg14007.body?.message)}`,
    );
    const probeMsg14012 = await call('GET', '/admin/dashboard/todos');
    assert(
      probeMsg14012.body?.code === 10002,
      '§38(角色) 未登录 → 10002',
      '',
    );
    assert(
      typeof probeMsg14012.body?.message === 'string' &&
        probeMsg14012.body.message !== '' &&
        probeMsg14012.body.message !== '业务异常',
      '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg14012.body?.message)}`,
    );
  }

  // ==========================================================================
  // §39 F5 通知触达矩阵（编排 + 到达率）
  //
  // 真源《系统地图》F5：「模块已在，补强即可 —— 缺的是'按人按场景编排 + 到达率回看'」。
  // 本节验的就是这两件事 + 新增场景「截单提醒」的接线状态。
  //
  // ⚠️ 不依赖下单窗口（同 §18–§24 纪律）：订单夹具一律**直插** `ab_order`。
  // ⚠️ 本节自造的 `ab_message` 行**必须清干净** —— 它是**只增**表，残留会让
  //    「到达率」的对照失去基准（同 §24 末尾的清理纪律）。
  // ⚠️ 放在 §34 之前（§34 会停主线实例另起限流实例，是整套脚本的真正最后一步）。
  // ==========================================================================
  log('\n§39 F5 通知触达矩阵（编排 + 到达率）');
  {
    const TPL39 = '/admin/system/templates';
    const ORCH39 = '/admin/messages/orchestrate';
    const REACH39 = '/admin/messages/reach';
    const PREFIX39 = `E2EF5${stamp}`;
    const D039 = bjToday();
    const Dm139 = addDaysStr(D039, -1); // 历史下单日（落在「近 14 天」窗口内）
    const Dp139 = addDaysStr(D039, 1); // 目标出餐日 = 明日（唯一可下单日）
    const SCENE39 = 'cutoff_remind';
    const AUD39 = 'cutoff_remind_pending';

    const getList39 = async () => (await call('GET', TPL39, { token: adminToken })).body?.data;
    const t39 = (list, scene) => (list ?? []).find((t) => t.scene === scene);
    const msgMax39 = () =>
      Number(readDb('SELECT COALESCE(MAX(id), 0) AS m FROM ab_message')?.m ?? 0);

    // ---------------------------------------------------------- A. 场景接线状态
    const cm39 = t39((await getList39())?.list, SCENE39);
    assert(
      !!cm39 && cm39.wiring === 'live' && cm39.requestSubscribe === true,
      '⭐⭐ F5 新增场景「截单提醒」`cutoff_remind` 在清单里，`wiring=live`（编排端点是**真实投递点**）·' +
        '`requestSubscribe=true`（用户端应请求授权）—— 真源 F5 点名的「忘了下单」由此承载',
      `found=${!!cm39} wiring=${cm39?.wiring} requestSubscribe=${cm39?.requestSubscribe}`,
    );
    assert(
      cm39?.enabled === false &&
        (cm39?.blockers ?? []).some((b) => b.includes('微信订阅消息模板 ID')),
      '⭐ 一期该场景**未启用**，且 `blockers` 点名缺「微信订阅消息模板 ID」—— 如实状态（启用闸门 fail-closed），不是漏了',
      `enabled=${cm39?.enabled} blockers=${cm39?.blockers?.length ?? 0}`,
    );
    assert(
      (await getList39())?.list
        ?.filter((t) => t.requestSubscribe)
        .every((t) => t.wiring === 'live'),
      '⭐⭐ **结构性不变式**：`requestSubscribe === true` 的场景**必须**有真实投递点（`wiring=live`）—— ' +
        '否则就是「**索权不用**」：向用户要一个我们根本不会用的授权，微信平台明确反对',
      `违反=${
        ((await getList39())?.list ?? [])
          .filter((t) => t.requestSubscribe && t.wiring !== 'live')
          .map((t) => t.scene)
          .join(',') || '无'
      }`,
    );

    // ---------------------------------------------------------- B. 安全默认（dryRun）
    const noBody39 = await call('POST', ORCH39, {
      token: adminToken,
      body: { scene: SCENE39, audience: AUD39 },
    });
    assert(
      noBody39.body?.code === 0 &&
        noBody39.body?.data?.dryRun === true &&
        noBody39.body?.data?.attempted === 0,
      '⭐⭐ **`dryRun` 缺省 true（安全默认）**：一个不带 `dryRun` 的请求**只解析受众、不投递** —— ' +
        '编排端点一次能影响几十上百人，故「要真发」必须显式声明（与「启用闸门 fail-closed」同一取向）',
      `dryRun=${noBody39.body?.data?.dryRun} attempted=${noBody39.body?.data?.attempted}`,
    );

    // 夹具：2 个「明日无单、有 openid」的用户 + 一条 D-1 的历史有效单
    // ⚠️ 必须用 `readRows`（**多行**版）—— `readDb` 是 `.get()` 语义，只会拿到**第一行对象**，
    //    于是 `users39.length === undefined` ⇒ `ready39 === false` ⇒ 本节 B/D 两大块
    //    （受众解析 / 真发 / 预演不落日志）**整块被静默跳过**，全节只剩一条「前置失败」的红。
    //    ⚠️⚠️ 这正是「跳过 == 没有检查」的第 4 种形态：**条件块把断言吞掉了**，
    //    报告上只少几条 ✔、不会出现任何对不上的数字。本轮已踩过一次，勿再改回。
    const users39 = readRows(
      `SELECT id, openid FROM ab_user
         WHERE openid IS NOT NULL
           AND id NOT IN (SELECT user_id FROM ab_order WHERE meal_date = ?)
         ORDER BY id LIMIT 2`,
      [Dp139],
    );
    const ready39 = users39.length >= 2;
    assert(
      ready39,
      '§39 前置：可造「历史有单、明日无单」的受众夹具（≥2 个有 openid 且明日无单的用户）',
      `users=${users39.length}`,
    );

    let base39 = 0;
    if (ready39) {
      const anyB39 = readDb(
        'SELECT id, building_group_id FROM ab_building WHERE building_group_id IS NOT NULL ORDER BY id LIMIT 1',
      );
      const anyM39 = readDb('SELECT id FROM ab_set_meal ORDER BY id LIMIT 1');
      const anyA39 = readDb('SELECT id FROM ab_meal_assignment ORDER BY id LIMIT 1');
      const anyL39 = readDb('SELECT id FROM ab_team_leader ORDER BY id LIMIT 1');
      const INS39 =
        'INSERT INTO ab_order (order_no, user_id, team_leader_id, building_id, building_group_id, set_meal_id, assignment_id, meal_date, quantity, unit_price, total_amount, balance_used, discount_amount, pay_amount, status, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, 0, ?, ?, 0, ?, ?)';
      let ins39 = 0;
      users39.forEach((u, i) => {
        ins39 += writeDb(INS39, [
          `${PREFIX39}H${i}`,
          Number(u.id),
          Number(anyL39.id),
          Number(anyB39.id),
          Number(anyB39.building_group_id),
          Number(anyM39.id),
          Number(anyA39.id),
          Dm139,
          '25.80',
          '25.80',
          '25.80',
          'paid',
          `${Dm139} 12:00:00`,
          `${Dm139} 12:00:00`,
        ]);
      });
      assert(
        ins39 === users39.length,
        '§39 夹具：D-1 历史订单**真的落库了**（每行 1 change）—— 直插若因缺列/约束失败会' +
          '**静默返回 0**，后继断言会红在「受众为空」这个**与真因无关**的地方（本轮已踩过同形坑）',
        `changes=${ins39}/${users39.length}`,
      );

      base39 = msgMax39();

      const dry39 = await call('POST', ORCH39, {
        token: adminToken,
        body: { scene: SCENE39, audience: AUD39, mealDate: Dp139 },
      });
      assert(
        dry39.body?.code === 0 &&
          dry39.body?.data?.audienceSize >= 2 &&
          dry39.body?.data?.dryRun === true,
        '⭐ **受众解析真的命中**：造了 2 个「近 14 天下过单、且目标日尚未下单」的用户后 `audienceSize ≥ 2` —— ' +
          '`dryRun` 也给出**真值**（一期最有用的恰恰是「今天会有多少人该收到提醒」）',
        `audienceSize=${dry39.body?.data?.audienceSize} mealDate=${dry39.body?.data?.mealDate}`,
      );
      assert(
        String(dry39.body?.data?.note ?? '').includes('预演'),
        '⭐ 预演出参的 `note` 明写「当前为**预演**（dryRun）：只解析受众、不投递」—— ' +
          '不写明，运营会把「受众 32 人」读成「已发出 32 条」',
        `note=${String(dry39.body?.data?.note ?? '').slice(0, 30)}`,
      );
      assert(
        msgMax39() === base39,
        '⭐⭐ **预演不落日志**：`dryRun` 下 `ab_message` 一条都不增 —— 否则到达率会把「预演」算成真实投递',
        `before=${base39} after=${msgMax39()}`,
      );
    }

    // ---------------------------------------------------------- C. 入参闸门（fail-closed，不静默回落）
    const badScene39 = await call('POST', ORCH39, {
      token: adminToken,
      body: { scene: 'no_such_scene', audience: AUD39 },
    });
    assert(
      badScene39.body?.code === 10001,
      '⭐ 自造场景键 → `10001`（场景是**代码事实**，不是可传参数）',
      `code=${badScene39.body?.code}`,
    );
    assert(
      typeof badScene39.body?.message === 'string' &&
        badScene39.body.message !== '' &&
        badScene39.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(badScene39.body?.message)}`,
    );
    const badAud39 = await call('POST', ORCH39, {
      token: adminToken,
      body: { scene: SCENE39, audience: 'no_such_audience' },
    });
    assert(
      badAud39.body?.code === 10001,
      '⭐ 未知受众选择器 → `10001`（**不接受任意用户列表** —— 收了它，编排端点就成了「给谁都能发」的群发后门）',
      `code=${badAud39.body?.code}`,
    );
    assert(
      typeof badAud39.body?.message === 'string' &&
        badAud39.body.message !== '' &&
        badAud39.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(badAud39.body?.message)}`,
    );
    const mism39 = await call('POST', ORCH39, {
      token: adminToken,
      body: { scene: 'refund_result', audience: AUD39 },
    });
    assert(
      mism39.body?.code === 10001,
      '⭐⭐ **受众选择器与场景强绑定**：拿「截单受众」去发「退款场景」→ `10001` —— ' +
        '防的是「用一个场景的模板给另一个场景的受众群发」这类串用',
      `code=${mism39.body?.code}`,
    );
    assert(
      typeof mism39.body?.message === 'string' &&
        mism39.body.message !== '' &&
        mism39.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(mism39.body?.message)}`,
    );

    // ---------------------------------------------------------- D. 真发（临时启用 + 假模板 ID）→ 落日志
    if (ready39) {
      const cmRow39 = t39((await getList39())?.list, SCENE39);
      await call('PUT', `${TPL39}/${cmRow39.id}`, {
        token: adminToken,
        body: { wechatTemplateId: 'E2E_DEMO_CUTOFF_TPL' },
      });
      const en39 = await call('PUT', `${TPL39}/${cmRow39.id}`, {
        token: adminToken,
        body: { enabled: 1 },
      });
      assert(
        en39.body?.code === 0,
        'D60 临时启用「截单提醒」（先填模板 ID 再启用 → 闸门放行）—— 这是让订阅消息场景**真能被投递**的唯一路径',
        `code=${en39.body?.code}`,
      );

      const real39 = await call('POST', ORCH39, {
        token: adminToken,
        body: { scene: SCENE39, audience: AUD39, mealDate: Dp139, dryRun: false },
      });
      const d39 = real39.body?.data;
      assert(
        real39.body?.code === 0 && d39?.dryRun === false && d39?.delivered >= 2 && d39?.ok >= 2,
        '⭐⭐ **真发**：显式 `dryRun:false` 后受众被**逐条投递且成功**（`ok ≥ 2`）—— ' +
          '「按人按场景编排」不只解析受众，**真的发得出去**',
        `delivered=${d39?.delivered} ok=${d39?.ok} failed=${d39?.failed}`,
      );
      assert(
        d39?.reachRate === 1,
        '⭐ 编排回带 `reachRate` = 成功 / 已尝试（本次全成功 = 1）—— 与到达率页**同一口径**',
        `reachRate=${d39?.reachRate}`,
      );
      const sent39 = readDb(
        'SELECT payload FROM ab_message WHERE id > ? ORDER BY id DESC LIMIT 1',
        [base39],
      );
      let p39 = null;
      try {
        p39 = sent39?.payload ? JSON.parse(sent39.payload) : null;
      } catch {
        p39 = null;
      }
      assert(
        p39?.scene === SCENE39,
        '⭐ 落库日志的 `payload.scene` = `cutoff_remind` —— 到达率的**按场景聚合全靠这个字段**' +
          '（`ab_message` 表里没有 `scene` 列，这是它唯一的来源）',
        `scene=${p39?.scene}`,
      );
    }

    // ---------------------------------------------------------- E. 到达率
    const future39 = await call(
      'GET',
      `${REACH39}?from=${Dp139}&to=${addDaysStr(D039, 2)}`,
      { token: adminToken },
    );
    assert(
      future39.body?.code === 0 &&
        future39.body?.data?.summary?.attempted === 0 &&
        future39.body?.data?.summary?.reachRate === null,
      '⭐⭐ **无记录时 `reachRate` 是 `null`，不是 `0`** —— 「区间内没发过」与「发了全失败」是两回事，' +
        '显示成 0% 会让运营去查一个**不存在的故障**',
      `attempted=${future39.body?.data?.summary?.attempted} reachRate=${future39.body?.data?.summary?.reachRate}`,
    );
    assert(
      String(future39.body?.data?.note ?? '').includes('没有任何投递记录') &&
        String(future39.body?.data?.note ?? '').includes('尚未申请微信账号'),
      '⭐⭐ 无记录时 `note` **明写原因**（一期无微信账号 → 模板 ID 全空 → 闸门拦住 → 投递侧跳过且不写日志）—— ' +
        '「0 条」与「接口坏了」必须能分开读',
      `note=${String(future39.body?.data?.note ?? '').slice(0, 40)}`,
    );
    assert(
      (future39.body?.data?.scenes ?? []).length === 14,
      '⭐ 到达率的 `scenes[]` **含 0 投递的场景**（全部 14 个）—— 否则一期整页空白，' +
        '运营看不到「有哪些场景、各自什么状态」',
      `scenes=${future39.body?.data?.scenes?.length}`,
    );

    if (ready39) {
      const today39 = await call('GET', `${REACH39}?from=${D039}&to=${D039}`, {
        token: adminToken,
      });
      const cmStat39 = (today39.body?.data?.scenes ?? []).find((s) => s.scene === SCENE39);
      assert(
        today39.body?.code === 0 && cmStat39?.attempted >= 2 && cmStat39?.success >= 2,
        '⭐⭐ 到达率**按场景聚合正确**：刚真发的截单提醒在区间内被统计到（attempted / success ≥ 2）—— ' +
          '这是「到达率回看」的真实验证',
        `attempted=${cmStat39?.attempted} success=${cmStat39?.success}`,
      );
      assert(
        cmStat39?.reachRate === 1,
        '⭐ 该场景到达率 = 1（本次全成功）—— 与编排回带的 `reachRate` 同口径',
        `reachRate=${cmStat39?.reachRate}`,
      );
    }

    const badDate39 = await call('GET', `${REACH39}?from=2026-02-31&to=${D039}`, {
      token: adminToken,
    });
    assert(
      badDate39.body?.code === 10001,
      '⭐ 非法日期（`2026-02-31`）→ `10001`（**不静默回落成默认区间** —— 回落会让运营看一份' +
        '「答的不是他问题」的报表，而没有任何一处提示「你的入参被忽略了」）',
      `code=${badDate39.body?.code}`,
    );
    assert(
      typeof badDate39.body?.message === 'string' &&
        badDate39.body.message !== '' &&
        badDate39.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(badDate39.body?.message)}`,
    );
    const huge39 = await call('GET', `${REACH39}?from=2026-01-01&to=${D039}`, {
      token: adminToken,
    });
    assert(
      huge39.body?.code === 10001,
      '⭐ 区间过大（超过 `ab_message` 的 90 天保留期）→ `10001`',
      `code=${huge39.body?.code}`,
    );

    // ---------------------------------------------------------- F. 权限
    const probeMsg14314 = await call('GET', REACH39);
    assert(
      probeMsg14314.body?.code === 10002,
      '§39(角色) 未登录打到达率 → `10002`',
      '',
    );
    assert(
      typeof probeMsg14314.body?.message === 'string' &&
        probeMsg14314.body.message !== '' &&
        probeMsg14314.body.message !== '业务异常',
      '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg14314.body?.message)}`,
    );
    const guest39 = await userLogin(`e2e_s39_${stamp}`);
    const probeMsg14320 = await call('GET', REACH39, { token: guest39.token });
    assert(
      guest39?.token && probeMsg14320.body?.code === 10003,
      '§39(角色) 小程序用户 token 打后台消息端点 → `10003`（双主体隔离；编排是**对外产生影响的动作**，' +
        '不能由用户侧触发）',
      '',
    );
    assert(
      typeof probeMsg14320.body?.message === 'string' &&
        probeMsg14320.body.message !== '' &&
        probeMsg14320.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg14320.body?.message)}`,
    );

    // ---------------------------------------------------------- G. 还原与清理
    if (ready39) {
      const cmRow39b = t39((await getList39())?.list, SCENE39);
      await call('PUT', `${TPL39}/${cmRow39b.id}`, {
        token: adminToken,
        body: { enabled: 0 },
      });
      await call('PUT', `${TPL39}/${cmRow39b.id}`, {
        token: adminToken,
        body: { wechatTemplateId: null },
      });
      writeDb('DELETE FROM ab_message WHERE id > ?', [base39]);
      writeDb('DELETE FROM ab_order WHERE order_no LIKE ?', [`${PREFIX39}%`]);
    }
    const back39 = t39((await getList39())?.list, SCENE39);
    assert(
      back39?.enabled === false && back39?.wechatTemplateId === null,
      '§39 夹具还原：「截单提醒」回到「未启用 + 无模板 ID」，本节造的订单与 `ab_message` 行已清空' +
        '（`ab_message` 是**只增**表，清理是为了让下一次对照有基准）',
      `enabled=${back39?.enabled} tplId=${back39?.wechatTemplateId}`,
    );
  }

  // ==========================================================================
  // §40 P1-U2 口味红黑榜（D69 · `GET /admin/stats/dish-rating`）
  //
  // 本节判据 = **固定日期锚 + 手算期望值**：
  //   ① 全部期望值**手写为字面量**（不 import 服务端的 aggregateDishRatings 来
  //      「自证自己」—— 拿被测对象算期望值，红不了才怪）；
  //   ② 锚点钉死 `2026-01-10`（range 的 `date` 终点锚），夹具日期全部落在
  //      2025-12 / 2026-01 —— 「本月投诉」与「区间投诉」的**月界差异**由此确定性构造：
  //      2025-12-31 的差评在 30d 窗口**内**（计入 badCount）、在锚点月**外**
  //      （不计入 monthBadCount）—— 这是「这道菜本月第几次被投诉」红线的命门；
  //   ③ 空 / 满 / 越界 / 月界 / 权限 / 参数六路都各有一条。
  // ==========================================================================
  {
    log('\n§40 P1-U2 口味红黑榜（D69 · 固定锚 2026-01-10 · 手算期望值对账）');

    const RATING40 = '/admin/stats/dish-rating';
    const ANCHOR40 = '2026-01-10'; // 终点锚（range=7d ⇒ 窗口 [2026-01-04, 2026-01-10]）

    // ---------------------------------------------------------- A. 空态（表干净时）
    // ⚠️ `all` 套跑时 e2e:m1 先于本套跑，其 U20 已写入 4 行评价 —— m1 的断言在
    //    m1 内已闭环、且其后无任何节再读评价表，故此处清表取得「空态」这一被测状态
    //    （同 §39 开头记 base39 的动机：让每一节都从已知状态出发）。
    writeDb('DELETE FROM ab_item_rating');
    // ⚠️ 必须先于夹具插入：seed 零订单 ⇒ ab_item_rating 天然为空，
    //    「空 = 空数组而非 null / totalRatings=0 而非报错」是端上首屏渲染的契约。
    const empty40 = (
      await call('GET', `${RATING40}?range=7d&date=${ANCHOR40}`, { token: adminToken })
    ).body?.data;
    assert(
      empty40?.itemCount === 0 &&
        empty40?.totalRatings === 0 &&
        Array.isArray(empty40?.items) &&
        empty40?.items?.length === 0 &&
        Array.isArray(empty40?.worstThree) &&
        empty40?.worstThree?.length === 0,
      '§40(A) 空态：itemCount=0 / items=[] / worstThree=[]（空是**合法业务态**，不是错误）',
      JSON.stringify(empty40 ?? {}).slice(0, 120),
    );
    assert(
      empty40?.redLineThreshold === 3,
      '§40(A) `redLineThreshold` 服务端下发（裁决③：代码常量，但端上**不写死**—— 改阈值文案自动跟）',
      `threshold=${empty40?.redLineThreshold}`,
    );
    assert(
      empty40?.range?.startDate === '2026-01-04' && empty40?.range?.label === '近 7 日',
      '§40(A) `date` 终点锚生效：锚 2026-01-10 + 7d ⇒ 起点 2026-01-04（缺省锚才是「今日」）',
      `${empty40?.range?.startDate}~${empty40?.range?.endDate} ${empty40?.range?.label}`,
    );

    // ---------------------------------------------------------- B. 夹具（直插 · 固定日期）
    // 菜A：4 条「不好」全在窗口内+锚点月（其中 4 条都带原因 ⇒ 验「最近原因只回看 3 条」）
    // 菜B：1 好 + 1 一般（无差评的普通菜）
    // 菜C：2 条「不好」在 1 月 + 1 条「不好」在 2025-12-31（月界样本）
    // 菜D：1 条「不好」在 2026-01-11（**锚点之后** ⇒ 永不出现）
    const U2_PREFIX40 = 'e2e-u2-rating-';
    const rows40 = [
      // [order_no 后缀, item_id, item_name, supplier_id, supplier_name, slot, meal_date, rating, reason]
      ['a1', 1, '测试菜A', 1, '测试供应商一', 1, '2026-01-08', 3, 'r-A3'],
      ['a2', 1, '测试菜A', 1, '测试供应商一', 1, '2026-01-09', 3, 'r-A2'],
      ['a3', 1, '测试菜A', 1, '测试供应商一', 1, '2026-01-10', 3, 'r-A1'],
      ['a4', 1, '测试菜A', 1, '测试供应商一', 1, '2026-01-08', 3, 'r-A4'],
      ['b1', 2, '测试菜B', 2, '测试供应商二', 2, '2026-01-10', 1, null],
      ['b2', 2, '测试菜B', 2, '测试供应商二', 2, '2026-01-10', 2, null],
      ['c1', 4, '测试菜C', 2, '测试供应商二', 3, '2026-01-04', 3, 'r-C1'],
      ['c2', 4, '测试菜C', 2, '测试供应商二', 3, '2026-01-05', 3, null],
      ['c0', 4, '测试菜C', 2, '测试供应商二', 3, '2025-12-31', 3, 'r-C0'],
      ['d1', 7, '测试菜D', 4, '测试供应商四', 4, '2026-01-11', 3, 'r-D-future'],
    ];
    let ins40 = 0;
    for (const [suf, itemId, itemName, supId, supName, slot, mealDate, rating, reason] of rows40) {
      ins40 += writeDb(
        `INSERT INTO ab_item_rating
           (order_id, order_no, user_id, meal_date, item_id, item_name, supplier_id, supplier_name, slot, rating, reason, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          990000 + ins40,
          `${U2_PREFIX40}${suf}`,
          1001,
          mealDate,
          itemId,
          itemName,
          supId,
          supName,
          slot,
          rating,
          reason,
          '2026-01-10 12:00:00',
        ],
      );
    }
    assert(
      ins40 === rows40.length,
      '§40(B) 夹具：10 行评价**真的落库了**（直插静默 0 会红在「对不上」这种与真因无关处）',
      `changes=${ins40}/${rows40.length}`,
    );

    // ---------------------------------------------------------- C. 7d 对账（手算期望）
    // 手算（窗口 [2026-01-04, 2026-01-10] · 月 = 2026-01）：
    //   菜A rated=4 bad=4 monthBad=4 redLine=true badRate=1 recentReasons=[r-A4,r-A1,r-A2]（id 大者前 3）
    //   菜B rated=2 good=1 ok=1 bad=0 monthBad=0 badRate=0
    //   菜C rated=2 bad=2 monthBad=2 redLine=false（2<3）badRate=1
    //   菜D 不出现；排序 = badCount 降序（A→C→B）
    const d7_40 = (
      await call('GET', `${RATING40}?range=7d&date=${ANCHOR40}`, { token: adminToken })
    ).body?.data;
    const byDish40 = Object.fromEntries((d7_40?.items ?? []).map((i) => [i.itemId, i]));
    assert(
      d7_40?.totalRatings === 8 && d7_40?.itemCount === 3,
      '§40(C) 7d 总量：totalRatings=8 / itemCount=3（10 行 − 1 行锚点后 − 1 行窗口前）',
      `total=${d7_40?.totalRatings} items=${d7_40?.itemCount}`,
    );
    const A40 = byDish40[1];
    assert(
      A40?.ratedCount === 4 &&
        A40?.badCount === 4 &&
        A40?.monthBadCount === 4 &&
        A40?.redLine === true &&
        A40?.badRate === 1,
      '§40(C) 菜A：4 投诉全在本月 ⇒ monthBad=4 ⇒ redLine=true（红线命中的正向样本）',
      JSON.stringify(A40 ?? {}).slice(0, 140),
    );
    assert(
      JSON.stringify(A40?.recentReasons) === JSON.stringify(['r-A4', 'r-A1', 'r-A2']),
      '§40(C) 菜A 最近原因只回看 3 条（id 大者在前 —— 4 条只留最新 3，端上不被刷屏）',
      JSON.stringify(A40?.recentReasons),
    );
    const C40 = byDish40[4];
    assert(
      C40?.badCount === 2 && C40?.monthBadCount === 2 && C40?.redLine === false,
      '§40(C) 菜C 7d：bad=2 / monthBad=2（2025-12 那条不在窗口，暂不参与）',
      JSON.stringify(C40 ?? {}).slice(0, 140),
    );
    assert(
      byDish40[7] === undefined,
      '§40(C) 菜D（2026-01-11 > 锚点）**不出现**—— 区间上界含端点的反面：出界一行都不算',
      `dish7=${JSON.stringify(byDish40[7])}`,
    );
    assert(
      JSON.stringify((d7_40?.items ?? []).map((i) => i.itemId)) === JSON.stringify([1, 4, 2]),
      '§40(C) 黑榜序 = 投诉次数降序（A=4 → C=2 → B=0；运营第一眼看到的必须是最差的）',
      (d7_40?.items ?? []).map((i) => `${i.itemId}:${i.badCount}`).join(','),
    );
    assert(
      JSON.stringify(d7_40?.worstThree?.map((w) => w.itemId)) === JSON.stringify([1, 4]) &&
        d7_40?.worstThree?.[0]?.badCount === 4,
      '§40(C) worstThree = 有投诉的前 3（本窗只有 A/C 入围）—— P1 验收原句「说出本周最差的三道菜」的直接答案',
      JSON.stringify(d7_40?.worstThree),
    );

    // ---------------------------------------------------------- D. 30d 对账（⭐ 月界命门）
    // 30d 窗口 [2025-12-12, 2026-01-10]：2025-12-31 那条**进窗口**（badCount 3）
    // 但**不进锚点月**（monthBadCount 仍 2）—— badCount 与 monthBadCount **必须分道**，
    // 否则「本月投诉」在月初那几天会把上月旧账一并计入，红线天天误报。
    const d30_40 = (
      await call('GET', `${RATING40}?range=30d&date=${ANCHOR40}`, { token: adminToken })
    ).body?.data;
    const C30 = Object.fromEntries((d30_40?.items ?? []).map((i) => [i.itemId, i]))[4];
    assert(
      d30_40?.totalRatings === 9 && d30_40?.itemCount === 3,
      '§40(D) 30d 总量：9 行（12-31 那条进窗）',
      `total=${d30_40?.totalRatings} items=${d30_40?.itemCount}`,
    );
    assert(
      C30?.badCount === 3 && C30?.monthBadCount === 2 && C30?.redLine === false,
      '⭐ §40(D) **月界命门**：菜C badCount=3（含上月旧账）而 monthBadCount=2（只算锚点月）' +
        '—— 两者若同源，「本月投诉 ≥3 标红」在月初必把上月旧账误计入而天天误报',
      `bad=${C30?.badCount} monthBad=${C30?.monthBadCount} redLine=${C30?.redLine}`,
    );
    assert(
      d30_40?.range?.startDate === '2025-12-12',
      '§40(D) 30d 起点 = 锚 − 29 天（含端点）',
      d30_40?.range?.startDate,
    );

    // ---------------------------------------------------------- E. 参数与权限
    const probeMsg14525 = await call('GET', `${RATING40}?range=abc`, { token: adminToken });
    assert(
      probeMsg14525.body?.code === 10001,
      '§40(E) 非法 range → 10001（不静默回落 —— 同 §39 非法日期的哲学）',
      '',
    );
    assert(
      typeof probeMsg14525.body?.message === 'string' &&
        probeMsg14525.body.message !== '' &&
        probeMsg14525.body.message !== '业务异常',
      '错误码 10001 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg14525.body?.message)}`,
    );
    const probeMsg14530 = await call('GET', RATING40);
    assert(
      probeMsg14530.body?.code === 10002,
      '§40(E) 未登录 → 10002',
      '',
    );
    assert(
      typeof probeMsg14530.body?.message === 'string' &&
        probeMsg14530.body.message !== '' &&
        probeMsg14530.body.message !== '业务异常',
      '错误码 10002 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg14530.body?.message)}`,
    );
    const guest40 = await userLogin(`e2e_s40_${stamp}`);
    const probeMsg14536 = await call('GET', RATING40, { token: guest40.token });
    assert(
      guest40?.token && probeMsg14536.body?.code === 10003,
      '§40(E) 小程序用户 token → 10003（后台报表不暴露给用户侧 —— 差评明细含他人自由文本，属内部经营数据）',
      '',
    );
    assert(
      typeof probeMsg14536.body?.message === 'string' &&
        probeMsg14536.body.message !== '' &&
        probeMsg14536.body.message !== '业务异常',
      '错误码 10003 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
      `message=${JSON.stringify(probeMsg14536.body?.message)}`,
    );

    // ---------------------------------------------------------- F. 还原（只删本节夹具）
    const del40 = writeDb('DELETE FROM ab_item_rating WHERE order_no LIKE ?', [`${U2_PREFIX40}%`]);
    assert(
      del40 === rows40.length,
      '§40(F) 夹具还原：10 行已清（表回到空态，别把演示数据留给后面的节）',
      `deleted=${del40}`,
    );
  }

  // ==========================================================================
  // §34 M5-6 限流（收口报告 §二 P2-7：`10005` 从「有码无实现」到真生效）
  //
  // ⚠️ 本节**必须放在最后**，且**必须另起一台开启限流的实例**。两个理由：
  //    ① 正文套件的服务是用 `ABOX_RATE_LIMIT=off` 起的（见 lib/e2e-server.mjs
  //       `buildEnv` 的注释：一轮 54 次 `admin-login` 会撞上 10/分 的生产阈值）。
  //       本节验的**就是防护本身**，所以必须真开 —— 关着测等于没测。
  //    ② **必须走真实 HTTP，不能只调 `checkRateLimit()`**：本批真实踩到的坑是
  //       「注册点选错 → 中间件一次都不执行」，而那种错**单元级调用完全测不出来**
  //       （函数本身是对的，是它没被挂上请求链）。只有发请求才看得见。
  //    先停主线实例再起新实例：避免两台进程同时持有同一个 sqlite，让可能在另一台上
  //    触发的 `@Cron` 写操作制造 `SQLITE_BUSY` 这种与断言无关的偶发红。
  //
  //    打点一律用「必然不存在的账号」且只打 `/auth/admin-login`（计数键带 label，
  //    不会波及其它端点/小节）。
  // ==========================================================================
  {
    log('\n§34 M5-6 限流（P2-7 · IP + 账号双维度 · 10005 真生效）');

    await stopApiServer(server, PORT);
    const rlServer = startApiServer(PORT, { ABOX_RATE_LIMIT: 'on' });
    const rlUp = await waitHealthy(BASE, { child: rlServer });
    if (!rlUp) {
      await stopApiServer(rlServer, PORT);
      fail(
        '§34 前置：开启限流的实例未能就绪 —— 本节其余断言全部跳过',
        '见上方 [api:err] 输出（常见原因：端口未释放 / 编译报错）',
      );
    } else {
      const ghost33 = `e2e33_${String(Date.now()).slice(-6)}_nobody`; // 必然不存在 → 不撞 auth 的失败锁定
      const L33 = '/auth/admin-login';
      const shots33 = [];
      for (let i = 1; i <= 6; i += 1) {
        shots33.push(
          await call('POST', L33, { body: { username: ghost33, password: `bad-${i}` } }),
        );
      }
      const sixth33 = shots33[5];

      assert(
        shots33.slice(0, 5).every((r) => r.status !== 429),
        '§34 前 5 次**不是** 429 —— 不先证这一步，就无法区分「限流生效」与「登录本来就失败」，把 429 归因给错误的机制是本节最容易犯的错',
        shots33
          .slice(0, 5)
          .map((r) => `${r.status}/${r.body?.code}`)
          .join(' '),
      );
      assert(
        sixth33.status === 429 && sixth33.body?.code === 10005,
        '⭐⭐ §34 同一账号第 6 次 → **HTTP 429 + code 10005**（账号维度 `maxPerAccount=5`）。' +
          'IP 维度上限是 10，故「**第 6 次就红**」本身就是账号维度在算的证据 ——' +
          '若它静默失效（body 未解析 / 计数键写错），这里要等第 11 次才会红：那种「看起来也对」的绿最危险',
        `status=${sixth33.status} code=${sixth33.body?.code}`,
      );
      assert(
        typeof sixth33.body?.message === 'string' &&
          sixth33.body.message !== '' &&
          sixth33.body.message !== '业务异常',
        '错误码 10005 的 message 非空且不是「业务异常」兜底（只断言 code 会恒绿：文案缺失时用户看不到任何原因）',
        `message=${JSON.stringify(sixth33.body?.message)}`,
      );
      assert(
        sixth33.body?.data === null &&
          typeof sixth33.body?.requestId === 'string' &&
          sixth33.body.requestId.length > 0 &&
          typeof sixth33.body?.timestamp === 'number' &&
          sixth33.body?.message === '请求过于频繁，请稍后再试',
        '⭐⭐ §34 429 响应体与 `AllExceptionsFilter` **形状逐字段一致**（`code`/`message`/`data=null`/`requestId` 非空/`timestamp`）—— ' +
          '中间件是**复用同一个异常过滤器**产出它的（不是手写第二套，否则「同样是限流、两种响应形状」）；' +
          '`requestId` 非空同时证明限流确实排在 `requestIdMiddleware` 之后',
        JSON.stringify(sixth33.body),
      );

      const other33 = await call('POST', L33, {
        body: { username: `${ghost33}_b`, password: 'bad' },
      });
      assert(
        other33.status !== 429,
        '⭐ §34 桶按**账号**分：换一个账号立刻放行 —— 实现若退化成「全局单桶」，这条会红（而全局限流会把正常用户一起挡住）',
        `status=${other33.status} code=${other33.body?.code}`,
      );

      const health33 = await call('GET', '/health');
      assert(
        health33.status === 200,
        '⭐ §34 探针 `/health` **不参与限流**（跳过名单）—— 探针被打成 429 = 编排系统误判服务已死并开始滚动重启，自伤远大于收益',
        `status=${health33.status}`,
      );

      const read33 = await call('GET', '/admin/stats/retention?range=7d', { token: adminToken });
      assert(
        read33.status === 200 && read33.body?.code === 0,
        '§34 限流只作用于被点名的端点：已登录的**读**接口不受影响 —— 本批刻意**去掉**了「全局写请求 IP 兜底」，' +
          '因为本产品的用户共用办公楼 NAT 出口，一刀切会把整栋楼的写操作一起打掉（要更严就加**具体规则**，不是收紧兜底）',
        `status=${read33.status} code=${read33.body?.code}`,
      );
    }

    // 收尾：把本节的实例也停掉（上面的 `stopApiServer(server, PORT)` 收尾调用对
    // 「已停的进程」是幂等的，故正常与异常两条路径都不会留孤儿进程占端口）
    await stopApiServer(rlServer, PORT);
  }

  // ==========================================================================
  // 汇总
  // ==========================================================================
  await stopApiServer(server, PORT);

  // ⭐ 0 条断言必须**硬失败**（2026-10-04 整体复查 · 报告 ⑧）
  //    此前 `通过 0/0 · 全绿 ✅` + exit 0 是一条**合法**的退出路径：某次改动让一整节
  //    被跳过时，1345 会静默掉到 0 而门禁照样绿。0 条不是「全过」，是**链路根本没执行**。
  //    （外层 `gate.mjs` 的 `EXPECT_MIN` 另有一道规模下限，两者是同一缺陷的两层防护。）
  if (results.length === 0) {
    log('\n✘ 一条断言都没跑（0/0）—— 这不是「全绿」，是链路根本没执行。');
    log('  常见原因：前置失败被异常路径吞掉 / 服务没起来 / 某一节被条件整体跳过。');
    process.exit(1);
  }

  const failed = results.filter((x) => !x.pass);

  log('\n──────── 汇总 ────────');
  log(
    `通过 ${results.length - failed.length}/${results.length}` +
      (failed.length ? ` · 失败：${failed.map((f) => f.name).join(' | ')}` : ' · 全绿 ✅'),
  );
  process.exit(failed.length ? 1 : 0);
}

// ---------------------------------------------------------------------------
// 时间辅助（必须与服务端同源：Asia/Shanghai = UTC+8）
// ---------------------------------------------------------------------------

/**
 * 北京时间「今天」的 yyyy-MM-dd
 *
 * ⚠️ 不能用 `new Date().toISOString().slice(0,10)` —— 那是 **UTC 日**。
 *    北京时间 09-15 21:00 时 UTC 还是 09-15 13:00（同天），但北京 09-16 07:00
 *    时 UTC 是 09-15 23:00（差一天）。用 UTC 日构造 `mealDate` 会与后端的
 *    `todayBj()` 错位，断言随机红。
 */
function bjToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 纯 UTC 运算做日期加减（跨月/跨年安全，与服务端 addDays 同实现） */
function addDaysStr(base, days) {
  const [y, m, d] = base.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * 86400000).toISOString().slice(0, 10);
}

main().catch((e) => {
  log(`\n✘ E2E 异常：${e?.stack ?? e}`);
  process.exit(1);
});

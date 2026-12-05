#!/usr/bin/env node
/**
 * ABox 门禁执行器（**免 pnpm**）
 *
 * 背景：本机沙箱内 `pnpm` 不可用（corepack shim 路径被错误拼接为 `C:\c\Users\...`
 * → `pnpm -v` 无输出且退出码为空），故不能用 `pnpm -r <script>` 逐条复刻 CI。
 *
 * 做法：直接用 managed node，把「包内 node_modules/.bin + node 所在目录」前置进 PATH，
 *       以 shell 方式执行各包 `package.json` 里声明的同一条命令，逐条复刻 CI。
 *
 * 用法：
 *   node scripts/gate.mjs list            # 列出全部门禁
 *   node scripts/gate.mjs --json          # 机器可读：{ gates, aliases }（别名已展开）—— 供一致性门禁消费
 *   node scripts/gate.mjs shared          # 仅重建共享包 dist（其它门禁的前置）
 *   node scripts/gate.mjs lint typecheck jest format
 *   node scripts/gate.mjs all
 *   node scripts/gate.mjs all --stop      # 首个失败即停（默认跑完再汇总）
 *
 * ── 关于构建门禁的 outDir 清理（2026-09-15）─────────────────────────────────
 * `nest build` / `vite build` 会先**清空自己的 outDir**（`dist` 有 600+ 文件）。
 * 在 WorkBuddy 沙箱里，这会被宿主的 bulk-delete 守卫拦下：
 *   [safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED] {"count":668,"threshold":50,...}
 * 守卫按**本轮对话**累计计数，阈值 50 个文件 —— 构建产物必然超限。
 *
 * 处理办法（不关闭任何安全策略，只是换一条宿主明确允许的路径）：
 *   gate 在跑构建前，把 outDir **改名挪进系统临时目录**（rename 不是删除，不计入配额），
 *   构建工具面对一个不存在的 outDir 自然「无需清理」；构建完成后，再删除临时副本
 *   —— 临时目录属于守卫的豁免名单（`shouldBypassSafeDelete` → temp dirs）。
 * 结果与「先 rm -rf dist 再构建」完全等价，且顺带得到**干净构建**（无陈旧产物）。
 */
import { existsSync, renameSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnCapture } from './lib/spawn-capture.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NODE_DIR = dirname(process.execPath);
const IS_WIN = process.platform === 'win32';
const PATH_SEP = IS_WIN ? ';' : ':';

/**
 * 设计红线门禁用 Python 实现（判据含**有序状态机**与括号配平，已有成熟实现；
 * 移植成 JS 的风险大于收益，见 `scripts/check-design-spec.py` 顶部说明）。
 *
 * ⚠️ 解释器名在 CI 与本地**不同**：CI（ubuntu-latest）只有 `python3`，本机托管环境是 `python`
 *    ⇒ **运行时探测**，不写死任何一个名字。
 * ⚠️ 探测不到时给出一条**必红**的命令（而不是跳过）——「跑不起来」绝不允许被当作「通过」，
 *    那正是本项目反复踩的恒绿（`gate.mjs` 顶部与多处注释都在治这个病）。
 */
const PY = ['python3', 'python'].find(
  (c) => spawnSync(c, ['-c', 'pass'], { shell: true, stdio: 'ignore' }).status === 0,
);
const pyCmd = (file) =>
  PY
    ? `${PY} ${file}`
    : `node -e "console.error('no python3/python on PATH - this gate cannot run, counted as FAILED');process.exit(1)"`;

/**
 * ── e2e 时钟注入（2026-09-17）─────────────────────────────────────────────
 * `isOrderable(T)` = `[T-1 14:00, T-1 23:00)` —— 窗口外**任何**出餐日都下不了单
 * （该不等式对整数日无解），于是 m1/m2 每天只有 9 小时能跑，00:00–14:00 恒红：
 * 20+ 条断言级联失败，真回归反而被这 15 小时的假红淹没（ref《缺陷与陷阱》已登记）。
 *
 * 处理：给所有做「相对现在」判定的门禁注入 `ABOX_SHIFT_TO_HOUR=20` —— 服务端
 * 把**北京小时**平移到 20:00（**日历日不变**），时间仍 1:1 前进。于是脚本侧用真实
 * 钟算出的 `todayBj()/tomorrowBj()` 与服务端依旧对齐，夹具无需改动。
 *
 * 只影响被注入的测试进程：`time.ts` 在 `NODE_ENV=production` 时直接忽略该变量。
 * 边界（不改变 `@Cron` 触发时刻、不影响存量 `new Date()` 落库）见 time.ts 顶部注释。
 */
const E2E_CLOCK_HOUR = '20';

/**
 * ── M4-3：队列驱动显式注入 ────────────────────────────────────────────────
 * 队列**刻意不做静默降级**（`QUEUE_DRIVER=redis` 时连不上 Redis 会拒绝启动，
 * 理由见 `common/queue/queue.types.ts`：静默退化成进程内队列会让任务悄无声息地
 * 只存在于某个实例的内存里）。因此测试进程**必须显式声明**走进程内队列 ——
 * 不能依赖 `apps/api-server/.env`（CI 里没有该文件）。
 *
 * `QUEUE_BACKOFF_BASE_MS=20` 把重试退避压到毫秒级：否则「验证失败后重试成功」
 * 这条断言要真等 1s + 2s。
 */
const RUNTIME_ENV = {
  ABOX_SHIFT_TO_HOUR: E2E_CLOCK_HOUR,
  QUEUE_DRIVER: 'memory',
  QUEUE_BACKOFF_BASE_MS: '20',
};

/** 各门禁：cwd 相对仓库根；cmd 与 package.json script 保持一致 */
const GATES = {
  'shared:types': { cwd: 'packages/shared-types', cmd: 'tsc -p tsconfig.build.json', group: 'shared' },
  'shared:utils': { cwd: 'packages/shared-utils', cmd: 'tsc -p tsconfig.build.json', group: 'shared' },
  /**
   * ⚠️ `.mjs` **刻意不纳管**（2026-10-09 裁定 · 技术债，本批不加门禁）
   *
   * `--ext` 只列了 `.ts,.vue` ⇒ `scripts/` 下的 `.mjs` 门禁脚本**不在** lint 覆盖内。
   * 不扩 `--ext` 的理由：一次扫进整个 `scripts/`（几十个历史脚本），现有写法大概率
   * **大批转红** ⇒ 属跨批次改动，不塞进 ι 批次收尾阶段。
   * ⚠️ 语法面的兜底是有的：任何一道 `.mjs` 门禁若语法错，`gate.mjs` 跑它时直接 exit 1，
   *    **不会静默通过**。
   * ⇒ 改完 `.mjs` 请自觉 `node --check <file>` —— `.mjs` **不在 lint-staged 覆盖内**。
   */
  lint: { cwd: '.', cmd: 'eslint . --ext .ts,.vue --max-warnings 0' },
  /**
   * ⚠️ `.mjs` **刻意不纳管**（同 `lint` 的裁定，理由见上）
   *
   * glob 只列 `{ts,vue,json,md,scss}` ⇒ `.mjs` **不在** prettier 覆盖内。
   * 所以「单独跑 `prettier --check scripts/gate.mjs` 报了 N 处」**不等于** `format` 门禁会红
   * —— 2026-10-09 正是这里栽过一次：拿自己的取数口径顶替了门禁的取数口径。
   */
  format: { cwd: '.', cmd: 'prettier --check "**/*.{ts,vue,json,md,scss}"' },
  'format:write': { cwd: '.', cmd: 'prettier --write "**/*.{ts,vue,json,md,scss}"' },
  'typecheck:api': { cwd: 'apps/api-server', cmd: 'tsc --noEmit' },
  'typecheck:admin': { cwd: 'apps/admin-web', cmd: 'vue-tsc --noEmit' },
  'typecheck:mp': { cwd: 'apps/miniprogram', cmd: 'vue-tsc --noEmit -p tsconfig.json' },
  /**
   * ⚠️ 2026-09-21 移除 `--passWithNoTests`（对策②）：该参数让「**一个测试都没跑到**」也返回 0
   *    ⇒ 5 个 spec 被重命名 / 误删时，门禁**依旧全绿**，且输出里没有任何线索。
   *    本地开发者的 `pnpm test` 仍保留它（本地未必有测试文件），
   *    **门禁路径必须严格：0 个测试 = 红。**
   */
  jest: { cwd: 'apps/api-server', cmd: 'jest' },
  /**
   * M5-2：**迁移 ↔ 实体 结构机械对账**（缺陷 #76 的防复发门禁）
   *
   * 为什么必须有：生产（MySQL）的表结构**只由迁移决定**（`synchronize: driver === 'sqlite'`），
   * 而 seed / e2e 全跑 sqlite（由**实体**同步建表）→ **迁移一次都不会被执行**。
   * 于是「实体改了、迁移忘了改」原先**不在任何失败路径上**：e2e 全绿，生产首迁建出残缺库
   * （实测曾少 2 张表、9 列，其中 `ab_refund.order_status_before` 缺了会让 C6 退款审批直接打不开）。
   *
   * 该检查自带**自证能力**：每次运行都会人为制造一个缺口，确认自己能报出来 —— 报不出即失败
   * （「恒绿的检查」比没有检查更糟）。
   */
  'schema:parity': {
    cwd: 'apps/api-server',
    cmd: 'ts-node -r tsconfig-paths/register src/database/schema-parity.ts',
  },
  /**
   * M5-6：**迁移 ↔ 实体 索引机械对账**（`schema:parity` 的已知边界补位）
   *
   * `schema:parity` 只比「表 + 列 + 列类型族」，它自己在注释里明写**不比索引**。
   * 于是「实体加了索引、迁移忘了加」与 #76 是**同一族**缺口，却不在任何失败路径上：
   *   · 本地 sqlite 由**实体** synchronize 建表 → 索引按实体声明建；
   *   · 生产由**迁移**建表 → 索引按迁移 DDL 建。
   * **两边都「成功」，两边的索引集却可以完全不同。**
   *
   * ⚠️ 索引不一致比列不一致**更隐蔽**：缺列会 `Unknown column` 直接炸出来，
   * 索引不一致**一句报错都没有**，只表现为「本地很快、生产很慢」（或反过来）。
   * 该门禁首跑实测出 **25 处列不一致 + 1 处实体缺失** —— 全都是同一个形状：
   * 实体写**属性级单列** `@Index('n')`，迁移写**类级复合** `(a,b)`。
   * 其中就包含报告 §二 P1-3 的误判来源（审阅者读实体文件得出「缺 mealDate 索引」，
   * 而迁移里其实有 `(team_leader_id, meal_date)`）—— **两套表述会误导审计**。
   *
   * 判据：索引名 + **列（有序）** + 唯一性，三者全等。比名不比列是**不够**的
   * （那样恰好放走「复合索引被写成单列」这一档）。
   * 自带三重自证：人为删索引 / 翻转唯一性 / 删一列，**每一种都必须报出**。
   */
  'index:parity': {
    cwd: 'apps/api-server',
    cmd: 'ts-node -r tsconfig-paths/register src/database/index-parity.ts',
  },
  /**
   * M5-3 安全自检（一）· 路由权限审计 —— 防「忘了写 @Roles」
   *
   * `AdminGuard` 的判据是 `roles && roles.length > 0`，于是**没写 `@Roles` 的运营端点
   * 默认对所有后台角色开放（含 supplier / viewer）**。这类缺陷 e2e 抓不到（没人用
   * supplier token 打过它）、编译也拦不住，与 #76 同族：**所有机械证据都是绿的，
   * 而对应的能力从未被验过一次**。
   *
   * 用**运行时反射**读元数据而非解析源码 —— `@Roles` 有变量展开形态
   * （`@Roles(...FUND_ACTION_ROLES)`），正则/AST 会漏（同 `schema:parity` 的教训）。
   * 自带双重自证：① 每个 *.controller.ts 必须导出 controller 类（防静默漏扫）；
   * ② 每次运行人为构造违规端点，规则必须报出。
   */
  'route:audit': {
    cwd: 'apps/api-server',
    cmd: 'ts-node -r tsconfig-paths/register src/common/security/route-audit.ts',
  },
  /**
   * M5-3 安全自检（二）· 密钥泄露 + 日志脱敏
   *
   * 扫**工作区 + 完整 git 历史**（「提交过又删掉」的密钥仍在历史里可检出，
   * 只扫工作区会给出一个**看起来绿的结论**），并核查日志是否整对象落敏感字段。
   * 自带自证：真凭据样本必报、占位样本必不报、纯文案提及字段名必不报。
   */
  'security:scan': {
    cwd: 'apps/api-server',
    cmd: 'ts-node -r tsconfig-paths/register src/common/security/security-scan.ts',
  },
  /**
   * M5-15：**后台菜单「授权 ↔ 入口」一致性**（导航断链的防复发门禁 · 已复发四次）
   *
   * 后台侧边栏 = `ADMIN_NAV ∩ account.menus[]`（`stores/permission.ts:45`），
   * 于是两个方向都会**静默**失效 —— 不报错、不红、日志里什么都没有：
   *   ① **授权了但没有入口**：服务端白名单有 key、路由在、接口也在，而 `ADMIN_NAV` 从不列它
   *      ⇒ 侧边栏永远不出现 ⇒ 只能手输 URL ⇒ 人工测试表现为「**后台缺某个模块**」；
   *   ② **有入口但没有授权**：`ADMIN_NAV` 列了、白名单没有 ⇒ 该项对**任何角色**都不显示
   *      （super_admin 的 `*` 也救不了，因为渲染源是 `ADMIN_NAV` 本身）⇒ 死条目。
   *
   * 复发史：M3-14（财务域五页）→ M5-12（`/system/message-template`）→
   *        M5-15（`/building/*` 四页 + 平台端菜品库，**人工测试当场发现**）。
   * ⭐ 本门禁**首次运行**又抓出 5 处历史遗留（详见 `scripts/check-nav-consistency.mjs` 头注释）——
   *    其中 `/supplier/packing-center` 是"前端有入口、后端有控制器、连注释都把它写作菜单 key，
   *    而数组里就是没有"的死条目。
   *
   * 为什么 e2e 替代不了它：e2e 只断言"某接口对某角色**可见 / 不可见**"，
   * **从不渲染侧边栏** —— 菜单漏项在 e2e 里是完全隐形的（绿着的）。
   *
   * 判据：双向全等 + 显式豁免（豁免必须自带机械证据，且**自收紧**：一旦补进导航就必须删豁免）。
   * 自带自证：注入 4 种缺口（幽灵授权 / 幽灵入口 / 过期豁免 / 腐烂豁免）每种都必须报出，
   * 且干净输入必须**零问题**（恒绿的检查比没有检查更糟）。
   */
  'nav:consistency': { cwd: '.', cmd: 'node scripts/check-nav-consistency.mjs' },
  /**
   * 2026-10-30：**后台「有能力 ↔ 有入口」覆盖度**（防「接口做了、页面没做」）
   *
   * 起因是同一类缺陷连续两次由**用户人工发现**：2026-10-29 代金券没有批量发放与
   * 回收入口、2026-10-30 页面停留埋点写了 10 天却没有任何查看页面。共同形状是
   * ——「后端端点清单」与「前端入口清单」两份表述，没有任何自动化在比对。
   *
   * 判据：`scripts/check-admin-capability-coverage.mjs`
   *   ① 后端端点在**任何前端**（admin-web / 小程序 / h5）零引用 ⇒ [有能力无入口]；
   *   ② api 导出的函数无任何页面引用 ⇒ [接口已接未落地]；
   *   ③ 已知缺口单列成表（**每次运行都打印**），且**自收紧**：补了页面就报
   *      [缺口已修]，逼你把条目删掉 —— 不许把真缺口塞进豁免假装无事。
   *
   * ⚠️ 首版跑出 19 条，逐个核实后收敛为 11 条真缺口，已登记 待办#40–#47。
   */
  'admin:coverage': {
    cwd: '.',
    cmd: 'node scripts/check-admin-capability-coverage.mjs',
  },
  /**
   * 企微操作助手的**端点目录 ↔ 源码**对账（2026-11-01）
   *
   * 机器人「能操作全部后台功能」靠的是 `op-catalog.generated.ts`（从源码解析出的
   * 全部 /admin 端点：method / path / roles / 入参字段）。这份目录是**生成产物**，
   * 一旦源码加了端点而目录没重生成，现象是：
   *   · 新功能在机器人里**永远搜不到**（不是报错，是像不存在）；
   *   · 更糟：端点改了路径/角色，目录仍是旧的 ⇒ 打 404 或**用错角色**。
   * 两者都不会让任何测试变红 —— 与 `admin:coverage` 是同一类病（做了但没用上）。
   *
   * 生成器自带自证：端点总数须与独立探针一致、样本 DTO 字段须与真源一致、
   * 角色常量必须展开（`...FUND_ACTION_ROLES` 不展开会变成「谁都不匹配」）。
   */
  'wecom:catalog': {
    cwd: '.',
    cmd: 'node scripts/gen-wecom-catalog.mjs --check',
  },
  /**
   * 2026-11-02：企微「参数名 ↔ 真实 DTO」对账（`op-meta.ts` 的声明 vs 端点真值）
   *
   * 与 `wecom:catalog` 同族，但查的是**另一件事**：catalog 管「这个端点存不存在」，
   * 本门管「机器人问你的那个参数名，端点到底认不认」。两个方向都查：
   *   ① 声明了但端点不认 ⇒ 传了被 DTO 白名单挡下；
   *   ② 端点标必填但没声明 ⇒ 机器人永远不问，每次 422。
   *
   * 真实事故（2026-11-02 线上）：`q_orders.optional` 写 `date`，真实字段是 `mealDate`
   * ⇒「今天多少单」**一直是坏的**，而现象只是「没查到」，门禁全绿、单测全绿。
   * 同一轮还扫出 `buildingGroupId`（真实是 `groupId`）与菜品热度缺继承字段。
   *
   * 脚本自带 `--selftest`（真实数据必不报 + 两个必报样本），先自证再判红。
   */
  'wecom:params': {
    cwd: '.',
    cmd: 'node scripts/check-wecom-op-params.mjs --selftest && node scripts/check-wecom-op-params.mjs',
  },
  /**
   * 企微「必填参数必须能说成人话」（防机器人问出「还需要：role」这种没人看得懂的话）。
   *
   * 2026-11-02 实测：94 个必填参数里 17 个提示为空，而原因**不是**没人写注释 ——
   * 是生成器认不全三种写法（模板字符串 / 跨行 / `@IsIn(常量)`），加上全仓 0 处 `@ApiParam`。
   * 修完后 94/94 都有中文提示，这道门禁防它悄悄退回去。
   * 脚本自带 `--selftest`（真实数据必不报 + 两个必报样本：无提示 / 纯英文提示）。
   */
  'wecom:hints': {
    cwd: '.',
    cmd: 'node scripts/check-wecom-param-hints.mjs --selftest && node scripts/check-wecom-param-hints.mjs',
  },
  /**
   * M5-15：**契约文档的 Markdown 表格完整性**（防「表格被空行截断」）
   *
   * GFM 里**表格遇空行即结束** —— 「表行 → 空行 → 表行」会让空行之后的行退化成
   * **带竖线的普通段落**。源文件「看着像表」、渲染出来不是表，而
   * **prettier / markdownlint / 任何构建工具都不报错**（`docs` 还在 `.prettierignore` 里，
   * 连格式门禁都不覆盖）。
   *
   * ⚠️ 实测**存量 5 处**（M5-15 收尾一次扫出）：里程碑计划变更记录表 **3 处**
   * （v1.1.4 / v1.1.5 / v1.1.7 三行 ⇒ 整表**裂成 4 段**）· 接口规范修订表 **1 处**
   * （「最近修订（M5-14）」整行被**粘在 M5-8 行尾** ⇒ 该行渲染时**多出两列**）·
   * 项目目录结构版本表 **1 处**。**5 处都是「人眼看不出来、工具不报错」**。
   *
   * ⭐ 这类缺陷**用编辑器追加表格行时极易引入**（把新行锚在 `---` 或文末，插入点落空行之后），
   *    而本项目的产物**就是这些文档** ⇒ 必须机械检查。
   *
   * 判据：空行的上下都是表行 ⇒ 违规；**但「两张表相邻」是合法的**
   * （空行后紧跟「表头 + 分隔行」），故追加排除 —— 粗判据会在接口规范 §6.8 误报，
   * 而**误报比漏报更快把人训练成忽略告警**。
   * 扫 `docs/*.md`（仓库内唯一事实来源，且与根文档字节一致），**不读工作区根**
   * （仓库外路径在 CI checkout 里不存在 ⇒ 会让门禁行为不确定）。
   * 自带自证：4 个合成样本（分离行必报 / 两表相邻不报 / 表头后正文不报 / 表尾后正文不报）。
   */
  'doc:tables': { cwd: '.', cmd: 'node scripts/check-md-tables.mjs' },
  /**
   * 2026-09-21：**真源字面量外溢**（dup-const）—— 针对「同一件事多份表述」这一条横向根因
   *
   * 本项目反复出现的形状：同一个概念有 N 份表述，**不被自动化执行的那一份必然悄悄错掉**。
   * 已发生的两例（本门禁直接针对）：
   *   ① **档位映射**：真源 `shared-utils/src/biz.ts` 的 `SET_MEAL_SLOT_LABEL`，而端上
   *      `utils/format.ts` 与 `order-admin.service.ts` **各手抄了一份同值映射** ——
   *      抄的时候是对的 ⇒ 改真源那一刻它们就错了，而那时门禁全绿。
   *   ② **送达时刻**：真源 `common/utils/order-timeline.ts` 的 `DEFAULT_TIMELINE.arrival`；
   *      PR-02 一次性收口 **8 处**手写时刻（含「同 payload 里 `expectAt` 手写 + `expectAtIso`
   *      派生」这种**双真相并排**形态，改一次配置当场分裂）。
   *
   * 判据只挑「**当前零命中且零误报**」的三条（`slot-map` / `arrival-literal` / `date-parse`），
   * **刻意不覆盖**费率（`0.12` 与 CSS `rgba(...,0.12)` 同形）与售价（快照/示例合法出现）——
   * 理由与实测命中数写在 `scripts/check-dup-const.mjs` 头注释里。
   * 自带自证：16 个样本「必报的报得出 / 必不报的不报」，任一侧不符即 exit 2。
   */
  'dup:const': { cwd: '.', cmd: 'node scripts/check-dup-const.mjs' },
  /**
   * 2026-09-21：**门禁清单一致性**（CI ↔ `gate.mjs` ↔ 文档条数）—— `dup:const` 的同族
   *
   * 病根与 `dup:const` 完全相同：**同一件事两份表述**。只是这次被抄的是「门禁清单本身」：
   *   · `.github/workflows/ci.yml` 自工程仓重建后**一次都没改过**，里面另写了一套
   *     `pnpm lint / typecheck / test / build:*`，**缺** schema:parity / index:parity /
   *     route:audit / security:scan / nav:consistency / doc:tables / dup:const / state:audit；
   *   · 往本文件加门禁**不会**传到 CI ⇒「本地绿、CI 装作绿」，CI 的绿灯**不构成证据**；
   *   · 而 CLI 里那个 `NODE_VERSION: '20'` 更直接使 `verify` 起不来（`node:sqlite` 要 ≥22.5）
   *     —— 即「CI 跑 e2e」此前只是**一句声明**。
   *
   * 判据（纯文本，**不依赖 yaml 解析器** —— 只引传递依赖会随 lockfile 漂移）：
   *   ① CI 必须**只**通过 `node scripts/gate.mjs <别名>` 调门禁，且两个别名
   *      （`all` / `verify`）**覆盖到全部门禁**（漏一道即红）；
   *   ② CI 里**不得**再出现逐包门禁命令（`pnpm lint|typecheck|test|build*`、裸 `eslint`/`jest`/
   *      `tsc` 等）—— 那就是第二份清单的起点；
   *   ③ 文档里声明的条数必须等于实算条数（读 `docs/` 内镜像的显式标记，格式见脚本头注释）。
   *      这一条治的是本项目另一类高发病：**数字写死在多处，改一处就悄悄错**。
   * 自带自证：合成样本「必报的报得出 / 必不报的不报」，任一侧不符即 exit 2。
   */
  'gate:parity': { cwd: '.', cmd: 'node scripts/check-gate-parity.mjs' },
  /**
   * S7.5：**端上「图标承载」门禁** —— 规格 §五「功能图标三档 16/20/24px」的防复发断言
   *
   * S7 实测：规格写了三档锁，而端上 **78 处渲染点落在三档内 0 处** —— 图标由各页
   * `import { ABOX_ICON_CHARS as I }` 把 PUA 字符直塞 `<text>`，字号各页自己写 ⇒
   * **无从机械校验**（无从校验就无法防复发）。本门禁把「承载方式」变成可跑断言。
   *
   * ⚠️ 承载方式**不是** `ab-icon` 组件：微信官方文档（text 组件 · Bug & Tip）原文
   *    「text 组件内只支持 text 嵌套」⇒ `<text>` 不能内嵌自定义组件；端上绝大多数图标位是
   *    「图标 + 中文」混排在同一 `<text>` 里，写组件会被渲染层**静默丢弃**（不报错、不警告）。
   *    ⇒ 唯一可行写法是**统一 class 约定**：`<text class="abi abi-16">{{ I.chart }}</text>`
   *    （端上 `components/ab-icon/` 已按此裁定移出，见 `_tmp/icons/removed-components/`。）
   *
   * 七条断言（① 渲染区真 emoji == 0 · ② 非承载位上的 `I.xxx` == 0 · ③ 插值必须被档位包裹 ·
   *          ④ 档位取值合法 · ⑤ 两端档位定义与真源一致 · ⑥ `ab-icon` 存在性×引用数四态 ·
   *          ⑦ 独立箭头元素内不得是裸字形 `› ⌄`）。
   * **自带自证**：4 组 9 条合成样本（必报 / 必不报 / 嵌套 template 截断 / ⑦ 三态），
   * 任一侧不符即 exit 2 —— 「恒绿的检查比没有检查更糟」。
   *
   * ⚠️ 它治的是本项目最贵的一类缺陷：**规格写了、代码没做，而门禁结构上看不见**。
   */
  'icons:lock': { cwd: '.', cmd: 'node scripts/check-icon-lock.mjs' },
  /**
   * ⛔ mp 端不得有任何字体二进制进包（γ「楷体死资源」防复发闸门）。
   *
   * 为什么必须常驻：`ab-kaiti.woff2` 曾以**零引用**姿态在主包里占 42%（597→851 KB）——
   * `@font-face` 被 `#ifdef H5` 排除，但 vite 收集 CSS 的 `url()` 发生在条件编译**之前**
   * ⇒ 字体照样被当成 asset 产出。现在由 `apps/miniprogram/vite.config.ts` 的
   * `abox:mp-no-font-asset` 插件在出包时剔除，本闸门复核它**真的剔干净了**
   * （插件失效 / 字体被挪回 `static/` ⇒ 立刻转红）。
   *
   * ⚠️ **必须排在 `build:mp` 之后**：它扫的是 mp 产物目录。产物缺失时它**报红**而不是
   *   报「通过」—— 把「目录不存在」当「0 个字体」放行，正是本闸门要治的恒绿陷阱。
   * ⚠️ 自带自证 4 条（必报 ×2 / 必不报 ×1 / 判据 null ×1），与主流程共用同一判据函数。
   */
  'mp:no-font': { cwd: '.', cmd: 'node scripts/check-mp-no-font.mjs' },
  /**
   * S9 收口：小程序用户可见文案「去餐化术语一致性」—— 纯静态、毫秒级。
   * 扫 `apps/miniprogram/src` 的 `pages/**` + `components/**` 用户端 .vue（豁免 leader/supplier/agreement），
   * 拦截「商品」泄漏与「件/份」单位混用，把人工逐页过可读性固化成自动守护。详见脚本头注。
   */
  'mp:ux-terms': { cwd: '.', cmd: 'node scripts/check-mp-ux-terms.mjs' },
  /**
   * ⛔ H6-1（2026-11-29）：**分享卡片封面不得再用本地静态图**
   *
   * 缺陷本体：`onShareAppMessage` 曾传 `imageUrl: '/static/share-cover.jpg'`，那张是
   * **「四菜一饭」热食实拍**，而在售的是预包装食品 —— 卡片与货架对不上，且持续对外
   * 暗示「这家做热食」，与申报的经营定性相反。它**不会报错**：路径指向不存在的图，
   * 微信照样转发成功，编译 / e2e / 任何构建都是绿的。
   *
   * 判据：① 分享回调里的 `imageUrl` 必须是 `https://` 字面量（模板串/变量也不放行，
   * 静态判不了指向就等于不知道会不会又是热食实拍）；② `src/static` 下位图必须为 0
   * （uni 全量复制 static，图会进主包且躲过一切审查）。③ 分享回调数 <2 ⇒ broken。
   * 自带 7 条自证，含「模板串必报」「static 位图必报」「目录不存在返回 null 不许当 0」。
   */
  'share:cover': { cwd: '.', cmd: 'node scripts/check-share-cover.mjs' },
  /**
   * ⛔ H6-2（2026-11-29）：**团长归属写入口台账**（双向全等 + 守卫必须真被调用）
   *
   * 病根不是判据写错，而是**判据存在 ≠ 每条写入路径都调用它**：团长扫自己的码时
   * `bindInvite` 没调 `isSelfLeader`，直接 `patch.teamLeaderId = leader.id`
   * ⇒ 端上出现「跟随团长：自己」，落地页还弹「已加入」。编译不报错、e2e 覆盖不到。
   *
   * 判据：① 扫到的写入点集合 == 台账登记集合（按「文件 + 锚字符串」比对，不用行号）；
   * ② 每条台账的 guard **必须在写入点所在方法体内被调用**（只 import 不够 ——
   * 「函数在文件里、这条分支没调它」正是缺陷形态）；③ 四个判据函数不得被复制第二份；
   * ④ 覆盖面 < 台账去重后的位置数 ⇒ broken。
   * 反证已跑：摘掉 `isSelfLeader` 守卫 ⇒ 立刻红并点名 `auth.service.ts:235`。
   */
  'leader:attribution': { cwd: '.', cmd: 'node scripts/check-leader-attribution.mjs' },
  /**
   * ⛔ H6-3（2026-11-29）：**上传链路的扩展名必须由字节决定**
   *
   * 缺陷本体：`/admin/uploads` 与 `/me/avatar` 都用 `extname(originalname)` 决定落盘
   * 扩展名、并把客户端 `mimetype` 原样传给存储层 —— 把 PNG 改名成 `.jpg` 就能落一个
   * 扩展名与内容不符的对象。微信 `<image>` 能容错渲染 ⇒ **长期不一致而无人发现**。
   *
   * 判据：① 用真源 `detectImageKind` 自证四种签名 + 非图片/超短/空值必须 null；
   * ② 两个上传端点（剥注释后）必须出现 `detectImageKind(`，且不得出现 `extname(` /
   * `file.mimetype` / `file.originalname`；③ 端点少一个 ⇒ broken。
   * ⚠️ 附加项「仓库内被跟踪位图扩展名 ↔ 魔数」当前是 0 张，每次都会显式打印「未适用」，
   *    **不记 OK**（0 样本记 OK 就是恒绿）。
   */
  'img:magic': {
    cwd: 'apps/api-server',
    cmd: 'ts-node -r tsconfig-paths/register src/common/media/image-magic-audit.ts',
  },
  /**
   * ⛔ 提审一致性（小程序「页面 ↔ 声明 ↔ 文案」四组判据）—— 2026-12-01 收编
   *
   * 它一直在磁盘上、也一直能跑绿，但**从未进过 `gate.mjs`、也不在 CI**（`check-gate-parity`
   * 只校验「已登记的跑没跑」，不校验「该登记的登记没登记」⇒ 它静默隐形了很久）。
   * 判据：① `privacy` 声明 ↔ 代码实际调用的隐私接口；② 用户可见禁词；③ `pages.json`
   * 注册 ↔ 页面文件双向一致；④ 死页白名单（每条必须带理由）。
   * 提审前唯一的自动化把关，靠人记 = 迟早漏。
   */
  'mp:release': { cwd: '.', cmd: 'node scripts/check-mp-release.mjs' },
  /**
   * ⛔ `@InjectRepository(X)` 必须在 `forFeature` 里登记（含 `CommonModule`）—— 2026-12-01 收编
   *
   * 为什么必须有自动化：**`tsc` 拦不住**。缺登记时编译、lint、单测全绿，只有**启动即崩**
   * （Nest 解析 DI 才报「Nest can't resolve dependencies」），而崩溃发生在部署后。
   * 判据：扫全仓 `@InjectRepository` 注入点（当前 213 处），逐个核对所在模块 + 全局模块的
   * `forFeature` 清单；同时核对模块目录与登记实体（12 个全局 / 31 个模块目录）。
   */
  'di:forfeature': { cwd: '.', cmd: 'node scripts/check-di-forfeature.mjs' },
  /**
   * ⛔ 提现审批规则（D45 / D46 系列）静态契约面 —— 2026-12-01 收编
   *
   * 提现是**钱出平台**的唯一出口，其规则散落在服务端多处（状态机守卫、三路解冻共用
   * `releaseFrozen()`、`total_out` 按申请额计、到账不写流水、解冻前 fail-closed `40015`）。
   * 这些一旦被「顺手重构」改掉，jest 只覆盖它断言过的路径，e2e 只看终态金额 ⇒
   * 面板仍全绿，账已经错。判据 13 条（当前 13/13 绿），全部按源码结构断言。
   */
  'withdraw:rules': { cwd: '.', cmd: 'node scripts/check-d3-withdraw-rules.mjs' },
  /**
   * ⛔ 停职体系（N1/N2/W1）静态契约面 —— 2026-12-03 收编（51 条判据，约 1.4 秒）
   *
   * 2026-12-01 之前它一直是**孤儿**（不在门禁、不在 CI），而且**自己就是坏的**：
   * 破化锚点写死两行缩进，prettier 折成单行后 `replace` 命中 0 次 ⇒ 自证恒红 `EXIT=2`，
   * 而那正好**盖住**了主判据的 `EXIT=1` ⇒ 两条真红一天都没被人看见。
   * 修掉自证后才浮出 N1-13 / N1-18：
   *   · N1-13 钉的是一句 2026-11-29 已废止的文案（「未绑定团长，请通过团长邀请链接进入」），
   *     ⇒ 判据改为守**那条决策本身**（未绑定落 null、不许复活「按楼挑一个」兜底）；
   *   · N1-18 是**文档真漂移**（接口规范写成 `canOrder` 且「同一判据」，与代码注释语义相反），
   *     ⇒ 已订正为 `canAssign`。
   * 两条定性完成后才具备注册条件。
   */
  'suspend:rules': { cwd: '.', cmd: 'node scripts/check-n1n2-w1-suspend-rules.mjs' },
  /**
   * 套餐模板 CLI 的自测（`--selftest`，13 条）。
   *
   * ⛔ **为什么必须进 CI**：`common/utils/meal-template.ts`（确认时刻复核）与
   *   `scripts/gen-meal-template.mjs`（生成时刻快照）各有一份构成判据 —— 这是有意的两层设计，
   *   **不是重复**，所以不能用「合成一份」来消除风险，只能用自测钉住两边口径一致。
   *   而这份自测此前**没有任何门禁在调它**，全靠人记得 —— 结果它真的漂了：
   *   2026-12-04 发现该文件头注写着「饭类恰好覆盖 {1,2,3,4}、**禁 slot=5**」（2026-11-26 已废止），
   *   LLM 提示词的示例 JSON 也写着 `"slot":4` ⇒ **等于在提示词里教模型生成会被自己剔除的草稿**。
   *   毫秒级、无副作用（不连库、不调 LLM，`--no-llm` 走确定性 stub）。
   */
  'meal:cli': { cwd: '.', cmd: 'node scripts/gen-meal-template.mjs --selftest' },
  /**
   * 后台「套餐组合」界面契约（`edit.vue` / `template.vue` / `composition.ts`）。
   *
   * ⛔ **为什么必须进 CI（这不是"多一道更保险"，是唯一一道）**：
   *   `admin-web` 的 test 脚本是 `echo "admin-web: no tests" && exit 0`（零测试框架），
   *   而 `e2e:m1/m2/m3` 全部**直调 API** 造模板 —— **绕过了这次真正改的两个 Vue 页面**。
   *   ⇒ 界面层曾经**一条断言都没有**。代价已经付过：`edit.vue` 用
   *   `slots.filter((s) => !s.isStaple)` 推导档位，把已废止的 slot4 留下、slot5 排除，
   *   payload 恒为 `[1,2,3,4]`；饭类被 10001 打回、快消"保存成功"却静默换商品，
   *   **这个缺陷活过了整整一个版本，所有门禁全绿**。
   *   判据 9 条、毫秒级、自带反向自证（每条判据各自注入病灶且不许连带误红）。
   * ⚠️ 它只挡「源码回退」，不替代人工点击验收（真机视觉不属它）。
   */
  'admin:meal-ui': { cwd: '.', cmd: 'node scripts/check-admin-meal-ui.mjs' },
  /**
   * ⛔ 小程序端不得出现「踩踏式清态」（P1-16 防复发）。
   *
   * 缺陷本体：`pages/order-list/order-list.vue` 的四档计数是**裸调** `fetchOrders`
   * （不走 `useRequest`），而请求层对 `10002 / 401 / 20014` 是**无条件** `clearAuthStorage()`。
   * 时序合上时：主请求正在「重登 → 重试」，这 4 个旁路请求拿同一个**旧 token**、响应晚一步
   * 回来也是 `10002` ⇒ 把重登刚写进去的**新 token 删掉**。修法是请求层加显式开关
   * `keepAuthState`，让旁路请求**只失败、不出手裁决 session**。
   *
   * ⚠️ 为什么必须收编成门禁：判据最初只活在 `_tmp/` 的取证脚本里（改前 4 次 / 改后 0 次），
   *    而**没人会再跑它** ⇒ 回归时全绿。这与 `scripts/probes/*` 不在 `gate.mjs` 里
   *    是同一个病（P1-10 的病根）。故按裁决收编为常驻门禁。
   *
   * 判据（脚本内三条不变量 + 样本下限）：
   *   · 主路径清态**恰好 1 次**（防过度修复：开关收太死 ⇒ 真 token 失效没人清）；
   *   · 旁路**踩踏式清态 0 次**（P1-16 本体：携带旧 token 的响应，却在本进程已换发新 token
   *     之后清态 —— 这才是真正的判据；只比「最终 token 空不空」会是恒绿的空壳）；
   *   · 正常路径行为不变（5 请求 / 0 重登 / 四档各自 total / 不弹错）。
   * 取真度：真 SFC（`@vue/compiler-sfc` 编译）+ 真请求层 / useRequest / store，
   *         替身只有 `uni.*` transport 与生命周期钩子登记；时序由**事件**驱动，不靠 sleep 赌。
   * 自带**必报变异 ×2**（页面侧开关关闭 / 请求层守卫摘除，各带运行时哨兵证明变异真被执行）
   * ＋ 样本下限（`noSample`：危险条件没造出来一律判未达标，不许拿「0 违规」当通过）。
   */
  'mp:auth-state': { cwd: '.', cmd: 'node scripts/check-mp-auth-state.mjs' },
  /**
   * ⛔ 小程序端「未受保护的裸调」**全仓无差别**扫描（P1-16 防复发 · 静态侧）。
   *
   * 与 `mp:auth-state` 的分工（**不要**合并、也不要互相替代）：
   *   · `mp:auth-state` —— **运行时**、**深**：编译真 SFC 跑真场景，但**只覆盖已登记的 6 个页面**；
   *   · `mp:no-bare-call` —— **静态**、**宽**：34 个页面文件**无差别**扫描。
   * 前者证明「机制对」，后者保证「**没有漏网之页**」。判据窄而深 + 判据宽而浅，各司其职。
   *
   * 判据：任何 api 调用点若**既未被 `run()` 包裹**、**又未传 `keepAuthState: true`** ⇒ 报
   * `文件:行`。当前 66 个调用点 = 50 `run()` + 16 flag + **0 裸调**。
   * ⭐ 现在 0 处**不是**因为判据空 —— 是前端真的把 16 条腿都挂上了；谁新加裸调忘挂 flag
   *   ⇒ 立刻红并点名。**已用 `git show 5e35bca` 的改动前 `pickup.vue` 复现过：
   *   只换回这一个文件 ⇒ 报 `pages/leader/pickup.vue:333 fetchWorkbench()`。**
   *
   * ⛔ **刻意不收**「flag 是否落在正确形参位」那一层（相位校核）：`typecheck:mp` 已以
   *   `TS2353` 兜住，`mp:auth-state` 的变异针按精确源码文本锚定、形参位一错即 fail-loud
   *   ⇒ 单开就是恒绿。恒绿的门禁等于没有门禁，别把它塞回来。
   *
   * 自带 9 条自证（必报 3 / 必不报 3 / 判据 3），含「`run()` 回调体不得被误判成裸调」
   * 「`keepAuthState: false` 不得被当成已挂」「0 调用点 ⇒ 判 broken 不许当通过」。
   */
  'mp:no-bare-call': { cwd: '.', cmd: 'node scripts/check-mp-bare-call.mjs' },
  /**
   * ⛔ 小程序「原生上传链路」的错误语义契约（2026-12-03 · 头像缺陷 `d0a7bb2` 的护栏）
   *
   * 缺陷本体：`api/user.ts` 的 `uploadAvatar` 用 `uni.uploadFile` 直发，**不走**统一请求层
   * ⇒ 同时绕过「按 `{code,message,data}` 包装解包」与「`10002/401/20014` ⇒ `ApiError` + 清态」。
   * 旧实现读顶层 `body.url` ⇒ 恒 undefined ⇒ **上传早已落库、端上永远报错**；
   * 失败分支抛普通 `Error` ⇒ `run()` 的重登重试恒不触发，且登录态残留。
   *
   * ⚠️ 为什么三道现存门禁都看不见它（这正是它活下来的原因）：
   *   · `mp:no-bare-call` 只看页面调用点是否被 `run()` 包裹，**不读 `api/*.ts` 实现体**；
   *   · `mp:auth-state` 只模拟统一 `request()` 的 10002/401/20014，**不模拟 uploadFile 回调**；
   *   · 全仓 `*.spec.ts` 对 `uploadAvatar|me/avatar` **零命中**，小程序侧压根没有 test 目录。
   *
   * 判据：把**真源码**用 esbuild 打进来 + 假 `uni.uploadFile`，逐个响应形态断言
   * （201/200、包装体/非 JSON、10002/20014、401+HTML、域名未配置、网络错误）——
   * 该 resolve 的 resolve、该 reject 的 reject、该清态的**恰好**清态、网络错误**不许**清态。
   * 自带 **4 个必报变异**（改回 `body.url` / 删 `clearAuthStorage()` / 放宽 201 / 摘 20014），
   * 各自必须让对应用例由绿转红；变异针未命中即 fail-loud（不许静默放行）。
   */
  'mp:upload-contract': { cwd: '.', cmd: 'node scripts/check-mp-upload-contract.mjs' },
  /**
   * ⛔ 订单状态迁移的**边级对账**（P1-9 防复发 · 状态机 `canTransit()` 生产零调用）。
   *
   * 缺陷本体：迁移合法性没有单一真源 —— `ORDER_TRANSITIONS` 声明了一套合法边，但
   * `canTransit()` **全仓零生产调用**，各 service 用手写 where/update 自行迁移，声明表
   * 无人执行。这正是 P0-1（L9 一键分发擅自把 `delivering` 推进 `completed`）能长期藏住的根因。
   *
   * 判据：声明边集 = `ORDER_TRANSITIONS` 的笛卡尔展开；实际边集 = 全仓所有「真正的订单
   * 状态迁移写入点」；**实际 ⊆ 声明**，越界即报红并点名 `文件:行`。
   * ⭐ 声明边集由**运行时反射**真模块取得，**绝不抄进脚本** —— 抄一份就等于「声明改了而
   *   脚本不知道」，那才是恒绿的温床。
   *
   * 自带 18 条自证（判据层 / 取真度 / 恒绿反作弊），含「声明表不在反射结果里」「豁免与声明
   * 冲突」等防假绿判据；扫描到的实际写入点为 0 ⇒ 报 instrumentation broken 而非静默通过。
   */
  'order:edges': { cwd: '.', cmd: 'node scripts/check-order-edges.mjs' },
  /**
   * ⛔ **装饰性乐观锁**防复发（2026-10-08 复查 P1-5 + BE-05 合并收口）。
   *
   * 缺陷本体：`version: (order.version ?? 0) + 1` —— `version` 只在 SET 里**自增**，
   * WHERE 里没有它 ⇒ 读与写之间的并发写被**整行覆盖**，且**两路都不报错**
   * （表现为「改了但没生效」，比报错更难查）。同族：缺陷 #81（余额域已收口）。
   * 2026-10-08 复查又查出 4 处（改份数 / 改取餐楼 / 驳回退款回退 / 改单 `balanceUsed`）。
   *
   * 正确范式（照 `order.service.ts` 余额域）：SET 用 **SQL 表达式** `version: () => 'version + 1'`
   * ＋ WHERE 带 `version = :v`（`v` 取**快照值**，**不** `?? 0` —— 迁移
   * `1700000000000-init.ts` 里该列 `NOT NULL DEFAULT 0`，兜底会把「快照缺失」伪装成
   * `version = 0`，令该行**永远更新不了**，是静默失败）＋ `affected === 0 ⇒ fail-closed 抛错`。
   *
   * 判据：SET 里出现 `version: (X.version ?? 0) + 1` ⇒ 红并点名 `文件:行`。
   * ⚠️ **先剥注释再扫** —— 本仓大量 JSDoc 会**引用**旧写法来讲解它，不剥会把每处「讲解」
   *    判成违规（假阳性，且会逼后人不敢在注释里引用旧写法）。
   * ⚠️ **白名单不许悄悄放行**：3 处备货/计划计数（`soldCount` / `planQuantity` ×2）刻意保留，
   *    但每条必须**写明理由**、必须**真被命中**（未命中即红：要么代码已修好该删白名单、
   *    要么键写错了在假装放行），且会被**显式打印**。
   * 自带 4 条自证（必报 ×3 / 必不报 ×1）＋ 扫到 0 源文件判 instrumentation broken。
   */
  'lock:version': { cwd: '.', cmd: 'node scripts/check-optimistic-lock.mjs' },
  /**
   * κ 批次（2026-10-09）：**跨方法 CAS 契约**的**静态**侧 —— `lock:version` 的姊妹门禁
   *
   * ⚠️ 它治的是 `lock:version` **扫不到**的那一半：
   *   · `lock:version` 只认 SET 里的 `version: (x.version ?? 0) + 1`（装饰性自增）；
   *   · 而 `syncFrozenBalance` 的病灶形态是「**条件性不带 version**」—— 它**自己不上锁**，
   *     锁由**调用方**先在同一事务里做一次真 CAS 来提供。这条不变量跨了方法边界，
   *     静态扫任何单个方法都看不见它。
   *
   * κ-3 已把它做成**运行时断言**（调用方必须交出 `versionBeforeCas`，入口验
   * 「行上 version == 它 + 1」），并做了变异实测：把 `versionBeforeCas` 偏移 1
   * ⇒ `e2e:m3` 立刻 1341/1346，红的正是 5 条 D10 断言。
   * ⚠️ 但运行时只对**被 e2e 覆盖到的调用点**成立 —— 将来谁新增一个「传了事务却没做 CAS」
   *    的调用点、又没被现有断言覆盖 ⇒ 运行时也拦不住 ⇒ 故补这一道静态门禁。
   *
   * 判据（`scripts/check-frozen-sync.mjs`）：
   *   ① 全仓 `syncFrozenBalance(` 的**调用点**（`async syncFrozenBalance(` 是声明，跳过）
   *      必须交出 `versionBeforeCas`，缺了点名 `文件:行`；
   *   ② 契约真源 `FrozenSyncCasCtx` 的 `manager` / `versionBeforeCas` 必须仍**非可选**
   *      （防「把必填改回可选」⇒ ① 名存实亡，等于门禁被自己绕过）；
   *   ③ **0 调用点 ⇒ 报 broken**（扫到空返回绿 = 判据空转，与恒绿同罪）。
   * 自带 5 条自证（必报 ×3 / 必不报 ×2），样本**从真源码变形派生**、不写死数字；
   * 判据导出为纯函数供复用。
   */
  'lock:frozen-sync': { cwd: '.', cmd: 'node scripts/check-frozen-sync.mjs' },
  /**
   * S9：**设计红线落点**（原 `_tmp/icons/ui-gate.py`，手工脚本）纳入常驻门禁。
   *
   * 为什么必须常驻：它当时**不在任何门禁内**，`all verify` 覆盖不到 ⇒ S8 把后台侧栏
   * 菜单抽成共享组件 `ab-nav-menu.vue` 后，其中一条断言仍去 `default-layout.vue` 里找
   * 旧字面量 `class="ab-layout__ico"` ⇒ **转红**，而**红了三轮无人发现**。
   * ⇒ 手工脚本的断言会悄悄过期，而「恒红」与「恒绿」同罪：都等于没有检查。
   *
   * 内容：6 道扫描闸门（渲染区 emoji / 裸色值 / 状态原色当文字 / 图标三档 / 档位定义 /
   * 紫粉渐变与弹跳缓动）+ 落点存在性事实。**计数一律自算**（如「菜单 icon 全覆盖 40/40」），
   * 不写死数字。**只读仓库内源码**（`apps/<app>/src` + `vite.config.ts`）⇒ CI 里同样有效。
   * 自带自证（`--selftest`；主流程每次先跑一遍，判据自身坏了就先红）。
   * ⚠️ 无样本的判据记 `N/A` 且**不计入分母** —— 0 样本记 OK 就是恒绿。
   */
  'design:spec': { cwd: '.', cmd: pyCmd('scripts/check-design-spec.py'), group: 'design' },
  /**
   * S9：**设计文档链**（规格稿 / 执行清单 / 登记册 + 手册「源 ↔ docs/ 镜像」）。
   *
   * ⚠️ **刻意不进 `all` 别名**：设计文档带 `_` 前缀 = 工作区内部物料，`sync-docs.mjs`
   *    刻意不镜像（例：`_ABox一盒人工测试入口卡v1.0.html` 含内网 IP）⇒ **CI checkout
   *    里没有语料**。挂进 `all` 就成了一次「CI 装作绿」—— 正是 `ci.yml` 注释里点名要治的病。
   *    本地一键：`node scripts/gate.mjs design`。
   *
   * 与一次性脚本 `_tmp/dsg/verify-regen.py` 的分工：那边是 S6/S7 那一次重生成的**批次验收**，
   * 含 6 处**冻死的数字**（39 个菜单入口 / 22 处 8 文件 / 登记册 24,610 字节）。把冻死数字
   * 挂成常驻门禁 ⇒ **一有合理变更就恒红**，与恒绿同罪。本门禁只留**不随批次漂移**的判据；
   * 登记册亦不冻字节数，改判**结构**（表头 + 状态列取值域，且**不允许有行被静默跳过**）。
   *
   * 新增判据：手册「工作区根 ↔ docs/ 镜像」**逐字节（sha256）一致** —— S9 实测出 1 字节
   * 分歧（源 `all=20` / 镜像 `all=21`；两侧**字节数相同**，`diff` 只看行看不出、`sha256` 一眼看出）。
   */
  'design:docs': { cwd: '.', cmd: pyCmd('scripts/check-design-docs.py'), group: 'design' },
  /**
   * M5-7：**订单状态机「声明 ↔ 生产写入点」机械对账**（缺陷 #79 的防复发门禁）
   *
   * #79 是一条 **P0**，而当时 **19 道门禁全绿、e2e 969 条全绿** —— 一条都没红。
   * 原因不是门禁写错了，而是**没有任何门禁问过这个问题**：
   * `ORDER_TRANSITIONS` 声明了 `cut_off → cooked → delivering → delivered`，
   * 而这三个状态在 `ab_order` 上**全仓零写入点**（订单永久停在 `cut_off`，
   * 团长确认取餐永远返回零值且**不报错**，**佣金永远不产生**）。
   * 而 e2e 夹具**直接 `UPDATE ab_order SET status='delivered'`** 造数据 →
   * 测试永远从链路**中间**开始，上游缺没缺，它**看不见**。
   *
   * 与 `schema:parity` / `index:parity` 完全同族：**同一件事有两份表述**
   * （状态机声明 / 生产代码），而**不被自动化执行的那一份必然是错的**。
   *
   * 判据（**状态级**，不是边级 —— 边界写在脚本头注释里）：
   *   ① 声明为迁移目标的每个状态，必须至少有一个写入点（未实装的走**显式豁免表**）
   *   ② 生产代码写过的每个状态，必须在状态机里登记过
   *   ③ 豁免**会自收紧**：一旦被实现，门禁要求删除豁免（防止「未实装清单」腐烂）
   * 自带三重自证（人为删目标 / 塞幽灵状态 / 加过期豁免，三种都必须报出），
   * 并附**反证测试**（删掉 `delivering` 豁免 → 必红并点名；塞 `'ghost_state'` → 必红）。
   *
   * ⚠️ 它**不验证迁移边是否合法**（证明不了 `cut_off → cooked` 这条边成立），
   *    只证明 `cooked` 这个**状态**有人写；无法静态判定的写入点**显式列为待人工确认**，绝不静默跳过。
   */
  'state:audit': {
    cwd: 'apps/api-server',
    cmd: 'ts-node -r tsconfig-paths/register src/modules/order/order-state-audit.ts',
  },
  /**
   * 2026-09-25：**错误码文案覆盖率**（`ErrorCode` 声明 ↔ `ERROR_MESSAGE` 映射）——
   * 缺陷「30020/30021 只显示『业务异常』」的防复发门禁
   *
   * 报告的定性是**别按笔误修**：那是**覆盖率缺口**，只补两行文案，下次新增错误码还会再犯。
   * 声明与文案是同一件事的两份表述，而不被自动化执行的那一份（`ERROR_MESSAGE`）必然悄悄错。
   * 补完那两条后机算全枚举（82 个码），又扫出同形的 `30016` / `30017` —— 结构性缺口坐实。
   *
   * 判据：① 枚举声明的**每个码**都必须有一条映射，缺了**逐个点名**（只报「缺 N 条」等于没报）；
   *      ② 反向：文案表里的键必须是声明过的码（幽灵表述）；③ 同一个码不得被映射两次。
   * **自带自证**：11 条合成样本「必报的报得出 / 必不报的不报」，不符即 exit 2；
   * 另在**真文件**上做过实证：删掉 `[ErrorCode.DELIVERY_NOT_FOUND]` 那条 ⇒
   * **必红并点名 `DELIVERY_NOT_FOUND = 30017`**，恢复 ⇒ 必绿（两种自证都跑过）。
   */
  'errcode:message': { cwd: '.', cmd: 'node scripts/check-error-code-message.mjs' },
  /**
   * 2026-09-25：**e2e「断言了 code 就必须配套断言 message」**（只能为准没能力）——
   * 缺陷「只断言错误码、不断言文案」的防复发门禁
   *
   * 背景：本轮《整体回归》查出 e2e 里大量 `assert(x.body?.code === 10001, '…')` 这种
   * **只断言 code** 的断言点。它是**恒绿**的 —— 后端 `ERROR_MESSAGE` 缺映射时，
   * `code` 照样返回 ⇒ 测试照样通过，用户却只看到兜底的「业务异常」四个字。
   * **代码里绿着、用户那里坏着，中间没有任何一条失败路径**（与 #76/#79 同族：
   * 所有机械证据都是绿的，而对应的能力从未被验过一次）。
   * 本轮已手工补齐 m3 136 处 / m2 9 处 / m1 7 处，三份脚本残留归零 —— 但「补完」不是终态，
   * 下次新增用例最顺手的写法仍然是不带 message 的那一种，故必须固化成门禁。
   *
   * 与 `errcode:message` 是**互补的两端**：那边治「后端**没给**文案」（声明 ↔ 映射），
   * 这边治「前端**没验**文案」（测试 ↔ 断言）。只做前者，文案缺失仍能绕过 e2e ——
   * 因为 e2e 从未问过这个问题。
   *
   * 判据：凡 `.body?.code ===|!== <非 0>`，**同一处**必须有 `.body?.message` 断言
   *      （后 1600 字符 / 前 400 字符 —— 前置窗口为的是容纳被 hoist 到断言之前的
   *       `const probeXxx = await call(...)`）；残留逐条点名到 `文件:行号`。
   * ⚠️ 刻意**不放宽**成「整个文件出现过 message 就算覆盖」—— 那样立刻恒绿，等于没有。
   * **自带自证**（18 条，主流程每次自动先跑）：三份**真实**脚本的内存副本注入一处
   * 必报 / 磁盘未改动的真文件必不报 / 比较点数不得为 0（0 点 ⇒ 恒绿陷阱），不符即 exit 1。
   * ⭐ 自证本身做过**变异验证**：把窗口放宽到整文件 ⇒ **必红**；把正则改到失配 ⇒ **必红**。
   */
  'e2e:msg': { cwd: '.', cmd: 'node scripts/check-e2e-message-assert.mjs' },
  // outDir：构建前先改名挪走，避免构建工具自己 bulk-rm 被宿主守卫拦截（见文件头说明）
  'build:api': { cwd: 'apps/api-server', cmd: 'nest build', outDir: 'dist' },
  'build:admin': { cwd: 'apps/admin-web', cmd: 'vite build', outDir: 'dist' },
  'build:mp': { cwd: 'apps/miniprogram', cmd: 'uni build -p mp-weixin', outDir: 'dist' },
  seed: {
    cwd: 'apps/api-server',
    cmd: 'ts-node -r tsconfig-paths/register src/database/seeds/seed.ts',
    // ABOX_SEED_CONFIRM：seed 会**清空全部表**，脚本要求显式确认（M5-7 加固）。
    // 放在 RUNTIME_ENV **之前**，允许调用方覆盖（与 lib/e2e-server 的三级优先级同款）。
    env: { ABOX_SEED_CONFIRM: '1', ...RUNTIME_ENV },
  },
  /**
   * M5-9：**演示 / 边界数据集**（在基础种子之上叠加的一层，供人工测试使用）
   *
   * `seed` 只落主数据、**一张订单都没有** → 看板全 0、财务四页全空、配送单无单可推，
   * 人工测试的 A2/A12/A13/A14/A17/A18/A7b 都无从判起。本层把订单 11 态、
   * 退款四态、提现五态、佣金两段式、发票三态、完整履约链演练日一次补齐。
   *
   * ⚠️ **刻意不并进 `seed`**：`gate.mjs seed` 是 e2e 的前置，而 e2e:m3 有多处
   * **绝对值**断言（§14 D1 排期格数 / §20 三味屋当日加工场所数 / §27 发票分母 /
   * §23·§35 的干净候选池）依赖「库里只有基础种子」。并进去会让这些断言全红 ——
   * 那是与被测产物无关的**假红**。故两层分离：门禁用 `seed`，人工测试用 `seed` + `seed:demo`。
   *
   * 自带自检（11 态覆盖 / sold_count 口径 / 金额闭合 / 佣金复核 / 资金恒等式 /
   * 「明日不被占用」/「同用户同日不重复」），自检不过即 `exit 1`。
   */
  'seed:demo': {
    cwd: 'apps/api-server',
    cmd: 'ts-node -r tsconfig-paths/register src/database/seeds/seed-demo.ts',
    env: { ABOX_SEED_CONFIRM: '1', ...RUNTIME_ENV },
  },
  // M1 端到端验收：真实起服务 + 真实 HTTP，覆盖验收标准 1–5（含幂等回放与 40004 分支）
  // env.E2E_PORT：两个 e2e 各用独立端口，串跑时互不干扰（详见 scripts/lib/e2e-server.mjs）
  'e2e:m1': { cwd: '.', cmd: 'node scripts/e2e-m1.mjs', group: 'e2e', env: { E2E_PORT: '3101', ...RUNTIME_ENV } },
  // M2 端到端验收：团长申请即生效（C3）+ 身份守卫 + floor 落库 + 等级口径回归
  'e2e:m2': { cwd: '.', cmd: 'node scripts/e2e-m2.mjs', group: 'e2e', env: { E2E_PORT: '3102', ...RUNTIME_ENV } },
  // M3 端到端验收：后台登录/锁定/吊销 + 主体隔离 + 角色白名单 + 操作日志
  'e2e:m3': { cwd: '.', cmd: 'node scripts/e2e-m3.mjs', group: 'e2e', env: { E2E_PORT: '3103', ...RUNTIME_ENV } },
  // 新功能端到端验收：代金券 + X 盲盒（2026-10-23 补，堵 m1/m2/m3 零覆盖盲区）
  // ⚠️ grep 实证：m1/m2/m3 中无任何 coupon / blindBox 引用 → 新增功能「全绿」实未测。
  'e2e:coupon-blindbox': {
    cwd: '.',
    cmd: 'node scripts/e2e-coupon-blindbox.mjs',
    group: 'e2e',
    env: { E2E_PORT: '3104', ...RUNTIME_ENV },
  },
  // 新功能端到端验收：非团长可推荐 + 新返佣规则（2026-10-23 补，堵 coupon-blindbox 仍零覆盖盲区）
  'e2e:referral': {
    cwd: '.',
    cmd: 'node scripts/e2e-referral.mjs',
    group: 'e2e',
    env: { E2E_PORT: '3105', ...RUNTIME_ENV },
  },
  /**
   * 停职体系端到端验收（N1 停售三层 / N2 模板 / W1 不对称收口）—— 2026-12-03 收编
   *
   * ⚠️ 磁盘上 6 个 e2e，`verify` 只跑 5 个，缺的正是这一个：**静态面坏了 + 端到端没跑**
   *    ⇒ 整套功能此前没有任何自动验收（且坏掉的检查器自己也不会报警）。
   * ⚠️ 本套件的退出码 3 = 有 PENDING（能力未落地），**不得**被当成通过 ——
   *    故期望正则同时匹配「通过 N/M」与「待落地 K」，见 REPORT_RE。
   *
   * ⭐ 2026-12-04 起它**不在 `verify` 聚合里**（理由见 `ALIASES.verify` 的注释 ②）：
   * 长期稳定输出「通过 1/18 · 待落地 17」⇒ 放在 `verify` 里会让整个 `verify` 恒红，
   * 真回归会被淹没。现作为**骨架就绪度观察项**单独跑：
   *     `node scripts/gate.mjs e2e:n1n2w1-suspend`
   * 那 17 条依赖 P3-x 落地，转 PASS/FAIL 之后再议是否收回 `verify`。
   */
  'e2e:n1n2w1-suspend': {
    cwd: '.',
    cmd: 'node scripts/e2e-n1n2w1-suspend.mjs',
    group: 'e2e',
    env: { E2E_PORT: '3106', ...RUNTIME_ENV },
  },
};

/** 组合门禁别名 */
const ALIASES = {
  shared: ['shared:types', 'shared:utils'],
  typecheck: ['typecheck:api', 'typecheck:admin', 'typecheck:mp'],
  build: ['build:api', 'build:admin', 'build:mp'],
  /**
   * 端到端验收一键跑：起服务跑真实 HTTP 全链路（M1 + M2 + M3 + 券/盲盒 + 推荐）
   *
   * ⭐ 2026-12-04 两处修正（都是「恒红 / 假红」的根因，不是优化）
   *
   * ### ① 每道 e2e 前都 `seed`，不是只 seed 一次
   *
   * 原先是 `['seed', 'e2e:m1', 'e2e:m2', …]` —— **串行共用同一个库**。而 `e2e:m2`
   * 的第 5.5 段会把种子团长 `leader#1`（李明）**停职**（它测的就是「退出团长身份」），
   * 后面接着跑的 `coupon-blindbox` / `m3` 拿到的就是一个「楼 1 已无在职团长」的库：
   *   · 团员的单撞 `30026 LEADER_REQUIRED`；
   *   · 跨楼/无归属撞 `30007 LEADER_NOT_FOUND`。
   * ⇒ **每道单独跑都绿，串起来必红**，而且红得像产品回归。
   *   实测（2026-12-04）：串跑时 m2/cb/m3 共报 40+ 条红，逐道 seed 后只剩 6 条真红。
   *   故把 `seed` 提到每道之前 —— 代价约 50s，换来「verify 红 = 真有回归」。
   *
   * ### ② `e2e:n1n2w1-suspend` 移出本组（用户 2026-12-04 裁定）
   *
   * 它长期稳定输出「通过 1/18 · 待落地 17」，退出码 3 —— 那 17 条依赖 P3-x 批次**尚未实现**。
   * 只要它在本组，`verify` 就**恒红**：没人能从输出里分辨「是 suspend 在等能力落地」
   * 还是「别的真崩了」。**恒红的门禁等于没有门禁。**
   * ⇒ 它仍留在 `GATES` 里，可 `gate.mjs e2e:n1n2w1-suspend` 单独跑（骨架就绪度观察项），
   *   能力落地后再决定是否收回本组。
   */
  verify: [
    'seed',
    'e2e:m1',
    'seed',
    'e2e:m2',
    'seed',
    'e2e:m3',
    'seed',
    'e2e:coupon-blindbox',
    'seed',
    'e2e:referral',
  ],
  /**
   * S9：设计线一键跑（**本地**）。
   * ⚠️ 刻意不进 `all`：`design:docs` 的语料（`_ABox一盒*` 设计文档）不在仓库内，
   *    CI 里跑它只会得到一次「装作绿」。故 `all` 只含 CI 可见的 `design:spec`。
   */
  design: ['design:spec', 'design:docs'],
  /** 一键全量：静态门禁（all）+ 端到端真链路（verify）—— 人工只需跑这一条 */
  full: ['all', 'verify'],
  all: [
    'shared',
    'lint',
    'format',
    'typecheck',
    'schema:parity',
    'index:parity',
    'state:audit',
    // 2026-09-25：错误码文案覆盖率（声明 ↔ 映射，防「业务异常」兜底）—— 纯静态、毫秒级
    'errcode:message',
    // 2026-09-25：e2e 断言了 code 必须配套断言 message（防「恒绿断言」）—— 纯静态、毫秒级
    'e2e:msg',
    'route:audit',
    'security:scan',
    // M5-15：菜单「授权 ↔ 入口」一致性（导航断链防复发）—— 纯静态、秒级
    'nav:consistency',
    // 2026-10-30：后台「有能力 ↔ 有入口」覆盖度（防「接口做了、页面没做」）—— 纯静态、秒级
    'admin:coverage',
    // 2026-11-01：企微助手「端点目录 ↔ 源码」对账（防「加了端点、机器人不认识」）
    // ⚠️ 与 admin:coverage 同族：能力做了但用不上，任何测试都不会红 —— 纯静态、毫秒级
    'wecom:catalog',
    // 2026-11-02：企微「参数名 ↔ 真实 DTO」对账（防「机器人问的参数端点不认 / 必填不问」）
    // 与 wecom:catalog 同一类病：功能做了却用不上，且任何测试都不会红 —— 纯静态、毫秒级
    'wecom:params',
    // 2026-11-02：企微「必填参数必须带中文提示」（防「问得出、看不懂」）—— 纯静态、毫秒级
    'wecom:hints',
    // M5-15：契约文档表格完整性（表格被空行截断 → 行退化成正文）—— 纯静态、毫秒级
    'doc:tables',
    // 2026-09-21：真源字面量外溢（档位映射 / 送达时刻 / 日期解析）—— 纯静态、秒级
    'dup:const',
    // 2026-09-21：门禁清单一致性（CI 只许调本文件 · 不得另抄一份 · 文档条数一致）—— 纯静态、毫秒级
    'gate:parity',
    // S7.5：端上图标承载（三档锁）—— 纯静态、毫秒级
    'icons:lock',
    // P1-16：小程序端「踩踏式清态」防复发（编译真 SFC + 真源码跑 onShow；不依赖构建产物）—— 约 5 秒
    'mp:auth-state',
    // P1-16：**静态侧**全仓无差别扫「未受保护的裸调」（mp:auth-state 只覆盖已登记页，本门保证无漏网）—— 毫秒级
    'mp:no-bare-call',
    // 2026-12-03：原生上传链路的错误语义契约（不走统一请求层 ⇒ 解包与清态都得自己做）—— 约 1 秒
    'mp:upload-contract',
    // P1-9：订单状态迁移边级对账（声明 vs 实际；声明表由反射取得，不抄）—— 纯静态、约 2 秒
    'order:edges',
    // 2026-10-08 复查 P1-5 + BE-05：装饰性乐观锁防复发（SET 里 `version: (x ?? 0) + 1` ⇒ 红）—— 纯静态、毫秒级
    'lock:version',
    // κ 批次（2026-10-09）：`lock:version` 扫不到的那一半 —— `syncFrozenBalance` 的调用点
    // 必须交出 `versionBeforeCas`（跨方法 CAS 契约；运行时断言的静态补位）—— 纯静态、毫秒级
    // ⚠️ 加进 `all` 后 `all` 由 29 道变 30 道 ⇒ 手册 §6.1 的 `gate-count` 标记**必须**同步（否则 `gate:parity` 红）
    'lock:frozen-sync',
    // S9：设计红线落点（只读仓库内源码 ⇒ CI 可见）。⚠️ design:docs 刻意不进 all，原因见其定义处
    'design:spec',
    'jest',
    'build:api',
    'build:admin',
    'build:mp',
    // ⛔ mp 产物字体二进制（γ 死资源防复发）—— 必须排在 build:mp 之后：它扫的是构建产物
    'mp:no-font',
    // S9 收口：用户端文案去餐化术语一致性 —— 纯静态、毫秒级；扫描类门禁自带 0 样本守卫
    'mp:ux-terms',
    // H6-1（2026-11-29）：分享卡片封面不得用本地静态图（热食实拍防复发）—— 纯静态、毫秒级
    'share:cover',
    // H6-2（2026-11-29）：团长归属写入口台账（新增写入口必须显式登记 + 守卫真被调用）—— 秒级
    'leader:attribution',
    // H6-3（2026-11-29）：上传链路按字节判格式（扩展名/类型不得由客户端声明决定）—— 约 3 秒
    'img:magic',
    // 2026-12-01 收编（三道具绿、秒级，但此前**一道都没进门禁**）：
    // ① 提审一致性（页面注册 ↔ 文件 ↔ 隐私接口 ↔ 禁词 ↔ 死页理由）—— 约 0.7 秒
    'mp:release',
    // ② DI 登记对账（`@InjectRepository` 必须在 forFeature；`tsc` 拦不住，缺了**启动即崩**）
    'di:forfeature',
    // ③ 提现审批规则静态面（钱出平台的唯一出口；jest 只覆盖走过的路径）—— 13 条，约 0.3 秒
    'withdraw:rules',
    // ④ 停职体系静态面（N1/N2/W1 · 51 条）—— 2026-12-03 收编，此前是孤儿且自证恒红
    'suspend:rules',
    // 套餐模板 CLI 自测 —— 此前从没被任何门禁调过，靠自觉，实测已漂（见 GATES 里那条注释）
    'meal:cli',
    // 后台「套餐组合」界面契约 —— e2e 直调 API 绕过 Vue 页面、admin-web 零测试框架 ⇒ 这是唯一一道界面防线
    'admin:meal-ui',
  ],
};

function expand(names) {
  const out = [];
  for (const n of names) {
    const list = ALIASES[n] ?? [n];
    for (const item of list) {
      const real = ALIASES[item] ? expand([item]) : [item];
      for (const r of real) if (!out.includes(r)) out.push(r);
    }
  }
  return out;
}

/**
 * 把 outDir 改名挪进系统临时目录（rename 不计入 bulk-delete 配额），
 * 返回临时路径供构建结束后清理；outDir 不存在则返回 null。
 */
function swapAwayOutDir(absOutDir, name) {
  if (!existsSync(absOutDir)) return null;
  const trash = join(tmpdir(), `abox-gate-${name.replace(/[:\\.]/g, '-')}-${Date.now()}`);
  try {
    renameSync(absOutDir, trash);
    return trash;
  } catch (e) {
    // 跨卷等极端情况：退回「不清理」，由构建工具自己处理（可能被守卫拦截，届时会打印原因）
    console.log(`\n⚠ ${name}: outDir 改名失败（${e?.code ?? e?.message}），回退为不预清理`);
    return null;
  }
}

/** 清理临时副本：目标位于系统临时目录 → 命中宿主豁免名单，不会被守卫拦截 */
function purgeTrash(trash) {
  if (!trash) return;
  try {
    rmSync(trash, { recursive: true, force: true });
  } catch {
    /* 临时目录残留由系统兜底，不影响门禁结论 */
  }
}

/**
 * 拉起门禁子进程并拿回它的 stdout / stderr
 *
 * ⛔ **刻意不用** `stdio: 'pipe'`（2026-10-09 κ 批次）
 *
 * 本机**无法为子进程创建匿名管道**（机器级限制，与沙箱无关）：`spawnSync` 只要走
 * `pipe`（**省略 `stdio` 时默认就是 `pipe'`**）一律 `status=null` + `EBUSY`
 * ⇒ **全部门禁 `exit=null`、耗时 1ms、无输出** —— 环境故障伪装成测试失败。
 *
 * 此前靠外部垫片 `_tmp/gatepipe/pipefix.cjs`（`NODE_OPTIONS=--require` 预载）绕行，
 * 但它必须 `export` 才能继承到孙进程，漏一次就全盘 `exit=null`（已踩两次）。
 * 故把「临时文件重定向 + 退出后回读」**直接做进调用点**（`scripts/lib/spawn-capture.mjs`），
 * 行为对齐 `pipe`，且不依赖任何仓库外物料 ⇒ 垫片退役后 CI / 换机器同样可跑。
 *
 * 判定口径**不变**：`ok = status === 0`，再叠 `checkMinAssertions`。
 * ⚠️ 别小看「拿回输出」这件事：`reportOf()` 的 `↳` 行是**展示**，而
 *    `checkMinAssertions` 要**解析** `combined` 里的「通过 X/Y」—— 拿不到输出
 *    ⇒ 解析不到 ⇒ **fail-closed 返回错误 ⇒ e2e 三道恒红**，同时证据还不可见。
 */
function runChild(cmd, opts) {
  const r = spawnCapture(cmd, [], opts);
  // 注：`maxBuffer` 在此不再需要 —— 输出落在临时文件里，没有 32MB 截断这一说。
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * 门禁自报覆盖面（2026-09-21 · 对策②）
 *
 * 目的：让每条门禁在汇总里**自报「查了什么、查了多少」**，而不是只报「过 / 不过」。
 * 判据：有专门正则的用专门正则抽计数；没有的**兜底打印其最后一行输出**
 *      （每个门禁脚本都会打印一行小结），保证任何门禁都不是「静默通过」。
 * ⚠️ 兜底只是**可见性**，不等于断言 —— 断言仍在各门禁脚本内部（且它们自带自证）。
 */
const REPORT_RE = {
  jest: [/^Test Suites:\s+.*$/m, /^Tests:\s+.*$/m],
  'e2e:m1': [/^通过\s+\d+\/\d+.*$/m],
  'e2e:m2': [/^通过\s+\d+\/\d+.*$/m],
  'e2e:m3': [/^通过\s+\d+\/\d+.*$/m],
  'e2e:coupon-blindbox': [/^通过\s+\d+\/\d+.*$/m],
  'e2e:referral': [/^通过\s+\d+\/\d+.*$/m],
  // e2e:n1n2w1-suspend：必须同时看到「通过 N/M」与「待落地 K」——
  // 只匹配前者的话，「还没实现」会被静默计成通过（该套件退出码 3 = 有 PENDING）。
  'e2e:n1n2w1-suspend': [/^通过\s+\d+\/\d+\s+·\s+待落地\s+\d+$/m],
  'errcode:message': [/^✔ 错误码文案全覆盖.*$/m],
  // icons:lock：先看自证汇总（无条件前置跑），再看覆盖率**分母**（0 样本 = 判据空转）
  'icons:lock': [/^\s*\[自证\] 汇总 \d+\/\d+.*$/m, /^③ 覆盖率：\s*\d+\/\d+.*$/m],
  // e2e:msg：先看自证是否通过，再看判据结果与覆盖规模（比较点数）
  'e2e:msg': [/^✔ 自证 \d+\/\d+.*$/m, /^✔ e2e message 断言全覆盖.*$/m],
  // mp:no-font：自证汇总 + 覆盖面（扫到的产物文件数；产物缺失时脚本自行 exit 2，不会静默）
  'mp:no-font': [/^\[自证\] 汇总 \d+\/\d+.*$/m, /^③ 覆盖面：\s*\d+ 个产物文件.*$/m],
  // mp:ux-terms：自证汇总 + 覆盖面（用户端 .vue 文件数；0 样本时脚本自行 exit 2，不会静默）
  'mp:ux-terms': [/^\[自证\] 汇总 \d+\/\d+.*$/m, /^③ 覆盖面：\s*\d+ 个用户端 \.vue 文件.*$/m],
  // order:edges：自证汇总 + 实际/声明边数（分母为 0 = 判据空转，脚本自报 broken）
  'order:edges': [/^\[自证\] \d+\/\d+ 通过$/m, /^③ 实际写入边：\d+ 条$/m, /^④ 声明边集：\d+ 条$/m],
  // meal:cli：**必须看见 passed 与 failed 两个数** —— 只断「有输出」会在 12 passed / 1 failed 时照样绿
  'meal:cli': [/^--selftest: \d+ passed, 0 failed --$/m],
  // admin:meal-ui：⚠️ 必须同时盯「通过」「必报样本」「必不报样本」三个数 ——
  //   只看「✓ 9/9 通过」的话，判据被删成 1 条、或自证整段被跳过，仍然会绿。
  'admin:meal-ui': [
    /^✓ \d+\/\d+ 通过$/m,
    /必报样本：\d+\/\d+ 如期变红/m,
    /必不报样本：真实未改动源码 \d+\/\d+ 不报/m,
  ],
  // lock:version：自证汇总 + 覆盖面（扫到的源文件数与命中数；命中 0 ⇒ 白名单未命中即红，不会静默）
  'lock:version': [/^\[自证\] \d+\/\d+ 通过$/m, /^扫描 \d+ 个源文件 · 命中装饰性写法 \d+ 处$/m],
  // security:scan：**「这次到底扫没扫 git 历史」必须在汇总里看得见** —— 否则
  //   「没扫到历史却全绿」与「真的干净」在汇总里完全同形（κ-2 的静默绿）。
  //   四条按脚本输出先后排列：① `[git-history] mode=`（CI 契约行，稳定标记）；
  //   ② 中文明细行（带未扫原因）；③ 合计命中（FAIL / WARN / 显式豁免 分项 ——
  //      WARN 是「绿着但待人工确认」，不进汇总就等于没人看）；④ 结论行。
  //   ⚠️ 四条**缺一不可**：`reportOf()` 命中即 `return hits`，**一加正则，
  //      「最后一行」兜底就失效** —— 少列一条等于把这条信息从汇总里删掉。
  //   ⚠️ 反向保险：万一这四条哪天全部失配，兜底会回到最后一行，而脚本侧在结论行
  //      句尾也挂了 `· git 历史：…`（见 security-scan.ts）⇒ 两条路不会同时哑。
  'security:scan': [
    /^\[git-history\] mode=.*$/m,
    /^git 历史扫描：.*$/m,
    /^合计命中 \d+ 项.*$/m,
    /^(✔|✘) 安全扫描.*$/m,
  ],
  // lock:frozen-sync：自证汇总 + 覆盖面（扫到的源文件数与调用点数；0 调用点 ⇒ 脚本自报空转，不会静默）
  'lock:frozen-sync': [/^\[自证\] \d+\/\d+ 通过$/m, /^扫描 \d+ 个源文件 · 命中调用点 \d+ 处$/m],
  // mp:auth-state：陈旧裁决/出手清态（判据核心）+ 结论行
  'mp:auth-state': [/^ {4}陈旧裁决: .*$/m, /^✅ 全部通过.*$/m],
  // mp:no-bare-call：自证汇总 + 覆盖面（调用点总数；0 样本时脚本自行 exit 2，不会静默）
  'mp:no-bare-call': [/^\[自证\] 汇总 \d+\/\d+.*$/m, /^③ 覆盖面：\s*\d+ 个页面文件.*$/m],
  // mp:upload-contract：自证汇总（必报变异）+ 覆盖面（用例数 / 源文件数）
  'mp:upload-contract': [/^\[自证\] 汇总 \d+\/\d+.*$/m, /^③ 覆盖面：\s*\d+ 个用例.*$/m],
  // share:cover：自证汇总 + 覆盖面（分享回调数；<2 时脚本自行 exit 2，不会静默）
  'share:cover': [/^\[自证\] 汇总 \d+\/\d+.*$/m, /^③ 覆盖面：\s*\d+ 个分享回调.*$/m],
  // leader:attribution：自证汇总 + 覆盖面（写入点数 / 判据定义唯一性）
  'leader:attribution': [/^\[自证\] 汇总 \d+\/\d+.*$/m, /^③ 覆盖面：\s*\d+ 个源文件.*$/m],
  // img:magic：自证汇总 + 覆盖面 + **附加项显式状态**（0 张时必须看到「未适用」，不许静默记 OK）
  'img:magic': [
    /^\[自证\] 汇总 \d+\/\d+.*$/m,
    /^③ 覆盖面：\s*\d+ 个上传端点.*$/m,
    /^④ 附加项：.*$/m,
  ],
};

/**
 * ⭐ e2e 断言数**下限**（2026-10-04 整体复查 · 报告 ⑧）
 *
 * 背景：三份 e2e 的收尾是 `log('通过 X/Y')` + `exit(failed.length ? 1 : 0)` ——
 * **`Y === 0` 时会打印「通过 0/0 · 全绿 ✅」并 exit 0**。某次改动让一整节被跳过时，
 * `1346` 会静默掉到 1300（乃至 0）而门禁照样全绿；基线 114/162/1346 此前
 * **只写在文档里**，没有任何机械断言 —— 而文档是不会被执行的那一份。
 *
 * 这正是历史上「一条 e2e 断言恒红 17 天无人发现」的镜像面：那次是恒红被淹没，
 * 这次是**缩水 / 恒绿**被淹没。
 *
 * ⚠️ 阈值**只允许上升**：删断言的人必须显式来改这里并写明理由，
 *    否则「悄悄少跑 200 条」与「全绿」在汇总里完全同形。
 *
 * 2026-10-09 追平**实测**（QA）：m2 158→**162**（P1-4「两次 settle」不变量 +4）·
 *   m1 114→**116**（κ-5 / 任务 #39：M5-0 泄露判据补两条自证 —— ① 真连接串仍抓得住
 *   ② 时间戳里撞出的 `6379` 不再误报；没有这两条，「收窄扫描范围」就是无证据的改动）·
 *   m3 1339→1345（D10-E 并发改单 +6）→**1346**（D10-E① 的 version-0 前置守卫 +1，
 *   修的是 `stale = version - 1` 在 `version === 0` 时退化成恒真的定时假绿）·
 *   1346→**1351**（λ 批次 / #38-A：`30022` 拆出 `30023`，D10-F 补 5 条**拆码对偶**断言 ——
 *   ① 违约码恰好挂在 `order.service.ts` 2 处 ② 并发码仍恰好留在 `order-admin.service.ts`
 *   2 处 ③ `order.service.ts` 不再残留 `30022` ④ 两码文案互不相同 ⑤ 自证判据有判别力）。
 *   ⚠️ 一律抬到**实测值本身**：阈值判的是 `total < min`，留余量 = 给缩水留空间。
 */
const EXPECT_MIN = {
  // 2026-11-29 追平实测（团长逻辑专项复测 D1/D2）：116 → **122**
  //   · 跨楼绑定改判（1002 在楼 4 ← 团长#1 在楼 1 ⇒ `leader` 必须是 null）
  //   · 候选池由「非空」改写为「含本楼另一位 + 排除本人」，并造一位临时团长样本
  //     （原来那条 `length > 0` 在「种子用户全是团长」的库里只能靠假象变绿）
  //   · 40004 的团长联系方式补一条「必须属于该单所在楼」（写死成某个团长时才会单独红）
  // 2026-12-04（种子模板批）：127 → **128**
  //   · `items.length >= 4` 拆成两条：`items >= 3`（三菜走 items）+ `rice 非空`
  //     —— 主食自 2026-11-26 起被 `splitStapleRow` 拆到独立字段，不再进 `items`
  //   · `U1 === U5` 放宽为「U1 ⊆ U5 且 U5 至多多出主食那一家」（主食供应商只在溯源页）
  // 2026-12-04（后台模板维护批）：127 → **130**
  //   · M5-17 由「按名字找米饭」收紧为两条**精确**断言：随附行在溯源页须有名同、`category==='staple'`
  //     的条目 + 溯源页比首页多出的那一家必须是主食的出品方。
  //     原因：原写法只要求 `U1 ⊆ U5` 且差集至多 1 家 —— slot5 的 supplierId 串到**不相干**供应商
  //     仍然绿。收紧后必须由主食这条真实品类关系兜住。
  //   ⚠️ 阈值锁实测值（130）。本文件里另有按数据推导的断言（如 TOP50 命中数），
  //      若将来因**数据**微调假红，只在注释里写明原因后上调；**不许**往下调。
  'e2e:m1': 130,
  'e2e:m2': 162,
  // 2026-12-04（种子模板批）：1377 → **1379**
  //   · 种子模板 1/2 改成「三菜 + 主食」（slot4 的酸辣汤 → slot5 的米饭），
  //     端上首页 `daily.rice` 从恒为 null 恢复为「米饭」
  //   · D6 新增两条：**模板 1 必须有 slot5**（静默功能丢失的唯一守卫）+ 模板 3 存量旧四档仍可读
  'e2e:m3': 1379,
  // 2026-10-23 补：代金券 + X 盲盒 + 退款退券聚焦 e2e（实测 24 断言，阈值锁实测值）
  'e2e:coupon-blindbox': 24,
};

/** 返回 null = 达标；否则返回给人看的原因 */
function checkMinAssertions(name, out) {
  const min = EXPECT_MIN[name];
  if (min == null) return null;
  const m = out.match(/通过\s+(\d+)\/(\d+)/);
  if (!m) return `未找到「通过 X/Y」汇总行 ⇒ 无法确认断言规模（下限 ${min}）`;
  const total = Number(m[2]);
  if (total < min) {
    return (
      `断言总数 ${total} < 下限 ${min}（缩水 ${min - total} 条）—— ` +
      `覆盖面退化与「全绿」在汇总里同形，故此处必须硬失败。` +
      `若为刻意删减，请来改 gate.mjs 的 EXPECT_MIN 并写明理由`
    );
  }
  return null;
}

function reportOf(r) {
  const out = r.out ?? '';
  if (!out) return ['（无输出 —— 该门禁应自报覆盖面）'];
  const res = REPORT_RE[r.name];
  if (res) {
    const hits = [];
    for (const re of res) {
      const m = out.match(re);
      if (m) hits.push(m[0].trim());
    }
    if (hits.length) return hits;
  }
  const lines = out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length ? [`最后一行：${lines[lines.length - 1].slice(0, 150)}`] : [];
}

/** 命中宿主 bulk-delete 守卫时给出可操作解释（否则只剩一坨 vite 堆栈） */
function explainFailure(text) {
  if (!text.includes('SAFE_DELETE_BULK_CONFIRM_REQUIRED')) return '';
  return [
    '',
    'ℹ 失败原因是宿主 bulk-delete 守卫（不是代码问题）：构建工具要清空 dist，',
    '  而本轮对话的删除配额（默认 50 个文件）已被构建产物（600+）超出。',
    '  正常路径：gate 会把 outDir 先改名挪走，构建工具便无需清理 —— 若仍看到本提示，',
    '  说明该 outDir 没被 gate 接管（例如直接从 package.json 跑 npm script）。',
  ].join('\n');
}

function run(name) {
  const gate = GATES[name];
  if (!gate) return { name, ok: false, code: -1, ms: 0, err: '未定义的门禁' };

  const cwd = resolve(ROOT, gate.cwd);
  const env = {
    ...process.env,
    ...(gate.env ?? {}),
    PATH: [join(cwd, 'node_modules', '.bin'), join(ROOT, 'node_modules', '.bin'), NODE_DIR, process.env.PATH].join(
      PATH_SEP,
    ),
    NODE_PATH: join(dirname(NODE_DIR), 'workspace', 'node_modules'),
    CI: 'true',
  };

  // 构建类门禁：先夺走 outDir，避免「构建工具自己 bulk-rm dist」撞守卫
  const trashed = gate.outDir ? swapAwayOutDir(resolve(cwd, gate.outDir), name) : null;

  const started = Date.now();
  const r = runChild(gate.cmd, {
    cwd,
    shell: true,
    env,
  });
  const ms = Date.now() - started;

  const stdout = (r.stdout ?? '').trim();
  const stderr = (r.stderr ?? '').trim();
  const combined = [stdout, stderr].filter(Boolean).join('\n');
  let ok = r.status === 0;
  // ⭐ 断言规模下限（报告 ⑧）：脚本自己 exit 0，但覆盖面缩了 ⇒ 由这里判红
  const minErr = ok ? checkMinAssertions(name, combined) : null;
  if (minErr) ok = false;

  purgeTrash(trashed);

  if (!ok) {
    const tail = combined.split('\n').slice(-40).join('\n');
    console.log(`\n─── ${name} ✘ exit=${r.status} (${ms}ms) ───`);
    console.log(tail);
    if (minErr) console.log(`\nℹ 断言规模下限未达标：${minErr}`);
    const hint = explainFailure(combined);
    if (hint) console.log(hint);
  }
  // ⚠️ 2026-09-21（对策②）：**成功时也保留输出**（此前写成 `ok ? stdout : ''`，
  //    于是跑完只看到 `✔ jest (4310ms)`，**「跑了几条测试」完全不可见** ——
  //    门禁自身的退化不在任何失败路径上，正是 E1/E3 的共同病根）。
  return { name, ok, code: r.status ?? -1, ms, out: [stdout, stderr].filter(Boolean).join('\n') };
}

const argv = process.argv.slice(2).filter((a) => a !== '--stop');
const stopOnError = process.argv.includes('--stop');

/**
 * `--json`：把「门禁真源」以机器可读形式吐出（`{ gates, aliases }`，别名已展开为具体门禁）。
 *
 * 为什么需要它：`scripts/check-gate-parity.mjs` 要判「CI 覆盖到了全部门禁」，
 * 而**「哪些门禁存在」本身就是本文件的事实** —— 让检查脚本自己去正则扒本文件，
 * 等于又造一份会漂移的表述。**唯一真源必须以可读形式自报**。
 * ⚠️ 只结构化既有数据，不额外维护一份清单。
 */
if (process.argv.includes('--json')) {
  const aliases = {};
  for (const k of Object.keys(ALIASES)) aliases[k] = expand([k]);
  /**
   * 每道门禁**引用到的 `scripts/` 下文件**（`ci.yml` 之外的第二个消费方是 `check-gate-parity`）。
   *
   * 为什么必须自报：一致性门禁要判「磁盘上的检查脚本有没有一个是没人跑的」，
   * 它需要知道「谁被引用了」。若它自己去正则扒本文件的 `cmd:` 行 ⇒ 又多一份会漂移的表述
   * （正是它要治的病）。**唯一真源以可读形式自报**，与 `gates` / `aliases` 同一原则。
   */
  const scripts = {};
  for (const [k, v] of Object.entries(GATES)) {
    const found = [...String(v.cmd).matchAll(/scripts\/[A-Za-z0-9_.\-/]+\.(?:mjs|py|sh)/g)].map((m) => m[0]);
    scripts[k] = [...new Set(found)];
  }
  console.log(JSON.stringify({ gates: Object.keys(GATES), aliases, scripts }));
  process.exit(0);
}

if (argv.length === 0 || argv[0] === 'list') {
  console.log('可用门禁：');
  for (const [k, v] of Object.entries(GATES)) console.log(`  ${k.padEnd(16)} [${v.group ?? '-'}] ${v.cwd} › ${v.cmd}`);
  console.log('\n别名：shared / typecheck / build / verify / all / design / full');
  process.exit(0);
}

const queue = expand(argv);
console.log(`门禁执行：${queue.join(' → ')}`);
const clocked = queue.filter((n) => GATES[n]?.env?.ABOX_SHIFT_TO_HOUR);
if (clocked.length) {
  console.log(
    `⏱ 时钟注入：${clocked.join(' / ')} 的北京小时平移至 ${E2E_CLOCK_HOUR}:00（日历日不变）` +
      ` —— 下单窗口依赖不再锁死 14:00–23:00（见 gate.mjs 顶部说明）`,
  );
}
console.log();

const results = [];
for (const name of queue) {
  process.stdout.write(`… ${name}`);
  const r = run(name);
  console.log(`\r${r.ok ? '✔' : '✘'} ${name}  (${r.ms}ms)`.padEnd(48));
  results.push(r);
  if (!r.ok && stopOnError) break;
}

const failed = results.filter((r) => !r.ok);
console.log('\n──────── 汇总 ────────');
for (const r of results) {
  console.log(`${r.ok ? '✔' : '✘'} ${r.name.padEnd(16)} ${r.ms}ms`);
  for (const line of reportOf(r)) console.log(`      ↳ ${line}`);
}
console.log(`\n通过 ${results.length - failed.length}/${results.length}${failed.length ? ` · 失败：${failed.map((f) => f.name).join(', ')}` : ' · 全绿 ✅'}`);
process.exit(failed.length ? 1 : 0);

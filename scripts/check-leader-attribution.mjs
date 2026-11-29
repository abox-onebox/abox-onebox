#!/usr/bin/env node
/**
 * ⛔ 团长归属「写入口台账」门禁 —— 2026-11-29 H6 防复发闸门
 *
 * ## 为什么需要它
 * 归属判据 `common/utils/leader-scope.ts` 本身是对的，但**判据存在 ≠ 每条写入路径都调用它**。
 * 2026-11-29 已经因此漏过一次：团长扫**自己的**邀请码，`bindInvite` 里没有 `isSelfLeader`
 * 守卫，于是 `patch.teamLeaderId = leader.id` 把自己写成了「跟随自己」——候选池里出现自己、
 * 自购还要算佣金。修法是加守卫，但**下次新增一个写入口，同样的事会再发生一次**：
 * 编译不报错、e2e 覆盖不到、单测不会红。这正是本项目最贵的那类缺陷（「所有机械证据都是绿的」）。
 *
 * ## 判据（唯一真源在本文件；台账内嵌，双向全等 + 自收紧）
 *   ① **扫到的写入点集合 == 台账登记集合**（按 `文件 + 锚字符串` 比对，不用行号 —— 行号会漂）。
 *      · 扫到但没登记 ⇒ 红：「新增归属写入口，请确认是否过判据后登记」
 *      · 登记了但扫不到 ⇒ 红：「登记已过期，请删除」（防止台账腐烂成一张废纸）
 *   ② 每条登记项必须声明守卫来源（`guard`）：函数名必须在该文件里**真的被 import** 进来，
 *      否则「声明过判据」只是一句话（本项目反复栽在「声明了但没执行」）。
 *      不适用守卫的必须写 `reason`（只允许「写 null」这类不引入归属的动作）。
 *   ③ 判据**单一实现**：`leaderServesBuilding` / `isSelfPurchase` / `isSelfLeader` /
 *      `checkFollowTarget` 四者不得在 `leader-scope.ts` 之外再定义一份
 *      （同一件事两份表述 ⇒ 不被执行的那份必然悄悄错）。
 *   ④ 覆盖面：扫到的写入点 < 台账条数 ⇒ broken（不许出现「一条都没扫到 = 全绿」）。
 *
 * ## 边界（写清楚，避免读者以为它管得比实际多）
 * · **只纳管显式赋值形态**：`<obj>.teamLeaderId =` / `<obj>.team_leader_id =`（单等号）。
 *   对象字面量 `teamLeaderId:` **刻意不纳管** —— 它在「返回体（读）」与「create 实参（写）」
 *   里同形（如 `auth.service.ts` 的 `user: { teamLeaderId: user.teamLeaderId }` 是纯读），
 *   静态区分不出来；硬判会逼出一堆假阳性，而**假阳性会训练人忽略告警**。
 *   字面量形态由单测 + e2e 覆盖（D1/D2 已断言：跨楼绑定时 `leader` 必须为 `null`）。
 * · 裸 SQL 的 `UPDATE ... SET team_leader_id = ?` 单独扫（当前 0 处）；一旦出现即要求登记。
 * · 只扫 `apps/api-server/src`（归属只能由服务端写），不含 `*.spec.ts` 与 seeds 夹具。
 *
 * 退出码：0 通过 · 1 有违规 · 2 自证失败
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const API_SRC = join(ROOT, 'apps', 'api-server', 'src');
const SCOPE_FILE = 'apps/api-server/src/common/utils/leader-scope.ts';

/**
 * ⭐ 台账：**每一条都必须真被命中**（未命中即红，见判据 ①）
 *
 * 新增归属写入口时，请在这里加一项，并在 `guard` 里写清它靠哪条判据拦住非法值。
 * 如果你的新写入点不走任何判据，那不是"忘了写"，就是"这个入口本身有问题"——
 * 先想清楚再登记，别把 `reason` 写成一句敷衍。
 */
const WRITE_SITES = [
  {
    file: 'apps/api-server/src/modules/auth/auth.service.ts',
    anchor: 'patch.teamLeaderId = leader.id;',
    what: '扫码登录 / 填邀请码 → 绑定「跟随团长」（LDR 团长码）',
    guard: ['isSelfLeader', 'leaderServesBuilding'],
    note: '实际只用了这两条，**不是**整条 checkFollowTarget —— 首次扫码允许「还没有楼」并补楼，' +
      'no_building 分支在这里不适用；登记时别照着名字漂亮的抄，要按代码实际调用的写',
  },
  {
    file: 'apps/api-server/src/modules/auth/auth.service.ts',
    anchor: 'patch.teamLeaderId = leader.id;',
    what: '申请成为团长时的推荐人落地（同上，走同一段 bindInvite）',
    guard: ['isSelfLeader', 'leaderServesBuilding'],
    note: '与上一条同一行 —— 两条台账指向同一写入点，是因为它同时承担两个业务语义；' +
      '合并会让人以为只覆盖了「扫码登录」而漏掉「申请团长」',
  },
  {
    file: 'apps/api-server/src/modules/user/user-admin.service.ts',
    anchor: 'patch.teamLeaderId = null;',
    what: '后台解绑归属',
    guard: 'none',
    reason: '只写 null，不引入任何归属，无法被用来刷佣金；「指向某位团长」的写入一律走上面的入口',
  },
];

/** 允许出现的「判据定义位置」——只此一份 */
const CANONICAL_DEFS = [
  'leaderServesBuilding',
  'isSelfPurchase',
  'isSelfLeader',
  'checkFollowTarget',
];

/** 剥注释（保留换行，行号不漂）；`https://` 里的 `//` 不算注释 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** 单等号赋值：`x.teamLeaderId = expr`（排除 ==/=== 与 SQL 的 `= :param`） */
const ASSIGN_RE = /\.(teamLeaderId|team_leader_id)\s*=\s*(?![:=])([^\n;]*)/g;
/** 裸 SQL 写入：`SET team_leader_id = ...`（模板串内） */
const RAW_SQL_RE = /\bteam_leader_id\s*=\s*(?![:=])/g;

/**
 * 扫一个源码文件里的归属写入点。
 * @returns {{assigns: Array<{line:number, text:string}>, rawSql: Array<{line:number}>}}
 */
function scanWrites(text) {
  const code = stripComments(text);
  const assigns = [];
  const rawSql = [];
  const lines = code.split('\n');
  lines.forEach((line, i) => {
    ASSIGN_RE.lastIndex = 0;
    let m;
    while ((m = ASSIGN_RE.exec(line)) !== null) {
      const value = m[2].trim();
      /**
       * ⚠️ 值以 `:` 开头 = SQL 参数绑定（`'c.teamLeaderId = :lid'`），不是赋值。
       *
       * 为什么必须在**取值之后**判、而不能只靠正则前瞻：`=\s*(?![:=])` 里的 `\s*`
       * 会回溯 —— 前瞻失败时它会退到「吃掉 0 个空格」，于是前瞻看到的是空格而不是
       * `:`，整体仍然匹配成功。实测自证 ③ 就是这样红的（把 3 处真实查询全判成写入，
       * 而这种假阳性会立刻训练人忽略告警）。故改在此处显式跳过。
       */
      if (value.startsWith(':')) continue;
      assigns.push({ line: i + 1, text: `${m[1]} = ${value}` });
    }
    RAW_SQL_RE.lastIndex = 0;
    // 裸 SQL 只认「SET ... team_leader_id =」，避免把 where 条件算进来
    if (/\bSET\b/i.test(line) && RAW_SQL_RE.test(line)) rawSql.push({ line: i + 1 });
  });
  return { assigns, rawSql };
}

/** 递归收集 api-server 源码（跳过 spec、`.d.ts` 与 seeds 夹具） */
function collectSources(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const name of readdirSync(cur)) {
      const abs = join(cur, name);
      if (statSync(abs).isDirectory()) {
        /**
         * ⚠️ **跳过 `database/seeds/`**：seed / seed-demo 是**造数据夹具**，按 `leaderKey`
         * 给演示用户指派团长天经地义（`UPDATE ab_user SET team_leader_id = ...`）。
         * 把它们纳入台账只会逼出一堆"这是夹具、别管"的敷衍豁免，反而稀释真信号。
         * ⚠️ 代价要说清：**seeds 里的归属写错，本门禁不管** —— 那由 `seed:demo` 自带的
         * 11 项自检兜（含「无团长楼栋 team_leader_id 必须为 NULL」）。
         */
        if (/[\\/]seeds$/.test(abs)) continue;
        stack.push(abs);
      } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts') && !name.endsWith('.d.ts')) {
        out.push(abs);
      }
    }
  }
  return out.sort();
}

/** 该文件是否从 leader-scope 导入了指定函数 */
function importsGuard(code, fn) {
  const re = new RegExp(`import\\s*\\{[^}]*\\b${fn}\\b[^}]*\\}\\s*from\\s*['"][^'"]*leader-scope['"]`, 's');
  return re.test(code);
}

/**
 * 向上找到「写入点所在的方法签名行」。
 *
 * 类方法缩进统一 2 空格、以 `{` 结尾且含 `(` —— 用这三条就够，不需要 AST。
 * 找不到就退到文件头（宁可范围放大也不误报；范围放大只削弱判据，不会制造假红）。
 */
function findEnclosingStart(lines, idx) {
  for (let i = idx; i >= 0; i -= 1) {
    const l = lines[i];
    if (/^\s{2}\S/.test(l) && l.includes('(') && /\{\s*$/.test(l)) return i;
  }
  return 0;
}

/**
 * 「判据不只是被 import，而是**在这条写入路径上真的被调用**」。
 *
 * 这是本门禁最要紧的一层：`import` 只证明"文件里能用到"，而缺陷形态恰恰是
 * 「函数在文件里、这条分支没调它」。故取 [方法签名行, 写入行] 区间，要求区间内
 * 出现 `fn(` 的**调用**。
 */
function guardCalledBefore(lines, writeIdx, fn) {
  const start = findEnclosingStart(lines, writeIdx);
  const body = lines.slice(start, writeIdx + 1).join('\n');
  return new RegExp(`\\b${fn}\\s*\\(`).test(body);
}

/** 全仓是否有 leader-scope.ts 之外的重复定义 */
function findDuplicateDefs(sources) {
  const dups = [];
  for (const { rel, code } of sources) {
    if (rel === SCOPE_FILE) continue;
    for (const fn of CANONICAL_DEFS) {
      if (new RegExp(`\\bfunction\\s+${fn}\\s*\\(`).test(code)) {
        dups.push(`${rel} · function ${fn}(`);
      }
    }
  }
  return dups;
}

// ── 自证（无条件前置跑）────────────────────────────────────────────────────
function selftest() {
  const cases = [];
  const sum = (r) => r.assigns.length + r.rawSql.length;

  // ① 必报：普通赋值
  cases.push(['① 识别 .teamLeaderId = 赋值', sum(scanWrites('foo.teamLeaderId = 1;')) === 1]);
  // ② 必报：snake 形态
  cases.push(['② 识别 .team_leader_id = 赋值', sum(scanWrites('row.team_leader_id = 2;')) === 1]);
  // ③ 必不报：SQL 的 `= :param`（真实存在于 3 处查询里，误报会立刻淹没真问题）
  cases.push([
    '③ SQL 参数比较不算写入',
    sum(scanWrites(`qb.andWhere('c.teamLeaderId = :lid', { lid: 1 });`)) === 0,
  ]);
  // ④ 必不报：比较运算符
  cases.push([
    '④ ==/=== 比较不算写入',
    sum(scanWrites('if (a.teamLeaderId === 1) {} if (b.teamLeaderId == 2) {}')) === 0,
  ]);
  // ⑤ 必不报：注释里的旧写法（本仓大量 JSDoc 引用它讲解，不剥注释会全变假红）
  cases.push([
    '⑤ 注释内的赋值不报',
    sum(scanWrites('// 原写法：patch.teamLeaderId = leader.id;\n/* x.teamLeaderId = 1; */')) === 0,
  ]);
  // ⑥ 必报：裸 SQL（SET 形态）
  cases.push([
    '⑥ 识别 SET team_leader_id',
    scanWrites("db.query(`UPDATE ab_order SET team_leader_id = ? WHERE id = ?`)").rawSql.length === 1,
  ]);
  // ⑦ 必不报：WHERE 里的 team_leader_id
  cases.push([
    '⑦ WHERE 条件不算裸写入',
    scanWrites('db.query(`SELECT * FROM ab_order WHERE team_leader_id = ?`)').rawSql.length === 0,
  ]);
  // ⑧ 守卫 import 判定
  cases.push([
    '⑧ 守卫 import 可识别',
    importsGuard("import { checkFollowTarget, isSelfLeader } from '../../common/utils/leader-scope';", 'checkFollowTarget'),
  ]);
  cases.push([
    '⑨ 未 import 的守卫不可通过',
    !importsGuard("import { other } from './x';", 'checkFollowTarget'),
  ]);
  // ⑩ 重复定义判定
  cases.push([
    '⑩ 重复定义可识别',
    findDuplicateDefs([{ rel: 'apps/api-server/src/x.ts', code: 'function isSelfLeader(a,b){return 1}' }]).length === 1,
  ]);
  // ⑪ 真源自身不算重复
  cases.push([
    '⑪ 真源自身的定义不算重复',
    findDuplicateDefs([{ rel: SCOPE_FILE, code: 'export function isSelfLeader(a,b){return 1}' }]).length === 0,
  ]);
  // ⑫ 必不报：守卫在同方法体内、写入之前被调用（真实形态）
  const guarded = [
    '  private async bindInvite(user) {',
    '    if (isSelfLeader(a, b)) {',
    '      return;',
    '    }',
    '    patch.teamLeaderId = leader.id;',
    '  }',
  ];
  cases.push(['⑫ 方法体内调用了守卫 ⇒ 通过', guardCalledBefore(guarded, 4, 'isSelfLeader')]);
  // ⑬ 必报：判据在文件里、这条分支没调它（正是本门禁要抓的形态）
  const unguarded = ['  private async bindInvite(user) {', '    patch.teamLeaderId = leader.id;', '  }'];
  cases.push(['⑬ 方法体内没调用守卫 ⇒ 报红', !guardCalledBefore(unguarded, 1, 'isSelfLeader')]);
  // ⑭ 必报：守卫在**另一个方法**里 —— 防「整文件出现过就算覆盖」这个恒绿陷阱
  const otherMethod = [
    '  private async other(user) {',
    '    if (isSelfLeader(a, b)) {}',
    '  }',
    '  private async bindInvite(user) {',
    '    patch.teamLeaderId = leader.id;',
    '  }',
  ];
  cases.push(['⑭ 守卫在别的方法里 ⇒ 不算本条路径的守卫', !guardCalledBefore(otherMethod, 4, 'isSelfLeader')]);
  // ⑮ 覆盖面下限用去重后的物理位置数（两条台账指向同一行是合法的）
  cases.push([
    '⑮ 台账去重后位置数正确',
    new Set(['a.ts::x=1;', 'a.ts::x=1;', 'b.ts::y=2;'].map((s) => s)).size === 2,
  ]);

  const pass = cases.filter(([, ok]) => ok).length;
  for (const [name, ok] of cases) console.log(`  ${ok ? '✔' : '✘'} ${name}`);
  console.log(`[自证] 汇总 ${pass}/${cases.length}`);
  if (pass !== cases.length) {
    console.log('✘ 自证失败：检查器自身判据已坏，门禁不可用（不静默放行）');
    process.exit(2);
  }
}

selftest();

// ── 主流程 ────────────────────────────────────────────────────────────────
const files = collectSources(API_SRC);
if (files.length === 0) {
  console.log(`✘ 扫不到源码：${relative(ROOT, API_SRC)} —— 判 broken，不许当通过`);
  process.exit(2);
}

const sources = files.map((abs) => ({
  rel: relative(ROOT, abs).replace(/\\/g, '/'),
  code: readFileSync(abs, 'utf8'),
}));

/** 实扫到的写入点：按「文件 + 行号」去重，保留整行文本用于与台账锚点比对 */
const found = [];
const seen = new Set();
for (const { rel, code } of sources) {
  const { assigns, rawSql } = scanWrites(code);
  const codeLines = stripComments(code).split('\n');
  for (const a of assigns) {
    const key = `${rel}::${a.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ rel, line: a.line, lineText: codeLines[a.line - 1] ?? '', text: a.text });
  }
  for (const r of rawSql) {
    const key = `${rel}::${r.line}::sql`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({
      rel,
      line: r.line,
      lineText: codeLines[r.line - 1] ?? '',
      text: 'SET team_leader_id = …（裸 SQL）',
    });
  }
}

const problems = [];

// ① 扫到但没登记（锚点必须出现在该行的代码文本里）
for (const f of found) {
  const registered = WRITE_SITES.some((w) => w.file === f.rel && f.lineText.includes(w.anchor));
  if (!registered) problems.push(`${f.rel}:${f.line} · 未登记的归属写入口：${f.text}`);
}

// ② 登记了但扫不到（台账腐烂）
for (const w of WRITE_SITES) {
  const abs = join(ROOT, w.file);
  if (!existsSync(abs)) {
    problems.push(`台账项指向的文件不存在：${w.file}`);
    continue;
  }
  const code = stripComments(readFileSync(abs, 'utf8'));
  if (!code.includes(w.anchor)) {
    problems.push(`台账已过期：${w.file} 里找不到锚点 \`${w.anchor}\`（代码改了请同步台账，或删掉该条）`);
  }
}

// ③ 守卫：既要从真源 import（不是本地同名函数），又要**在这条写入路径上被调用**
const codeByRel = new Map(sources.map((s) => [s.rel, stripComments(s.code)]));
for (const w of WRITE_SITES) {
  if (w.guard === 'none') {
    if (!w.reason || w.reason.length < 10) {
      problems.push(`台账项「${w.what}」声明 guard: none，但没有写清 reason`);
    }
    continue;
  }
  const code = codeByRel.get(w.file);
  if (!code) continue;
  const lines = code.split('\n');
  const writeIdx = lines.findIndex((l) => l.includes(w.anchor));
  for (const fn of w.guard) {
    if (!importsGuard(code, fn)) {
      problems.push(
        `${w.file} · 台账声明走 \`${fn}\`，但该文件并未从 leader-scope import 它` +
          `（本地同名函数不算 —— 那是第二份判据）`,
      );
      continue;
    }
    if (writeIdx >= 0 && !guardCalledBefore(lines, writeIdx, fn)) {
      problems.push(
        `${w.file}:${writeIdx + 1} · 台账声明这条路径走 \`${fn}\`，` +
          `但它所在的函数体里**没有调用**（判据在文件里 ≠ 这条分支用了它）`,
      );
    }
  }
}

// ④ 判据单一实现
for (const dup of findDuplicateDefs(sources)) {
  problems.push(`判据被复制了第二份：${dup} —— 判据真源只允许 ${SCOPE_FILE} 一处`);
}

// ⑤ 覆盖面（台账里可能有两条指向同一物理写入点 —— 那是业务语义不同，不是重复登记，
//    故下限按**去重后的物理位置数**取，不能直接用台账条数）
const uniqueSites = new Set(WRITE_SITES.map((w) => `${w.file}::${w.anchor}`)).size;
if (found.length < uniqueSites) {
  console.log(
    `✘ 只扫到 ${found.length} 个写入点（台账去重后 ${uniqueSites} 个位置）—— ` +
      `「一条都没扫到」不等于「没有写入」，脚本大概率跟错了目录。`,
  );
  process.exit(2);
}

// 两条台账可能指向同一物理写入点（业务语义不同）—— 报同一件事两遍只是噪音
const uniqueProblems = [...new Set(problems)];
if (uniqueProblems.length > 0) {
  console.log(`✘ 团长归属写入口 · 共 ${uniqueProblems.length} 处问题：`);
  for (const p of uniqueProblems) console.log(`  - ${p}`);
  console.log(
    '\n  处理方式：\n' +
      '   · 新增写入口 ⇒ 确认它是否过 leader-scope 的判据，然后在 WRITE_SITES 登记（别跳步）；\n' +
      '   · 台账过期 ⇒ 删掉该条或更新锚点，不要让台账继续漂着；\n' +
      '   · 判据被复制 ⇒ 改成 import 真源，不要留第二份实现。',
  );
  process.exit(1);
}

console.log(`✔ 归属写入口 ${found.length} 个 · 全部在台账内且守卫已就位`);
console.log(`③ 覆盖面：${sources.length} 个源文件 · ${found.length} 个写入点 · 判据定义唯一（${SCOPE_FILE}）`);
for (const f of found) console.log(`     · ${f.rel}:${f.line}  ${f.text}`);

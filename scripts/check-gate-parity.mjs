#!/usr/bin/env node
/**
 * 门禁清单一致性（CI ↔ `gate.mjs` ↔ 文档条数）—— 对应 `gate.mjs` 的门禁 `gate:parity`
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────────
 * 本项目反复出现的横向根因只有一条：**同一件事有 N 份表述，而不被自动化执行的那一份必然悄悄错掉**。
 * 本脚本治的是「门禁清单本身」被抄成两份：
 *
 *   ① `.github/workflows/ci.yml` 自工程仓重建（`0e9552e`）后**一次都没改过**，
 *      里面另写了一套 `pnpm lint / typecheck / test / build:*` 步骤，与本地
 *      `scripts/gate.mjs` 是**同一件事的两份表述**。CI 那份**缺** 8 道：
 *        schema:parity · index:parity · route:audit · security:scan ·
 *        nav:consistency · doc:tables · dup:const · state:audit
 *      ⇒ 这 8 道在 CI 从来没跑过；而往 `gate.mjs` 里加门禁也**不会**传到 CI。
 *      ⇒ 结论：在这种状态下 **CI 的绿灯不构成任何证据**（本地绿、CI 装作绿）。
 *
 *   ② 同一份 ci.yml 把 `NODE_VERSION` 写死 `20`，而 e2e 验收脚本用 `node:sqlite`
 *      （Node ≥ 22.5 才有）⇒ 「CI 跑 e2e」此前只是**一句声明**，从未真的跑过。
 *
 *   ③ 另一类同族高发病：**条数写死在多处**。文档里「`all` 18 道」这类数字
 *      每加一道门禁就会悄悄过期，而**没有任何工具会报错**。这里改为
 *      「文档写一个显式标记 + 本脚本与实算值比对」——数字只有**一个**真源（`gate.mjs`）。
 *
 * ── 判据 ────────────────────────────────────────────────────────────────────
 *   ① CI 只许通过 `node scripts/gate.mjs <别名>` 调门禁；且 `all` 与 `verify`
 *      必须**全覆盖**到 `gate.mjs` 里实际存在的门禁（漏一道即红）。
 *      ⚠️ **只认 `run:` 行**（行内式与块状式都算）—— 注释里写一遍
 *      `node scripts/gate.mjs all` 曾让本判据**恒真**：那条命令从未被执行，
 *      而检查读的是整个文件文本，于是「CI 装作覆盖」这件事**连检查本身都一起骗过去了**。
 *   ② CI 的 `run:` 行里**不得**再出现逐包门禁命令（`pnpm lint|typecheck|test|build*`、
 *      裸 `eslint` / `jest` / `tsc` / `vue-tsc` / `prettier` / `nest build` / `vite build` /
 *      `uni build`）—— 那就是「第二份清单」的起点。
 *      唯一放行 `pnpm install*`（装依赖不是门禁）。
 *   ③ `MARKED_DOCS` 里的每个文档必须带上**与实算一致**的条数标记：
 *        <!-- gate-count: all=20 verify=4 -->
 *      （标记由本脚本消费；文档正文其余地方一律**不要再写死条数**。）
 *
 *   ④ **磁盘上的检查脚本必须有人跑**（2026-12-01 补 · 本文件此前最大的缺口）
 *      判据 ①② 只有一个方向：「已登记的跑了没有」。它们**看不见**「该登记的没登记」——
 *      于是任何新增的 `check-*.mjs`，只要作者忘了往 `GATES` 加一行，就会**永久隐形**，
 *      而且没有任何门禁会报错（它连"自己没被跑"这件事都不存在）。
 *
 *      实测（2026-12-01）：`scripts/` 下 29 个检查脚本，**8 个**不在任何门禁里 ——
 *      其中 `check-mp-release` 是**提审前唯一的自动化把关**、`check-di-forfeature`
 *      查的是「`tsc` 拦不住的 DI 缺失」（缺了启动即崩）。它们全靠人记着手工跑。
 *
 *      ⇒ 判据：`scripts/` 根目录下每个 `check-*` / `verify-*` / `assert-*`（`.mjs/.py/.sh`）
 *        必须**要么**被某个门禁的 `cmd` 引用（真源由 `gate.mjs --json` 自报，本文件不重复解析），
 *        **要么**在 `ORPHAN_ALLOW` 里登记并写明「为什么可以没人跑」。
 *        豁免项同样防腐烂：文件没了、或已被引用，都必须删掉登记。
 *        `status: 'broken'` 的豁免项**每次运行都单独打印**（可见，不假装绿）。
 *
 * ── 自证（必做，恒绿的检查比没有检查更糟）────────────────────────────────────
 * 内置 14 个合成样本：「必报的报得出 / 必不报的不报」，任一侧不符即 **exit 2**。
 * 样本数由脚本**自算后打印**，不写死（写死的计数本身就是本文件要治的病）。
 *
 * 退出码：0 通过 · 1 有违规 · 2 自证失败（检查器自身坏掉 ⇒ 显式失败，不静默放行）
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnCapture } from './lib/spawn-capture.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CI_PATH = join(ROOT, '.github', 'workflows', 'ci.yml');

/**
 * 必须携带条数标记的文档（仓库内镜像；CI checkout 里也存在）
 *
 * ⚠️ **刻意只有一处** —— 这本身就是本门禁要治的病：数字写死在多处，改一处就悄悄错。
 * 条数的唯一真源是 `gate.mjs`，文档侧只允许**一个**声明点（《本地开发手册》§6.1），
 * 其余文档要提条数一律**写指针**（指向手册），不写数字。
 */
const MARKED_DOCS = ['docs/ABox一盒本地开发手册v1.0.md'];

const MARKER_RE = /<!--\s*gate-count:\s*all=(\d+)\s+verify=(\d+)\s*-->/;

/** ⚠️ 反向判据：这些形态一出现就说明「又抄了一份门禁清单」 */
const FORBIDDEN = [
  {
    re: /\bpnpm\s+(?!install\b)(lint|typecheck|test|format|format:check|build)(?::[a-z-]+)?\b/,
    why: '逐包 pnpm script 是本地 `gate.mjs` 的重复表述',
  },
  {
    re: /(^|[\s'"/])(eslint|vue-tsc|tsc|jest|prettier)(\s|$)/,
    why: '裸调门禁工具绕过了 `gate.mjs` 的统一 env / outDir 处置',
  },
  { re: /(^|[\s'"/])(nest|vite)\s+build(\s|$)/, why: '三端构建应走 `gate.mjs build:api|build:admin' },
  { re: /(^|[\s'"/])uni\s+build(\s|$)/, why: '小程序构建应走 `gate.mjs build:mp' },
];

/**
 * 刻意**不**进 CI 的门禁（豁免表）
 *
 * ⚠️ 表内必须是「有理由不在 CI 跑」，**不是**「忘了塞进某个别名」。
 *    2026-10-04 整体复查（报告 ⑪）：`gate:parity` 此前只拿 `all` + `verify` 两个别名
 *    的成员做差集，**全程没有与 `truth.gates`（31 道全集）比过** ⇒
 *    下面这三道**从第一次提交起就没在 CI 执行过**，而门禁照样打印「CI 已全覆盖」。
 *
 * ⇒ 补了全量差集之后，它们必须**显式登记**在这里并写明理由；
 *    判据还会校验「表内每一项**仍存在于** `truth.gates`」—— 否则门禁改名 / 删除后，
 *    这个豁免会变成一个**永远豁免着不存在的名字**的僵尸条目（防腐烂豁免）。
 */
const CI_EXEMPT = {
  'format:write': '写命令（自动改代码）—— CI 只应**校验**格式（`format`），不应在 CI 里改文件',
  'seed:demo': '演示数据，与 e2e 的「库里只有基础种子」前提互斥（见 gate.mjs `seed:demo` 注释）',
  'design:docs': '语料是工作区根 `_ABox一盒*` 设计文档，**不在仓库内**，CI 里跑只会得到一次「装作绿」',
  /**
   * 2026-12-04 移出 `verify`（用户裁定）。不登记的后果就是本条判据要防的那件事：
   * 它从此不在 CI 跑，而没人知道它不在跑。
   *
   * 为什么可以不在 CI 跑：它现在**稳定输出「通过 1/18 · 待落地 17」**，而退出码 3 = 有 PENDING
   * （那 17 条依赖 P3-x 批次尚未实现）。留在 `verify` 里 ⇒ 整个 `verify` 恒红 ⇒
   * 真回归会被淹没在一条已知红里。**恒红的门禁等于没有门禁。**
   *
   * 收回条件（写在这里，免得下一个人只看到豁免）：P3-x 落地、17 条 PENDING 转为 PASS/FAIL
   * 之后，把它加回 `ALIASES.verify` 并**删掉本条**。它仍在 `GATES` 里，可随时单跑。
   */
  'e2e:n1n2w1-suspend':
    '骨架就绪度观察项：稳定「待落地 17」，放进 verify 会让它恒红 ⇒ 真回归被淹没。' +
    'P3-x 落地、PENDING 转 PASS/FAIL 后加回 verify 并删除本条',
};

/**
 * 刻意**不**进 `gate.mjs` 的检查脚本（孤儿豁免表）—— 判据 ④ 的唯一出口
 *
 * ⚠️ 表内必须是「有理由不挂门禁」，**不是**「忘了注册」。理由少于 20 字一律判红：
 *    「TODO」「暂时」这类占位会把这张表变成第二个垃圾桶。
 *
 * `status` 语义（`broken` 会**每次运行单独打印**，其余静默计入豁免数）：
 *   · `broken`    —— 检查器自身**现在不可信**，挂进 `all` 等于让全量门禁常红；必须修完才能注册
 *   · `needs-env` —— 需要 CI/沙箱不具备的依赖（现网库、凭据）
 *   · `manual`    —— 发布后人工核对的巡检工具，不是提交前门禁
 *   · `called`    —— 不独立跑，由另一个脚本在流程内调用
 */
const ORPHAN_ALLOW = {
  'scripts/check-biz-config-parity.mjs': {
    status: 'needs-env',
    why:
      '配置对账要**连得上现网 MySQL（3306）**才能比「库里配置 ↔ 代码读取点」，' +
      'CI 与本地沙箱都没有该依赖。它自带离线 `--selftest`，但 selftest 绿 ≠ 对账绿，' +
      '把 selftest 挂进去会让人误以为「配置已对账」。',
  },
  'scripts/check-h5-gate.sh': {
    status: 'manual',
    why: 'H5 线上巡检：需要 8081 服务在跑 + 线上凭据，属**发布后**人工核对，不是提交前门禁。',
  },
  'scripts/verify-deploy.sh': {
    status: 'manual',
    why: '部署后的验证工具（运维手动调用），输入是「刚部署的那个 tag」而不是仓库状态，无法在提交前跑。',
  },
  'scripts/assert-deploy-boundary.sh': {
    status: 'called',
    why:
      '不独立跑：由 `scripts/verify-deploy.sh:175` 在部署验证流程内调用（投递边界六特征）。' +
      '⚠️ `deploy.sh:24` 只在**注释**里提到它，别据此认为部署链会自动调它 —— 实际调用点在 verify-deploy。',
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// 真源：由 `gate.mjs --json` 自报（门禁清单的唯一真源就是它）
// ─────────────────────────────────────────────────────────────────────────────
function loadTruth() {
  // ⛔ 刻意**不用** `spawnSync` 的默认 stdio（= `'pipe'`）：本机无法为子进程创建匿名管道
  //    ⇒ `status=null` + `EBUSY` ⇒ 顶层那道绿着、这里却报「退出码 null」（正是本文件
  //    头注释里记过的那次最难辨认的假象）。改用 fd 重定向，详见 `lib/spawn-capture.mjs`。
  const r = spawnCapture(process.execPath, [join(ROOT, 'scripts', 'gate.mjs'), '--json'], {
    cwd: ROOT,
  });
  if (r.status !== 0 || !r.stdout) {
    throw new Error(`无法读取门禁真源：gate.mjs --json 退出码 ${r.status} ${(r.stderr ?? '').slice(0, 200)}`);
  }
  return JSON.parse(r.stdout.trim());
}

/** 展开门禁名（别名 → 具体门禁）；未知名字原样返回，交由调用方判未知 */
function expandNames(names, truth) {
  const out = [];
  for (const n of names) {
    const list = truth.aliases[n];
    for (const x of list ?? [n]) if (!out.includes(x)) out.push(x);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// 判据实现（纯函数：吃文本、吐发现 —— 便于用合成样本自证）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 提取**真正会被执行**的脚本行（① 与 ② 共用，避免「同一件事两份取数表述」）
 *
 * 只认 YAML 的 `run:` 键：行内式（`- run: node x`）与块状式（`run: |` + 更深缩进正文）。
 * ⚠️ 注释行一律不取 —— 这条正是本判据曾经恒真的根因：ci.yml 顶部的说明注释里
 *    写了 `node scripts/gate.mjs all` / `… verify`，而真正执行的 `run:` 行被换掉，
 *    判据照旧报告「已全覆盖」。
 */
function extractRunScripts(ciText) {
  const out = [];
  const lines = ciText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^([ \t]*)(?:-[ \t]*)?run:[ \t]*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    const inline = m[2].trim();
    // 块状式：`run: |` / `run: >` / `run: |-` / `run: |2` …（正文在后续更深缩进行）
    if (/^[|>][-+]?\d*$/.test(inline)) {
      for (let j = i + 1; j < lines.length; j++) {
        const raw = lines[j];
        if (!raw.trim()) {
          out.push(''); // 块内空行：不是命令，占位以保持顺序
          continue;
        }
        if (raw.length - raw.trimStart().length <= indent) break; // 缩进回到本层 ⇒ 块结束
        out.push(raw.trim());
      }
      continue;
    }
    out.push(inline);
  }
  return out;
}

/** ① CI 覆盖：调了哪些别名、是否覆盖 `all` + `verify`（只认 `run:` 行） */
function checkCiCoverage(ciText, truth) {
  const used = [];
  for (const line of extractRunScripts(ciText)) {
    for (const m of line.matchAll(/gate\.mjs[ \t]+([A-Za-z:_-]+)/g)) used.push(m[1]);
  }
  const out = [];
  if (!used.length) {
    out.push('CI 里没有任何 `node scripts/gate.mjs …` 调用（注释里的不算）—— 门禁在 CI 里等于不存在');
    return out;
  }
  const known = new Set([...truth.gates, ...Object.keys(truth.aliases)]);
  for (const u of used) if (!known.has(u)) out.push(`CI 调用了不存在的门禁 / 别名：\`${u}\``);

  const covered = new Set(expandNames(used, truth));
  for (const alias of ['all', 'verify']) {
    const missing = (truth.aliases[alias] ?? []).filter((g) => !covered.has(g));
    if (missing.length) {
      out.push(`CI 未覆盖 \`${alias}\` 里的 ${missing.length} 道门禁：${missing.join(' / ')}`);
    }
  }

  // ⭐ 全量差集（2026-10-04 整体复查 · 报告 ⑪）：上面只看「别名里声明的」有没有被覆盖，
  //    看**不到**「定义了却不属于任何被 CI 调用的别名」的门禁 —— 后者从第一次提交起
  //    就不会在 CI 跑，而本门禁依旧报告「已全覆盖」。两条差集方向相反，必须都做。
  const orphan = truth.gates.filter((g) => !covered.has(g) && !Object.prototype.hasOwnProperty.call(CI_EXEMPT, g));
  if (orphan.length) {
    out.push(
      `${orphan.length} 道门禁**不属于任何被 CI 调用的别名**，故永远不会在 CI 执行：` +
        `${orphan.join(' / ')} —— 要么把它加进某个别名，要么在 check-gate-parity.mjs 的 ` +
        `CI_EXEMPT 里登记并写明「为什么可以不在 CI 跑」`,
    );
  }
  return out;
}

/**
 * 豁免表新鲜度：表内每一项都必须**仍存在于** `truth.gates`
 *
 * 防腐烂豁免 —— 门禁改名或被删后，豁免项会静默变成一个豁免着**不存在的名字**的僵尸条目，
 * 于是「真实的新增孤儿」反而可以被它掩护过去。
 */
function checkExemptFresh(truth) {
  const out = [];
  for (const g of Object.keys(CI_EXEMPT)) {
    if (!truth.gates.includes(g)) {
      out.push(`CI_EXEMPT 里的 \`${g}\` 已不在 gate.mjs 的 GATES 中 —— 豁免项腐烂了，请删掉它`);
    }
  }
  return out;
}

/**
 * ④ 磁盘上的检查脚本必须有人跑 —— 判据 ①② 的反方向
 *
 * ⚠️ 只扫 `scripts/` **根目录一层**：`scripts/probes/` 是取证探针（一次性的线上排查脚本，
 *    会越积越多且大多只跑过一次），把它们纳入「必须有人跑」只会逼出一长串豁免表。
 *    根目录才是「常驻检查器」的边界。
 *
 * `referenced` 来自 `gate.mjs --json` 的 `scripts` 字段（每个门禁 `cmd` 里出现的
 * `scripts/*.{mjs,py,sh}`）。**本文件不去解析 gate.mjs 源码** —— 那又是第二份表述。
 */
function listCheckScripts(root = ROOT) {
  const dir = join(root, 'scripts');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^(check-|verify-|assert-).+\.(mjs|py|sh)$/.test(f))
    .map((f) => `scripts/${f}`)
    .sort();
}

function checkOrphanScripts(scriptFiles, truth, allow = ORPHAN_ALLOW) {
  if (!truth.scripts || typeof truth.scripts !== 'object') {
    return [
      '`gate.mjs --json` 未提供 `scripts` 字段 —— 本判据无法得知「谁被引用了」。' +
        '请先让它自报每个门禁 `cmd` 里引用的脚本（否则这里只能靠猜，而猜出来的东西会把全部脚本判成孤儿）',
    ];
  }
  const referenced = new Set(Object.values(truth.scripts).flat());
  const out = [];
  for (const rel of scriptFiles) {
    if (referenced.has(rel)) continue;
    const a = allow[rel];
    if (!a) {
      out.push(
        `${rel} 没有被任何门禁引用 —— 要么在 \`gate.mjs\` 的 \`GATES\` 里注册，` +
          `要么在 \`ORPHAN_ALLOW\` 里登记并写明「为什么可以没人跑」`,
      );
    } else if (typeof a.why !== 'string' || a.why.trim().length < 20) {
      out.push(`ORPHAN_ALLOW 里 ${rel} 的理由为空或过短（< 20 字）—— 豁免必须写清原因，否则这张表就是垃圾桶`);
    }
  }
  return out;
}

/** ④ 豁免表新鲜度：文件必须还在，且必须**仍未被**门禁引用（否则该删登记） */
function checkOrphanAllowFresh(scriptFiles, truth, allow = ORPHAN_ALLOW) {
  const referenced = new Set(Object.values(truth.scripts ?? {}).flat());
  const onDisk = new Set(scriptFiles);
  const out = [];
  for (const rel of Object.keys(allow)) {
    if (!onDisk.has(rel)) out.push(`ORPHAN_ALLOW 里的 ${rel} 已不在磁盘上 —— 豁免项腐烂了，请删掉它`);
    else if (referenced.has(rel)) out.push(`ORPHAN_ALLOW 里的 ${rel} 已被门禁引用 —— 这条豁免是假的，请删掉它`);
  }
  return out;
}


/** ② CI 不得另抄一份门禁清单（同一个取数函数，口径与 ① 强制一致） */
function checkCiNoDuplicate(ciText) {
  const out = [];
  for (const line of extractRunScripts(ciText)) {
    if (!line) continue;
    if (/^pnpm\s+install\b/.test(line)) continue; // 装依赖不是门禁
    if (/gate\.mjs/.test(line)) continue; // 正规路径
    for (const { re, why } of FORBIDDEN) {
      if (re.test(line)) out.push(`CI 里出现了逐条门禁命令 \`${line}\` —— ${why}；应改为 \`node scripts/gate.mjs <别名>\``);
    }
  }
  return out;
}

/** ③ 文档条数标记与实算一致 */
function checkDocMarker(docText, truth, label) {
  const m = docText.match(MARKER_RE);
  const want = { all: truth.aliases.all?.length ?? 0, verify: truth.aliases.verify?.length ?? 0 };
  if (!m) {
    return [
      `${label} 缺少条数标记（应写入 \`<!-- gate-count: all=${want.all} verify=${want.verify} -->\`）` +
        `，或删掉正文里写死的条数`,
    ];
  }
  const got = { all: Number(m[1]), verify: Number(m[2]) };
  if (got.all !== want.all || got.verify !== want.verify) {
    return [
      `${label} 的条数标记已过期：写的是 all=${got.all} verify=${got.verify}，` +
        `实算是 all=${want.all} verify=${want.verify}（真源 = gate.mjs，请更新标记）`,
    ];
  }
  return [];
}

// ─────────────────────────────────────────────────────────────────────────────
// 自证：断言「必报的报得出 / 必不报的不报」
// ─────────────────────────────────────────────────────────────────────────────
const SYNTH_TRUTH = {
  gates: ['lint', 'jest', 'b', 'c', 'e2e'],
  aliases: { all: ['lint', 'jest', 'b', 'c'], verify: ['e2e'], shared: [] },
  // ④ 用：两道门禁各引用一个脚本，`check-x.sh` 之类故意不在其中 ⇒ 可造「孤儿」样本
  scripts: { lint: ['scripts/check-a.mjs'], jest: ['scripts/check-b.mjs'] },
};

function selfTest() {
  const bad = [];
  let n = 0;
  const t = (name, cond, detail = '') => {
    n++;
    if (!cond) bad.push(`${name}${detail ? `（${detail}）` : ''}`);
  };
  /** 把若干命令行折成「行内式 run:」的 YAML 片段 */
  const runs = (text) => text.split('\n').map((c) => `      - run: ${c}`).join('\n');
  /** 同上，但折成「块状式 run: |」（正文缩进一层） */
  const block = (text) => `      - run: |\n${text.split('\n').map((c) => `          ${c}`).join('\n')}`;

  // ① 必不报：完整覆盖
  t(
    '① 完整覆盖应通过',
    checkCiCoverage(runs('node scripts/gate.mjs all\nnode scripts/gate.mjs verify'), SYNTH_TRUTH).length === 0,
  );
  // ① 必报：漏掉 verify
  t(
    '① 漏 verify 应报出',
    checkCiCoverage(runs('node scripts/gate.mjs all'), SYNTH_TRUTH).some((x) => /未覆盖 `verify`/.test(x)),
  );
  // ① 必报：完全没有 gate.mjs 调用
  t('① 无任何调用应报出', checkCiCoverage(runs('pnpm lint'), SYNTH_TRUTH).length > 0);
  // ① 必报：注释里的调用**不构成覆盖**（本批修复的那个假阴性）
  t(
    '① 注释里的 gate.mjs 调用不算覆盖',
    checkCiCoverage(
      '# 本 CI 会跑 node scripts/gate.mjs all / node scripts/gate.mjs verify\n      - run: echo 跳过门禁',
      SYNTH_TRUTH,
    ).length > 0,
  );
  // ① 必报：注释声明覆盖 + run 实际跳过 verify（真实事故的最小复刻）
  t(
    '① 注释声明覆盖但 run 跳过 ⇒ 必须报出',
    checkCiCoverage(
      '      - run: node scripts/gate.mjs all\n' +
        '      - run: echo 跳过 verify\n' +
        '# 说明：另有一条 node scripts/gate.mjs verify',
      SYNTH_TRUTH,
    ).some((x) => /未覆盖 `verify`/.test(x)),
  );
  // ① 必不报：块状式 run 里的调用应算覆盖
  t(
    '① 块状 run 里的调用应算覆盖',
    checkCiCoverage(block('node scripts/gate.mjs all\nnode scripts/gate.mjs verify'), SYNTH_TRUTH).length === 0,
  );

  // ① 必报：定义了却**不属于任何被 CI 调用的别名**（报告 ⑪ —— 这类门禁从未在 CI 执行，
  //          而旧判据只做「别名成员 → CI」这一个方向，看不出来）
  const orphanTruth = {
    gates: ['lint', 'jest', 'b', 'c', 'e2e', 'solo'],
    aliases: { all: ['lint', 'jest', 'b', 'c'], verify: ['e2e'] },
  };
  t(
    '① 孤儿门禁应报出',
    checkCiCoverage(runs('node scripts/gate.mjs all\nnode scripts/gate.mjs verify'), orphanTruth).some((x) =>
      /永远不会在 CI 执行/.test(x),
    ),
  );
  // ① 必不报：孤儿若在 CI_EXEMPT 里登记过，就不算违规
  const exemptTruth = { gates: ['lint', ...Object.keys(CI_EXEMPT)], aliases: { all: ['lint'] } };
  t('① 已登记的豁免孤儿应不报', checkCiCoverage(runs('node scripts/gate.mjs all'), exemptTruth).length === 0);
  // ① 豁免表自身的新鲜度（防腐烂豁免）
  t(
    '① 豁免项腐烂（已不在 GATES 中）应报出',
    checkExemptFresh({ gates: ['lint'] }).length === Object.keys(CI_EXEMPT).length,
  );
  t('① 豁免项新鲜应不报', checkExemptFresh({ gates: ['lint', ...Object.keys(CI_EXEMPT)] }).length === 0);

  // ② 必不报：gate.mjs + pnpm install
  t(
    '② 正规路径 + install 应不报',
    checkCiNoDuplicate(runs('pnpm install --frozen-lockfile\nnode scripts/gate.mjs all')).length === 0,
  );
  // ② 必报：pnpm lint
  t('② pnpm lint 应报出', checkCiNoDuplicate(runs('pnpm lint')).length === 1);
  // ② 必报：裸 jest
  t('② 裸 jest 应报出', checkCiNoDuplicate(runs('npx jest --ci')).length === 1);
  // ② 必不报：注释行里的历史描述（不是 run: 行）
  t(
    '② 注释里的 pnpm lint 应不报',
    checkCiNoDuplicate('# 旧 CI 曾写 pnpm lint / tsc\n      - run: node scripts/gate.mjs all').length === 0,
  );
  // ② 必报：块状式 run 里的逐包命令（此前是取数盲区）
  t('② 块状 run 里的 pnpm lint 应报出', checkCiNoDuplicate(block('pnpm lint\nnode scripts/gate.mjs all')).length === 1);

  // ③ 必报：标记过期 / 缺失
  t('③ 标记过期应报出', checkDocMarker('<!-- gate-count: all=3 verify=1 -->', SYNTH_TRUTH, '样本').length === 1);
  t('③ 标记缺失应报出', checkDocMarker('没有任何标记', SYNTH_TRUTH, '样本').length === 1);
  // ③ 必不报：标记正确
  t('③ 标记正确应不报', checkDocMarker('<!-- gate-count: all=4 verify=1 -->', SYNTH_TRUTH, '样本').length === 0);

  // ④ 必报：磁盘上有、但没有任何门禁引用、也没登记的检查脚本（本批要治的本体）
  t(
    '④ 未注册且未豁免的脚本应报出',
    checkOrphanScripts(['scripts/check-a.mjs', 'scripts/check-ghost.mjs'], SYNTH_TRUTH).some((x) =>
      /check-ghost\.mjs 没有被任何门禁引用/.test(x),
    ),
  );
  // ④ 必不报：已被门禁引用的脚本
  t('④ 已被引用的脚本应不报', checkOrphanScripts(['scripts/check-a.mjs'], SYNTH_TRUTH).length === 0);
  // ④ 必不报：豁免表里有该项且理由充分（证明长度门槛不误伤正常理由）
  t(
    '④ 已豁免且理由充分应不报',
    checkOrphanScripts(['scripts/check-x.sh'], SYNTH_TRUTH, {
      'scripts/check-x.sh': {
        status: 'manual',
        why: '合成样本：这是一条足够长的理由，用于证明长度门槛不会误伤正常登记的豁免项。',
      },
    }).length === 0,
  );
  // ④ 必报：豁免理由为空 / 过短（防这张表变成垃圾桶）
  t(
    '④ 豁免理由过短应报出',
    checkOrphanScripts(['scripts/check-x.sh'], SYNTH_TRUTH, {
      'scripts/check-x.sh': { status: 'manual', why: 'TODO' },
    }).some((x) => x.includes('理由为空或过短')),
  );
  // ④ 必报：真源没自报 `scripts`（旧版 gate.mjs）—— 这时不许静默「全部算孤儿」或「全部算被引用」
  t(
    '④ 真源缺 scripts 字段应报出',
    checkOrphanScripts(['scripts/check-a.mjs'], { gates: ['lint'], aliases: { all: ['lint'] } }).some((x) =>
      x.includes('未提供'),
    ),
  );
  // ④ 必报：豁免项文件已消失（腐烂）
  t(
    '④ 豁免项文件已消失应报出',
    checkOrphanAllowFresh(['scripts/check-a.mjs'], SYNTH_TRUTH, {
      'scripts/check-gone.sh': { status: 'manual', why: 'x'.repeat(30) },
    }).some((x) => x.includes('已不在磁盘上')),
  );
  // ④ 必报：豁免项其实已被门禁引用（这条豁免是假的，会掩护真正的新孤儿）
  t(
    '④ 豁免项已被引用应报出',
    checkOrphanAllowFresh(['scripts/check-a.mjs'], SYNTH_TRUTH, {
      'scripts/check-a.mjs': { status: 'manual', why: 'x'.repeat(30) },
    }).some((x) => x.includes('这条豁免是假的')),
  );
  // ④ 必不报：豁免项新鲜（文件在磁盘 ∧ 未被引用）
  t(
    '④ 豁免项新鲜应不报',
    checkOrphanAllowFresh(['scripts/check-x.sh'], SYNTH_TRUTH, {
      'scripts/check-x.sh': { status: 'manual', why: 'x'.repeat(30) },
    }).length === 0,
  );

  if (bad.length) {
    console.error('✘ 门禁自证失败（检查器本身不可信，拒绝给出结论）：');
    for (const b of bad) console.error(`   · ${b}`);
    process.exit(2);
  }
  console.log(`✔ 自证 ${n}/${n}：必报的报得出、必不报的不报（合成样本）`);
}

// ─────────────────────────────────────────────────────────────────────────────
// 主流程
// ─────────────────────────────────────────────────────────────────────────────
selfTest();

if (!existsSync(CI_PATH)) {
  console.error(`✘ 找不到 CI 配置：${CI_PATH} —— 「CI 与本地跑同一套门禁」无从保证`);
  process.exit(1);
}

const truth = loadTruth();
const ciText = readFileSync(CI_PATH, 'utf8');

const scriptFiles = listCheckScripts();

const findings = [
  ...checkCiCoverage(ciText, truth),
  ...checkCiNoDuplicate(ciText),
  ...checkExemptFresh(truth),
  ...checkOrphanScripts(scriptFiles, truth),
  ...checkOrphanAllowFresh(scriptFiles, truth),
];

for (const rel of MARKED_DOCS) {
  const p = join(ROOT, rel);
  if (!existsSync(p)) {
    findings.push(`${rel} 不存在 —— 它是「门禁条数」的唯一文档载体，被删即等于数字无人看守`);
    continue;
  }
  findings.push(...checkDocMarker(readFileSync(p, 'utf8'), truth, rel));
}

const nAll = truth.aliases.all?.length ?? 0;
const nVerify = truth.aliases.verify?.length ?? 0;

if (findings.length) {
  console.error(`✘ 门禁清单不一致（${findings.length} 项）：`);
  for (const f of findings) console.error(`   · ${f}`);
  console.error(
    '\nℹ 处置：① 门禁只加到 `scripts/gate.mjs` 的 `GATES` / `ALIASES`；' +
      '② CI 只调 `node scripts/gate.mjs <别名>`；③ 文档只改条数标记。',
  );
  process.exit(1);
}

// ⚠️ 不再无条件打印「CI 已全覆盖」—— 报告 ⑪：那句话在 3 道门禁永不在 CI 执行时照旧打印。
//    改为**报出被 CI 覆盖的道数与豁免清单**，让人一眼能核对。
const exemptNames = Object.keys(CI_EXEMPT);
const nCovered = new Set([
  ...expandNames(['all', 'verify'], truth),
]).size;
console.log(
  `✔ 门禁清单一致：定义 ${truth.gates.length} 道 · \`all\` ${nAll} 道 · \`verify\` ${nVerify} 道 · ` +
    `CI 覆盖 ${nCovered} 道（豁免 ${exemptNames.length} 道：${exemptNames.join(' / ')}）· ` +
    `无孤儿门禁 · 无重复表述 · 文档标记 ${MARKED_DOCS.length}/${MARKED_DOCS.length} 对齐`,
);

// ④ 的可见性：豁免了几道、其中几道是「坏着」的 —— 不假装绿
const referencedSet = new Set(Object.values(truth.scripts ?? {}).flat());
const nCoveredScripts = scriptFiles.filter((f) => referencedSet.has(f)).length;
const brokenOrphans = Object.entries(ORPHAN_ALLOW).filter(([, v]) => v.status === 'broken');
console.log(
  `✔ 检查脚本有人跑：磁盘 ${scriptFiles.length} 个 · 被门禁引用 ${nCoveredScripts} 个 · ` +
    `孤儿豁免 ${Object.keys(ORPHAN_ALLOW).length} 个（门禁 cmd 共引用 ${referencedSet.size} 个脚本路径）`,
);
for (const [rel, v] of brokenOrphans) {
  console.log(`  ⚠️  ${rel} 豁免状态 = broken ⇒ 该检查器**当前不给出可信结论**，别拿它的绿当证据`);
}

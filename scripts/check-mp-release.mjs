#!/usr/bin/env node
/**
 * 门禁：小程序**提审前一致性**（`mp:release`）
 *
 * ## 为什么要有这道门禁（本道不是凭空加的，是 2026-11-25 提审前体检真炸出来的）
 *
 * 2026-11-21 的 `d500a3e` 里新增了「保存邀请海报到相册」：
 * `apps/miniprogram/src/pages/leader/share.vue` 调 `uni.saveImageToPhotosAlbum`。
 * 而**已经提交到微信后台、且 11-18 就定稿**的
 * 《ABox_用户隐私保护指引_补充文档_2026-11-18.txt》第 87 行仍写着：
 *
 *   「本小程序待提审版本的代码中，未调用以下微信隐私接口或组件：…**相册写入**…」
 *
 * ⇒ 这是**虚假陈述**。后果有两层：
 *   ① 提审入口 2 会按**新包**重新扫描，必然提示「协议与代码有出入」，不就地补勾就提交不上去；
 *   ② 即便提交上去了，真机上未声明的隐私接口会被平台拦截，
 *      `saveImageToPhotosAlbum` 必失败，而代码 catch 后引导用户「去设置」——
 *      那里**根本不存在**相册开关（因为没声明），用户走进死路。
 *
 * 同一个坑 2026-11-20 已经踩过一次（加了 `chooseAvatar` 却仍写「未调用选图接口」，
 * 17:4x 被驳回）。**同一个形状连犯两次，说明缺的是自动比对，不是记性。**
 *
 * 同批还炸出第二类：祝总 2026-11-20 两次强调「禁出餐、禁取餐，统一写交付」，
 * `d500a3e` 的提交信息也自称「出餐/取餐统一改交付」，但产物里仍有 3 处用户可见：
 *   · `pages/order-create`  「取餐人信息」「请填写取餐人称呼」（下单页 = 审核员必经）
 *   · `pages/meal-history`  「按出餐日归档」
 *   · `pages/traceability`  「加工与出餐」  ← 最危险：暗示现制餐饮，与「预包装食品」类目冲突
 * 而既有的 `mp:ux-terms` **只查「商品 / 件数」，完全不查「出餐 / 取餐」** ⇒ 门禁真空。
 *
 * ## 判据（四条，均「两份表述必须相等」同族）
 *
 *   A. **隐私声明 ↔ 代码调用**：代码里出现的每个微信隐私接口，其「声明名」必须在
 *      `DECLARED` 集合内。集合的真源是微信后台已提交的那份指引（见 `DECLARED` 注释）。
 *   B. **用户可见禁用词**：`pages/` + `components/` 的 `.vue`、`constants/agreements.ts`，
 *      以及 `packages/shared-types/src` 全量 `.ts`（剥注释后）不得出现
 *      「出餐」「取餐」「待取」「自提」。注释与内部变量名不在此判据内（`mealDate` /
 *      「出餐日」注释按 2026-11-20 口径**允许保留**，因为用户看不见）。
 *
 *      ⭐ **2026-12-03 补两次真空**（都是「判据只覆盖自己那一层」）：
 *      ① **共享包不在扫描范围**：订单状态的对外文案真源是
 *         `packages/shared-types/src/enums/order-status.ts`，它不在 `apps/miniprogram/src` 下
 *         ⇒「待出餐 / 已出餐 / 待取餐」在团长与用户端**活了整整一个版本**，
 *         而本判据每次都是绿的。文案真源在哪里，判据就必须跟到哪里。
 *      ② **禁词只列了「出餐 / 取餐」，漏了「待取」**：`workbench` 的「N 份待取」
 *         不含「取餐」二字，精确匹配自然放过。词表按**最小不可再分的短语**列，
 *         不按「整句」列 —— 否则每换一种说法就漏一次。
 *   C. **页面注册 ↔ 文件**：`pages.json` 每条必须在磁盘有 `.vue`；反之每个 `.vue` 必须注册。
 *   D. **死页**：注册了却**全仓零跳转引用**的页面 ⇒ 报（审核员即便点不到，也是功能缺口；
 *      合法的扫码落地页必须写进 `DEAD_PAGE_ALLOW` 并说明理由）。
 *
 * 四条都**不是恒绿**：A/B 靠注入样本自证，C/D 靠临时目录自证（见 `selfTest()`）。
 * 0 样本一律 EXIT=2（恒绿 / 恒 N/A = 没有检查）。
 *
 * 退出码：0 通过 · 1 有问题 · 2 自证失败或样本为 0（**不静默放行**）
 *
 * 用法：
 *   node scripts/check-mp-release.mjs            # A~D（源码层）
 *   node scripts/check-mp-release.mjs --with-dist # 额外校验编译产物（四件套 + usingComponents）
 *   node scripts/check-mp-release.mjs --selftest  # 只跑自证
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'apps', 'miniprogram', 'src');
const DIST = join(ROOT, 'apps', 'miniprogram', 'dist', 'build', 'mp-weixin');

// ── 词法工具（与 check-mp-ux-terms.mjs / check-mp-bare-call.mjs 同构，保持一份心智模型）──

/**
 * 按位抹掉注释内容，**保留长度与换行** ⇒ 索引仍能映射回原始行号。
 * 字符串字面量内容**原样保留**（toast 文案常常正是被查对象，不能一起剥掉）。
 */
export function stripComments(src) {
  const out = src.split('');
  let i = 0;
  const n = src.length;
  while (i < n) {
    if (src[i] === '<' && src[i + 1] === '!' && src[i + 2] === '-' && src[i + 3] === '-') {
      out[i] = out[i + 1] = out[i + 2] = out[i + 3] = ' ';
      i += 4;
      while (i < n && !(src[i] === '-' && src[i + 1] === '-' && src[i + 2] === '>')) {
        if (src[i] !== '\n') out[i] = ' ';
        i++;
      }
      if (i < n) {
        out[i] = out[i + 1] = out[i + 2] = ' ';
        i += 3;
      }
    } else if (src[i] === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') {
        out[i] = ' ';
        i++;
      }
    } else if (src[i] === '/' && src[i + 1] === '*') {
      out[i] = out[i + 1] = ' ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] !== '\n') out[i] = ' ';
        i++;
      }
      if (i < n) {
        out[i] = out[i + 1] = ' ';
        i += 2;
      }
    } else if (src[i] === "'" || src[i] === '"' || src[i] === '`') {
      const q = src[i];
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\') i++;
        i++;
      }
      i++;
    } else i++;
  }
  return out.join('');
}

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

function walkFiles(dir, exts, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walkFiles(p, exts, acc);
    else if (exts.some((x) => e.endsWith(x))) acc.push(p);
  }
  return acc;
}

// ── 判据 A：隐私接口 ↔ 已声明项 ────────────────────────────────────────────

/**
 * 微信《小程序用户隐私保护指引》需声明的接口 → 后台「开发者处理的信息」对应的中文项名。
 * 只收录**本项目技术栈真的可能用到**的那些；新增接口请同步补这张表（自证会逼你补样本）。
 */
export const PRIVACY_APIS = {
  chooseAvatar: '微信昵称、头像',
  getUserProfile: '微信昵称、头像',
  getUserInfo: '微信昵称、头像',
  chooseImage: '选中的照片或视频信息',
  chooseMedia: '选中的照片或视频信息',
  chooseVideo: '选中的照片或视频信息',
  chooseMessageFile: '选中的文件',
  saveImageToPhotosAlbum: '相册（仅写入）权限',
  getLocation: '位置信息',
  getFuzzyLocation: '位置信息',
  chooseLocation: '位置信息',
  choosePoi: '位置信息',
  chooseAddress: '通讯地址',
  getPhoneNumber: '手机号',
  chooseInvoiceTitle: '发票信息',
  chooseInvoice: '发票信息',
  getWeRunData: '微信运动步数',
  chooseLicensePlate: '车牌号',
  getClipboardData: '读取你的剪切板',
  setClipboardData: '读取你的剪切板',
  getRecorderManager: '麦克风',
  startRecord: '麦克风',
  createCameraContext: '摄像头',
  openBluetoothAdapter: '蓝牙',
  addPhoneContact: '通讯录（仅写入）',
  addCalendarEvent: '日历（仅写入）',
};

/**
 * 已向微信后台声明（并已提交审核）的信息项 —— **真源**：
 * 《ABox_用户隐私保护指引_补充文档_2026-11-18.txt》
 *   · §附一 声明「微信昵称、头像」（chooseAvatar，用户主动点击）
 *   · §正文 声明「读取你的剪切板」（仅写入、不读取）
 * ⚠️ 一旦在后台补勾了新的信息项，**必须同步把中文项名加到这里**，
 *    否则门禁会继续报红（这是有意的：后台与本表是两份表述，不允许只改一边）。
 */
export const DECLARED = new Set(['微信昵称、头像', '读取你的剪切板']);

/** @returns {{hits:Array<{file:string,line:number,api:string,need:string}>, scanned:number}} */
export function scanPrivacy(srcRoot, declared = DECLARED) {
  const files = [
    ...walkFiles(join(srcRoot, 'pages'), ['.vue', '.ts']),
    ...walkFiles(join(srcRoot, 'components'), ['.vue', '.ts']),
    ...walkFiles(join(srcRoot, 'composables'), ['.ts']),
    ...walkFiles(join(srcRoot, 'api'), ['.ts']),
    ...walkFiles(join(srcRoot, 'utils'), ['.ts']),
    ...walkFiles(join(srcRoot, 'stores'), ['.ts']),
  ];
  const hits = [];
  for (const f of files) {
    const raw = readFileSync(f, 'utf8');
    const src = stripComments(raw);
    for (const [api, need] of Object.entries(PRIVACY_APIS)) {
      let idx = src.indexOf(api);
      while (idx !== -1) {
        if (!declared.has(need)) {
          hits.push({
            file: relative(ROOT, f).replace(/\\/g, '/'),
            line: lineOf(src, idx),
            api,
            need,
          });
        }
        idx = src.indexOf(api, idx + api.length);
      }
    }
  }
  return { hits, scanned: files.length };
}

// ── 判据 B：用户可见禁用词 ────────────────────────────────────────────────

/** 2026-11-20 祝总两次强调：对外/用户可见文案禁「出餐」「取餐」（都带餐饮语义），统一「交付」。 */
export const BANNED_WORDS = ['出餐', '取餐', '待取', '自提'];

/**
 * 豁免表（相对 `apps/miniprogram/src`）。**默认空** —— 每加一条都要写清为什么用户看不见。
 * 例：某页把词放在 `<!-- -->` 注释里时**不必**加豁免（stripComments 已剥掉）。
 */
export const BANNED_ALLOW = [
  /**
   * 供应商类型标签（`出餐型 / 集散型 / 混合型`）是**运营后台内部术语**，用户端零消费
   * （2026-12-03 grep 已证：`SUPPLIER_TYPE_LABEL` 除定义处外无任何引用，小程序端不出现）。
   * 供应商确实"出餐"，强行改「备货型」会让运营对不上行业口径 —— 本判据治的是
   * **用户可见**的餐饮语义泄漏，不是后台行业术语。
   */
  'packages/shared-types/src/enums/supplier-admin.ts',
];

/**
 * 共享包里**会渲染给用户**的文案目录（状态文案 / 协议正文都在这里）。
 *
 * ⚠️ 它不在 `apps/miniprogram/src` 下，所以历史上的扫描范围天然漏掉它 ——
 *    「待出餐」正是因此活过一个版本。默认纳入；自证时传 `[]` 以免依赖真实文件内容。
 */
export const SHARED_COPY_SRC = join(ROOT, 'packages', 'shared-types', 'src');

export function scanBannedWords(srcRoot, allow = BANNED_ALLOW, extraDirs = [SHARED_COPY_SRC]) {
  // ⭐ 2026-11-25 补真空：协议正文同样用户可见——它渲染在《隐私政策》《用户协议》页，
  //    是用户必读文本。此前只扫 .vue，导致 `agreements.ts` 里的「取餐人称呼」整轮体检没被发现。
  // ⭐ 2026-12-03 再补：共享包的 .ts（状态文案真源）同样渲染给用户，默认一并扫。
  const agreementTs = join(srcRoot, 'constants/agreements.ts');
  const files = [
    ...walkFiles(join(srcRoot, 'pages'), ['.vue']),
    ...walkFiles(join(srcRoot, 'components'), ['.vue']),
    ...(existsSync(agreementTs) ? [agreementTs] : []),
    ...extraDirs.flatMap((d) => walkFiles(d, ['.ts'])),
  ].filter((p) => {
    // ⚠️ 两种相对基准都要比：共享包不在 `srcRoot` 下，只比 srcRoot 会让豁免对它失效。
    const relSrc = relative(srcRoot, p).replace(/\\/g, '/');
    const relRoot = relative(ROOT, p).replace(/\\/g, '/');
    return !allow.some((pre) => relSrc.startsWith(pre) || relRoot.startsWith(pre));
  });
  const hits = [];
  for (const f of files) {
    const src = stripComments(readFileSync(f, 'utf8'));
    for (const w of BANNED_WORDS) {
      let idx = src.indexOf(w);
      while (idx !== -1) {
        const line = lineOf(src, idx);
        const text = src.split('\n')[line - 1].trim().slice(0, 80);
        hits.push({ file: relative(ROOT, f).replace(/\\/g, '/'), line, word: w, text });
        idx = src.indexOf(w, idx + w.length);
      }
    }
  }
  return { hits, scanned: files.length };
}

// ── 判据 C/D：页面注册 ↔ 文件、死页 ──────────────────────────────────────

/** pages.json 带注释（uni-app 允许），先剥再解析。 */
export function readPagesJson(srcRoot) {
  const raw = readFileSync(join(srcRoot, 'pages.json'), 'utf8');
  const json = stripComments(raw);
  return JSON.parse(json);
}

/**
 * @param {Set<string>} deadAllow 允许「注册但源码零跳转」的页面（扫码/分享落地页）：
 *   键=页面 path，值=为什么合法。
 */
export function scanPages(srcRoot, deadAllow = DEAD_PAGE_ALLOW) {
  const cfg = readPagesJson(srcRoot);
  const registered = cfg.pages.map((p) => p.path);
  const problems = [];

  // C1：注册 → 文件必须存在
  for (const p of registered) {
    if (!existsSync(join(srcRoot, `${p}.vue`))) {
      problems.push({
        kind: 'missingFile',
        page: p,
        detail: `pages.json 注册了 ${p}，但磁盘没有 ${p}.vue`,
      });
    }
  }

  // C2：文件 → 必须注册
  const onDisk = walkFiles(join(srcRoot, 'pages'), ['.vue']).map((f) =>
    relative(srcRoot, f)
      .replace(/\\/g, '/')
      .replace(/\.vue$/, ''),
  );
  for (const p of onDisk) {
    if (!registered.includes(p)) {
      problems.push({
        kind: 'unregistered',
        page: p,
        detail: `存在 ${p}.vue 但未在 pages.json 注册（用户永远进不去）`,
      });
    }
  }

  // D：死页 —— 全仓 `src` 内除 pages.json / **该页自身**外，是否出现过其路径
  //
  // ⚠️ 2026-11-25 首次跑就踩了自己的坑：早先写法是「排除 onDisk 里的所有页面文件」，
  //    于是每个页面的引用者（别的页面 .vue）也被一并排除 —— 23 页全被误判死页。
  //    这正是「探针写错 ⇒ 假红」的典型：判据必须**只排除该页自身**，其余全部参与检索。
  const fileTexts = [...walkFiles(srcRoot, ['.vue']), ...walkFiles(srcRoot, ['.ts'])]
    .filter((f) => !f.endsWith('pages.json'))
    .map((f) => ({ f: f.replace(/\\/g, '/'), text: stripComments(readFileSync(f, 'utf8')) }));

  for (const p of registered) {
    if (deadAllow[p]) continue;
    const blob = fileTexts
      .filter((x) => !x.f.endsWith(`/${p}.vue`))
      .map((x) => x.text)
      .join('\n');
    if (blob.includes(`/${p}`)) continue;
    problems.push({
      kind: 'deadPage',
      page: p,
      detail: `注册了 ${p}，但全仓无任何跳转/链接引用（死页）`,
    });
  }

  return { problems, registered: registered.length, onDisk: onDisk.length };
}

/**
 * 白名单：注册了但没有「跳转」的合法页面。
 * · `pages/leader-invite` —— 扫码/分享卡片落地页，由微信以 scene/query 直接打开，
 *   代码里不会有 navigateTo 指向它（`leader/share.vue` 的分享卡片才是入口）。
 */
export const DEAD_PAGE_ALLOW = {
  'pages/leader-invite/leader-invite':
    '2026-12-01 起新分享卡片与海报二维码都改落首页（`pages/index/index`），本页不再被新代码引用；' +
    '保留注册只为**已发出的旧分享卡片**仍能打开 —— 旧卡片的 path 写死在客户端，改不回来。' +
    '（新入口见 `share.service.ts` 的 `LANDING_PATH` 与首页邀请条）',
  'pages/supplier/detail':
    '供应商执照墙，2026-11-26 随预包装零售路线废止 —— 品牌方营业执照我方既无权公示也拿不到，' +
    '该公示的是平台自身的「仅销售预包装食品备案」，入口已统一收敛到「关于我们」' +
    '（追溯页与商品弹窗均改为跳 pages/about/about）。页面保留注册是为不动 31 页的提审口径；' +
    '其 DEMO 假执照编号与 AI 生成的空白许可证图已从库中清空，且不提供任何入口。',
};

// ── 附加：编译产物契约（--with-dist）──────────────────────────────────────

export function scanDist(distRoot) {
  const problems = [];
  if (!existsSync(join(distRoot, 'app.json')))
    return { problems: [{ kind: 'noDist', detail: '未找到产物 app.json' }], pages: 0 };
  const app = JSON.parse(readFileSync(join(distRoot, 'app.json'), 'utf8'));
  if (!existsSync(join(distRoot, 'app.js')))
    problems.push({ kind: 'missingFile', detail: 'app.js 缺失' });
  if (!existsSync(join(distRoot, 'app.wxss')))
    problems.push({ kind: 'missingFile', detail: 'app.wxss 缺失' });

  for (const p of app.pages) {
    for (const ext of ['.js', '.json', '.wxml']) {
      if (!existsSync(join(distRoot, `${p}${ext}`))) {
        problems.push({
          kind: 'missingPagePart',
          detail: `产物缺 ${p}${ext}（页面会白屏且不报错）`,
        });
      }
    }
    const jf = join(distRoot, `${p}.json`);
    if (existsSync(jf)) {
      const j = JSON.parse(readFileSync(jf, 'utf8'));
      for (const [name, target] of Object.entries(j.usingComponents || {})) {
        if (target.startsWith('/') || target.startsWith('plugin://')) continue;
        const base = resolve(dirname(jf), target);
        for (const ext of ['.js', '.wxml']) {
          if (!existsSync(`${base}${ext}`)) {
            problems.push({
              kind: 'missingComponent',
              detail: `${p} 引用组件 ${name} → 缺 ${relative(distRoot, base)}${ext}`,
            });
          }
        }
      }
    }
  }
  return { problems, pages: app.pages.length };
}

// ── 自证：证明断言抓得住（不造假样本 = 没写检查）────────────────────────────

export function selfTest() {
  const tmp = join(tmpdir(), `abox-mp-release-selftest-${process.pid}`);
  const fails = [];
  const check = (cond, label) => {
    if (!cond) fails.push(label);
    console.log(`${cond ? '  ✔' : '  ✘'} ${label}`);
  };
  try {
    mkdirSync(join(tmp, 'pages', 'x'), { recursive: true });
    // 自证 A：未声明接口必须报
    writeFileSync(
      join(tmp, 'pages', 'x', 'x.vue'),
      `<template><view /></template>\n<script setup>\nuni.saveImageToPhotosAlbum({ filePath: 'a' });\n</script>\n`,
      'utf8',
    );
    const a1 = scanPrivacy(tmp, new Set(['微信昵称、头像']));
    check(
      a1.hits.length === 1 && a1.hits[0].api === 'saveImageToPhotosAlbum',
      'A·必报：未声明的 saveImageToPhotosAlbum 被抓住',
    );

    // 自证 A·必不报：已声明接口 + 注释里的接口名都不许报
    writeFileSync(
      join(tmp, 'pages', 'x', 'x.vue'),
      `<template><view /></template>\n<script setup>\n// 这里说明为什么不用 chooseImage\nuni.setClipboardData({ data: 'a' });\n</script>\n`,
      'utf8',
    );
    const a2 = scanPrivacy(tmp, new Set(['读取你的剪切板']));
    check(a2.hits.length === 0, 'A·必不报：已声明的剪切板 / 注释里的接口名 均不命中');

    // 自证 B：可见文案必须报，HTML 注释里的不许报
    writeFileSync(
      join(tmp, 'pages', 'x', 'x.vue'),
      `<template><view>加工与出餐</view></template>\n<script setup>\nuni.showToast({ title: '请填写取餐人称呼' });\n</script>\n`,
      'utf8',
    );
    const b1 = scanBannedWords(tmp, BANNED_ALLOW, []);
    check(
      b1.hits.length === 2,
      `B·必报：模板文案 + script 文案各命中一次（实得 ${b1.hits.length}）`,
    );

    writeFileSync(
      join(tmp, 'pages', 'x', 'x.vue'),
      `<template>\n<!-- 旧版叫取餐日，已改交付日 -->\n<view>交付信息</view>\n</template>\n<script setup>\nconst mealDate = '2026-01-01'; // 出餐日（内部变量名，用户不可见）\n</script>\n`,
      'utf8',
    );
    const b2 = scanBannedWords(tmp, BANNED_ALLOW, []);
    check(b2.hits.length === 0, 'B·必不报：注释与内部变量名不命中');

    // 自证 B3：协议正文（.ts 字符串字面量）里的禁用词同样必须报 —— 2026-11-25 补的真空。
    // 不补这条，「只扫 .vue」的旧判据在自证里也永远绿，真空就永远藏着。
    mkdirSync(join(tmp, 'constants'), { recursive: true });
    writeFileSync(
      join(tmp, 'constants', 'agreements.ts'),
      `export const P = [\n  '取餐信息：你填写的取餐人称呼与工位 / 取餐点',\n];\n`,
      'utf8',
    );
    const b3 = scanBannedWords(tmp, BANNED_ALLOW, []);
    check(
      b3.hits.length === 3 && b3.hits.every((h) => h.file.includes('agreements')),
      `B·必报：协议正文里的禁用词被抓（实得 ${b3.hits.length}，应 3）`,
    );
    rmSync(join(tmp, 'constants'), { recursive: true, force: true });

    // 自证 B4（2026-12-03）:共享包的 .ts 必须同样被扫
    //   —— 「状态文案真源在 packages/shared-types，不在 srcRoot 下」曾让「待出餐」躲过整轮门禁。
    const sharedProbe = join(tmp, 'shared-probe');
    mkdirSync(sharedProbe, { recursive: true });
    writeFileSync(
      join(sharedProbe, 'order-status.ts'),
      `export const VIEW = { paid: '待出餐' };\n`,
      'utf8',
    );
    const b4 = scanBannedWords(tmp, BANNED_ALLOW, [sharedProbe]);
    check(
      b4.hits.length === 1 && b4.hits[0].file.includes('order-status'),
      `B·必报：共享包里的状态文案被抓（实得 ${b4.hits.length}，应 1）`,
    );
    rmSync(sharedProbe, { recursive: true, force: true });

    // 自证 C：注册了但没文件 必须报；有文件没注册 也必须报
    writeFileSync(
      join(tmp, 'pages.json'),
      JSON.stringify({ pages: [{ path: 'pages/x/x' }, { path: 'pages/x/ghost' }] }),
      'utf8',
    );
    const c1 = scanPages(tmp, {});
    check(
      c1.problems.some((p) => p.kind === 'missingFile' && p.page === 'pages/x/ghost'),
      'C·必报：pages.json 注册了不存在的页面',
    );
    writeFileSync(join(tmp, 'pages', 'x', 'orphan.vue'), '<template><view /></template>', 'utf8');
    const c2 = scanPages(tmp, {});
    check(
      c2.problems.some((p) => p.kind === 'unregistered' && p.page === 'pages/x/orphan'),
      'C·必报：存在 .vue 却未注册',
    );

    // 自证 D：零引用页面必须报，白名单里的不许报
    const d1 = scanPages(tmp, {});
    check(
      d1.problems.some((p) => p.kind === 'deadPage' && p.page === 'pages/x/x'),
      'D·必报：无任何跳转引用的死页',
    );
    const d2 = scanPages(tmp, { 'pages/x/x': '自证白名单' });
    check(
      !d2.problems.some((p) => p.kind === 'deadPage' && p.page === 'pages/x/x'),
      'D·必不报：白名单页面不报',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return fails;
}

// ── 主流程 ────────────────────────────────────────────────────────────────

function main() {
  const argv = new Set(process.argv.slice(2));
  console.log('== 自证（先证明判据抓得住，再看主流程）==');
  const selfFails = selfTest();
  if (selfFails.length) {
    console.error(
      `\n[FATAL] 自证失败 ${selfFails.length} 条 —— 判据本身不可信，主流程结果无意义。`,
    );
    selfFails.forEach((f) => console.error('  ·', f));
    process.exit(2);
  }
  if (argv.has('--selftest')) {
    console.log('\n自证全过（--selftest 不跑主流程）');
    process.exit(0);
  }

  if (!existsSync(SRC)) {
    console.error(`[FATAL] 源码目录不存在：${SRC}`);
    process.exit(2);
  }

  let fail = 0;
  const section = (title) => console.log(`\n== ${title} ==`);

  // A
  section('A · 隐私声明 ↔ 代码调用');
  const priv = scanPrivacy(SRC);
  if (priv.scanned === 0) {
    console.error('  扫到 0 个文件 ⇒ 判 broken（恒 N/A = 没有检查）');
    process.exit(2);
  }
  if (priv.hits.length === 0)
    console.log(`  ✔ 已扫 ${priv.scanned} 个文件，无「未声明」的隐私接口`);
  else {
    fail += priv.hits.length;
    console.log(`  ✘ ${priv.hits.length} 处未声明接口（真源：微信后台已提交的指引）`);
    const byNeed = new Map();
    priv.hits.forEach((h) => {
      if (!byNeed.has(h.need)) byNeed.set(h.need, []);
      byNeed.get(h.need).push(h);
    });
    for (const [need, list] of byNeed) {
      console.log(`    · 缺声明「${need}」× ${list.length}`);
      list.slice(0, 6).forEach((h) => console.log(`        ${h.file}:${h.line}  ${h.api}`));
    }
    console.log(
      '    ⇒ 修法二选一：① 微信后台「用户隐私保护指引」补勾该项 + 重传补充文档（1–3 工作日）；',
    );
    console.log(
      '                  ② 移除该功能/改走无需声明的路径。**不要只改文档不改代码，也不要只改代码不改文档。**',
    );
  }

  // B
  section('B · 用户可见「出餐 / 取餐」');
  const ban = scanBannedWords(SRC);
  if (ban.scanned === 0) {
    console.error('  扫到 0 个文件 ⇒ 判 broken');
    process.exit(2);
  }
  if (ban.hits.length === 0)
    // ⚠️ 别只写「N 个 .vue」：扫的其实是 .vue + 协议正文（.ts）两类。
    //    文案漏掉后者，会让读日志的人以为协议正文没被覆盖 —— 而 P0 恰恰出在那里。
    console.log(
      `  ✔ 已扫 ${ban.scanned} 个文件（页面/组件 .vue + 协议正文 + 共享包 .ts），` +
        `无禁用词（${BANNED_WORDS.join(' / ')}）`,
    );
  else {
    fail += ban.hits.length;
    console.log(`  ✘ ${ban.hits.length} 处用户可见禁用词（2026-11-20 口径：统一写「交付」）`);
    ban.hits.forEach((h) => console.log(`    ${h.file}:${h.line}  「${h.word}」  ${h.text}`));
  }

  // C + D
  section('C/D · 页面注册 ↔ 文件 / 死页');
  const pages = scanPages(SRC);
  const c = pages.problems.filter((p) => p.kind === 'missingFile' || p.kind === 'unregistered');
  const d = pages.problems.filter((p) => p.kind === 'deadPage');
  if (c.length === 0)
    console.log(`  ✔ 注册 ${pages.registered} 页 / 磁盘 ${pages.onDisk} 页，双向一致`);
  else {
    fail += c.length;
    c.forEach((p) => console.log(`  ✘ [${p.kind}] ${p.detail}`));
  }
  if (d.length === 0)
    console.log(`  ✔ 无死页（白名单 ${Object.keys(DEAD_PAGE_ALLOW).length} 条，均带理由）`);
  else {
    fail += d.length;
    d.forEach((p) => console.log(`  ✘ [deadPage] ${p.detail}`));
    console.log(
      '    ⇒ 接入入口，或从 pages.json 删除；确属扫码落地页请写进 DEAD_PAGE_ALLOW 并注明理由。',
    );
  }

  // 产物
  if (argv.has('--with-dist')) {
    section('E · 编译产物契约');
    if (!existsSync(DIST)) {
      console.log('  (跳过) 未找到产物目录 —— 先跑 `gate.mjs build:mp`');
    } else {
      const dist = scanDist(DIST);
      if (dist.problems.length === 0)
        console.log(`  ✔ ${dist.pages} 页四件套 + usingComponents 全部就位`);
      else {
        fail += dist.problems.length;
        dist.problems.forEach((p) => console.log(`  ✘ [${p.kind}] ${p.detail}`));
      }
    }
  }

  console.log(`\n${fail === 0 ? '✅ ALL PASS' : `❌ ${fail} 个问题`}`);
  process.exit(fail === 0 ? 0 : 1);
}

main();

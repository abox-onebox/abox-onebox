#!/usr/bin/env node
/**
 * ⛔ 小程序「分享卡片封面」不得再用本地静态图 —— 2026-11-29 H6 防复发闸门
 *
 * ## 缺陷本体（真实发生过，不是假设）
 * `pages/index/index.vue` 与 `pages/leader/share.vue` 的 `onShareAppMessage` 都传过
 * `imageUrl: '/static/share-cover.jpg'`。那张图是 **「四菜一饭」的热食实拍**（2026-11-21 换入），
 * 而 2026-10 起小程序在售的是**预包装食品**、货架上根本没有这道商品。于是：
 *   ① 卡片与货架对不上（用户转发出去的东西，我们并不卖）；
 *   ② 更麻烦：它持续对外暗示「这家在做热食」，与申报的经营定性相反。
 * 两张卡片转发量都不低，等于每天都在替我们发错口径的物料。
 *
 * 2026-11-29 已改为**不传 `imageUrl`**，由微信截当前页作封面（首页/邀请页本身就是品牌配色）。
 * 代价是卡片观感不如精修图 —— 但「宁可朴素，不放错的东西」。
 *
 * ## 为什么必须做成门禁而不是靠记性
 * 这个文件的坑在于**它不会报错**：`imageUrl` 指一个不存在的路径，微信照样转发成功，
 * 只是封面用了默认截屏或空白。任何人「想给卡片配张好看的图」时，最顺手的做法就是
 * 往 `src/static/` 扔一张、再把路径填进去 —— 而那多半又会是热食实拍。
 * 编译、e2e、任何构建都不会因此变红（本项目反复踩的「所有机械证据都是绿的」）。
 *
 * ## 判据（唯一真源 `scanShare`；自证与主流程共用同一个函数）
 *   ① `onShareAppMessage` / `onShareTimeline` 的实参里出现 `imageUrl` ⇒
 *      其值必须是 **`https://` 开头的字符串字面量**（外链，走 CDN / 云存储），
 *      或 `constants/index.ts` 里**显式以 `https://` 字面量定义**的具名常量（如 `SHARE_COVER`，
 *      门禁解析到该常量并核对值；2026-12-15 增补）。
 *      本地路径（`/static/...`、相对路径）一律违规；模板串 / 未登记变量**也不放行**
 *      （静态判不了指向，就等于「不知道会不会是热食实拍」）。
 *   ② `apps/miniprogram/src/static/` 下**不得有位图**（png/jpg/jpeg/webp/gif）。
 *      当前真实状态是 0 个 —— 这条是「必须为 0」的断言，不是「无样本」。
 *      要放封面请放 CDN，放本地就会进主包且躲过一切审查。
 *   ③ 覆盖面：必须扫到 ≥2 个分享回调（当前 2 个：首页 + 团长邀请页）。
 *      0 个 ⇒ 判 broken（否则「一个都没扫到」会被当成「没有违规」）。
 *
 * 退出码：0 通过 · 1 有违规 · 2 自证失败或覆盖面不足（不静默放行）
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MP_SRC = join(ROOT, 'apps', 'miniprogram', 'src');
const STATIC_DIR = join(MP_SRC, 'static');
const BITMAP_EXT = /\.(png|jpe?g|webp|gif)$/i;
const SHARE_CALL = /\bon(ShareAppMessage|ShareTimeline)\s*\(/g;
/** 具名常量白名单的来源文件（`SHARE_COVER` 等） */
const CONST_FILE = join(MP_SRC, 'constants', 'index.ts');

/**
 * 收集「值是 https:// 字符串字面量」的导出常量（2026-12-15 增补）
 *
 * 背景：12-14 起 4 处分享回调统一写 `imageUrl: SHARE_COVER`，而本门禁原先只认
 * `imageUrl: 'https://…'` 字面量 ⇒ 4 处全被判「静态无法判定指向」。修法是让常量本身
 * 保持 https 字面量，并把「解析该常量、核对其值确为 https 外链」纳入判据 ——
 * 不是绕过检查：常量值仍然被验证，且模板串/未登记变量照旧一律违规。
 */
function loadHttpsConstants() {
  const map = new Map();
  if (!existsSync(CONST_FILE)) return map;
  const text = readFileSync(CONST_FILE, 'utf8');
  const re = /export\s+const\s+([A-Z][A-Z0-9_]*)\s*=\s*(['"])(https:\/\/[^'"\n]+)\2/g;
  let m;
  while ((m = re.exec(text)) !== null) map.set(m[1], m[3]);
  return map;
}

/** 递归收集 .vue / .ts（跳过 node_modules 与构建产物） */
function collectSources(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const name of readdirSync(cur)) {
      if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
      const abs = join(cur, name);
      if (statSync(abs).isDirectory()) {
        stack.push(abs);
      } else if (/\.(vue|ts)$/.test(name)) {
        out.push(abs);
      }
    }
  }
  return out.sort();
}

/** 从左括号位置做括号配平，取出调用实参文本；配平失败返回 null（调用方必须报 broken） */
function extractArg(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i += 1) {
    const c = src[i];
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(openIdx + 1, i);
    }
  }
  return null;
}

/**
 * 从实参文本里取出 `imageUrl` 的字面量值。
 * @returns {{found: boolean, literal: string|null, snippet: string}}
 *   `found`   = 出现了 imageUrl 这个键
 *   `literal` = 单/双引号字符串字面量的值；模板串 / 变量 / 简写 ⇒ null
 */
function readImageUrl(argText, consts = new Map()) {
  // 只认「对象属性位」上的 imageUrl：`imageUrl:` 或被清空注释后的 `imageUrl,`（简写）
  const m = /(^|[\s{,(])imageUrl\s*:\s*([\s\S]{0,200})/.exec(argText);
  if (!m) {
    const shorthand = /(^|[\s{,(])imageUrl\s*(,|\})/.test(argText);
    return { found: shorthand, literal: null, snippet: shorthand ? 'imageUrl（简写，值不可静态判定）' : '' };
  }
  const rest = m[2];
  const lit = /^(['"])((?:\\.|(?!\1)[\s\S])*?)\1/.exec(rest);
  if (lit) {
    return {
      found: true,
      literal: lit[2],
      snippet: `imageUrl: ${rest.split('\n')[0].trim().slice(0, 80)}`,
    };
  }
  // 具名常量：只放行「值在 constants/index.ts 里是 https:// 字面量」的常量（如 SHARE_COVER）
  const ident = /^([A-Za-z_$][\w$]*)\s*(?:,|\}|$|\n)/.exec(rest.replace(/^\s+/, ''));
  if (ident && consts.has(ident[1])) {
    const value = consts.get(ident[1]);
    return { found: true, literal: value, snippet: `imageUrl: ${ident[1]}（常量 = ${value}）` };
  }
  return {
    found: true,
    literal: null,
    snippet: `imageUrl: ${rest.split('\n')[0].trim().slice(0, 80)}`,
  };
}

/**
 * 唯一真源：扫源码文本，返回分享回调清单与违规项。
 * @param {Array<{file:string, text:string}>} sources
 */
function scanShare(sources, consts = new Map()) {
  const callbacks = [];
  const violations = [];
  const unparsable = [];

  for (const { file, text } of sources) {
    SHARE_CALL.lastIndex = 0;
    let m;
    while ((m = SHARE_CALL.exec(text)) !== null) {
      const openIdx = m.index + m[0].length - 1; // 指向 '('
      const arg = extractArg(text, openIdx);
      const line = text.slice(0, m.index).split('\n').length;
      if (arg === null) {
        unparsable.push(`${relative(ROOT, file)}:${line}`);
        continue;
      }
      const info = readImageUrl(arg, consts);
      callbacks.push({ file: relative(ROOT, file), line, call: m[1], hasImageUrl: info.found });
      if (!info.found) continue;
      if (info.literal !== null && /^https:\/\//i.test(info.literal)) continue; // 外链，合规
      violations.push({
        where: `${relative(ROOT, file)}:${line}`,
        detail:
          info.literal === null
            ? `${info.snippet} —— 静态无法判定指向（模板串 / 变量 / 简写），一律不放行`
            : `${info.snippet} —— 必须是 https:// 外链；本地路径会进主包且躲过审查`,
      });
    }
  }
  return { callbacks, violations, unparsable };
}

/** 扫 src/static 下的位图（uni 会全量复制 static，不看引用） */
function scanStaticBitmaps(dir) {
  if (!existsSync(dir)) return null;
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const name of readdirSync(cur)) {
      const abs = join(cur, name);
      if (statSync(abs).isDirectory()) stack.push(abs);
      else if (BITMAP_EXT.test(name)) out.push(relative(ROOT, abs));
    }
  }
  return out.sort();
}

// ── 自证（无条件前置跑）────────────────────────────────────────────────────
function selftest() {
  const cases = [];
  const base = join(tmpdir(), `abox-share-cover-${Date.now()}`);
  const mkSrc = (name, body) => {
    const p = join(base, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    return { file: p, text: body };
  };
  try {
    // ① 必报：本地静态封面（真实缺陷的原样形态）
    const bad = scanShare([
      mkSrc('bad.vue', `onShareAppMessage(() => ({ title: 'x', imageUrl: '/static/share-cover.jpg' }))`),
    ]);
    cases.push(['① 必报：imageUrl 指向 /static', bad.violations.length === 1]);

    // ② 必报：模板串（静态判不了指向 ⇒ 不许放行）
    const tpl = scanShare([
      mkSrc('tpl.vue', 'onShareAppMessage(() => ({ imageUrl: `/static/${a}.jpg` }))'),
    ]);
    cases.push(['② 必报：模板串 imageUrl', tpl.violations.length === 1]);

    // ③ 必不报：完全不带 imageUrl（当前真实写法）
    const clean = scanShare([
      mkSrc('clean.vue', `onShareAppMessage(() => ({ title: 'ABox', path: '/pages/index/index' }))`),
    ]);
    cases.push(['③ 必不报：无 imageUrl', clean.violations.length === 0 && clean.callbacks.length === 1]);

    // ④ 必不报：https 外链
    const ok = scanShare([
      mkSrc('ok.vue', `onShareAppMessage(() => ({ imageUrl: 'https://cdn.example.com/c.jpg' }))`),
    ]);
    cases.push(['④ 必不报：https 外链', ok.violations.length === 0 && ok.callbacks.length === 1]);

    // ⑤ 必报：static 下放位图
    const d = join(base, 'static');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'share-cover.jpg'), 'x');
    cases.push(['⑤ 必报：static 位图', (scanStaticBitmaps(d) ?? []).length === 1]);

    // ⑥ 必不报：static 目录只有字体（真实状态）
    cases.push([
      '⑥ 必不报：static 仅字体',
      (scanStaticBitmaps(STATIC_DIR) ?? []).length === 0,
    ]);

    // ⑦ 判据：目录不存在 ⇒ null（不许当成「0 个位图」放行）
    cases.push(['⑦ 判据：static 不存在返回 null', scanStaticBitmaps(join(base, 'nope')) === null]);

    // ⑧ 必不报：具名常量，且常量在 constants/index.ts 里是 https 字面量（真实写法 imageUrl: SHARE_COVER）
    const constOk = scanShare(
      [mkSrc('const-ok.vue', `onShareAppMessage(() => ({ imageUrl: SHARE_COVER }))`)],
      new Map([['SHARE_COVER', 'https://api.example.com/static/share-cover.jpg?v=1']]),
    );
    cases.push([
      '⑧ 必不报：具名常量（值为 https 字面量）',
      constOk.violations.length === 0 && constOk.callbacks.length === 1,
    ]);

    // ⑨ 必报：具名常量但不在白名单（未知变量 / 未登记常量 ⇒ 判不了指向）
    const constUnknown = scanShare([
      mkSrc('const-unknown.vue', `onShareAppMessage(() => ({ imageUrl: SOME_LOCAL_PATH }))`),
    ]);
    cases.push([
      '⑨ 必报：未登记常量（无白名单）',
      constUnknown.violations.length === 1 && constUnknown.callbacks.length === 1,
    ]);

    // ⑩ 必报：常量后还有拼接（`SHARE_COVER + '?x'`）—— 不是纯常量引用，仍判违规
    const constExpr = scanShare(
      [mkSrc('const-expr.vue', `onShareAppMessage(() => ({ imageUrl: SHARE_COVER + '?x=1' }))`)],
      new Map([['SHARE_COVER', 'https://api.example.com/static/share-cover.jpg?v=1']]),
    );
    cases.push(['⑩ 必报：常量后还有拼接', constExpr.violations.length === 1]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }

  const pass = cases.filter(([, ok2]) => ok2).length;
  for (const [name, ok2] of cases) console.log(`  ${ok2 ? '✔' : '✘'} ${name}`);
  console.log(`[自证] 汇总 ${pass}/${cases.length}`);
  if (pass !== cases.length) {
    console.log('✘ 自证失败：检查器自身判据已坏，门禁不可用（不静默放行）');
    process.exit(2);
  }
}

selftest();

// ── 主流程 ────────────────────────────────────────────────────────────────
const sources = collectSources(MP_SRC).map((file) => ({ file, text: readFileSync(file, 'utf8') }));
if (sources.length === 0) {
  console.log(`✘ 扫不到源码：${relative(ROOT, MP_SRC)} —— 路径变了或目录被删，判 broken 不许当通过`);
  process.exit(2);
}

const HTTPS_CONSTS = loadHttpsConstants();
const { callbacks, violations, unparsable } = scanShare(sources, HTTPS_CONSTS);

if (unparsable.length) {
  console.log(`✘ 有 ${unparsable.length} 处分享回调括号配平失败（判据无法成立，不许静默跳过）：`);
  for (const u of unparsable) console.log(`  - ${u}`);
  process.exit(2);
}

/**
 * 覆盖面下限：当前真实 2 个（`pages/index/index.vue` + `pages/leader/share.vue`）。
 * 扫到 0 个时 `violations` 必然为 0 —— 那正是「恒绿」的形态，必须显式判红。
 */
const MIN_CALLBACKS = 2;
if (callbacks.length < MIN_CALLBACKS) {
  console.log(
    `✘ 只扫到 ${callbacks.length} 个分享回调（下限 ${MIN_CALLBACKS}）—— ` +
      `「一个都没扫到」不等于「没有违规」，脚本大概率跟错了文件。\n` +
      `  若确为刻意删减，请来改本脚本的 MIN_CALLBACKS 并写明理由。`,
  );
  process.exit(2);
}

const bitmaps = scanStaticBitmaps(STATIC_DIR);

if (violations.length || (bitmaps && bitmaps.length)) {
  if (violations.length) {
    console.log(`✘ 分享卡片封面违规 ${violations.length} 处：`);
    for (const v of violations) console.log(`  - ${v.where}\n    ${v.detail}`);
  }
  if (bitmaps && bitmaps.length) {
    console.log(`✘ src/static 下存在位图 ${bitmaps.length} 个（必须为 0）：`);
    for (const b of bitmaps) console.log(`  - ${b}`);
  }
  console.log(
    '\n  ⛔ 封面请放到 CDN（https 外链）；不要放 src/static ——\n' +
      '     ① uni 会全量复制 static，图会进主包；\n' +
      '     ② 历史上那张就是「四菜一饭」热食实拍，与在售预包装食品及申报口径相反。\n' +
      '     不传 imageUrl 时微信会截当前页，这是当前刻意的选择，不是遗漏。',
  );
  process.exit(1);
}

console.log(`✔ 分享回调 ${callbacks.length} 个 · 均未使用本地静态封面`);
console.log(`③ 覆盖面：${callbacks.length} 个分享回调 · ${sources.length} 个源文件 · static 位图 0 个`);
for (const c of callbacks) console.log(`     · ${c.file}:${c.line} on${c.call}`);

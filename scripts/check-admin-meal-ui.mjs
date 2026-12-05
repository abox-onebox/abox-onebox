#!/usr/bin/env node
/**
 * admin:meal-ui —— 后台「套餐组合」界面契约（静态源码断言）
 *
 * ## 为什么必须有这一道
 *
 * `admin-web` 的 test 脚本是 `echo "admin-web: no tests" && exit 0`（**零测试框架**），
 * 而 `e2e:m1/m2/m3` 全部**直调 API** 造模板 —— **绕过了 `edit.vue` / `template.vue`**。
 * 两者叠加的后果是：界面这一层没有任何断言。
 *
 * 已经付出的代价（2026-12-04 定性、`763279f` 修）：`edit.vue` 用
 * `slots.filter((s) => !s.isStaple)` 推导档位 —— slot4「附品」不是 staple 所以留了下来、
 * slot5「随附」被排除 ⇒ payload 恒为 `[1,2,3,4]`（缺随附、多附品）。
 * 饭类被服务端 `10001` 打回；快消服务端不校验构成，"保存成功"却把随附档的饮品
 * **静默换成了附品档的商品**。而这个缺陷 **活过了整整一个版本，全部门禁都是绿的**。
 *
 * ## 它管什么、不管什么
 *
 * 管：**那几行关键判据还在不在、指向的还是不是同一个真源**。挡住三类回退 ——
 *   ① 有人把档位集合改回硬编码；② 漏传 / 多传 `kind`；③ 候选商品不按品类过滤。
 * 不管：真机视觉、点击体验、样式。**别指望它替代人工验收**。
 *
 * ## 自证（这是本文件最重要的一半）
 *
 * 「恒绿或恒红的检查等于没有检查」。故本脚本每次运行都会：
 *   ① 用**真实未改动**的源码跑一遍 ⇒ 必须全过（必不报样本）；
 *   ② 对**每条判据**各自注入一个对应的病灶 ⇒ 必须**恰好那一条**红（必报样本）；
 *   ③ 自报覆盖度（扫了几个文件、各区域多少字符、命中几处正向锚点）——
 *      任一区域取不到内容就判红，**绝不允许「什么都没扫到」自动通过**。
 *
 * 任一环节不符预期 ⇒ 退出码 1。**没有「跳过」这个结局。**
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

const FILES = {
  edit: 'apps/admin-web/src/views/meal/edit.vue',
  tpl: 'apps/admin-web/src/views/meal/template.vue',
  comp: 'apps/admin-web/src/views/meal/composition.ts',
};

// ---------------------------------------------------------------- 取区域与去注释

/** 取出 `.vue` 的 `<template>` 段（用户可见文案只可能在这里） */
function templateRegion(src) {
  const i = src.indexOf('<template>');
  const j = src.lastIndexOf('</template>');
  return i < 0 || j < i ? '' : src.slice(i + '<template>'.length, j);
}

/** 取出 `.vue` 的 `<script …>` 段；`.ts` 整份就是脚本 */
function scriptRegion(src) {
  const i = src.indexOf('<script');
  if (i < 0) return src;
  const start = src.indexOf('>', i);
  const j = src.indexOf('</script>', start);
  return start < 0 || j < 0 ? '' : src.slice(start + 1, j);
}

/**
 * 去 JS 注释。
 *
 * ⚠️ 必须去：这两个文件里有大段**说明历史缺陷**的注释，里面原样写着
 *    `[1,2,3,4]`、`!s.isStaple`、`不建商品项`。不去注释就把「记录缺陷的注释」
 *    判成「缺陷本身」—— 那是假红的第一大来源。
 * ⚠️ `([^:])//` 而不是直接 `//`：否则 `https://…` 会被截断。
 */
function stripJs(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:])\/\/[^\n]*/g, '$1');
}

/** 去 HTML 注释（同理：注释里记着旧文案） */
function stripHtml(s) {
  return s.replace(/<!--[\s\S]*?-->/g, '');
}

/** `saveEdit` 里那个 payload 字面量（用于判「刻意不传 kind」） */
function payloadBlock(s) {
  const i = s.indexOf('const payload: UpdateTemplatePayload = {');
  if (i < 0) return '';
  const j = s.indexOf('};', i);
  return j < 0 ? '' : s.slice(i, j + 2);
}

// ---------------------------------------------------------------- 判据

/**
 * 每条 = 一个回退风险。
 * `checks[].must` 是正向锚点（这几行必须在），`mustNot` 是反向（这几种写法不许回来）。
 * `mutate` 是**给这条判据自己造的病灶**：拿真实源码改坏一处，确认它真的会红。
 */
const RULES = [
  {
    id: 'U1',
    label: '新建页：档位集合由 isSelectableSlot 派生（不再用 !isStaple 推导）',
    checks: [
      {
        file: 'edit',
        part: 'script',
        must: [/const selectableSlots = computed\(\(\) =>[\s\S]{0,120}?isSelectableSlot\(s\.value\)/],
        mustNot: [/slots\.value\.filter\(\s*\(s\)\s*=>\s*!s\.isStaple\s*\)/],
      },
    ],
    mutate: { file: 'edit', from: 'isSelectableSlot(s.value)', to: '!s.isStaple' },
  },
  {
    id: 'U2',
    label: '新建页：提交必须带 kind（服务端 dto.kind ?? \'meal\'，不传就落成饭类）',
    checks: [{ file: 'edit', part: 'script', must: [/kind:\s*form\.kind\b/] }],
    mutate: { file: 'edit', from: 'kind: form.kind,', to: '' },
  },
  {
    id: 'U3',
    label: '编辑弹窗：档位集合由共享常量派生（不硬编码 [1,2,3,4]）',
    checks: [
      {
        file: 'tpl',
        part: 'script',
        must: [/const editSlots = SET_MEAL_SELECTABLE_SLOTS\.map\(/],
        mustNot: [/const editSlots = \[\s*1\s*,\s*2\s*,\s*3\s*,\s*4\s*\]/],
      },
    ],
    mutate: {
      file: 'tpl',
      from: 'const editSlots = SET_MEAL_SELECTABLE_SLOTS.map((v) => ({',
      to: 'const editSlots = [1, 2, 3, 4].map((v) => ({',
    },
  },
  {
    id: 'U4',
    label: '编辑弹窗：payload 刻意不传 kind（服务端只在 undefined 时沿用原类型）',
    checks: [
      {
        file: 'tpl',
        part: 'script',
        extra: (body, fail) => {
          // 空样本守卫：取不到 payload 块 ⇒ 这条判据会变成「恒绿」，必须判红
          const blk = payloadBlock(body);
          if (blk.length < 40) {
            fail(`payload 块取不到（${blk.length} 字符）—— 该判据已失效`);
            return '';
          }
          return blk;
        },
        mustNot: [/^\s*kind\s*:/m, /payload\.kind\s*=/],
      },
    ],
    mutate: {
      file: 'tpl',
      from: 'const payload: UpdateTemplatePayload = {\n',
      to: 'const payload: UpdateTemplatePayload = {\n    kind: editingKind.value,\n',
    },
  },
  {
    id: 'U5',
    label: '候选商品按套餐类型过滤（品类隔离，与服务端 dishFitsKind 同源）',
    checks: [
      { file: 'edit', part: 'script', must: [/categoryFitsKind\(form\.kind,\s*d\.category\)/] },
      { file: 'tpl', part: 'script', must: [/categoryFitsKind\(editingKind\.value,\s*d\.category\)/] },
    ],
    mutate: { file: 'edit', from: 'categoryFitsKind(form.kind, d.category)', to: 'true' },
  },
  {
    id: 'U6',
    label: '品类判据与服务端同义（只判 category 是否为空，不加枚举匹配）',
    checks: [
      {
        file: 'comp',
        part: 'script',
        must: [/category == null \|\| String\(category\)\.trim\(\) === ''/],
      },
    ],
    mutate: { file: 'comp', from: "category == null || String(category).trim() === ''", to: 'false' },
  },
  {
    id: 'U7',
    label: '用户可见文案：不得回到旧口径（「不建商品项」/「由集散中心统一供应」）',
    checks: [
      { file: 'edit', part: 'template', mustNot: [/不建商品项|由集散中心统一供应/] },
      { file: 'tpl', part: 'template', mustNot: [/不建商品项|由集散中心统一供应/] },
    ],
    mutate: { file: 'edit', from: '<el-card', to: '<p>不建商品项</p>\n          <el-card' },
  },
  {
    id: 'U8',
    label: '档位真源指向共享包（不许在后台再造一份集合字面量）',
    checks: [
      {
        file: 'comp',
        part: 'script',
        must: [/import \{ SET_MEAL_SELECTABLE_SLOTS \} from '@abox\/shared-utils'/],
        mustNot: [/\[\s*1\s*,\s*2\s*,\s*3\s*,\s*5\s*\]/],
      },
    ],
    mutate: {
      file: 'comp',
      from: "import { SET_MEAL_SELECTABLE_SLOTS } from '@abox/shared-utils';",
      to: 'const SET_MEAL_SELECTABLE_SLOTS = [1, 2, 3, 5];',
    },
  },
  {
    id: 'U9',
    label: '两个页面共用同一份判据文件（不许某个页面自己内联一套）',
    checks: [
      { file: 'edit', part: 'script', must: [/from '\.\/composition'/] },
      { file: 'tpl', part: 'script', must: [/from '\.\/composition'/] },
    ],
    mutate: { file: 'tpl', from: "from './composition'", to: "from './composition-legacy'" },
  },
];

// ---------------------------------------------------------------- 执行

const raw = Object.fromEntries(
  Object.entries(FILES).map(([k, p]) => [k, readFileSync(join(ROOT, p), 'utf8')]),
);

/**
 * 取某条 check 待判的正文
 *
 * ⚠️ 只有 `.vue` 才按 `<script>` / `<template>` 切区域。
 *    `.ts` 若也走切分会被**注释里出现的 `<script` 字样**骗到：
 *    `composition.ts` 的头注提到「而不是写在 `edit.vue` 的 `<script setup>` 里」，
 *    于是 `indexOf('<script')` 命中注释、`</script>` 找不到 ⇒ 区域为 0 字符。
 *    （首次运行就是被这条打红的 —— 空样本守卫的价值。）
 */
function bodyOf(texts, c) {
  const src = texts[c.file];
  if (!FILES[c.file].endsWith('.vue')) return stripJs(src);
  if (c.part === 'template') return stripHtml(templateRegion(src));
  return stripJs(scriptRegion(src));
}

/** 跑全部判据，返回失败清单 */
function evaluate(texts) {
  const fails = [];
  let anchors = 0;
  for (const rule of RULES) {
    for (const c of rule.checks) {
      let body = bodyOf(texts, c);
      // ① 空样本守卫：区域取不到 ⇒ 判红（否则「什么都没扫到」会自动通过）
      if (body.trim().length < 50) {
        fails.push({ id: rule.id, msg: `${FILES[c.file]} 的 ${c.part} 区域取不到内容（${body.trim().length} 字符）` });
        continue;
      }
      // ② 局部收窄（如只判 payload 块）
      const narrowed = [];
      if (c.extra) {
        const sub = c.extra(body, (m) => narrowed.push({ id: rule.id, msg: m }));
        if (narrowed.length) {
          fails.push(...narrowed);
          continue;
        }
        body = sub;
      }
      for (const re of c.must ?? []) {
        if (re.test(body)) anchors += 1;
        else fails.push({ id: rule.id, msg: `${FILES[c.file]} 缺少锚点：${re.source.slice(0, 90)}` });
      }
      for (const re of c.mustNot ?? []) {
        if (re.test(body)) fails.push({ id: rule.id, msg: `${FILES[c.file]} 出现了不该有的写法：${re.source.slice(0, 90)}` });
      }
    }
  }
  return { fails, anchors };
}

const baseline = evaluate(raw);
const total = RULES.length;

console.log(`后台套餐界面契约 · 扫 ${Object.keys(FILES).length} 个文件 · ${total} 条判据`);
for (const rule of RULES) console.log(`  · ${rule.id} ${rule.label}`);

// 正向：真实未改动的源码必须全过
if (baseline.fails.length) {
  console.log(`\n✗ 真实源码不通过 ${baseline.fails.length} 处：`);
  for (const f of baseline.fails) console.log(`    [${f.id}] ${f.msg}`);
}

// 反向自证：每条判据各自注入病灶，必须**恰好那一条**红
const selfProof = [];
for (const rule of RULES) {
  const m = rule.mutate;
  const before = raw[m.file];
  if (!before.includes(m.from)) {
    selfProof.push({ id: rule.id, ok: false, why: `病灶锚点在源码里找不到（已漂移）：${m.from.slice(0, 70)}` });
    continue;
  }
  const mutated = { ...raw, [m.file]: before.replace(m.from, m.to) };
  const hit = evaluate(mutated);
  const hitThis = hit.fails.some((f) => f.id === rule.id);
  const extra = hit.fails.filter((f) => f.id !== rule.id);
  selfProof.push({
    id: rule.id,
    ok: hitThis && extra.length === 0,
    why: hitThis
      ? extra.length
        ? `连带误红：${[...new Set(extra.map((f) => f.id))].join(',')}`
        : ''
      : '注入病灶后仍未变红（判据失效）',
  });
}

const proved = selfProof.filter((p) => p.ok).length;
const mutBad = selfProof.filter((p) => !p.ok);
if (mutBad.length) {
  console.log(`\n✗ 反向自证未通过 ${mutBad.length} 条：`);
  for (const p of mutBad) console.log(`    [${p.id}] ${p.why}`);
}

// 覆盖度自报 —— ⚠️ 必须走 `bodyOf` 同一条取数路径，否则展示的数字与实际判据看到的
// 不是同一份内容（首版这里直接调 scriptRegion，`.ts` 那格自报成 0 字符，与实情不符）。
const lens = (file) => ({
  script: bodyOf(raw, { file, part: 'script' }).length,
  template: FILES[file].endsWith('.vue')
    ? bodyOf(raw, { file, part: 'template' }).length
    : null,
});
const covered = Object.keys(FILES).map((f) => {
  const l = lens(f);
  const name = FILES[f].split('/').pop();
  return l.template === null
    ? `${name} ${l.script} 字符`
    : `${name} 脚本 ${l.script} / 模板 ${l.template} 字符`;
});
console.log('\n──────── 汇总 ────────');
console.log(`↳ ① 覆盖度：${covered.join(' · ')}`);
console.log(`↳ ② 正向锚点命中 ${baseline.anchors} 处`);
console.log(`↳ ③ 必不报样本：真实未改动源码 ${total - baseline.fails.length}/${total} 不报`);
console.log(`↳ ④ 必报样本：${proved}/${total} 如期变红（每条判据各自注入病灶，且不连带误红）`);

const pass = baseline.fails.length === 0 && proved === total;
console.log(`\n${pass ? '✓' : '✗'} ${pass ? total : total - baseline.fails.length}/${total} 通过`);
process.exit(pass ? 0 : 1);

/**
 * H6-3 · 上传链路的「扩展名必须由字节决定」门禁（2026-11-29）
 *
 * ## 缺陷本体
 * `media.controller.ts` 与 `user-avatar.controller.ts` 原先各自写
 * `extname(file.originalname ?? '')`，并把客户端给的 `file.mimetype` 原样
 * 传给存储层。两者都是**客户端说了算**：
 *   · 把 PNG 改名成 `a.jpg` 上传 ⇒ 落一个扩展名与内容不符的对象；
 *   · `mimetype` 用 curl 一行就能改。
 * 后果不是"打不开"——微信 `<image>` 多数能容错渲染，于是**长期不一致而无人发现**，
 * 直到要批量转码、或下游（CDN 图片处理 / 内容审核）按错格式处理。
 * 与项目里反复出现的那类缺陷同族：**所有机械证据都是绿的，而对应的事实从未被验过**。
 *
 * ## 为什么判据放在这里而不是 .mjs 脚本里
 * 判据（magic number 表）**只有一份**，在 `src/common/utils/image-magic.ts`。
 * 如果门禁脚本再抄一份，就成了「同一件事两份表述」——本项目已因此栽过多次
 * （套餐构成判据、档位映射、送达时刻）。故本门禁**直接 import 真源函数**，
 * 用同一份实现做自证与断言。这是项目既有范式（`schema:parity` / `order:edges` 同款）。
 *
 * ## 判据
 *   ① 自证：`detectImageKind` 对 PNG / JPEG / GIF / WebP 四种真实签名字节判对；
 *      对非图片（PDF / 纯文本）、超短字节、空值一律 `null`（**不许猜一个格式兜底**）。
 *   ② 静态（2026-12-17 修：判型已下沉到 MediaService，扫描目标跟着实现走）：
 *      · 判型实现单元（`media.service.ts` / `user-avatar.controller.ts`，剥注释后）必须
 *        · 出现 `detectImageKind(` —— 证明真的按字节判；
 *        · 不出现 `extname(` —— 路径式扩展名推导；
 *        · 不出现 `file.mimetype` / `file.originalname` —— 客户端声明不得决定落盘。
 *      · 薄路由（`media.controller.ts` / `staff-upload.controller.ts`）必须调
 *        `uploadImage(` 转交判型实现，且同样不得自己推扩展名/信客户端声明。
 *      ⚠️ 注释里**可以**出现这些词（本仓大量 JSDoc 会引用旧写法讲解它），故先剥注释
 *        再扫 —— 否则每处「讲解」都会被判违规（假阳性会训练人忽略告警）。
 *   ③ 覆盖面：实现单元与薄路由都必须被读到；少一个 ⇒ broken，不许当通过。
 *   ④ 附加（显式标注「本项未适用」）：仓库内**被 git 跟踪**的位图，校验扩展名与魔数一致。
 *      当前真实是 **0 张**（图片都在 CDN / 运行时上传目录），故本项在 CI 里不产生断言 ——
 *      **不得**因此记 OK，脚本每次都会把「0 张」打出来，避免读者误以为它查过了。
 *
 * 退出码：0 通过 · 1 有违规 · 2 自证失败 / 覆盖面不足
 */
import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { extname, join, resolve } from 'path';

import { detectImageKind, extOfKind, mimeOfKind } from '../utils/image-magic';

const ROOT = process.cwd();
/**
 * 判型实现单元：必须自己按字节判（`detectImageKind(`），两处都不许回退成路径/客户端声明。
 * 后台与员工端上传共享 `MediaService.uploadImage()`（判据只有一份），故实现单元是 service。
 */
const UPLOAD_IMPLS = [
  'src/modules/media/media.service.ts',
  'src/modules/user/user-avatar.controller.ts',
];
/** 薄路由：只许把文件转交给 `uploadImage()`，不得自己推扩展名/信客户端声明。 */
const UPLOAD_ROUTES = [
  'src/modules/media/media.controller.ts',
  'src/modules/staff/staff-upload.controller.ts',
];
const ALL_UPLOAD_FILES = [...UPLOAD_IMPLS, ...UPLOAD_ROUTES];

/** 从源码里剥掉块注释与行注释（保留换行，便于报行号；`https://` 里的 `//` 不算注释） */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

let failed = 0;
const selftest: Array<[string, boolean]> = [];

// ── ① 自证：判据函数本身（用真源，不用副本）────────────────────────────────
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const gif = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(6)]);
const webp = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.alloc(4),
  Buffer.from('WEBP', 'ascii'),
]);
const pdf = Buffer.from('%PDF-1.4 xxxxxxxxxx', 'ascii');
const text = Buffer.from('this is not an image at all', 'ascii');

selftest.push(['PNG 签名 → png', detectImageKind(png) === 'png']);
selftest.push(['JPEG 签名 → jpeg', detectImageKind(jpeg) === 'jpeg']);
selftest.push(['GIF 签名 → gif', detectImageKind(gif) === 'gif']);
selftest.push(['WebP 签名 → webp', detectImageKind(webp) === 'webp']);
selftest.push(['PDF 不是图片 → null', detectImageKind(pdf) === null]);
selftest.push(['纯文本 → null', detectImageKind(text) === null]);
selftest.push([
  '空值 → null',
  detectImageKind(null) === null && detectImageKind(undefined) === null,
]);
selftest.push([
  '超短字节（5B）→ null',
  detectImageKind(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d])) === null,
]);
// 缺陷本体：同一个 PNG 字节，函数**只认字节**，返回值与任何"文件名"无关
selftest.push([
  'PNG 字节不会被判成 jpeg（扩展名说 jpg 也不改结论）',
  detectImageKind(png) !== 'jpeg',
]);
selftest.push([
  '四种格式判出的标准后缀互不相同',
  new Set((['png', 'jpeg', 'gif', 'webp'] as const).map((k) => extOfKind(k))).size === 4,
]);
selftest.push([
  '标准 MIME 与后缀同源',
  mimeOfKind('jpeg') === 'image/jpeg' && extOfKind('jpeg') === '.jpg',
]);

// ── ② 静态：判型实现走字节判定，薄路由只能转交 ─────────────────────────────
type Rule = { name: string; must: RegExp[]; mustNot: RegExp[] };
const IMPL_RULES: Rule[] = [
  { name: '按字节判定', must: [/detectImageKind\s*\(/], mustNot: [] },
  { name: '不得用路径推扩展名', must: [], mustNot: [/\bextname\s*\(/] },
  {
    name: '不得信客户端 mimetype/originalname',
    must: [],
    mustNot: [/\bfile\.mimetype\b/, /\bfile\.originalname\b/],
  },
];
const ROUTE_RULES: Rule[] = [
  { name: '转交统一判型实现', must: [/\.uploadImage\s*\(/], mustNot: [] },
  { name: '不得用路径推扩展名', must: [], mustNot: [/\bextname\s*\(/] },
  {
    name: '不得信客户端 mimetype/originalname',
    must: [],
    mustNot: [/\bfile\.mimetype\b/, /\bfile\.originalname\b/],
  },
];

const scanned: string[] = [];
for (const [files, rules] of [
  [UPLOAD_IMPLS, IMPL_RULES],
  [UPLOAD_ROUTES, ROUTE_RULES],
] as Array<[string[], Rule[]]>) {
  for (const rel of files) {
    const abs = join(ROOT, rel);
    if (!existsSync(abs)) {
      console.log(`✘ 找不到上传链路文件：${rel} —— 文件被改名/移动，判 broken（不许当通过）`);
      process.exit(2);
    }
    const code = stripComments(readFileSync(abs, 'utf8'));
    scanned.push(rel);
    for (const rule of rules) {
      for (const re of rule.must) {
        if (!re.test(code)) {
          failed += 1;
          console.log(`✘ ${rel} · ${rule.name}：缺少 ${re}`);
        }
      }
      for (const re of rule.mustNot) {
        if (re.test(code)) {
          const line = code.split('\n').findIndex((l) => re.test(l)) + 1;
          failed += 1;
          console.log(`✘ ${rel}:${line} · ${rule.name}：命中 ${re}（扩展名/类型必须由字节决定）`);
        }
      }
    }
  }
}

// ── ③ 剥注释的自证：注释里提到旧写法**不得**被判违规 ────────────────────────
const sample = [
  '/* 讲解：原写法是 extname(file.originalname ?? "") */',
  '// 也别写 file.mimetype',
  'const kind = detectImageKind(file.buffer);',
].join('\n');
const stripped = stripComments(sample);
selftest.push(['剥注释：注释内的 extname 不再命中', !/\bextname\s*\(/.test(stripped)]);
selftest.push(['剥注释：代码行的 detectImageKind 仍保留', /detectImageKind\s*\(/.test(stripped)]);
// 反向：真实代码行必须能被抓到（否则「剥注释」把判据一起剥没了）
const realBad = stripComments('const ext = extname(file.originalname ?? "");');
selftest.push(['剥注释：真实代码行仍能被抓到', /\bextname\s*\(/.test(realBad)]);

// 两套规则的自证：干净样本必不报、违规样本必报（否则新判据可能恒绿/恒红）
const checkRules = (rules: Rule[], code: string): boolean =>
  rules.every(
    (r) => r.must.every((re) => re.test(code)) && r.mustNot.every((re) => !re.test(code)),
  );
selftest.push([
  '判据：实现单元含 detectImageKind 通过',
  checkRules(IMPL_RULES, 'const k = detectImageKind(file.buffer);'),
]);
selftest.push([
  '判据：实现单元缺 detectImageKind 必报',
  !checkRules(IMPL_RULES, 'const t = file.mimetype;'),
]);
selftest.push([
  '判据：薄路由只转发 uploadImage 通过',
  checkRules(ROUTE_RULES, 'return this.media.uploadImage(file);'),
]);
selftest.push([
  '判据：薄路由出现 extname 必报',
  !checkRules(ROUTE_RULES, 'const e = extname(file.originalname); this.media.uploadImage(file);'),
]);

// ── ④ 附加：仓库内被跟踪的位图，扩展名 ↔ 魔数一致 ─────────────────────────
const KNOWN: Record<string, string[]> = {
  png: ['.png'],
  jpeg: ['.jpg', '.jpeg'],
  gif: ['.gif'],
  webp: ['.webp'],
};
let trackedBitmaps: string[] = [];
try {
  const out = execFileSync(
    'git',
    ['ls-files', '--', '*.png', '*.jpg', '*.jpeg', '*.gif', '*.webp'],
    {
      cwd: ROOT,
      encoding: 'utf8',
    },
  );
  trackedBitmaps = out
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
} catch {
  console.log('ℹ 取不到 git 文件列表（非 git 环境）—— 附加项跳过，主判据不受影响');
}
let bitmapChecked = 0;
for (const rel of trackedBitmaps) {
  const abs = resolve(ROOT, rel);
  if (!existsSync(abs)) continue;
  bitmapChecked += 1;
  const kind = detectImageKind(readFileSync(abs));
  const ext = extname(rel).toLowerCase();
  if (kind === null) {
    failed += 1;
    console.log(`✘ ${rel} · 魔数认不出是图片（内容可能已损坏，或不是图片被改名）`);
  } else if (!KNOWN[kind].includes(ext)) {
    failed += 1;
    console.log(`✘ ${rel} · 扩展名 ${ext} 与真实格式 ${kind} 不符（应改为 ${extOfKind(kind)}）`);
  }
}

// ── 自证汇总（必须放在断言之后、结论之前）──────────────────────────────────
const pass = selftest.filter(([, ok]) => ok).length;
for (const [name, ok] of selftest) console.log(`  ${ok ? '✔' : '✘'} ${name}`);
console.log(`[自证] 汇总 ${pass}/${selftest.length}`);
if (pass !== selftest.length) {
  console.log('✘ 自证失败：判据函数或剥注释实现已坏，门禁不可用（不静默放行）');
  process.exit(2);
}
if (scanned.length !== ALL_UPLOAD_FILES.length) {
  console.log(`✘ 只扫到 ${scanned.length}/${ALL_UPLOAD_FILES.length} 个上传链路文件 —— 覆盖面不足`);
  process.exit(2);
}

if (failed > 0) {
  console.log(`\n✘ 上传链路 · 共 ${failed} 处不合规`);
  console.log('  修法：用 detectImageKind(file.buffer) 判真实格式，ext 与 contentType 由它派生；');
  console.log('        判不出格式就拒绝（PARAM_INVALID），不要拿客户端声明兜底。');
  process.exit(1);
}

console.log(
  `✔ 上传链路按字节判格式：${UPLOAD_IMPLS.length} 个判型实现 + ${UPLOAD_ROUTES.length} 条薄路由全部合规`,
);
console.log(`③ 覆盖面：${scanned.length} 个上传链路文件 · 判据真源 image-magic.ts（未复制）`);
console.log(
  bitmapChecked === 0
    ? '④ 附加项：仓库内被跟踪位图 0 张 —— 本项未适用（图片在 CDN / 运行时上传目录，非仓库物料）'
    : `④ 附加项：仓库内被跟踪位图 ${bitmapChecked} 张，扩展名 ↔ 魔数全部一致`,
);

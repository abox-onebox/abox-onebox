#!/usr/bin/env node
/**
 * 小程序「原生上传链路」契约门禁 —— 2026-12-03
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────────────
 * 2026-12-03 修掉的那个头像缺陷（`d0a7bb2`）的形状是：
 *   `uni.uploadFile` **不走**统一请求层 `api/request.ts`，于是它同时绕过了那里的
 *   **两件**事 —— ① 按 `{code,message,data}` 包装解包；② 把 `10002/401/20014`
 *   转成 `ApiError` 并清本地登录态。
 *   旧实现读顶层 `body.url` ⇒ 恒 `undefined` ⇒ **上传早已落盘入库，端上却永远报错**；
 *   失败分支抛普通 `Error` ⇒ `run()` 的 `instanceof ApiError` 恒假 ⇒ 不重登、不清态。
 *
 * 这类缺陷的共性：**没有任何旧门禁看得见它**。
 *   · `mp:no-bare-call` 只看页面里的调用点有没有被 `run()` 包裹，**不读 api/*.ts 实现体**；
 *   · `mp:auth-state` 只模拟统一 `request()` 的 10002/401/20014，**不模拟 uploadFile 回调**；
 *   · 全仓 `*.spec.ts` 对 `uploadAvatar|me/avatar` **零命中**，小程序侧根本没有 test 目录。
 * ⇒ 只要有人把 `body.data?.url` 改回 `body.url`、把 `@HttpCode(201)` 改成 200、
 *   或在失败分支删掉 `clearAuthStorage()`，**现有全部门禁依旧全绿**。
 *
 * 本门禁把这份契约变成**可跑的行为断言**：真源码 + 假 `uni.uploadFile`，
 * 逐个响应形态喂进去，断言「该 resolve 的 resolve、该 reject 的 reject、该清态的恰好清态」。
 *
 * ── 十条用例（每条都在守一个具体回归）──────────────────────────────────────
 *   A1  201 + `{code:0,data:{url}}`        ⇒ resolve `{url}`，**且不清登录态**（防「无条件清态」）
 *                                          顺带断言鉴权头是 `Bearer <token>`（漏带 ⇒ 服务端 10002）
 *   A2  200 + 同一包装体                    ⇒ 必须 reject（契约是 `@HttpCode(201)`；放宽到 200 是静默降级）
 *   A3  201 但 `data.url` 为空              ⇒ 必须 reject（空 URL 存进 userStore 就是一张破图）
 *   A4  201 但体不是 JSON                   ⇒ reject 且文案含「格式异常」
 *   A5  401 + `{code:10002}`               ⇒ `ApiError` + `isUnauthorized` + token 已从持久化清掉
 *   A6  200 + `{code:10002}`               ⇒ 同 A5（业务错恒 HTTP 200，这条口径最容易漏）
 *   A7  200 + `{code:20014}`（已注销）      ⇒ `ApiError` 但 `isUnauthorized === false`（**只清态、不重试**）
 *   A8  401 但体是 HTML（网关错误页）        ⇒ **仍须清态**（401 是硬信号，不能因为解析失败就放过）
 *   A9  `fail` 回调域名未配置               ⇒ 文案必须点名「uploadFile 合法域名」
 *   A10 `fail` 回调普通网络错误             ⇒ reject 但**不得清态**（网络抖动不是登录态失效）
 *
 * ── 自证（必报变异）：判据有牙齿的证据 ────────────────────────────────────────
 *   只断言「当前源码是对的」是不够的 —— 判据自身失效时它照样绿（恒绿陷阱）。
 *   故每次运行都从**真源码派生**四个失效形态，各自必须被对应用例报出：
 *     M1 `body.data?.url` → `body.url`（≈ 退回缺陷本体）      ⇒ A1 必须红
 *     M2 删掉 `clearAuthStorage();`                            ⇒ A5/A6/A7/A8 必须红
 *     M3 `statusCode === 201` 放宽成 `>= 200`                  ⇒ A2 必须红
 *     M4 摘掉 `CODE_ACCOUNT_CANCELED` 分支                     ⇒ A7 必须红
 *   ⚠️ 变异针**没命中就抛**（`writeMutant` 里 fail-loud），不许静默放行 ——
 *      锚点随源码漂移时你要看到红，而不是看到「全绿但什么都没测」。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node scripts/check-mp-upload-contract.mjs
 *
 * 退出码：0 = 全部通过；1 = 有不达标项；2 = 依赖缺失 / 打包失败
 */
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SCRIPT_DIR, '..');
const SRC = join(REPO, 'apps/miniprogram/src');
/** 被测文件：**真源码**，不是冻结副本 —— 副本会漂移，漂移的判据等于没有判据 */
const USER_TS = join(SRC, 'api', 'user.ts');

const require_ = createRequire(pathToFileURL(join(REPO, 'package.json')).href);
let build;
try {
  ({ build } = require_('esbuild'));
} catch (e) {
  console.error(`❌ 依赖缺失，无法执行判据：${e.message}`);
  console.error('   需要 esbuild（仓根 node_modules，与 check-mp-auth-state.mjs 同一依赖）');
  process.exit(2);
}

// ── 夹具常量 ─────────────────────────────────────────────────────────────────
const TOKEN = 'T-valid';
const URL_OK = 'https://cdn.example.com/avatar/1.png';

/** 假 transport：只实现本链路真正用到的那几个 `uni.*`，其余调用即报错（防静默依赖） */
function makeUni(opts) {
  const store = new Map();
  if (opts.token) store.set('abox_token', opts.token);
  const sink = { uploads: [], removed: [], toasts: [], store };

  globalThis.uni = {
    getStorageSync: (k) => (store.has(k) ? store.get(k) : ''),
    setStorageSync: (k, v) => store.set(k, v),
    removeStorageSync: (k) => {
      sink.removed.push(k);
      store.delete(k);
    },
    showLoading: () => {},
    hideLoading: () => {},
    showToast: (o) => sink.toasts.push(o),
    uploadFile: (o) => {
      sink.uploads.push(o);
      // 异步回调：真实的 success/fail 永不同步执行，同步替身会让「回调里再 await」类缺陷隐形
      setTimeout(() => {
        if (opts.failMsg) o.fail({ errMsg: opts.failMsg });
        else o.success({ statusCode: opts.statusCode, data: opts.data });
      }, 0);
    },
  };
  return sink;
}

async function callUpload(mod, opts) {
  const sink = makeUni(opts);
  let value;
  let error;
  try {
    value = await mod.uploadAvatar('/tmp/choosed-avatar.png');
  } catch (e) {
    error = e;
  }
  return { sink, value, error };
}

const isApiErr = (mod, e) => Boolean(e) && e instanceof mod.ApiError;

/** 断言「这是登录态失效」的最小集合（三条缺一不可，少哪条都会让 run() 的行为错位） */
function authFailures(mod, e, sink, { expectUnauthorized, withBodyMessage }) {
  const bad = [];
  if (!e) bad.push('应当 reject，实际 resolve');
  else if (!isApiErr(mod, e)) bad.push(`必须是 ApiError（否则 use-request 的 instanceof 恒假 ⇒ 不重登），实际 ${e.constructor?.name}`);
  else {
    if (e.isUnauthorized !== expectUnauthorized)
      bad.push(`isUnauthorized 应为 ${expectUnauthorized}，实际 ${e.isUnauthorized}`);
    if (withBodyMessage && !e.message) bad.push('ApiError 必须带服务端 message（用户要看得懂）');
  }
  if (!sink.removed.includes('abox_token')) bad.push('未清本地登录态（token 仍在持久化里 ⇒ 后续请求继续带死 token）');
  if (sink.store.has('abox_token')) bad.push('清态后 storage 里仍有 abox_token');
  return bad;
}

// ── 用例表 ───────────────────────────────────────────────────────────────────
const CASES = [
  {
    id: 'A1',
    title: '201 + 包装体 ⇒ 解包成功 · 不清态 · 带 Bearer',
    opts: () => ({
      token: TOKEN,
      statusCode: 201,
      data: JSON.stringify({ code: 0, message: 'ok', data: { url: URL_OK } }),
    }),
    check: ({ mod, sink, value, error }) => {
      const bad = [];
      if (error) bad.push(`应 resolve，实际 reject：${error.message}`);
      else if (!value || value.url !== URL_OK)
        bad.push(`应返回 {url:'${URL_OK}'}，实际 ${JSON.stringify(value)}`);
      if (sink.removed.length) bad.push(`成功路径不得清态，实际 remove 了 ${sink.removed.join(',')}`);
      const auth = String(sink.uploads[0]?.header?.Authorization ?? '');
      if (auth !== `Bearer ${TOKEN}`) bad.push(`鉴权头应为 "Bearer ${TOKEN}"，实际 "${auth}"`);
      void mod;
      return bad;
    },
  },
  {
    id: 'A2',
    title: '200 + 包装体 ⇒ 必须 reject（契约是 201）',
    opts: () => ({
      token: TOKEN,
      statusCode: 200,
      data: JSON.stringify({ code: 0, message: 'ok', data: { url: URL_OK } }),
    }),
    check: ({ mod, value, error }) => {
      const bad = [];
      if (!error) bad.push(`HTTP 200 不在本端点契约内（后端 @HttpCode(201)）⇒ 必须 reject，实际 resolve ${JSON.stringify(value)}`);
      if (error && isApiErr(mod, error)) bad.push('这里应是普通 Error（业务成功但状态码不符），不该伪装成 ApiError');
      return bad;
    },
  },
  {
    id: 'A3',
    title: '201 但 data.url 为空 ⇒ 必须 reject',
    opts: () => ({
      token: TOKEN,
      statusCode: 201,
      data: JSON.stringify({ code: 0, message: 'ok', data: { url: '' } }),
    }),
    check: ({ value, error }) => {
      const bad = [];
      if (!error) bad.push(`空 URL 必须 reject（存进 userStore 就是一张破图），实际 resolve ${JSON.stringify(value)}`);
      return bad;
    },
  },
  {
    id: 'A4',
    title: '201 但体不是 JSON ⇒ reject 且点名「格式异常」',
    opts: () => ({ token: TOKEN, statusCode: 201, data: '<html>502 Bad Gateway</html>' }),
    check: ({ error }) => {
      const bad = [];
      if (!error) bad.push('非 JSON 体必须 reject');
      else if (!/格式异常/.test(error.message)) bad.push(`文案应点名「格式异常」，实际「${error.message}」`);
      return bad;
    },
  },
  {
    id: 'A5',
    title: '401 + 10002 ⇒ ApiError + 清态',
    opts: () => ({
      token: TOKEN,
      statusCode: 401,
      data: JSON.stringify({ code: 10002, message: '未登录或登录已过期', data: null }),
    }),
    check: ({ mod, sink, error }) =>
      authFailures(mod, error, sink, { expectUnauthorized: true, withBodyMessage: true }),
  },
  {
    id: 'A6',
    title: '200 + 10002 ⇒ 同 A5（业务错恒 HTTP 200）',
    opts: () => ({
      token: TOKEN,
      statusCode: 200,
      data: JSON.stringify({ code: 10002, message: '未登录或登录已过期', data: null }),
    }),
    check: ({ mod, sink, error }) =>
      authFailures(mod, error, sink, { expectUnauthorized: true, withBodyMessage: true }),
  },
  {
    id: 'A7',
    title: '200 + 20014（已注销）⇒ 清态但不重试',
    opts: () => ({
      token: TOKEN,
      statusCode: 200,
      data: JSON.stringify({ code: 20014, message: '账号已注销', data: null }),
    }),
    check: ({ mod, sink, error }) =>
      authFailures(mod, error, sink, { expectUnauthorized: false, withBodyMessage: true }),
  },
  {
    id: 'A8',
    title: '401 但体是 HTML ⇒ 仍须清态',
    opts: () => ({ token: TOKEN, statusCode: 401, data: '<html>401 Authorization Required</html>' }),
    check: ({ mod, sink, error }) => {
      // 体解析不出来 ⇒ message 只能是兜底文案，故不断言 withBodyMessage
      const bad = authFailures(mod, error, sink, { expectUnauthorized: true, withBodyMessage: false });
      return bad;
    },
  },
  {
    id: 'A9',
    title: 'fail：域名未配置 ⇒ 点名 uploadFile 合法域名',
    opts: () => ({ token: TOKEN, failMsg: 'uploadFile:fail url not in domain list' }),
    check: ({ error }) => {
      const bad = [];
      if (!error) bad.push('fail 回调必须 reject');
      else if (!/uploadFile 合法域名/.test(error.message))
        bad.push(`文案应点名「uploadFile 合法域名」（两个白名单是分开的），实际「${error.message}」`);
      return bad;
    },
  },
  {
    id: 'A10',
    title: 'fail：普通网络错误 ⇒ 不清态',
    opts: () => ({ token: TOKEN, failMsg: 'uploadFile:fail timeout' }),
    check: ({ mod, sink, error }) => {
      const bad = [];
      if (!error) bad.push('fail 回调必须 reject');
      if (error && isApiErr(mod, error)) bad.push('网络错误不该包装成 ApiError（会被误判成登录失效）');
      if (sink.removed.length) bad.push('网络抖动不是登录态失效 ⇒ 不得清态');
      return bad;
    },
  },
];

// ── 打包 ─────────────────────────────────────────────────────────────────────
const HARNESS = `
import { uploadAvatar } from '@/api/user';
import { ApiError } from '@/api/request';
import { STORAGE_KEYS } from '@/utils/storage';

export { uploadAvatar, ApiError, STORAGE_KEYS };
`;

/** 变异体路径（真实源码的临时改写版）；null = 用真源码 */
let MUTANT = null;
let bundlePath = null;

async function ensureBundle(mutant = null) {
  MUTANT = mutant;
  const dir = mkdtempSync(join(tmpdir(), 'abox-mp-upload-'));
  bundlePath = join(dir, 'bundle.mjs');

  const EXTS = ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.js'];
  const resolveFile = (base) => {
    for (const ext of EXTS) {
      const p = base + ext;
      if (existsSync(p) && statSync(p).isFile()) return p;
    }
    return null;
  };

  const { errors } = await build({
    absWorkingDir: REPO,
    stdin: { contents: HARNESS, resolveDir: REPO, sourcefile: 'harness.ts', loader: 'ts' },
    outfile: bundlePath,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    nodePaths: [join(REPO, 'node_modules')],
    logLevel: 'warning',
    define: {
      'import.meta.env.MODE': '"development"',
      'import.meta.env.VITE_API_BASE_URL': '"http://127.0.0.1:3999/api/v1"',
      'import.meta.env.VITE_WX_MINI_APPID': '""',
      'import.meta.env.VITE_WX_DEV_LOGIN_CODE': '"dev:1001"',
    },
    plugins: [
      {
        name: 'alias',
        setup(b) {
          b.onResolve({ filter: /^@\// }, (args) => {
            const file = resolveFile(resolve(SRC, args.path.slice(2)));
            if (!file) return { errors: [{ text: `别名未命中：${args.path}` }] };
            // ⚠️ 按**真文件路径**决定是否替换：`api/user.ts` 被页面用 `@/api/user` 引、
            //    被别处用相对路径引，两种写法都必须落到同一份文件，否则变异只改到其中一份。
            if (MUTANT && file === USER_TS) return { path: MUTANT };
            return { path: file };
          });

          /**
           * 变异体落在系统临时目录 ⇒ 它自己的相对 import（`'./request'`）在原目录里找不到。
           * 必须在**解析期**把它们折回 `api/` 真目录 —— 否则变异体一 import 就打包失败，
           * 而失败信息看起来像「依赖缺失」（exit 2），会把「自证跑不起来」伪装成环境问题。
           */
          b.onResolve({ filter: /^\.{1,2}\// }, (args) => {
            if (!MUTANT || resolve(args.resolveDir) !== dirname(MUTANT)) return undefined;
            const file = resolveFile(resolve(dirname(USER_TS), args.path));
            return file ? { path: file } : undefined;
          });
        },
      },
    ],
  });
  if (errors && errors.length) throw new Error(`打包失败：${errors.map((e) => e.text).join(' / ')}`);
  return bundlePath;
}

let importNonce = 0;
async function freshImport(tag) {
  return import(`${pathToFileURL(bundlePath).href}?sc=${tag}&n=${importNonce++}`);
}

// ── 变异：未命中即 fail-loud ─────────────────────────────────────────────────
function writeMutant(from, to, outAbs, expect = 1) {
  const text = readFileSync(USER_TS, 'utf8');
  const n = text.split(from).length - 1;
  if (n === 0) {
    throw new Error(
      `变异失效：api/user.ts 里找不到 \`${from}\` —— 源码形态已变，必须同步更新变异针，而不是放行`,
    );
  }
  if (n !== expect) {
    throw new Error(
      `变异命中数异常：\`${from}\` 命中 ${n} 处（预期 ${expect}）—— 多半是打进注释，必须同步更新变异针`,
    );
  }
  writeFileSync(outAbs, text.split(from).join(to));
  return n;
}

const MUTANTS = [
  {
    id: 'M1',
    name: '`body.data?.url` → `body.url`（≈ 退回缺陷本体）',
    from: 'body.data?.url',
    to: 'body.url',
    /** 该用例必须从绿转红 —— 少一条，这条判据就是「谁也没见过它红」 */
    mustFail: ['A1'],
  },
  {
    id: 'M2',
    name: '删掉 `clearAuthStorage();`（不清态）',
    from: 'clearAuthStorage();',
    to: 'void 0;',
    mustFail: ['A5', 'A6', 'A7', 'A8'],
  },
  {
    id: 'M3',
    name: '`statusCode === 201` 放宽成 `>= 200`',
    from: 'res.statusCode === 201 && body.code === 0 && url',
    to: 'res.statusCode >= 200 && body.code === 0 && url',
    mustFail: ['A2'],
  },
  {
    id: 'M4',
    name: '摘掉 `CODE_ACCOUNT_CANCELED` 分支（已注销不清态）',
    from: 'body.code === CODE_ACCOUNT_CANCELED',
    to: 'false',
    mustFail: ['A7'],
  },
];

// ── main ─────────────────────────────────────────────────────────────────────
const t0 = Date.now();
const bad = [];
const lines = [];

async function runAll(tag) {
  const mod = await freshImport(tag);
  const out = [];
  for (const c of CASES) {
    const r = await callUpload(mod, c.opts());
    // 0 样本守卫：`uni.uploadFile` 一次都没被调用 ⇒ 用例根本没执行，不许当「通过」
    const empty = r.sink.uploads.length === 0 ? [`${c.id} 未发出 uploadFile 请求 —— 判据空转`] : [];
    const errs = [...empty, ...c.check({ mod, ...r })];
    out.push({ id: c.id, title: c.title, errs });
  }
  return out;
}

try {
  await ensureBundle();
  const results = await runAll('real');

  lines.push('── 用例（真源码 + 假 uni.uploadFile）──');
  for (const r of results) {
    if (r.errs.length) {
      bad.push(...r.errs.map((e) => `${r.id} ${e}`));
      lines.push(`✘ ${r.id} ${r.title}`);
      for (const e of r.errs) lines.push(`    ❌ ${e}`);
    } else {
      lines.push(`✔ ${r.id} ${r.title}`);
    }
  }

  // ── 必报变异：只在真源码全绿时才有意义 ────────────────────────────────────
  //    真源码已红 ⇒ 结论明确；此时再造变异体只会让同一批错误重复计数，掩盖真正的第一因。
  const clean = results.every((r) => r.errs.length === 0);
  const mutDir = mkdtempSync(join(tmpdir(), 'abox-mp-upload-mut-'));
  let mutPassed = 0;

  if (clean) {
    lines.push('');
    lines.push('── 自证（必报变异：判据有牙齿的证据）──');
    for (const m of MUTANTS) {
      const p = join(mutDir, `${m.id}.ts`);
      const n = writeMutant(m.from, m.to, p);
      await ensureBundle(p);
      const mr = await runAll(m.id);
      const map = new Map(mr.map((r) => [r.id, r]));
      const missed = m.mustFail.filter((id) => (map.get(id)?.errs.length ?? 0) === 0);
      if (missed.length) {
        bad.push(`必报 ${m.id} 未被报出：${missed.join('/')} 仍绿 —— 该判据已失效`);
        lines.push(`✘ ${m.id} ${m.name}（${n} 处）`);
        lines.push(`    ❌ 期望转红的用例没有转红：${missed.join(' / ')}`);
      } else {
        mutPassed += 1;
        lines.push(`✔ ${m.id} ${m.name}（${n} 处）⇒ ${m.mustFail.join('/')} 已转红`);
      }
    }
  } else {
    lines.push('');
    lines.push('（真源码已不达标 ⇒ 跳过必报变异：结论已经明确，判据显然有牙齿）');
  }

  lines.push('');
  lines.push(`[自证] 汇总 ${mutPassed}/${MUTANTS.length} 通过`);
  lines.push(
    `③ 覆盖面： ${results.length} 个用例 · ${MUTANTS.length} 个必报变异 · 扫描 1 个源文件（api/user.ts）`,
  );
} catch (e) {
  console.error(`❌ 判据未真正跑完：${e.message}`);
  process.exit(2);
}

for (const l of lines) console.log(l);
console.log('');
if (bad.length) {
  console.log(`❌ 共 ${bad.length} 项未达标（${Date.now() - t0}ms）`);
  process.exit(1);
}
console.log(`✅ 全部通过（${Date.now() - t0}ms）`);
process.exit(0);

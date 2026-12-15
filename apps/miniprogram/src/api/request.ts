/**
 * api/request —— 统一请求层（《接口规范 v1.0》§1.1 / §1.2 / §1.4 / §1.7）
 *
 * 职责：
 *   · 拼 baseUrl、注入 `Authorization` / `X-Client` / `X-Request-Id`
 *   · 注入 `Idempotency-Key`（下单 / 支付创建必填，§1.7）
 *   · 解包统一响应 `{ code, message, data, requestId, timestamp }`
 *   · 业务码 ≠ 0 一律转成 `ApiError`（**HTTP 200 也算失败** —— 见 §1.2 约定）
 *   · `10006 重复提交` 且携带 `data` 时按 **成功** 返回（幂等回放，§1.4）
 *
 * ⚠️ 本文件**不依赖任何 store / 登录流程**（否则与 utils/auth.ts 形成模块环）。
 *    需要「未登录先登录、401 自动重试」的调用方请用 `composables/use-request.ts`。
 */
import { HEADER } from '@abox/shared-types';
import type { ApiResponse } from '@abox/shared-types';

import { ENV } from '@/constants/env';
import { uuid } from '@/utils/format';
import { getToken, clearAuthStorage } from '@/utils/storage';

/** 成功码 */
export const CODE_OK = 0;
/** 幂等键命中（重复提交）—— 详见 §1.4 */
export const CODE_DUPLICATE_SUBMIT = 10006;
/** 未登录 / token 失效 */
export const CODE_UNAUTHORIZED = 10002;
/** 无权限 */
export const CODE_FORBIDDEN = 10003;
/** 触发限流 */
export const CODE_TOO_MANY_REQUESTS = 10005;
/** U11 截单后自助取消被拒 → 需团长代退（payload 带 leaderContact） */
export const CODE_REFUND_NOT_ALLOWED = 40004;
/** U19 账号已注销（M5-20）—— 登录与任何调用都会命中，端上要给**终态页**而不是 toast */
export const CODE_ACCOUNT_CANCELED = 20014;
/** U19 暂不能注销（M5-20）—— payload 带 `reasons: string[]`，端上逐条列出即可 */
export const CODE_ACCOUNT_CANCEL_BLOCKED = 20015;
/**
 * U-B1 未绑定办公楼（`ab_user.building_id` 为空）
 *
 * ⭐ 端上收到本码 → 空态主按钮换成「选择办公楼」直达自助选楼页；
 *    它与 `60011 BUILDING_NOT_GROUPED`（如「该办公楼暂未开通服务，请联系运营」）是**两件事** ——
 *    前者用户能自己解决，后者只能找运营。合成一码时端上就只能给一句两可的兜底文案。
 *
 * ⚠️ 两者**处置动作不同，不要按「都算没找到」并成一路**：
 *    本码 `20016` → 用户能自己解决（去「我的」自助选楼）；
 *    `60011`    → 用户自己解决不了，只能找运营（去后台给该楼配楼群）。
 */
export const CODE_BUILDING_UNBOUND = 20016;

/**
 * W1 · 全局已停售（U6 下单被拦）—— payload `{ reason }`（运营填的停售说明）
 *
 * ⚠️ **不要写成 `60010`**：那是 `BUILDING_SUSPENDED`（**某栋楼**被停用），与本码号位相邻、
 *    极易记串。写错的后果是静默的 —— 端上会把「全站停售」显示成「你这栋楼停了」，
 *    而其余楼其实也停了。⇒ 判停售必须比对**码号**，别比对文案（判据 W1-UI-2）。
 *    《落码规格》§8：`SALES_PAUSED = 60009`，message「当前已暂停接单」。
 */
export const CODE_SALES_PAUSED = 60009;

/**
 * 下单必须已有团长（`30026 LEADER_REQUIRED`，2026-12-03 新增）
 *
 * 业务变了：ABox 是**熟人代餐**，团长只给自己团里的人送，所以「没选团长 = 下不了单」。
 * 服务端 `POST /orders` 硬拦并回带 `data.action` 说明成因：
 *   · `select_leader`   —— 从没选过团长
 *   · `leader_inactive` —— 选过，但那位团长已不再服务本楼（停职 / 换楼）
 *
 * ⚠️ 端上**不能**自己判「有没有团长」来提前拦：`daily.leader` 是页面打开时的快照，
 *    用户在别处（首页弹层 / 另一台设备）改了归属，快照就过期了。
 *    以服务端这一码为准，端上只负责给出下一步动作（去选团长）。
 */
export const CODE_LEADER_REQUIRED = 30026;

/** 业务异常（携带服务端 code / data / requestId，便于端上分支与排障） */
export class ApiError extends Error {
  readonly code: number;
  /** 业务载荷（如 U11 截单后的 leaderContact、幂等回放的首次结果） */
  readonly payload: unknown;
  readonly requestId: string;
  /** HTTP 状态码（仅 401/403/429 等语义码才有意义） */
  readonly httpStatus: number;

  constructor(
    code: number,
    message: string,
    payload: unknown = null,
    requestId = '',
    httpStatus = 0,
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.payload = payload;
    this.requestId = requestId;
    this.httpStatus = httpStatus;
  }

  /** 是否「未登录 / 登录已过期」 */
  get isUnauthorized(): boolean {
    return this.code === CODE_UNAUTHORIZED || this.httpStatus === 401;
  }
}

export interface RequestOptions {
  /** 路径（不含 baseUrl），如 `/orders` */
  url: string;
  /**
   * HTTP 方法。
   *
   * ⚠️ 联合类型**必须**含 `HEAD` / `OPTIONS`：下面 `request()` 里那句
   *   「GET / HEAD / OPTIONS 不带体」的守卫要按方法判，而 TS 会把**不在联合里**的
   *   字面量比较判成 `TS2367`（「该比较无意义」）。也就是说——**漏了这两个，
   *   那句守卫在类型层面就是半残的**：`HEAD`/`OPTIONS` 永远进不来，`GET` 之外的
   *   分支也拿不到它们的类型。（2026-10-27 修：`vue-tsc` 实跑抓到 2 条 TS2367。）
   */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
  data?: Record<string, unknown>;
  /** 是否携带 JWT（默认 true；登录 / 邀请落地等公开接口传 false） */
  auth?: boolean;
  /** 幂等键（`Idempotency-Key`，同一意图内复用同一个值） */
  idempotentKey?: string;
  /** 是否展示全屏 loading（默认 false，由页面按场景决定） */
  loading?: boolean;
  /**
   * best-effort **旁路请求**标记：`true` = 即便命中「未登录 / 已注销」也**不清本地登录态**
   * （默认 `false` = 清）。
   *
   * ⚠️ 为什么要有这个开关（`P1-16`）：
   *    「token 是否还有效」这件事本该由**登录流程**裁决，但 `request()` 是按**单次请求**
   *    判定的 —— 于是只要有一次响应是 `10002/401`，就无条件清态。
   *    页面常常「主请求 + 多个旁路小请求并发」（如订单列表的列表 + 四档计数），
   *    主请求正走 `useRequest` 的重登重试时，旁路请求带着**同一个旧 token**
   *    回来同样是 10002 ⇒ 把刚重登写进去的**新 token 又删掉**：
   *    晚一个 tick 就清一次，登录态与重登流程互相打架。
   *    旁路请求压根不承担「session 是否已死」的裁决权，故开放 `true` 让它**只失败、不出手**。
   *
   * ⚠️ 使用边界：**只给**明确知道自己不承担该裁决的 best-effort 旁路取数用
   *    （计数、装饰性数据）；页面主路径**必须保持默认** `false`，否则真正的
   *    token 失效 / 账号注销没人清态，用户会卡在半登录状态。
   */
  keepAuthState?: boolean;
  /** 超时（毫秒），默认 15s */
  timeout?: number;
}

interface RawResponse {
  statusCode: number;
  data: unknown;
}

let loadingCount = 0;

function showLoading(): void {
  if (loadingCount === 0) uni.showLoading({ title: '加载中', mask: true });
  loadingCount += 1;
}

function hideLoading(): void {
  loadingCount = Math.max(0, loadingCount - 1);
  if (loadingCount === 0) uni.hideLoading();
}

/** 包一层 Promise：uni.request 的返回值类型因版本而异（Task / Promise），显式包最稳 */
function uniRequest(options: UniApp.RequestOptions): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    uni.request({
      ...options,
      success: (res) => resolve({ statusCode: res.statusCode, data: res.data }),
      fail: (err) => reject(new Error(err.errMsg || '网络异常，请检查网络后重试')),
    } as UniApp.RequestOptions);
  });
}

function isApiResponse(body: unknown): body is ApiResponse<unknown> {
  return (
    !!body && typeof body === 'object' && typeof (body as ApiResponse<unknown>).code === 'number'
  );
}

/** 统一请求入口 */
export async function request<T>(options: RequestOptions): Promise<T> {
  const {
    url,
    method = 'GET',
    data,
    auth = true,
    idempotentKey,
    loading = false,
    keepAuthState = false,
    timeout = 15000,
  } = options;

  const header: Record<string, string> = {
    'Content-Type': 'application/json',
    [HEADER.CLIENT]: 'mp-weixin',
    [HEADER.REQUEST_ID]: uuid(),
  };
  const token = getToken();
  if (auth && token) header[HEADER.AUTHORIZATION] = `Bearer ${token}`;
  if (idempotentKey) header[HEADER.IDEMPOTENCY_KEY] = idempotentKey;

  if (loading) showLoading();

  let res: RawResponse;
  try {
    res = await uniRequest({
      url: `${ENV.apiBaseUrl}${url}`,
      method,
      // ⭐ GET / HEAD / OPTIONS **不带体**（2026-10-27 事故收口）
      //    这三个方法按 RFC 9110 §9.3 不定义请求体内容语义，而 `header` 里又固定带了
      //    `Content-Type: application/json`（上面 line 171）。一旦哪天有人给某个 GET
      //    传了 `data`，端上就会发出「GET + json 体」—— 服务端那侧会把它当**非法请求体**
      //    判成 `10001`，而业务代码根本没跑、服务端也不留日志（本次线上事故的确切形态）。
      //    ⚠️ 这不是「顺手优化」：它掐掉的是我们自己重踩同一条链的可能。
      //    ⚠️ 查询参数请**拼在 url 里**（本文件的便捷方法注释也是这个口径），
      //       不要指望 `data` 在 GET 上被自动展开。
      data: method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? undefined : data,
      header,
      timeout,
    } as UniApp.RequestOptions);
  } finally {
    if (loading) hideLoading();
  }

  const body = res.data;

  // 非统一结构（网关错误页 / HTML）—— 直接报网络级异常，避免误判为业务失败
  if (!isApiResponse(body)) {
    throw new ApiError(
      -1,
      res.statusCode === 200 ? '数据格式异常，请稍后重试' : `请求失败（HTTP ${res.statusCode}）`,
      null,
      '',
      res.statusCode,
    );
  }

  const { code, message, data: payload, requestId } = body;

  if (code === CODE_OK) return payload as T;

  // 要清本地登录态的两种码：
  //   · `10002` token 失效 —— 交上层（`useRequest`）重新登录后**重试一次**
  //   · `20014` 账号已注销（M5-20）—— ⚠️ **不能**走重试那条路：登录本身就会被
  //     `20014` 挡回，重试就变成「登录 → 被拒 → 跳登录页 → 再登录」的**死循环**。
  //     故这里只清态，由页面就地进入「已注销」终态（不跳登录页）。
  // ⚠️ `keepAuthState: true` 的旁路请求**不清态** —— 它无权裁决 session 是否已死，
  //    那件事归主路径管（开关语义见 `RequestOptions.keepAuthState` 头注）。
  if (
    !keepAuthState &&
    (code === CODE_UNAUTHORIZED || res.statusCode === 401 || code === CODE_ACCOUNT_CANCELED)
  ) {
    clearAuthStorage();
  }

  // §1.4 幂等回放：重复提交且带回首次结果 → **端上按成功处理**
  if (code === CODE_DUPLICATE_SUBMIT && payload !== null && payload !== undefined) {
    return payload as T;
  }

  throw new ApiError(code, message || '请求失败', payload, requestId, res.statusCode);
}

/** 便捷方法（GET 查询串由调用方拼好，端上不做嵌套序列化） */
export const http = {
  get: <T>(url: string, options: Omit<RequestOptions, 'url' | 'method'> = {}) =>
    request<T>({ url, method: 'GET', ...options }),
  post: <T>(
    url: string,
    data?: Record<string, unknown>,
    options: Omit<RequestOptions, 'url' | 'method' | 'data'> = {},
  ) => request<T>({ url, method: 'POST', data, ...options }),
  /** PUT —— 用于 M2 团长资料修改（L15）；**非幂等语义**，无需 `Idempotency-Key` */
  put: <T>(
    url: string,
    data?: Record<string, unknown>,
    options: Omit<RequestOptions, 'url' | 'method' | 'data'> = {},
  ) => request<T>({ url, method: 'PUT', data, ...options }),
  /** DELETE —— 用于解除「自动到账」授权（L23）；幂等、无请求体 */
  delete: <T>(url: string, options: Omit<RequestOptions, 'url' | 'method' | 'data'> = {}) =>
    request<T>({ url, method: 'DELETE', ...options }),
};

/** 查询串拼装（含 undefined 跳过与编码） */
export function query(params: Record<string, string | number | undefined>): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

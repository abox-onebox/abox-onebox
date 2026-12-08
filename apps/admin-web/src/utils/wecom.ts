import { fetchWecomAuthorizeUrl } from '@/api/wecom';

/**
 * utils/wecom —— 企微环境的判定、绑定票据存取、以及「发起静默授权」这一跳
 *
 * ## 为什么判定要放在 utils 而不是守卫里
 *
 * 「在不在企微里」有两个消费方：路由守卫（决定无令牌时去授权还是去登录页）与
 * 回调页（决定失败后给什么补救文案）。两处各写一份正则，迟早一处漏掉 iOS、
 * 一处漏掉 PC 版企微 —— 而它们的失败形态是「员工看到账号密码登录页」，
 * 跟这次改造要消灭的东西一模一样。
 */

/** 绑定票据的 sessionStorage key（10 分钟有效，标签页级，关掉即失效） */
const BIND_TICKET_KEY = 'abox_wecom_bind_ticket';

/** 授权 state 的 sessionStorage key（防 CSRF：回调必须原样带回） */
const AUTH_STATE_KEY = 'abox_wecom_auth_state';

/** 目标页 key：授权是整页跳走再回来的，原来的落点会丢，必须自己带过去 */
const AUTH_REDIRECT_KEY = 'abox_wecom_auth_redirect';

/**
 * 是否在企业微信内置浏览器里
 *
 * 四个端的 UA 都含 `wxwork`（iOS / Android / PC / Mac），故一个判据足够。
 * ⚠️ **必须先判它、再判微信**：企微的 UA 同时含 `MicroMessenger`，
 *    若代码里写成「含 MicroMessenger 就当微信」会把它认成普通微信。
 */
export function isWecomBrowser(): boolean {
  return /wxwork/i.test(navigator.userAgent);
}

function randomState(): string {
  // 优先用 CSPRNG；老 WebView 没有 crypto.randomUUID 时退回随机串（state 只防 CSRF，不需要强随机）
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function readBindTicket(): string {
  return sessionStorage.getItem(BIND_TICKET_KEY) ?? '';
}

export function writeBindTicket(ticket: string): void {
  sessionStorage.setItem(BIND_TICKET_KEY, ticket);
}

export function clearBindTicket(): void {
  sessionStorage.removeItem(BIND_TICKET_KEY);
}

/** 授权跳走前记下「原本要去哪」 */
export function rememberWecomRedirect(path: string): void {
  if (path) sessionStorage.setItem(AUTH_REDIRECT_KEY, path);
}

/** 授权回来后取回落点（取不到就回员工端首页） */
export function takeWecomRedirect(): string {
  const path = sessionStorage.getItem(AUTH_REDIRECT_KEY) ?? '';
  sessionStorage.removeItem(AUTH_REDIRECT_KEY);
  return path || '/staff/delivery';
}

/**
 * 回调页比对 state
 *
 * 三态而不是布尔，因为「没记录过」与「记录过但不一致」是两件事：
 * · `'match'`    → 本次授权一路带过来的，正常；
 * · `'none'`     → 端上没发过授权（员工直接打开了回调地址，或 sessionStorage 被清）。
 *                  此时 `code` 仍是企微签发的一次性凭据，**可以用**；
 * · `'mismatch'` → 发过授权、但回来的不是同一个 state ⇒ 可能是别人塞的链接，**必须拒**。
 *
 * 若把 `'none'` 也拒掉，iOS 上偶尔的存储清理就会让员工看到「授权失效」，
 * 而正确做法只是重进一次 —— 挫败感全落在最不该出问题的人身上。
 */
export function checkWecomState(state: string): 'none' | 'match' | 'mismatch' {
  const expect = sessionStorage.getItem(AUTH_STATE_KEY) ?? '';
  sessionStorage.removeItem(AUTH_STATE_KEY);
  if (!expect) return 'none';
  return expect === state ? 'match' : 'mismatch';
}

/**
 * 发起企微静默授权（整页跳走）
 *
 * `location.replace` 而不是 `assign`：授权页不该留在历史里 ——
 * 否则员工按返回键会回到授权页，而那个 `code` 已经被用掉了，
 * 得到的是一个「授权已失效」的死页面。
 */
export async function startWecomAuth(redirect: string): Promise<void> {
  const state = randomState();
  sessionStorage.setItem(AUTH_STATE_KEY, state);
  rememberWecomRedirect(redirect);

  const { url } = await fetchWecomAuthorizeUrl(state);
  window.location.replace(url);
}

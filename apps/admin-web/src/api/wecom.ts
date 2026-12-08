import { http } from './request';
import type { AdminLoginResult } from './auth';

/**
 * api/wecom —— 员工端企微免登（2026-12-08）
 *
 * 三步，服务端一一对应：
 *   E0 `GET  /auth/wecom/authorize-url` → 企微静默授权地址（`redirect_uri` 只由服务端配置决定）
 *   E1 `POST /auth/wecom/login`         → 已绑定发令牌；未绑定发 `bindTicket`
 *   E2 `POST /auth/wecom/bind`          → 凭 `bindTicket` + 账号密码绑定一次
 *
 * ⚠️ **前端全程不接触企微 `UserId`**：它装在服务端签名的 `bindTicket` 里。
 *    若端上能指定自己是谁，改一下请求体就能登进别人的账号（水平越权），
 *    而且日志里看起来完全正常 —— 这是本链路最要紧的一条约束。
 */

export interface WecomAuthorizeUrlResult {
  url: string;
}

/** E1 已绑定：与后台登录同形，多一个 `bound` 判别位 */
export interface WecomBoundResult extends AdminLoginResult {
  bound: true;
  /** 首次登录强制改密标记；员工端**不据此拦准入**，仅可用于提示 */
  mustChangePassword: number;
}

/** E1 未绑定：**只有票据，没有任何令牌** */
export interface WecomUnboundResult {
  bound: false;
  bindTicket: string;
}

export type WecomLoginResult = WecomBoundResult | WecomUnboundResult;

/** E2 绑定成功：与 E1 已绑定分支同形（不含 `bound`） */
export type WecomBindResult = AdminLoginResult & { mustChangePassword: number };

/** E0 取静默授权地址；`state` 原样带回，用于端上做 CSRF 比对 */
export function fetchWecomAuthorizeUrl(state: string): Promise<WecomAuthorizeUrlResult> {
  return http.get<WecomAuthorizeUrlResult>('/auth/wecom/authorize-url', { state });
}

/** E1 `code` 换令牌（`code` 一次性、约 5 分钟过期） */
export function wecomStaffLogin(code: string): Promise<WecomLoginResult> {
  return http.post<WecomLoginResult>('/auth/wecom/login', { code });
}

/** E2 首次绑定：账号密码**只此一次** */
export function wecomStaffBind(payload: {
  bindTicket: string;
  username: string;
  password: string;
}): Promise<WecomBindResult> {
  return http.post<WecomBindResult>('/auth/wecom/bind', payload);
}

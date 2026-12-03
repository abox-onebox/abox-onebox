/**
 * api/user —— 个人中心（《接口规范》§3.5）
 *
 * M4-3 实装 **订阅授权清单**（U18）；M5-10 补 **U13 余额 / U14 余额明细**。
 * U12 用户信息**不在本文件** —— 由 A2 `GET /auth/me`（`api/auth.ts` 的 `fetchMe`）
 * 承担同一份数据，端上不要为它再包一层。
 * U15 订阅上报一期未实装；U16 协议正文已由 M5-18 实装（`constants/agreements.ts`，**不经接口**）；
 * M5-20 补 **U19 账号注销**（`POST /me/cancel` · 提审硬条件）。
 */
import { ENV } from '@/constants/env';
import { clearAuthStorage, getToken } from '@/utils/storage';

import { ApiError, CODE_ACCOUNT_CANCELED, CODE_UNAUTHORIZED, http, query } from './request';

// ---------------------------------------------------------------------------
// 用户头像（2026-11-18 · 微信 chooseAvatar 一键采用）
// ---------------------------------------------------------------------------

/** 头像上传端点路径（用户态，全局 JwtAuthGuard 鉴权） */
const AVATAR_PATH = '/me/avatar';

/**
 * 上传并更新头像（chooseAvatar 一键采用）
 *
 * `filePath` 是 `chooseAvatar` 回调给的**临时路径**（会话结束即失效），
 * 必须经 `POST /me/avatar` 换成服务端持久 URL 并入库；返回的 `url` 才是可展示的头像。
 * 鉴权头与统一请求层同口径（`Authorization: Bearer <token>`）。
 *
 * ## ⛔ 2026-12-03 修掉一个「上传成功却永远报错」的缺陷
 *
 * 服务端**所有**接口都由 `ResponseInterceptor` 包成 `{ code, message, data }`
 * （`POST /me/avatar` 不例外，它只是 `@HttpCode(201)`）。旧实现解析成
 * `body.url` —— 顶层根本没有这个字段 ⇒ 恒 `undefined` ⇒ 即使上传已经落盘入库，
 * 端上也一律走 `reject`，用户看到的是「点了没反应 / 报错，头像还是旧的」。
 * 正确取法是 `body.data.url`。
 *
 * ⚠️ 这也是「按接口规范猜响应体」的经典翻车：`uni.uploadFile` **不走**统一请求层
 * `http`，所以这里必须自己按同一份包装协议解析，而不是照 Controller 的返回值写。
 */
export function uploadAvatar(filePath: string): Promise<{ url: string }> {
  return new Promise((resolve, reject) => {
    uni.uploadFile({
      url: `${ENV.apiBaseUrl}${AVATAR_PATH}`,
      filePath,
      name: 'file',
      header: { Authorization: `Bearer ${getToken()}` },
      success: (res) => {
        /**
         * `parsed=false`：响应体不是 JSON（网关 / 反代的错误页是 HTML）。
         * ⚠️ 这里**不能**直接 reject 早退 —— 401 是硬信号，即便体不是 JSON 也必须清态，
         *    否则「网关替我挡了一发 401」就会留下一枚死 token。
         */
        let parsed = true;
        let body: {
          code?: number;
          message?: string;
          data?: { url?: string } | null;
          requestId?: string;
        } = {};
        try {
          const raw: unknown = JSON.parse(res.data);
          // `JSON.parse('null')` 是合法返回，下一步 `body.code` 会 TypeError ⇒ 必须收口
          body = raw && typeof raw === 'object' ? (raw as typeof body) : {};
        } catch {
          parsed = false;
        }

        /**
         * ## ⛔ 2026-12-03 修掉「token 失效后不重登、也不清态」
         *
         * `uni.uploadFile` **不经过** `api/request.ts` 的统一解包，于是它同时也绕过了
         * 那里两件必须做的事：
         *   ① 把 `10002 / 401 / 20014` 转成 **`ApiError`** —— 否则
         *      `use-request.ts` 的 `e instanceof ApiError && e.isUnauthorized` 恒假
         *      ⇒ `run()` **不会重登重试**，用户只能看到一句「登录已过期」然后换不了头像；
         *   ② `clearAuthStorage()` —— 否则本地登录态残留，后续每个请求都带着一枚死 token，
         *      直到下一次普通 http 请求吃到 10002 才被清掉。
         *
         * **顺序要求**：这段必须在「成功判定」**之前** —— `10002` 的响应体里没有 `data.url`，
         * 落到下面的通用失败分支只会得到一个普通 `Error`，语义就丢了。
         *
         * `20014`（已注销）与统一层同口径：**只清态、不重试**
         * （`isUnauthorized` 为 false）。重试那条路会「登录 → 被 20014 拒 → 再登录」死循环。
         */
        if (
          res.statusCode === 401 ||
          body.code === CODE_UNAUTHORIZED ||
          body.code === CODE_ACCOUNT_CANCELED
        ) {
          clearAuthStorage();
          reject(
            new ApiError(
              body.code ?? -1,
              body.message || '登录已失效',
              body.data ?? null,
              body.requestId ?? '',
              res.statusCode,
            ),
          );
          return;
        }

        if (!parsed) {
          reject(new Error('头像上传返回格式异常'));
          return;
        }
        const url = body.data?.url;
        if (res.statusCode === 201 && body.code === 0 && url) {
          resolve({ url });
          return;
        }
        // 成功时 message 恒为 'ok'，直接弹给用户没有意义
        reject(new Error(body.message && body.message !== 'ok' ? body.message : '头像上传失败'));
      },
      fail: (err) => {
        const msg = err.errMsg || '';
        /**
         * 「uploadFile 合法域名」与「request 合法域名」是**两个独立的白名单**。
         * 漏配时请求根本发不出去，**服务端一条日志都不会有** —— 不在这里点名，
         * 就只能靠猜（真机上表现为「点了按钮没反应」）。
         */
        if (/domain list|not in domain|url not in/i.test(msg)) {
          reject(
            new Error(
              '上传域名未配置：请在小程序后台「uploadFile 合法域名」里加入 https://api.xunlizhinian.cn',
            ),
          );
          return;
        }
        reject(new Error(msg || '头像上传失败'));
      },
    });
  });
}

// ---------------------------------------------------------------------------
// U-B2 自助绑定 / 更换办公楼（`PUT /me/building`）
// ---------------------------------------------------------------------------

export interface BindBuildingResult {
  buildingId: number;
  buildingName: string;
  /** `false` = 选的还是原来那栋（服务端不写库，也不是错误） */
  changed: boolean;
  /** 口径说明（服务端下发） */
  note: string;
}

/**
 * U-B2 · 自助绑定 / 更换办公楼
 *
 * ⚠️ 成功后调用方**必须重新拉一次 A2 `GET /auth/me`**，并重拉首页 `GET /home/daily`：
 *    换楼会**清空** `team_leader_id`（团长只服务本楼），且**不会**自动挂到新楼任何团长。
 *    端上若在这里自己算一份 leaderName，就是第二份归属判据
 *    （M5-17 缺陷 ⑫ 正是两处判据不一致造成的）。
 *
 * ⚠️ 在职团长调用会被拒（10003）：更换服务办公楼需运营审核，走客服。
 */
export function bindBuilding(buildingId: number): Promise<BindBuildingResult> {
  return http.put<BindBuildingResult>('/me/building', { buildingId });
}

// ---------------------------------------------------------------------------
// U-B3 选择 / 更换跟随团长（2026-11-29）
// ---------------------------------------------------------------------------

export interface BindLeaderResult {
  leaderId: number;
  leaderName: string | null;
  /** `false` = 选的就是原来那位（服务端不写库，也不是错误） */
  changed: boolean;
  /** 口径说明（服务端下发，端上不复制文案） */
  note: string;
}

/**
 * U-B3 · 选择 / 更换跟随团长（只接受**本楼在职**团长）
 *
 * 候选人取自 `GET /home/daily` 的 `leaders[]` —— 端上不自己拼列表，也不自己
 * 判断「谁能选」：那会让候选池与写侧校验变成两份判据，出现「列表里有他、
 * 点了却报错」。服务端的候选池与校验共用 `checkFollowTarget`。
 *
 * ⚠️ 只影响**之后**的下单佣金归属，已成交订单不变（服务端 `note` 会说明这一点）。
 * ⚠️ 成功后重拉首页即可（`leader` 与 `leaders[]` 都在 `daily` 里），不必再拉 `GET /auth/me`。
 */
export function bindLeader(leaderId: number): Promise<BindLeaderResult> {
  return http.put<BindLeaderResult>('/me/leader', { leaderId });
}

// ---------------------------------------------------------------------------
// U13 余额 / U14 余额明细（M5-10）
// ---------------------------------------------------------------------------

/**
 * U13 · 账户余额快照（**整数分**）
 *
 * ⚠️ **普通用户也有这个账户**，不需要团长身份 —— 订单退款会退回余额、
 *    下单时可直接抵扣。与 `api/leader-finance.ts` 的 L11（团长余额）
 *    读的是**同一张 `ab_balance`**（同一个人同一时刻只有一个余额），
 *    差别只在 L11 走 `LeaderGuard`、本接口不走。
 *
 * ⚠️ 余额**不支持充值**（避免形成预付资金负债），来源是订单退款
 *    **与团长佣金入账**两路 —— 用户与团长共用同一 `ab_balance`，
 *    故**不要**把这里当成「只有退款」的独立钱包（原型 v4.10.0 那句如此写，已过时）。
 */
export interface UserBalanceData {
  /** 可用余额（整数分） */
  balanceFen: number;
  /** 冻结额（整数分） */
  frozenFen: number;
  /** 累计收入（整数分） */
  totalInFen: number;
  /** 累计支出（整数分） */
  totalOutFen: number;
  /**
   * `false` = 尚无余额账户（余额全 0 是**正常状态**，不是异常）
   *
   * ⚠️ 字段名与 A2 `/auth/me` 的 `leader.hasBalanceAccount` **逐字一致**，
   *    端上判断「0 元」还是「没开过户」用同一套逻辑。
   */
  hasBalanceAccount: boolean;
  /** 口径说明（**服务端下发**，端上不复制文案） */
  note: string;
}

/**
 * U14 · 余额流水（分页 + **全量**收支汇总）
 *
 * ⚠️ `amountFen` **恒为正数**，方向看 `direction`（1 收入 / -1 支出）——
 *    与 L10 佣金明细的冲销笔（`amountFen` 本身为负）**口径不同**，
 *    不得混用同一套正负号逻辑。
 */
export interface MyBalanceLogItem {
  id: number;
  type: string;
  /** 中文文案（服务端给，端上不自造） */
  typeText: string;
  /** 1 收入 / -1 支出 */
  direction: number;
  amountFen: number;
  /** 该笔操作后的余额（整数分） */
  balanceAfterFen: number;
  relatedId: string | null;
  remark: string | null;
  taxWithheldFen: number;
  payoutChannel: string | null;
  /** UTC ISO */
  createdAt: string;
}

export interface MyBalanceLogsData {
  /** 全量统计，不受分页影响 */
  summary: { inFen: number; outFen: number; netFen: number; count: number };
  list: MyBalanceLogItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

/**
 * U13 · 账户余额
 *
 * @param options 透传给请求层：best-effort 旁路取数（如首页只读展示的余额）请传
 *                `{ keepAuthState: true }` —— 它无权裁决登录态的有效性，
 *                语义见 `api/request.ts` 的 `RequestOptions.keepAuthState`。
 *                ⚠️ 余额页 `pages/balance-detail` 走主路径，保持默认。
 */
export function fetchMyBalance(
  options: { keepAuthState?: boolean } = {},
): Promise<UserBalanceData> {
  return http.get<UserBalanceData>('/me/balance', options);
}

/** U14 · 余额明细（不传 `type` = 全部流水） */
export function fetchMyBalanceLogs(
  params: { type?: string; page?: number; pageSize?: number } = {},
): Promise<MyBalanceLogsData> {
  return http.get<MyBalanceLogsData>(
    `/me/balance/logs${query({
      type: params.type,
      page: params.page,
      pageSize: params.pageSize,
    })}`,
  );
}

// ---------------------------------------------------------------------------
// U18 订阅授权（M4-3）
// ---------------------------------------------------------------------------

/** 一条「可请求订阅授权」的场景（服务端已按四条件筛过，端上不要再判） */
export interface SubscribeTemplateItem {
  /** 场景键（仅用于日志/埋点，**不要**拿它做业务分支） */
  scene: string;
  /** 场景中文名（端上不维护第二份文案） */
  label: string;
  /** 微信订阅消息模板 ID —— 直接作为 `requestSubscribeMessage` 的 `tmplIds` */
  templateId: string;
}

export interface SubscribeTemplateList {
  list: SubscribeTemplateItem[];
  /**
   * 口径说明（服务端下发，端上不复制）
   *
   * ⚠️ 列表为空**通常是正常的**：一期尚无微信模板 ID，没有可授权的对象。
   *    端上此时应**什么都不做**，而不是拿假 ID 去调微信。
   */
  note: string;
}

/**
 * 读取「当前可以让用户授权」的订阅消息场景
 *
 * ⚠️ 模板 ID 由运营在后台配置，**端上不得硬编码** —— 硬编码等于第二份真相：
 *    运营换了模板，端上还在请求旧 ID，两边都不报错。
 */
export function fetchSubscribeTemplates(
  options: { keepAuthState?: boolean } = {},
): Promise<SubscribeTemplateList> {
  /**
   * ⚠️ 调用方应传 `{ keepAuthState: true }`：本接口是**旁路增强**（拿不到模板清单
   *    就跳过授权，下单/申请照常），它失败时**没有任何理由动登录态**。
   *    不传就会在 token 过期时被判为「陈旧裁决」——`mp:auth-state` 门禁抓的正是这个。
   */
  return http.get<SubscribeTemplateList>('/me/subscribe/templates', options);
}

// ---------------------------------------------------------------------------
// U19 账号注销（M5-20 · 提审硬条件）
// ---------------------------------------------------------------------------

/**
 * 注销确认词（**服务端为准**，这里只是给输入框做提示与本地预校验）
 *
 * ⚠️ 服务端校验的是它自己那份常量（`ACCOUNT_CANCEL_CONFIRM_TEXT`）。
 *    两份不一致 ⇒ 请求报 `10001`，**是看得见的失败**，不是静默放行 ——
 *    所以允许各写一份，但不允许端上「跳过校验直接提交」。
 */
export const ACCOUNT_CANCEL_CONFIRM_TEXT = '注销账号';

export interface AccountCancelResult {
  /** 注销时刻（UTC ISO） */
  canceledAt: string;
  /** 注销后的 `ab_user.status`（3） */
  status: number;
  /** 被清空的字段名（服务端下发，端上不自造一份清单） */
  clearedFields: string[];
  /** 口径说明（服务端下发：不可登录 / 已匿名化 / 资金记录依法保留 / 恢复走客服） */
  note: string;
}

/** 暂不能注销时，服务端给出的闸门键（与文案分离，端上不解析中文） */
export type AccountCancelBlockReason = 'leader' | 'balance' | 'orders';

/**
 * U19 · 注销当前账号（**不可逆**）
 *
 * ## ⚠️ 调用方必须先做二次确认
 *
 * 服务端只认 `confirmText` 逐字相等。端上**不得**把确认词写死进按钮点击回调
 * （那样一次误触就注销了），必须由用户**手打**出来 —— 见注销页的输入框。
 *
 * ## ⚠️ 这是一个**不幂等**的写操作
 *
 * 重复调用返回 `20014`（已注销），**不是**成功。端上收到 20014 应直接把页面
 * 切到「已注销」终态，而不是提示「请重试」。
 */
export function cancelAccount(payload: {
  confirmText: string;
  reason?: string;
}): Promise<AccountCancelResult> {
  return http.post<AccountCancelResult>('/me/cancel', payload);
}

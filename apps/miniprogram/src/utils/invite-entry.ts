/**
 * 团长邀请入口参数（`leaderCode` / 小程序码 `scene`）的**唯一解析点**
 *
 * ## 为什么要单独一个文件
 *
 * 分享卡片与海报二维码现在都落首页，参数出现在两个完全不同的位置：
 *   · 分享卡片 → `pages/index/index?leaderCode=LDR0006`（页面 query）；
 *   · 小程序码 → 首页 query 里的 `scene=LDR0006`（微信把 scene 塞进 query，
 *     并做一次 URL 编码）。纯字母数字编码前后一致，但**仍要 decode**：
 *     scene 里一旦出现 `+` / `%` 这类字符，不解就会拿到编码后的字面量。
 *     实测样本见下方单次调用：`LDR000%36` ⇒ `LDR0006`。
 *
 * 更麻烦的是**热启动**：小程序在后台时点开卡片，页面 `onLoad` 不会再触发，
 * 参数只出现在 `App.onShow(options)` 里。所以采集必须放在 App 层，
 * 页面只负责「取走并消费」——否则「第一次点有提示、第二次点没反应」，
 * 这种 bug 只有真机切后台才能复现。
 *
 * ⚠️ 这里**不做格式校验**：邀请码是否有效由服务端 `GET /leader/invite/:code`
 *    的 `valid` 判定。端上再写一条 `LDR\d{4}` 正则，就是同一规则的第三份真源。
 */

/** 从启动参数里取邀请码；取不到返回 null */
export function readInviteCode(options: unknown): string | null {
  const query = (options as { query?: Record<string, string | undefined> } | undefined)?.query;

  const fromQuery = query?.leaderCode;
  if (fromQuery) return fromQuery;

  // 小程序码：scene 是编码后的邀请码
  const fromScene = query?.scene;
  if (fromScene) {
    try {
      return decodeURIComponent(fromScene);
    } catch {
      return fromScene;
    }
  }

  // H5：参数在 location.search 或 hash 段（`#/pages/index/index?leaderCode=…`）
  const loc = (globalThis as { location?: { search?: string; hash?: string } }).location;
  if (!loc) return null;

  const pick = (s: string, key: string): string | null => {
    const m = new RegExp(`[?&]${key}=([^&#]+)`).exec(s);
    if (!m) return null;
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  };

  return (
    pick(loc.search ?? '', 'leaderCode') ??
    pick(loc.hash ?? '', 'leaderCode') ??
    pick(loc.search ?? '', 'scene') ??
    pick(loc.hash ?? '', 'scene')
  );
}

/**
 * 待消费的邀请码（模块级）
 *
 * 为什么要有它：`App.onShow` 拿到参数时，首页可能已经在页面栈里、`onLoad` 不会重跑。
 * 由 App 写、首页取，才能覆盖「热启动点卡片」这条路径。
 */
let pendingInviteCode: string | null = null;

export function setPendingInviteCode(code: string | null): void {
  if (code) pendingInviteCode = code;
}

/** 取走并清空：同一个邀请码只提示一次，避免每次回首页都弹 */
export function takePendingInviteCode(): string | null {
  const code = pendingInviteCode;
  pendingInviteCode = null;
  return code;
}

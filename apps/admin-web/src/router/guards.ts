import type { Router } from 'vue-router';
import NProgress from 'nprogress';
import 'nprogress/nprogress.css';

import { useAuthStore } from '@/stores/auth';
import { usePermissionStore } from '@/stores/permission';
import { isWecomBrowser } from '@/utils/wecom';

NProgress.configure({ showSpinner: false });

/**
 * 无需授权即可访问的路径
 *
 * `wecom-callback` / `wecom-bind` 是「取得令牌」的那两步本身，天然不能要求先有令牌
 * （2026-12-08 员工端企微免登）。绑定页即使被未授权的人打开也拿不到东西：
 * 服务端只认 `bindTicket`（签名、10 分钟、只能由 `/auth/wecom/login` 签发）。
 */
const WHITE_LIST = ['/login', '/403', '/wecom-callback', '/wecom-bind'];

/**
 * 未登录（或令牌失效）时该去哪
 *
 * ⚠️ **企微内绝不给账号密码登录页**：那正是这次改造要消灭的东西 ——
 *    现场员工没有域名可输、也记不住密码，看到登录页只会再来一次「打不开 / 登不进」。
 *    在企微里就直接走静默授权，一步都不让他做。
 */
function entryFor(to: { fullPath: string }): { path: string; query?: Record<string, string> } {
  if (isWecomBrowser()) {
    return { path: '/wecom-callback', query: { redirect: to.fullPath } };
  }
  return { path: '/login', query: { redirect: to.fullPath } };
}

/**
 * 路由守卫
 *
 * 链路：① 无 token → 登录页 ② **A5 会话求证** ③ 已登录访问 /login → 落地页
 *      ④ 菜单守卫（能访问的 path 必须在该角色菜单内）
 *
 * ⚠️ **为什么每次进路由都要 `restore()`**：它是幂等的（`restored` 标记，
 *    一次会话只打一次 A5）。第一跳求证，后续跳转直接命中缓存。
 *    这一跳的价值：本地 token 可能已过期/被吊销/账号已停用，
 *    只靠 localStorage 判断会让人看到「进去了但每个接口都 401」的鬼状态。
 *
 * ⚠️ **菜单守的是体验不是安全**：`/admin/*` 与 `/supplier/*` 的服务端拦截在
 *    `JwtAuthGuard`（主体隔离）+ `AdminGuard`（`@Roles()` 白名单）。
 *    即便有人手改 localStorage 的 menus 绕过本守卫，接口照样 403。
 */
export function setupGuards(router: Router): void {
  router.beforeEach(async (to) => {
    NProgress.start();

    const auth = useAuthStore();

    /**
     * ⚠️ 兜底：企微把 `code` 带回了**别的路径**
     *
     * 正常情况回调地址配的是 `/wecom-callback`，但一旦 `WECOM_STAFF_REDIRECT_URI`
     * 配成了员工页（或将来有人改了路由却没改配置），员工会落在
     * `/staff/delivery?code=...` —— 此时守卫看到「无令牌」会再发起一次授权，
     * 回来又是同一个地址，形成**授权死循环**（地址栏一闪一闪，永远进不去）。
     * 这里把带 `code` 的请求统一收口到回调页，配置写错也只是一次提示，不会卡死。
     */
    if (typeof to.query.code === 'string' && to.query.code && to.path !== '/wecom-callback') {
      return {
        path: '/wecom-callback',
        query: {
          code: to.query.code,
          state: typeof to.query.state === 'string' ? to.query.state : '',
          redirect: to.path,
        },
      };
    }

    // ① 未登录
    if (!auth.isLoggedIn) {
      if (WHITE_LIST.includes(to.path)) return true;
      return entryFor(to);
    }

    // ② 会话求证（幂等，一次会话只打一次 A5）
    const ok = await auth.restore();
    if (!ok) {
      if (WHITE_LIST.includes(to.path)) return true;
      return entryFor(to);
    }

    // ③ 已登录还想去登录 / 授权 / 绑定页 → 送到该角色的落地页
    if (WHITE_LIST.includes(to.path)) {
      const landing = usePermissionStore().landingPath;
      return landing ? { path: landing } : { path: '/403' };
    }

    // ④ 菜单守卫
    const perm = usePermissionStore();

    /**
     * ⚠️ **入口分流页必须在菜单守卫之前放行**（2026-12-09）
     *
     * `/entry` 是企微消息卡片的落地页，它不属于任何角色的菜单 —— 让菜单守卫判它，
     * 结果就是全员 403。它本身不展示任何数据，进去以后立刻按角色跳走，
     * 所以放行它不会成为越权入口（真正的数据仍由服务端 `@Roles()` 拦）。
     */
    if (to.path === '/entry') return true;

    // 角色没配到任何菜单（或菜单被移除）→ 明确提示，不要白屏
    if (perm.visiblePaths.length === 0) {
      return { path: '/403', query: { reason: 'no-menu' } };
    }

    if (!perm.canAccessPath(to.path)) {
      return { path: '/403', query: { from: to.fullPath } };
    }

    return true;
  });

  router.afterEach(() => NProgress.done());
  router.onError(() => NProgress.done());
}

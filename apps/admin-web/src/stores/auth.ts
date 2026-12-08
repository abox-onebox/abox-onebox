import { defineStore } from 'pinia';

import { adminLogin, adminLogout, fetchAdminProfile } from '@/api/auth';
import type { AdminAccount, AdminRole } from '@/api/auth';
import { wecomStaffBind, wecomStaffLogin } from '@/api/wecom';
import { clearTokens, getRefreshToken, getToken, setTokens } from '@/utils/auth';
import { clearBindTicket, writeBindTicket } from '@/utils/wecom';

/**
 * stores/auth —— 后台账号态（运营后台 + 供应商后台同一工程，按 role 过滤菜单）
 *
 * 契约：A2 `POST /auth/admin-login` → `{ token, refreshToken, expiresIn, account }`
 *       A5 `GET /auth/profile`     → `account`（含 `menus[]`）
 *       A4 `POST /auth/logout`     → `null`（服务端无状态，仅前端清态）
 *
 * ⚠️ **菜单的唯一来源是服务端**（`account.menus`）。前端**不**按 role 硬编码菜单 ——
 *    否则「角色 → 可见菜单」会同时存在于前后端两处，改一处必然漂移。
 *    前端侧只做「按 menus 过滤 NAV」这一件事（见 stores/permission.ts）。
 *
 * ⚠️ **localStorage 里的 token 不等于已登录**：`token` 可能已过期、账号可能刚被停用。
 *    因此进应用时 `restore()` 必须向 A5 求证一次，失败即清态踢回登录页。
 */
export const useAuthStore = defineStore('auth', {
  state: () => ({
    token: getToken(),
    account: null as AdminAccount | null,
    /** 是否已完成一次 A5 会话求证（避免每次路由跳转都打接口） */
    restored: false,
  }),

  getters: {
    isLoggedIn: (state): boolean => state.token !== '',
    /** 当前角色；未登录为空串 */
    role: (state): AdminRole | '' => (state.account?.role as AdminRole) ?? '',
    /** 供应商账号只能看到供应商侧菜单 */
    isSupplier: (state): boolean => state.account?.role === 'supplier',
    /**
     * 现场员工：只看到员工端（`STAFF_NAV`），看不到任何后台菜单
     *
     * 与 `isSupplier` 同为「独立产品线」判别，不是「后台的窄化角色」。
     * `permission.navGroups` 据此切换 NAV 源；漏了这条会让员工登录后
     * 侧栏空（`ADMIN_NAV` 与他的 `menus` 无交集）并被守卫送到 `/403?reason=no-menu`。
     */
    isStaff: (state): boolean => state.account?.role === 'staff',
    displayName: (state): string => state.account?.name ?? '',
    roleLabel: (state): string => state.account?.roleLabel ?? '',
    menus: (state): string[] => state.account?.menus ?? [],
    /** 该菜单是否可见（`*` = 全量通配，super_admin 专用） */
    canSee: (state) => {
      return (path: string): boolean => {
        const menus = state.account?.menus ?? [];
        return menus.includes('*') || menus.includes(path);
      };
    },
  },

  actions: {
    /** A2 登录 */
    async login(username: string, password: string): Promise<void> {
      const result = await adminLogin({ username, password });
      setTokens(result.token, result.refreshToken);
      this.token = result.token;
      this.account = result.account;
      this.restored = true;
    },

    /**
     * 会话求证（A5）
     *
     * 三种结果都要处理干净：
     *   · 本地无 token → 直接返回 false，**不发请求**（避免首屏一次必然 401）
     *   · 接口失败（过期 / 停用 / 被吊销） → 清态返回 false，由守卫踢回登录页
     *   · 成功 → 用服务端返回的 account 覆盖本地（角色被改过时前端菜单立即跟上）
     */
    async restore(): Promise<boolean> {
      if (!this.token) return false;
      if (this.restored && this.account) return true;

      try {
        this.account = await fetchAdminProfile();
        this.restored = true;
        return true;
      } catch {
        this.reset();
        return false;
      }
    },

    /** A4 登出（尽力而为：服务端失败也要清本地，不能把用户卡在登录态） */
    async logout(): Promise<void> {
      try {
        await adminLogout();
      } catch {
        /* 无状态接口，失败不影响本地清态 */
      }
      this.reset();
      clearBindTicket();
    },

    /**
     * E1 企微免登：`code` 换令牌
     *
     * 返回值是给路由用的判别位，不是错误：
     * · `'bound'`   → 已写入令牌，调用方直接进 `redirect`；
     * · `'unbound'` → **没有任何令牌**，票据已存进 sessionStorage，
     *                 调用方必须把人送到绑定页 —— 不能当成失败弹个 toast 就完事，
     *                 那样员工会卡在「登不进去」。
     */
    async loginWithWecom(code: string): Promise<'bound' | 'unbound'> {
      const result = await wecomStaffLogin(code);
      if (!result.bound) {
        writeBindTicket(result.bindTicket);
        return 'unbound';
      }
      clearBindTicket();
      setTokens(result.token, result.refreshToken);
      this.token = result.token;
      this.account = result.account;
      this.restored = true;
      return 'bound';
    },

    /**
     * E2 首次绑定（账号密码只出现这一次）
     *
     * ⚠️ 绑定与登录**必须写同一份令牌**（`setTokens`）：若另存一套 key，
     *    `utils/auth.hasToken()` 与请求层拦截器读不到，员工会得到
     *    「绑定成功但每个接口都 401」—— 而界面看起来完全正常。
     */
    async bindWecom(payload: {
      bindTicket: string;
      username: string;
      password: string;
    }): Promise<void> {
      const result = await wecomStaffBind(payload);
      setTokens(result.token, result.refreshToken);
      this.token = result.token;
      this.account = result.account;
      this.restored = true;
      clearBindTicket();
    },

    /** 纯本地清态 */
    reset(): void {
      clearTokens();
      this.token = '';
      this.account = null;
      this.restored = false;
    },

    /** 供后续「刷新令牌」使用（一期未自动续期，预留） */
    refreshTokenValue(): string {
      return getRefreshToken();
    },
  },
});

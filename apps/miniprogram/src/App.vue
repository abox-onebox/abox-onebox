<script setup lang="ts">
import { onLaunch, onShow } from '@dcloudio/uni-app';
import { useUserStore } from '@/stores/user';
import { useLeaderStore } from '@/stores/leader';
import { applyDevIdentity } from '@/utils/dev-identity';
import { clearAuthStorage } from '@/utils/storage';
import { ensureLogin } from '@/utils/auth';
import { readInviteCode, setPendingInviteCode } from '@/utils/invite-entry';
import { fetchMe } from '@/api/auth';

/**
 * 从多来源读取本地联调用的 `devCode`（**仅 demo 模式会真正被采纳**）
 *
 * 三条来源都要看，因为两端把参数放在不同位置：
 *   · 小程序端：`onLaunch` 的 `options.query`（编译模式 / 二维码 scene）；
 *   · H5：参数在 `location.search`（`?devCode=1002`）或 hash 段
 *     （`#/pages/index/index?devCode=1002`）。
 * 用正则而非 `URLSearchParams` —— 后者在小程序端不存在，虽然本函数在小程序端
 * 会在 `location` 缺失处提前返回，但**不引用**它更稳妥（避免打包差异）。
 */
function readDevCode(options: unknown): string | null {
  const fromQuery = (options as { query?: Record<string, string | undefined> } | undefined)?.query
    ?.devCode;
  if (fromQuery) return fromQuery;

  const loc = (globalThis as { location?: { search?: string; hash?: string } }).location;
  if (!loc) return null;

  const pick = (s: string): string | null => {
    const m = /[?&]devCode=([^&#]+)/.exec(s);
    if (!m) return null;
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  };

  return pick(loc.search ?? '') ?? pick(loc.hash ?? '');
}

onLaunch((options) => {
  /*
   * ⭐ 本地联调身份切换（M5-15 · 仅 demo 模式，见 `utils/dev-identity.ts`）：
   *   `?devCode=1002` → 登录码 `dev:1002` → 服务端 mock 算出 openid
   *   `mock_openid_1002`（`mock-wx-mini.provider.ts#toOpenid`），**换人**。
   *   ⚠️ 中间那步不能省：端上送出的是 `dev:<标识>`，**不是** openid 字面量；
   *      排查时若去瞄源码里的 `mock_openid_` 前缀必然扑空（它是服务端拼出来的）。
   *   换人后必须清掉上一个人的登录态 —— 否则 `restore()` 读到旧 token 便认为
   *   "已登录"，`ensureLogin()` 不会重新授权，人还停在旧身份上
   *   （这正是"退出团长、重注册另一用户名，'我的'仍显示李明"的另一半原因）。
   */
  if (applyDevIdentity(readDevCode(options))) {
    clearAuthStorage();
  }

  // 冷启动：分享卡片 / 海报二维码带进来的团长邀请码（首页取走后渲染邀请条）
  setPendingInviteCode(readInviteCode(options));

  // C3 · 登录态：仅微信授权，不取手机号与地址（L9）
  useUserStore().restore();
  // L10 · 团长为叠加身份，本地持久化后动态决定是否展示团长入口
  useLeaderStore().restore();

  // 2026-10-21 加固：冷启动即启动团长身份对账（与 onShow 同函数），
  // 让陈旧缓存在首屏渲染前就开始纠正，消除「先闪错误横幅/团长 tab、再消失」的瑕疵。
  void reconcileLeaderOnForeground();
});

/**
 * 前台恢复时用权威 `GET /auth/me` 重新对账「是否团长」身份。
 *
 * ⚠️ 为什么必须做（2026-10-21 修复 · 首页三标识打架根因）：
 *   端上 `leaderStore.isLeader` 只在**登录那一刻**由 JWT 派生并持久化到本地；
 *   而 `ensureLogin(force=false)` 在 token 7 天有效期内**短路、不重登**，
 *   于是服务端把团长「停职 / 复职」（后台操作，或每日 03:00 见习 30 天自动失效任务）
 *   之后，本地仍显示旧值 → 首页横幅「您是团长」与服务端「无团长 / 身份已失效(20003)」
 *   同时出现。每次前台都拿权威 /me 对账一次，旧 token 下的陈旧缓存最长只活一个前台周期。
 */
async function reconcileLeaderOnForeground(): Promise<void> {
  const user = useUserStore();
  if (!user.isLoggedIn) return; // 未登录无需对账

  try {
    await ensureLogin(false);
    // ⚠️ 显式挂 `keepAuthState: true`：这里刚做完 `ensureLogin(false)`（**不强制重登**），
    //    若 /auth/me 仍拿旧 token 撞 401，让它清掉本地登录态 = 把用户静默登出，
    //    而本函数本意只是「对账一次、发现不一致就更新本地」。清态应交给下一次真登录。
    const me = await fetchMe({ keepAuthState: true });
    const leader = useLeaderStore();
    if (me.isLeader && me.leader) {
      leader.setLeader({
        id: me.leader.id,
        // ⚠️ 用 `me.leader.realName`（自己）；`me.leaderName` 是「跟随团长」姓名（2026-12-15）
        realName: me.leader.realName ?? null,
        level: me.leader.level,
        commissionRate: me.leader.commissionRate,
        balance: me.leader.balance,
        balanceFen: me.leader.balanceFen,
        frozenFen: me.leader.frozenFen,
      });
    } else {
      // 非团长 / 已停职（status≠ACTIVE）→ 清掉本地残留，banner 不再谎称「您是团长」
      leader.clear();
    }
  } catch {
    // 对账失败不阻断前台；保留本地上一值（可能陈旧，但绝不让页面崩溃）
  }
}

onShow(() => {
  /*
   * 热启动补采邀请码（2026-12-01）
   *
   * ⚠️ 不能写成 `onShow((options) => …)`：uni-app 的 `onShow` 类型是 `() => void`，
   *    回调里拿不到 query（tsc 会直接拦下来）。
   *    改用 `getEnterOptionsSync()` 取「本次进入」的 query / scene —— 冷启动与热启动都覆盖。
   */
  try {
    setPendingInviteCode(readInviteCode(uni.getEnterOptionsSync()));
  } catch {
    // 基础库过低：退化为只认冷启动参数，不影响浏览与下单
  }
  // 每次前台恢复时：① 校正倒计时（截单 T-1 24:00）② 重新对账团长身份（见上）
  void reconcileLeaderOnForeground();
});
</script>

<style lang="scss">
@import '@/styles/common.scss';

page {
  background-color: $c-bg;
  color: $c-text;
  font-family: $font-family-base;
  font-size: $fs-body;
}
</style>

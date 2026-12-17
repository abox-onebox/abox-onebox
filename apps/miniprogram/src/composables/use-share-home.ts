/**
 * 团长端页面统一「转发落首页」—— 2026-12-08
 *
 * ## 为什么必须有这一层
 *
 * 微信的 `onShareAppMessage` 是**页面级**的：哪个页面没注册，右上角「转发」
 * 就默认分享**当前页**。团长日常停在 `/pages/leader/orders`、`pickup`、
 * `commission` 这些页，随手一转，卡片打开的就是那一页 ——
 * 收卡片的人不是团长，进来会看到别人的订单列表或一堆 403，
 * 而且拿不到邀请码，等于这次拉新白干。
 *
 * ## 落点与参数
 *
 * 与 L2 `GET /leader/share` 同源：`path = pages/index/index`、
 * `shareQuery = leaderCode=LDRxxxx`。**不在端上拼「LDR + id」** ——
 * 邀请码规则只允许服务端有一份（`buildInviteCode`）。
 *
 * 拿到码之后，收卡片的人落在首页 → 第 4 条（落地即自动跟随）自动生效，
 * 两条链路在这里接上。
 *
 * ## 四条纪律
 *
 * 1. **失败不阻断**：物料拉不到（网络 / 非团长 403）就退化成「只落首页」，
 *    卡片照样能发 —— 不能因为一个装饰性参数让转发按钮失效。
 * 2. **只缓存进程内一份**：物料是标题 + 码，团长一次会话内不变；
 *    每页每次转发都请求一次会把 L2 打成高频接口。
 * 3. **页面必须自己调用**：uni-app 的页面级生命周期不能全局注册，
 *    本函数只是「把同一个实现抄到每个页面」的唯一来源。
 * 4. **首帧也要带码（2026-12-17）**：`onShareAppMessage` 返回对象支持 `promise` 字段，
 *    物料未到时最多等 800ms（微信最多等 3 秒，超时用返回的兜底内容）；
 *    仍拿不到才退回「只落首页」。否则冷启动 / 刚进团长页就点转发 —— 恰恰是最常见的
 *    分享时机 —— 第一次转发会白丢邀请码。
 */
import { onShareAppMessage } from '@dcloudio/uni-app';

import { fetchShareMaterial } from '@/api/leader';
import { SHARE_COVER } from '@/constants';
import { useLeaderStore } from '@/stores/leader';

/**
 * 兜底标题：物料没到 / 非团长时用
 *
 * ⚠️ **不带价格**（2026-12-14）：售价是 C1 可配置项、且多套餐不同价，
 *    写死某个数字调价后就会错；封面也不放价格，卡片图与标题口径必须一致。
 * ⚠️ **不重复封面主张**：图上已有「每天替你挑好一盒」，标题只补图上没有的信息。
 *    拿到物料（`cached.title`）时用服务端下发的「XX 邀请你一起订明天的午饭」；
 *    这里是没有名字上下文的退化版。
 */
const FALLBACK_TITLE = 'ABox 一盒 · 明天中午的午饭';

/** 首帧转发等物料的时限（毫秒）—— 微信最多等 3 秒；800ms 覆盖正常网络，又不至于让转发卡住 */
const FIRST_SHARE_WAIT_MS = 800;

interface ShareMaterialCache {
  path: string;
  shareQuery: string;
  title: string;
}

/** 进程内缓存：同一会话只取一次 */
let cached: ShareMaterialCache | null = null;
/** 正在取：并发共用同一个请求，避免 8 个页面依次挂载时打出 8 个并发请求 */
let pending: Promise<ShareMaterialCache | null> | null = null;

/** 取物料（带回缓存 / 并发去重）；失败返回 null，不冒泡 */
function loadMaterial(): Promise<ShareMaterialCache | null> {
  if (cached) return Promise.resolve(cached);
  if (!pending) {
    pending = fetchShareMaterial()
      .then((m) => {
        const next: ShareMaterialCache = { path: m.path, shareQuery: m.shareQuery, title: m.title };
        cached = next;
        return next;
      })
      .catch(() => null)
      .finally(() => {
        pending = null;
      });
  }
  return pending;
}

function prefetch(): void {
  if (cached || pending) return;
  void loadMaterial();
}

function fallbackShare(): { title: string; path: string; imageUrl: string } {
  return { title: FALLBACK_TITLE, path: '/pages/index/index', imageUrl: SHARE_COVER };
}

function shareOf(m: ShareMaterialCache): { title: string; path: string; imageUrl: string } {
  return {
    title: m.title || FALLBACK_TITLE,
    // `path` 由服务端下发且**不带前导斜杠**（`pages/index/index`），
    // 与 `pages/leader/share.vue` 的拼法逐字一致，别在这里补 `/`。
    path: m.shareQuery ? `${m.path}?${m.shareQuery}` : `/${m.path}`,
    imageUrl: SHARE_COVER,
  };
}

/** 等物料最多 `ms` 毫秒；超时返回 null（卡片使用 fallback 内容） */
function waitMaterial(ms: number): Promise<ShareMaterialCache | null> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(null);
    }, ms);
    void loadMaterial().then((m) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(m);
    });
  });
}

/**
 * 在团长端任意页面调用一次（`<script setup>` 顶层）
 *
 * ⚠️ 非团长页面也可以安全调用：没有物料就只落首页，不会多发请求以外的副作用。
 */
export function useShareHome(): void {
  const leaderStore = useLeaderStore();

  if (leaderStore.isLeader) prefetch();

  onShareAppMessage(() => {
    if (!leaderStore.isLeader) return fallbackShare();
    if (cached) return shareOf(cached);
    // 冷启动 / 刚进团长页就点转发：物料还在路上 —— 用 promise 字段等一会儿再定稿，
    // 拿到就带邀请码，超时/失败由微信沿用上面返回的兜底卡片（只落首页）。
    return {
      ...fallbackShare(),
      promise: waitMaterial(FIRST_SHARE_WAIT_MS).then((m) => (m ? shareOf(m) : fallbackShare())),
    };
  });
}

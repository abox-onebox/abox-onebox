<template>
  <view class="page">
    <!-- ⭐ 版式基准 = prototype/index.html renderP8（v4.10.0）：
         头像卡（昵称 + 跟随团长 + 余额/累计订单）→（团长身份横幅 或 申请引导）→
         （团长三入口）→ 常用菜单 -->

    <!-- 身份卡 -->
    <view class="profile">
      <!-- 头像（2026-11-18）：点一下采用微信头像（chooseAvatar），后端换持久地址并入库。
           有头像显示图片，没有则显示昵称首字；button 态保证 chooseAvatar 能唤起。 -->
      <button
        class="profile__avatar profile__avatar--btn"
        open-type="chooseAvatar"
        @chooseavatar="onChooseAvatar"
      >
        <image v-if="avatarUrl" class="profile__avatar-img" :src="avatarUrl" mode="aspectFill" />
        <text v-else class="profile__avatar-text">{{ initials }}</text>
      </button>
      <text class="profile__name">{{ nickname }}</text>
      <text class="profile__follow">{{ followText }}</text>

      <view class="stats">
        <view class="stats__item" hover-class="stats__item--hover" @tap="goBalance">
          <text class="stats__num stats__num--gold">{{ fenToYuanText(balanceFen) }}</text>
          <text class="stats__label">账户余额</text>
        </view>
        <view class="stats__item" hover-class="stats__item--hover" @tap="goOrders">
          <text class="stats__num">{{ orderCountText }}</text>
          <text class="stats__label">累计订单</text>
        </view>
      </view>
    </view>

    <!-- 团长身份横幅（L10 叠加身份）
         ⚠️ 判据是 `isLeaderView`（服务端现值优先、无值时退回本地快照），
            不是裸 `leaderStore.isLeader` —— 理由见该 computed 的注释。 -->
    <view
      v-if="isLeaderView"
      class="leader-card"
      hover-class="leader-card--hover"
      @tap="goWorkbench"
    >
      <view class="leader-card__hd">
        <view class="leader-card__crown">
          <text class="abi abi-deco-28 leader-card__crown-text">{{ I.crown }}</text>
        </view>
        <view class="leader-card__main">
          <view class="leader-card__title-row">
            <text class="leader-card__title">我是团长</text>
            <text class="leader-card__level">{{ leaderStore.levelLabel }}</text>
          </view>
          <text class="leader-card__sub">{{ leaderSubText }}</text>
        </view>
        <text class="leader-card__chip">进入工作台 ›</text>
      </view>

      <view class="leader-card__grid">
        <view class="leader-card__cell">
          <text class="leader-card__cell-num">{{ monthCommissionText }}</text>
          <text class="leader-card__cell-label">本月佣金</text>
        </view>
        <view class="leader-card__cell">
          <text class="leader-card__cell-num">{{ pendingDeliverText }}</text>
          <text class="leader-card__cell-label">待分发</text>
        </view>
        <view class="leader-card__cell">
          <text class="leader-card__cell-num">{{ ratePercent }}</text>
          <text class="leader-card__cell-label">当前分佣</text>
        </view>
      </view>
    </view>

    <!-- 非团长：申请引导（C3 提交即生效）
         ⚠️ 保持 `v-else`（与上面横幅**互斥**）：这两块是二选一，拆成两个独立 `v-if`
            迟早出现「横幅和申请卡同时在」的中间态。停职团长读到的是这一支 ——
            `apply()` 走 `existed` 分支复用档案、重置见习，所以这张卡同时是他的**复职入口**。 -->
    <view v-else class="apply" hover-class="apply--hover" @tap="goApply">
      <text class="abi abi-deco-28 apply__icon">{{ I.crown }}</text>
      <view class="apply__main">
        <text class="apply__title">我也想成为团长</text>
        <text class="apply__sub">每天顺路帮忙带物，8% - 12% 阶梯佣金</text>
      </view>
      <text class="apply__arrow"
        ><text class="abi abi-16">{{ I.chev }}</text></text
      >
    </view>

    <!-- 团长专属入口
         ⚠️ 与横幅同一个判据（`isLeaderView`）：三入口里「佣金中心 / 分享 / 团长资料」
            都是团长专属接口。若这里留 `leaderStore.isLeader`，停职或弱网时就可能出现
            「横幅没了、三入口还在」—— 点一个 403 一个。 -->
    <view v-if="isLeaderView" class="menu">
      <view class="menu__item" hover-class="menu__item--hover" @tap="goCommission">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.wallet }}</text> 佣金中心（佣金余额
          {{ fenToYuanText(balanceFen) }}）</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
      <view class="menu__item" hover-class="menu__item--hover" @tap="goShare">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.share }}</text> 分享中心 · 推广拉单</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
      <view class="menu__item" hover-class="menu__item--hover" @tap="goLeaderProfile">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.building }}</text> 团长资料 · 绑定办公楼</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
    </view>

    <!-- 常用 -->
    <view class="menu">
      <view class="menu__item" hover-class="menu__item--hover" @tap="goOrders">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.list }}</text> 我的订单</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
      <view class="menu__item" hover-class="menu__item--hover" @tap="goBalance">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.wallet }}</text> 余额明细</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
      <view class="menu__item" hover-class="menu__item--hover" @tap="goCoupons">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.gift }}</text> 我的优惠券</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
      <!-- 往期菜单：U2 /home/history 此前端上零入口（admin:coverage #47） -->
      <view class="menu__item" hover-class="menu__item--hover" @tap="goMealHistory">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.history }}</text> 往期菜单</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
      <view class="menu__item" hover-class="menu__item--hover" @tap="tapSwitchLeader">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.home }}</text> 切换团长（绑定办公楼）</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
      <view class="menu__item" hover-class="menu__item--hover" @tap="goSupport">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.phone }}</text> {{ csEntryText }}</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
      <view class="menu__item" hover-class="menu__item--hover" @tap="goAbout">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.info }}</text> 关于我们与证照公示</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
      <view class="menu__item" hover-class="menu__item--hover" @tap="showSettings">
        <text class="menu__label"
          ><text class="abi abi-16">{{ I.gear }}</text> 设置</text
        >
        <text class="menu__arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
    </view>

    <!-- 口径提示（沿用既有文案，只做归纳） -->
    <!-- ⭐ 2026-11-25：末句原写「请添加客服微信处理」—— 而入口标签按 `csMode` 变
         （`csEntryLabel` 在 `wechat_kf` 档叫「在线客服」），两个叫法在同一屏打架，
         正是 `use-customer-service.ts` 头注里 2026-10-07 要消除的那类不一致。
         改为中性的「通过客服处理」，三档都成立。 -->
    <view class="tip">
      <text class="tip__text">
        办公楼通过团长邀请链接绑定；App 不读取定位，也不索取手机号与地址。 退款 / 提现 /
        退出团长等需人工介入的事项，请通过客服处理。
      </text>
    </view>

    <ab-bottom-bar active="mine" />
  </view>
</template>

<script setup lang="ts">
/**
 * P8 · 个人中心
 *
 * ⭐ 版式基准 = prototype/index.html renderP8（v4.10.0）
 *
 * ## 数据来源（全部服务端，端上不自造）
 *
 * | 展示项 | 来源 |
 * |--------|------|
 * | 昵称 / 跟随团长 / 办公楼 | A2 `GET /auth/me`（`leaderName` / `buildingName` · M5-10 新增派生字段） |
 * | 账户余额 | **U13** `GET /me/balance` |
 * | 累计订单 | U9 `GET /orders` 的 `total`（`pageSize:1` 只取总数） |
 * | 本月佣金 / 本月份数 | L10 `GET /leader/commissions?range=month` |
 * | 待分发 | L1 `GET /leader/workbench`（今日份数 − 已确认分发份数） |
 * | 当前分佣 | A2 `leader.commissionRate`（等级快照） |
 *
 * ⚠️ **账户余额 = 佣金余额**（同一个 `ab_balance`）：用户与团长共用同一身份，
 *    佣金既能提现也能抵餐费。故横幅里的「佣金余额」与头像卡的「账户余额」
 *    用的是**同一个数**、同一次请求 —— 写成两个来源必然分叉（#69 的形状）。
 *
 * ⚠️ 团长的三处附加数据（L10 / L1）**全部 best-effort**：任一失败只把对应
 *    数字显示成 `—`，不影响本页其余内容，也不弹多个 toast。
 */
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { LEADER_LEVEL_META, LeaderLevel } from '@abox/shared-types';

import { fetchMe } from '@/api/auth';
import type { MeResult } from '@/api/auth';
import { fetchOrders } from '@/api/order';
import { fetchMyBalance, uploadAvatar } from '@/api/user';
import { fetchCommissions } from '@/api/leader-finance';
import { fetchWorkbench } from '@/api/leader';
import { fetchSupportContact } from '@/api/support';
import { toastApiError, useRequest } from '@/composables/use-request';
import { csEntryLabel } from '@/composables/use-customer-service';
import { useLeaderStore } from '@/stores/leader';
import { fenToYuanText } from '@/utils/format';
import { useUserStore } from '@/stores/user';
import { navigateTo, switchTab } from '@/utils/router';
import { ABOX_ICON_CHARS as I } from '@abox/shared-utils';
import type { CustomerServiceMode } from '@abox/shared-types';

const { run } = useRequest();
const userStore = useUserStore();
const leaderStore = useLeaderStore();

const me = ref<MeResult | null>(null);
const balanceFen = ref(0);
/** `null` = 还没取到（显示 — 而不是 0，「0 单」和「不知道」是两回事） */
const orderTotal = ref<number | null>(null);
const monthCommissionFen = ref<number | null>(null);
const monthQuantity = ref<number | null>(null);
const pendingDeliverQty = ref<number | null>(null);

/**
 * 客服档位（`null` = 还没取到 / 取失败）
 *
 * ⭐ 只用于**入口叫法**（`csEntryLabel`），不参与任何业务判断 —— 业务分流在客服页
 *    （`pages/support/contact` + `use-customer-service`）里做，本页不复制一份。
 * ⭐ 取不到 ⇒ 中性「联系客服」：与协议正文措辞一致，任何档位下都成立，
 *    **不回落成写死的某一档形态**（同族于「端上不写死联系方式」那条纪律）。
 */
const csMode = ref<CustomerServiceMode | null>(null);
const csEntryText = computed(() => csEntryLabel(csMode.value));

/**
 * ⭐ M5-15 修复（**身份不一致第二条**）：**服务端快照优先**。
 *
 * 原写法 `userStore.info?.nickname || me.value?.nickname` 让**本地缓存**排在前面，
 * 而本地缓存是上一次登录时写下的（`abox_user`），可能已经过期：
 *   · 退出团长 / 后台改过昵称 → 服务端已变、本地还是旧值；
 *   · 换身份重新登录（`?devCode=`）→ 上一帧渲染的仍是上一个人的缓存。
 * `me` 是本次 A2（`GET /auth/me`）的**刚刚取回**的结果，权威性更高。
 * 本地缓存只在 A2 未返回（首帧 / 请求失败）时兜底。
 */
const nickname = computed(() => me.value?.nickname || userStore.info?.nickname || '微信用户');
const initials = computed(() => nickname.value.slice(0, 1));
/** 头像（服务端快照优先，同 nickname 口径；chooseAvatar 上传后本地即时回显） */
const avatarUrl = computed(() => me.value?.avatarUrl || userStore.info?.avatarUrl || '');

/**
 * 采用微信头像（chooseAvatar 一键）：临时路径上传到后端换持久 URL 并入库。
 * ⚠️ 不直接展示/入库临时路径（会话结束即失效）；上传失败只提示，不改现有头像。
 */
async function onChooseAvatar(e: { detail?: { avatarUrl?: string } }): Promise<void> {
  const tmp = e.detail?.avatarUrl;
  if (!tmp) return;
  try {
    const { url } = await run(() => uploadAvatar(tmp));
    userStore.patchInfo({ avatarUrl: url });
    me.value = me.value ? { ...me.value, avatarUrl: url } : me.value;
    uni.showToast({ title: '头像已更新', icon: 'success' });
  } catch (err) {
    toastApiError(err);
  }
}

/** 「跟随团长：李明 · 国贸三期 A 座」（任一缺失就退化成已有信息，不显示 null） */
const followText = computed(() => {
  const leader = me.value?.leaderName;
  const building = me.value?.buildingName;
  if (leader && building) return `跟随团长：${leader} · ${building}`;
  if (building) return `所属办公楼：${building}`;
  if (leader) return `跟随团长：${leader}`;
  return '未绑定办公楼';
});

const orderCountText = computed(() => (orderTotal.value === null ? '—' : String(orderTotal.value)));

/**
 * 本页「团长视角」是否成立 —— ⚠️ **复合判据**，两段各有理由，别随手简化
 *
 * · `me` 有值 ⇒ 用它。`/auth/me` 的 `isLeader` 是服务端现算的
 *   `leader.status === ACTIVE`（`auth.service.ts:358`）——唯一真源，
 *   此时**本地快照一律作废**（`loadProfile()` 已按它 `setLeader` / `clear`）。
 * · `me` 为 null（首屏未回来 / 请求失败）⇒ 退回 `leaderStore.isLeader`。
 *   ⚠️ 这个退回**不是**「拿本地快照当凭据」，而是「还没拿到真值之前，不要把一个在职
 *      团长的横幅换成申请卡」。请求真失败时它会保留旧值 —— 那是**可接受的错**
 *      （最多多给一个入口，点进去服务端按现状处理），比下面那条便宜得多。
 *
 * ⛔ 为什么不直接写 `me?.isLeader`：`me` 首屏是 `null` ⇒ 假 ⇒ **每个在职团长每次
 *    进这一页都会先闪一瞬「我也想成为团长」**，再被 `loadProfile` 换成横幅。
 *    拿一个窄口子（弱网/502 时横幅谎留）换一个高频闪烁，是亏的。
 * ⛔ 也别写成 `me?.isLeader ?? leaderStore.isLeader`：结果在契约下等价，但
 *    「`me` 有值就只信 `me`」这个意图会被 `??` 模糊掉 —— 真遇到字段缺失时它又会
 *    静默退回本地快照，而那正是本判据要撇清的东西。三元把「谁说了算」写在明面上。
 *
 * 消费者（三处必须同一个值，否则会出现「横幅没了、三入口还在」这种自相矛盾的页面）：
 *   ① 团长身份横幅  ② 非团长申请卡（它的 `v-else`，与横幅互斥 —— 别改成独立 `v-if`）
 *   ③ 团长三入口（本月佣金 / 今日待分发 / 团长资料 —— 全是团长专属接口）
 */
const isLeaderView = computed(() => (me.value ? me.value.isLeader === true : leaderStore.isLeader));

const leaderSubText = computed(() => {
  const building = me.value?.buildingName ?? '未绑定办公楼';
  const qty = monthQuantity.value;
  return `${building} · 本月已促成 ${qty === null ? '—' : qty} 份`;
});

const monthCommissionText = computed(() =>
  monthCommissionFen.value === null ? '—' : fenToYuanText(monthCommissionFen.value),
);

const pendingDeliverText = computed(() =>
  pendingDeliverQty.value === null ? '—' : `${pendingDeliverQty.value} 份`,
);

const levelMeta = computed(() => LEADER_LEVEL_META[leaderStore.info?.level ?? LeaderLevel.TRAINEE]);

const ratePercent = computed(() => {
  const rate = leaderStore.info?.commissionRate
    ? Number(leaderStore.info.commissionRate)
    : levelMeta.value.rate;
  return `${(rate * 100).toFixed(0)}%`;
});

/** 头像卡 + 身份（A2），并刷新本地双身份 */
async function loadProfile(): Promise<void> {
  try {
    const res = await run(() => fetchMe());
    me.value = res;
    userStore.setLogin(userStore.token, {
      id: res.id,
      nickname: res.nickname,
      avatarUrl: res.avatarUrl,
      recipientName: res.recipientName,
      workstation: res.workstation,
      phone: res.phone,
      buildingId: res.buildingId,
      teamLeaderId: res.teamLeaderId,
    });
    if (res.isLeader && res.leader) {
      leaderStore.setLeader({
        id: res.leader.id,
        // ⚠️ 用 `res.leader.realName`（自己）；`res.leaderName` 是「跟随团长」姓名（2026-12-15）
        realName: res.leader.realName ?? null,
        level: res.leader.level,
        commissionRate: res.leader.commissionRate,
        balance: res.leader.balance,
        balanceFen: res.leader.balanceFen,
        frozenFen: res.leader.frozenFen,
      });
    } else {
      // 非团长 / 已停职（status≠ACTIVE）→ 清掉本地残留，避免「我是团长」横幅谎留
      leaderStore.clear();
    }
  } catch (e) {
    toastApiError(e);
  }
}

/**
 * U13 余额（用户与团长同一账户）
 *
 * ⚠️ `keepAuthState: true` —— 同 `loadOrderTotal` 的说明，旁路取数不裁决登录态。
 */
async function loadBalance(): Promise<void> {
  try {
    const res = await fetchMyBalance({ keepAuthState: true });
    balanceFen.value = res.balanceFen;
  } catch {
    // 静默：余额取不到时显示 0 会让用户以为钱没了，故失败保留上一值
  }
}

/**
 * 累计订单数（只取 total）
 *
 * ## 为什么这里带 `{ keepAuthState: true }`
 * 本页的形态是「**一条主路径 + 五条旁路**」，裁决权的分配见下；完整口径在
 * `api/request.ts` 的 `RequestOptions.keepAuthState` 头注。
 *
 * 请求层在拿到 `10002 / 401 / 20014` 时会 `clearAuthStorage()`（`:204-209` 的三元），
 * 但它是**按单次响应**判定的：旁路请求天生带着「发出那一刻」的 token，
 * 若期间 token 被换发（本页重登 / **别的页面**重登 / 服务端侧作废），
 * 它拿回来的 10002 说的是「**我手上这张旧**」，不是「会话已死」——
 * 让它清态就变成**陈旧裁决**：把刚写进去的新 token 删掉，用户被无谓登出（P1-16）。
 * ⇒ 旁路一律标 `true`，**只失败、不出手**；「session 是否已死」只由主路径裁决。
 *
 * ⚠️ 这条护栏是**结构型**的（与 `order-list` 同口径），不是靠调用顺序保的：
 *    开关打在每个请求自己身上，所以**任何来源**的换发都踩不到这五条旁路。
 *    （对照：只把旁路串行排到 `run()` 之后的做法是**顺序型**的，
 *     只能关掉「本页重登」这一个窗口，其余来源照样踩。）
 *
 * ⛔ `loadProfile` **不许标**这个开关 —— 它是本页唯一的主路径：
 *    正是它（经 `useRequest` 的 `run()` 重登后仍失败）在回答「会话是不是真没了」。
 *    标了就没人清态，真 token 失效 / 账号注销时用户会卡在半登录状态。
 *
 * ⚠️ 残余：标了开关的请求**照样会 `throw`**（请求层清态后仍走到抛错，`:216`），
 *    所以取数失败时数据照旧落到 `null`、界面显示「—」——用户**不掉线**，但这次
 *    旁路数据要等下一次 `onShow` 才补得上。可接受：旁路数据都不是主干。
 */
async function loadOrderTotal(): Promise<void> {
  try {
    const res = await fetchOrders({ page: 1, pageSize: 1 }, { keepAuthState: true });
    orderTotal.value = res.total;
  } catch {
    orderTotal.value = null;
  }
}

/** 团长专属：本月佣金与份数（L10） · `keepAuthState` 理由同 `loadOrderTotal` */
async function loadMonthCommission(): Promise<void> {
  if (!leaderStore.isLeader) return;
  try {
    const res = await fetchCommissions(
      { range: 'month', page: 1, pageSize: 1 },
      { keepAuthState: true },
    );
    monthCommissionFen.value = res.summary.netFen;
    monthQuantity.value = res.summary.quantity;
  } catch {
    monthCommissionFen.value = null;
    monthQuantity.value = null;
  }
}

/**
 * 团长专属：今日待分发份数（L1）
 *
 * ⚠️ 口径是**相减**不是取字段：`quantity` 是今日份数、`completedQuantity` 是
 *    已确认分发份数，两者之差才是「待分发」。服务端没有直接给这个数，故在此派生
 *    ——若哪天服务端直接下发，应改用服务端的值（派生值不落库，但也不该在端上重算）。
 */
async function loadPendingDeliver(): Promise<void> {
  if (!leaderStore.isLeader) return;
  try {
    const res = await fetchWorkbench({ keepAuthState: true });
    pendingDeliverQty.value = Math.max(0, res.today.quantity - res.today.completedQuantity);
  } catch {
    pendingDeliverQty.value = null;
  }
}

function goOrders(): void {
  switchTab('/pages/order-list/order-list');
}

function goBalance(): void {
  navigateTo('/pages/balance-detail/balance-detail');
}

function goCoupons(): void {
  navigateTo('/pages/coupon-list/coupon-list');
}

/** 往期菜单（U2 `/home/history`）· 只作记录，不能补订 —— 见该页说明条 */
function goMealHistory(): void {
  navigateTo('/pages/meal-history/meal-history');
}

function goApply(): void {
  navigateTo('/pages/leader-apply/leader-apply');
}

function goWorkbench(): void {
  navigateTo('/pages/leader/workbench');
}

function goCommission(): void {
  navigateTo('/pages/leader/commission');
}

function goShare(): void {
  navigateTo('/pages/leader/share');
}

function goLeaderProfile(): void {
  navigateTo('/pages/leader/profile');
}

function goSupport(): void {
  navigateTo('/pages/support/contact');
}

/**
 * 取客服档位（只为**入口叫法**，best-effort）
 *
 * ⚠️ 刻意**静默失败**：「我的」页是主入口，不该因为客服接口抖动弹一个 toast
 *    （本页其它附加数据也是同一口径 —— 失败显示 `—`，不打断）。
 *    取不到 `csMode` 就停在 `null` ⇒ 入口显示中性「联系客服」，点进去照样能用。
 */
async function loadSupport(): Promise<void> {
  try {
    // ⛔ 刻意**不走** `run()`：`run()` 带「重登后重试」，会让它变成本页第二个重登源。
    //    旁路取数当重登源，等于让「入口叫法」这种装饰性数据去裁决 session 是否已死。
    //    ⚠️ 光不走 `run()` 还不够 —— 是否清态与走不走 `run()` 无关，
    //       因此这里同时挂 `keepAuthState: true`（理由见 `loadOrderTotal` 的说明）。
    //       两者叠加才是结构型护栏：既不当重登源，也不会被任何来源的换发打成陈旧裁决。
    const c = await fetchSupportContact({ keepAuthState: true });
    csMode.value = c?.csMode ?? null;
  } catch {
    csMode.value = null;
  }
}

/**
 * 自助切换办公楼（`pages/building/switch`）
 *
 * ⚠️ 此前这里只有一句 toast「请通过该楼团长邀请链接进入」—— 那句话在
 *    `building_id` **只能由邀请链接写入**时是诚实的，但它同时意味着
 *    「没有链接的人永远绑不上楼」（同事扫码联调就是这个形状）。
 *    现在有 `GET /building` + `PUT /me/building` 自助链路，故这里改为直达选楼页。
 *
 *    ⚠️ 在职团长进入该页后点任何楼都会被服务端拒（10003，换服务楼需运营审核）——
 *    这是**刻意的**，与 `pages/leader/profile` 的「切换 → 联系客服」同一口径，
 *    不是本页的 bug。
 */
function tapSwitchLeader(): void {
  navigateTo('/pages/building/switch');
}

/**
 * 设置（原型 P8 `showSettings` 弹窗）
 *
 * ⚠️ 原型里「设置」是**含可点条目的弹窗**，而 `uni.showModal` 只有两个按钮、装不下条目
 *    ⇒ 改用 `uni.showActionSheet` 承载同样条目（不在 S6 组件规格之前新增弹出层组件）。
 *
 * ⭐ **M5-18：用户协议 / 隐私政策从此可点** —— 走**原生页**
 *    `pages/agreement/agreement?type=user|privacy`，正文唯一真源在 `@/constants/agreements`。
 *    在此之前这两条**刻意不给可点入口**（正文没落地，点开就是假页面）；正文落地后该约束解除。
 *    一期**不设** `GET /me/agreements` 端点（见《接口规范》§1.8）。
 *
 * ⭐ **M5-20：第 5 条「账号注销」** —— 跳原生页 `pages/account-cancel/account-cancel`，
 *    与协议页并列。它是**微信提审硬条件**（提供账号注销入口），
 *    此前只有协议正文里一句「找客服申请」（M6 `K53`：「已在册、未排期」）。
 */
/**
 * ⭐ 第 0 项**随客服档位变** —— 原写死「平台客服微信号」，切到 `wechat_kf` / `contact` 档后
 *   入口与落地页（客服页显示「在线客服」）对不上，且与协议正文「我的 → 联系客服」两种叫法。
 *   ⇒ 与 `csEntryLabel` 同一真源，三处表述一致。
 */
const settingsActions = computed(() => [
  csEntryText.value,
  '用户协议',
  '隐私政策',
  // ⭐ 2026-11-10：原「关于 ABox 一盒」两行弹窗升级为原生页（含 124 号令公示），
  //    与菜单区「关于我们与证照公示」指向同一页，两处叫法保持一致。
  '关于我们与证照公示',
  '账号注销',
]);

function showSettings(): void {
  uni.showActionSheet({
    itemList: settingsActions.value,
    success: ({ tapIndex }) => {
      if (tapIndex === 0) goSupport();
      else if (tapIndex === 1) goAgreement('user');
      else if (tapIndex === 2) goAgreement('privacy');
      else if (tapIndex === 3) goAbout();
      else if (tapIndex === 4) goAccountCancel();
    },
  });
}

/** 协议页（原生）。`type` 非法时由 `toAgreementType` 回退，端上不会白屏 */
function goAgreement(type: 'user' | 'privacy'): void {
  navigateTo(`/pages/agreement/agreement?type=${type}`);
}

/**
 * 账号注销页（原生 · M5-20 · **提审硬条件**）
 *
 * ⚠️ 入口**必须留在「设置」里**，不要挪进二级页或客服对话里：
 *    提审判据是「用户能否**找得到**注销入口」（《提审自检清单 v1.2》第 10 条）。
 *    与《用户协议》《隐私政策》同列，是这个弹窗里唯一被审核逐条点开的一组。
 */
function goAccountCancel(): void {
  navigateTo('/pages/account-cancel/account-cancel');
}

/**
 * 关于
 * ⚠️ **不显示 App 版本号**：此前手写的 `v1.0.0` 与 `manifest.json` 的 `versionName: 0.1.0`
 *    **互相矛盾**（手写数字漂移）。端上取不到唯一真源时先不显示，不再制造第二处真相。
 */
/**
 * 关于我们 + 证照公示（2026-11-10）
 *
 * ⭐ 用户裁定：入口落在「我的 → 关于我们」，**首页保持不动**。
 *    菜单区与「设置」弹窗第 4 项共用本函数，跳同一个原生页，
 *    一次点击即可看到完整公示，不藏进三级路径。
 *    原 `uni.showModal` 的两行介绍已迁入 `pages/about/about.vue`，信息不丢。
 */
function goAbout(): void {
  navigateTo('/pages/about/about');
}

onShow(() => {
  // ⚠️ 必须**先等 loadProfile 完成**再发其余取数，不能五个并发：
  // loadMonthCommission / loadPendingDeliver 以 `leaderStore.isLeader` 为闸门，
  // 而这个标志位正是 loadProfile 在回调里置位的 —— 并发时冷启动必然早退，
  // 「本月佣金 / 待分发」永远显示「—」（横幅是响应式的，随后又出现，更显得自相矛盾）。
  // loadProfile 自身经过 `run()`（→ `ensureLogin`），等它也顺带保证后续调用已有 token。
  //
  // ⚠️ 2026-12-03：模板改用 `isLeaderView`（服务端现值优先），但**这两条取数仍留在
  //    `leaderStore.isLeader` 上**，不是漏改：它们被 `await loadProfile()` 排在后面，
  //    跑的时候 store 已经按 `/auth/me` 刷过一遍，两个判据在这一刻必然同值；
  //    换成 `isLeaderView` 只是把同一件事写两遍，反而让人以为两者会有分歧。
  //
  // ⚠️ 这跳 `await` **仍然承担的是上面这两件事（isLeader 闸门 + 冷启动 token）**，
  //    而**不再是**登录态的护栏 —— 后者已经下沉为结构型开关：五条旁路各自带
  //    `{ keepAuthState: true }`，不依赖「排在 `run()` 之后」这种顺序约定
  //    （顺序约定只能关掉本页重登这一个窗口，跨页 / 服务端侧换发照样踩）。
  //    所以后续新增旁路**不必**再纠结要不要 await，但**必须**记得挂那个开关。
  //
  // ⛔ `loadSupport()` 刻意**不走 `run()`** —— `run()` 带「重登后重试」，会让它成为本页
  //    第二个重登源，等于让装饰性数据去裁决 session 是否已死（详见其函数内注释）。
  void (async () => {
    await loadProfile();
    loadBalance();
    loadOrderTotal();
    loadMonthCommission();
    loadPendingDeliver();
    loadSupport(); // 只为入口叫法，best-effort：裸调 + keepAuthState ⇒ 既非重登源也不会清态，可留在并发里
  })();
});
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: $space-3 $space-4 200rpx;
  box-sizing: border-box;
}

// ---- 身份卡（居中） ----
.profile {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: $space-5 $space-4;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  box-shadow: 0 2rpx 8rpx rgba(110, 84, 53, 0.06);

  &__avatar {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 128rpx;
    height: 128rpx;
    padding: 0;
    margin: 0;
    background: $c-surface-2;
    border-radius: 50%;
    overflow: hidden;
    line-height: 1;

    // 去掉 button 默认边框/背景，保留圆形头像外观
    &--btn {
      border: none;

      &::after {
        border: none;
      }
    }
  }

  &__avatar-img {
    width: 100%;
    height: 100%;
  }

  &__avatar-text {
    font-size: 64rpx;
    color: $c-text;
  }

  &__name {
    margin-top: $space-3;
    font-size: $fs-h1;
    font-weight: bold;
    color: $c-text;
  }

  &__follow {
    margin-top: $space-1;
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}

.stats {
  display: flex;
  margin-top: $space-4;

  &__item {
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 0 $space-5;

    &--hover {
      opacity: 0.8;
    }
  }

  &__num {
    font-size: 40rpx;
    font-weight: bold;
    color: $c-text;

    &--gold {
      color: $c-gold-fg;
    }
  }

  &__label {
    margin-top: $space-1;
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}

// ---- 团长身份横幅 ----
.leader-card {
  margin-top: $space-3;
  padding: $space-4;
  background: linear-gradient(135deg, $c-text, $c-gold-deep);
  border-radius: $radius-lg;
  color: #ffffff;
  box-shadow: 0 8rpx 24rpx rgba(110, 84, 53, 0.22);

  &--hover {
    opacity: 0.92;
  }

  &__hd {
    display: flex;
    align-items: center;
    gap: $space-3;
  }

  &__crown {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100rpx;
    height: 100rpx;
    background: rgba(255, 255, 255, 0.18);
    border-radius: 50%;
  }

  &__crown-text {
    line-height: 1;
  }

  &__main {
    flex: 1;
    display: flex;
    flex-direction: column;
  }

  &__title-row {
    display: flex;
    align-items: center;
  }

  &__title {
    font-size: $fs-h2;
    font-weight: bold;
  }

  &__level {
    margin-left: $space-2;
    padding: 0 $space-2;
    font-size: 20rpx;
    background: rgba(255, 255, 255, 0.2);
    border-radius: $radius-sm;
  }

  &__sub {
    margin-top: $space-1;
    font-size: $fs-caption;
    opacity: 0.92;
  }

  &__chip {
    flex: none;
    padding: 4rpx $space-2;
    font-size: $fs-caption;
    background: rgba(255, 255, 255, 0.2);
    border-radius: $radius-sm;
  }

  &__grid {
    display: flex;
    gap: $space-2;
    margin-top: $space-4;
  }

  &__cell {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: $space-3 0;
    background: rgba(255, 255, 255, 0.15);
    border-radius: $radius-sm;
  }

  &__cell-num {
    font-size: $fs-h2;
    font-weight: bold;
  }

  &__cell-label {
    margin-top: 2rpx;
    font-size: 20rpx;
    opacity: 0.88;
  }
}

// ---- 非团长申请引导 ----
.apply {
  display: flex;
  align-items: center;
  gap: $space-3;
  margin-top: $space-3;
  padding: $space-4;
  background: linear-gradient(135deg, $c-trace-card-from, $c-trace-card-to);
  border: 1px dashed $c-gold;
  border-radius: $radius-lg;

  &--hover {
    opacity: 0.9;
  }

  &__icon {
    line-height: 1;
  }

  &__main {
    flex: 1;
    display: flex;
    flex-direction: column;
  }

  &__title {
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }

  &__sub {
    margin-top: $space-1;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__arrow {
    color: $c-text-weak;
  }
}

// ---- 菜单列表 ----
.menu {
  margin-top: $space-3;
  padding: 0 $space-4;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  overflow: hidden;

  &__item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: $space-4 0;
    border-bottom: 1px solid rgba(228, 216, 195, 0.6);

    &:last-child {
      border-bottom: none;
    }

    &--hover {
      opacity: 0.85;
    }
  }

  &__label {
    font-size: $fs-body;
    color: $c-text;
  }

  &__arrow {
    color: $c-text-weak;
  }
}

.tip {
  margin-top: $space-3;
  padding: 0 $space-1;

  &__text {
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-text-weak;
  }
}
</style>

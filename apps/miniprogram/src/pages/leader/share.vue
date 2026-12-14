<template>
  <view class="page">
    <!-- 版式基准 = prototype/index.html renderP19 的**简化重写**（2026-12-01 · 用户裁定）：
         旧版把「请同事下单」与「请人当团长」混在同一屏，还挂着海报 / 小程序码 /
         邀请码 / 复制文案 / 等级奖励五块 ——— 用户原话「很乱、反人性」。
         现结构只有三段：01 请同事下单 → 02 请人当团长 → 我邀请来的人。 -->

    <ab-loading v-if="loading && !material" text="正在加载" />

    <ab-empty-state
      v-else-if="!material"
      text="加载失败"
      hint="请稍后重试"
      illustration="warn-tri"
      action-text="重试"
      @action="reload"
    />

    <template v-else>
      <view class="head">
        <text class="head__sub">一张请同事下单，一张请人当团长</text>
      </view>

      <!-- ① 请同事下单 -->
      <view class="pane">
        <view class="pane__hd">
          <text class="abi abi-20 pane__icon">{{ I.share }}</text>
          <text class="pane__no">01</text>
          <text class="pane__t">请同事下单</text>
        </view>
        <text class="pane__desc">
          转发套餐卡片。同事点开就是今天的套餐，下单自动跟着你，你统一送到工位，按件计佣。
        </text>
        <button
          class="pane__btn"
          open-type="share"
          data-kind="order"
          hover-class="pane__btn--hover"
        >
          转发套餐卡片
        </button>
        <text class="pane__note">发给个人、或发到群里，都是这一张</text>
      </view>

      <!-- ② 请人当团长 -->
      <view class="pane">
        <view class="pane__hd">
          <text class="abi abi-20 pane__icon">{{ I.users }}</text>
          <text class="pane__no">02</text>
          <text class="pane__t">请人当团长</text>
        </view>
        <text class="pane__desc">
          转发招募卡片。对方点开是《成为团长》申请页，申请后跟着你；他升到正式团长，才算你「介绍 1
          名转正团长」，用于晋级。
        </text>
        <button
          class="pane__btn pane__btn--ghost"
          open-type="share"
          data-kind="leader"
          hover-class="pane__btn--hover"
        >
          转发招募卡片
        </button>
        <text class="pane__note">这张卡片点开不是套餐，是申请页</text>
      </view>

      <!-- ③ 我邀请来的人 -->
      <view class="list">
        <view class="list__hd">
          <text class="list__title">我邀请来的人</text>
          <text class="list__count">{{ invites?.summary.totalCount ?? 0 }} 人</text>
        </view>
        <text class="list__rule">
          来下单的同事会一直跟着你配送；来当团长的，转正之后才计入晋级。
        </text>

        <view v-if="!inviteList.length" class="list__empty">
          <text class="list__empty-t">还没有人</text>
          <text class="list__empty-h">用上面两张卡片各发一次就够了</text>
        </view>

        <view v-for="it in inviteList" :key="it.id" class="row">
          <view class="row__main">
            <text class="row__name">{{ displayOr(it.recipientName, it.nickname) }}</text>
            <text class="row__time">{{ formatDateTime(it.bindAt) }}</text>
          </view>
          <text class="row__tag" :class="tagClass(it)">{{ tagText(it) }}</text>
        </view>

        <button
          v-if="invites?.hasMore"
          class="more"
          hover-class="more--hover"
          :disabled="loadingMore"
          @tap="loadMoreInvites"
        >
          {{ loadingMore ? '加载中…' : '加载更多' }}
        </button>
      </view>
    </template>
  </view>
</template>

<script setup lang="ts">
/**
 * P19 · 邀请（含分享 + 我邀请来的人）
 *
 * ## ⚠️ 2026-12-01 整体简化（用户实测反馈：很乱、反人性）
 *
 * 旧版一屏挤了 5 块：渐变大卡 / 2 种分享方式（卡片 + 海报）/ 我的邀请码 / 小程序码 /
 * 等级奖励 / 我的推荐。用户明确要求「要么邀请同事下单，要么邀请别人当团长」。
 *
 * ### 删掉的东西与理由（都有据，不是审美判断）
 * - **生成海报**：用户裁定多余；且 `canvas-id` 旧接口按 canvas **像素**坐标绘制，
 *   而 `.poster-canvas` 宽度写的是 `750rpx`（375 屏上只有 375px）⇒
 *   `drawImage(…, 0, 0, 750, …)` 只能画出左上角，**必然残缺**。删功能，不修。
 * - **我的邀请码 + 复制邀请码 + 复制文案**：`LDR0006` 这种码在**全端没有任何输入框**
 *   （已 grep 核实：`pages/**` 里没有「输入邀请码」的 input）⇒ 团长复制出去，
 *   同事在小程序里无处粘贴 ⇒ 死功能，只制造「我还要再做点什么」的错觉。
 * - **小程序码区块**：用户要求「就一个方式＝分享卡片」；码图本是海报的输入。
 * - **当前等级奖励**：与「邀请」无关，佣金比例在 `pages/leader/commission` 看。
 *
 * ### 留下的两条链路（必须一直是两条，不能合并）
 * | 卡 | 落点 | 服务端效果 |
 * |---|---|---|
 * | 01 请同事下单 | `pages/index/index?leaderCode=LDRxxxx` | 对方点「跟随」→ `ab_user.team_leader_id`，**只影响配送与佣金** |
 * | 02 请人当团长 | `pages/leader-apply/leader-apply?ref=LDRxxxx` | 对方申请 → `ab_leader_invite.inviter_leader_id`，转正后 `is_formal=1`，**只影响晋级审计** |
 *
 * ⚠️ 两张卡片靠 `data-kind` + `res.target.dataset` 分流（同一页只能有一个
 *    `onShareAppMessage`）。右上角菜单转发（`from='menu'`）默认走 01，因为那是高频动作。
 * ⚠️ 招募卡必须用 **LDR** 码而不是 USR 码：`parseReferralCode` 对 LDR 记
 *    `inviter_leader_id`（计入 `countFormal`，驱动晋级），对 USR 只记 `inviter_user_id`
 *    （仅返 5 元券、**不计晋级**）。团长要的是前者。
 *
 * 数据来源：L2 `GET /leader/share`（邀请码 / 标题 / 落地路径）+ L21 我的推荐。
 * 邀请码由服务端确定性生成（`LDR` + 4 位零填充团长 id），端上不自行拼装。
 */
import { ref } from 'vue';
import { onShareAppMessage, onShow } from '@dcloudio/uni-app';

import { fetchMyInvites, fetchShareMaterial } from '@/api/leader';
import type { LeaderInvitesResult, LeaderInviteItem, LeaderShareMaterialData } from '@/api/leader';
import { SHARE_COVER } from '@/constants';
import { toastApiError, useRequest } from '@/composables/use-request';
import { displayOr, formatDateTime } from '@/utils/format';
import { ABOX_ICON_CHARS as I } from '@abox/shared-utils';

const { run, loading } = useRequest();

const material = ref<LeaderShareMaterialData | null>(null);

/** L21 我邀请来的人（分页累积） */
const invites = ref<LeaderInvitesResult | null>(null);
const inviteList = ref<LeaderInviteItem[]>([]);
const loadingMore = ref(false);

/** 招募卡落点（申请成为团长页，读 `?ref=`） */
const APPLY_PATH = 'pages/leader-apply/leader-apply';

/**
 * 三种身份标签 —— 这正是旧版最混淆的地方：
 * 「已转正 / 见习中 / 未成为团长」说的是**团长等级**，却和「邀请同事下单」混排，
 * 团长看不出「这人是来买饭的，还是来当团长的」。
 */
function tagText(it: LeaderInviteItem): string {
  if (it.isFormal) return '已转正团长';
  if (it.isLeader) return '见习团长';
  return '下单同事';
}

function tagClass(it: LeaderInviteItem): string {
  if (it.isFormal) return 'is-formal';
  if (it.isLeader) return 'is-trainee';
  return '';
}

async function reload(): Promise<void> {
  try {
    material.value = await run(() => fetchShareMaterial());
  } catch (e) {
    toastApiError(e, '加载失败');
  }
  await loadInvites(1);
}

/** 拉第 1 页（reload）或追加下一页（加载更多） */
async function loadInvites(page: number): Promise<void> {
  loadingMore.value = true;
  try {
    const res = await run(() => fetchMyInvites(page, 20));
    invites.value = res;
    inviteList.value = page === 1 ? res.list : [...inviteList.value, ...res.list];
  } catch {
    if (page === 1) {
      invites.value = null;
      inviteList.value = [];
    }
  } finally {
    loadingMore.value = false;
  }
}

function loadMoreInvites(): void {
  if (!invites.value) return;
  void loadInvites(invites.value.page + 1);
}

/**
 * 转发分流：靠触发分享的按钮 `data-kind`
 *
 * ⚠️ 2026-11-29 曾**不传** `imageUrl`（原 `/static/share-cover.jpg` 是热食实拍，与
 *    预包装快照对不上）。代价是微信截当前页当封面 —— 团长在这一页点转发，接收方
 *    看到的就是**分享物料页**的样子（邀请码 / 二维码 / 我的邀请列表），不知所以。
 *
 * ⭐ 2026-12-14 两张卡都接上同一个封面（品牌 + 一句主张 + 一句配送事实，**不含价格/商品构成/日期**）。
 *    封面与落点是**两个独立字段**：团长不必换页，还在这一页点同一个按钮，
 *    只是卡片封面不再由「当前页长什么样」决定。口径见 `constants/index.ts#SHARE_COVER`。
 */
onShareAppMessage((res) => {
  const kind = (res?.target as { dataset?: { kind?: string } } | undefined)?.dataset?.kind;

  if (kind === 'leader') {
    return {
      title: 'ABox 一盒 · 楼里招团长，点开就能申请',
      path: `${APPLY_PATH}?ref=${material.value?.inviteCode ?? ''}`,
      imageUrl: SHARE_COVER,
    };
  }

  // ⚠️ 兜底同样**不带价格**：售价是 C1 可配置项、多套餐不同价，写死数字调价后即错。
  return {
    title: material.value?.title ?? 'ABox 一盒 · 明天中午的午饭',
    path: material.value
      ? `${material.value.path}?${material.value.shareQuery}`
      : '/pages/index/index',
    imageUrl: SHARE_COVER,
  };
});

onShow(() => {
  void reload();
});
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: $space-4;
  box-sizing: border-box;
}

// ---- 页头（标题在导航栏，这里只留一句说明） ----
.head {
  padding: $space-3 $space-2 $space-2;

  &__sub {
    display: block;
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}

// ---- 两张卡（同构，权重一致：谁都不是附属） ----
.pane {
  margin-top: $space-3;
  padding: $space-4;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  box-shadow: $shadow-card;

  &__hd {
    display: flex;
    align-items: center;
    gap: $space-2;
  }

  &__icon {
    flex: none;
    color: $c-gold-deep;
  }

  &__no {
    font-size: 22rpx;
    font-weight: bold;
    letter-spacing: 2rpx;
    color: $c-gold-fg;
  }

  &__t {
    font-size: $fs-h2;
    font-weight: bold;
    color: $c-text;
  }

  &__desc {
    display: block;
    margin-top: $space-3;
    font-size: $fs-caption;
    line-height: 1.75;
    color: $c-text-weak;
  }

  &__btn {
    height: 84rpx;
    margin-top: $space-4;
    line-height: 84rpx;
    font-size: $fs-body;
    font-weight: bold;
    color: #ffffff;
    background: linear-gradient(135deg, $c-gold, $c-gold-deep);
    border: none;
    border-radius: $radius-pill;

    &::after {
      border: none;
    }

    &--hover {
      opacity: 0.88;
    }

    // 次操作降为描边，与主操作区分「哪个是常做的」
    &--ghost {
      color: $c-text;
      background: $c-surface;
      border: 1px solid $c-gold;
    }
  }

  &__note {
    display: block;
    margin-top: $space-2;
    font-size: $fs-micro;
    line-height: 1.6;
    color: $c-text-weak;
    text-align: center;
  }
}

// ---- 我邀请来的人 ----
.list {
  margin-top: $space-4;
  padding: $space-4;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-lg;

  &__hd {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
  }

  &__title {
    font-size: $fs-h2;
    font-weight: bold;
    color: $c-text;
  }

  &__count {
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__rule {
    display: block;
    margin-top: $space-2;
    font-size: $fs-micro;
    line-height: 1.65;
    color: $c-text-weak;
  }

  &__empty {
    padding: $space-5 0 $space-3;
    text-align: center;
  }

  &__empty-t {
    display: block;
    font-size: $fs-body;
    color: $c-text;
  }

  &__empty-h {
    display: block;
    margin-top: $space-1;
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: $space-3 0;
  border-bottom: 1px dashed $c-border-strong;

  &:last-of-type {
    border-bottom: none;
  }

  &__main {
    flex: 1;
    min-width: 0;
  }

  &__name {
    display: block;
    font-size: $fs-body;
    color: $c-text;
  }

  &__time {
    display: block;
    margin-top: 4rpx;
    font-size: $fs-micro;
    color: $c-text-weak;
  }

  &__tag {
    flex: none;
    margin-left: $space-3;
    padding: 4rpx $space-2;
    font-size: $fs-micro;
    color: $c-text-weak;
    background: $c-bg;
    border-radius: $radius-sm;

    &.is-trainee {
      color: $c-gold-fg;
      background: rgba(110, 84, 53, 0.1);
    }

    &.is-formal {
      color: $c-ok-fg;
      background: rgba(91, 124, 58, 0.12);
    }
  }
}

.more {
  height: 72rpx;
  margin-top: $space-3;
  line-height: 72rpx;
  font-size: $fs-caption;
  color: $c-text;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-pill;

  &::after {
    border: none;
  }

  &--hover {
    opacity: 0.88;
  }
}
</style>

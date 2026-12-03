<template>
  <view class="page">
    <!-- ⭐ 版式基准 = prototype/index.html renderP5（v4.10.0）：
         状态渐变卡 → 出餐进度（6 步）→ 订单号（可复制）→ 套餐明细 → 取餐方式 → 动作 -->

    <ab-loading v-if="loading && !detail" text="正在加载订单" />

    <ab-empty-state
      v-else-if="!detail"
      text="找不到该订单"
      :hint="errorHint"
      illustration="search"
      action-text="返回订单列表"
      @action="goList"
    />

    <template v-else>
      <!-- 状态卡：正常流转用金棕渐变；异常态（取消 / 退款族）用灰渐变 -->
      <view class="status" :class="abnormal ? 'status--muted' : ''">
        <view class="status__left">
          <text class="status__label">订单状态</text>
          <text class="status__text">{{ detail.statusText }}</text>
        </view>
        <text class="abi abi-deco-34 status__icon">{{ I[abnormal ? 'x-circle' : 'package'] }}</text>
      </view>
      <text class="status__hint">{{ statusHint }}</text>

      <!-- 出餐进度（服务端 6 步状态机时间线） -->
      <view class="card">
        <view class="card__hd">
          <text class="card__title"
            ><text class="abi abi-16">{{ I.pin }}</text> 发货进度</text
          >
          <text class="card__sub">{{ doneCount }}/{{ detail.timeline.length }} 步</text>
        </view>
        <view class="timeline">
          <view
            v-for="(node, i) in detail.timeline"
            :key="node.node"
            class="tl"
            :class="{
              'is-done': node.done,
              'is-doing': dotState(node, i) === 'doing',
              'is-last': i === detail.timeline.length - 1,
            }"
          >
            <view class="tl__rail">
              <view class="tl__dot" :class="`is-${dotState(node, i)}`">
                <text v-if="node.done" class="abi abi-deco-28 tl__dot-ico">{{ I.check }}</text>
              </view>
              <view
                v-if="i !== detail.timeline.length - 1"
                class="tl__line"
                :class="{ 'is-done': node.done }"
              />
            </view>
            <view class="tl__body">
              <text class="tl__text">{{ node.text }}</text>
              <text class="tl__at">{{ node.at ? formatDateTime(node.at) : '—' }}</text>
            </view>
          </view>
          <view v-if="!detail.timeline.length" class="tl__empty">
            <text class="tl__empty-text">暂无可展示的进度节点</text>
          </view>
        </view>
      </view>

      <!-- 订单号 + 复制 -->
      <view class="card card--row">
        <view class="ono">
          <text class="ono__label">订单号</text>
          <text class="ono__value">{{ detail.orderNo }}</text>
        </view>
        <button class="mini-btn" hover-class="mini-btn--hover" @tap="copyOrderNo">
          <text class="abi abi-20">{{ I.copy }}</text> 复制
        </button>
      </view>

      <!-- 套餐明细 -->
      <view class="card">
        <view class="card__hd">
          <text class="card__title"
            ><text class="abi abi-16">{{ I.package }}</text> 组合明细</text
          >
          <text class="card__sub"
            >{{ formatMealDate(detail.mealDate) }} · × {{ detail.quantity }}</text
          >
        </view>
        <view v-for="dish in detail.items" :key="`${dish.slot}-${dish.name}`" class="dish">
          <text class="dish__slot">{{ SLOT_LABEL[dish.slot] || '菜品' }}</text>
          <text class="dish__name">{{ dish.name }}</text>
          <text class="dish__from">{{
            dish.supplierName ? `来自：${dish.supplierName}` : ''
          }}</text>
        </view>
        <view v-if="!detail.items.length" class="dish">
          <text class="dish__slot">组合</text>
          <text class="dish__name">搭配待公布</text>
          <text class="dish__from" />
        </view>

        <!-- x 盲盒（套餐内付费件）：下单即含的惊喜，下单时不定内容，送达后揭晓（2026-10-24 整改） -->
        <view v-if="detail.blindBoxPending" class="blind">
          <view class="blind__head">
            <text class="blind__tag">x 盲盒 · 下单即含</text>
            <text class="blind__state" :class="{ 'is-revealed': blindBoxRevealed }">{{
              blindBoxRevealed ? '已揭晓' : '待揭晓'
            }}</text>
          </view>
          <text class="blind__name">{{
            blindBoxRevealed ? detail.blindBoxName : '送达后揭晓惊喜内容'
          }}</text>
        </view>

        <!-- 金额：单价 → 份数 → 合计 →（余额抵扣）→ 实付 -->
        <view class="sum">
          <view class="sum__row">
            <text class="sum__label">单价 × 份数</text>
            <text class="sum__value">
              {{ fenToYuanText(detail.unitPriceFen) }} × {{ detail.quantity }}
            </text>
          </view>
          <view class="sum__row">
            <text class="sum__label">订单金额</text>
            <text class="sum__value">{{ fenToYuanText(detail.totalAmountFen) }}</text>
          </view>
          <view v-if="detail.balanceUsedFen > 0" class="sum__row">
            <text class="sum__label">余额抵扣</text>
            <text class="sum__value">−{{ fenToYuanText(detail.balanceUsedFen) }}</text>
          </view>
          <view class="sum__row sum__row--total">
            <text class="sum__label">实付</text>
            <text class="sum__total">{{ fenToYuanText(detail.payAmountFen) }}</text>
          </view>
        </view>

        <view v-if="detail.remark" class="remark">
          <text class="remark__text">备注：{{ detail.remark }}</text>
        </view>
      </view>

      <!-- 取餐方式 -->
      <view class="card">
        <text class="card__title"
          ><text class="abi abi-16">{{ I.pin }}</text> 配送方式</text
        >
        <text class="pickup__who">
          <text class="pickup__strong">{{ leaderName }}</text
          >（团长） · 统一派送
        </text>
        <!-- ⚠️ 时刻来自响应（`pickup.expectAt`，服务端按生效时间轴派生）—— 曾写死 `11:30`，
             改配置后会与系统行为不一致（PR-02 收口） -->
        <text class="pickup__when"
          >明日 {{ detail.pickup.expectAt }} 由团长统一派送，直接送到你的工位</text
        >
        <!-- 送达工位（2026-11-18）：下单必填、订单快照 —— 用户可在此自证「我填的是这个」，
             填错了当场能发现并联系团长改，不必等饭送错。 -->
        <text class="pickup__where"
          >送至 {{ detail.workstation || '未填工位'
          }}<text v-if="detail.recipientName"> · {{ detail.recipientName }} 收</text></text
        >
        <view class="pickup__acts">
          <button class="ghost-btn" hover-class="ghost-btn--hover" @tap="contactLeader">
            <text class="abi abi-20">{{ I.phone }}</text> 联系团长
          </button>
          <button class="ghost-btn" hover-class="ghost-btn--hover" @tap="goSupport">
            <text class="abi abi-20">{{ I.message }}</text> 平台客服
          </button>
        </view>
      </view>

      <!-- 订单信息（原型未单列，保留既有验收点：下单/支付时间） -->
      <view class="card">
        <view class="kv">
          <text class="kv__k">下单时间</text>
          <text class="kv__v">{{ formatDateTime(detail.createdAt) }}</text>
        </view>
        <view class="kv">
          <text class="kv__k">支付时间</text>
          <text class="kv__v">{{ formatDateTime(detail.paidAt) }}</text>
        </view>
      </view>

      <!-- 口味评价（P1-U2 · U20：送达后逐菜三键，一次定稿） -->
      <view v-if="detail.rating.canRate || detail.rating.rated" class="card">
        <view class="card__hd">
          <text class="card__title"
            ><text class="abi abi-16">{{ I.edit }}</text> 满意度评价</text
          >
          <text v-if="detail.rating.rated" class="card__sub">已提交 · 不可修改</text>
          <text v-else class="card__sub">满意吗？帮我们把清单越做越对</text>
        </view>

        <!-- 已评：只读回显（内容由服务端下发，端上不自存第二份） -->
        <template v-if="detail.rating.rated">
          <view v-for="it in ratedItems" :key="it.itemId" class="rated">
            <text class="rated__name">{{ it.name }}</text>
            <text class="rated__tag" :class="`rated__tag--${it.rating}`">{{
              ratingLabel(it.rating)
            }}</text>
            <text v-if="it.reason" class="rated__reason">{{ it.reason }}</text>
          </view>
        </template>

        <!-- 未评：逐菜三键 + 可选原因 -->
        <template v-else>
          <view v-for="dish in detail.items" :key="dish.itemId" class="rate">
            <view class="rate__row">
              <text class="rate__name">{{ dish.name }}</text>
              <view class="rate__opts">
                <button
                  v-for="lv in 3"
                  :key="lv"
                  class="rate__opt"
                  :class="{ 'is-on': ratingPick[dish.itemId] === lv }"
                  hover-class="rate__opt--hover"
                  @tap="pick(dish.itemId, lv)"
                >
                  {{ ratingLabel(lv) }}
                </button>
              </view>
            </view>
            <!-- 只在选了「不好」时展开原因输入（十秒评价优先，投诉才需要细节） -->
            <input
              v-if="ratingPick[dish.itemId] === 3"
              v-model="ratingReasons[dish.itemId]"
              class="rate__reason"
              type="text"
              maxlength="128"
              placeholder="可选：哪里不满意（帮我们改进）"
            />
          </view>
          <view class="rate__acts">
            <button
              class="btn-primary rate__submit"
              hover-class="btn-primary--hover"
              :disabled="!canSubmit"
              @tap="submitRating"
            >
              提交评价{{ pickedCount ? `（已选 ${pickedCount} 道）` : '' }}
            </button>
            <text class="rate__hint">没选的视为跳过；提交后不可修改</text>
          </view>
        </template>
      </view>

      <!-- 动作（统一排布：1 主 + 次并列 + 破坏性降为文字链） -->
      <view class="action-group">
        <template v-if="abnormal">
          <button class="action-primary" hover-class="action-primary--hover" @tap="goHome">
            看看今日组合 ›
          </button>
          <view class="action-row">
            <button class="action-ghost" hover-class="action-ghost--hover" @tap="goList">
              查看我的全部订单
            </button>
          </view>
        </template>
        <template v-else>
          <!-- ⭐ 2026-11-29 修：待支付时主按钮是「去支付」
               此前本页只有「返回首页 / 取消订单」，用户一旦离开支付结果页，
               整条链路上**再也找不到付款入口**，只能重新下单 —— 实测已产生废单
               （订单一直停在 pending_pay，用户以为漏付了）。
               取消订单仍保持红字置底：破坏性操作不该抢主位。 -->
          <button
            v-if="payable"
            class="action-primary"
            hover-class="action-primary--hover"
            :disabled="paying"
            @tap="goPay"
          >
            {{ paying ? '支付中…' : `去支付 ${fenToYuanText(detail.payAmountFen)}` }}
          </button>
          <button v-else class="action-primary" hover-class="action-primary--hover" @tap="goHome">
            返回首页
          </button>
          <view v-if="payable" class="action-row">
            <button class="action-ghost" hover-class="action-ghost--hover" @tap="goHome">
              返回首页
            </button>
          </view>
          <button
            v-if="cancellable"
            class="action-text action-text--danger"
            hover-class="action-text--hover"
            @tap="goCancel"
          >
            取消订单（截单前可自助）
          </button>
        </template>
      </view>
    </template>
  </view>
</template>

<script setup lang="ts">
/**
 * P5 · 订单详情（状态机时间线）
 *
 * ⭐ 版式基准 = prototype/index.html renderP5（v4.10.0）
 *
 * 验收要点（M1 标准 2 / 3）：
 *   · 状态文案**由服务端下发**（`statusText`，三视角映射唯一来源，端上不自造）
 *   · 截单前可自助取消；截单后引导联系团长（服务端 `40004` + `leaderContact`）
 *
 * ⚠️ 团长手机号在出参里**已脱敏**（§1.6），故「联系团长」**不做 `makePhoneCall`**
 *    （拨一个 `138****0001` 只会失败），改为提示走楼栋微信群 / 平台客服 ——
 *    这比渲染一个点了没反应的按钮诚实。
 */
import { computed, ref } from 'vue';
import { onLoad, onShow } from '@dcloudio/uni-app';
import { OrderStatus } from '@abox/shared-types';
import type { OrderDetailResult, OrderTimelineNode } from '@abox/shared-types';

import { fetchOrderDetail, submitOrderRating } from '@/api/order';
import { ApiError } from '@/api/request';
import { toastApiError, useRequest } from '@/composables/use-request';
import { useWechatPay } from '@/composables/use-wechat-pay';
import { SLOT_LABEL, fenToYuanText, formatDateTime, formatMealDate } from '@/utils/format';
import { buildUrl, navigateTo, pageQuery, switchTab } from '@/utils/router';
import { ABOX_ICON_CHARS as I } from '@abox/shared-utils';
import { RATING_LEVEL_LABELS } from '@abox/shared-types';

const { run, loading } = useRequest();

const detail = ref<OrderDetailResult | null>(null);
const errorHint = ref('请返回订单列表重试');
const orderNo = ref('');

/** 可自助取消：待支付 / 已支付（截单后由服务端拒绝并给 40004 + 团长联系方式） */
const cancellable = computed(() => {
  const s = detail.value?.status;
  return s === OrderStatus.PENDING_PAY || s === OrderStatus.PAID;
});

/**
 * 可继续支付：仅待支付。
 *
 * ⭐ 2026-11-29：本页此前**没有**任何支付入口（只有状态文案「30 分钟内完成支付」），
 *    用户离开支付结果页后再也付不了，只能重新下单 —— 实测已产生废单。
 *
 * ⚠️ 端上**不自己判超时**：30 分钟自动取消由服务端兜底。本地时钟与服务端不一致时，
 *    「端上以为还能付」比「点下去服务端报错」更难排查，故一律以服务端返回为准。
 */
const payable = computed(() => detail.value?.status === OrderStatus.PENDING_PAY);

const { pay, paying } = useWechatPay();

/** 继续支付：`pay()` 内部走「拉预支付 → 唤起收银台 → 轮询 U8」，回来按服务端状态重载 */
async function goPay(): Promise<void> {
  try {
    const res = await pay(orderNo.value);
    uni.showToast({
      title: res.paid ? '支付成功' : '支付未完成',
      icon: res.paid ? 'success' : 'none',
    });
    await load();
  } catch (e) {
    // 用户在收银台点「取消」是正常操作，不该弹成错误
    const msg = e instanceof Error ? e.message : '';
    if (/cancel/i.test(msg)) {
      uni.showToast({ title: '已取消支付', icon: 'none' });
    } else {
      toastApiError(e);
    }
  }
}

/**
 * 异常态 = 取消 / 退款族（原型用灰渐变卡片表示「这单不再往前走」）
 *
 * ⚠️ 用**状态机常量**判断而不是字符串字面量：新增状态时这里会跟着走类型检查。
 */
const abnormal = computed(() => {
  const s = detail.value?.status;
  return (
    s === OrderStatus.CANCELLED ||
    s === OrderStatus.REFUND_APPLYING ||
    s === OrderStatus.REFUNDING ||
    s === OrderStatus.REFUNDED
  );
});

const doneCount = computed(() => detail.value?.timeline.filter((n) => n.done).length ?? 0);

/**
 * x 盲盒是否已揭晓 —— **判据收口到服务端**
 *
 * ⚠️ 此前端上按 `status === DELIVERED || COMPLETED` 自己判一遍，那与服务端
 *    的「何时下发内容」是**两份判据**（本批正在治的病）。
 *    ⭐ 2026-10-27 起：服务端在送达前**根本不下发** `blindBoxName`，
 *    端上只需以「服务端给了没有」为准 —— 给了就是揭晓了。
 *
 * ⚠️ **不要**改回按状态判：那样又会与服务端各判一次，改一边漏一边。
 */
const blindBoxRevealed = computed(() => Boolean(detail.value?.blindBoxName));

/**
 * 时间线节点三态 —— 规格 §八「时间线 · 节点 15px 圆形」+ 清单 §七「已过 / 当前 / 未到」。
 *
 * ⚠️ 端上只实现**有数据支撑**的三态：契约 `OrderTimelineNode` 只有 `done: boolean`，
 *    **没有「异常」字段**；而规格 §八 承诺了「异常实心叉」。
 *    这是**规格与契约的口径不一致**（已登记），端上不凭空造数据
 *    ⇒ 异常态留待契约补字段后再实现。
 *
 * 「当前」的判据 = 第一个未完成节点（与 `doneCount` 同位，不另立第二份真源）。
 */
function dotState(node: OrderTimelineNode, i: number): 'done' | 'doing' | 'todo' {
  if (node.done) return 'done';
  return i === doneCount.value ? 'doing' : 'todo';
}

const leaderName = computed(
  () => detail.value?.pickup.leaderName || detail.value?.leaderContact?.name || '本楼团长',
);

/**
 * 送达时刻（`HH:mm`）—— **来自响应**，不在端上写死（PR-02 收口）
 *
 * 真源是服务端 `currentTimeline().arrival`（后台 `set_meal.delivery_arrival_time` 可改）。
 * 端上拿不到真源 ⇒ 只能由 `pickup.expectAt` 下发。原先这里与取餐卡各写死一个 `11:30`，
 * 改一次配置就会出现「取餐卡说 12:00、状态提示还说 11:30」。
 */
const arriveAt = computed(() => detail.value?.pickup?.expectAt ?? '');

const statusHint = computed(() => {
  switch (detail.value?.status) {
    case OrderStatus.PENDING_PAY:
      return '30 分钟内完成支付，超时订单自动取消';
    case OrderStatus.PAID:
      return '已锁定你的那份，截单前可自助取消';
    case OrderStatus.CUT_OFF:
    case OrderStatus.COOKED:
      return '已截单，如需退款请联系团长协助';
    case OrderStatus.DELIVERING:
      // ⚠️ 曾写死 `'配送途中，11:30 送达办公楼'`（PR-02 收口）—— 同上，改用响应值
      return arriveAt.value ? `配送途中，${arriveAt.value} 送达办公楼` : '配送途中，即将送达办公楼';
    case OrderStatus.DELIVERED:
      return '已送达，团长会送到你的工位';
    case OrderStatus.COMPLETED:
      return '订单已完成，感谢支持';
    case OrderStatus.CANCELLED:
      return '订单已取消，款项已按原路退回';
    case OrderStatus.REFUND_APPLYING:
    case OrderStatus.REFUNDING:
      return '退款处理中，请留意到账';
    case OrderStatus.REFUNDED:
      return '退款已到账';
    default:
      return '';
  }
});

async function load(): Promise<void> {
  if (!orderNo.value) return;
  try {
    detail.value = await run(() => fetchOrderDetail(orderNo.value));
  } catch (e) {
    if (detail.value === null && e instanceof ApiError) errorHint.value = e.message;
    toastApiError(e);
  }
}

/* ---------------- P1-U2 · 口味评价（U20 逐菜三键 · 一次定稿） ---------------- */

/** 档位文案来自共享契约（RATING_LEVEL_LABELS），端上不自建映射 */
function ratingLabel(lv: number): string {
  return RATING_LEVEL_LABELS[lv] ?? '—';
}

/** itemId → 档位（1/2/3）；未选不在对象里 */
const ratingPick = ref<Record<number, number>>({});
/** itemId → 「不好」的可选原因 */
const ratingReasons = ref<Record<number, string>>({});
const ratingSubmitting = ref(false);

/** 已评回显行：把服务端的 rating.items 与 items 的名字拼起来（名字仍以详情为准） */
const ratedItems = computed(() => {
  const d = detail.value;
  if (!d?.rating.rated) return [];
  const nameOf = new Map(d.items.map((x) => [x.itemId, x.name]));
  return d.rating.items.map((it) => ({
    itemId: it.itemId,
    name: nameOf.get(it.itemId) ?? `菜品#${it.itemId}`,
    rating: it.rating,
    reason: it.reason,
  }));
});

const pickedCount = computed(() => Object.keys(ratingPick.value).length);
const canSubmit = computed(() => pickedCount.value > 0 && !ratingSubmitting.value);

function pick(itemId: number, lv: number): void {
  // 再点一次同一档 = 取消选择（允许「误选后反悔」而不必提交跳过）
  if (ratingPick.value[itemId] === lv) delete ratingPick.value[itemId];
  else ratingPick.value[itemId] = lv;
}

async function submitRating(): Promise<void> {
  if (!canSubmit.value || !detail.value) return;
  ratingSubmitting.value = true;
  // TS 的 null 收窄**不进闭包**（`detail.value` 在箭头函数里会回到 `| null`），
  // 故在闭包外先把订单号取好。
  const targetOrderNo = detail.value.orderNo;
  try {
    const items = Object.entries(ratingPick.value).map(([itemId, rating]) => ({
      itemId: Number(itemId),
      rating,
      ...(rating === 3 && ratingReasons.value[Number(itemId)]?.trim()
        ? { reason: ratingReasons.value[Number(itemId)].trim() }
        : {}),
    }));
    // 会话裁决者：写操作走 `run()` ⇒ token 过期时透明重登后重试一次。
    // 重试安全：首次 401 时服务端**根本没有落到写路径**，不存在重复评价；
    // 「已评过」由服务端口径 `30021` 判定，catch 里再拉一次详情对齐 UI。
    await run(() => submitOrderRating(targetOrderNo, items));
    uni.showToast({ title: '评价已提交，感谢反馈', icon: 'none' });
    // 重拉详情：canRate → rated 的状态切换由服务端口径驱动，端上不本地造终态
    await load();
  } catch (e) {
    toastApiError(e);
    // 30021（已评过）等服务端口径：重拉一次让 UI 与事实对齐
    if (e instanceof ApiError) await load();
  } finally {
    ratingSubmitting.value = false;
  }
}

function copyOrderNo(): void {
  const no = detail.value?.orderNo;
  if (!no) return;
  uni.setClipboardData({
    data: no,
    success: () => uni.showToast({ title: '订单号已复制', icon: 'none' }),
    fail: () => uni.showToast({ title: '复制失败，请手动长按订单号复制', icon: 'none' }),
  });
}

/** ⚠️ 手机号已脱敏 → 不拨号，引导走微信群（原型示例里的「已拨打」在本期做不到） */
function contactLeader(): void {
  uni.showToast({
    title: `请在楼栋微信群 @${leaderName.value}，或联系平台客服`,
    icon: 'none',
    duration: 2600,
  });
}

/**
 * 「联系客服」→ 带上本单号进客服页
 *
 * ⭐ 带 `orderNo` 的价值在客服侧：微信客服会自动发一张**订单卡片**给同事，
 *    点开直达本单详情，省掉「你是哪位、订单号多少」两轮往返。
 *    客服页在 `csMode=none` 时同样能展示「当前订单 …」，用户复制微信号时顺手带上。
 */
function goSupport(): void {
  navigateTo(buildUrl('/pages/support/contact', { orderNo: orderNo.value }));
}

function goCancel(): void {
  navigateTo(buildUrl('/pages/order-cancel/order-cancel', { orderNo: orderNo.value }));
}

function goList(): void {
  switchTab('/pages/order-list/order-list');
}

function goHome(): void {
  switchTab('/pages/index/index');
}

onLoad((options) => {
  orderNo.value = pageQuery(options as Record<string, unknown>, 'orderNo');
  void load();
});

// 从取消页返回时需要刷新状态
onShow(() => {
  if (detail.value) void load();
});
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: $space-3 $space-4 $space-5;
  box-sizing: border-box;
}

// ---- 状态渐变卡 ----
.status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: $space-4;
  background: linear-gradient(135deg, $c-gold, $c-gold-deep);
  border-radius: 28rpx;
  color: #ffffff;
  box-shadow: 0 8rpx 24rpx rgba(184, 137, 47, 0.22);

  &--muted {
    background: linear-gradient(135deg, $c-text-disabled, $c-text-weak);
    box-shadow: none;
  }

  &__left {
    display: flex;
    flex-direction: column;
  }

  &__label {
    font-size: $fs-caption;
    opacity: 0.9;
  }

  &__text {
    margin-top: $space-1;
    font-size: $fs-h1;
    font-weight: bold;
  }

  &__icon {
    line-height: 1;
  }

  &__hint {
    display: block;
    margin: $space-2 $space-1 0;
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-text-weak;
  }
}

// ---- 卡片 ----
.card {
  margin-top: $space-3;
  padding: $space-4;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  box-shadow: 0 2rpx 8rpx rgba(110, 84, 53, 0.06);

  &--row {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  &__hd {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin-bottom: $space-2;
  }

  &__title {
    font-size: $fs-h2;
    font-weight: bold;
    color: $c-text;
  }

  &__sub {
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}

// ---- 时间线 ----
.timeline {
  padding-top: $space-1;
}

.tl {
  display: flex;
  min-height: 76rpx;

  &__rail {
    position: relative;
    flex: none;
    width: 44rpx;
  }

  // 节点 15px 圆形（规格 §八）。三态：已完成实心勾 / 当前空心 / 未到弱化点。
  &__dot {
    display: flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    // 15px 圆形（30rpx）· 守规格 §八原值。勾走**装饰档** `abi-deco-28`（14px）——
    // 与 `avatar__icon` / `level__icon` / `grid__icon` 同族约定：**圆/徽标容器内的字形走装饰档**。
    // （早先按功能档 16px(32rpx) 会撑破 30rpx 圆点；走装饰档后圆点无需变形。）
    width: 30rpx;
    height: 30rpx;
    margin-top: 4rpx;
    border-radius: 50%;
    // 「未到」= 弱化装饰态：信息由文字承担 ⇒ WCAG 1.4.11 装饰豁免（见 s6-contrast.py）
    background: $c-mut-bd;

    // 已完成：实心 + 勾
    &.is-done {
      background: $c-gold-deep;
    }

    // 当前进行中：空心描边
    &.is-doing {
      background: transparent;
      border: 3rpx solid $c-gold-deep;
    }
  }

  &__dot-ico {
    font-family: $font-family-base;
    line-height: 1;
    color: $c-surface;
  }

  &__line {
    position: absolute;
    // top = 圆点高 30 + 上边距 4 + 间隙 4；left = 圆点中心 15 − 线宽 2/2
    top: 38rpx;
    bottom: 0;
    left: 14rpx;
    width: 2rpx;
    background: $c-mut-bd;

    // 已过段落的连线随之加深，与「已过」文字同层
    &.is-done {
      background: $c-gold-deep;
    }
  }

  &__body {
    flex: 1;
    padding-bottom: $space-3;
  }

  &__text {
    display: block;
    font-size: $fs-body;
    color: $c-text-weak;
  }

  &__at {
    display: block;
    margin-top: 2rpx;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &.is-done .tl__text {
    font-weight: bold;
    color: $c-text;
  }

  // 「当前」节点文字同样用主文字色（节点色与文字色分离：节点归节点，文字归文字）
  &.is-doing .tl__text {
    color: $c-text;
  }

  &.is-last .tl__body {
    padding-bottom: 0;
  }

  &__empty {
    padding: $space-3 0;
    text-align: center;
  }

  &__empty-text {
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}

// ---- 订单号 ----
.ono {
  display: flex;
  flex-direction: column;

  &__label {
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__value {
    margin-top: 2rpx;
    font-family: monospace;
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }
}

.mini-btn {
  flex: none;
  height: 56rpx;
  padding: 0 $space-3;
  line-height: 56rpx;
  color: $c-text;
  font-size: $fs-caption;
  background: $c-surface-3;
  border: 1px solid $c-border;
  border-radius: $radius-pill;

  &::after {
    border: none;
  }

  &--hover {
    opacity: 0.85;
  }
}

// ---- 套餐明细 ----
.dish {
  display: flex;
  align-items: baseline;
  padding: $space-3 0;
  border-bottom: 1px dashed $c-border-strong;

  &__slot {
    flex: none;
    width: 72rpx;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__name {
    flex: 1;
    font-size: $fs-body;
    color: $c-text;
  }

  &__from {
    flex: none;
    margin-left: $space-2;
    font-size: $fs-caption;
    color: $c-gold-fg;
  }
}

// ---- x 盲盒（套餐内付费件 · 下单即含惊喜） ----
.blind {
  margin-top: $space-3;
  padding: $space-3;
  background: $c-surface-2;
  border: 1px dashed $c-gold;
  border-radius: $radius-lg;

  &__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  &__tag {
    font-size: $fs-caption;
    font-weight: bold;
    color: $c-gold-fg;
  }

  &__state {
    font-size: $fs-caption;
    color: $c-text-weak;

    // ⚠️ 文字色用「前景档」`$c-ok-fg`（已按米色底做过对比度校准），
    //    不要用状态原色 `$c-success` —— 那是填充/描边色，作文字会掉对比度。
    &.is-revealed {
      color: $c-ok-fg;
    }
  }

  &__name {
    display: block;
    margin-top: $space-1;
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }
}

// ---- 金额 ----
.sum {
  margin-top: $space-3;

  &__row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    padding: $space-1 0;

    &--total {
      margin-top: $space-2;
      padding-top: $space-3;
      border-top: 1px solid $c-border;
    }
  }

  &__label {
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__value {
    font-size: $fs-caption;
    color: $c-text;
  }

  &__total {
    font-size: 40rpx;
    font-weight: bold;
    color: $c-gold-fg;
  }
}

.remark {
  margin-top: $space-3;
  padding: $space-2 $space-3;
  background: $c-surface-3;
  border-radius: $radius-sm;

  &__text {
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-text-weak;
  }
}

// ---- 取餐方式 ----
.pickup {
  &__who {
    display: block;
    margin-top: $space-2;
    font-size: $fs-body;
    color: $c-text;
  }

  &__strong {
    font-weight: bold;
  }

  &__when {
    display: block;
    margin-top: $space-1;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__acts {
    display: flex;
    gap: $space-3;
    margin-top: $space-3;
  }
}

.ghost-btn {
  flex: 1;
  height: 68rpx;
  line-height: 68rpx;
  color: $c-text;
  font-size: $fs-caption;
  background: $c-surface-3;
  border: 1px solid $c-border;
  border-radius: $radius-pill;

  &::after {
    border: none;
  }

  &--hover {
    opacity: 0.85;
  }
}

// ---- 键值行 ----
.kv {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  padding: $space-2 0;

  &__k {
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__v {
    font-size: $fs-caption;
    color: $c-text;
  }
}

// ---- 动作 / 按钮 ----
// 排布与按钮样式统一走全局 .action-*（styles/common.scss · 2026-11-25）；
// 这里只保留「提交评价」用的实心主按钮。
.btn-primary {
  height: 88rpx;
  line-height: 88rpx;
  color: $c-bg;
  font-size: $fs-h2;
  font-weight: bold;
  letter-spacing: 2rpx;
  background: linear-gradient(135deg, $c-text 0%, $c-gold-deep 100%);
  border: none;
  border-radius: $radius-pill;

  &::after {
    border: none;
  }

  &--hover {
    filter: brightness(1.08);
  }
}

// ---- 口味评价（P1-U2 · U20） ----
.rate {
  margin-top: $space-3;

  &__row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: $space-2;
  }

  &__name {
    flex: 1;
    font-size: $fs-body;
    color: $c-text;
  }

  &__opts {
    display: flex;
    gap: $space-1;
  }

  &__opt {
    // 与 button 默认样式解耦：小胶囊三键
    height: 56rpx;
    line-height: 56rpx;
    padding: 0 $space-3;
    margin: 0;
    font-size: $fs-caption;
    color: $c-text-weak;
    background: $c-surface-3;
    border: 1px solid $c-border;
    border-radius: $radius-pill;

    &::after {
      border: none;
    }

    &--hover {
      opacity: 0.8;
    }

    &.is-on {
      color: #ffffff;
      background: $c-gold-deep;
      border-color: $c-gold-deep;
    }
  }

  &__reason {
    margin-top: $space-2;
    height: 72rpx;
    padding: 0 $space-2;
    font-size: $fs-caption;
    color: $c-text;
    background: $c-surface-3;
    border: 1px solid $c-border;
    border-radius: $radius-sm;
  }

  &__acts {
    margin-top: $space-4;
    display: flex;
    flex-direction: column;
    gap: $space-2;
  }

  &__submit {
    &[disabled] {
      opacity: 0.5;
      color: #ffffff;
    }
  }

  &__hint {
    font-size: $fs-caption;
    color: $c-text-weak;
    text-align: center;
  }
}

// 已评回显（只读）
.rated {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  margin-top: $space-2;
  flex-wrap: wrap;

  &__name {
    font-size: $fs-body;
    color: $c-text;
  }

  &__tag {
    padding: 2rpx $space-2;
    font-size: $fs-caption;
    border-radius: $radius-sm;

    // 状态原色只用于色块底，文字用白（设计替换纪律：等级/状态色不当文字色）
    &--1 {
      color: #ffffff;
      background: $c-success;
    }

    &--2 {
      color: #ffffff;
      background: $c-info;
    }

    &--3 {
      color: #ffffff;
      background: $c-warning;
    }
  }

  &__reason {
    flex-basis: 100%;
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}
</style>

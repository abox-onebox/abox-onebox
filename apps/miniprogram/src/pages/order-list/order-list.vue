<template>
  <view class="page">
    <!-- ⭐ 版式基准 = prototype/index.html renderP6（v4.10.0）：
         分段筛选条（带计数）→ 订单卡（日期 + 状态胶囊 / 商品摘要 / 金额）→ 空态 -->

    <!-- 分段筛选条 -->
    <view class="seg">
      <view
        v-for="tab in tabs"
        :key="tab.value"
        class="seg__item"
        :class="{ 'is-active': tab.value === activeStatus }"
        hover-class="seg__item--hover"
        @tap="switchStatus(tab.value)"
      >
        <text class="seg__label">{{ tab.label }}</text>
        <text v-if="countOf(tab.value) !== null" class="seg__count">{{ countOf(tab.value) }}</text>
      </view>
    </view>

    <ab-loading v-if="loading && !list.length" text="正在加载订单" />

    <ab-empty-state
      v-else-if="!list.length"
      :text="loadError ? '加载失败' : activeStatus ? '暂无相关订单' : '还没有订单'"
      :hint="
        loadError
          ? '网络好像开了小差，请重试'
          : activeStatus
            ? '换个筛选看看'
            : '回到首页挑一份今日组合吧'
      "
      illustration="receipt"
      :action-text="loadError ? '重新加载' : activeStatus ? '看全部订单' : '去首页'"
      @action="loadError ? reload() : onEmptyAction()"
    />

    <template v-else>
      <view class="list">
        <view
          v-for="item in list"
          :key="item.orderNo"
          class="order"
          hover-class="order--hover"
          @tap="goDetail(item.orderNo)"
        >
          <view class="order__hd">
            <text class="order__date">{{ formatMealDate(item.mealDate) }}</text>
            <text class="order__pill" :class="pillClass(item.status)">{{ item.statusText }}</text>
          </view>

          <view class="order__bd">
            <text class="order__dish">{{ item.mainItemName || '本日精选' }}</text>
            <text class="order__qty">共 {{ item.quantity }} 份</text>
          </view>

          <view class="order__ft">
            <text class="order__no">{{ item.orderNo }}</text>
            <text class="order__amount">{{ fenToYuanText(item.totalAmountFen) }}</text>
          </view>

          <!-- 待支付单的直接续付入口（2026-11-30 补）：
               此前只有详情页有「去支付」，从列表要「点卡片 → 再点按钮」两步，
               实测被反馈成「找不到重新支付入口」。这里复用同一套 pay()，
               不另写一份支付流程。.stop 阻止冒泡，否则会同时打开详情页。 -->
          <view v-if="item.status === OrderStatus.PENDING_PAY" class="action-row order__act">
            <button
              class="action-ghost"
              hover-class="action-ghost--hover"
              :disabled="payingNo === item.orderNo"
              @tap.stop="payNow(item.orderNo)"
            >
              {{ payingNo === item.orderNo ? '正在拉起支付…' : '去支付' }}
            </button>
          </view>
        </view>
      </view>

      <view class="more">
        <text v-if="hasMore" class="more__btn" @tap="loadMore">
          {{ loading ? '加载中…' : '加载更多' }}
        </text>
        <text v-else class="more__end">没有更多了</text>
      </view>
    </template>

    <ab-bottom-bar active="orders" />
  </view>
</template>

<script setup lang="ts">
/**
 * P6 · 订单列表
 *
 * ⭐ 版式基准 = prototype/index.html renderP6（v4.10.0）
 *
 * 分页走 §1.3 统一结构（`hasMore` 由服务端给，端上不自行推算）。
 * 状态文案一律取服务端 `statusText`（三视角映射唯一来源）。
 *
 * ## 筛选档位的取舍
 *
 * 原型是 4 档（全部 / 待出餐 / 已完成 / 已取消）。本页**沿用 4 档**，
 * 但**待支付订单仍然能在「全部」里看到** —— 它是 30 分钟自动取消的过渡态
 * （T3），单列一个筛选档的收益低于它占掉的横向空间。
 *
 * ## 计数怎么来的
 *
 * 原型里的计数是写死的假数字。真实计数 = 各档 `GET /orders` 的 `total`
 * （`pageSize:1` 只取总数，不取数据）。四个并发小请求，且**失败不报错**：
 * 计数是装饰性的，为了它弹四个 toast 才是真的打扰（列表本身照常可用）。
 */
import { ref } from 'vue';
import { onPullDownRefresh, onShow } from '@dcloudio/uni-app';
import { OrderStatus } from '@abox/shared-types';
import type { OrderListItem } from '@abox/shared-types';

import { fetchOrders } from '@/api/order';
import { toastApiError, useRequest } from '@/composables/use-request';
import { useWechatPay } from '@/composables/use-wechat-pay';
import { fenToYuanText, formatMealDate } from '@/utils/format';
import { PAGE_SIZE } from '@/constants';
import { buildUrl, navigateTo, switchTab } from '@/utils/router';

interface Tab {
  label: string;
  value: string;
}

const tabs: Tab[] = [
  { label: '全部', value: '' },
  { label: '待发货', value: OrderStatus.PAID },
  { label: '已完成', value: OrderStatus.COMPLETED },
  { label: '已取消', value: OrderStatus.CANCELLED },
];

const { run, loading } = useRequest();
const { pay } = useWechatPay();
/** 正在续付哪一单（`''` = 没在付）。逐单记录 —— 否则点一单会让全部待支付单都置灰 */
const payingNo = ref('');

const list = ref<OrderListItem[]>([]);
/** 加载失败标志：区分「加载失败」与「真空」，避免失败被误显示成"还没有订单" */
const loadError = ref(false);
const activeStatus = ref('');
const page = ref(1);
const hasMore = ref(false);
/** 各档计数；`null` = 取数失败 → 页面上就不显示数字（而不是显示 0） */
const counts = ref<Record<string, number | null>>({});

function countOf(value: string): number | null {
  return counts.value[value] ?? null;
}

async function fetchPage(target: number): Promise<void> {
  const res = await run(() =>
    fetchOrders({
      status: activeStatus.value || undefined,
      page: target,
      pageSize: PAGE_SIZE,
    }),
  );
  list.value = target === 1 ? res.list : [...list.value, ...res.list];
  page.value = res.page;
  hasMore.value = res.hasMore;
}

/**
 * 四个档位的 total（失败即 `null`，**不弹错**）
 *
 * ⚠️ 为什么这里必须带 `keepAuthState: true`（`P1-16`）：
 *    这 4 个请求是**旁路装饰数据**，却与主请求并发共用同一个 JWT。token 恰好过期时，
 *    主请求走 `useRequest` 的「重登 → 重试」，而这 4 个请求拿着**同一个旧 token**
 *    回来也是 `10002` ⇒ 请求层无条件 `clearAuthStorage()`，把重登刚写进去的**新 token 又删掉**
 *    ——晚一个 tick 就清一次，登录态被副请求清掉。
 *    标记 `keepAuthState` 让它们**只失败（计数显示空）**、不出手裁决 session，
 *    把「是否需要重新登录」这件事留给走 `run()` 的主路径。
 *    ⚠️ 反过来也成立：**主路径不要标它**，否则真正的 token 失效没人清态。
 */
async function loadCounts(): Promise<void> {
  const entries = await Promise.all(
    tabs.map(async (tab): Promise<[string, number | null]> => {
      try {
        const res = await fetchOrders(
          {
            status: tab.value || undefined,
            page: 1,
            pageSize: 1,
          },
          { keepAuthState: true },
        );
        return [tab.value, res.total];
      } catch {
        return [tab.value, null];
      }
    }),
  );
  counts.value = Object.fromEntries(entries);
}

async function reload(): Promise<void> {
  try {
    await fetchPage(1);
    loadError.value = false;
  } catch (e) {
    loadError.value = true;
    toastApiError(e);
  }
}

async function loadMore(): Promise<void> {
  if (loading.value || !hasMore.value) return;
  try {
    await fetchPage(page.value + 1);
  } catch (e) {
    toastApiError(e);
  }
}

function switchStatus(value: string): void {
  if (value === activeStatus.value) return;
  activeStatus.value = value;
  list.value = [];
  loadError.value = false;
  void reload();
}

function onEmptyAction(): void {
  if (activeStatus.value) switchStatus('');
  else switchTab('/pages/index/index');
}

/**
 * 状态胶囊配色（原型 `.status-pill` 三档）
 * ⚠️ 只做**视觉分组**，不参与任何业务判断 —— 判断一律看 `status` 原值。
 */
function pillClass(status: string): string {
  if (status === OrderStatus.CANCELLED) return 'is-cancelled';
  if (status === OrderStatus.COMPLETED) return 'is-completed';
  return 'is-pending';
}

function goDetail(orderNo: string): void {
  navigateTo(buildUrl('/pages/order-detail/order-detail', { orderNo }));
}

/**
 * 列表内续付（2026-11-30 补）
 *
 * 与详情页 `goPay` 同一套 `pay()`：拉预支付 → 唤起收银台 → 轮询 U8 入账。
 * **不新写支付流程** —— 两份实现迟早漂移，且支付是最贵的那类漂移。
 *
 * 取消收银台是正常操作（不是错误），单独给一句提示；
 * 其余失败交给 `toastApiError` 统一翻译。
 * 不论成败都重载列表与计数：服务端可能已把单推进到已支付 / 已取消，
 * 端上不自己猜状态（与详情页同口径）。
 */
async function payNow(orderNo: string): Promise<void> {
  if (payingNo.value) return;
  payingNo.value = orderNo;
  try {
    const res = await pay(orderNo);
    uni.showToast({
      title: res.paid ? '支付成功' : '支付未完成',
      icon: res.paid ? 'success' : 'none',
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (/cancel/i.test(msg)) {
      uni.showToast({ title: '已取消支付', icon: 'none' });
    } else {
      toastApiError(e);
    }
  } finally {
    payingNo.value = '';
    await reload();
    void loadCounts();
  }
}

onPullDownRefresh(async () => {
  await Promise.all([reload(), loadCounts()]);
  uni.stopPullDownRefresh();
});

onShow(() => {
  void reload();
  void loadCounts();
});
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: 0 $space-4 200rpx;
  box-sizing: border-box;
}

// ---- 分段筛选条 ----
.seg {
  display: flex;
  gap: 4rpx;
  margin: $space-3 0;
  padding: 4rpx;
  background: $c-surface-3;
  border: 1px solid $c-border;
  border-radius: 14rpx;

  &__item {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: $space-2 0;
    border-radius: 10rpx;

    &.is-active {
      background: $c-gold;
    }

    &--hover {
      opacity: 0.88;
    }
  }

  &__label {
    font-size: $fs-caption;
    color: $c-text;
  }

  &__count {
    margin-left: 4rpx;
    font-size: 20rpx;
    color: $c-text-weak;
  }

  &__item.is-active &__label {
    font-weight: bold;
    color: #ffffff;
  }

  &__item.is-active &__count {
    color: rgba(255, 255, 255, 0.85);
  }
}

// ---- 订单卡 ----
.list {
  padding-top: $space-1;
}

.order {
  margin-bottom: $space-3;
  padding: $space-4;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  box-shadow: 0 2rpx 8rpx rgba(110, 84, 53, 0.06);

  &--hover {
    opacity: 0.9;
  }

  &__hd {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  &__date {
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }

  &__pill {
    padding: 2rpx $space-2;
    font-size: 20rpx;
    border-radius: $radius-sm;

    &.is-pending {
      color: $c-gold-fg;
      background: rgba(201, 168, 118, 0.2);
    }

    &.is-completed {
      color: $c-ok-fg;
      background: rgba(91, 124, 58, 0.14);
    }

    &.is-cancelled {
      color: $c-text-weak;
      background: rgba(154, 139, 114, 0.16);
    }
  }

  &__bd {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    padding: $space-3 0;
  }

  &__dish {
    flex: 1;
    overflow: hidden;
    font-size: $fs-caption;
    color: $c-text-weak;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  &__qty {
    flex: none;
    margin-left: $space-2;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__ft {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    padding-top: $space-3;
    border-top: 1px dashed $c-border-strong;
  }

  &__no {
    font-size: 20rpx;
    color: $c-text-weak;
  }

  &__amount {
    font-size: $fs-h2;
    font-weight: bold;
    color: $c-text;
  }

  // 续付按钮独占一行：与上方虚线金额行隔开，避免看成「金额的一部分」
  &__act {
    margin-top: $space-3;
  }
}

.more {
  padding: $space-4 0;
  text-align: center;

  &__btn {
    font-size: $fs-caption;
    color: $c-gold-fg;
  }

  &__end {
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}
</style>

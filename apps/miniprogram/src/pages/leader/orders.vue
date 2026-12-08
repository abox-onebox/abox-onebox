<template>
  <view class="page">
    <!-- ⭐ 版式基准 = prototype/index.html renderP13（v4.10.0）：
         金棕汇总卡（三指标 + 异常醒目入口）→ 成员订单行式列表 → 点击发起退款 -->

    <!-- ① 汇总卡（⭐ 2026-12-03 起**跟随所选交付日**，此前恒显示今天） -->
    <view class="hero">
      <view class="hero__hd">
        <text class="hero__hd-title">{{ heroTitle }}</text>
        <text class="hero__hd-sub">{{ formatMealDate(mealDate) }}</text>
      </view>

      <view class="hero__stats">
        <view v-for="s in heroStats" :key="s.unit" class="hero__stat">
          <text class="hero__value">{{ s.value }}</text>
          <text class="hero__unit">{{ s.unit }}</text>
        </view>
      </view>

      <text class="hero__foot">{{ summaryFoot }}</text>

      <!-- 异常订单醒目入口（原型：红底框，嵌在汇总卡内） -->
      <view
        v-if="abnormalCount > 0"
        class="hero__alert"
        hover-class="hero__alert--hover"
        @tap="goAbnormal"
      >
        <text class="abi abi-24 hero__alert-icon">{{ I['warn-tri'] }}</text>
        <view class="hero__alert-body">
          <text class="hero__alert-title">异常订单（待你处理）</text>
          <text class="hero__alert-sub">
            {{ abnormalCount }} 单待支付 · 共 {{ abnormalQuantity }} 份
          </text>
        </view>
        <text class="hero__alert-arrow"
          ><text class="abi abi-16">{{ I.chev }}</text></text
        >
      </view>
    </view>

    <!-- 交付日切换（⭐ 2026-11-29 语义 · 2026-12-03 改版式）
         用户「今天下单」买的是「明天送达」的餐。此前本页固定查今天，
         于是新进来的单永远不在这页出现 —— 团长以为没单，实际是看错了日子。

         ⭐ 版式：**整宽两等分的日卡**，不是胶囊。理由有三条：
         ① 日期决定整页数据（换一个日期 = 换一批单），状态只是在当前这天里再筛，
            两者本来不同级；此前都做成描边胶囊，六枚状态还横向溢出，眼睛分不出主次。
         ② 切换前就要能看到两天的单量 —— 此前必须先点开才知道那天有没有单，
            团长常先看到空列表再意识到点错了日子。单量取 L1 `workbench`
            （`today.orderCount` / `tomorrow.orderedOrders`），**零额外请求**。
         ③ 原来的 `.datebar` 自己又加了一遍左右内边距（`.page` 已有一份），
            导致这一条比下面的卡片左右各窄 40rpx —— 顺手修掉。 -->
    <view class="daycard">
      <view
        v-for="d in dayTabs"
        :key="d.offset"
        class="daycard__seg"
        :class="{ 'is-active': dayOffset === d.offset }"
        @tap="switchDay(d.offset)"
      >
        <view class="daycard__top">
          <text class="daycard__label">{{ d.label }}</text>
          <text class="daycard__date">{{ formatMealDateShort(d.date) }}</text>
        </view>
        <text class="daycard__count">{{ d.count }}</text>
      </view>
    </view>

    <!-- 状态筛选：**下划线标签**（不是胶囊）。胶囊是「多选标签」的语汇，
         用来表达二级筛选会跟上面的日卡抢分量。 -->
    <view class="filters">
      <scroll-view class="filters__tabs" scroll-x :show-scrollbar="false">
        <view class="filters__inner">
          <view
            v-for="tab in tabs"
            :key="tab.value"
            class="filters__tab"
            :class="{ 'is-active': tab.value === activeStatus }"
            @tap="switchStatus(tab.value)"
          >
            <text class="filters__tab-label">{{ tab.label }}</text>
          </view>
        </view>
      </scroll-view>

      <view class="filters__search" hover-class="filters__search--hover" @tap="openSearch">
        <text class="abi abi-16 filters__search-icon">{{ I.search }}</text>
      </view>
    </view>

    <!-- 搜索：点图标才展开，不再常驻占一行 -->
    <view v-if="searchOpen" class="searchrow">
      <input
        v-model="keyword"
        class="searchrow__input"
        type="text"
        placeholder="搜索订单号"
        placeholder-class="searchrow__ph"
        confirm-type="search"
        :focus="searchOpen"
        @confirm="applySearch"
      />
      <text class="searchrow__btn" @tap="applySearch">搜索</text>
      <text class="searchrow__cancel" @tap="closeSearch">取消</text>
    </view>

    <!-- ② 成员订单 -->
    <view class="card">
      <view class="card__hd">
        <text class="card__title"
          ><text class="abi abi-16">{{ I.list }}</text> 成员订单（脱敏信息）</text
        >
        <text class="card__count">{{ formatMealDate(mealDate) }} · 共 {{ total }} 单</text>
      </view>

      <ab-loading v-if="loading && !list.length" text="正在加载订单" />

      <ab-empty-state
        v-else-if="!list.length"
        text="本日暂无订单"
        hint="换个筛选条件，或检查是否已到开团时间"
        illustration="receipt"
      />

      <template v-else>
        <view
          v-for="item in list"
          :key="item.orderNo"
          class="row"
          hover-class="row--hover"
          @tap="goRefund(item.orderNo)"
        >
          <view class="row__left">
            <text class="row__name">
              {{ displayOr(item.recipientName, displayOr(item.userName, '匿名用户')) }}
            </text>
            <text class="row__sub">
              {{ displayOr(item.workstation, '未留工位') }} · {{ item.quantity }} 份
            </text>
            <text class="row__sub">
              {{ displayOr(item.phoneMasked, '未留手机号') }}
            </text>
            <text v-if="item.remark" class="row__remark">备注：{{ item.remark }}</text>
          </view>

          <view class="row__right">
            <text class="row__amount">{{ fenToYuanText(item.totalAmountFen) }}</text>
            <ab-status-badge :text="item.statusText" :status="item.status" />
            <!-- ⚠️ 必须 `@tap.stop`（编译成 catchtap）：整行绑的是 goRefund，
                 不拦住的话点「确认交付」会同时跳去代退页 -->
            <button
              v-if="item.canConfirm"
              class="row__confirm"
              hover-class="row__confirm--hover"
              @tap.stop="doConfirm(item)"
            >
              确认交付
            </button>
          </view>
        </view>

        <view class="more">
          <text v-if="hasMore" class="more__btn" @tap="loadMore">
            {{ loading ? '加载中…' : '加载更多' }}
          </text>
          <text v-else class="more__end">没有更多了</text>
        </view>
      </template>
    </view>

    <text class="hint"
      ><text class="abi abi-16">{{ I.info }}</text>
      点击任意成员可查看订单详情并发起代退申请（截单后用户不可自助退款）</text
    >

    <!--
      导出（⚠️ 原型此页标注「去导出」，实装**保留**）：
      L5 是含完整手机号的合规导出（服务端写 ab_operation_log 留痕），
      对账 / 配送交接要用；删掉等于功能回退，故仅作视觉弱化，不移除。
    -->
    <view class="footer">
      <button class="footer__btn" hover-class="footer__btn--hover" @tap="doExport">导出明细</button>
      <text class="footer__hint">导出含完整手机号，仅用于对账 / 配送，请勿外传</text>
    </view>
  </view>
</template>

<script setup lang="ts">
/**
 * P13 · 订单明细（本办公楼 · 团长视角）
 *
 * ⭐ 版式基准 = prototype/index.html renderP13（v4.10.0）
 *
 * 数据来源：
 *   · L4 `GET /leader/orders`          —— 成员订单列表（手机号**已脱敏**）
 *   · L6 `/leader/orders/abnormal`     —— 待支付催促（异常入口）
 *   · L1 `GET /leader/workbench`       —— 汇总卡三指标（L4 只回 `total` 单数，无份数/金额）
 *   · L5 `/leader/orders/export`       —— 导出（含完整手机号 + 服务端留痕）
 *
 * ⚠️ 脱敏纪律（§1.6）：本页所有手机号一律取服务端 `phoneMasked`，端上**不还原**明文；
 *    唯一能拿到完整号的是「导出」（L5），服务端会写 `ab_operation_log`，端上不落盘留存。
 * ⚠️ 汇总卡三指标取 **L1 今日战报**而非端上累加列表 —— 列表是分页的（一页 20 条），
 *    端上累加只能得到「当前页合计」，用户会拿它跟本楼总份数对不上。
 * ⚠️ 点击订单行 → P14 代退：截单后退款**用户不可自助**（C6），团长是唯一发起人。
 */
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { useShareHome } from '@/composables/use-share-home';
import { OrderStatus } from '@abox/shared-types';

import { fetchWorkbench } from '@/api/leader';
import {
  confirmPickup,
  exportLeaderOrders,
  fetchLeaderAbnormal,
  fetchLeaderOrders,
} from '@/api/leader-order';
import type { LeaderOrderItem } from '@/api/leader-order';
import { toastApiError, useRequest } from '@/composables/use-request';
import { PAGE_SIZE } from '@/constants';
import {
  displayOr,
  fenToYuanText,
  formatMealDate,
  formatMealDateShort,
  uuid,
} from '@/utils/format';
import { buildUrl, navigateTo } from '@/utils/router';
import { ABOX_ICON_CHARS as I } from '@abox/shared-utils';

const tabs = [
  { label: '全部', value: '' },
  { label: '待支付', value: OrderStatus.PENDING_PAY },
  { label: '已预订', value: OrderStatus.PAID },
  { label: '待确认', value: OrderStatus.DELIVERED },
  { label: '已完成', value: OrderStatus.COMPLETED },
  { label: '退款中', value: OrderStatus.REFUND_APPLYING },
];

const { run, loading } = useRequest();

/**
 * 北京日期串（`YYYY-MM-DD`），**不依赖设备时区**
 *
 * ⚠️ 不用 `toISOString().slice(0, 10)`：那是 UTC 日期，北京时间晚 8 点后会差一天。
 *    这里把「当前 UTC 毫秒 + 8 小时」当作北京墙钟，再取它自己的 UTC 日期分量
 *    —— 等价于北京日历日，且不受手机时区设置影响。
 */
function bjDateStr(offsetDays = 0): string {
  const bj = new Date(Date.now() + 8 * 3600_000 + offsetDays * 86_400_000);
  const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bj.getUTCDate()).padStart(2, '0');
  return `${bj.getUTCFullYear()}-${m}-${d}`;
}

const list = ref<LeaderOrderItem[]>([]);
const activeStatus = ref('');
const keyword = ref('');
const page = ref(1);
const hasMore = ref(false);
const total = ref(0);
/**
 * 交付日期：**默认明天**
 *
 * ⭐ 2026-11-29 修：此前 `mealDate` 恒由服务端默认成「今天」，而用户今天下单买的是
 *    **明天**的餐 ⇒ 团长在「本办公楼订单」里永远看不到新单（工作台汇总有数、明细为空）。
 *    默认改成明天（新单落这一天），另留「今天」切换（团长早上要看今天要送的那批）。
 */
const dayOffset = ref(1);
const mealDate = ref(bjDateStr(1));
const abnormalCount = ref(0);
const abnormalQuantity = ref(0);

/**
 * 汇总卡三指标（L1）
 *
 * ⚠️ `summaryReady` 是必需的，不是装饰：此前 L1 请求失败时**静默保持 0**，
 *    卡上就显示「0 份 / ¥0.00 / 佣金 --」，与「今天真的一单都没有」长得一模一样。
 *    现在失败时三格显示 `--`，把「没拿到数」与「确实是 0」分开。
 */
const summary = ref({
  orderCount: 0,
  quantity: 0,
  amountFen: 0,
  commissionFen: 0,
  refundCount: 0,
  completedQuantity: 0,
  rate: 0,
});
const summaryReady = ref(false);

/**
 * 明日进度（L1 `tomorrow`）—— 日卡「明天 N 单」与明日汇总卡的唯一数据源
 *
 * ⭐ 为什么复用 L1 而不是按日期再请求一次 L4：`workbench` 本来就同时算了
 *    today / tomorrow 两天（`workbench.service.ts` 里是同一个 `Promise.all`），
 *    端上不必为一个「切换前先看单量」多打一次 RTT。
 */
const wbTomorrow = ref({
  orderedCount: 0,
  orderedOrders: 0,
  unitPriceFen: 0,
});

const ratePercent = computed(() =>
  summary.value.rate ? (summary.value.rate * 100).toFixed(0) : '--',
);

/** 汇总卡标题：卡上数字属于哪一天，必须写在卡上 —— 否则「25 份」到底是今天还是明天全靠猜 */
const heroTitle = computed(() => (dayOffset.value === 1 ? '明日预订中' : '今日战报'));

/**
 * 汇总卡三格
 *
 * ⚠️ 两天口径**不同源**，不能套同一组指标：
 *   · 今天已交付 ⇒ 份数 / 金额 / 佣金（真实结算值）
 *   · 明天还没发生 ⇒ 订单数 / 份数 / 预估金额。**不显示佣金** ——
 *     佣金的基数是「已确认交付的份数」，明天的单一份都没交付，
 *     这时候给一个佣金数字就是在许诺还没发生的事。
 */
const heroStats = computed<{ value: string; unit: string }[]>(() => {
  const today = dayOffset.value !== 1;
  const units = today
    ? ['总份数', '总金额', `佣金 ${ratePercent.value}%`]
    : ['订单数', '总份数', '预估金额'];
  if (!summaryReady.value) return units.map((unit) => ({ value: '--', unit }));

  if (!today) {
    const t = wbTomorrow.value;
    return [
      { value: String(t.orderedOrders), unit: units[0] },
      { value: String(t.orderedCount), unit: units[1] },
      // 预估金额 = 份数 × 当前单价（明日尚未结算，故标「预估」）
      { value: fenToYuanText(t.orderedCount * t.unitPriceFen), unit: units[2] },
    ];
  }

  const s = summary.value;
  return [
    { value: String(s.quantity), unit: units[0] },
    { value: fenToYuanText(s.amountFen), unit: units[1] },
    { value: fenToYuanText(s.commissionFen), unit: units[2] },
  ];
});

/** 汇总卡页脚：如实说明佣金基数（原型「1 单退款已跳过，佣金按实发 45 份结算」） */
const summaryFoot = computed(() => {
  if (!summaryReady.value) return '（数据暂不可用，稍后下拉重试）';
  if (dayOffset.value === 1) return '（明日尚未结算，佣金待交付后按实发份数计算）';
  const s = summary.value;
  const skip = s.refundCount > 0 ? `${s.refundCount} 单退款已跳过，` : '';
  return `（${skip}佣金按实发 ${s.completedQuantity} 份结算）`;
});

/**
 * 日卡两段（今天 / 明天）
 *
 * 单量取 L1，拿不到时显示 `-- 单` —— **不显示 0**：
 * 「这天 0 单」和「数没取到」对团长的意义完全不同，前者可以放心不去送，
 * 后者得先确认一下。
 */
const dayTabs = computed(() => [
  {
    offset: 0,
    label: '今天',
    date: bjDateStr(0),
    count: summaryReady.value ? `${summary.value.orderCount} 单` : '-- 单',
  },
  {
    offset: 1,
    label: '明天',
    date: bjDateStr(1),
    count: summaryReady.value ? `${wbTomorrow.value.orderedOrders} 单` : '-- 单',
  },
]);

async function fetchPage(target: number): Promise<void> {
  const res = await run(() =>
    fetchLeaderOrders({
      mealDate: mealDate.value || undefined,
      status: activeStatus.value || undefined,
      keyword: keyword.value.trim() || undefined,
      page: target,
      pageSize: PAGE_SIZE,
    }),
  );
  list.value = target === 1 ? res.list : [...list.value, ...res.list];
  page.value = res.page;
  hasMore.value = res.hasMore;
  total.value = res.total;
  mealDate.value = res.mealDate;
}

/**
 * 异常订单为辅信息：失败不打断主列表
 *
 * ⚠️ 必须跟主列表**同一个交付日**：此前不传日期，服务端默认 `todayBj()`，
 *    于是切到「明天送达」时列表看得到新单、异常卡却还在数昨天的待支付单，
 *    同一页出现两个日期口径（实测反馈「收到了催付提醒，明细里却没有」）。
 */
async function loadAbnormal(): Promise<void> {
  try {
    const res = await run(() => fetchLeaderAbnormal({ mealDate: mealDate.value || undefined }));
    abnormalCount.value = res.count;
    abnormalQuantity.value = res.totalQuantity;
  } catch {
    abnormalCount.value = 0;
  }
}

/**
 * 汇总卡：辅信息，失败只影响那张卡，不挡列表
 *
 * ⚠️ 一次 L1 就带回**两天**的数据（`today` + `tomorrow`），所以切日期时
 *    不需要重拉 —— 也就不会出现「卡上是另一天的数」这种跨天气径。
 *    失败时**保留上一次的值**；若从未取到过，`summaryReady` 仍是 `false`，
 *    卡上显示 `--` 而不是 0。
 */
async function loadSummary(): Promise<void> {
  try {
    const res = await run(() => fetchWorkbench());
    summary.value = {
      orderCount: res.today.orderCount,
      quantity: res.today.quantity,
      amountFen: res.today.amountFen,
      commissionFen: res.today.commissionFen,
      refundCount: res.today.refundCount,
      completedQuantity: res.today.completedQuantity,
      rate: res.today.rate,
    };
    wbTomorrow.value = {
      orderedCount: res.tomorrow.orderedCount,
      orderedOrders: res.tomorrow.orderedOrders,
      unitPriceFen: res.tomorrow.unitPriceFen,
    };
    summaryReady.value = true;
  } catch {
    // 保留上一次的值（若有）；`summaryReady` 不动
  }
}

/**
 * 单条「确认交付」（交付日已到、但供应商/运营没在后台推进过的单）
 *
 * 为什么需要这个入口：`截单 → 备货 → 配送 → 送达` 全靠后台人工点，没人点就永久停在已截单，
 * 而团长原先只能在「今日交付」页操作、跨日就再也点不到 —— 于是订单一直显示未完结。
 *
 * ⚠️ 幂等键每单独立：重复提交由服务端按首次结果处理（`10006`），不会重复计佣。
 */
async function doConfirm(item: LeaderOrderItem): Promise<void> {
  const ok = await new Promise<boolean>((resolve) => {
    uni.showModal({
      title: '确认交付',
      content: `确认这 ${item.quantity} 份已经送到工位？确认后即计佣，不可撤销。`,
      confirmText: '确认',
      success: (r) => resolve(!!r.confirm),
      fail: () => resolve(false),
    });
  });
  if (!ok) return;

  try {
    const res = await run(() => confirmPickup([item.orderNo], uuid()));
    uni.showToast({
      title: res.repeated ? res.tips : `已交付，计佣 ¥${res.commissionYuan}`,
      icon: 'none',
      duration: 2400,
    });
    await reload();
  } catch (e) {
    toastApiError(e, '确认失败');
  }
}

async function reload(): Promise<void> {
  try {
    await fetchPage(1);
    void loadAbnormal();
    void loadSummary();
  } catch (e) {
    toastApiError(e, '订单加载失败');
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
  void reload();
}

/**
 * 搜索（⭐ 2026-12-03 由「常驻整行」改为「点图标展开」）
 *
 * 常驻搜索框在本页其实很少用（团长多数时候直接翻列表），却一直占着一整行，
 * 把列表往下压 —— 首屏少看一单。收成图标后，需要时才展开。
 */
const searchOpen = ref(false);

function openSearch(): void {
  searchOpen.value = true;
}

function applySearch(): void {
  void reload();
}

function closeSearch(): void {
  searchOpen.value = false;
  // 有词才需要重拉；否则关掉面板时多打一次请求
  if (!keyword.value) return;
  keyword.value = '';
  void reload();
}

/** 切换交付日期（今天 / 明天）—— 换日期与换状态一样要清列表重拉，否则新旧两天会混在一页 */
function switchDay(offset: number): void {
  if (offset === dayOffset.value) return;
  dayOffset.value = offset;
  mealDate.value = bjDateStr(offset);
  page.value = 1;
  list.value = [];
  void reload();
}

function goRefund(orderNo: string): void {
  navigateTo(buildUrl('/pages/leader/refund', { orderNo }));
}

function goAbnormal(): void {
  navigateTo('/pages/leader/refund');
}

/** CSV 单元格转义（含逗号 / 引号 / 换行时须加引号并转义内部引号） */
function csvCell(v: string): string {
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/**
 * L5 · 导出明细
 *
 * 端侧落成 CSV 后分享给「文件传输助手」转发（小程序无法直接下载到本地）。
 * 数据由服务端组装并在服务端写操作日志 —— 端上只做格式拼装，不额外缓存明文。
 */
async function doExport(): Promise<void> {
  try {
    const res = await run(() => exportLeaderOrders({ mealDate: mealDate.value || undefined }));
    if (!res.count) {
      uni.showToast({ title: '当日无可导出订单', icon: 'none' });
      return;
    }

    // \uFEFF = BOM，避免 Excel 打开中文乱码
    const csv =
      '\uFEFF' + [res.headers, ...res.list].map((row) => row.map(csvCell).join(',')).join('\r\n');

    const uniLike = uni as unknown as {
      env?: { USER_DATA_PATH?: string };
      getFileSystemManager?: () => { writeFileSync: (p: string, d: string, e?: string) => void };
      shareFileMessage?: (o: {
        filePath: string;
        fileName: string;
        fail?: (e: unknown) => void;
      }) => void;
    };

    const base = uniLike.env?.USER_DATA_PATH;
    const fs = uniLike.getFileSystemManager?.();

    if (base && fs) {
      const filePath = `${base}/${res.fileName}`;
      fs.writeFileSync(filePath, csv, 'utf8');
      if (uniLike.shareFileMessage) {
        uniLike.shareFileMessage({
          filePath,
          fileName: res.fileName,
          fail: () => {
            // 分享被取消 / 失败 ⇒ 退回复制。复制本身也可能失败，两个方向都要给回执，
            // 否则用户会以为「导出成功了」，而实际上什么都没拿到
            uni.setClipboardData({
              data: csv,
              success: () => uni.showToast({ title: 'CSV 已复制到剪贴板', icon: 'none' }),
              fail: () => uni.showToast({ title: '复制失败，请稍后重试导出', icon: 'none' }),
            });
          },
        });
        return;
      }
    }

    // 兜底：复制 CSV 文本（端能力缺失时仍可用）
    uni.setClipboardData({
      data: csv,
      success: () => uni.showToast({ title: 'CSV 已复制到剪贴板', icon: 'none' }),
      fail: () => uni.showToast({ title: '复制失败，请稍后重试导出', icon: 'none' }),
    });
  } catch (e) {
    toastApiError(e, '导出失败');
  }
}

onShow(() => {
  void reload();
});

/* 团长在哪一页转发，卡片都落首页并带上自己的邀请码（2026-12-08） */
useShareHome();
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: 0 $space-4 260rpx;
  box-sizing: border-box;
}

// ---- ① 汇总卡 ----
.hero {
  margin-top: $space-4;
  padding: 32rpx $space-4;
  background: linear-gradient(135deg, $c-gold, $c-gold-deep);
  border-radius: 32rpx;
  color: #ffffff;
  box-shadow: 0 10rpx 26rpx rgba(110, 84, 53, 0.2);

  &__hd {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin-bottom: $space-2;
  }

  &__hd-title {
    font-size: $fs-caption;
    font-weight: bold;
    letter-spacing: 1rpx;
  }

  &__hd-sub {
    font-size: $fs-micro;
    opacity: 0.82;
  }

  &__stats {
    display: flex;
    align-items: center;
    justify-content: space-around;
  }

  &__stat {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
  }

  &__value {
    font-size: 40rpx;
    font-weight: bold;
  }

  &__unit {
    margin-top: 4rpx;
    font-size: 22rpx;
    opacity: 0.9;
  }

  &__foot {
    display: block;
    margin-top: $space-3;
    font-size: 22rpx;
    line-height: 1.6;
    text-align: center;
    opacity: 0.88;
  }

  &__alert {
    display: flex;
    align-items: center;
    margin-top: $space-3;
    padding: $space-3;
    background: rgba(196, 69, 54, 0.22);
    border: 1px solid rgba(196, 69, 54, 0.5);
    border-radius: $radius-lg;

    &--hover {
      opacity: 0.86;
    }
  }

  &__alert-icon {
    flex: none;
  }

  &__alert-body {
    flex: 1;
    min-width: 0;
    margin-left: $space-2;
  }

  &__alert-title {
    display: block;
    font-size: $fs-body;
    font-weight: bold;
  }

  &__alert-sub {
    display: block;
    margin-top: 4rpx;
    font-size: 22rpx;
    opacity: 0.9;
  }

  &__alert-arrow {
    flex: none;
    opacity: 0.9;
  }
}

// ---- 筛选 / 搜索 ----
/* 日卡：整宽两等分。
   日期是「换一批数据」，与下方「在当前这天里再筛」不是同一级 ——
   故用一个有分量的容器承载，而不是两枚小胶囊。
   注意：这一段**不加左右内边距**：`.page` 已经有 `0 $space-4`，
   此前 `.datebar` 又加了一遍，导致日期条比卡片左右各窄 40rpx。 */
.daycard {
  display: flex;
  gap: 1px;
  margin-top: $space-3;
  background: $c-border;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  overflow: hidden;
  box-sizing: border-box;

  &__seg {
    flex: 1;
    min-width: 0;
    padding: $space-2 $space-3;
    background: $c-surface;
  }

  &__seg.is-active {
    background: $c-text;
  }

  &__top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
  }

  &__label {
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }

  &__date {
    font-size: $fs-micro;
    color: $c-text-weak;
  }

  &__count {
    display: block;
    margin-top: 6rpx;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__seg.is-active &__label {
    color: $c-surface;
  }

  &__seg.is-active &__date,
  &__seg.is-active &__count {
    color: rgba(255, 253, 248, 0.82);
  }
}

/* 状态筛选：下划线标签。
   胶囊是「多选标签」的语汇，六枚并列会跟日卡抢分量；二级筛选用下划线更准。 */
.filters {
  display: flex;
  align-items: center;
  margin-top: $space-3;

  &__tabs {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
  }

  &__inner {
    display: inline-flex;
    align-items: center;
  }

  &__tab {
    margin-right: $space-3;
    padding-bottom: 10rpx;
    border-bottom: 4rpx solid transparent;
  }

  &__tab.is-active {
    border-bottom-color: $c-gold;
  }

  &__tab-label {
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__tab.is-active &__tab-label {
    font-weight: bold;
    color: $c-text;
  }

  &__search {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 52rpx;
    height: 52rpx;
    margin-left: $space-2;
    border-radius: $radius-pill;
  }

  &__search--hover {
    background: $c-surface-2;
  }

  &__search-icon {
    color: $c-text-weak;
  }
}

.searchrow {
  display: flex;
  align-items: center;
  margin-top: $space-2;
  padding: $space-2 $space-3;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-pill;

  &__input {
    flex: 1;
    height: 56rpx;
    font-size: $fs-caption;
    color: $c-text;
  }

  &__ph {
    color: $c-text-weak;
  }

  &__btn {
    flex: none;
    padding-left: $space-3;
    font-size: $fs-caption;
    color: $c-gold-fg;
  }

  &__cancel {
    flex: none;
    padding-left: $space-2;
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}

// ---- ② 成员订单卡 ----
.card {
  margin-top: $space-3;
  padding: $space-4;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  box-shadow: $shadow-card;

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

  &__count {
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

  &--hover {
    opacity: 0.82;
  }

  &__left {
    flex: 1;
    min-width: 0;
  }

  &__name {
    display: block;
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }

  &__sub {
    display: block;
    margin-top: 4rpx;
    font-size: 22rpx;
    color: $c-text-weak;
  }

  &__remark {
    display: block;
    margin-top: 4rpx;
    font-size: 22rpx;
    color: $c-gold-fg;
  }

  &__right {
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    margin-left: $space-3;
  }

  /* 单条「确认交付」：只在服务端标记 canConfirm 的行出现 */
  &__confirm {
    margin-top: $space-2;
    padding: 0 $space-3;
    height: 52rpx;
    line-height: 52rpx;
    font-size: $fs-caption;
    color: #fff;
    background: $c-gold;
    border: none;
    border-radius: $radius-sm;

    &::after {
      border: none;
    }
  }

  &__confirm--hover {
    opacity: 0.9;
  }

  &__amount {
    margin-bottom: 6rpx;
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }
}

.more {
  padding: $space-4 0 0;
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

.hint {
  display: block;
  margin-top: $space-3;
  font-size: 22rpx;
  line-height: 1.7;
  color: $c-text-weak;
  text-align: center;
}

.footer {
  position: fixed;
  right: 0;
  bottom: 0;
  left: 0;
  padding: $space-3 $space-4;
  padding-bottom: calc(#{$space-3} + env(safe-area-inset-bottom));
  background: $c-bg;
  border-top: 1px solid $c-border;

  &__btn {
    height: 80rpx;
    font-size: $fs-body;
    line-height: 80rpx;
    color: $c-surface;
    background: $c-text;
    border-radius: $radius-pill;

    &::after {
      border: none;
    }

    &--hover {
      opacity: 0.85;
    }
  }

  &__hint {
    display: block;
    margin-top: $space-2;
    font-size: $fs-caption;
    color: $c-text-weak;
    text-align: center;
  }
}
</style>

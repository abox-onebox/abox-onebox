<template>
  <view class="page">
    <!-- ⭐ 版式基准 = prototype/index.html renderP18（v4.10.0）：
         居中可提现大额 → 收款方式 → 提现金额输入 → 提现记录 → 确认/取消 -->

    <!-- ① 可提现余额 -->
    <view class="top">
      <text class="top__amount">{{ fenToYuanText(balance?.balanceFen ?? 0) }}</text>
      <text class="top__label">可提现余额</text>
      <text v-if="(balance?.frozenFen ?? 0) > 0" class="top__frozen">
        冻结中 {{ fenToYuanText(balance?.frozenFen ?? 0) }}（提现处理占用）
      </text>
    </view>

    <!-- ② 收款方式（原型未画，实装保留：未绑卡提交必 40007） -->
    <view class="card" hover-class="card--hover" @tap="goProfile">
      <view class="card__hd">
        <text class="card__title">收款方式</text>
        <text class="card__link">{{ bound ? '修改 ›' : '去绑定 ›' }}</text>
      </view>
      <template v-if="bound">
        <view class="kv">
          <text class="kv__k">{{ payoutTypeLabel }}</text>
          <text class="kv__v">{{ displayOr(profile?.payoutAccount) }}</text>
        </view>
        <view v-if="profile?.payoutName" class="kv">
          <text class="kv__k">收款人</text>
          <text class="kv__v">{{ profile.payoutName }}</text>
        </view>
      </template>
      <text v-else class="card__warn">尚未绑定收款方式，绑定后才能提现</text>
    </view>

    <!-- ③ 提现金额 -->
    <view class="card">
      <text class="card__title">提现金额</text>

      <view class="amount">
        <text class="amount__symbol">¥</text>
        <input
          v-model="amountText"
          class="amount__input"
          type="digit"
          placeholder="0.00"
          placeholder-class="amount__ph"
        />
      </view>

      <view class="amount__ft">
        <text class="amount__all" @tap="fillAll">全部提现</text>
        <text class="amount__hint">平台代发 · 审批通过后 1 个工作日内打款（个税已代扣）</text>
      </view>
      <!--
        ⚠️ 起提门槛为 0（**不限起提**）时**不渲染**「最低提现 ¥0.00」——
        它与「不限」语义打架：用户会读成「要满 ¥0.00」，或以为页面出 bug。
        ⇒ 0 时正面陈述「不设起提门槛」（措辞与《接口规范》§4.4 L12 一致）；
          运营把 `commission.min_withdraw` 配成正数时，这一行**自动**变回「最低提现 ¥X」，
          端上不需要为「有没有门槛」再写第二处判断。
      -->
      <text v-if="minWithdrawFen > 0" class="amount__min">
        最低提现 {{ fenToYuanText(minWithdrawFen) }}
      </text>
      <text v-else class="amount__min">不设起提门槛</text>
    </view>

    <!-- 提现规则（2026-12-05 审核驳回项：本页须清晰展示 可提现额度 / 每日次数 / 提现时间 / 到账时间）
         ⚠️ 每日笔数与单日上限是**业务硬规则**，真源是生产 `ab_config` 的
            `commission.withdraw_daily_count` / `commission.withdraw_daily_limit`；
            端上取不到（L11 只下发 `minWithdrawFen`）⇒ 此处按真值常量写明。
            **运营改这两项配置后必须同步改 `WITHDRAW_DAILY_*` 并发版**，
            否则页面承诺与后端校验不一致 —— 用户是照着这段文字做决定，读到假规则比不写更糟。 -->
    <view class="card">
      <text class="card__title">提现规则</text>

      <view class="rule">
        <text class="rule__k">可提现额度</text>
        <text class="rule__v">{{
          minWithdrawFen > 0
            ? `可用余额全部可提，单笔不低于 ${fenToYuanText(minWithdrawFen)}`
            : '账户可用余额全部可提，不设起提门槛'
        }}</text>
      </view>
      <view class="rule">
        <text class="rule__k">每日次数</text>
        <text class="rule__v"
          >每日最多 {{ WITHDRAW_DAILY_COUNT }} 笔（当日申请被驳回或打款失败后，可重新提交）</text
        >
      </view>
      <view class="rule">
        <text class="rule__k">单日上限</text>
        <text class="rule__v">单日累计不超过 {{ fenToYuanText(WITHDRAW_DAILY_LIMIT_FEN) }}</text>
      </view>
      <view class="rule">
        <text class="rule__k">提现时间</text>
        <text class="rule__v">全天 24 小时可提交，额度按北京时间 0 点重置</text>
      </view>
      <view class="rule">
        <text class="rule__k">到账时间</text>
        <text class="rule__v"
          >提交后进入待审批，工作日审批通过后 1
          个工作日内打款，实际到账以收款账户为准；遇法定节假日顺延</text
        >
      </view>
      <view class="rule">
        <text class="rule__k">费用</text>
        <text class="rule__v">平台不收取提现手续费，佣金个人所得税由灵活用工平台代扣代缴</text>
      </view>
    </view>

    <!-- ④ 提现记录 -->
    <view class="card">
      <text class="card__title"
        ><text class="abi abi-16">{{ I.list }}</text> 提现记录</text
      >

      <ab-loading v-if="loadingRecords && !records.length" text="加载中" inline />

      <ab-empty-state v-else-if="!records.length" text="暂无提现记录" illustration="withdraw" />

      <template v-else>
        <view v-for="r in records" :key="r.id" class="rec">
          <view class="rec__left">
            <text class="rec__no">{{ formatDate(r.createdAt) }} · 平台代发</text>
            <text class="rec__status">{{ r.statusText }}</text>
            <text v-if="r.failReason" class="rec__fail">{{ r.failReason }}</text>
          </view>
          <view class="rec__right">
            <text class="rec__amount">−{{ fenToYuanText(r.amountFen) }}</text>
            <!-- 微信「商家转账」待确认收款：24 小时内不点，单据自动撤销、钱退回平台 -->
            <view
              v-if="r.packageInfo"
              class="rec__collect"
              hover-class="rec__collect--hover"
              @tap="collect(r)"
            >
              立即收款
            </view>
          </view>
        </view>

        <view class="rec__total">
          <text class="rec__total-k">合计已提现</text>
          <text class="rec__total-v">{{ fenToYuanText(balance?.withdrawnFen ?? 0) }}</text>
        </view>
      </template>
    </view>

    <!-- ⑤ 操作 -->
    <!-- ⑤ 操作（统一排布：主操作实心 + 退出降为文字链） -->
    <view class="action-group">
      <button
        class="action-primary"
        :disabled="submitting || !canSubmit"
        hover-class="action-primary--hover"
        @tap="submit"
      >
        {{ submitting ? '提交中…' : '确认提现' }}
      </button>
      <button class="action-text" hover-class="action-text--hover" @tap="goBack">取消</button>
    </view>

    <text class="foot"> 提交后金额即时冻结；驳回或打款失败会原路解冻，不影响其他余额。 </text>
    <!-- 一次性订阅授权：点一下才有额度，之后审批 / 打款结果能收到微信通知 -->
    <text class="foot-link" @tap="askWithdrawNotify">开启微信提醒 ›</text>
  </view>
</template>

<script setup lang="ts">
/**
 * P18 · 提现申请
 *
 * ⭐ 版式基准 = prototype/index.html renderP18（v4.10.0）
 *
 * 数据来源：L11 余额 + L14 资料（收款方式）+ L12 提现申请 + L13 提现记录。
 *
 * ⚠️ L12 的 `amount` 单位是**元**（number），而其余金额出参一律是**分** ——
 *    提交前用 `Number()` 转换，切勿把分直接传进去（否则会放大 100 倍）。
 * ⚠️ 幂等键：**一次「提交意图」一个 key**，失败重试沿用、成功后作废。
 * ⚠️ 三条拦截：`40003` 低于最低额（`payload.minFen`）/ `40007` 未绑定收款方式
 *    / `50004` 可提现余额不足 —— 端上据此给不同引导。
 * ⚠️ 「合计已提现」取 L11 `withdrawnFen`（团长维度快照），不用列表累加
 *    ——列表是分页的（一页 20 条），累加会得到偏小的数。
 */
import { computed, ref } from 'vue';
import { onShow } from '@dcloudio/uni-app';
import { useShareHome } from '@/composables/use-share-home';

import { fetchLeaderProfile } from '@/api/leader';
import type { LeaderProfile } from '@/api/leader';
import { applyWithdraw, fetchLeaderBalance, fetchWithdrawals } from '@/api/leader-finance';
import type { LeaderBalanceData, LeaderWithdrawalItem } from '@/api/leader-finance';
import { ApiError } from '@/api/request';
import { apiErrorMessage, toastApiError, useRequest } from '@/composables/use-request';
import { requestMerchantTransfer } from '@/composables/use-merchant-transfer';
import { subscribeOutcome, useSubscribeMessage } from '@/composables/use-subscribe-message';
import { displayOr, fenToYuanText, formatDateTime, uuid } from '@/utils/format';
import { navigateTo, navigateBack } from '@/utils/router';
import { ABOX_ICON_CHARS as I } from '@abox/shared-utils';

const { run } = useRequest();
const subscribe = useSubscribeMessage();

const balance = ref<LeaderBalanceData | null>(null);
const profile = ref<LeaderProfile | null>(null);
const amountText = ref('');
const submitting = ref(false);
const records = ref<LeaderWithdrawalItem[]>([]);
const loadingRecords = ref(false);

/** 当前「提交意图」的幂等键（失败重试沿用；成功后作废） */
let pendingKey = '';

/**
 * 二次确认框是否还开着（**非响应式**，只防重入）
 *
 * 授权回调与直接调用都会进 `doSubmit`，而 `submitting` 在原逻辑里是
 * 「确认之后」才置位 —— 两处入口若同时进入，会弹出两个确认框。
 * 故用独立标志守住，不借用 `submitting`（那会让确认框期间按钮显示「提交中…」）。
 */
let confirming = false;

const bound = computed(() => profile.value?.payoutBound === true);

const payoutTypeLabel = computed(() =>
  profile.value?.payoutType === 'alipay' ? '支付宝' : '银行卡',
);

const amountYuan = computed(() => {
  const n = Number(amountText.value);
  return Number.isFinite(n) ? n : 0;
});

/**
 * 起提门槛（**整数分**）—— **0 = 不限起提**
 *
 * ⚠️ 真源是 D3 定稿（2026-10-26 用户拍板）：终版规则表「起提金额｜不限」，
 *    不是《接口规范 v1.0》（09-14）的旧口径「≥ ¥10.00」（已被 D3 取代）。
 *    「不限」不等于「¥0 也能提」：地板 ¥0.01 由后端 DTO `@Min(0.01)` 兜住。
 *
 * ⚠️ 端上**不许**把 0 渲染成「最低提现 ¥0.00」—— 那与「不限」语义打架，
 *    用户会读成「要满 ¥0.00」。见模板里那一处 `v-if` 的注释。
 */
const minWithdrawFen = computed(() => balance.value?.minWithdrawFen ?? 0);

/**
 * 每日提现笔数 / 单日累计上限（**整数分**）—— 端上写死的业务真值
 *
 * ⚠️ 真源是生产 `ab_config`（2026-12-05 查库核对）：
 *    `commission.withdraw_daily_count = 1`、`commission.withdraw_daily_limit = 2000.00`。
 *    L11 余额出参**只下发 `minWithdrawFen`**，这两项取不到 ⇒ 端上只能写常量。
 *    **运营改这两项配置时必须同步改这里并发版**，否则页面写的规则与后端校验不一致。
 *
 * 为什么值得单独写清（2026-12-05 审核驳回）：
 *    此前本页**只**写了起提门槛与一句「1–2 个工作日到账」，
 *    单日 ¥2000 与每日 1 笔两条硬规则一个字都没有 —— 用户撞上限才知道，
 *    审核也据此判定「未清晰展示提现规则」。
 *
 * 「每日 1 笔」的业务口径：被 `rejected` / `failed` 的申请**不占当日额度**
 *    （`withdraw.service.ts` 的 `DAILY_COUNTED_STATUS` 刻意排除这两种终态），
 *    所以被驳回后当天可以重新提交 —— 这是规则文案里那句括号的依据。
 */
const WITHDRAW_DAILY_COUNT = 1;
/** ¥2,000.00 → 分（写成算式，避免 `200000` 这种一眼看不出单位的字面量） */
const WITHDRAW_DAILY_LIMIT_FEN = 2000 * 100;

const canSubmit = computed(() => bound.value && amountYuan.value > 0);

/** 记录行只显示日期（原型「09-12 · 平台代发」） */
function formatDate(iso: string | null): string {
  const full = formatDateTime(iso);
  return full.length >= 10 ? full.slice(5, 10) : full;
}

async function loadAll(): Promise<void> {
  try {
    const [b, p] = await Promise.all([
      run(() => fetchLeaderBalance()),
      run(() => fetchLeaderProfile()),
    ]);
    balance.value = b;
    profile.value = p;
  } catch (e) {
    toastApiError(e, '余额加载失败');
  }
  await loadRecords();
}

async function loadRecords(): Promise<void> {
  loadingRecords.value = true;
  try {
    const res = await run(() => fetchWithdrawals({ pageSize: 20 }));
    records.value = res.list;
  } catch {
    records.value = [];
  } finally {
    loadingRecords.value = false;
  }
}

/**
 * 确认收款（微信商家转账 · 用户确认模式）
 *
 * ⛔ 这一步是**钱真正到账的唯一动作**：后台点「发起转账」只是把钱锁住，
 *    不在 24 小时内点这里，单据自动撤销、资金原路解冻。
 *
 * ⚠️ `ok: true` 只代表收款页走完了，不代表平台已记账 ——
 *    到账以微信回调为准，所以无论成功失败都重拉一次列表（回调可能已到）。
 */
async function collect(r: LeaderWithdrawalItem): Promise<void> {
  const res = await requestMerchantTransfer({
    mchId: r.transferMchId,
    appId: r.transferAppId,
    packageInfo: r.packageInfo,
  });
  if (res.ok) {
    // ⚠️ 官方原文：`success` 返回 ok「**并不代表付款成功**」，只代表收款页走完了。
    //    所以文案只说「已确认收款」，到账以微信回调 + 记录状态为准。
    uni.showToast({ title: '已确认收款', icon: 'success' });
  } else if (res.reason === 'cancel') {
    // 团长自己关掉了收款页 —— 不报错，只是提醒还有效期
    uni.showToast({ title: '还没收款，24 小时内有效', icon: 'none' });
  } else if (res.reason === 'unsupported') {
    uni.showToast({ title: '请升级微信到最新版本后再试', icon: 'none' });
  } else {
    uni.showToast({ title: '收款未完成，可稍后在记录里再点', icon: 'none' });
  }
  await loadRecords();
}

function fillAll(): void {
  if (!balance.value) return;
  amountText.value = (balance.value.balanceFen / 100).toFixed(2);
}

/**
 * 提交提现（**同步入口** —— 订阅授权必须在这个 tap 手势里发起）
 *
 * ## 为什么把授权并在提交上（2026-12-09 改）
 *
 * 改前是两个动作：先在页面底部点「开启微信提醒」，再回来点「确认提现」。
 * 用户反馈「必须点允许、不友好」，真因不在弹窗本身 —— 微信一次性订阅**必须**
 * 由用户点击触发，没有任何接口能绕过 —— 而在**把它拆成了两步、入口还很不显眼**。
 *
 * 现在点「确认提现」时会顺带请求授权：勾了「总是保持以上选择」后，
 * 此后这一步**不再弹窗**，但仍按上次选择静默 +1 条额度（微信官方口径：
 * 用户不再点击就不加，点了就加）。这就是「只点一次、之后无感」的正解。
 *
 * ⚠️ 顺序不可颠倒：`showModal` 的 success 回调已脱离 tap 手势，
 *    在那里调 `requestSubscribeMessage` 必被拒（`fail can only be invoked by user TAP gesture`）。
 * ⚠️ 校验必须在授权**之前**：金额不达标还弹一个「要不要收通知」，是纯打扰。
 */
function submit(): void {
  if (submitting.value || !canSubmit.value) return;

  // 门槛为 0 时本分支恒不成立（`amountYuan < 0` 不可能）⇒ 交由后端 DTO `@Min(0.01)` 兜；
  // 配成正数后这里照常拦，且文案带具体金额（与模板那一行同源，都读 `minWithdrawFen`）。
  const minYuan = minWithdrawFen.value / 100;
  if (amountYuan.value < minYuan) {
    uni.showToast({ title: `最低提现 ¥${minYuan.toFixed(2)}`, icon: 'none' });
    return;
  }

  // 有可请求的模板 → 由授权回调接着走；清单为空（未配 ID / 未就绪）→ 直接走
  const ids = subscribe.requestFor(['withdraw_result'], () => void doSubmit());
  if (!ids.length) void doSubmit();
}

/** 二次确认 + 提交（原 `submit()` 主体，抽出以便被授权回调接续） */
async function doSubmit(): Promise<void> {
  if (submitting.value || confirming) return;
  confirming = true;

  const confirmed = await new Promise<boolean>((resolve) => {
    uni.showModal({
      title: '确认提现',
      content: `申请提现 ¥${amountYuan.value.toFixed(2)}，提交后金额将冻结，审批通过后打款。`,
      confirmText: '确认提交',
      success: (r) => resolve(!!r.confirm),
      fail: () => resolve(false),
    });
  });
  confirming = false;
  if (!confirmed) return;

  submitting.value = true;
  if (!pendingKey) pendingKey = uuid();

  try {
    const res = await run(() => applyWithdraw({ amount: amountYuan.value }, pendingKey));
    pendingKey = '';
    uni.showToast({ title: `已提交 ${res.withdrawNo}`, icon: 'none', duration: 2400 });
    amountText.value = '';
    await loadAll();
  } catch (e) {
    // 保留 pendingKey：重试沿用同一键，避免重复冻结
    handleWithdrawError(e);
  } finally {
    submitting.value = false;
  }
}

/** 三条拦截分别给引导（低于最低额 / 未绑卡 / 余额不足） */
function handleWithdrawError(e: unknown): void {
  if (e instanceof ApiError) {
    if (e.code === 40007) {
      uni.showToast({ title: '请先绑定收款方式', icon: 'none' });
      setTimeout(() => goProfile(), 800);
      return;
    }
    if (e.code === 40003) {
      const minFen = Number((e.payload as { minFen?: number } | null)?.minFen ?? 0);
      uni.showToast({
        title: minFen ? `最低提现 ¥${(minFen / 100).toFixed(2)}` : apiErrorMessage(e),
        icon: 'none',
      });
      return;
    }
    if (e.code === 50004) {
      uni.showToast({ title: '可提现余额不足', icon: 'none' });
      return;
    }
  }
  uni.showToast({ title: apiErrorMessage(e, '提现失败'), icon: 'none', duration: 2400 });
}

function goProfile(): void {
  navigateTo('/pages/leader/profile');
}

function goBack(): void {
  navigateBack();
}

/**
 * 兜底入口：手动开启「提现结果」订阅通知（`withdraw_result`）
 *
 * ⚠️ 2026-12-09 起**主路径已并入提交按钮**（见 `submit()`）：点「确认提现」时
 *    顺手完成授权，不必再自己找这个链接。保留本入口只为两种情况 ——
 *    ① 只想开通知、暂不提现；② 提交时清单尚未就绪（`ids` 为空）。
 *
 * 当初之所以只能做成独立链接，是因为 `submit()` 第一步就 `await showModal()`，
 * 手势失效后调 `requestSubscribeMessage` 必被拒；现在把授权挪到 `showModal`
 * **之前**，这条约束就不成立了。
 */
function askWithdrawNotify(): void {
  const ids = subscribe.requestFor(['withdraw_result'], (results) => {
    console.log('[subscribe] withdraw_result', results);
    // ⚠️ success ≠ 用户同意：拒绝也走 success，旧版这里一律弹「已开启」。
    const outcome = subscribeOutcome(results);
    if (outcome === 'all') {
      uni.showToast({ title: '已开启，审批与打款会通知你', icon: 'none' });
    } else if (outcome === 'partial') {
      uni.showToast({ title: '已开启部分提醒（每次授权可收 1 条）', icon: 'none' });
    } else {
      // 不吓人、也不撒谎：没授权就收不到推送，但结果仍能在提现记录里看到
      uni.showToast({ title: '未开启通知，可在提现记录查看结果', icon: 'none' });
    }
  });
  if (!ids.length) {
    // 清单为空 = 后台还没配模板 ID（一期常态），别让用户以为是自己点错了
    uni.showToast({ title: '通知暂未开通', icon: 'none' });
  }
}

onShow(() => {
  // 预加载模板清单：链接点击时才能同步调用（不在点击里 await 拉清单）
  void subscribe.preload();
  void loadAll();
});

/* 团长在哪一页转发，卡片都落首页并带上自己的邀请码（2026-12-08） */
useShareHome();
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding: $space-4;
  box-sizing: border-box;
}

// ---- ① 可提现大额 ----
.top {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: $space-5 0 $space-4;

  &__amount {
    font-size: 88rpx;
    font-weight: bold;
    color: $c-gold-fg;
    letter-spacing: 2rpx;
    font-variant-numeric: tabular-nums;
  }

  &__label {
    margin-top: $space-1;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__frozen {
    margin-top: $space-2;
    padding: 6rpx $space-3;
    font-size: $fs-caption;
    color: $c-text;
    background: $c-surface-3;
    border-radius: $radius-pill;
  }
}

// ---- 通用卡片 ----
.card {
  margin-bottom: $space-3;
  padding: $space-4;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  box-shadow: $shadow-card;

  &--hover {
    opacity: 0.88;
  }

  &__hd {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin-bottom: $space-2;
  }

  &__title {
    display: block;
    margin-bottom: $space-2;
    font-size: $fs-h2;
    font-weight: bold;
    color: $c-text;
  }

  &__hd &__title {
    margin-bottom: 0;
  }

  &__link {
    font-size: $fs-caption;
    color: $c-gold-fg;
  }

  &__warn {
    display: block;
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-warn-fg;
  }
}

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

// ---- 提现规则（审核要求逐条可见，故用「标签 + 说明」的两列，不用折叠） ----
.rule {
  display: flex;
  align-items: flex-start;
  padding: $space-2 0;
  border-bottom: 1px dashed $c-border;

  &:last-child {
    padding-bottom: 0;
    border-bottom: 0;
  }

  &__k {
    flex: none;
    width: 144rpx;
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-text-weak;
  }

  &__v {
    flex: 1;
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-text;
  }
}

// ---- ③ 金额输入 ----
.amount {
  display: flex;
  align-items: center;
  padding-bottom: $space-2;
  border-bottom: 1px solid $c-border;

  &__symbol {
    flex: none;
    font-size: 44rpx;
    font-weight: bold;
    color: $c-text;
  }

  &__input {
    flex: 1;
    height: 76rpx;
    margin-left: $space-2;
    font-size: 44rpx;
    font-weight: bold;
    color: $c-text;
  }

  &__ph {
    color: $c-border;
  }

  &__ft {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin-top: $space-2;
  }

  &__all {
    font-size: $fs-caption;
    color: $c-gold-fg;
    text-decoration: underline;
  }

  &__hint {
    flex: 1;
    margin-left: $space-3;
    font-size: 22rpx;
    line-height: 1.6;
    color: $c-text-weak;
    text-align: right;
  }

  &__min {
    display: block;
    margin-top: $space-2;
    font-size: 22rpx;
    color: $c-text-weak;
  }
}

// ---- ④ 提现记录 ----
.rec {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: $space-3 0;
  border-bottom: 1px dashed $c-border-strong;

  &__left {
    flex: 1;
    min-width: 0;
  }

  &__no {
    display: block;
    font-size: $fs-body;
    color: $c-text;
  }

  &__status {
    display: block;
    margin-top: 4rpx;
    font-size: 22rpx;
    color: $c-text-weak;
  }

  &__fail {
    display: block;
    margin-top: 4rpx;
    font-size: 22rpx;
    color: $c-warn-fg;
  }

  &__right {
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
  }

  &__amount {
    flex: none;
    margin-left: $space-3;
    font-size: $fs-body;
    color: $c-text-weak;
    font-variant-numeric: tabular-nums;
  }

  // 「立即收款」——团长唯一能把钱拿到手的动作，做成实心（#8a6620 + 白字 = 5.24:1）
  &__collect {
    margin-top: 8rpx;
    padding: 8rpx 24rpx;
    font-size: 22rpx;
    color: #ffffff;
    background: $c-gold-deepest;
    border-radius: 999rpx;

    &--hover {
      filter: brightness(1.08);
    }
  }

  &__total {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin-top: $space-3;
    padding-top: $space-3;
    border-top: 1px dashed $c-border;

    &-k {
      font-size: $fs-caption;
      color: $c-text-weak;
    }

    &-v {
      font-size: $fs-body;
      font-weight: bold;
      color: $c-text;
    }
  }
}

// ---- ⑤ 按钮 ----
// 按钮排布与样式统一走全局 .action-*（styles/common.scss · 2026-11-25）

.foot {
  display: block;
  margin-top: $space-3;
  padding: 0 $space-1;
  font-size: 22rpx;
  line-height: 1.7;
  color: $c-text-weak;
}

/* 订阅授权入口：与 `.foot` 同一视觉层级（它是次要操作，不能抢主按钮） */
.foot-link {
  display: block;
  margin-top: $space-2;
  padding: 0 $space-1;
  font-size: $fs-caption;
  color: $c-gold-fg;
}
</style>

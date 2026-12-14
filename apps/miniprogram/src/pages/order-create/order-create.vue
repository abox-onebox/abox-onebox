<template>
  <view class="page">
    <ab-loading v-if="loading && !daily" text="正在准备下单" />

    <ab-empty-state
      v-else-if="!daily"
      text="无法下单"
      :hint="errorHint"
      illustration="clock"
      action-text="返回首页"
      @action="goHome"
    />

    <template v-else>
      <!-- 倒计时横幅（P3 原型用警示红底） -->
      <view class="countdown countdown--warn">
        <text class="countdown__label">距离截单还剩</text>
        <text class="countdown__num">{{ countdownText }}</text>
      </view>

      <!-- 套餐清单卡 -->
      <view class="card">
        <view class="card__hd">
          <text class="card__title">明日组合（{{ quantity }} 份）</text>
          <view class="stepper">
            <view class="stepper__btn" :class="{ 'is-disabled': quantity <= 1 }" @tap="decQuantity">
              <text>−</text>
            </view>
            <text class="stepper__value">{{ quantity }}</text>
            <view
              class="stepper__btn"
              :class="{ 'is-disabled': quantity >= ORDER_MAX_QUANTITY }"
              @tap="incQuantity"
            >
              <text>+</text>
            </view>
          </view>
        </view>
        <view v-for="(d, i) in daily.items" :key="i" class="menu-row">
          <text class="menu-row__name">{{ d.name }}</text>
          <text class="menu-row__from">来自：{{ d.supplierName }}</text>
        </view>
        <view v-if="daily.rice" class="menu-row">
          <!-- ⭐ 2026-10-24 整改：饮品按商品口径展示「来自：品牌」，不再写「随附/开袋即食」 -->
          <text class="menu-row__name">{{ daily.rice }}</text>
          <text v-if="daily.riceFrom" class="menu-row__from">来自：{{ daily.riceFrom }}</text>
        </view>
        <view class="menu-total">
          <text class="menu-total__calc">{{ quantity }} 份 × ¥{{ unitPriceText }}</text>
          <!-- 券抵扣（只读）：自动选用「本单抵扣最多」的那张，不新增输入项
               —— 交付铁律：用户侧表单必要字段仅「份数」一项 -->
          <view v-if="bestCoupon" class="menu-total__cut">
            <text class="menu-total__cut-name">{{ bestCoupon.name }}</text>
            <text class="menu-total__cut-origin">¥{{ totalText }}</text>
            <text class="menu-total__cut-amount">−¥{{ discountText }}</text>
          </view>
          <text class="menu-total__price">¥{{ payText }}</text>
        </view>
      </view>

      <!-- 已订过 → 必须说清「本单是新增的一单」
           ⚠️ 不说的话，从首页「再来一单」进来的人会以为自己在改上一单的份数，
              付完款才发现是两张单。多单放开后这个误会是新出现的，故在这里堵。 -->
      <view v-if="daily.existingOrderNo" class="guide">
        <text class="guide__text">
          {{ orderedSummary }}，本单是新增的一单，单独支付，不会修改已有订单
        </text>
      </view>

      <!-- ⚠️ 用 `<block>` 而非 `<template>`：此处原本是 `v-else` 分支，放开多单后不再需要
           条件，但直接写成裸 `<template>` 会触发 `vue/no-lone-template`（门禁 max-warnings=0）。
           `<block>` 在 uni-app 各端编译为无节点，语义等价。 -->
      <block>
        <!-- 配送信息（M5-17：把「这一单的团长是谁 / 佣金归谁」写清楚） -->
        <view class="card">
          <text class="card__title">
            <text class="abi abi-16">{{ I.pin }}</text> 配送信息（{{ shipModeLabel }}）
          </text>
          <!-- 三种形态（2026-12-03）：
               ① 已跟随某位团长 → 显示团长名；
               ② 本人是在职团长且没跟随别人（自购）→ 不能写「还没有团长」，责任就在他自己身上；
               ③ 普通人没选团长 → 下面出二选一引导卡。 -->
          <view class="pickup-row">
            <text v-if="daily.leader" class="pickup-row__leader">
              {{ daily.leader.name ?? '本楼团长' }}（团长）· {{ daily.leader.building ?? '' }}
            </text>
            <text v-else-if="isActiveLeader" class="pickup-row__leader">你自己就是本单团长</text>
            <text v-else class="pickup-row__leader">还没有团长负责这一单</text>
          </view>
          <!-- ⭐ 2026-12-03：**这段话原来的版本是错的** —— 它写「本单会正常送达，但不产生佣金」，
               那是「不选团长也能下单」时代的说法。现在服务端已硬拦（`30026`），
               不选团长根本提交不了 ⇒ 旧文案会让用户在付款前以为「不选也行，只是没钱」，
               付的时候才撞上一个错误码。
               改成二选一引导：**选一位你认识的**，或者自己成为团长。
               ⚠️ 「本单没有团长就送不到工位」这句必须放在**为什么必须选**的语境里
                  （前半句先说「无法提交」），否则会被读成「可以先不选，只是送不到」。
               ⚠️ 判据是 `!daily.leader && !isActiveLeader`，不是 `!daily.leader`：
                  **在职团长本人下单服务端是放行的**（自购单落 NULL 归属），
                  对团长说「无法提交」是纯假话。团长那一支走下面 `self-leader`。 -->
          <view v-if="!daily.leader && !isActiveLeader" class="leader-need">
            <text class="leader-need__title">你还没有选择团长</text>
            <text class="leader-need__text">
              请选一位<text class="leader-need__strong">你认识的</text>团长，或自己申请成为团长。
            </text>
            <text class="leader-need__why">
              没有团长负责这一单就无法提交：团长只给自己团里的同事送餐，没人送就到不了你工位。
            </text>
            <view class="leader-need__acts">
              <view
                class="leader-need__btn leader-need__btn--main"
                hover-class="leader-need__btn--hover"
                @tap="goPickLeader"
              >
                <text>去选团长</text>
              </view>
              <view
                class="leader-need__btn leader-need__btn--ghost"
                hover-class="leader-need__btn--hover"
                @tap="goLeaderApply"
              >
                <text>自己成为团长</text>
              </view>
            </view>
          </view>
          <!-- ② 自团长本人下单（`daily.leader` 恒为 null：他自荐时 `team_leader_id` 落 null，
               系统也不允许跟随自己）。订单归 NULL —— 佣金要不要给，看**他自己有没有解锁**。
               ⚠️ 这句必须写在付款前：不写他就会以为「这单的返点被公司扣了」。
               ⚠️ 条件必须写全 `!daily.leader && isActiveLeader`：只写 `isActiveLeader`
                  会让「团长跟随了别人」（`leader` 有值 + `isActiveLeader` 也是 true）
                  落进这一支，把参团单说成自购单。
               ⚠️⚠️ **必须分两态**（2026-12-03 自购返点上线后，旧文案变成半真半假）：
                  已解锁的团长看到「不产生佣金」会以为被扣了钱，而钱其实**到账了**，
                  只是不涨晋级进度。两种口径必须分别说，不能合成一句含糊话。
                  已解锁那一支里「不计入晋级进度」**不能省**：钱到账、月单不涨，
                  不说清他就会认定系统算错或被人动了手脚。 -->
          <view v-else-if="!daily.leader && isActiveLeader" class="self-leader">
            <text class="self-leader__title">这是你的自购单</text>
            <!-- 已解锁：钱给，但不进晋级 -->
            <text v-if="selfUnlocked" class="self-leader__text">
              本单由你自己送到工位；会正常计佣金，但<text class="self-leader__strong"
                >不计入晋级进度</text
              >——月单只算团里其他人的订单。
            </text>
            <!-- 未解锁：钱不给（说的是旧的真话），下面再给一句出路 -->
            <text v-else class="self-leader__text">
              本单由你自己送到工位；自购订单不产生佣金，也不会从你已得的佣金里扣。
            </text>
            <!-- 未解锁的出路句。
                 ⚠️ 措辞写「过了截单」而不是「同事付了款就算」：后端解锁判据是
                    `SELF_UNLOCK_ORDER_STATUSES`（`cut_off` 及之后，**刻意不含 `paid`** ——
                    `paid` 可全额退款 ⇒ 零成本刷永久返点）。端上若写「成交/付款就算数」，
                    团长会在同事付款后的第二天发现自己的单还没计佣，又是一轮「公司说话不算」。
                    同一缺陷的另一个写法见同批后端 `leader-scope.ts` 那段注释。 -->
            <text v-if="!selfUnlocked" class="self-leader__text">
              邀请同事一起订：他们的订单过了截单（不可退款）就算数，之后你自己的自购单也能计佣金。
            </text>
          </view>
          <!-- ⚠️ 时刻来自响应（`daily.deliverAt`）—— 曾写死 `11:30`（PR-02 收口） -->
          <text class="pickup-row__hint">明天 {{ daily.deliverAt }} {{ deliverTail }}</text>
          <!-- ⚠️ 「找谁问」必须与页面上**真实存在的那个角色**对上（2026-12-03）：
               ① 已跟随团长 → 联系团长（原样）；
               ② 自购单（本人是团长、没跟随别人）→ 「微信直接联系团长」等于让他联系自己，
                  换成中性客服口径。措辞**只能是「联系客服」**：入口叫法随 `csMode` 三档变
                  （`wechat_kf` 档叫「在线客服」，见 `csEntryLabel`），协议/提示类文字一律用中性叫法，
                  否则同一屏两个叫法打架（裁定见 `mine.vue:182-185`，同款措辞见
                  `balance-detail.vue:93`）；
               ③ 普通人没选团长 → **整行不渲染**：这个人此刻不存在，写了就是
                  「让用户去联系一个没给出的人」（服务端同款判据见
                  `leader-scope.ts` 的 `pickContactLeader`）。而且下方引导卡已经给了出口，
                  这里再来一句只会重复。 -->
          <view v-if="daily.leader" class="pickup-row__tip">
            <text
              ><text class="abi abi-16">{{ I.info }}</text> 有问题？微信直接联系团长沟通</text
            >
          </view>
          <view v-else-if="isActiveLeader" class="pickup-row__tip">
            <text
              ><text class="abi abi-16">{{ I.info }}</text>
              有问题？在「我的」→「联系客服」反馈</text
            >
          </view>
        </view>

        <!-- 接收人信息（2026-11-18）：下单必填，团长据此认人送工位。
             档案有值则预填免改；提交时随订单落档，下次自动带出。 -->
        <view class="card">
          <text class="card__title">
            <text class="abi abi-16">{{ I.pin }}</text> 接收人信息
          </text>
          <text class="recipient-hint">填写一次，以后下单自动带出；团长照此送到工位</text>
          <view class="recipient-field">
            <text class="recipient-field__label"
              >称呼 <text class="recipient-field__req">*</text></text
            >
            <input
              ref="nameInput"
              v-model="recipientName"
              class="recipient-field__input"
              :class="{ 'recipient-field__input--error': showNameError }"
              type="text"
              :maxlength="32"
              placeholder="如：张三 / 小王"
              placeholder-class="recipient-field__ph"
              @blur="formTouched = true"
            />
          </view>
          <text v-if="showNameError" class="recipient-field__err">请填写接收人称呼</text>
          <view class="recipient-field">
            <text class="recipient-field__label"
              >工位 <text class="recipient-field__req">*</text></text
            >
            <input
              ref="stationInput"
              v-model="workstation"
              class="recipient-field__input"
              :class="{ 'recipient-field__input--error': showStationError }"
              type="text"
              :maxlength="64"
              placeholder="如：12层A区 / 前台"
              placeholder-class="recipient-field__ph"
              @blur="formTouched = true"
            />
          </view>
          <text v-if="showStationError" class="recipient-field__err">请填写工位</text>
        </view>

        <!-- 支付方式 -->
        <view class="card">
          <text class="card__title"
            ><text class="abi abi-16">{{ I.cash }}</text> 支付方式</text
          >
          <view class="pay-row">
            <text class="pay-row__name"
              ><text class="abi abi-16">{{ I['ok-circle'] }}</text> 微信支付</text
            >
            <text class="pay-row__dot">●</text>
          </view>
          <!-- ⭐ 提审自检清单 v1.2 第 4 条：对**用户权利的限制**必须「付款前」明示。
               事后写在取消页 / 订单详情 / 协议里都不算 —— 审核看的是「用户按下付款那一刻
               知不知道这单截单后不能自助退」。此前本页只有倒计时与「本场已截单」，
               付款前 0 处说明，判定不通过（2026-09-25 补）。 -->
          <text class="pickup-row__hint">
            <text class="abi abi-16">{{ I.info }}</text>
            {{ cutoffRefundHint }}
          </text>
        </view>

        <view v-if="isBlocked" class="pay-block">
          <text class="pay-block__reason">{{ blockedText }}</text>
          <text class="pay-block__ok">{{ SALES_PAUSED_UNAFFECTED_NOTICE }}</text>
        </view>
        <button
          class="btn-primary"
          :class="{ 'is-disabled': !canSubmit }"
          hover-class="btn-primary--hover"
          :disabled="!canSubmit"
          @tap="submit"
        >
          {{ submitting ? '提交中…' : daily.canOrder ? `确认支付 ¥${payText}` : blockedText }}
        </button>
      </block>

      <button
        v-if="daily.existingOrderNo"
        class="btn-primary btn-primary--ghost"
        hover-class="btn-primary--hover"
        @tap="goDetail(daily.existingOrderNo)"
      >
        查看订单
      </button>
    </template>
  </view>
</template>

<script setup lang="ts">
/**
 * P3 · 下单确认
 *
 * ⭐ 版式基准 = prototype/index.html renderP3（2026-09-18 裁定「19 页逐页对齐原型」）：
 *   警示红倒计时横幅 → 套餐清单卡（菜名 + 来自：供应商，份数 × 单价 = 合计）→
 *   配送信息卡（跟随团长 · 明天 11:30 统一分发）→ 支付方式卡 → 确认支付。
 *   与原型的差异：备注输入**已移除**（交付铁律 · 用户侧下单字段仅「份数」一项，
 *   份数 stepper 收进套餐卡标题行（原型放在 P1，此处保留便于直接改数）。
 *
 * 验收要点（M1 标准 2 / 4）：
 *   · 下单 → 支付成功 → 支付结果页 → 订单详情，状态 pending_pay → paid
 *   · 同一幂等键重复下单只产生一单
 *
 * 幂等键策略（§1.4）：
 *   进页面生成一次并在「同一意图」内复用 —— 网络超时重试复用**同一个键**，
 *   真正的重复提交才会被服务端拦成 `10006`；
 *   但若服务端**已受理且业务拒绝**（如截单、超份数），该键在 KV 中仍是占位状态
 *   （服务端刻意保留 10 分钟作为锁），故此时**换发新键**，避免用户无法重试。
 */
import { computed, ref, watch } from 'vue';
import { onBackPress, onLoad, onUnload } from '@dcloudio/uni-app';
import type { CreateOrderResult, HomeDailyResult } from '@abox/shared-types';

import { fetchAvailableCoupons } from '@/api/coupon';
import type { AvailableCouponItem } from '@/api/coupon';
import { fetchDaily } from '@/api/meal';
import { createOrder } from '@/api/order';
import { ApiError, CODE_LEADER_REQUIRED, CODE_SALES_PAUSED } from '@/api/request';
import { toastApiError, useRequest } from '@/composables/use-request';
import { useCountdown } from '@/composables/use-countdown';
import { useSubscribeMessage } from '@/composables/use-subscribe-message';
import { useWechatPay } from '@/composables/use-wechat-pay';
import { ORDER_MAX_QUANTITY, SALES_PAUSED_UNAFFECTED_NOTICE } from '@/constants';
import { useUserStore } from '@/stores/user';
import { fenToYuan, formatCutoffTime, uuid } from '@/utils/format';
import {
  buildUrl,
  navigateBack,
  navigateTo,
  pageQuery,
  redirectTo,
  switchTab,
} from '@/utils/router';
import { ABOX_ICON_CHARS as I } from '@abox/shared-utils';

const { run, loading } = useRequest();
const { remainSec, start } = useCountdown();
const { pay } = useWechatPay();
const subscribe = useSubscribeMessage();

const daily = ref<HomeDailyResult | null>(null);
const quantity = ref(1);
const submitting = ref(false);
const errorHint = ref('请返回首页重试');
const userStore = useUserStore();

/**
 * 登录人本人的两个标志，都由服务端在 U1 出参里**现算**：
 *   · `isActiveLeader` —— 本人是不是在职团长
 *   · `selfUnlocked`   —— 本人的自购单是否已开始计佣（规则见下面 `selfUnlocked` 注释）
 *
 * 为什么要 `isActiveLeader` 这个字段，而不是看 `daily.leader` 是否为空：
 *   在职团长本人下单是**放行**的（自购单，归属落 NULL）。而他的 `daily.leader`
 *   恒为 null —— 自荐时 `team_leader_id` 就写 null，系统也不允许跟随自己。
 *   ⇒ 只判 `!daily.leader` 会把「自团长每次下单都被要求去选团长」，恰恰把
 *     用户拍板的主路径（陌生人大概率自己当团长）做反。
 *
 * ⚠️ 2026-12-03：契约已落地，`HomeDailyResult` 上两者都是**必填**，原先那个
 *    `HomeDailyResult & { isActiveLeader?: boolean; selfUnlocked?: boolean }` 交叉类型
 *    **已删除** —— 「字段永远可选」是技术债的一种形态：它逼端上永远为「后端可能没下发」
 *    写兜底，而下一个改口径的人会把它当历史包袱删掉，届时默认方向就靠运气了。
 *    契约里有了就按必填接。（两个 computed 里仍写 `=== true`，那是**判据**不是兜底，
 *    理由见各自注释，别当重复代码删。）
 * ⚠️ 也不用本地 `leaderStore.isLeader`：那是登录时派生的本地快照，服务端把他停职后
 *    本地仍是 true（首页每次进来的 `syncLeader` 就是在纠这个偏差）。服务端现算的这一份
 *    才只有一处真源；本地那份只负责「团长 tab 显不显示」。
 */

/**
 * 本人是不是在职团长
 *
 * `=== true` 而不是真值判断 —— ⚠️ 这**不是**「防御缺字段」（字段已是契约必填），
 * 而是**决定错误类型**：`undefined`（`daily` 首帧为 null / 灰度期拿不到）落 `false`
 * 时的后果是「多给一个入口」；落 `true` 的后果是「对普通人渲染『你可以自购』」。
 * 方向由代价决定，所以字段变必填**不构成**删掉 `=== true` 的理由。
 */
const isActiveLeader = computed(() => daily.value?.isActiveLeader === true);

/**
 * 自购返点是否已解锁 —— **团长本人 + 已解锁**两个条件都成立才算
 *
 * 规则（后端 `leader-scope.ts` · `SELF_UNLOCK_ORDER_STATUSES`）：在职团长拉到
 * **≥1 笔他人订单过了截单**（`cut_off` 及之后，**刻意不含 `paid`** —— `paid` 可全额退款
 * ⇒ 付费即解锁等于零成本刷永久返点）后，本人的自购单也开始计佣金，且**永久解锁**。
 * 但这条佣金**不计入晋级月单**（防刷费率），故卡片文案必须两态分开说。
 *
 * 还有一个容易误判的细节：`daily.selfUnlocked` 是**只读探测**（U1 是 GET，不写库），
 * 取值是「`self_unlocked_at` 有值 **或** 现算命中一笔他人成交」 ⇒ 「早就拉了同事、
 * 但自己还没确认过任何自购单」的团长**也会拿到 `true`**。这不是错，端上照它渲染
 * 「会正常计佣金」是对的；别拿「他还没走过一次自购计佣」去反推 `false`。
 *
 * ⚠️ **字段已必填，但这两个 `=== true` 不是「防御缺字段」，而是「决定错误类型」**：
 *    兜底方向选错，代价就是一个更贵的谎（见下面第二条）。所以「字段都已经必填了、
 *    为什么还判 `=== true`」**不构成删除理由** —— 想删之前先把下面三条读完。
 *
 * ⚠️ 两个 `=== true` 都不能省，且理由各不相同：
 *    · `isActiveLeader` —— 服务端对**停职团长**算出来的 `selfUnlocked` 恒为 `false`
 *      （口径 `isLeaderActive(status) && …`）。两个都判 = 对「身份失效」多一层独立校验：
 *      将来某一版只改了其中一个，端上也不会突然对着一个停职团长渲染「这单计佣金」。
 *    · `selfUnlocked` —— 灰度 / 回滚期间拿不到（`undefined`）时落进「未解锁」那一支。
 *      那一支说的是旧的真话（本单不产生佣金），哪怕实际已解锁也只是「少说了好消息」；
 *      反过来兜底成已解锁就是「承诺了没到账的钱」，属于更贵的错。
 *    · `daily` 首帧为 `null` ⇒ 两个 false ⇒ 未解锁那一支；此时整页还在骨架/空态
 *      （模板头部 `v-if="loading && !daily"` / `v-else-if="!daily"`），这张卡根本没渲染，
 *      所以不存在「先闪一句不产生佣金再改口」。
 */
const selfUnlocked = computed(
  () => daily.value?.isActiveLeader === true && daily.value?.selfUnlocked === true,
);

/** 卡头身份标签：跟随团长 / 团长自购 / 待选择团长（三态与模板一致） */
const shipModeLabel = computed(() => {
  if (daily.value?.leader) return '跟随团长';
  return isActiveLeader.value ? '团长自购' : '待选择团长';
});

/**
 * 送达人是谁 —— 自购单的送达人**就是他本人**
 *
 * ⚠️ 自购分支里卡片已写「本单由你自己送到工位」，下面这行若仍写「由团长统一派送」，
 *    同一块里出现两个不同的送达人 ⇒ 看起来像 bug（而这正是用户拍板的主路径）。
 */
const deliverTail = computed(() =>
  isActiveLeader.value && !daily.value?.leader ? '由你自己送到工位' : '由团长统一派送，送到工位',
);

/** 接收人信息（下单必填）：档案有值则预填，用户可改，提交时随订单回写档案 */
const recipientName = ref('');
const workstation = ref('');
/** 进入页面时的字段快照（预填后记录）：返回拦截据此判断"是否真的改过"，避免预填被误判 */
let initialForm = { name: '', station: '', qty: 1 };
const leavingConfirmed = ref(false);
const nameInput = ref<{ focus: () => void } | null>(null);
const stationInput = ref<{ focus: () => void } | null>(null);

/**
 * ⭐ 微信小程序**不支持** `onBackPress`（仅 App/H5 生效）—— 所以这里用微信原生
 * `wx.enableAlertBeforeUnload` 兜住「填了一半返回」：别人怎么做我们就怎么做，
 * 原生弹窗的按钮文案/位置与微信一致，不自己造模态框。
 * 平台探测沿用 `use-customer-service.ts` 的 globalThis 范式（TS 无 wx 类型、H5 上不存在）。
 * 基础库 2.12.0 起支持；低版本拿不到 API 时静默降级，不阻断下单。
 */
interface LeaveGuardApi {
  enableAlertBeforeUnload?: (o: {
    message: string;
    success?: () => void;
    fail?: () => void;
  }) => void;
  disableAlertBeforeUnload?: () => void;
}

function leaveGuardApi(): LeaveGuardApi | null {
  const scope = globalThis as unknown as { wx?: LeaveGuardApi };
  return scope.wx ?? null;
}

/** 是否真的改过（用预填后的快照对比，档案预填不算编辑） */
const formDirty = computed(
  () =>
    recipientName.value !== initialForm.name ||
    workstation.value !== initialForm.station ||
    quantity.value !== initialForm.qty,
);

let wxGuardOn = false;

/** 提交/支付流转或页面卸载时撤掉返回询问，避免拦住正常离开 */
function disableLeaveGuard(): void {
  if (!wxGuardOn) return;
  leaveGuardApi()?.disableAlertBeforeUnload?.();
  wxGuardOn = false;
}

watch(formDirty, (now) => {
  if (submitting.value || leavingConfirmed.value) return;
  const api = leaveGuardApi();
  if (!api?.enableAlertBeforeUnload) return;
  if (now && !wxGuardOn) {
    api.enableAlertBeforeUnload({
      message: '你改的份数或收件信息还没提交，确定要离开吗？',
      success: () => {
        wxGuardOn = true;
      },
      fail: () => {
        wxGuardOn = false;
      },
    });
  } else if (!now) {
    disableLeaveGuard();
  }
});

onUnload(() => {
  disableLeaveGuard();
});

/** 接收人信息是否已填（trim 后非空）—— 必填校验，防止空格糊弄过去 */
const recipientReady = computed(() => !!recipientName.value.trim() && !!workstation.value.trim());

/**
 * 就地校验：用户点过提交或字段失焦后才亮红字，避免一进页面就满屏红。
 * 字段填上后 showXxxError 自动变 false，红字随之消失。
 */
const formTouched = ref(false);
const showNameError = computed(() => formTouched.value && !recipientName.value.trim());
const showStationError = computed(() => formTouched.value && !workstation.value.trim());

/** 下单幂等键（同一意图内复用） */
let orderIdemKey = '';
/** 支付幂等键（U7 独立作用域 `idem:pay:*`） */
let payIdemKey = '';

const countdownText = computed(() => {
  const s = Math.max(0, remainSec.value);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(sec)}`;
});

const unitPriceText = computed(() => fenToYuan(daily.value?.priceFen ?? 0));
const totalFen = computed(() => (daily.value?.priceFen ?? 0) * quantity.value);
const totalText = computed(() => fenToYuan(totalFen.value));

/**
 * 代金券（2026-10-23）：**自动选用本单抵扣最多的那张**，不做「选券」控件
 *
 * ⚠️ 为什么不让用户自己选：
 *   ① 交付铁律 —— 用户侧表单必要字段**仅「份数」一项**，选券控件是第二个输入项，
 *      与「极简下单」直接冲突；
 *   ② 选券没有真实收益：自动取最大抵扣，用户手动选**不可能选出更优的结果**；
 *   ③ 「留着以后用」在一期不成立 —— 券按有效期排序消耗并不会更划算。
 *
 * ⚠️ 门槛判定**一律问服务端**（`/coupon/my-available?totalFen=`）：
 *    端上自己算门槛就是第二份判据，迟早漂移成「页面说能用、下单报门槛不足」。
 *    故改份数 → 重新问一次服务端（金额变了，可用性可能变）。
 *
 * ⚠️ 券是**辅助**：接口失败只记日志、不打断下单（无券时按原价继续）。
 */
const coupons = ref<AvailableCouponItem[]>([]);

const bestCoupon = computed<AvailableCouponItem | null>(() => {
  const ok = coupons.value.filter((c) => c.applicable && c.discountFen > 0);
  if (!ok.length) return null;
  return ok.reduce((a, b) => (b.discountFen > a.discountFen ? b : a));
});

const discountFen = computed(() => bestCoupon.value?.discountFen ?? 0);
const discountText = computed(() => fenToYuan(discountFen.value));
/** 应付 = 总额 − 券抵扣（与服务端 `payAmountFen` 同口径） */
const payFen = computed(() => Math.max(0, totalFen.value - discountFen.value));
const payText = computed(() => fenToYuan(payFen.value));

async function loadCoupons(): Promise<void> {
  if (!daily.value || totalFen.value <= 0) {
    coupons.value = [];
    return;
  }
  try {
    // ⚠️ 与其它调用点同口径：一律经 `useRequest.run()`（带登录态保障与统一错误形态），
    //    不裸调 api —— `mp:no-bare-call` 门禁就是守这条的。
    coupons.value = await run(() => fetchAvailableCoupons(totalFen.value));
  } catch (e) {
    // 券是辅助能力：拿不到就按无券继续，绝不阻断下单
    console.warn('[order-create] 可用券读取失败，按无券继续', e);
    coupons.value = [];
  }
}

watch(totalFen, () => {
  void loadCoupons();
});
/**
 * 能否提交（2026-10-03 变更）
 *
 * ⚠️ 原判据含 `!existingOrderNo`：一人一日一单时用来堵重复提交。放开多单后它会导致
 *    「已订一单的人永远付不了第二单」，故移除 —— 重复提交改由 `Idempotency-Key`
 *    拦（同一键回放 → 10006），换键下单是用户的新意图。
 */
const canSubmit = computed(
  () => !!daily.value?.canOrder && !submitting.value && recipientReady.value,
);

/**
 * 不可下单时**按钮为什么要禁用**（W1 §13.2）
 *
 * ⚠️ 按钮保持**渲染并置灰**，不隐藏 —— 隐藏会让人以为今天本来就没开团，转而去问团长，
 *    把运营决策导致的客诉转成团长的。
 * ⚠️ 文案取服务端下发的 `daily.reason`（已含原因），不要端上自己组织 ——
 *    原本这里写死的「本场已截单」在停售场景是错的：原因根本不是截单。
 */
const blockedText = computed(() => daily.value?.reason?.trim() || '当前不可下单');

/**
 * 是否处于「被拦住」态（W1 §13.2）
 *
 * ⚠️ 这里**不能写 `reason === 'sales_paused'`**：本字段是服务端下发的**中文原因**
 *    （`home.dto.ts` 的「不可下单原因文案」），不是枚举码 —— 写成等值匹配去区分成因，
 *    等于把服务端语义拷一份到端上：服务端一改口径就**静默失配**（恒 false，分支不进，
 *    页面只是少一句话，构建 / 类型 / e2e 全不红）。这正是判据 W1-UI-5 禁的那一类写法。
 *    ⚠️ 同名不同义：`api/order.ts` 里取消单的 `reason === 'other'` 是**端上自己**的枚举、
 *    属**请求入参**，与本字段无关 —— 判据按变量名扫会误伤那一处，必须限定到 `daily.reason`。
 *    可靠的停售信号只有 U6 下单返回的 **`60009`**（⚠️ 不是 `60010`，那是「某栋楼停用」）。
 *
 * ⚠️ 「已下订单不受影响」在**任何**被拦场景下都成立（停售 / 截单 / 未开团都不动历史单），
 *    故统一展示（判据 W1-UI-4 要求的停售态分支必然包含它）。
 */
const isBlocked = computed(() => !!daily.value && !daily.value.canOrder);

/**
 * 已订概览文案（与首页 P1 同一口径）
 *
 * ⚠️ 后端未下发聚合字段时（如线上仍是旧版 API）退化成只报单数 —— 直接插值
 *    `existingQuantity` 会渲染出「已订 份」这种空档。
 */
/**
 * 「截单后不能自助退」的说明 —— **时刻从响应取**，端上不写死
 *
 * ⭐ 2026-10-07 整体复查⑰：此句原写死「截单后（T-1 24:00）」（与首页横幅同一族）。
 *    `cutoffAt` 由服务端按生效时间轴派生且**后台可改**，写死就是第二份时刻定义。
 *    ⚠️ 取不到时**退化成不含时刻的表述**（「截单后…」），而不是回落写死的 24:00 ——
 *       回落值等于把同一个缺陷换个位置留下。
 */
const cutoffRefundHint = computed(() => {
  // ⭐ 2026-12-14：用 `formatCutoffTime`（`00:00` → `24:00`）。
  //    原 `formatTime` 会写成「T-1 00:00」，比实际的「T-1 24:00」早了整整一天。
  const t = formatCutoffTime(daily.value?.cutoffAt);
  const when = t && t !== '--' ? `截单后（T-1 ${t}）` : '截单后';
  return `${when}订单进入备货流程，不支持自助退款，需由团长发起代退申请，平台审批后原路退回。`;
});

const orderedSummary = computed(() => {
  const n = daily.value?.existingOrderCount ?? 0;
  const q = daily.value?.existingQuantity ?? 0;
  if (q > 0) return `你今日已订 ${q} 份（${n} 单）`;
  return '你今日已订 1 单';
});

/**
 * 「还没有团长」的两句引导（`30026 LEADER_REQUIRED`）
 *
 * ⚠️ 不直接展示 `e.message`：服务端的 message 是排障口径（「缺少团长归属」这类），
 *    用户看完不知道下一步做什么。端上要给的**只有动作** —— 选团长 / 自己成为团长。
 * ⚠️ 两个成因的**处置动作相同**（都是去选团长），差别只在「为什么要重选」：
 *    · `select_leader`   从没选过
 *    · `leader_inactive` 选过，但那位已不再服务本楼（停职 / 换楼）
 *    ⇒ 文案分两句（本常量处），**动作的字面**也分两处（`leaderPickLabel`）：
 *      从没选过的人看到「去选团长」，选过的人看到「重新选团长」。
 *      两处判据都只看同一个 `action`，不要各自另写一套条件。
 */
const LEADER_REQUIRED_SELECT = '请先选择你认识的团长，或自己申请成为团长后再下单。';
const LEADER_REQUIRED_INACTIVE = '你之前选择的团长已不再服务本楼，请重新选择团长或自己成为团长。';

function leaderRequiredText(action: unknown): string {
  return action === 'leader_inactive' ? LEADER_REQUIRED_INACTIVE : LEADER_REQUIRED_SELECT;
}

/**
 * 第一条出路（选团长）的**字面**同样随成因变 —— 判据与上面那句文案**必须同源**
 *
 * ⚠️ `leader_inactive` 的人**明明选过**（他选的那位停职 / 换楼了）。
 *    对他说「去选团长」等于说「你没选过」，他会以为系统把他的选择弄丢了 ——
 *    而他真正需要的是**重新**选一位。故这一支必须写「重新选团长」。
 * ⚠️ 第 2 项（自己成为团长）两支共用：停职这件事不改变「要不要自荐」的语义。
 */
function leaderPickLabel(action: unknown): string {
  return action === 'leader_inactive' ? '重新选团长' : '去选团长';
}

/**
 * 弹「还没团长」的**两条出路** —— `action` 取自 `ApiError.payload.action`（服务端下发）
 *
 * ⚠️ 入参按 `unknown` 收、只认等值匹配：契约目前是
 *    `'select_leader' | 'leader_inactive'`，将来服务端加第三个成因时，
 *    这里必须**仍有出口**（回落第一句），而不是把一个没识别到的值渲染成半截弹窗。
 *
 * ## 为什么从 `showModal` 改成 `showActionSheet`（2026-12）
 *
 * 原弹窗只有一个「去选团长」，而文案写的是「或自己申请成为团长」——**说了不给**。
 * 补第二个出口时不能直接把 `cancelText` 改成「自己成为团长」：
 * `showModal` 只有 confirm / cancel 两个按钮，而 `cancelText` 是**唯一的退出通道**
 * （「我今天先不下单」也是个合法选项）。占掉它，弹窗就再没有"什么都不做"的出口了；
 * 而且微信里 Android 返回键也映射成 cancel ⇒ 用户按返回会被直接跳去申请页 —— 那不是引导，是劫持。
 * 故改用条目式弹层：两条出路 + 系统自带的「取消」（=稍后再说）。
 * 同款处置先例见 `pages/mine/mine.vue`（设置弹窗「showModal 装不下条目 ⇒ 改 actionSheet」）。
 *
 * ## 主次靠顺序，不靠颜色
 *
 * 第 1 项是主路径（同事邀请进来的人，本楼已有他认识的团长）；第 2 项「自己成为团长」是兜底。
 * 第 1 项的**字面随成因变**（见 `leaderPickLabel`）：文档里的「去选团长」只对从没选过的人成立。
 *
 * ⚠️ 申请入口复用 `goLeaderApply`（与首页 `card3` 同一个 `navigateTo('/pages/leader-apply/…')`），
 *    不另造第三个跳法（跳法多一处，改路由名时必漏一处）。
 */
function promptSelectLeader(action: unknown): void {
  uni.showActionSheet({
    // 微信只认 `alertText`（`title` 在小程序端被忽略）；非小程序端两者都生效、文案互补不重复
    title: '需要先选团长',
    alertText: leaderRequiredText(action),
    itemList: [leaderPickLabel(action), '自己成为团长'],
    success: ({ tapIndex }) => {
      if (tapIndex === 0) goPickLeader();
      else if (tapIndex === 1) goLeaderApply();
    },
    /**
     * ⚠️ **取消必须静默** —— 这个 `fail` 里绝不许出现 toast / 任何提示。
     *
     * `showActionSheet` 被取消时走的不是 `success` 而是 `fail`
     * （`errMsg = 'showActionSheet:fail cancel'`）：点「取消」和按微信返回键都算。
     * 那是用户**明确的意思**，此时补一句「操作失败」等于骂人。
     *
     * 其它失败（弹层被别的弹层占住、调用时机不对等）同样不提示：两条出路仍在页内
     * `leader-need` 卡上，弹层没弹出来时再补一句只会制造噪音 ⇒ 这里只留诊断日志，不接任何 UI。
     */
    fail: (err: unknown) => {
      const errMsg = String((err as { errMsg?: string } | undefined)?.errMsg ?? '');
      if (errMsg.includes('cancel')) return;
      console.warn('[order-create] 选团长引导弹层未能打开（出路仍在页内引导卡上）', errMsg);
    },
  });
}

/**
 * 「去选团长」→ 回首页，由首页自动打开选团长弹层
 *
 * ⚠️ 用 `reLaunch`（`switchTab`）而不是 `navigateBack`：用户可能是从分享卡片
 *    直达本页的，页面栈里根本没有首页 —— 返回就是「点了没反应」。
 * ⚠️ 带 `pickLeader=1` 而不是本页自己弹：弹层候选池来自**首页**的 `daily.leaders`，
 *    本页没有那份数据；`/home/daily` 再拉一次就等于同一条数据两处请求。
 */
function goPickLeader(): void {
  switchTab(buildUrl('/pages/index/index', { pickLeader: 1 }));
}

/** 「自己成为团长」→ 与首页同一个申请入口（免审核，立即上岗） */
function goLeaderApply(): void {
  navigateTo('/pages/leader-apply/leader-apply');
}

function decQuantity(): void {
  if (quantity.value > 1) quantity.value -= 1;
}

function incQuantity(): void {
  if (quantity.value < ORDER_MAX_QUANTITY) quantity.value += 1;
}

async function load(mealDate: string): Promise<void> {
  try {
    const d = await run(() => fetchDaily(mealDate || undefined));
    daily.value = d;
    start(d.countdownSec);
    await loadCoupons();
  } catch (e) {
    if (e instanceof ApiError) errorHint.value = e.message;
    toastApiError(e);
  }
}

/**
 * 提交订单并唤起支付
 *
 * ⚠️ 支付失败/取消**不改订单状态**：订单已落库为 `pending_pay`，
 *    一律跳支付结果页，由用户在结果页选择「重新支付」或稍后从订单详情继续。
 */
async function submit(): Promise<void> {
  const d = daily.value;
  if (!d || !canSubmit.value) {
    if (d?.canOrder && !recipientReady.value) {
      formTouched.value = true;
      // 聚焦第一个空字段，就地红字同时亮起（比单纯 toast 更明确）
      const which = !recipientName.value.trim() ? 'name' : 'station';
      const target = which === 'name' ? nameInput.value : stationInput.value;
      target?.focus();
      uni.showToast({
        title: which === 'name' ? '请填写接收人称呼' : '请填写工位',
        icon: 'none',
      });
    }
    return;
  }

  submitting.value = true;
  // 已进入提交/支付流程：撤掉返回询问，别在跳转支付时弹「放弃编辑？」
  disableLeaveGuard();

  /**
   * ⭐ 2026-11-18：下单这一下顺手请求三个订阅授权
   *
   * 位置必须在**第一个 `await` 之前**：微信只允许在用户点击的同步流程里弹授权框，
   * 先 await 网络请求就会 `fail can only be invoked by user TAP gesture`。
   * 模板清单由 `onLoad` 的 `preload()` 提前缓存，故此处可同步调用。
   *
   * 为什么是这三个：
   * · `cutoff_remind` —— 明天忘了下单时提醒（一次性授权，本单授权只能收一条）
   * · `building_suspend_fulfill` / `building_suspend_refund` —— 楼宇停供只拦新单、
   *   存量继续履约，用户**必须被告知**，否则饭没送来而他以为照常
   *
   * 微信一次最多 3 个 tmplIds，这里正好用满。授权失败/用户拒绝都**不影响下单**。
   */
  subscribe.requestFor(
    ['cutoff_remind', 'building_suspend_fulfill', 'building_suspend_refund'],
    (results) => {
      console.log('[subscribe] order-create', results);
    },
  );

  try {
    let created: CreateOrderResult;
    try {
      created = await run(() =>
        createOrder(
          {
            mealDate: d.mealDate,
            quantity: quantity.value,
            // 接收人信息（端上必填；服务端落订单快照并回写档案）
            recipientName: recipientName.value.trim(),
            workstation: workstation.value.trim(),
            // 自动选中的券（无券时不传，服务端按无券处理）
            couponCode: bestCoupon.value?.code || undefined,
          },
          orderIdemKey,
        ),
      );
    } catch (e) {
      // 服务端已受理并拒绝（业务码 > 0）→ 换发新键，让用户可以改条件后重试
      if (e instanceof ApiError && e.code > 0) orderIdemKey = newOrderKey();
      throw e;
    }

    try {
      await pay(created.orderNo, payIdemKey);
    } catch (e) {
      console.warn('[order-create] 支付未完成，订单保留为待支付', e);
    }

    redirectTo(buildUrl('/pages/pay-result/pay-result', { orderNo: created.orderNo }));
  } catch (e) {
    // 30026 · 下单必须已有团长（2026-12-03 新增业务规则）——
    // 端上在这里给**唯一出口**（去选团长），而不是抛一句 toast 让人自己想办法。
    if (e instanceof ApiError && e.code === CODE_LEADER_REQUIRED) {
      const payload = e.payload as { action?: string | null } | null;
      promptSelectLeader(payload?.action);
      return;
    }
    // W1 · SALES_PAUSED：与「某栋楼停用」那个相邻码是两码事，别把停售落到楼宇分支上
    if (e instanceof ApiError && e.code === CODE_SALES_PAUSED) {
      uni.showToast({
        title: `${e.message} ${SALES_PAUSED_UNAFFECTED_NOTICE}`,
        icon: 'none',
        duration: 3000,
      });
    } else {
      toastApiError(e);
    }
  } finally {
    submitting.value = false;
  }
}

/** 换发新的下单幂等键（服务端已受理并拒绝的场景使用，避免被占位锁挡住重试） */
function newOrderKey(): string {
  return uuid();
}

/**
 * App / H5 的返回拦截（微信小程序不触发 onBackPress，那边走上面的原生 wx guard）。
 * ⚠️ 微信端若环境里存在 wx，直接放行让原生弹窗处理，避免两处各弹一次。
 */
onBackPress(() => {
  if (leaveGuardApi()) return false;
  if (submitting.value || leavingConfirmed.value) return false;
  if (!formDirty.value) return false;
  uni.showModal({
    title: '放弃这次填写？',
    content: '你改的份数或收件信息还没提交，返回后不会保留。',
    confirmText: '放弃并返回',
    cancelText: '继续填写',
    success: (res) => {
      if (res.confirm) {
        leavingConfirmed.value = true;
        navigateBack();
      }
    },
  });
  return true; // 拦截默认返回，等用户在弹窗里选
});

function goHome(): void {
  navigateBack();
}

function goDetail(orderNo: string): void {
  navigateTo(buildUrl('/pages/order-detail/order-detail', { orderNo }));
}

onLoad((options) => {
  const query = options as Record<string, unknown>;
  const mealDate = pageQuery(query, 'mealDate');
  // P1 首页 stepper 带入的份数（原型交互：P1 选份数 → P3 确认）；非法值回落 1
  const qtyRaw = Number(pageQuery(query, 'qty'));
  if (Number.isFinite(qtyRaw) && qtyRaw >= 1) {
    quantity.value = Math.min(Math.floor(qtyRaw), ORDER_MAX_QUANTITY);
  }
  // 预填接收人档案（填过就有，免重复填；用户仍可改，提交时回写）
  recipientName.value = userStore.info?.recipientName ?? '';
  workstation.value = userStore.info?.workstation ?? '';
  // 预填完成后记录快照，作为返回拦截的"原始值"基准
  initialForm = {
    name: recipientName.value,
    station: workstation.value,
    qty: quantity.value,
  };
  orderIdemKey = uuid();
  payIdemKey = uuid();
  // 预加载订阅模板清单：`requestSubscribeMessage` 只能在点击的同步流程里调，
  // 点击那一刻再去 await 拉清单，手势窗口已经关了（见 use-subscribe-message 头注）
  void subscribe.preload();
  void load(mealDate);
});
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding-bottom: 60rpx;
  box-sizing: border-box;
}

// ---- 倒计时横幅（P3 原型 = 警示红底） ----
.countdown {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: $space-3 $space-4;
  background: $c-text;
  color: $c-bg;
  border-radius: 0 0 36rpx 36rpx;
  text-align: center;

  &--warn {
    background: $c-warning;
  }

  &__label {
    font-size: $fs-caption;
    opacity: 0.92;
  }

  &__num {
    margin-top: $space-1;
    font-size: 36rpx;
    font-weight: bold;
    color: $c-gold-fg;
    letter-spacing: 2rpx;
    font-family: monospace;
  }
}

// ---- 卡片 ----
.card {
  margin: $space-3 $space-4 0;
  padding: $space-4;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  box-shadow: 0 2rpx 8rpx rgba(110, 84, 53, 0.06);

  &__hd {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: $space-2;
  }

  &__title {
    display: block;
    font-size: $fs-h2;
    font-weight: bold;
    letter-spacing: 1rpx;
    color: $c-text;
  }
}

// ---- 接收人信息（下单必填）----
.recipient-hint {
  display: block;
  margin: $space-2 0 $space-3;
  font-size: $fs-caption;
  color: $c-text-weak;
}

.recipient-field {
  display: flex;
  align-items: center;
  padding: $space-2 0;

  &__label {
    width: 130rpx;
    flex-shrink: 0;
    font-size: $fs-body;
    color: $c-text;
  }

  &__req {
    color: $c-gold-deep;
  }

  &__input {
    flex: 1;
    min-width: 0;
    height: 72rpx;
    padding: 0 $space-3;
    background: $c-bg;
    border: 1px solid $c-border;
    border-radius: $radius-md;
    font-size: $fs-body;
    color: $c-text;

    &--error {
      border-color: $c-warn-fg;
    }
  }

  &__err {
    display: block;
    margin: -$space-1 0 $space-1 130rpx;
    font-size: $fs-caption;
    color: $c-warn-fg;
  }

  &__ph {
    color: $c-text-weak;
  }
}

// ---- 套餐清单行 ----
.menu-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  padding: $space-2 0;
  border-bottom: 1px dashed $c-border-strong;

  &__name {
    font-size: $fs-body;
    color: $c-text;
  }

  &__from {
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}

.menu-total {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  margin-top: $space-3;
  padding-top: $space-3;

  &__calc {
    margin-bottom: $space-1;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__price {
    font-size: 60rpx;
    font-weight: bold;
    color: $c-text;
    line-height: 1.2;
  }

  // ---- 券抵扣（只读行） ----
  &__cut {
    display: flex;
    align-items: baseline;
    justify-content: flex-end;
    margin-bottom: $space-1;
  }

  &__cut-name {
    margin-right: $space-2;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  // 原价：划除（券抵扣后仍让用户看见「原本是多少」，避免以为涨价/算错）
  &__cut-origin {
    margin-right: $space-2;
    font-size: $fs-caption;
    color: $c-text-weak;
    text-decoration: line-through;
  }

  &__cut-amount {
    font-size: $fs-body;
    font-weight: bold;
    color: $c-ok-fg;
  }
}

// ---- 份数 stepper ----
.stepper {
  display: flex;
  align-items: center;

  &__btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 56rpx;
    height: 56rpx;
    background: $c-surface-2;
    border-radius: $radius-sm;
    color: $c-text;
    font-size: $fs-h2;

    &.is-disabled {
      opacity: 0.35;
    }
  }

  &__value {
    min-width: 80rpx;
    font-size: $fs-h2;
    font-weight: bold;
    text-align: center;
    color: $c-text;
  }
}

// ---- 配送信息 ----
.pickup-row {
  display: flex;
  align-items: center;
  justify-content: space-between;

  &__leader {
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }

  &__hint {
    display: block;
    margin-top: $space-1;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__tip {
    margin-top: $space-3;
    padding: $space-2 $space-3;
    background: $c-bg;
    border-radius: $radius-md;

    text {
      font-size: $fs-caption;
      color: $c-text-weak;
    }
  }
}

// ---- 「还没有团长」二选一引导（2026-12-03）----
// 金色调底 + 金棕描边，与首页「尚未选择团长」卡、弹层里「当前」标同一套 chip 语言；
// 不用左侧彩色竖条（那不是本项目的提示条语言，且细竖条当强调是典型的模板痕迹）。
.leader-need {
  margin-top: $space-2;
  padding: $space-3;
  background: $c-gold-bg;
  border: 1rpx solid $c-gold-bd;
  border-radius: $radius-md;

  &__title {
    display: block;
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }

  &__text {
    display: block;
    margin-top: $space-1;
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-text;
  }

  &__strong {
    font-weight: bold;
    color: $c-gold-fg;
  }

  /* 「为什么必须选」——比正文弱一档：它是理由，不是命令 */
  &__why {
    display: block;
    margin-top: $space-1;
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-text-weak;
  }

  &__acts {
    display: flex;
    gap: $space-2;
    margin-top: $space-3;
  }

  /* 触摸热区按 88rpx 给（WCAG 2.5.5）；两个按钮等宽，主操作靠配色区分而不是靠大小。
     用 flex 居中而不是 line-height：两枚里只有一枚有 1rpx 描边，行高居中会让它们差 1px 不对齐。 */
  &__btn {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    height: 88rpx;
    box-sizing: border-box;
    font-size: $fs-body;
    font-weight: bold;
    border-radius: $radius-pill;

    &--main {
      color: $c-bg;
      background: linear-gradient(135deg, $c-text 0%, $c-gold-deep 100%);
    }

    &--ghost {
      color: $c-text;
      background: $c-surface;
      border: 1rpx solid $c-gold-bd;
    }

    &--hover {
      opacity: 0.86;
    }
  }
}

// ---- 自团长本人下单（自购单）的说明（2026-12-03）----
// 刻意**不用** `leader-need` 那套金调底：金色在这里代表「有事要做」，
// 而自购单没有动作可做，只是一条要读的告知 ⇒ 次级面（surface-2）+ 普通描边，
// 视觉权重低于引导卡，但仍明显高于背景（这是与钱有关的说明，不能藏）。
// ⚠️ 两态共用这一套样式（已解锁「计佣但不进晋级」/ 未解锁「不计佣 + 出路」）：
//    两态是同一件事实的两面，换皮会让人以为是两个不同的东西。
.self-leader {
  margin-top: $space-2;
  padding: $space-3;
  background: $c-surface-2;
  border: 1rpx solid $c-border;
  border-radius: $radius-md;

  &__title {
    display: block;
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }

  &__text {
    display: block;
    margin-top: $space-1;
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-text-weak;
  }

  /* 「不计入晋级进度」—— 全卡唯一加粗处：钱到账、月单不涨的那一刻，
     他要能一眼抓到「这是规则，不是算错」。用正文色不用强调色，不做第二套强调语言。 */
  &__strong {
    font-weight: bold;
    color: $c-text;
  }
}

// ---- 支付方式 ----
.pay-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: $space-2 0;

  &__name {
    font-size: $fs-body;
    color: $c-text;
  }

  &__dot {
    font-size: $fs-body;
    font-weight: bold;
    color: $c-gold-fg;
  }
}

// ---- 无订单提示（左红边） ----
.guide {
  margin: $space-3 $space-4 0;
  padding: $space-2 $space-3;
  background: $c-surface-3;
  border-left: 6rpx solid $c-gold;
  border-radius: $radius-sm;

  &--warn {
    border-left-color: $c-warning;
  }

  &__text {
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-text-weak;
  }
}

// ---- 确认支付（金棕渐变大按钮） ----
.btn-primary {
  display: block;
  width: calc(100% - #{($space-4 * 2)});
  margin: $space-4 $space-4 0;
  padding: $space-3 0;
  background: linear-gradient(135deg, $c-text 0%, $c-gold-deep 100%);
  color: $c-bg;
  font-size: $fs-h2;
  font-weight: bold;
  letter-spacing: 4rpx;
  text-align: center;
  border: none;
  border-radius: $radius-pill;

  &::after {
    border: none;
  }

  &--hover {
    filter: brightness(1.08);
  }

  &--ghost {
    background: $c-surface;
    color: $c-text;
    border: 1px solid $c-text;
  }

  &.is-disabled {
    background: rgba(154, 139, 114, 0.2);
    color: $c-text-weak;
  }
}

.pay-block {
  display: flex;
  flex-direction: column;
  gap: 6rpx;
  padding: 20rpx 24rpx;
  margin-bottom: 20rpx;
  background: $c-surface;
  border-left: 4rpx solid $c-warn-fg;
  border-radius: 12rpx;

  // ⚠️ 停售文案现在是**动态句**（`今日暂停接单：{reason}`，reason 上限 255 字），
  //    不再是固定 15 字 ⇒ 必须允许换行并保留服务端原样（控制字符已在 JS 侧 trim）。
  &__reason {
    font-size: 26rpx;
    line-height: 1.6;
    color: $c-warn-fg;
    white-space: pre-wrap;
    word-break: break-word;
  }

  &__ok {
    font-size: 24rpx;
    color: $c-text-weak;
  }
}
</style>

<template>
  <view class="page">
    <!-- ⭐ 版式基准 = prototype/index.html renderP1（v4.10.0）：
         倒计时深棕横幅 → 套餐概念大卡 →（团长身份横幅）→ 跟随团长卡 → 无团长引导 → 一饭四菜 → 价格份数 → 立即预订 -->

    <!-- 倒计时横幅（深棕 · 金字 · 居中） -->
    <view v-if="daily" class="countdown">
      <text class="countdown__label">距离截单还剩</text>
      <text class="countdown__num">{{ countdownText }}</text>
      <!-- ⭐ 时刻从响应取（`daily.cutoffAt`）—— 曾写死 `24:00`（2026-10-07 复查⑰） -->
      <text v-if="cutoffTimeText" class="countdown__sub">{{ cutoffTimeText }} 后将无法下单</text>
    </view>

    <!-- 首屏骨架 -->
    <ab-loading v-if="loading && !daily" text="正在取今日组合" />

    <template v-else-if="daily">
      <!-- 套餐概念大卡（米金渐变） -->
      <view class="hero-card">
        <text class="hero-card__date">{{ mealDateCn }}</text>
        <view class="hero-card__pill">
          <text class="hero-card__pill-text">{{ heroSlogan }}</text>
          <text v-if="deliverLine" class="hero-card__pill-text hero-card__pill-text--func">
            <text class="abi abi-16">{{ I.clock }}</text> {{ deliverLine }}
          </text>
        </view>
      </view>

      <!-- 团长邀请提示条（⭐ 2026-12-01：分享卡片与海报二维码都落首页）
           ⭐⭐ 2026-12-08：**落地即自动跟随**。原口径「只做提示、点「跟随」才写归属」
             已被推翻 —— 真实场景是同事点开卡片就想跟着订，再让他点一下只是多一步流失。
             自动调用不会越过归身边界：`bindLeaderByInvite` 仍是「同楼才绑、跨楼只记推荐，
             归属由用户自己决定」的唯一判据，端上不重写第二份。
           ⚠️ 提示条保留，但它现在的职责变了 —— 它是**自动跟随失败时的重试入口**
             （跨楼 / 网络失败 / 团长刚停职）：成功即隐藏，失败留在页面上，
             点「跟随」才看到具体原因。 -->
      <view v-if="inviteVisible && inviteLanding" class="invite">
        <view class="invite__main">
          <text class="invite__title">{{ inviteLanding.leaderName }} 邀请你一起订</text>
          <text class="invite__sub">
            {{ inviteLanding.building || '本楼' }} · {{ inviteLanding.deliverAt }} 送到工位
          </text>
        </view>
        <view class="invite__btn" hover-class="invite__btn--hover" @tap.stop="joinInvite()">
          <text class="invite__btn-text">{{ inviteJoining ? '处理中' : '跟随' }}</text>
        </view>
        <text class="abi abi-16 invite__close" @tap.stop="dismissInvite">{{ I.close }}</text>
      </view>

      <!-- 团长身份横幅（L10：仅 isLeader=true 时显示 → 团长工作台 P11） -->
      <view
        v-if="leaderStore.isLeader"
        class="leader-banner"
        hover-class="leader-banner--hover"
        @tap="goWorkbench"
      >
        <text class="abi abi-deco-28 leader-banner__icon">{{ I.package }}</text>
        <view class="leader-banner__main">
          <text class="leader-banner__title">您是{{ leaderLevelLabel }}团长</text>
          <text class="leader-banner__sub">{{ myBuildingName }}</text>
        </view>
        <text class="leader-banner__chip">进入工作台 ›</text>
      </view>

      <!-- 跟随团长卡（⭐ 2026-11-29：归属由用户自己选 · 点此打开本楼团长列表）
           旧实现「未绑定就按楼取 id 最小的在职团长」已废止：真实故障里它把订单
           记给了种子假团长，真团长在「本楼订单」里查不到、佣金也发不出去。 -->
      <view v-if="daily.leader" class="card" hover-class="card--press" @tap="openLeaderPicker">
        <view class="leader-row">
          <view class="leader-row__left">
            <text class="leader-row__label">{{ leaderCardLabel }}</text>
            <text class="leader-row__name">{{ daily.leader.name || '本楼团长' }}</text>
            <text class="leader-row__building">{{ daily.leader.building }}</text>
            <text class="leader-row__source">{{ leaderSourceText }}</text>
          </view>
          <text class="leader-row__switch">更换 ›</text>
        </view>
      </view>

      <!-- 还没选团长、但本楼有人可选：给主动入口（不替用户挑人）
           ⭐ 2026-11-29：此处原盖着 `!leaderStore.isLeader`，团长根本看不到入口 ——
           而团长是叠加身份，服务端 `checkFollowTarget` 只拦「跟自已」，他在本楼
           别的团里参团是被允许的。候选池由服务端排除本人下发，端上不重复过滤。
           ⭐⭐ 2026-12-03 最终口径（team-lead 裁定 C）：**两种人都看这张卡，文案分叉**。
             · 普通人（`!isActiveLeader`）→ 「不选就提交不了」= 阻断说明，必须给。
             · 团长本人（`isActiveLeader`）→ 他**本来就是自购、不选也能下单**，
               所以绝不能对他说「请先选团长」（假话）。对他真正要判断的是
               **「这单的佣金交给谁」**：选了参团 → 佣金归那位团长；不选 → 归自己
               （自购，两态见 `order-create.vue` 自购说明卡）。
               故对他的文案是**陈述后果**、不是祈使句，并且必须写全三件事：
               ① 选谁 ⇒ 佣金归谁；② 不选也行（这是选项不是任务）；③ 不选时这单怎么走。
           ⚠️ 两句**不共用**：同一个动作，普通人问的是「能不能下单」，团长问的是
              「钱归谁」—— 合成一句必然有一半是假话。两处文案各自的注释都写死了这一点。
           ⚠️ 团长这一支同时是 11-29 裁定的**唯一入口**：`order-create` 的「去选团长」
              按钮判据是 `!isActiveLeader`（团长自购不需要团长），所以团长想「去同事团里
              参团」只能从这张卡进。删这张卡给他 = 静默回退 11-29。
           ⚠️ 普通人那一支里「自己申请成为团长」是**可点链接**，它同时是**多团长楼里
              停职团长的复职入口**（card3 被本卡的 `v-else-if` 挡住，全页只有这里能点到）。
              理由与「为什么只包这几个字」写在模板内那一段注释里，别删、别改成整句可点。 -->
      <view
        v-else-if="daily.leaders.length"
        class="card"
        hover-class="card--press"
        @tap="openLeaderPicker"
      >
        <view class="leader-row">
          <view class="leader-row__left">
            <text class="leader-row__label">{{ leaderPickLabel }}</text>
            <text class="leader-row__name">{{ leaderPickHint }}</text>
            <!-- 团长那支：一句陈述（三件事的要求与理由见 `leaderPickTextLeader` 的长注释） -->
            <text v-if="isActiveLeader" class="leader-row__source leader-row__source--todo">{{
              leaderPickTextLeader
            }}</text>
            <!-- 普通人那支：「自己申请成为团长」必须是**可点的** ——
                 ⚠️ 这不是装饰性链接：本卡出在 `daily.leaders.length` 非空时，而 card3（申请引导）
                    被本卡的 `v-else-if` 挡住 ⇒ 若这几个字点不动，这句话提到的动作**全页无处可点**。
                    两个真实后果：①「多团长的楼里被停职的团长」读到「或自己申请」却点不了，
                    而 card3 不渲染 ⇒ **复职入口在整个首页消失**（`apply()` 走 `existed` 分支
                    复用档案、重置见习，所以他点进来就能复职；删掉这个链接 = 让他无路可走。
                    「本楼只有他一个团长」时 card3 会出来，所以真机点一遍**测不出**这个洞 ——
                    等楼里招到第二位团长它才打开）；②「想自己当团长的陌生人」是我们业务模型的
                    主路径（用户原话「陌生人进去大概率会选择自己当团长」），却只给他一行灰字。
                 ⚠️ 只包「自己申请成为团长」这几个字（`@tap.stop`）：整卡 `@tap` 是开选团长弹层，
                    整句包点击会与它打架（用户点「选团长」的那一下可能被路由去申请页）。
                 ⚠️ 样式沿用 card3 的 `guide__link`（`$c-gold-fg` 下划线；该色在浅底对比度 4.63，
                    够 4.5:1），不另造一套链接样式。 -->
            <text v-else class="leader-row__source leader-row__source--todo">
              下单前请先选一位你认识的团长，或<text class="guide__link" @tap.stop="goLeaderApply"
                >自己申请成为团长</text
              >。没有团长，这单提交不了。
            </text>
          </view>
          <text class="leader-row__switch">{{ leaderPickAction }}</text>
        </view>
      </view>

      <!-- 本楼没有团长（v4.6 引导）：只能申请，不能选
           ⚠️ 判据从 `!leaderStore.isLeader` 改成 **`!isActiveLeader`**（服务端现算），
              且**刻意不再叠**本地快照。理由是这条引导同时承担**复职入口**：
              `apply()` 走 `existed` 分支复用档案、重置见习 ⇒ 被停职的团长点进来就能复职。
              而 `leaderStore.isLeader` 只在登录那一刻由 JWT 派生（`App.vue:74`，token 能留
              7 天）—— 停职后它仍是 true ⇒ 用本地快照判断会把「申请成为团长」这个复职入口
              对他**藏起来**，他只能靠猜着去别处找。服务端算出来 false ⇒ 入口显示 ⇒ 他能复职。
           ⚠️ 代价（明知而取）：后端若漏下发 `isActiveLeader`，`undefined` 当 false ⇒
              一个真团长会看到这条引导。那只是多一个入口（点进去会被服务端按现状拦/复职），
              比「该复职的人找不到门」便宜 —— 两害相权的方向写在 `isActiveLeader` 注释里。
           ⚠️ `leaderStore.isLeader` 不是全删：底部导航栏（`ab-bottom-bar`）那个工作台
              入口继续用它是对的（只决定给不给入口，点进去服务端会拦）。 -->
      <view v-else-if="!isActiveLeader" class="guide">
        <text class="guide__text">
          <text class="abi abi-16">{{ I.info }}</text> 所在办公楼没有团长？
          <text class="guide__link" @tap="goLeaderApply">申请成为团长</text>
          （无需审核，立即上岗），或通过该楼团长的邀请链接进入。
        </text>
      </view>

      <!-- 不可下单原因（W1 · 被拦时同步说明「已下订单不受影响」：判据 W1-UI-4，
           任何被拦场景下这句都成立 —— 停售 / 截单 / 未开团都不动历史订单） -->
      <view v-if="!daily.canOrder" class="guide guide--warn">
        <text class="guide__text">{{ daily.reason ?? '当前不可下单' }}</text>
        <text class="guide__sub">{{ SALES_PAUSED_UNAFFECTED_NOTICE }}</text>
      </view>

      <!-- 本日精选（两列菜品卡网格 · 点击卡片打开菜品弹窗；出品方以「来自：X」展示） -->
      <view class="card">
        <!-- ⭐ 2026-10-24 整改：饮料图标回归项目自带 Tabler 字体 I.cup（与 I.rice 同一套子集字体，跟整体 UI 一致）；
            仅按 kind 切换字形，版式与餐饮套餐完全共用 -->
        <text class="card__title"
          ><text class="abi abi-16">{{ isFmcg ? I.cup : I.rice }}</text> 本日精选</text
        >
        <view class="dish-grid">
          <view
            v-for="(d, i) in gridItems"
            :key="'snack' + i"
            class="dish-card"
            hover-class="dish-card--hover"
            @tap="openDish(d)"
          >
            <view class="dish-card__media" :class="{ 'dish-card__media--fallback': !d.imageUrl }">
              <image v-if="d.imageUrl" class="dish-card__img" :src="d.imageUrl" mode="aspectFill" />
              <text v-else class="dish-card__letter">{{ initial(d.name) }}</text>
              <text v-if="d.mark" class="dish-card__mark">{{ d.mark }}</text>
              <view v-if="d.category && !d.mark" class="dish-card__badge">{{ d.category }}</view>
            </view>
            <view class="dish-card__body">
              <text class="dish-card__name">{{ d.name }}</text>
              <!-- ⭐ 2026-10-24 整改（用户要求）：不再写「查看资质」，与餐饮套餐口径一致写「来自：X」 -->
              <text
                v-if="d.supplierName"
                class="dish-card__supplier"
                @tap.stop="goTrace(d.supplierId)"
                >来自：{{ d.supplierName }}</text
              >
            </view>
          </view>

          <!-- x 盲盒：第 4 张卡（菜品 / 零食都有）。⭐ 2026-10-24 整改（用户要求）：
               盲盒是**付费**套餐内的一件（不是附赠），与餐饮套餐一样给用户「送达揭晓」的惊喜；
               媒体区弃用 low 的 gift 字形，改用品牌级盲盒插画。
               ⭐ 2026-11-26：取消原来的 `v-if="isFmcg"` —— 菜品套餐同样带盲盒，两类套餐版式一致 -->
          <view class="dish-card dish-card--blind" hover-class="dish-card--hover" @tap="openBlind">
            <view class="dish-card__media dish-card__media--blind">
              <text class="dish-card__mark dish-card__mark--x">x</text>
              <image class="dish-card__blind-img" :src="BLIND_BOX_IMG" mode="aspectFill" />
            </view>
            <view class="dish-card__body">
              <text class="dish-card__name">x 盲盒</text>
              <text class="dish-card__supplier">下单即含 · 送达揭晓</text>
            </view>
          </view>
        </view>
        <!-- 底部那一行（零食 = 品牌饮品 · 菜品 = 米饭）。两类套餐**都**按商品口径展示：
             名字取随附档位的商品名，来源取该商品的供应商展示名。
             ⭐ 2026-11-26：菜品套餐的米饭不再写死「集散中心统一供米」，改为真实商品，
                换米饭种类只需换挂的商品 ⇒ 来源行统一走「来自：X」，不再按 kind 分叉。
             无随附档位时 `daily.rice` 为 null，整行不渲染（兼容无主食的历史套餐）。 -->
        <view v-if="daily.rice" class="dish-row">
          <view class="dish-row__ico">
            <text class="abi abi-deco-34">{{ isFmcg ? I.cup : I.rice }}</text>
          </view>
          <view class="dish-row__info">
            <text class="dish-row__name">{{ daily.rice }}</text>
            <text v-if="daily.riceFrom" class="dish-row__from">来自：{{ daily.riceFrom }}</text>
          </view>
        </view>
      </view>

      <!-- 价格 + 份数 -->
      <view class="card">
        <view class="price-row">
          <view class="price-row__left">
            <text class="price-row__label">统一售价</text>
            <view class="price-row__price">
              <text class="price-big">¥{{ unitPriceText }}</text>
              <text class="price-unit">/份</text>
            </view>
          </view>
          <view v-if="canPickQuantity" class="qty-control">
            <view class="qty-btn" :class="{ 'is-disabled': quantity <= 1 }" @tap="decQty">
              <text>−</text>
            </view>
            <text class="qty-value">{{ quantity }}</text>
            <view
              class="qty-btn"
              :class="{ 'is-disabled': quantity >= ORDER_MAX_QUANTITY }"
              @tap="incQty"
            >
              <text>+</text>
            </view>
          </view>
        </view>
      </view>

      <text class="max-hint">单笔最多 {{ ORDER_MAX_QUANTITY }} 份</text>

      <!-- 已订概览：一人一日可多单（2026-10-03），这里只做「你已经订了多少」的告知，
           不再当拦截条件 —— 否则用户看到份数控件消失会以为不能订了 -->
      <view v-if="hasOrder" class="guide">
        <text class="guide__text"> {{ orderedSummary }} · 可继续追加 </text>
      </view>

      <button
        v-if="daily.canOrder"
        class="btn-primary"
        hover-class="btn-primary--hover"
        @tap="goCreate"
      >
        {{ orderBtnText }} ¥{{ totalText }}
      </button>
      <button v-else class="btn-primary btn-primary--disabled" disabled>本场已截单</button>

      <button
        v-if="hasOrder"
        class="btn-primary btn-primary--ghost"
        hover-class="btn-primary--hover"
        @tap="goDetail"
      >
        查看今日订单
      </button>
    </template>

    <ab-empty-state
      v-else
      :text="emptyText"
      :hint="emptyHint"
      illustration="box"
      :action-text="emptyActionText"
      @action="onEmptyAction"
    />

    <ab-bottom-bar active="index" />

    <!-- 菜品弹窗（方案B 居中模态卡 · 下拉关闭 · 门店实拍） -->
    <ab-dish-popup
      :visible="popupVisible"
      :item="popupItem"
      :photos="popupPhotos"
      @close="closeDish"
    />

    <!-- 选择团长弹层（⭐ 2026-11-29：候选池 = daily.leaders，本楼在职团长全量） -->
    <ab-leader-picker
      :visible="leaderPickerVisible"
      :leaders="leaderChoices"
      :current-id="currentLeaderId"
      :building-name="currentBuildingName"
      @close="closeLeaderPicker"
      @pick="pickLeader"
      @apply="onPickerApply"
    />
  </view>
</template>

<script setup lang="ts">
/**
 * P1 · 首页（融合套餐详情）
 *
 * ⭐ 版式基准 = prototype/index.html renderP1（v4.10.0 · 2026-09-18 裁定「19 页逐页对齐原型」）：
 *   倒计时深棕横幅 → 套餐概念大卡 →（团长身份横幅 · L10 仅 isLeader）→ 跟随团长卡 →
 *   无团长引导 → 三菜（A/B/o）+ 盲盒 + 主食行 → 价格 + 份数 → 立即预订。
 *
 *   ⚠️ 2026-11-29 订正：此处原写「一饭四菜（含主食行）」。版式早已统一为
 *     「3 卡 + 盲盒 + 主食行」，主食行由 slot5 商品名下发起（米饭不再硬编码）。
 *
 * 验收要点（M1 标准 1 / 5）：
 *   · 微信授权后**直接进首页**，不索要手机号与地址（C3 / L9）
 *   · 倒计时显示距 T-1 24:00 的真实剩余时间（以服务端 `countdownSec` 起表）
 *
 * 数据来源：U1 明日套餐（含 `canOrder` 权威判定、已有订单、跟随团长）。
 *
 * ## M5-17 三处调整（本页）
 * ① **移除「往日这盒」**：首页只保留「今天订不订」这一件事。U2 接口与端上封装
 *    `fetchHistory` **均保留**（M1 既有验收点，且日后做「历史」入口可直接复用），
 *    只是不再占首页版位 —— 首页每多一块，主按钮就往下掉一屏。
 * ② **出品方以「来自：X」展示**（⭐ 2026-10-24 整改：用户要求首页不写「查看资质」，
 *    与餐饮套餐「来自：供应商」口径一致）。资质详情仍可经菜品弹窗等处查看。
 * ③ **佣金归属由用户自己选**（⭐ 2026-11-29）：首页「选择团长」弹层列出本楼在职团长，
 *    选中即写绑定（`PUT /me/leader`）；未选则订单**没有归属**，**不猜、不兜底**。
 *    旧口径「未绑定就自动挂靠本楼 id 最小的在职团长」已废止 —— 生产实测它把订单
 *    记给了种子假团长，真团长查不到、佣金也发不出去。
 *    ⚠️ 2026-12-03 再订正：此处原写「未选则订单进入本楼『未归属』池」，那个池子
 *    （同楼团长共同照看 + 运营指派）**从未实现/已废止**，不要再照这句描述写文案或
 *    写新接口。现在未选团长 = 服务端直接拒单（`30026`）。
 */
import { computed, ref } from 'vue';
import { onLoad, onShareAppMessage, onShow } from '@dcloudio/uni-app';
import type { HomeDailyResult, LeaderInviteLanding, MealItemView } from '@abox/shared-types';
import { LEADER_LEVEL_META, LeaderLevel } from '@abox/shared-types';

import { fetchDaily, fetchInviteLanding } from '@/api/meal';
import { fetchMe } from '@/api/auth';
import { bindLeader as bindLeaderApi } from '@/api/user';
import { fetchSupplierQualifications } from '@/api/traceability';
import { ApiError, CODE_BUILDING_UNBOUND } from '@/api/request';
import { toastApiError, useRequest } from '@/composables/use-request';
import { useCountdown } from '@/composables/use-countdown';
import { buildUrl, navigateTo, pageQuery } from '@/utils/router';
import { bindLeaderByInvite } from '@/utils/auth';
import { takePendingInviteCode } from '@/utils/invite-entry';
import { formatCutoffTime, formatMealDate } from '@/utils/format';
import { ORDER_MAX_QUANTITY, SALES_PAUSED_UNAFFECTED_NOTICE, SHARE_COVER } from '@/constants';
import { useLeaderStore } from '@/stores/leader';
import { useUserStore } from '@/stores/user';
import { ABOX_ICON_CHARS as I } from '@abox/shared-utils';
import { ENV } from '@/constants/env';

/**
 * fmcg 品牌视觉资产（走 /static/，与商品图同源；构建期由 ENV 派生，不写死主机）
 *
 * ⭐ 2026-10-24 整改（用户要求）：
 * · 饮料图标回归项目自带 Tabler 子集字体 I.cup（与 I.rice 同一套 iconfont，彻底消除孤立 PNG 造成的风格割裂）；
 * · x 盲盒媒体区弃用孤立 gift 字形与实色块 → 改为磨砂玻璃面板（半透米色 + 内里模糊礼盒剪影，呼应"未揭晓"），
 *   并改为 aspectFill 满铺，与真实零食照片卡的媒体区保持一致。
 */
const STATIC_BASE = ENV.apiBaseUrl.replace(/\/api\/v1\/?$/, '') + '/static/';
const BLIND_BOX_IMG = `${STATIC_BASE}blind-box.jpg?v=7`;

const leaderStore = useLeaderStore();
const userStore = useUserStore();
const { run, loading } = useRequest();
const { remainSec, start } = useCountdown();

const daily = ref<HomeDailyResult | null>(null);
const loadError = ref<ApiError | null>(null);
/**
 * 团长自己服务的楼名（团长横幅副标题用）
 *
 * ⚠️ 不能拿 `daily.leader.building` 顶替：那是**跟随团长**所在的楼。
 *    2026-11-29 放开「团长也能参团」之后，团长若没跟随任何人，`daily.leader`
 *    为 null ⇒ 横幅副标题空着；跟随了别人则显示**别人的楼**（同楼时看不出错，
 *    但语义是错的）。这里取 A2 `buildingName`，才是「您是 X 楼团长」的事实。
 */
const myBuildingName = ref('');
/**
 * 团长邀请提示条（分享卡片 / 海报二维码带进来的 `leaderCode`）
 *
 * ⭐ 2026-12-01：分享落点从 `pages/leader-invite` 改回首页。旧形态下同事点开卡片
 * 先看到一个「团长邀请你加入」的中间页，一盒套餐都看不到，与「分享的是今天这盒」
 * 这个预期不符。现在落首页，顶部给一条提示，**点「跟随」才写归属** ——
 * 与「归属只能由用户自己定」同一条口径（另一条入口是首页「选择团长」）。
 *
 * ⚠️ 不点「跟随」直接下单也没问题：归属为空、不计佣，订单仍由本楼团长送到工位。
 */
const inviteLanding = ref<LeaderInviteLanding | null>(null);
const inviteVisible = ref(false);
const inviteJoining = ref(false);

/** 份数（原型 P1 的 stepper；带入 P3 下单确认） */
const quantity = ref(1);

// ---- 菜品弹窗（方案B 居中模态卡） ----
const popupVisible = ref(false);
const popupItem = ref<MealItemView | null>(null);
/**
 * 门店实拍（决策2·方案B 保留照片墙）—— 后端已落地 `store_photos` 列（迁移 1700000000015）
 * 与 `SupplierQualificationDetail.photos` / `SupplierQualificationItem.photos` 下发字段。
 * 数据由 `loadSupplierPhotos()` 从资质墙列表构建 `supplierId → 照片` 映射，
 * 在 `openDish` 时按 `d.supplierId` 注入；取不到则为空数组 ⇒ 弹窗照片墙整体隐藏、版式不崩。
 */
const popupPhotos = ref<{ url: string }[]>([]);

/** supplierId → 门店实拍（仅 serving 组下发；首页弹窗照片墙数据来源） */
const supplierPhotos = ref<Record<number, { url: string }[]>>({});

/**
 * 拉取资质墙列表，构建 supplierId → 门店实拍 映射（首页弹窗照片墙用）
 *
 * ⚠️ 照片墙是**可选增强**：取不到不阻断首页、不报错（try/catch 静默吞掉），
 * 最坏情况只是弹窗照片墙整体隐藏，与「后端未配照片」时行为一致。
 */
async function loadSupplierPhotos(): Promise<void> {
  try {
    // ⚠️ 显式挂 `keepAuthState: true`：本接口 `auth:false`（免登录只读），
    //    它不该参与鉴权态清理；`mp:no-bare-call` 是静态扫描，看不出 `auth:false`。
    const list = await fetchSupplierQualifications({ keepAuthState: true });
    const map: Record<number, { url: string }[]> = {};
    for (const s of list.serving) {
      if (s.id && s.photos?.length) map[s.id] = s.photos.map((p) => ({ url: p.url }));
    }
    supplierPhotos.value = map;
  } catch {
    // 可选增强，失败不影响首页其余功能
  }
}

function openDish(d: MealItemView): void {
  popupItem.value = d;
  popupPhotos.value = (d.supplierId ? supplierPhotos.value[d.supplierId] : undefined) ?? [];
  popupVisible.value = true;
}

function closeDish(): void {
  popupVisible.value = false;
}

/** 菜品卡 / 头图无图时的首字兜底（不写死色块，真实拍照就位后自动走全图） */
function initial(name: string | null | undefined): string {
  const ch = name?.charAt(0);
  return ch ? ch.toUpperCase() : '菜';
}

/**
 * 首页网格项类型：在 `MealItemView` 基础上补一个 A/B/o 小标识位
 *
 * ⭐ 2026-10-24 整改（用户要求）：首页四张图须带 **A / B / o / x** 小标识。
 * ⭐ 2026-11-26 用户裁定：**菜品套餐与零食套餐完全同构** —— 三张真实商品卡
 *   （A/B/o，取 slot 1~3）+ 第四张 **x** 盲盒（端上合成，不在库中建项）+ 底部一行主食。
 *   两类套餐唯一区别只剩底部那行的图标（杯 / 碗）。
 */
type GridItem = MealItemView & { mark?: string };

/** 是否快消品（零食）套餐 —— 只用于切换图标字形（杯 / 碗），**不再影响版式** */
const isFmcg = computed(() => daily.value?.kind === 'fmcg');

/** 网格展示项：取前 3 个真实商品并补 A/B/o 标识（菜品 / 零食同一套） */
const SLOT_MARKS = ['A', 'B', 'o'] as const;
const gridItems = computed<GridItem[]>(() =>
  (daily.value?.items ?? []).slice(0, 3).map((d, i) => ({ ...d, mark: SLOT_MARKS[i] ?? '' })),
);

/**
 * 「来自：X」→ 今日这盒 · 商家溯源
 *
 * ⭐ 这条跳转**本来就在设计里**：`TraceabilitySupplierView.id` 的注释写着
 *    「首页『来自：X』跳本页时带 supplierId」—— 但那个页面此前根本不存在，
 *    于是这句注释只是一句愿望。现在页面补上了，这条注释才算兑现（admin:coverage #45）。
 *
 * ⚠️ 必须带 `supplierId`：溯源页按 **id** 高亮、不按 name —— 供应商名无唯一约束，
 *    同名两家会让用户认错店。
 * ⚠️ 模板上写了 `.stop`：菜品卡整卡点击是「打开菜品弹窗」，
 *    不阻止冒泡会让「点供应商名」顺带把弹窗也带起来。
 */
function goTrace(supplierId?: number | null): void {
  if (!supplierId) return;
  navigateTo(`/pages/traceability/index?supplierId=${supplierId}`);
}

/** x 盲盒卡点击：仅提示「下单即含、送达揭晓」，不跳转（内容下单时未定，无详情可看） */
function openBlind(): void {
  uni.showToast({ title: 'x 盲盒：下单即含，送达时揭晓惊喜', icon: 'none' });
}

/**
 * ⭐ 空态分**三类**，只有「用户能自己解决」的那一类配专属分支
 *
 * 1. **没有错误**（`loadError` 为空 / 服务端没给码）→ 端上自己的话
 *    「今日暂无开团」。这一支服务端根本没下发 message，端上必须有兜底。
 * 2. **`20016`（未绑楼，用户能自己解决）** → 专属文案 + 专属按钮（见 `emptyActionText`）。
 *    值得专属：它的处置动作是**自助选楼**，按钮要跟着换。
 * 3. **其余任何码 → 回落服务端 `message`**（判据 N1-23）。
 *
 * ⚠️ **为什么第三类是「回落」而不是「给每个码加分支」**：
 *    60011（楼未归群）、60009（全局停售）、60010（楼已停用）…… 这些码的共性是
 *    **用户无能为力，只能看运营给的话**。若按码穷举分支，等于把「硬编码中文」这个病
 *    从一个码摊到 N 个码 —— 服务端每拆一个新码，端上就得跟着改一遍，
 *    契约变更就从「服务端一处」扩散成「服务端 + 端上两处」，正是本批在消灭的第二真相。
 *    兜底一旦回落服务端 message，**新码不需要端上做任何事就自动被正确呈现**。
 *    ⇒ **不要再往这里加第四个分支**，要加就先问：这个码用户能自己解决吗？
 *    能（像 20016）才配专属分支，不能就让它回落。
 */
const needsBuilding = computed(() => loadError.value?.code === CODE_BUILDING_UNBOUND);

const emptyText = computed(() => {
  const err = loadError.value;
  if (!err || err.code === undefined) return '今日暂无开团';
  if (err.code === CODE_BUILDING_UNBOUND) return '你还没有选择办公楼';
  return err.message || '今日暂无开团';
});

/**
 * ⚠️ 主标题已回落服务端文案时，提示行**必须置空** —— 否则同一句会上下重复一次。
 *    `ab-empty-state` 内部是 `v-if="hint"`，传空串即不渲染，模板侧无需再判断。
 */
const emptyHint = computed(() => {
  const err = loadError.value;
  if (!err) return '选好办公楼后即可查看次日组合';
  if (err.code === CODE_BUILDING_UNBOUND) {
    return err.message || '选好办公楼后即可查看次日组合';
  }
  return '';
});

/**
 * 截单时刻（`HH:mm`）—— **从响应取**，端上不写死
 *
 * ⭐ 2026-10-07 整体复查⑰：本行原写死「今晚 24:00 后将无法下单」。
 *    而 `cutoffAt` 是服务端按**生效时间轴**派生的（后台可改截单时刻），
 *    写死就会出现「后台已把截单改成 23:00、横幅还写 24:00」——
 *    且改 09:30 那种第二份定义时全仓门禁**一条都不红**（`dup:const` 只拦 `'11:30'`）。
 *
 * ⚠️ 取不到时返回空串 ⇒ **整行不显示**，而不是回落到某个写死值 ——
 *    回落值就是新的硬编码，等于把同一个缺陷换个位置留下来。
 *
 * ⭐ 2026-12-14：改用 `formatCutoffTime`。线上 `cutoffAt = 次日 00:00`，
 *    只取 `HH:mm` 会让横幅写成「**00:00 后将无法下单**」——读成「今天零点已过」，
 *    语义正好相反。归一到 `24:00`（= 今晚 24 点截单）。同族的另 3 处
 *    （下单页 / 支付结果页 / 团长工作台）已一并切换，全仓只留一份口径。
 */
const cutoffTimeText = computed(() => {
  const t = formatCutoffTime(daily.value?.cutoffAt);
  return t && t !== '--' ? t : '';
});

/** 空态主按钮：未绑楼 → 去选楼；其余 → 重新加载 */
const emptyActionText = computed(() => (needsBuilding.value ? '选择办公楼' : '重新加载'));

function onEmptyAction(): void {
  if (needsBuilding.value) tapSwitchLeader();
  else void load();
}

const countdownText = computed(() => {
  const s = Math.max(0, remainSec.value);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(sec)}`;
});

/**
 * mealDate → 「9月19日 周六」（原型概念卡日期行）
 *
 * ⚠️ 一律走 `formatMealDate`（`utils/format.ts`）—— 它**手工解析**、不碰 `Date` 的时区语义。
 *    此处曾内联 `new Date(`${raw}T00:00:00`)`，**正是该工具文件注释里逐字禁止的写法**：
 *    `YYYY-MM-DDTHH:mm:ss` 在 ES2016+ 按**本地时间**解析（东八区恰好正确），
 *    但旧 WebView / JSCore 有按 **UTC** 解析的历史行为 ⇒ 会整体偏移一天。
 *    「碰巧正确」不是正确：两份实现在**缺省兜底**上也已不同（内联版返回 `raw`，
 *    `formatMealDate` 返回入参 `mealDate`），将来任一处改动都会**单边生效**。
 */
const mealDateCn = computed(() => {
  const raw = daily.value?.mealDate;
  return raw ? formatMealDate(raw) : '';
});

/**
 * 首页口号（替换原写死的「四方好味汇一盒 / 每家只出一件拿手好物」）
 *
 * 饭菜 / 快消品套餐共用同一句口号「四家好味，汇于一盒」（用户裁定：两类套餐不区分）。
 * ⚠️ 端上不写死时刻 —— 同框功能行的送达时刻一律取自 `daily.deliverAt`（与 `cutoffTimeText` 同理）。
 */
const heroSlogan = computed(() => '四家好味，汇于一盒');

/**
 * 功能行（与口号同框、零后端）：用 U1 已下发但未在首页展示的 `deliverAt`
 *
 * · 有团长 → 「明早 {t} 送达，团长送到你工位」（贴合「团长统一派送」模型）
 * · 无团长 → 回落「明早 {t} 送达，开团后由本楼团长派送」，避免在无团长楼里谎称「团长送货」
 * ⚠️ 取不到 `deliverAt` ⇒ 整行不显示（不回落写死值，与 countdown 纪律一致）
 */
const deliverLine = computed(() => {
  const t = daily.value?.deliverAt;
  if (!t || t === '--') return '';
  return daily.value?.leader
    ? `明早 ${t} 送达，团长送到你工位`
    : `明早 ${t} 送达，开团后由本楼团长派送`;
});

const leaderLevelLabel = computed(() => {
  const level = leaderStore.info?.level;
  return level ? (LEADER_LEVEL_META[level as LeaderLevel]?.label ?? '团长') : '';
});

/**
 * 佣金归属的明示文案（团长卡右侧那行小字）
 *
 * ⚠️ 为什么必须显示这件事：佣金是**从这单里分出去的**。用户若不知道
 *    「跟了谁」与「佣金给谁」是同一件事，一旦自己发现，损的是对整个账目的信任。
 *
 * ⭐ 2026-11-29：`building_default`（系统自动挂靠本楼团长）已永久废止，
 *    现在 `daily.leader` 非空 ⟺ 用户自己选的（扫邀请码或首页点选），
 *    所以这里只有一句话，不再有「你没选过但有人在收你的佣金」那种状态。
 */
const leaderSourceText = computed(() =>
  /**
   * ⭐ 2026-11-29：团长本人的措辞必须换 —— 对他而言上面那张「您是团长」横幅和
   * 下面这张卡是**两重身份**（自己当团长 / 在别人团里当参团用户）。两处都写
   * 「跟随团长」，读起来像自相矛盾；写清「你在 TA 的团里参团」，两条信息才不打架。
   */
  leaderStore.isLeader
    ? '你在 TA 的团里参团 · 这单佣金归 TA'
    : '你选择的团长 · 之后下单的佣金归 TA',
);

/** 团长卡左侧标签：团长本人看到的是「参团」，不是「跟随」 */
const leaderCardLabel = computed(() => (leaderStore.isLeader ? '你参团的团长' : '跟随团长'));

/**
 * 本人是不是**在职团长** —— 取服务端实时算的 `daily.isActiveLeader`
 *
 * 本页两个消费者，用法相反，所以这个值必须**准**：
 *   ① 「还没跟随团长」那张卡 → 两种人都渲染，但**文案/标签/动作字全部分叉**
 *      （团长那支陈述「佣金归谁」，普通人那支才说「不选就提交不了」）
 *   ② 「所在办公楼没有团长？申请成为团长」引导 → 停职团长**必须给看**（`apply()` 支持复职）
 *
 * ⚠️ 不能拿 `leaderStore.isLeader` 代替：那份只在**登录那一刻**由 JWT 派生并持久化，
 *    access token 有效期 7 天 —— 期间他被停职，本地仍是 true。用本地快照的后果是双向的：
 *    ① 让一个真团长读到「请先选团长，不然提交不了」这句对他不成立的话；
 *    ② 把本该给他的**复职入口**藏起来。
 * ⚠️ `daily` 还没到手时（`daily.value` 为 null）这里必然是 `false` —— 方向是「宁可多给入口」：
 *    对真团长只是多一段「请先选团长」的说明和一个申请入口（点进去服务端按现状处理），
 *    代价远低于把一个普通人唯一的解释入口藏掉。（字段本身是契约必填，`undefined`
 *    只可能来自这一帧的空值，不是「后端可能没下发」。）
 * ⚠️ 由此：`=== true` **不是**「防御缺字段」，而是**决定错误类型** —— 字段变必填
 *    **不构成**删掉它的理由。`false` 方向给多一个入口，`true` 方向会把普通人的
 *    解释入口和复职入口一起藏掉，两者代价不对等。
 */
const isActiveLeader = computed(() => daily.value?.isActiveLeader === true);

/** 「本楼团长可选」提示（两种人共用：团长看到的是他能去参团的团） */
const leaderPickHint = computed(() => `${daily.value?.leaders?.length ?? 0} 位本楼团长可选`);

/**
 * 弹层入参（模板里不写 `daily.xxx` —— `daily` 在首帧是 null，
 * vue-tsc 会报 TS18047；这三个 computed 同时解决了空值与可读性）
 */
const leaderChoices = computed(() => daily.value?.leaders ?? []);
const currentLeaderId = computed(() => daily.value?.leader?.id ?? null);
const currentBuildingName = computed(() => daily.value?.leader?.building ?? '');

/**
 * 「还没跟随团长、本楼有人可选」那张卡的说明文案 —— **两种人分叉，绝不共用一句**
 *
 * ⚠️ 只有**团长那一支**是 computed（就是下面这个）；普通人那一支在**模板里**写，
 *    因为句中的「自己申请成为团长」必须是可点链接（`@tap.stop="goLeaderApply"`），
 *    而字符串拼不出一段能吞事件的富文本。两处都带同一套注释，改文案时两边一起看。
 *
 * ## 普通人（`!isActiveLeader`）：这是**阻断说明**，不是提示语
 *
 * 不选团长 ⇒ 服务端 `30026` 直接拒单。所以必须把「为什么」和「两条出路」都说了，
 * 否则用户是填完表单点提交才撞墙。本句与 `order-create.vue` 的 `leader-need` 卡
 * **同源同句** —— 同一件事在两页必须同一句话，改一边就要改另一边，否则用户会以为
 * 首页和下单页说的不是一回事。
 *
 * ## 团长本人（`isActiveLeader`）：这是**选项陈述**，不是任务
 *
 * 他本来就是自购（`team_leader_id` 落 NULL，服务端放行、不选也能下单），对他说
 * 「请先选团长，不然提交不了」是**假话**。他真正要判断的是**这单的佣金交给谁**：
 * 选了参团 ⇒ 佣金归那位团长；不选 ⇒ 归自己（自购，两态见 `order-create.vue`）。
 * 故文案必须同时写全三件事，缺一即失效：
 *   ① **选了 ⇒ 佣金归 TA** —— 不写钱去哪，「可以参团」等于什么都没说（他最在意这个）
 *   ② **不选也行** —— 不写他会以为这又是必答题，白拦自己一下
 *   ③ **不选时这单怎么走**（他自己送到工位）—— 不写他不知道下单后谁送
 * ⚠️ 语气：**陈述后果，不祈使**。他不需要选，这是选项不是任务（「可以选」而非「请选择」）。
 * ⚠️ 不承诺「不选也计佣金」：那取决于 `selfUnlocked`，归 `order-create.vue` 的自购两态卡说，
 *    这里不重复、也不抢它的口径（两处都写钱的事，最容易写成互相矛盾）。
 *
 * ## 旧句为什么整句被删（2026-12-03，别再加回来）
 *
 * | 旧半句（普通人那一支） | 为什么删 |
 * |---|---|
 * | 「不选也能下单」 | 服务端已硬拦（`30026`）。留着等于让用户填完才撞墙。 |
 * | 「订单进入本楼『未归属』」 | 「同楼团长共同照看未归属订单」那套兜底**已废止**（可见范围收窄到只看自己的单），系统里不存在这个池子。 |
 * | 「由运营指派」 | 系统**从来没有**「运营指派归属」这个功能 —— 一直是空承诺，而且它解释得通，所以没人来问，比说错更糟。 |
 *
 * ⚠️ 不写「免费/无需审核」「几分钟搞定」这类承诺：审核策略归运营，端上不自造。
 */
const leaderPickTextLeader = computed(
  () =>
    '想参团的话，可以选一位同事的团——你这单的佣金就归 TA；不选也行，你自己的单仍由你自己送到工位。',
);

/**
 * 卡头标签
 * · 普通人 → 「尚未选择团长」：确实缺这一步，说清缺什么
 * · 团长本人 → 「参团（可选）」：他不是「缺了」，是有一个**可选项**没决定。
 *   写「尚未选择」会让他以为系统认为他欠了一步。
 */
const leaderPickLabel = computed(() => (isActiveLeader.value ? '参团（可选）' : '尚未选择团长'));

/**
 * 右侧动作字
 * · 普通人 → 「去选择」= 完成一步必需动作
 * · 团长本人 → 「去看看」= 只是瞧一眼候选，点开不点开都不影响他下单
 */
const leaderPickAction = computed(() => (isActiveLeader.value ? '去看看 ›' : '去选择 ›'));

const unitPriceText = computed(() => ((daily.value?.priceFen ?? 0) / 100).toFixed(2));
const totalText = computed(() =>
  (((daily.value?.priceFen ?? 0) * quantity.value) / 100).toFixed(2),
);

/**
 * 份数控件可见性（2026-10-03 变更）
 *
 * ⚠️ 原判据是 `canOrder && !existingOrderNo`：在「一人一日一单」下成立，放开多单后
 *    它会把「已订一单」误判成「不能再订」—— 份数控件整块消失，用户看到的现象正是
 *    「25.8 还在、按钮没了」。多单后能否加订只取决于是否截单，故只看 `canOrder`。
 */
const canPickQuantity = computed(() => Boolean(daily.value?.canOrder));

/** 今日是否已有未取消订单（跳「查看订单」需要 `existingOrderNo`） */
const hasOrder = computed(() => Boolean(daily.value?.existingOrderNo));

/** 主按钮文案：已订过 → 「再来一单」，否则「立即预订」 */
const orderBtnText = computed(() => (hasOrder.value ? '再来一单' : '立即预订'));

/**
 * 已订概览文案
 *
 * ⚠️ 后端未下发聚合字段时（如线上仍是旧版 API）退化成只报单数 —— 直接插值
 *    `existingQuantity` 会在旧后端上渲染出「今日已订 份（ 单）」这种空档。
 */
const orderedSummary = computed(() => {
  const n = daily.value?.existingOrderCount ?? 0;
  const q = daily.value?.existingQuantity ?? 0;
  if (q > 0) return `今日已订 ${q} 份（${n} 单）`;
  return '今日已订 1 单';
});

function decQty(): void {
  if (quantity.value > 1) quantity.value -= 1;
}

function incQty(): void {
  if (quantity.value < ORDER_MAX_QUANTITY) quantity.value += 1;
}

/** 拉取首页数据（U1 明日套餐） */
async function load(): Promise<void> {
  try {
    const d = await run(() => fetchDaily());

    const prevMealDate = daily.value?.mealDate ?? null;
    daily.value = d;
    loadError.value = null;
    // ⚠️ 2026-12-17：onShow 每次都会重跑 load()，此前无条件 `quantity = 1` —— 从下单页 /
    //    订单详情返回时用户已选的份数会被吞掉。仅当出餐日变化（或首次加载）才归 1。
    if (!prevMealDate || prevMealDate !== d.mealDate) quantity.value = 1;
    // 以服务端剩余秒数起表，规避设备时钟偏差
    start(d.countdownSec);
    // 从下单页「去选团长」过来时，数据到位后再开弹层（见 pendingPickLeader）
    consumePendingPickLeader();
  } catch (e) {
    if (daily.value === null) loadError.value = e instanceof ApiError ? e : null;
    toastApiError(e);
  }
}

function goCreate(): void {
  const d = daily.value;
  if (!d) return;
  navigateTo(
    buildUrl('/pages/order-create/order-create', { mealDate: d.mealDate, qty: quantity.value }),
  );
}

function goDetail(): void {
  const orderNo = daily.value?.existingOrderNo;
  if (!orderNo) return;
  navigateTo(buildUrl('/pages/order-detail/order-detail', { orderNo }));
}

function goWorkbench(): void {
  navigateTo('/pages/leader/workbench');
}

function goLeaderApply(): void {
  navigateTo('/pages/leader-apply/leader-apply');
}

/**
 * 选团长弹层里的出口：「本楼没有你认识的团长 → 自己申请当团长」（2026-12-08）
 *
 * ⚠️ 必须先关弹层再跳：弹层是 fixed 全屏覆盖层，不关就 navigateTo，
 *    申请页返回时它仍压在上面（用户会以为「点了没反应」）。
 * ⚠️ 这条入口不能只在「本楼 0 个团长」时出现：已跟随某位团长的用户，
 *    首页只渲染「跟随团长卡 / 更换 ›」，另外两支被 v-else 挡住 ⇒ 若不放在弹层里，
 *    他就没有任何可见的申请入口。
 */
function onPickerApply(): void {
  closeLeaderPicker();
  navigateTo('/pages/leader-apply/leader-apply');
}

/**
 * 自助切换办公楼
 *
 * ⚠️ 此前这里只有一句 toast「请通过该楼团长邀请链接进入」——
 *    那句话在 `building_id` **只能由邀请链接写入**时是诚实的，但它同时意味着
 *    「没有链接的人永远绑不上楼」。现在有 `GET /building` + `PUT /me/building`，
 *    故空态主按钮直达选楼页。
 *
 * ⚠️ 2026-11-29：团长卡已改成打开「选择团长」弹层（`openLeaderPicker`），
 *    本函数只剩「还没绑楼」这一条路径在调用。
 */
function tapSwitchLeader(): void {
  navigateTo('/pages/building/switch');
}

// ---- 选择团长（2026-11-29） ----

const leaderPickerVisible = ref(false);

/**
 * 打开「选择团长」弹层
 *
 * ⚠️ 候选池来自 `daily.leaders`（服务端按「本楼 + 在职」下发），端上不再自己过滤。
 *    若这里再写一遍「只列本楼」，就与服务端 `PUT /me/leader` 的校验变成两份判据，
 *    必然漂移成「列表里有他、点了却报错」。
 */
function openLeaderPicker(): void {
  if (!daily.value?.leaders?.length) {
    // 本楼无团长（或还没选楼）：给出正确出口，而不是弹一个空列表
    tapSwitchLeader();
    return;
  }
  leaderPickerVisible.value = true;
}

function closeLeaderPicker(): void {
  leaderPickerVisible.value = false;
}

// ---- 从下单页回来「去选团长」（2026-12-03）----

/**
 * 待办意图：下单页遇到「还没选团长」（自己没选 / 本地快照过期）时，
 * `reLaunch('/pages/index/index?pickLeader=1')` 把用户送回首页，由这里接手开弹层。
 *
 * ⚠️ 不能在 `onLoad` 里立刻开：弹层候选池是 `daily.leaders`，那一刻还没拉到 ——
 *    弹出来是空列表，而 `openLeaderPicker()` 对空候选的处理是「跳去选楼页」，
 *    用户就被从一个死路丢进另一个死路（他要选**本楼**团长，不是换楼）。
 *    故先记标记，等 `load()` 成功后再消费。
 */
let pendingPickLeader = false;

function consumePendingPickLeader(): void {
  if (!pendingPickLeader) return;
  pendingPickLeader = false;
  if (!daily.value?.leaders?.length) {
    // 本楼确实没有可跟随的团长：**不跳选楼页**（那里解决不了这个问题），
    // 页面下方本来就有「申请成为团长」的入口，这里只把话说清楚。
    uni.showToast({ title: '本楼暂无团长，可直接申请成为团长', icon: 'none' });
    return;
  }
  leaderPickerVisible.value = true;
}

/**
 * 选中某位团长 → 写绑定 → 重拉首页
 *
 * ⚠️ 成功后重拉 `GET /home/daily` 而不是本地改字段：`leader` 与 `leaders[]`
 *    都由服务端算（含「在职 + 同楼」判据），本地改会让界面与真实归属脱节。
 */
async function pickLeader(leaderId: number): Promise<void> {
  try {
    const res = await run(() => bindLeaderApi(leaderId));
    leaderPickerVisible.value = false;
    uni.showToast({ title: res.changed ? '已更新跟随团长' : '就是当前这位', icon: 'none' });
    await load();
  } catch (e) {
    toastApiError(e);
  }
}

/**
 * 读取邀请落地信息（免登录），决定要不要显示提示条
 *
 * 三种情况不显示：码无效 / 团长已停职（`valid=false`）、用户已经在跟这位团长、
 * **邀请人就是自己**（团长点开自己发的卡片）。后两种都用服务端下发的 `leaderId` 比，
 * 不要在端上从邀请码反解 id —— 「LDR + 4 位」这份规则只应该在服务端有一份。
 */
async function loadInviteBanner(leaderCode: string): Promise<void> {
  try {
    // 显式挂 `keepAuthState: true`：本接口 `auth:false`（免登录只读），不该参与鉴权态清理；
    // `mp:no-bare-call` 是静态扫描，看不出 api 层里的 `auth:false`。
    const landing = await fetchInviteLanding(leaderCode, { keepAuthState: true });
    if (!landing.valid || landing.leaderId === null) return;
    if (Number(userStore.info?.teamLeaderId ?? 0) === landing.leaderId) return;
    if (leaderStore.isLeader && Number(leaderStore.info?.id ?? 0) === landing.leaderId) return;
    inviteLanding.value = landing;
    inviteVisible.value = true;
    // ⭐⭐ 2026-12-08：**接受邀请即跟随** —— 不再要求他再点一次「跟随」。
    //     不等它（`void`）：跟随是旁路，失败不能挡住首页渲染（提示条会留着当重试入口）。
    void joinInvite(true);
  } catch {
    // 邀请码无效 / 网络失败：静默降级为普通首页，不阻断浏览与下单
  }
}

function dismissInvite(): void {
  inviteVisible.value = false;
}

/**
 * 跟随邀请团长 —— 自动（落地即调用）与手动（点「跟随」重试）共用这一条
 *
 * 复用 `bindLeaderByInvite` 而不是 `PUT /me/leader`：后者要求用户**已有办公楼**，
 * 而点分享卡片进来的新同事多半还没选楼；服务端 `bindInvite` 在「同楼」前提下
 * 会顺带把楼补上。`self` / 跨楼的判定仍在服务端，端上不重写第二份。
 *
 * ⚠️ `auto` 只决定**失败时要不要弹窗**，不决定写不写 —— 写归属这件事两者完全一样。
 *    自动路径失败（跨楼 / 团长刚停职 / 网络）时弹「邀请未生效」会打断他看菜单，
 *    所以自动失败只把提示条留在页面上；手动点击才需要看到原因。
 * ⚠️ 模板必须写 `joinInvite()`（带括号）：写成 `@tap="joinInvite"` 会把 Event
 *    当第一个参数传进来，`auto` 恒为 truthy ⇒ 手动点也永远看不到失败原因。
 */
async function joinInvite(auto = false): Promise<void> {
  const landing = inviteLanding.value;
  if (!landing || inviteJoining.value) return;
  inviteJoining.value = true;
  try {
    const { bound, message } = await bindLeaderByInvite(landing.leaderCode);
    if (bound) {
      inviteVisible.value = false;
      uni.showToast({
        title: landing.leaderName ? `已跟随 ${landing.leaderName}` : '已跟随该团长',
        icon: 'none',
      });
      await load();
      return;
    }
    // 未绑定（跨楼 / 已停职 / 自己的码）：提示条留在页面上当重试出口
    inviteVisible.value = true;
    if (!auto) {
      uni.showModal({
        title: '邀请未生效',
        content: message || '可直接在本楼选择团长',
        showCancel: false,
        confirmText: '知道了',
      });
    }
  } finally {
    inviteJoining.value = false;
  }
}

/**
 * 用权威 `GET /auth/me` 对账团长身份（2026-10-21 修复 · 首页三标识打架根因）。
 *
 * ⚠️ 端上 `leaderStore.isLeader` 只在登录时由 JWT 派生、持久化本地，而
 *    `ensureLogin(force=false)` 在 7 天 token 有效期内短路不重登 —— 于是服务端把团长
 *    停职 / 复职后，本地仍显示旧值，导致横幅「您是团长」与服务端「无团长 / 20003」共存。
 *    每次进首页都重新对账：在职写回真值，已停职（status≠ACTIVE）则清掉本地残留。
 */
async function syncLeader(): Promise<void> {
  try {
    const me = await run(() => fetchMe());
    myBuildingName.value = me.buildingName ?? '';
    if (me.isLeader && me.leader) {
      leaderStore.setLeader({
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
      leaderStore.clear();
    }
  } catch {
    // 对账失败不阻断首页；保留本地上一值（可能陈旧，但绝不让页面崩溃）
  }
}

onLoad((options) => {
  // 下单页「去选团长」入口（`?pickLeader=1`）。
  // ⚠️ 这里只记标记，真正开弹层的时机交给 `load()` 成功之后（见 consumePendingPickLeader）——
  //    此刻 `daily` 还是 null，弹出来会是空列表。
  if (pageQuery(options as Record<string, unknown>, 'pickLeader') === '1') {
    pendingPickLeader = true;
  }
});

onShow(() => {
  void load();
  void syncLeader();
  void loadSupplierPhotos();
  // 邀请入口（分享卡片 / 海报二维码）：由 App 层收集，这里取走并消费 ——
  // 冷启动与热启动（小程序在后台点卡片时首页 `onLoad` 不会重跑）都走这一条
  const inviteCode = takePendingInviteCode();
  if (inviteCode) void loadInviteBanner(inviteCode);
});

// 首页右上角「···→转发」出标准小程序卡片：落到首页。
//
// ⚠️ 2026-11-29 曾**去掉**自定义 imageUrl：当时那张 `/static/share-cover.jpg` 是「四菜一饭」
//    热食实拍（11-21 换入），而按当时的对外口径写的是预包装食品 —— 卡片上放一个与口径对不上的东西，
//    既对不上商品，也在持续提示「这家在做热食」。当时宁可退回微信截当前页。
//
// ⭐ 2026-12-14 重新接上 imageUrl，但**换了图**：新封面是「品牌 + 一句主张 + 一句配送事实」，
//    **不放**价格 / 商品构成 / 日期 / 倒计时 —— 这些每期都变，冻进图里就得到期重做，
//    还可能和实际发出的东西对不上。图在服务端 `/static/`，换图覆盖文件即可生效，不用发版。
//    三处分享（首页 / 团长分享页 / 邀请落地页）共用同一张，口径见 `constants/index.ts#SHARE_COVER`。
//
// ⚠️ 标题不重复封面主张：封面缩略后只读得清两行大字（「每天替你挑好一盒」已占满），
//    而标题是系统字体、13px、2 行 —— 缩略不影响可读性，是卡片里唯一一定读得清的文字位。
//    所以标题说图上说不了的：**谁在叫你**。
//    ⚠️ 2026-12-15 修复「微信用户邀请你一起订明天的午饭」：
//    微信已不返回真实昵称，登录兜底把 `nickname` 落成「微信用户」（auth.service.ts），
//    端上直接拿它拼标题 ⇒ 卡片上永远是一个叫「微信用户」的人在叫人。
//    现在优先取团长的实名（入口页 syncLeader 写入 `leaderStore.info.realName`），
//    其次才用昵称；昵称是占位值（「微信用户」及其变体）时退化成无主语句。
//    ⚠️ 用「邀请」不用「请你」：单一个「请」在群里会被读成「他请客 / 他买单」，
//    实际是各付各的 AA，这种误解点开才发现（2026-12-14）。
onShareAppMessage(() => {
  const leaderName = (leaderStore.info?.realName || '').trim();
  const nickname = (userStore.info?.nickname || '').trim();
  const validNickname = nickname && !/^微信用户([_\-\d]*)$/.test(nickname) ? nickname : '';
  const who = leaderName || validNickname;
  return {
    title: who ? `${who}邀请你一起订明天的午饭` : 'ABox 一盒 · 明天中午的午饭',
    path: '/pages/index/index',
    imageUrl: SHARE_COVER,
  };
});
</script>

<style lang="scss" scoped>
.page {
  min-height: 100vh;
  padding-bottom: 200rpx;
  box-sizing: border-box;
}

// ---- 倒计时横幅（深棕 · 金字 · 居中，贴导航栏） ----
.countdown {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: $space-3 $space-4;
  background: $c-text;
  color: $c-bg;
  border-radius: 0 0 36rpx 36rpx;
  text-align: center;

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

  &__sub {
    margin-top: $space-1;
    font-size: $fs-caption;
    opacity: 0.85;
  }
}

// ---- 套餐概念大卡（米金渐变） ----
.hero-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  margin: $space-2 $space-4 0;
  padding: 44rpx $space-4;
  background: linear-gradient(135deg, $c-gold, $c-gold-deep);
  border-radius: 36rpx;
  color: #ffffff;
  text-align: center;

  &__date {
    margin-top: $space-2;
    font-size: $fs-caption;
    opacity: 0.92;
    letter-spacing: 2rpx;
  }

  &__pill {
    display: flex;
    flex-direction: column;
    margin-top: $space-4;
    padding: $space-2 $space-4;
    background: rgba(255, 255, 255, 0.18);
    border: 1px solid rgba(255, 255, 255, 0.4);
    border-radius: $radius-lg;
  }

  &__pill-text {
    font-size: $fs-caption;
    line-height: 1.6;
    letter-spacing: 1rpx;

    // 功能行：与口号分隔，一眼读作「信息」而非口号
    &--func {
      margin-top: $space-1;
      padding-top: $space-1;
      border-top: 1px solid rgba(255, 255, 255, 0.35);
    }
  }
}

// ---- 团长邀请提示条（分享卡片 / 海报二维码落地 · 米金浅底 + 金棕描边）----
.invite {
  display: flex;
  align-items: center;
  margin: $space-3 $space-4 0;
  padding: $space-2 $space-3;
  background: $c-gold-bg;
  border: 2rpx solid $c-gold-bd;
  border-radius: $radius-md;

  &__main {
    flex: 1;
    min-width: 0;
  }

  &__title {
    display: block;
    font-size: $fs-body;
    color: $c-text;
  }

  &__sub {
    display: block;
    margin-top: 6rpx;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__btn {
    flex-shrink: 0;
    margin-left: $space-2;
    padding: 10rpx $space-3;
    background: $c-text;
    border-radius: $radius-pill;
  }

  &__btn--hover {
    opacity: 0.92;
  }

  &__btn-text {
    font-size: $fs-caption;
    color: $c-bg;
  }

  // 关闭：字面 16 号，靠 padding 把触摸热区撑到 44rpx 见方
  &__close {
    flex-shrink: 0;
    margin-left: $space-1;
    padding: $space-2;
    color: $c-text-weak;
  }
}

// ---- 团长身份横幅（金→棕渐变） ----
.leader-banner {
  display: flex;
  align-items: center;
  gap: $space-3;
  margin: $space-3 $space-4 0;
  padding: $space-3 $space-4;
  background: linear-gradient(135deg, $c-gold, $c-text);
  border-radius: $radius-md;
  color: #ffffff;
  box-shadow: 0 8rpx 24rpx rgba(201, 168, 118, 0.35);

  &--hover {
    opacity: 0.9;
  }

  &__main {
    flex: 1;
    display: flex;
    flex-direction: column;
  }

  &__title {
    font-size: $fs-body;
    font-weight: bold;
  }

  &__sub {
    margin-top: $space-1;
    font-size: $fs-caption;
    opacity: 0.92;
  }

  &__chip {
    font-size: $fs-caption;
    padding: $space-1 $space-2;
    background: rgba(255, 255, 255, 0.2);
    border-radius: $radius-sm;
  }
}

// ---- 通用卡片 ----
.card {
  margin: $space-3 $space-4 0;
  padding: $space-4;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  box-shadow: 0 2rpx 8rpx rgba(110, 84, 53, 0.06);

  &__title {
    display: block;
    margin-bottom: $space-2;
    font-size: $fs-h2;
    font-weight: bold;
    letter-spacing: 1rpx;
    color: $c-text;
  }
}

// 整卡可点时的按压反馈（团长卡两处：已选 / 未选）
// 与 .leader-banner--hover 同口径（只用透明度，不位移，避免列表里跳动）
.card--press {
  opacity: 0.92;
}

// ---- 跟随团长卡 ----
.leader-row {
  display: flex;
  align-items: center;
  justify-content: space-between;

  &__left {
    display: flex;
    flex-direction: column;
  }

  &__label {
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__name {
    margin-top: $space-1;
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
  }

  &__building {
    margin-top: $space-1;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  // 说明行（已选 / 未选两态）
  // · 已选团长 = 「佣金归谁」这句是告知，弱灰即可；
  // · 未选团长 = 现在是**阻断性说明**（不选就提交不了 + 两条出路），用主文字色，
  //   不许弱化 —— 弱化等于把这个页面唯一一条「你为什么下不了单」的答案藏起来。
  &__source {
    margin-top: $space-1;
    font-size: $fs-caption;
    line-height: 1.6;
    color: $c-text-weak;

    &--todo {
      color: $c-text;
    }
  }

  &__switch {
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}

// ---- 无团长引导 / 截单原因（左侧金边提示条） ----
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

  &__link {
    color: $c-gold-fg;
    text-decoration: underline;
  }

  &__sub {
    margin-top: $space-1;
    font-size: $fs-caption;
    line-height: 1.6;
    color: $c-text-weak;
    opacity: 0.85;
  }
}

// ---- 一饭四菜（饮品行 · 与上方网格卡同款小卡，消除悬空与右侧留白） ----
.dish-row {
  display: flex;
  align-items: center;
  gap: $space-3;
  padding: $space-3;
  margin-top: $space-3;
  background: $c-surface-2;
  border: 1px solid $c-border;
  border-radius: $radius-lg;

  &__ico {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 104rpx;
    height: 104rpx;
    background: #fff;
    border: 1px solid $c-border;
    border-radius: 50%;
  }

  &__info {
    flex: 1;
    min-width: 0;
  }

  &__name {
    display: block;
    font-size: $fs-body;
    font-weight: bold;
    color: $c-text;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  &__from {
    display: block;
    margin-top: $space-1;
    font-size: $fs-caption;
    // 既有裸色值（端上裸色值基线之一），收归 token 由 S4「裸色值归零」统一处理，本批不动
    color: $c-gold-fg;
  }
}

// ---- 本日精选 · 两列菜品卡网格 ----
.dish-grid {
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: $space-3;
}

.dish-card {
  display: flex;
  flex-direction: column;
  background: $c-surface-2;
  border: 1px solid $c-border;
  border-radius: $radius-lg;
  overflow: hidden;

  &--hover {
    opacity: 0.92;
  }

  &__media {
    position: relative;
    width: 100%;
    height: 200rpx;
    background: linear-gradient(135deg, $c-gold 0%, $c-gold-deep 100%);
  }

  &__media--fallback {
    display: flex;
    align-items: center;
    justify-content: center;
  }

  &__img {
    width: 100%;
    height: 100%;
  }

  &__letter {
    font-size: 80rpx;
    font-weight: bold;
    color: rgba(255, 255, 255, 0.85);
  }

  // A/B/o/x 小标识（fmcg 网格卡左上角圆形角标）
  &__mark {
    position: absolute;
    top: 12rpx;
    left: 12rpx;
    z-index: 2;
    width: 40rpx;
    height: 40rpx;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 26rpx;
    font-weight: bold;
    color: #ffffff;
    background: rgba(110, 84, 53, 0.82);
    border-radius: 50%;

    // x（盲盒）用品牌金，强化「第 4 张 = 盲盒」辨识
    &--x {
      background: linear-gradient(135deg, $c-gold 0%, $c-gold-deep 100%);
    }
  }

  // 盲盒卡媒体区：磨砂盲盒图 aspectFill 满铺覆盖整块，背景仅作兜底（token 占位，不写裸色值）
  &__media--blind {
    display: flex;
    align-items: center;
    justify-content: center;
    background: $c-surface-2;
  }

  &__blind-img {
    width: 100%;
    height: 100%;
  }

  // 盲盒卡整体用虚线金边，呼应「未揭晓」语义
  &--blind {
    border: 1px dashed $c-gold;
  }

  &__badge {
    position: absolute;
    top: 12rpx;
    left: 12rpx;
    padding: 4rpx 14rpx;
    font-size: $fs-caption;
    color: #ffffff;
    background: rgba(110, 84, 53, 0.72);
    border-radius: $radius-pill;
  }

  &__body {
    display: flex;
    flex-direction: column;
    padding: $space-2 $space-3 $space-3;
  }

  &__name {
    font-size: $fs-body;
    font-weight: bold;
    line-height: 1.4;
    color: $c-text;
  }

  &__supplier {
    margin-top: 4rpx;
    font-size: $fs-caption;
    color: $c-text-weak;
  }
}

// ---- 价格 + 份数 ----
.price-row {
  display: flex;
  align-items: center;
  justify-content: space-between;

  &__left {
    display: flex;
    flex-direction: column;
  }

  &__label {
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  &__price {
    display: flex;
    align-items: baseline;
    margin-top: $space-1;
  }
}

.price-big {
  font-size: 60rpx;
  font-weight: bold;
  color: $c-text;
  line-height: 1.2;
}

.price-unit {
  margin-left: $space-1;
  font-size: $fs-body;
  color: $c-text-weak;
}

.qty-control {
  display: inline-flex;
  align-items: center;
  background: $c-bg;
  border: 1px solid $c-border-strong;
  border-radius: $radius-pill;
  overflow: hidden;
}

.qty-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 60rpx;
  height: 60rpx;
  background: $c-surface-2;
  color: $c-text;
  font-size: 36rpx;

  &.is-disabled {
    opacity: 0.35;
  }
}

.qty-value {
  width: 72rpx;
  text-align: center;
  font-size: $fs-body;
  font-weight: bold;
  color: $c-text;
}

.max-hint {
  display: block;
  margin: $space-1 $space-4 0;
  text-align: right;
  font-size: $fs-caption;
  color: $c-text-weak;
}

// ---- 立即预订（金棕渐变大按钮） ----
.btn-primary {
  display: block;
  width: calc(100% - #{($space-4 * 2)});
  margin: $space-3 $space-4 0;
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

  &--disabled {
    background: rgba(154, 139, 114, 0.2);
    color: $c-text-weak;
  }
}
</style>

<template>
  <view v-if="rendered" class="lp">
    <view class="lp__mask" :style="maskStyle" @tap="close" />

    <view class="lp__sheet" :style="sheetStyle">
      <view class="lp__head">
        <view class="lp__head-main">
          <text class="lp__title">选择团长</text>
          <text v-if="buildingName" class="lp__sub">{{ buildingName }}</text>
        </view>
        <text class="lp__close" @tap="close">关闭</text>
      </view>

      <!-- 有候选：逐个可选；当前跟随的那位打「当前」标 -->
      <scroll-view v-if="leaders.length" class="lp__list" scroll-y :show-scrollbar="false">
        <view
          v-for="l in leaders"
          :key="l.id"
          class="lp__item"
          :class="{ 'lp__item--current': l.id === currentId }"
          hover-class="lp__item--hover"
          @tap="onPick(l.id)"
        >
          <view class="lp__avatar">
            <text class="lp__avatar-letter">{{ initial(l.name) }}</text>
          </view>
          <view class="lp__body">
            <view class="lp__name-row">
              <text class="lp__name">{{ l.name || '本楼团长' }}</text>
              <!-- 楼层只用于「认出熟人」：一栋楼几十个团长时，光看名字认不出谁是同事。
                   无值不占位（不写「楼层待补」这类占位语）。 -->
              <text v-if="floorText(l)" class="lp__floor">{{ floorText(l) }}</text>
            </view>
            <text class="lp__meta">{{ levelText(l) }}</text>
          </view>
          <text v-if="l.id === currentId" class="lp__tag">当前</text>
          <text v-else class="lp__go">选择</text>
        </view>
      </scroll-view>

      <!-- 空态：本楼无在职团长（正常业务状态，不是错误） -->
      <view v-else class="lp__empty">
        <text class="lp__empty-text">本楼暂无可选团长</text>
        <text class="lp__empty-sub">开团后由平台统一安排配送；你也可以申请成为本楼团长。</text>
      </view>

      <!-- 佣金归属说明：这是钱的事，必须在选中之前说清楚。
           ⚠️ 2026-12-03：第一句「请选择你认识的团长」是**防「选错人」的唯一手段**，不能省 ——
              系统只能保证这单**团长看得见**（进他的本楼订单列表），
              但**无法保证他真的去送**：送不送是人情，不是代码。
              「认识」这件事只有用户自己在点之前能判断，所以必须在这里提示，不能事后解释。 -->
      <view class="lp__foot">
        <text class="lp__foot-text lp__foot-text--first">
          请选择你认识的团长——团长只给自己团里的同事送餐，选错了可能没人送到你工位。
        </text>
        <text class="lp__foot-text">
          团长只服务本楼；之后下单的佣金归 TA，已成交订单的归属不变。
        </text>
      </view>

      <!-- 出口（2026-12-08）：本楼没有他认识的人时，这里必须有路可走。
           旧版只在「本楼没有团长」的空态文案里提过「你也可以申请本楼团长」，
           那句话**不可点**；而已经跟随某位团长的用户，首页只渲染「跟随团长卡 /
           更换 ›」，连申请入口都没有（其余两支都被 v-else 挡住）。
           所以出口挂在本弹层里 —— 对两种人都成立：有人可选但都不认识，或本楼一个人都没有。 -->
      <view class="lp__apply" hover-class="lp__apply--hover" @tap="onApply">
        <text class="lp__apply-text"
          >本楼没有你认识的团长？<text class="lp__apply-link">自己申请当团长</text></text
        >
      </view>
    </view>
  </view>
</template>

<script setup lang="ts">
/**
 * leader-picker —— 首页「选择 / 更换跟随团长」底部弹层（2026-11-29 新增）
 *
 * ## 为什么要有「选」，而不是系统替他挑
 *
 * 旧实现里未绑定用户的订单会被**按楼取 id 最小的在职团长**兜底归属。
 * 生产实测后果：订单挂给了种子假团长，真团长查不到、佣金发不出去。
 * 归属只能由用户自己决定 —— 扫邀请码，或在这里点一位。
 *
 * ## 候选池从哪来
 *
 * 由父组件传入，数据来自 `GET /home/daily` 的 `leaders[]`（本楼在职团长全量）。
 * 本组件**不自己请求、也不自己过滤**：候选与写侧校验（`PUT /me/leader`）必须
 * 同源，否则会出现「列表里有他、点了报错」。
 *
 * ## 文案纪律
 *
 * 不用「出餐 / 取餐 / 自提」；这里是「配送」与「工位」。
 * 佣金归属必须在**选中之前**说明（`lp__foot`），不是选完再解释。
 *
 * ## 为什么第一句必须是「请选择你认识的团长」（2026-12-03）
 *
 * 本业务的本质是**熟人代餐**：团长不是职业送餐员，他只给自己团里的同事送。
 * 代码能保证的只有「这单团长看得见」（进他的本楼订单列表），
 * **保证不了他真的去送** —— 送不送是人情，不是代码。
 * 于是「选错人」这件事，系统事后没有任何补救手段（没有派单、没有强制履约）。
 * ⇒ 唯一能防住它的，就是让用户在**点之前**知道要选认识的人。这句话不能省。
 *
 * ## 楼层（`floor`）
 *
 * 一栋楼几十个团长时，光看名字认不出谁是自己同事；楼层是用户**唯一能自己核对**的线索。
 * 字段由后端在 `HomeLeaderBrief` 上加，端上按**可选**接（见 `LeaderFloorBrief`），
 * 没有值就不占位。
 */
import type { HomeLeaderBrief } from '@abox/shared-types';
import { computed, nextTick, ref, watch } from 'vue';

const props = defineProps<{
  /** 是否可见 */
  visible: boolean;
  /** 本楼在职团长（来自 `daily.leaders`） */
  leaders: HomeLeaderBrief[];
  /** 当前跟随的团长 id（无绑定为 null） */
  currentId: number | null;
  /** 楼名（弹层副标题，可空） */
  buildingName?: string | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'pick', leaderId: number): void;
  /** 出口：本楼没有他认识的人 → 由父级关弹层并跳申请页（组件不自己路由） */
  (e: 'apply'): void;
}>();

/** 团长等级 → 中文（与团长端 `LEADER_LEVEL_META` 保持同一套词，未收录的原样显示） */
const LEVEL_TEXT: Record<string, string> = {
  trainee: '实习团长',
  junior: '初级团长',
  senior: '高级团长',
  director: '总监',
};

function levelLabel(level: string): string {
  return LEVEL_TEXT[level] ?? level;
}

/**
 * 候选池里的一条 = `HomeLeaderBrief` + **后端同批加入**的 `floor`
 *
 * ⚠️ 这里用交叉类型而不是直接改 `packages/shared-types`（那是后端的文件，两边同时改
 *    同一个类型必然冲突）。后端字段一落地，本类型自动退化成本体，无需再动。
 * ⚠️ 按**可选**处理：线上旧版接口 / 老楼没配楼层时该字段不存在，此时不占位。
 */
type LeaderFloorBrief = HomeLeaderBrief & { floor?: string | null };

/** 楼层文案（`12F`）；无值返回空串 ⇒ 模板侧 `v-if` 整块不渲染 */
function floorText(l: HomeLeaderBrief): string {
  const floor = (l as LeaderFloorBrief).floor;
  return typeof floor === 'string' ? floor.trim() : '';
}

/** 副标题：有等级写等级，没有就只写身份（不渲染成「· 团长」这种断头句） */
function levelText(l: HomeLeaderBrief): string {
  return l.level ? levelLabel(l.level) : '团长';
}

function initial(name: string | null): string {
  return (name?.trim().charAt(0) ?? '').toUpperCase() || '团';
}

// ---- 进出动画（与 ab-dish-popup 同一手感：挂载未激活 → 下一帧激活） ----
const rendered = ref(false);
const active = ref(false);

watch(
  () => props.visible,
  (v) => {
    if (v) {
      rendered.value = true;
      nextTick(() => {
        setTimeout(() => {
          active.value = true;
        }, 20);
      });
    } else if (rendered.value) {
      active.value = false;
      setTimeout(() => {
        rendered.value = false;
      }, 260);
    }
  },
);

const sheetStyle = computed(() => ({
  transform: active.value ? 'translateY(0)' : 'translateY(100%)',
  transition: 'transform .26s ease',
}));

const maskStyle = computed(() => ({
  opacity: active.value ? 0.5 : 0,
  transition: 'opacity .26s ease',
}));

function close(): void {
  emit('close');
}

function onPick(leaderId: number): void {
  // 选当前那位：只关闭，不产生一次无意义的写请求
  if (leaderId === props.currentId) {
    close();
    return;
  }
  emit('pick', leaderId);
}

/**
 * 出口：本楼没有认识的人 → 自己申请当团长（2026-12-08）
 *
 * ⚠️ 不在组件里 `navigateTo`：弹层必须由父级先 `close`，否则申请页返回时
 *    弹层还压在页面上（用户以为「没进去」）。路由归属也属于页面。
 */
function onApply(): void {
  emit('apply');
}
</script>

<style lang="scss" scoped>
.lp {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 210;
}

.lp__mask {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  background: #000000;
}

.lp__sheet {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  display: flex;
  flex-direction: column;
  max-height: 78vh;
  padding-bottom: env(safe-area-inset-bottom);
  background: $c-surface;
  border-radius: 36rpx 36rpx 0 0;
  box-shadow: 0 -16rpx 48rpx rgba(110, 84, 53, 0.28);
  will-change: transform;
}

.lp__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  padding: $space-4 $space-4 $space-2;
}

.lp__head-main {
  display: flex;
  flex-direction: column;
  gap: 6rpx;
}

.lp__title {
  font-size: $fs-h2;
  font-weight: bold;
  color: $c-text;
}

.lp__sub {
  font-size: $fs-caption;
  color: $c-text-weak;
}

.lp__close {
  /* 触摸热区补到 88rpx（字号与视觉位置都不动）：
     line-height 撑满 88rpx 让热区够大，再用 -19rpx 的上下负边距把多出来的
     38rpx 收回去 —— 占位高度仍是原来的 50rpx，标题与列表不会位移。
     文字中心：88/2 - 19 = 25rpx，与原 padding-top 8 + 行盒中心 17 完全一致。 */
  min-height: 88rpx;
  line-height: 88rpx;
  margin: -19rpx 0;
  padding: 0 4rpx 0 24rpx;
  font-size: $fs-caption;
  color: $c-text-weak;
}

.lp__list {
  flex: 1 1 auto;
  min-height: 0;
  max-height: 52vh;
}

.lp__item {
  display: flex;
  align-items: center;
  gap: $space-3;
  margin: 0 $space-4 $space-2;
  padding: $space-3;
  background: $c-surface-2;
  border: 1rpx solid $c-border;
  border-radius: $radius-md;

  &--current {
    background: $c-gold-bg;
    border-color: $c-gold-bd;
  }

  &--hover {
    opacity: 0.86;
  }
}

.lp__avatar {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 76rpx;
  height: 76rpx;
  background: $c-gold-deep;
  border-radius: 999rpx;
}

.lp__avatar-letter {
  font-size: $fs-h2;
  font-weight: bold;
  color: #ffffff;
}

.lp__body {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4rpx;
  min-width: 0;
}

.lp__name-row {
  display: flex;
  align-items: center;
  gap: $space-1;
  min-width: 0;
}

.lp__name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  font-size: $fs-body;
  font-weight: bold;
  color: $c-text;
  white-space: nowrap;
  text-overflow: ellipsis;
}

/* 楼层：与右侧「当前」标同一族（同一种 chip 语言），用户扫列表时能横向对齐比较 */
.lp__floor {
  flex: none;
  padding: 4rpx 16rpx;
  font-size: $fs-micro;
  color: $c-gold-fg;
  background: $c-surface;
  border: 1rpx solid $c-gold-bd;
  border-radius: $radius-sm;
}

.lp__meta {
  font-size: $fs-caption;
  color: $c-text-weak;
}

.lp__tag {
  flex: none;
  padding: 4rpx 16rpx;
  font-size: $fs-micro;
  color: $c-gold-fg;
  background: #ffffff;
  border: 1rpx solid $c-gold-bd;
  border-radius: $radius-pill;
}

.lp__go {
  flex: none;
  font-size: $fs-caption;
  color: $c-gold-fg;
}

.lp__empty {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-5 $space-4;
  text-align: center;
}

.lp__empty-text {
  font-size: $fs-body;
  font-weight: bold;
  color: $c-text;
}

.lp__empty-sub {
  font-size: $fs-caption;
  line-height: 1.6;
  color: $c-text-weak;
}

.lp__foot {
  padding: $space-3 $space-4 calc(#{$space-4} + 8rpx);
  border-top: 1rpx solid $c-border;
}

.lp__foot-text {
  display: block;
  font-size: $fs-caption;
  line-height: 1.7;
  color: $c-text-weak;

  /* 第一句是「别选错人」的唯一提示，故用主文字色 + 加粗抬高权重；
     第二句讲佣金归属，属补充信息，保持弱化。 */
  &--first {
    margin-bottom: $space-1;
    font-weight: bold;
    color: $c-text;
  }
}

/* 出口行：视觉上比「选择」轻（它是备选，不是主推荐），但热区必须够大。
   放在最底部、与 foot 之间留一条分隔线 —— 用户读完「请选你认识的」正好看到它。 */
.lp__apply {
  min-height: 88rpx;
  padding: 20rpx $space-4 calc(#{$space-2} + env(safe-area-inset-bottom));
  text-align: center;
  border-top: 1rpx solid $c-border;

  &--hover {
    opacity: 0.7;
  }
}

.lp__apply-text {
  font-size: $fs-caption;
  line-height: 48rpx;
  color: $c-text-weak;
}

/* 同首页 card3 的链接口径：$c-gold-fg 在浅底上对比度 4.63 ≥ 4.5:1，不另造一套 */
.lp__apply-link {
  color: $c-gold-fg;
  text-decoration: underline;
}
</style>

<template>
  <div class="ab-wecom">
    <div class="ab-wecom__card">
      <template v-if="phase === 'failed'">
        <h1 class="ab-wecom__title">没能进入现场作业</h1>
        <p class="ab-wecom__text">{{ errMsg }}</p>
        <button class="ab-wecom__btn" type="button" @click="retry">重新进入</button>
        <p class="ab-wecom__hint">
          通常是授权链接放久了。回到企业微信 → 工作台 →「ABox 现场作业」再点一次即可。
        </p>
      </template>
      <template v-else>
        <div class="ab-wecom__spinner" aria-hidden="true"></div>
        <p class="ab-wecom__text">
          {{ phase === 'exchanging' ? '正在确认你的身份…' : '正在进入现场作业…' }}
        </p>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 企微授权回调页（E0/E1 · 2026-12-08）
 *
 * ## 它同时承担两个入口，靠「URL 里有没有 code」分流
 *
 * · **没有 code** → 这是守卫把人送来的第一跳：生成 state、取授权地址、整页跳去企微；
 * · **有 code**   → 这是企微授权后回来的那一跳：换令牌，再按「已绑定 / 未绑定」分流。
 *
 * 合成一页而不是两页，是因为企微的 `redirect_uri` 只能配一个；
 * 配两页就得在两个地址之间做取舍，而它们本来就是同一条链路的两半。
 *
 * ## 失败文案为什么写「回到工作台重进」
 *
 * 企微的 `code` 一次性、约 5 分钟失效。这个页面上的任何错误（授权码过期、身份核对失败）
 * **都无法靠刷新解决** —— 刷新只是再拿一个已经作废的 code。唯一有效动作是重进应用。
 * 所以按钮叫「重新进入」，而不是「重试」。
 */
import { onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { ApiError } from '@/api/request';
import { useAuthStore } from '@/stores/auth';
import { checkWecomState, startWecomAuth, takeWecomRedirect } from '@/utils/wecom';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();

const phase = ref<'starting' | 'exchanging' | 'failed'>('starting');
const errMsg = ref('');

/** 只接受站内绝对路径，挡掉 `//evil.com` 这类协议相对地址 */
function safeRedirect(): string {
  const raw = route.query.redirect;
  const target = typeof raw === 'string' ? raw : '';
  if (target.startsWith('/') && !target.startsWith('//')) return target;
  return '/staff/delivery';
}

function fail(err: unknown): void {
  phase.value = 'failed';
  errMsg.value =
    err instanceof ApiError ? err.message : err instanceof Error ? err.message : '进入失败，请重试';
}

async function retry(): Promise<void> {
  phase.value = 'starting';
  errMsg.value = '';
  try {
    await startWecomAuth(takeWecomRedirect());
  } catch (e) {
    fail(e);
  }
}

onMounted(async () => {
  const code = typeof route.query.code === 'string' ? route.query.code : '';
  const state = typeof route.query.state === 'string' ? route.query.state : '';

  // ① 没有 code：这一跳是「去授权」，不是「授权回来」
  if (!code) {
    try {
      await startWecomAuth(safeRedirect());
    } catch (e) {
      fail(e);
    }
    return;
  }

  // ② 有 code：先验来源，再换令牌
  if (checkWecomState(state) === 'mismatch') {
    fail('授权来源核对未通过，请回到工作台重新打开');
    return;
  }

  phase.value = 'exchanging';
  try {
    const result = await auth.loginWithWecom(code);
    if (result === 'unbound') {
      await router.replace('/wecom-bind');
      return;
    }
    await router.replace(takeWecomRedirect());
  } catch (e) {
    fail(e);
  }
});
</script>

<style lang="scss" scoped>
.ab-wecom {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: $space-4;
  background: $c-bg;

  &__card {
    width: 100%;
    max-width: 360px;
    padding: $space-5;
    background: $c-surface;
    border: 1px solid $c-border;
    border-radius: $radius-lg;
    text-align: center;
  }

  &__title {
    margin: 0 0 $space-3;
    font-size: $fs-h2;
    color: $c-text;
  }

  &__text {
    margin: 0;
    font-size: $fs-body;
    line-height: 1.6;
    color: $c-text-weak;
  }

  &__hint {
    margin: $space-4 0 0;
    font-size: $fs-caption;
    line-height: 1.6;
    color: $c-text-weak;
  }

  /* 44px 高：企微手机端的主操作，低于这个高度手指容易点空 */
  &__btn {
    width: 100%;
    min-height: 44px;
    margin-top: $space-4;
    border: 0;
    border-radius: $radius-md;
    background: $c-text;
    color: #fff;
    font-size: $fs-body;
    cursor: pointer;
  }

  &__spinner {
    width: 28px;
    height: 28px;
    margin: 0 auto $space-3;
    border: 3px solid $c-border;
    border-top-color: $c-text;
    border-radius: 50%;
    animation: ab-wecom-spin 0.8s linear infinite;
  }
}

@keyframes ab-wecom-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>

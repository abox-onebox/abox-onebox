<script setup lang="ts">
import { onMounted } from 'vue';
import { useRouter } from 'vue-router';

import { useAuthStore } from '@/stores/auth';

/**
 * 现场作业入口分流页（2026-12-09）
 *
 * ## 为什么需要这一页
 *
 * 企微应用消息里的 `textcard` 只能带**一个** `url`，而收件人可能是员工（`/staff/*`）
 * 也可能是运营（后台 `/order/*`）。若把链接写死成任一侧，另一侧点开就是 403 ——
 * 而发消息的人根本不知道对方是什么角色。
 *
 * ⇒ 固定一个中性地址 `/entry`，由这里按登录角色转一次。发送侧从此不用关心收件人是谁，
 *    也不会因为将来新增角色而漏改。
 *
 * ## 为什么用 `replace` 而不是 `push`
 *
 * 否则用户点返回会回到本页，本页又立刻跳走 —— 看起来像「点不动」，体验最差。
 *
 * ⚠️ 守卫在进入本页前已经完成登录校验（无令牌会先去静默授权），所以这里一定能读到角色。
 */
const router = useRouter();
const auth = useAuthStore();

onMounted(() => {
  router.replace(auth.isStaff ? '/staff/delivery' : '/order/delivery');
});
</script>

<template>
  <div class="ab-entry">
    <span class="ab-entry__text">正在进入…</span>
  </div>
</template>

<style scoped lang="scss">
.ab-entry {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  background: $c-bg;

  &__text {
    font-size: $fs-body;
    color: $c-text-weak;
  }
}
</style>

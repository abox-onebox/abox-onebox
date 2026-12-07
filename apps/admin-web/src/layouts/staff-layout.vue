<template>
  <div class="staff-shell">
    <header class="staff-shell__bar">
      <span class="staff-shell__brand">ABox 一盒 · 现场</span>
      <span class="staff-shell__who">
        <span class="staff-shell__role">{{ auth.roleLabel || '—' }}</span>
        <button type="button" class="staff-shell__out" @click="onLogout">退出</button>
      </span>
    </header>

    <main class="staff-shell__main">
      <router-view />
    </main>
  </div>
</template>

<script setup lang="ts">
import { useRouter } from 'vue-router';

import { useAuthStore } from '@/stores/auth';

/**
 * 现场员工端外壳（`/staff/*`）
 *
 * ## 与 `default-layout.vue` 的关系
 *
 * 刻意**不是**它的窄屏版。后台那套外壳的三件东西在这里全都不需要：
 *   · 216px 侧栏 / 抽屉 —— 员工只有一个入口，没有「菜单」这个概念；
 *   · 面包屑 —— 他不在某个层级里，就在「今天」；
 *   · `useNarrow()` 断点判别 —— 员工端**恒为窄屏版式**，不需要响应式。
 *     （这也是为什么不复用后台交付页：那一页的「9 列宽表 / 卡片」双套渲染
 *      依赖窗口宽度，员工用平板打开会得到宽表 —— 而宽表上点不到按钮。）
 *
 * ## 为什么保留「退出」
 *
 * 员工账号可能被多人轮流用同一台手机（换班）。没有退出入口就只能靠清缓存，
 * 而清缓存会连带丢掉登录态以外的东西。刻意放在 44px 触控尺寸，
 * 但用弱色（不抢「货已到楼」的主操作）。
 *
 * ⚠️ 不做底部 tab 栏：当前只有一个入口，一格 tab 是纯装饰。
 *    出现第二个入口时（出餐确认）再加，判据是 `navGroups.length > 1`。
 */
const auth = useAuthStore();
const router = useRouter();

async function onLogout(): Promise<void> {
  await auth.logout();
  void router.replace('/login');
}
</script>

<style lang="scss" scoped>
.staff-shell {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  background: $c-bg;
}

.staff-shell__bar {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  min-height: 48px;
  padding: 0 $space-3;
  background: $c-surface;
  border-bottom: 1px solid $c-border;
}

.staff-shell__brand {
  font-size: $fs-body;
  font-weight: 600;
  color: $c-text;
}

.staff-shell__who {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.staff-shell__role {
  font-size: $fs-caption;
  color: $c-text-weak;
}

.staff-shell__out {
  min-height: 44px;
  padding: 0 $space-2;
  font-size: $fs-caption;
  color: $c-text-weak;
  background: none;
  border: 0;
}

.staff-shell__main {
  flex: 1;
  padding: $space-3;
}
</style>

<template>
  <div class="ab-bind">
    <div class="ab-bind__card">
      <h1 class="ab-bind__title">绑定员工账号</h1>
      <p class="ab-bind__lead">
        这个企业微信还没绑定员工账号。<strong>只需绑定这一次</strong>，以后从工作台点开就直接进，不用再输密码。
      </p>

      <template v-if="!ticket">
        <p class="ab-bind__warn">
          绑定凭据已失效（通常超过 10 分钟）。回到企业微信 → 工作台 →「ABox
          现场作业」重新点一次即可。
        </p>
        <button class="ab-bind__btn" type="button" @click="back">重新进入</button>
      </template>

      <template v-else>
        <label class="ab-bind__field">
          <span class="ab-bind__label">账号</span>
          <input
            v-model="form.username"
            class="ab-bind__input"
            type="text"
            autocomplete="username"
            placeholder="管理员给你的登录名"
            :disabled="loading"
            @keyup.enter="onSubmit"
          />
        </label>

        <label class="ab-bind__field">
          <span class="ab-bind__label">密码</span>
          <input
            v-model="form.password"
            class="ab-bind__input"
            type="password"
            autocomplete="current-password"
            placeholder="账号密码"
            :disabled="loading"
            @keyup.enter="onSubmit"
          />
        </label>

        <p v-if="errMsg" class="ab-bind__error">{{ errMsg }}</p>

        <button class="ab-bind__btn" type="button" :disabled="loading" @click="onSubmit">
          {{ loading ? '正在绑定…' : '绑定并进入' }}
        </button>

        <p class="ab-bind__hint">
          账号必须是「现场员工」角色。如果提示角色不对，让管理员在后台把角色改过来再绑。
        </p>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 企微首次绑定页（E2 · 2026-12-08）
 *
 * ## 账号密码在这里**只出现一次**，之后永不再问
 *
 * 这是整套改造的目的：原来员工每次都要在手机浏览器里输「http://IP:8080」+ 账号密码，
 * 三个环节任何一个错都表现为「打不开 / 登不进」。绑定完成后，企微 OAuth 直接认人。
 *
 * ## 为什么错误用常驻文案而不是 toast
 *
 * 服务端会把「还可尝试 N 次」与「已锁定 15 分钟」分开（同一错误码、不同 message）。
 * toast 两三秒就消失，员工看不到还剩几次，只会反复试点 —— 正是原来那个坑。
 * 常驻一行，让他能停下来想一想是不是记错了账号。
 *
 * ## 为什么绑完直接进员工页、不看 `landingPath`
 *
 * 后端在绑定时已强制 `role === 'staff'`（否则 30030）。既然只可能是员工，
 * 就没有「按角色选落地页」这回事；再走一次菜单推导反而多一个可能出错的环节。
 */
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';

import { ApiError } from '@/api/request';
import { useAuthStore } from '@/stores/auth';
import { clearBindTicket, readBindTicket, startWecomAuth } from '@/utils/wecom';

const router = useRouter();
const auth = useAuthStore();

const ticket = ref('');
const loading = ref(false);
const errMsg = ref('');
const form = reactive({ username: '', password: '' });

onMounted(() => {
  ticket.value = readBindTicket();
});

async function onSubmit(): Promise<void> {
  if (loading.value) return;
  if (!form.username.trim() || !form.password) {
    errMsg.value = '请填写账号与密码';
    return;
  }

  loading.value = true;
  errMsg.value = '';
  try {
    await auth.bindWecom({
      bindTicket: ticket.value,
      username: form.username.trim(),
      password: form.password,
    });
    await router.replace('/staff/delivery');
  } catch (e) {
    errMsg.value = e instanceof ApiError ? e.message : '绑定失败，请重试';
    // 票据一旦被服务端判为失效，留在表单里也没用了 —— 清掉并换成「重新进入」
    if (errMsg.value.includes('绑定凭据') || errMsg.value.includes('授权已失效')) {
      clearBindTicket();
      ticket.value = '';
    }
  } finally {
    loading.value = false;
  }
}

/** 回到企微授权那一跳（重新走一遍，拿到新的 code 与票据） */
async function back(): Promise<void> {
  try {
    await startWecomAuth('/staff/delivery');
  } catch (e) {
    errMsg.value = e instanceof ApiError ? e.message : '无法发起授权，请回到工作台重进';
  }
}
</script>

<style lang="scss" scoped>
.ab-bind {
  min-height: 100vh;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: $space-4;
  background: $c-bg;

  &__card {
    width: 100%;
    max-width: 380px;
    margin-top: $space-4;
    padding: $space-5;
    background: $c-surface;
    border: 1px solid $c-border;
    border-radius: $radius-lg;
  }

  &__title {
    margin: 0 0 $space-2;
    font-size: $fs-h2;
    color: $c-text;
  }

  &__lead {
    margin: 0 0 $space-4;
    font-size: $fs-caption;
    line-height: 1.7;
    color: $c-text-weak;

    strong {
      color: $c-text;
    }
  }

  &__field {
    display: block;
    margin-bottom: $space-3;
  }

  &__label {
    display: block;
    margin-bottom: $space-1;
    font-size: $fs-caption;
    color: $c-text-weak;
  }

  /* 16px 起：iOS 上小于 16px 的输入框聚焦时会自动放大整页，员工会以为界面坏了 */
  &__input {
    width: 100%;
    min-height: 44px;
    padding: 0 $space-3;
    border: 1px solid $c-border;
    border-radius: $radius-md;
    background: $c-bg;
    color: $c-text;
    font-size: 16px;
    box-sizing: border-box;

    &:focus {
      outline: none;
      border-color: $c-text;
    }
  }

  &__error {
    margin: 0 0 $space-3;
    padding: $space-2 $space-3;
    border-radius: $radius-md;
    background: rgba(197, 48, 48, 0.08);
    color: $c-warn-fg;
    font-size: $fs-caption;
    line-height: 1.6;
  }

  &__warn {
    margin: 0 0 $space-4;
    padding: $space-3;
    border-radius: $radius-md;
    background: rgba(197, 48, 48, 0.08);
    color: $c-warn-fg;
    font-size: $fs-caption;
    line-height: 1.6;
  }

  &__btn {
    width: 100%;
    min-height: 44px;
    margin-top: $space-2;
    border: 0;
    border-radius: $radius-md;
    background: $c-text;
    color: #fff;
    font-size: $fs-body;
    cursor: pointer;

    &:disabled {
      opacity: 0.6;
      cursor: default;
    }
  }

  &__hint {
    margin: $space-4 0 0;
    font-size: $fs-caption;
    line-height: 1.6;
    color: $c-text-weak;
  }
}
</style>

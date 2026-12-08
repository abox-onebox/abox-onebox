import { Module } from '@nestjs/common';

import { WecomTokenService } from './wecom-token.service';

/**
 * 企微 `access_token` 的**唯一持有者**（2026-12-08 拆出）
 *
 * ## 为什么单独成模块，而不是留在 `WecomKbModule` 里
 *
 * 免登要用同一个应用的 `access_token` 去调 `auth/getuserinfo`；而 `WecomKbModule`
 * 带着十几个 controller 和一串业务依赖。让 `AuthModule` 去 import 它是「为了一把钥匙
 * 搬一座仓库」，且极易和 `AuthModule` 成环（Nest 启动直接报
 * `Nest cannot create the module instance`）。
 *
 * ## 更关键的一条：token **必须只有一份缓存**
 *
 * 企业微信的 `gettoken` 每次调用都会签发**新的** `access_token`，**旧的 5 分钟后失效**。
 * 若两处各自缓存，就会互相把对方的 token 顶掉 —— 现象是随机 `errcode 42001`
 * （token 过期），而且两边日志都显示「我刚刷新过」，极难定位。
 * ⇒ 任何需要用企微 token 的模块，**只能注入本模块的 `WecomTokenService`**，
 *    不许再写第二份 `gettoken` 调用（包括在 service 里临时 fetch）。
 */
@Module({
  providers: [WecomTokenService],
  exports: [WecomTokenService],
})
export class WecomTokenModule {}

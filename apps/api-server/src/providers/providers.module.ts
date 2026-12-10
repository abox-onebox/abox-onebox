import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import {
  StorageProvider,
  STORAGE_PROVIDER,
  PendingCloudStorageProvider,
} from './storage/storage.provider';
import { LocalStorageProvider } from './storage/local-storage.provider';
import { FlexPayoutProvider, FLEX_PAYOUT_PROVIDER } from './flex-payout/flex-payout.provider';
import { MockFlexPayoutProvider } from './flex-payout/mock-flex-payout.provider';
import { WX_MINI_PROVIDER, WxMiniProvider } from './wx-mini/wx-mini.provider';
import { MockWxMiniProvider } from './wx-mini/mock-wx-mini.provider';
import { RealWxMiniProvider } from './wx-mini/real-wx-mini.provider';
import { WX_PAY_PROVIDER, WxPayProvider } from './wx-pay/wx-pay.provider';
import { MockWxPayProvider } from './wx-pay/mock-wx-pay.provider';
import { RealWxPayProvider } from './wx-pay/real-wx-pay.provider';
import { WX_TRANSFER_PROVIDER, WxTransferProvider } from './wx-transfer/wx-transfer.provider';
import { MockWxTransferProvider } from './wx-transfer/mock-wx-transfer.provider';
import { RealWxTransferProvider } from './wx-transfer/real-wx-transfer.provider';
import {
  WX_NOTIFY_PROVIDER,
  WxNotifyProvider,
  MockWxNotifyProvider,
} from './wx-notify/wx-notify.provider';
import { RealWxNotifyProvider } from './wx-notify/real-wx-notify.provider';
import { WxAccessTokenService } from './wx-access-token.service';
import { WecomGroupService } from './wecom-group/wecom-group.service';
import { WecomAppNotifyService } from './wecom-app-notify/wecom-app-notify.service';
import { WecomTokenModule } from '../modules/wecom-kb/wecom-token.module';

/**
 * 外部依赖模块（全局）
 *
 * 按环境变量在 mock / real 之间切换，业务代码只依赖抽象类型，**不判断模式**：
 *   PROVIDER_MODE=mock → 无需任何真实账号即可跑通全链路（本地开发）
 *   PROVIDER_MODE=real → 走真实微信小程序 / 微信支付 / 灵活用工平台（云端）
 *   STORAGE_DRIVER     → local 零依赖；cos/minio 需补依赖后启用
 */
@Global()
@Module({
  imports: [WecomTokenModule],
  providers: [
    /**
     * ⭐ access_token 的**唯一持有者**（`@Global` 模块内 ⇒ 全应用单例）
     *
     * 微信小程序 token 是全局唯一的：取新的会让旧的立刻失效。所以凡是需要它的人
     * —— 登录取手机号、订阅消息发送、模板关键词校验 —— 都必须拿**同一个实例**，
     * 各自缓存必在并发时互相顶掉。
     */
    WxAccessTokenService,
    {
      provide: WX_MINI_PROVIDER,
      inject: [ConfigService, WxAccessTokenService],
      useFactory: (cfg: ConfigService, tokens: WxAccessTokenService): WxMiniProvider =>
        cfg.get<string>('app.drivers.providerMode') === 'real'
          ? new RealWxMiniProvider(cfg, tokens)
          : new MockWxMiniProvider(cfg),
    },
    {
      provide: WX_PAY_PROVIDER,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): WxPayProvider =>
        cfg.get<string>('app.drivers.providerMode') === 'real'
          ? new RealWxPayProvider(cfg)
          : new MockWxPayProvider(cfg),
    },
    {
      provide: WX_NOTIFY_PROVIDER,
      inject: [ConfigService, WxAccessTokenService],
      /**
       * ⚠️ 2026-11-18 修正：此前这里**无条件**返回 `MockWxNotifyProvider`，
       * 连 `PROVIDER_MODE` 都没读。后果是线上 6 个已接线的订阅场景
       * （退款结果 / 佣金入账 / 截单提醒 / 团长申请 / 楼宇停供履约 / 停供退款）
       * 全部「投递成功」：`ab_message` 写满 `status=success`，微信侧一条都没收到。
       *
       * 这类假成功比报错更难发现 —— 日志有记录、业务不报错、用户只是"没收到"，
       * 而一张全是 success 的表不会引起任何人怀疑。故与其他四个通道统一口径：
       * **real 走真实发送，mock 才打日志**。
       */
      useFactory: (cfg: ConfigService, tokens: WxAccessTokenService): WxNotifyProvider =>
        cfg.get<string>('app.drivers.providerMode') === 'real'
          ? new RealWxNotifyProvider(cfg, tokens)
          : new MockWxNotifyProvider(),
    },
    {
      provide: FLEX_PAYOUT_PROVIDER,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): FlexPayoutProvider => new MockFlexPayoutProvider(cfg),
    },
    {
      /**
       * 团长佣金打款通道（微信「商家转账」· 2026-12-10 新增）
       *
       * ⛔ **不要**在这里按 `WXPAY_TRANSFER_ENABLED` 回落成 mock。
       *    在 real 环境里用 mock 替代真通道，等于让「发起转账」**静默地假装成功**：
       *    提现单变 `success`、团长收到「已到账」通知、而钱一分没动。
       *    这正是 `WX_NOTIFY_PROVIDER` 在 2026-11-18 栽过的同一个坑（见下方注释）。
       * ⇒ 模式只由 `PROVIDER_MODE` 决定；「未开通转账权限」由 `PayoutService`
       *    在调用前显式拒绝（可读的错误），而不是偷偷换个实现。
       */
      provide: WX_TRANSFER_PROVIDER,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): WxTransferProvider =>
        cfg.get<string>('app.drivers.providerMode') === 'real'
          ? new RealWxTransferProvider(cfg)
          : new MockWxTransferProvider(),
    },
    {
      provide: STORAGE_PROVIDER,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): StorageProvider => {
        const driver = cfg.get<string>('app.drivers.storage') ?? 'local';
        return driver === 'local'
          ? new LocalStorageProvider(cfg)
          : new PendingCloudStorageProvider(driver as 'cos' | 'minio');
      },
    },
    WecomGroupService,
    /**
     * 企微**自建应用**消息通道（2026-12-09）
     *
     * 与 `WecomGroupService` 并存而不是替代它：群通道给「一群人协同」，应用通道给
     * 「该谁看就谁看」。二者由调用方择优，**同一条通知不许两条通道都发**（会重复打扰）。
     * 依赖 `WecomTokenModule` 的 token（同一应用只能有一份缓存，见该模块注释）。
     */
    WecomAppNotifyService,
  ],
  exports: [
    /** 让 `admin/template` 等模块能注入同一个 token 实例（模板校验要用） */
    WxAccessTokenService,
    WX_MINI_PROVIDER,
    WX_PAY_PROVIDER,
    WX_NOTIFY_PROVIDER,
    FLEX_PAYOUT_PROVIDER,
    WX_TRANSFER_PROVIDER,
    STORAGE_PROVIDER,
    WecomGroupService,
    WecomAppNotifyService,
  ],
})
export class ProvidersModule {}

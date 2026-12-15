import { ApiProperty } from '@nestjs/swagger';

/**
 * 「自动到账」授权 · 出参（团长端 / 后台共用形状）
 *
 * ⚠️ 出参**刻意不含** `authorization_id` 与 `package_info`：
 *    前者是资金凭据，端上拿到也没有用（转账由服务端发起）；
 *    后者只在申请那一刻需要一次，走 `POST /leader/payout-authorization` 的应答单独下发。
 *    把长串凭据塞进状态接口，只会让它们出现在日志与埋点里。
 */
export class PayoutAuthView {
  @ApiProperty({ description: 'NONE / WAIT_USER_CONFIRM / TAKING_EFFECT / CLOSED' })
  state!: string;

  @ApiProperty({ description: '是否已开通自动到账（每笔佣金无需再点收款）' })
  authorized!: boolean;

  @ApiProperty({ description: '转账通道是否可用；false 时端上不展示开通入口' })
  available!: boolean;

  @ApiProperty({ description: '本地是否已存到微信授权单号（不返回原值）' })
  hasAuthorizationId!: boolean;

  @ApiProperty({ description: '授权生效时刻（ISO）', nullable: true })
  authorizedAt!: string | null;

  @ApiProperty({ description: '给团长看的一句话说明' })
  note!: string;
}

/** 申请授权 · 出参（含拉起授权页所需三件套） */
export class ApplyPayoutAuthView {
  @ApiProperty({ description: '授权单状态' })
  state!: string;

  @ApiProperty({ description: '是否已生效（mock 通道会直接返回 true）' })
  authorized!: boolean;

  @ApiProperty({
    description: '拉起「免确认收款授权页」的凭据（`package_info`）；已生效或 mock 时为 null',
    nullable: true,
  })
  packageInfo!: string | null;

  @ApiProperty({ description: '商户号（与 packageInfo 配套）', nullable: true })
  mchId!: string | null;

  @ApiProperty({ description: '小程序 appId（与 packageInfo 配套）', nullable: true })
  appId!: string | null;

  @ApiProperty({ description: '给团长看的一句话说明' })
  note!: string;
}

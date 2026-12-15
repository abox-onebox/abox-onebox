import { Column, CreateDateColumn, Entity, Index, UpdateDateColumn } from 'typeorm';

import { bigintTransformer, PkColumn } from './transformers';

/**
 * ab_payout_authorization 微信「免确认收款」授权单（2026-12-14 · 只增表）
 *
 * ## 为什么需要这张表
 *
 * 确认模式下**每一笔**佣金都要团长进小程序点「立即收款」，而按钮在提现记录第三屏。
 * 实测反馈是「找不到、来问客服」—— 团长规模一上来，客服触点随提现笔数线性增长。
 * 微信官方对此给的解法就是「用户授权免确认」：用户点一次「同意」，
 * 此后转账直接进零钱，既无 24 小时过期，也没有「点了没看见」。
 *
 * ## 一个团长只留一行（`uk_payout_auth_leader` 唯一）
 *
 * 微信原文：**一个用户账号对应唯一一个生效中的授权**。
 * 故本表按团长 upsert：失效后重新申请时**复用同一行**、换 `out_authorization_no`，
 * 而不是每次插一行 —— 插多行的直接后果是「回调回来不知道更新哪一条」。
 *
 * ## 状态口径
 *
 * - `NONE`：从未申请（行不存在时按此理解，端上/后台都按未授权处理）
 * - `WAIT_USER_CONFIRM`：已创建授权单，等用户在微信授权页点「同意」（**24 小时**有效）
 * - `TAKING_EFFECT`：授权生效 —— **此后转账不再需要用户确认**
 * - `CLOSED`：用户超期未确认、用户自行关闭、或平台解除
 *
 * ⛔ `authorization_id` 是转账的唯一凭据：授权生效但没存下它，等于白让用户点了一次，
 *    下一笔仍需确认。回调与「查授权结果」两条路径都要把它落库。
 */
@Entity('ab_payout_authorization')
@Index('uk_payout_auth_leader', ['leaderId'], { unique: true })
@Index('uk_payout_auth_out_no', ['outAuthorizationNo'], { unique: true })
export class PayoutAuthorization {
  @PkColumn()
  id!: number;

  @Column({
    name: 'leader_id',
    type: 'bigint',
    transformer: bigintTransformer,
    comment: 'ab_team_leader.id',
  })
  leaderId!: number;

  @Column({
    name: 'user_id',
    type: 'bigint',
    transformer: bigintTransformer,
    comment: 'ab_user.id（openid 所属用户）',
  })
  userId!: number;

  @Column({
    name: 'openid',
    type: 'varchar',
    length: 64,
    comment: '授权时的收款用户 openid（与商户 AppID 同源）',
  })
  openid!: string;

  @Column({
    name: 'out_authorization_no',
    type: 'varchar',
    length: 32,
    comment: '商户侧授权单号（唯一；重新申请时换号）',
  })
  outAuthorizationNo!: string;

  @Column({
    name: 'authorization_id',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '微信免确认收款授权单号（授权生效后才有，转账凭据）',
  })
  authorizationId!: string | null;

  @Column({
    name: 'state',
    type: 'varchar',
    length: 24,
    default: 'NONE',
    comment: 'NONE / WAIT_USER_CONFIRM / TAKING_EFFECT / CLOSED',
  })
  state!: string;

  @Column({
    name: 'scene_id',
    type: 'varchar',
    length: 36,
    nullable: true,
    comment: '授权时使用的转账场景（必须与后续转账场景一致）',
  })
  sceneId!: string | null;

  @Column({
    name: 'package_info',
    type: 'varchar',
    length: 1024,
    nullable: true,
    comment: '拉起授权页凭据（24 小时内可复用，重新申请即覆盖）',
  })
  packageInfo!: string | null;

  @Column({
    name: 'authorized_at',
    type: 'datetime',
    nullable: true,
    comment: '授权生效时刻（微信回调/查单确认）',
  })
  authorizedAt!: Date | null;

  @Column({
    name: 'revoked_at',
    type: 'datetime',
    nullable: true,
    comment: '解除时刻（用户或平台发起）',
  })
  revokedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt!: Date;
}

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { ErrorCode } from '../../common/constants/error-code';
import { BizException } from '../../common/exceptions/biz.exception';
import { TeamLeader } from '../../database/entities/leader.entity';
import { PayoutAuthorization } from '../../database/entities/payout-authorization.entity';
import { User } from '../../database/entities/user.entity';
import { sanitizeUserDisplayName } from '../../providers/wx-transfer/wx-transfer.provider';
import { ApplyPayoutAuthView, PayoutAuthView } from './dto/payout-authorization.dto';
import { PayoutService } from './payout.service';

/** 授权单状态（与 `ab_payout_authorization.state` 同口径） */
const STATE_NONE = 'NONE';
const STATE_WAITING = 'WAIT_USER_CONFIRM';
const STATE_EFFECTIVE = 'TAKING_EFFECT';
const STATE_CLOSED = 'CLOSED';

/**
 * 待确认授权单的复用窗口（24 小时，与微信「授权申请有效期」一致）
 *
 * 微信规定：同一用户在同一转账场景下，「待确认 + 已生效」授权单最多 5 个；
 * 用户在授权页点「取消」后再点「去确认」，若每次新建，点几次就撞上限、拉不起授权页。
 */
const AUTH_WAIT_TTL_MS = 24 * 3600_000;

/**
 * 微信「免确认收款」授权编排（2026-12-14）
 *
 * ## 它解决的问题（运营原话）
 *
 * 「每笔提现都要团长进小程序点『立即收款』，按钮还藏得深，一般人很难找到，
 *   会反复咨询我们，这个很麻烦。」
 *
 * 这是**确认模式的固有成本**，不是 UI 问题：微信规定确认模式下每一笔都要用户点。
 * 官方给的解法就是本文件做的「用户授权免确认」——用户点一次「同意」，
 * 此后转账直接进零钱（`transfer-bills/transfer`），既无 24 小时过期，
 * 也没有「钱在哪」的追问。
 *
 * ## 三条必须守住的规则
 *
 * 1. **一个团长只留一行**：微信要求「一个用户对应唯一生效授权」，
 *    故本服务按 `leader_id` upsert（重新申请换 `out_authorization_no`），不插多行 ——
 *    插多行会让回调回来时不知道该更新哪一条。
 * 2. **拿不到 `authorization_id` 就不算授权成功**：授权生效但没存下它，
 *    下一笔仍要用户确认，等于让用户白点一次。
 * 3. **授权失败绝不影响提现**：用户不授权只是回到「确认模式」，
 *    所以这里**从不抛错到提现链路**，失败只降级 + 打日志。
 */
@Injectable()
export class PayoutAuthorizationService {
  private readonly logger = new Logger('PayoutAuth');

  constructor(
    @InjectRepository(PayoutAuthorization)
    private readonly repo: Repository<PayoutAuthorization>,
    @InjectRepository(TeamLeader)
    private readonly leaderRepo: Repository<TeamLeader>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly payout: PayoutService,
    private readonly config: ConfigService,
  ) {}

  /** 通道是否可用（端上据此决定要不要展示「自动到账」入口） */
  private get available(): boolean {
    return this.payout.isReady;
  }

  private get authNotifyUrl(): string {
    return this.config.get<string>('wechat.pay.transfer.authNotifyUrl') ?? '';
  }

  /** 团长端：查询授权状态 */
  async status(leaderId: number): Promise<PayoutAuthView> {
    const row = await this.repo.findOne({ where: { leaderId } });
    const state = row?.state ?? STATE_NONE;
    const effective = state === STATE_EFFECTIVE && !!row?.authorizationId;
    return {
      state,
      authorized: effective,
      available: this.available,
      /** ⚠️ 只回「有没有」，不回原值：这是资金凭据，端上不需要它 */
      hasAuthorizationId: !!row?.authorizationId,
      authorizedAt: row?.authorizedAt ? row.authorizedAt.toISOString() : null,
      note: !this.available
        ? '微信商家转账通道未开通，暂时无法开通自动到账'
        : effective
          ? '已开通自动到账：以后佣金审批通过后直接进微信零钱，不用再点收款'
          : state === STATE_WAITING
            ? '授权页面已申请，需你本人在微信里点「同意」后生效'
            : '未开通自动到账：每笔提现需你手动点「立即收款」领取',
    };
  }

  /**
   * 申请（或复用）免确认收款授权
   *
   * ⭐ 已生效则直接返回「已授权」，**不重复创建授权单** ——
   *    微信限制同一用户同场景最多 5 个「待确认 + 已生效」授权单，重复申请会撞限制。
   *
   * ⭐ 待确认且 `package_info` 仍在 24h 内：**复用原授权单**，不让用户「取消一次就多一张单」
   *    （2026-12-15 补）。端上「去微信确认」可反复点，每次新建会很快耗尽 5 单额度。
   */
  async apply(leader: TeamLeader): Promise<ApplyPayoutAuthView> {
    const leaderId = Number(leader.id);
    const row = await this.repo.findOne({ where: { leaderId } });
    if (row?.state === STATE_EFFECTIVE && row.authorizationId) {
      return {
        state: STATE_EFFECTIVE,
        authorized: true,
        packageInfo: null,
        mchId: null,
        appId: null,
        note: '已开通自动到账，无需重复授权',
      };
    }

    if (!this.available) {
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        '微信商家转账通道未开通，暂时无法开通自动到账；提现仍可在记录里点「立即收款」领取',
        undefined,
        { field: 'channel', enabled: false },
      );
    }

    if (row?.state === STATE_WAITING && row.packageInfo) {
      const touched = row.updatedAt ?? row.createdAt;
      if (touched && Date.now() - new Date(touched).getTime() < AUTH_WAIT_TTL_MS) {
        return {
          state: STATE_WAITING,
          authorized: false,
          packageInfo: row.packageInfo,
          mchId: this.config.get<string>('wechat.pay.mchId') ?? null,
          appId: this.config.get<string>('wechat.mini.appId') ?? null,
          note: '请在微信弹出的页面点「同意」，授权后佣金将直接进零钱',
        };
      }
    }

    const user = await this.userRepo.findOne({ where: { id: Number(leader.userId) } });
    const openid = user?.openid ?? '';
    if (!openid) {
      throw new BizException(
        ErrorCode.PAYOUT_NOT_BOUND,
        '你的账号还没有微信身份信息（不是从小程序登录），无法开通自动到账；' +
          '请先在小程序内重新登录后重试',
        undefined,
        { field: 'openid' },
      );
    }

    /**
     * 授权单号：`PA` + 北京时间 `yyyyMMddHHmmss` + 4 位随机
     *
     * ⚠️ 只允许数字与大小写字母（≤32），且**每次申请换号**：
     *    微信规定超期未确认的授权单不可复用同一单号重新申请。
     */
    const outAuthorizationNo = this.newAuthorizationNo();

    const result = await this.payout.authorize({
      outAuthorizationNo,
      openid,
      // ⚠️ 清洗后再传：微信禁表情/控制字符，普通空格也会被拒（400 PARAM_ERROR）
      userDisplayName: sanitizeUserDisplayName(leader.realName, `ABox团长${leaderId}`),
      notifyUrl: this.authNotifyUrl,
    });

    const state = result.state === STATE_EFFECTIVE ? STATE_EFFECTIVE : STATE_WAITING;
    const now = new Date();

    /**
     * ⛔ 用 upsert 而不是 insert：`uk_payout_auth_leader` 唯一，
     *    一个团长只能有一行；插第二行会直接撞唯一键（现场表现成「500 保存失败」）。
     */
    if (row) {
      await this.repo.update(
        { id: row.id },
        {
          openid,
          userId: Number(leader.userId),
          outAuthorizationNo,
          authorizationId: result.authorizationId ?? null,
          state,
          sceneId: this.config.get<string>('wechat.pay.transfer.sceneId') ?? null,
          packageInfo: result.packageInfo ?? null,
          authorizedAt: state === STATE_EFFECTIVE ? now : null,
          revokedAt: null,
        },
      );
    } else {
      await this.repo.insert({
        leaderId,
        userId: Number(leader.userId),
        openid,
        outAuthorizationNo,
        authorizationId: result.authorizationId ?? null,
        state,
        sceneId: this.config.get<string>('wechat.pay.transfer.sceneId') ?? null,
        packageInfo: result.packageInfo ?? null,
        authorizedAt: state === STATE_EFFECTIVE ? now : null,
        revokedAt: null,
      });
    }

    this.logger.log(
      `申请免确认授权 leader=${leaderId} outAuthNo=${outAuthorizationNo} state=${state}`,
    );

    /**
     * mock 通道直接返回「已生效」且没有 package_info：此时端上无需拉起授权页，
     * 直接按「已开通」处理（本地/联调不该被微信页面挡住）。
     */
    return {
      state,
      authorized: state === STATE_EFFECTIVE,
      packageInfo: result.packageInfo ?? null,
      mchId: this.config.get<string>('wechat.pay.mchId') ?? null,
      appId: this.config.get<string>('wechat.mini.appId') ?? null,
      note:
        state === STATE_EFFECTIVE
          ? '已开通自动到账'
          : '请在微信弹出的页面点「同意」，授权后佣金将直接进零钱',
    };
  }

  /**
   * 授权回调（`/pay/authorization-notify`）
   *
   * ⚠️ 无论本地是否命中授权单，只要**验签通过**就回 `SUCCESS`：
   *    微信对非 200/非 SUCCESS 会持续重试，而重试解决不了「我们没存这条单」。
   */
  async handleNotify(
    headers: Record<string, unknown>,
    rawBody: string,
  ): Promise<{ code: string; message: string }> {
    const parsed = await this.payout.parseAuthorizationNotify(headers, rawBody);
    if (!parsed.outAuthorizationNo) {
      this.logger.warn('授权回调缺少 out_authorization_no，已忽略');
      return { code: 'SUCCESS', message: '成功' };
    }

    const row = await this.repo.findOne({
      where: { outAuthorizationNo: parsed.outAuthorizationNo },
    });
    if (!row) {
      this.logger.warn(
        `授权回调找不到授权单 outAuthNo=${parsed.outAuthorizationNo}（可能是重复通知或已清理）`,
      );
      return { code: 'SUCCESS', message: '成功' };
    }

    const effective = parsed.effective;
    const state = effective
      ? STATE_EFFECTIVE
      : parsed.state === 'CLOSED'
        ? STATE_CLOSED
        : row.state;
    await this.repo.update(
      { id: row.id },
      {
        state,
        authorizationId: parsed.authorizationId ?? row.authorizationId,
        authorizedAt: effective ? new Date() : row.authorizedAt,
        revokedAt: state === STATE_CLOSED ? new Date() : row.revokedAt,
      },
    );

    this.logger.log(
      `授权回调 leader=${row.leaderId} outAuthNo=${row.outAuthorizationNo} ` +
        `state=${state} authId=${parsed.authorizationId ? '有' : '无'}`,
    );
    return { code: 'SUCCESS', message: '成功' };
  }

  /**
   * 查单兜底（回调丢失时运营点「刷新授权状态」）
   *
   * ⚠️ 保留期 30 天；超期查不到不代表授权失效，**不得**据此把本地改成未授权。
   */
  async sync(leaderId: number): Promise<PayoutAuthView> {
    const row = await this.repo.findOne({ where: { leaderId } });
    if (!row || row.state === STATE_EFFECTIVE) return this.status(leaderId);

    const res = await this.payout.queryAuthorization(row.outAuthorizationNo);
    if (res.found) {
      const effective =
        res.state === STATE_EFFECTIVE && (!!res.authorizationId || !!row.authorizationId);
      await this.repo.update(
        { id: row.id },
        {
          state: effective ? STATE_EFFECTIVE : res.state === 'CLOSED' ? STATE_CLOSED : row.state,
          authorizationId: res.authorizationId ?? row.authorizationId,
          authorizedAt: effective ? (row.authorizedAt ?? new Date()) : row.authorizedAt,
        },
      );
    }
    return this.status(leaderId);
  }

  /**
   * 解除授权（团长自助 / 后台代操作）
   *
   * ⚠️ 解除只影响**后续**转账；已经发起的转账照常。
   *    解除后该团长回到确认模式（每笔需点「立即收款」）。
   */
  async revoke(leaderId: number): Promise<PayoutAuthView> {
    const row = await this.repo.findOne({ where: { leaderId } });
    if (!row || row.state !== STATE_EFFECTIVE) return this.status(leaderId);

    try {
      await this.payout.revokeAuthorization(row.outAuthorizationNo);
    } catch (e) {
      /**
       * 微信侧解除失败不阻断本地：钱的安全性由「商户主动不发起转账」保证，
       * 而本地标记 CLOSED 后我们不会再走免确认通道 —— 这是更保守的方向。
       */
      this.logger.warn(
        `微信侧解除授权失败 outAuthNo=${row.outAuthorizationNo}：${(e as Error).message}（本地仍标记为已解除）`,
      );
    }

    await this.repo.update(
      { id: row.id },
      { state: STATE_CLOSED, revokedAt: new Date(), authorizationId: null, packageInfo: null },
    );
    this.logger.log(`解除免确认授权 leader=${leaderId} outAuthNo=${row.outAuthorizationNo}`);
    return this.status(leaderId);
  }

  /**
   * 出款前取「可用的授权单号」
   *
   * @returns `authorization_id` 或 `null`（null = 走原有的「用户确认」通道）
   *
   * ⚠️ 这里**不做兜底查询**：出款是资金动作，不能因为一次额外网络调用超时就改变路径。
   *    授权状态由回调 + 后台「刷新授权状态」维护，足够新。
   */
  async effectiveAuthorizationId(leaderId: number): Promise<string | null> {
    const row = await this.repo.findOne({ where: { leaderId } });
    if (!row) return null;
    if (row.state !== STATE_EFFECTIVE) return null;
    return row.authorizationId || null;
  }

  /** 后台：授权列表（只给运营看，不含 package_info 这类一次性凭据） */
  async adminList(): Promise<
    Array<{
      leaderId: number;
      leaderName: string | null;
      state: string;
      authorizedAt: string | null;
      revokedAt: string | null;
    }>
  > {
    const rows = await this.repo.find({ order: { updatedAt: 'DESC' }, take: 200 });
    const leaderIds = rows.map((r) => Number(r.leaderId));
    const leaders = leaderIds.length
      ? await this.leaderRepo.find({ where: leaderIds.map((id) => ({ id })) })
      : [];
    const nameById = new Map(leaders.map((l) => [Number(l.id), l.realName ?? null]));
    return rows.map((r) => ({
      leaderId: Number(r.leaderId),
      leaderName: nameById.get(Number(r.leaderId)) ?? null,
      state: r.state,
      authorizedAt: r.authorizedAt ? r.authorizedAt.toISOString() : null,
      revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
    }));
  }

  /** `PA` + 北京时间 yyyyMMddHHmmss + 4 位随机（≤32，仅字母数字） */
  private newAuthorizationNo(): string {
    const bj = new Date(Date.now() + 8 * 3600_000);
    const p = (n: number, w = 2) => String(n).padStart(w, '0');
    const ts =
      `${bj.getUTCFullYear()}${p(bj.getUTCMonth() + 1)}${p(bj.getUTCDate())}` +
      `${p(bj.getUTCHours())}${p(bj.getUTCMinutes())}${p(bj.getUTCSeconds())}`;
    const rand = Math.random().toString(36).slice(2, 6).toUpperCase().padEnd(4, 'X');
    return `PA${ts}${rand}`;
  }
}

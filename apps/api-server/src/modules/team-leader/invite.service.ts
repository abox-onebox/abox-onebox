import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';

import { LeaderLevel } from '@abox/shared-types';

import { UserStatus } from '../../common/constants/user-status';
import { isLeaderActive } from '../../common/utils/leader-scope';
import { normalizePage, paginate } from '../../common/utils/response';
import { now } from '../../common/utils/time';
import { LeaderInvite, TeamLeader } from '../../database/entities/leader.entity';
import { User } from '../../database/entities/user.entity';
import { CouponService } from '../coupon/coupon.service';

type PageInput = { page?: unknown; pageSize?: unknown };

/**
 * 团长推荐关系服务（C2 晋级审计 · M2-2.9）
 *
 * 口径（《ER v2.1》§4.2 实体注释 + 表结构评审意见 P0-4）：
 *   · 一个用户**只绑定一个邀请人**（`uk_invite_invitee` 唯一键兜底）；
 *   · `inviter_leader_id` **可空**以支持 C3 自荐申请（`channel='self'`）；
 *   · `is_formal` 是冗余位（被邀请人是否已达正式及以上），避免高频 JOIN
 *     `ab_team_leader` 判等级。
 *
 * 何时落表：
 *   ① 用户经邀请链接/小程序码/海报进入 → U3 落地页「授权加入」时建记录
 *      （`channel` = link/qrcode/poster）—— **`bindOnInvite`**（2026-09-18 补 · 缺陷 #92）
 *   ② 用户直接申请团长（自荐）→ 本服务的 `bindOnApply` 建 `channel='self'` 记录
 *   ⚠️ 二者互斥：若已存在绑定记录，另一条路径**只回填** `invitee_leader_id`，不覆盖邀请人。
 */
@Injectable()
export class LeaderInviteService {
  private readonly logger = new Logger('LeaderInvite');

  constructor(
    @InjectRepository(LeaderInvite) private readonly inviteRepo: Repository<LeaderInvite>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
    private readonly couponService: CouponService,
  ) {}

  /**
   * ① 用户经**邀请链接 / 小程序码 / 海报**进入 → 「授权加入」绑定时落推荐关系
   * （U3 落地页 · `channel` = `link` / `qrcode` / `poster`）
   *
   * ⭐ 2026-09-18 补 · 收口**缺陷 #92**：本文件头注的「何时落表 ①」长期**只有描述没有实现**
   *    （`ab_leader_invite` 全仓只有 `bindOnApply` 一条写点），而 `ab_user.building_id` /
   *    `team_leader_id` **全仓没有生产写点** —— 于是扫码进来的人**服务端侧根本没被绑定**，
   *    落地页只能「本地记一笔」。本方法 + `AuthService.login` 的 `leaderCode` 分支共同补上。
   *
   * ## 语义（三条，都必须守住）
   * 1. **已有记录 → 不改写邀请人**：`inviter_leader_id` / `inviter_user_id` 是**历史事实** ——
   *    它决定「谁的介绍转正数 +1」（C2 晋级第二条件）/「谁领推荐返券」。用户后来扫了别人的码
   *    （`ab_user.team_leader_id` 改跟随）**不能**把这条历史改掉，否则等于
   *    篡改前一个邀请人的晋级依据 / 返券归属。故本方法对已存在的行**幂等返回**。
   * 2. **自荐记录（`channel='self'`）不被覆盖**：那是「无邀请人」的既成事实，
   *    扫一个码不能把它变成「有人邀请」（同 `bindOnApply` 的反向保护）。
   * 3. **被邀请人此刻还不是团长** → `invitee_leader_id` 留空、`is_formal = 0`；
   *    将来他申请成为团长时由 `bindOnApply` 回填 `invitee_leader_id`，
   *    转正（正式及以上）时由 `markFormal` 把 `is_formal` 翻成 1。
   *    ⇒ L21「我的推荐」因此会同时列出**已转正团长**与**尚未申请的普通用户**，
   *      这正是 `listMyInvites` 出参里 `isLeader` / `traineeCount` 两个字段的用途。
   */
  async bindOnInvite(
    userId: number,
    opts: {
      inviterLeaderId?: number | null;
      inviterUserId?: number | null;
      channel: string;
      inviteCode?: string | null;
    },
    manager?: EntityManager,
  ): Promise<LeaderInvite> {
    const repo = manager ? manager.getRepository(LeaderInvite) : this.inviteRepo;
    const existed = await repo.findOne({ where: { inviteeUserId: userId } });
    if (existed) return existed;

    return repo.save({
      inviterLeaderId: opts.inviterLeaderId ?? null,
      inviterUserId: opts.inviterUserId ?? null,
      inviteeUserId: userId,
      inviteeLeaderId: null,
      inviteCode: opts.inviteCode ?? null,
      channel: opts.channel,
      bindAt: now(),
      inviteeLevel: null,
      isFormal: 0,
    });
  }

  /**
   * 申请团长时落/补推荐关系
   *
   * 推荐人身份（2026-10-23 补 · 非团长可推荐）：
   *   · `opts.inviterLeaderId` —— 邀请人是**在职团长**（LDR 码）；
   *   · `opts.inviterUserId`   —— 邀请人是**普通用户**（USR 码，非团长推荐）。
   *   两者互斥；都不传 = 自荐（无邀请人，`channel='self'`）。
   *
   * ⚠️ 2026-12-04 起：**落库前必须过 `verifiedInviter()`** ——
   *    入参来自 `parseReferralCode` 的**纯解码、无签名**结果（`share.service.ts`，
   *    末尾还有「纯数字按团长 id」的联调兼容分支），不校验就等于「请求体填什么 id
   *    就写什么 `inviter_leader_id`」。理由与取舍见该方法的注释。
   *
   * @returns 最终生效的推荐记录
   */
  async bindOnApply(
    userId: number,
    leaderId: number,
    level: LeaderLevel,
    opts: {
      inviterLeaderId?: number | null;
      inviterUserId?: number | null;
      channel?: string;
    } = {},
    manager?: EntityManager,
  ): Promise<LeaderInvite> {
    const repo = manager ? manager.getRepository(LeaderInvite) : this.inviteRepo;
    const existed = await repo.findOne({ where: { inviteeUserId: userId } });

    if (existed) {
      // 已由邀请链接绑定 → 只补「被邀请人转任团长后的 id / 等级快照」，邀请人不动；
      // 但若原记录**没有**邀请人且本次带推荐码（用户登录时未带码、申请时才传 ref），
      // 则**安全补填**（设置原本为 NULL 的邀请人，不是覆盖已存在的真实邀请人）。
      existed.inviteeLeaderId = leaderId;
      existed.inviteeLevel = level;
      if (
        !existed.inviterLeaderId &&
        !existed.inviterUserId &&
        (opts.inviterLeaderId || opts.inviterUserId)
      ) {
        // 只有「即将写入」的值要校验；已存在的邀请人是历史事实，不因对方今天停职而改写
        const inviter = await this.verifiedInviter(manager, userId, opts);
        existed.inviterLeaderId = inviter.inviterLeaderId;
        existed.inviterUserId = inviter.inviterUserId;
      }
      return repo.save(existed);
    }

    const inviter = await this.verifiedInviter(manager, userId, opts);
    return repo.save({
      inviterLeaderId: inviter.inviterLeaderId,
      inviterUserId: inviter.inviterUserId,
      inviteeUserId: userId,
      inviteeLeaderId: leaderId,
      channel: opts.channel ?? 'self',
      bindAt: now(),
      inviteeLevel: level,
      isFormal: 0,
    });
  }

  /**
   * 落库前校验推荐人是否真实可用（2026-12-04 · 收口「申请路径推荐人零校验」）
   *
   * ## 为什么要查这一下
   * 本方法的入参来自 `TeamLeaderService.apply` 的 `referralCode`，而那条链上的
   * `parseReferralCode` 是**纯解码、无签名**（`share.service.ts`），末尾还留着
   * 「纯数字按团长 id 处理」的本地联调兼容分支 ⇒ 请求体里填任意正整数就能把它
   * 原样写成 `inviter_leader_id`。对照：登录路径 `AuthService.bindInvite` 走
   * `leaderLookup.requireActiveByCode()`（码有效 + 在职），两条路径严格度本不该不一致。
   *
   * 脏数据本身不报错，但它能长成钱：`countFormal()` 按 `inviter_leader_id` 统计
   * 「介绍**转正**团长数」= C2 晋级第二条件。指向「已停职团长」时，之后别人的转正
   * 就会计入一个不该再晋级的人名下（费率 8% → 12%）。指向不存在的 id 只会在
   * 裂变列表里多一条无名记录、永远统计不到 —— 同为脏数据，一并收掉。
   *
   * ## 校验不过为什么是「落 NULL」而不是「抛错」
   * C3 口径是「申请即生效，没有人工审核」，L17 必须照常成功 —— 丢的只是推荐关系，
   * 不能让一个坏码把整个申请卡死（同 `AuthService.bindInvite` 的降级取向）。
   *
   * ## `inviterUserId` 为什么也要校验
   * 它对**晋级无贡献**（`countFormalByUser` 不进任何人的审计），但转正时
   * `markFormal` 会按它发 5 元 referral 券，而 `couponService.grant` 不做用户存在性
   * 校验 ⇒ 指向不存在的用户就落一张属于幽灵用户的券；填自己的 USR 码则自己领奖励。
   * 代价是一次主键查询，一并收掉。
   *
   * ⚠️ 在职判据走 `isLeaderActive`（`common/utils/leader-scope.ts` 唯一实现）——
   *    不在这里手写 `status === ACTIVE`，那正是「同一判据两份表述」的老病根。
   * ⚠️ 事务内传入 `manager` 时用它的仓储查，与本次写入同一个快照（避免读到事务外的旧态）。
   */
  private async verifiedInviter(
    manager: EntityManager | undefined,
    inviteeUserId: number,
    opts: { inviterLeaderId?: number | null; inviterUserId?: number | null },
  ): Promise<{ inviterLeaderId: number | null; inviterUserId: number | null }> {
    let inviterLeaderId = opts.inviterLeaderId ?? null;
    let inviterUserId = opts.inviterUserId ?? null;

    if (inviterLeaderId) {
      const leaderRepo = manager ? manager.getRepository(TeamLeader) : this.leaderRepo;
      const leader = await leaderRepo.findOne({ where: { id: inviterLeaderId } });
      if (!leader || !isLeaderActive(leader.status)) {
        this.logger.warn(
          `申请推荐人不可用，推荐关系落空：invitee=${inviteeUserId} ` +
            `inviterLeaderId=${inviterLeaderId} ` +
            `原因=${leader ? `团长非在职(status=${leader.status})` : '团长档案不存在'}`,
        );
        inviterLeaderId = null;
      }
    }

    if (inviterUserId) {
      if (Number(inviterUserId) === Number(inviteeUserId)) {
        this.logger.warn(`申请推荐人是自己，推荐关系落空：invitee=${inviteeUserId}`);
        inviterUserId = null;
      } else {
        const userRepo = manager ? manager.getRepository(User) : this.userRepo;
        const inviter = await userRepo.findOne({ where: { id: inviterUserId } });
        if (!inviter) {
          this.logger.warn(
            `申请推荐用户不存在，推荐关系落空：invitee=${inviteeUserId} ` +
              `inviterUserId=${inviterUserId}`,
          );
          inviterUserId = null;
        }
      }
    }

    return { inviterLeaderId, inviterUserId };
  }

  /**
   * 统计「经本人邀请且**已转正**（正式及以上）」的团长数 —— C2 晋级第二条件
   * （仅统计 `inviter_leader_id` 维度，即**团长**作为邀请人；非团长推荐走
   * `countFormalByUser`，不计入任何人的晋级）。
   *
   * ⚠️ 只认 `is_formal = 1`：`inviteeLeaderId` 非空仅代表对方成为团长（可能是见习），
   *    不足以计入「介绍 N 名**转正**团长」。
   */
  async countFormal(inviterLeaderId: number): Promise<number> {
    return this.inviteRepo.count({ where: { inviterLeaderId, isFormal: 1 } });
  }

  /**
   * 统计「经本人（普通用户）推荐且已转正」的团长数 —— 非团长推荐维度
   * （用于「我的推荐」汇总；非团长无等级，本值只用于展示，不驱动晋级）。
   */
  async countFormalByUser(inviterUserId: number): Promise<number> {
    return this.inviteRepo.count({ where: { inviterUserId, isFormal: 1 } });
  }

  /**
   * 标记被邀请人已转正（等级晋升到正式及以上时调用，M2-2.9 / 晋级任务）
   * @returns 是否发生了状态翻转（true 表示从「未转正」变为「已转正」，需回写邀请人计数）
   *
   * ## ⭐ 返佣规则（2026-10-23 · 产品裁定）
   *   ① **非团长推荐**（`inviter_user_id` 命中）→ 给该用户发 5 元代金券（referral）；
   *   ② **团长推荐**（`inviter_leader_id` 命中）→ **不返券**，只计入邀请人晋级审计
   *      （由 `promotion.service#audit` 的 `invitedFormalCount +1` 驱动）；
   *   ③ **例外**：若推荐团长**已为首席 CHIEF（最高级）**，再推荐才返券（发给该团长）。
   *   ⇒ 券发放失败**不影响**转正主流程（best-effort），仅记日志，转正结果仍返回 true。
   */
  async markFormal(inviteeUserId: number, level: LeaderLevel): Promise<boolean> {
    const invite = await this.inviteRepo.findOne({ where: { inviteeUserId } });
    if (!invite || invite.isFormal === 1) return false;
    if (level === LeaderLevel.TRAINEE) return false;

    invite.isFormal = 1;
    invite.inviteeLevel = level;
    invite.formalAt = now();
    await this.inviteRepo.save(invite);

    const inviterUserId = invite.inviterUserId ?? null;
    const inviterLeaderId = invite.inviterLeaderId ?? null;

    // ---- 决定返券对象（按上述三条规则） ----
    let couponToUserId: number | null = null;
    if (inviterUserId) {
      // ① 非团长推荐 → 直接返券给该用户
      couponToUserId = inviterUserId;
    } else if (inviterLeaderId) {
      // ② 团长推荐 → 默认不返券；③ 仅当邀请人已是首席 CHIEF 才返券
      const inviter = await this.leaderRepo.findOne({ where: { id: inviterLeaderId } });
      if (inviter && inviter.level === LeaderLevel.CHIEF) {
        couponToUserId = inviter.userId;
      }
    }

    if (couponToUserId) {
      /**
       * ⚠️ **发券前必须复核收券人是否可用**（2026-12-04）
       *
       * ## 券是给「人」的，不是给「身份」的
       * 上面 `inviterLeaderId` 分支**刻意不判该团长在不在职**：停职只是摘掉他的团长身份，
       * 他仍是能登录、能下单、能消费券的**个人用户** —— 停职不该没收他过去挣的推荐奖励。
       *
       * ## 但「停职」与「账号不可用」是两件事，后者必须拦
       * 上面两个分支拿到的 id 此前**一次都没查过 `ab_user`**：
       *   · `inviterUserId` 分支 ⇒ 指向一个**已注销（status=3）/ 已拉黑（status=2）**的账号，
       *     券落进一个再也登录不了的账号（注销流程已把个人信息匿名化，
       *     这张券既到不了人手上，也没人会来对账）；
       *   · CHIEF 分支 ⇒ `inviter.userId` 同理（团长档案在、用户已注销）。
       * ⇒ 只认 `UserStatus.NORMAL` 一种可用态，其余一律不发 + 留痕。
       *
       * ## 为什么校验放在 `grant` 之前「一处」而不是两个分支各写一遍
       * 两条分支的终点是同一个 `couponToUserId`。若各写一遍，下次加第三条返券规则
       * 就会漏掉一份 —— 而漏掉不报错，只是「悄悄给幽灵账号发券」。
       *
       * ⚠️ 券发不出去**不影响转正结果**（照旧 `return true`）：转正这条事实已经落表，
       *    返券是 best-effort（同下面的 grant 失败分支）。
       */
      const payee = await this.userRepo.findOne({ where: { id: Number(couponToUserId) } });
      if (!payee || Number(payee.status) !== UserStatus.NORMAL) {
        this.logger.warn(
          `推荐返券未发放：userId=${couponToUserId} ` +
            `status=${payee ? payee.status : 'NOT_FOUND'} ` +
            `原因=${payee ? '收券人账号不可用（仅 NORMAL 可收券）' : '收券人不存在'}`,
        );
        return true;
      }
      try {
        await this.couponService.grant({
          userId: couponToUserId,
          name: '推荐返券',
          faceValueFen: 500,
          thresholdFen: 0,
          validityType: 'days',
          validDays: 30,
          obtainedFrom: 'referral',
          remark: '推荐好友转正团长奖励',
        });
      } catch (e) {
        this.logger.warn(`推荐返券发放失败（toUser=${couponToUserId}）：${(e as Error).message}`);
      }
    } else if (inviterLeaderId) {
      this.logger.log(`团长推荐转正（inviterLeader=${inviterLeaderId}）不返券，仅计入晋级审计`);
    }

    return true;
  }

  /** 查询某用户的邀请绑定关系（申请流程用于取邀请人） */
  async findByInvitee(userId: number): Promise<LeaderInvite | null> {
    return this.inviteRepo.findOne({ where: { inviteeUserId: userId } });
  }

  /**
   * L21 · 我的推荐列表（M2-2.9「推荐裂变」的可见面）
   *
   * 只回**昵称**，不回手机号（§1.6：手机号属敏感字段，仅 L5 导出且须留痕）。
   * `summary` 按**全量**统计（不受分页影响），与 L10 / L19 同一约定。
   *
   * ⚠️ 只统计「我是邀请人」的记录（`inviter_leader_id = 我`）——
   *    自荐记录（`inviter_leader_id` 为 NULL）不属于任何人的裂变成果。
   */
  async listMyInvites(inviterLeaderId: number, input: PageInput = {}) {
    const { page, pageSize, skip } = normalizePage(input);

    const [rows, total] = await this.inviteRepo.findAndCount({
      where: { inviterLeaderId },
      order: { id: 'DESC' },
      skip,
      take: pageSize,
    });

    const userIds = [...new Set(rows.map((r) => Number(r.inviteeUserId)))];
    const users = userIds.length ? await this.userRepo.find({ where: { id: In(userIds) } }) : [];
    const viewOf = new Map(users.map((u) => [Number(u.id), u]));

    const formalCount = await this.countFormal(inviterLeaderId);

    return {
      summary: {
        /** 累计邀请人数（含未转正） */
        totalCount: Number(total),
        /** 其中已转正（正式及以上）—— C2 第二条件的计数值 */
        formalCount,
        /** 尚在见习 */
        traineeCount: Math.max(0, Number(total) - formalCount),
      },
      ...paginate(
        rows.map((r) => ({
          id: Number(r.id),
          /** 被邀请人昵称（无手机号） */
          nickname: viewOf.get(Number(r.inviteeUserId))?.nickname ?? '微信用户',
          /**
           * 取餐人称呼（2026-11-18）
           *
           * ⚠️ 此前只回昵称，而微信早已不返回昵称 ⇒ 团长在「我邀请的人」里
           *   看到一排「微信用户」，根本认不出谁是谁 —— 与「团长不知道谁下单」同源。
           *   昵称仍保留（用户自己填过就有），端上按 recipientName → nickname 优先级取。
           */
          recipientName: viewOf.get(Number(r.inviteeUserId))?.recipientName ?? null,
          channel: r.channel,
          /** 绑定时间 */
          bindAt: r.bindAt,
          /** 是否已转正（正式及以上） */
          isFormal: Number(r.isFormal) === 1,
          /** 转正时间（未转正为 null） */
          formalAt: r.formalAt ?? null,
          /** 被邀请人当前等级（未成为团长时为 null） */
          inviteeLevel: r.inviteeLevel ?? null,
          /** 是否已成为团长 */
          isLeader: Boolean(r.inviteeLeaderId),
        })),
        total,
        page,
        pageSize,
      ),
    };
  }

  /**
   * 非团长推荐中心 · 我的推荐列表（2026-10-23 补）
   *
   * 与 `listMyInvites` 同一套出参形状，仅按 `inviter_user_id` 维度统计
   * （普通用户推荐别人当团长的裂变成果）。只回昵称，不回手机号（§1.6）。
   * `summary` 按全量统计（不受分页影响）。
   */
  async listMyReferrals(inviterUserId: number, input: PageInput = {}) {
    const { page, pageSize, skip } = normalizePage(input);

    const [rows, total] = await this.inviteRepo.findAndCount({
      where: { inviterUserId },
      order: { id: 'DESC' },
      skip,
      take: pageSize,
    });

    const userIds = [...new Set(rows.map((r) => Number(r.inviteeUserId)))];
    const users = userIds.length ? await this.userRepo.find({ where: { id: In(userIds) } }) : [];
    const viewOf = new Map(users.map((u) => [Number(u.id), u]));

    const formalCount = await this.countFormalByUser(inviterUserId);

    return {
      summary: {
        /** 累计推荐人数（含未转正） */
        totalCount: Number(total),
        /** 其中已转正（正式及以上） */
        formalCount,
        /** 尚在见习 */
        traineeCount: Math.max(0, Number(total) - formalCount),
      },
      ...paginate(
        rows.map((r) => ({
          id: Number(r.id),
          nickname: viewOf.get(Number(r.inviteeUserId))?.nickname ?? '微信用户',
          /**
           * 取餐人称呼（2026-11-18）
           *
           * ⚠️ 此前只回昵称，而微信早已不返回昵称 ⇒ 团长在「我邀请的人」里
           *   看到一排「微信用户」，根本认不出谁是谁 —— 与「团长不知道谁下单」同源。
           *   昵称仍保留（用户自己填过就有），端上按 recipientName → nickname 优先级取。
           */
          recipientName: viewOf.get(Number(r.inviteeUserId))?.recipientName ?? null,
          channel: r.channel,
          bindAt: r.bindAt,
          isFormal: Number(r.isFormal) === 1,
          formalAt: r.formalAt ?? null,
          inviteeLevel: r.inviteeLevel ?? null,
          isLeader: Boolean(r.inviteeLeaderId),
        })),
        total,
        page,
        pageSize,
      ),
    };
  }
}

/**
 * 复用：判断团长是否在职
 *
 * ⚠️ 2026-12-03 起**实现已移到** `common/utils/leader-scope.ts` 的 `isLeaderActive`
 *    （U1 的 `isActiveLeader`、下单的自购例外、团长端准入全用同一份）。
 *    这里只做 re-export，保留既有引用路径不扩散改动；**不要再写回裸比较** ——
 *    那正是「首页说你是团长、下单时又说你不是」的来源。
 */
export { isLeaderActive } from '../../common/utils/leader-scope';

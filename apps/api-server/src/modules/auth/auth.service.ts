import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { LeaderStatus } from '@abox/shared-types';

import { KvService } from '../../common/cache/kv.service';
import { ROLE_LABEL, menusOf } from '../../common/constants/admin-role';
import { ErrorCode } from '../../common/constants/error-code';
import { UserStatus } from '../../common/constants/user-status';
import { JwtPayload } from '../../common/decorators/auth.decorator';
import { BizException } from '../../common/exceptions/biz.exception';
import { money, toYuan } from '../../common/utils/money';
import { isSelfLeader, leaderServesBuilding } from '../../common/utils/leader-scope';
import { LeaderLookupService } from '../../common/services/leader-lookup.service';
import { parseReferralCode } from '../team-leader/share.service';
import {
  LeaderAccountSnapshot,
  LeaderMoneyService,
} from '../../common/services/leader-money.service';
import { durationToSeconds } from '../../common/utils/time';
import { hashPassword, isDevPlainHash, verifyPassword } from '../../common/utils/password';
import { Building } from '../../database/entities/building.entity';
import { TeamLeader } from '../../database/entities/leader.entity';
import { AdminUser } from '../../database/entities/system.entity';
import { User } from '../../database/entities/user.entity';
import { WX_MINI_PROVIDER, WxMiniProvider } from '../../providers/wx-mini/wx-mini.provider';
import { LeaderInviteService } from '../team-leader/invite.service';
import { AdminLoginDto, RefreshTokenDto } from './dto/admin-login.dto';
import { LoginDto } from './dto/login.dto';
import { WecomBindDto } from './dto/wecom-staff.dto';
import { WecomStaffAuthService } from './wecom-staff-auth.service';

/**
 * 登录服务
 *
 * 关键身份模型（v4.7.8）：**用户与团长共用同一小程序身份**
 *   —— ab_user 是唯一身份；团长只是叠加在 user 上的第二身份（ab_team_leader）。
 *   因此登录只建/查用户，isLeader 作为附加状态返回，前端据此决定是否显示团长 tab。
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger('AuthService');

  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
    @InjectRepository(AdminUser) private readonly adminRepo: Repository<AdminUser>,
    /**
     * M5-10：A2 资料补 `buildingName` —— P8 个人中心要显示「跟随团长：李明 ·
     * 国贸三期 A 座」，此前只出 `buildingId`，端上只能写一句
     * 「已绑定办公楼（见首页取餐点）」糊过去。
     */
    @InjectRepository(Building) private readonly buildingRepo: Repository<Building>,
    @Inject(WX_MINI_PROVIDER) private readonly wxMini: WxMiniProvider,
    private readonly jwt: JwtService,
    private readonly kv: KvService,
    private readonly config: ConfigService,
    /** M4-4：`leader.balance` 的真源（`ab_balance`）—— 见文件末尾 `leaderBalanceView` */
    private readonly leaderMoney: LeaderMoneyService,
    /** M5-11：邀请码解析的**唯一实现**（见 `LeaderLookupService` 头注 · 缺陷 #92） */
    private readonly leaderLookup: LeaderLookupService,
    /** M5-11：邀请关系落表（`bindOnInvite` · 「何时落表 ①」的那条路径） */
    private readonly inviteService: LeaderInviteService,
    /**
     * 员工端企微免登（2026-12-08）：`code → UserId` 与 `bindTicket` 的唯一实现。
     * ⚠️ 它**只负责认人**，令牌签发仍在 `issueAdminTokens` 一处 ——
     *    若让两边各签一次，`typ` / `role` / 吊销策略迟早走偏。
     */
    private readonly wecomAuth: WecomStaffAuthService,
  ) {}

  /** 微信登录：code → openid → 查/建用户 → （可选）绑定邀请团长 → 签发 JWT */
  async login(dto: LoginDto) {
    const session = await this.wxMini.code2Session(dto.code);

    let user = await this.userRepo.findOne({ where: { openid: session.openid } });
    let isNewUser = false;

    if (!user) {
      user = await this.userRepo.save(
        this.userRepo.create({
          openid: session.openid,
          unionid: session.unionid ?? null,
          nickname: dto.nickname ?? '微信用户',
          avatarUrl: dto.avatarUrl ?? null,
          status: 1,
        }),
      );
      isNewUser = true;
      this.logger.log(`新用户注册 id=${user.id}（${this.wxMini.isMock ? 'mock' : 'real'} 通道）`);
    } else if (user.status === UserStatus.CANCELED) {
      /**
       * M5-20 · 已注销（U19）—— **必须排在黑名单之前判**
       *
       * 两个分支都让账号不可用，但对用户是两件事：注销是**他自己发起的**
       * （要告诉他「是我注销的 + 怎么恢复」），黑名单是平台处罚。
       * 顺序反了不影响结果（status 是单值），但把注销写成 20006
       * 会让注销过的人以为被封号 —— 故两码分开，且文案各自成句。
       */
      throw new BizException(ErrorCode.ACCOUNT_CANCELED);
    } else if (user.status === UserStatus.BLACKLIST) {
      throw new BizException(ErrorCode.USER_DISABLED);
    }

    // ⑨ 邀请码绑定（M5-11 · 收口缺陷 #92）—— 「扫码进来的这个人归谁」的唯一写点
    /**
     * ⚠️ 返回值是「归属没生效的原因」（跨楼等），必须带到响应体里 ——
     *    否则端上只能靠「登录没报错」猜成功，结果是弹了「已加入」却没绑上。
     */
    let inviteNotice: string | null = null;
    if (dto.inviteCode) {
      inviteNotice = await this.bindInvite(user, dto.inviteCode);
    }

    const leader = await this.leaderRepo.findOne({ where: { userId: user.id } });
    const isLeader = !!leader && leader.status === LeaderStatus.ACTIVE;

    const token = await this.jwt.signAsync({
      sub: user.id,
      // 显式标注主体类型（M3 起 JwtAuthGuard 靠它隔离后台 token，见 auth.decorator.ts）
      typ: 'user',
      openid: user.openid,
      isLeader,
      teamLeaderId: leader?.id ?? null,
    } satisfies JwtPayload);

    const account = leader ? await this.leaderMoney.accountOf(Number(user.id)) : null;

    return {
      token,
      isNewUser,
      /**
       * 邀请码「记下了推荐关系、但没写归属」的原因（跨楼）。`null` = 无需告知。
       * 端上必须据此改判成功/失败，不能只看有没有抛异常。
       */
      inviteNotice,
      isLeader,
      user: {
        id: user.id,
        nickname: user.nickname ?? null,
        avatarUrl: user.avatarUrl ?? null,
        recipientName: user.recipientName ?? null,
        workstation: user.workstation ?? null,
        phone: user.phone ?? null,
        buildingId: user.buildingId ?? null,
        teamLeaderId: user.teamLeaderId ?? null,
      },
      leader: leader
        ? {
            id: leader.id,
            level: leader.level,
            commissionRate: leader.commissionRate,
            /** ⭐ 2026-12-15：**自己**的团长实名（`leaderName` 是「跟随团长」，不是自己） */
            realName: leader.realName ?? null,
            ...leaderBalanceView(account),
          }
        : null,
    };
  }

  /**
   * 登录时的**邀请码绑定**（M5-11 · 收口缺陷 #92；2026-10-23 扩展支持 USR 用户码）
   *
   * ## 为什么必须在这一步做
   * 规范 §1.5 一直写着「登录链路带邀请码 → 绑定推荐团长」，但此前：
   *   · `LoginDto.inviteCode` 字段**存在却没人读**（死字段）；
   *   · `ab_leader_invite` 全仓只有 `bindOnApply`（**申请团长**路径）一条写点；
   *   · `ab_user.building_id` / `team_leader_id` 也只有「申请成为团长」与
   *     「后台任命」两条写点 —— **扫码进来的人没有任何路径被绑定**。
   * 于是 U3 落地页的「授权加入」只能如实只记本地（这就是 #92「入口有、写点无」）。
   *
   * ## 语义（逐条对应《接口规范》§1.5 的表 + 2026-10-23 用户码扩展）
   * 1. **团长码（LDR）无效 / 团长停职 → 抛 `30007`，整个登录失败**。刻意**不静默忽略**：
   *    「用户以为加入了、服务端什么也没发生」正是 #92 要消灭的形态。
   *    端上据此提示「邀请码已失效」并回落到**不带邀请码的普通登录**，
   *    故不会把人锁在门外（见 `utils/auth.ts#bindLeaderByInvite` 的兜底）。
   * 2. **用户码（USR）无效 / 推荐人不存在 → 静默忽略，不阻断登录**：推荐人是普通用户，
   *    其缺失不应把被推荐人锁在门外（与 LDR 的「严格失败」不同 —— LDR 关乎「跟随哪栋楼」，
   *    归属错位是钱的事；USR 只是「谁推荐你当团长」，缺失仅意味着没有推荐奖励归属）。
   * 3. **已有归属时换绑只改 `ab_user`**：楼栋**不动**（他还在原来那栋楼吃饭；
   *    把他从 A 楼搬到 B 楼是「办公楼变更」，属 L15 需后台审核的事项，不由扫码决定）。
   *    ⭐ 2026-11-29 追加：**跨楼团长码不写绑定** —— 团长只服务本楼，
   *    写了也会被 `MealService` / `OrderService` 判为无效（见下方 `crossBuilding`）。
   *    只保留推荐关系（`bindOnInvite`），团长招募统计不受影响。
   * 4. **邀请关系不改写**（`bindOnInvite` 内部保证）—— 邀请人是历史事实。
   * 5. **USR 码不绑定 `teamLeaderId` / `buildingId`**：推荐人是普通用户，没有可跟随的团长；
   *    被推荐人归属其自身办公楼即可（申请成为团长时再决定服务楼）。
   * 6. **自己填自己的码不算推荐**（2026-12-04）：leader 分支早就有 `isSelfLeader` 守卫，
   *    USR 分支此前漏了 ⇒ 自荐者转正时会自己领走 5 元「推荐奖励」。两分支现在同一档处理
   *    （LDR 给一句说明文案、USR 静默忽略，差异见 ①② 的理由）。
   *
   * ## 返回值
   * 需要**告诉用户**的提示文案（`null` = 无需提示）。
   *
   * ⚠️ 2026-11-29 新增，起因是一个「静默不绑 + 前端误报成功」的组合缺陷：
   *    跨楼码不写绑定之后，登录本身仍然成功、不抛错，而 `utils/auth.ts#bindLeaderByInvite`
   *    以「没抛异常」判成功 ⇒ 弹「已加入，下单将自动跟随该团长」，用户回首页却看到
   *    「尚未选择团长」。**说了一件事、做的是另一件事**，比不提示更坏。
   *    故这里把「为什么没绑上」作为数据返回，由端上如实展示。
   */
  private async bindInvite(user: User, inviteCode: string): Promise<string | null> {
    const parsed = parseReferralCode(inviteCode);
    if (!parsed) {
      // 无法识别的码：静默跳过，不阻断登录（避免把人锁在门外）
      this.logger.warn(`登录邀请码无法识别，已忽略：${inviteCode}`);
      return null;
    }

    if (parsed.kind === 'leader') {
      // 既有行为：LDR 团长码 → 绑定 teamLeaderId / buildingId + 落 inviterLeaderId
      const leader = await this.leaderLookup.requireActiveByCode(inviteCode); // 无效/停职 → 30007

      /**
       * ⛔ 团长扫**自己的**码：不写归属，也不记推荐关系
       *
       * `checkFollowTarget` 早已把「跟随自己」判为 `self`（候选池也按 `isSelfLeader`
       * 排除本人），但这条写入路径此前**没有调用任何判据**，直接
       * `patch.teamLeaderId = leader.id` —— 端上于是出现「跟随团长：自己」，
       * 落地页还弹「已加入」。自购不计佣让钱上无害，但这是用户能直接看到的怪状态，
       * 且与首页「选团长」的口径冲突（列表里没有自己，扫码却能绑自己）。
       *
       * 一并跳过 `bindOnInvite`：自己邀请自己不是招募，记进去只会虚增招募数。
       */
      if (isSelfLeader(user.id, leader.userId)) {
        // ⚠️ 措辞别写「本单」：这段跑在**登录**里，此刻还没有任何订单。
        //    说「本单按自购处理」会让用户以为刚下的那单被特殊处理了。
        return '你本人就是这位团长，不需要跟随自己 —— 以后你自购的订单不计佣金。';
      }

      const patch: { teamLeaderId?: number; buildingId?: number } = {};
      /**
       * ⚠️ 2026-11-29：**跨楼团长码不写绑定**（团长只服务本楼）
       *
       * 这一段此前会把「别栋团长」直接写进 `team_leader_id`，而楼保持不变 ——
       * 于是库里出现「楼在 D 座、团长在 A 座」。下游现在两处都会把它当无效：
       * `MealService.resolveLeader` 判 `leaderServesBuilding` 失败返回 null，
       * `OrderService.resolveLeader` 同样不归他。结果就是**用户扫了链接、
       * 首页却显示「尚未选择团长」**，看起来像坏了。
       *
       * 所以这里直接不写，只保留推荐关系（下面 `bindOnInvite` 仍记 inviterLeaderId，
       * 团长招募统计不受影响）。同楼码、或用户还没有楼（首次扫码补楼）时行为不变。
       */
      const crossBuilding = !leaderServesBuilding(leader.buildingId, user.buildingId);
      if (!crossBuilding && Number(user.teamLeaderId ?? 0) !== Number(leader.id)) {
        patch.teamLeaderId = leader.id;
      }
      // ⚠️ 楼栋**只在还没有归属时**补 —— 换团长不换楼（见本方法头注 ③）。
      if (!user.buildingId && leader.buildingId) patch.buildingId = leader.buildingId;

      if (Object.keys(patch).length > 0) {
        await this.userRepo.update(Number(user.id), patch);
        // 内存中的实体同步更新 → 本次登录的响应体即可回显新归属（不必再查一次库）
        Object.assign(user, patch);
        this.logger.log(
          `用户#${user.id} 经邀请码 ${inviteCode} 绑定团长#${leader.id}` +
            `（楼栋 ${patch.buildingId ?? '保持不变'}）`,
        );
      }

      await this.inviteService.bindOnInvite(Number(user.id), {
        inviterLeaderId: Number(leader.id),
        channel: 'link',
        inviteCode,
      });

      /**
       * 跨楼：推荐关系已记下，但归属**没写** —— 必须把这件事说出口。
       *
       * 楼名叫不全就不硬凑名字（配置缺楼时 `name` 可能为空）：宁可说「另一栋楼」，
       * 也不给一句主谓宾残缺的提示。
       */
      if (crossBuilding) {
        const [leaderBld, userBld] = await Promise.all([
          this.buildingRepo.findOne({ where: { id: Number(leader.buildingId) } }),
          user.buildingId
            ? this.buildingRepo.findOne({ where: { id: Number(user.buildingId) } })
            : Promise.resolve(null),
        ]);
        return (
          `该团长服务「${leaderBld?.name ?? '另一栋楼'}」，你在「${userBld?.name ?? '你所在的办公楼'}」。` +
          '推荐关系已记下，但这单佣金不计给他 —— 请在本楼重新选择团长。'
        );
      }
      return null;
    }

    // kind === 'user'：USR 普通用户码 → 仅落 inviterUserId，不绑定 teamLeaderId / buildingId
    /**
     * ⛔ 填**自己的** USR 码：不记推荐关系（2026-12-04）
     *
     * 与上面 leader 分支「团长扫自己的码」是同一个洞的另一半：`markFormal` 会按
     * `inviter_user_id` 发 5 元 referral 券，而 `couponService.grant` 不校验用户存在性 ⇒
     * 自荐 = 转正那天自己领自己的「推荐奖励」；且「自己推荐自己」不是招募，记进去
     * 只会让 `listMyReferrals` 的裂变数虚增。
     *
     * 判据复用 `isSelfLeader`（它比的本来就是两个 `user_id`，与两侧是不是团长无关），
     * 不在这里新写一份「同一人」的比较。
     * 处理方式是**静默忽略**（`return null`，不弹提示）：按本方法头注 ②，USR 码的问题
     * 不该打扰用户、更不该把人锁在门外 —— 与「推荐人不存在」同一档。
     */
    if (isSelfLeader(user.id, parsed.id)) {
      this.logger.warn(`登录用户推荐码是本人（USR 自荐），已忽略：userId=${user.id}`);
      return null;
    }

    const refUser = await this.userRepo.findOne({ where: { id: parsed.id } });
    if (!refUser) {
      this.logger.warn(`登录用户推荐码指向的用户不存在，已忽略：${inviteCode}`);
      return null;
    }
    await this.inviteService.bindOnInvite(Number(user.id), {
      inviterUserId: Number(refUser.id),
      channel: 'link',
      inviteCode,
    });
    return null;
  }

  /**
   * 当前登录用户资料（A2 `GET /auth/me` / A5 `GET /auth/profile` 共用）
   *
   * ⭐ M5-10 补两个**派生只读**字段 `buildingName` / `leaderName`：
   *    P8 个人中心原型要显示「跟随团长：李明 · 国贸三期 A 座」，
   *    而此前只出 `buildingId` / `teamLeaderId` 两个数字，端上无法渲染。
   *
   *    ⚠️ 为什么不新开 `GET /me`（规范 U12）承担：U12 要的就是这份数据，
   *       本方法已是它的实现，再建端点 = 两个端点一份数据（详见
   *       `modules/user/user.controller.ts` 头注）。
   *
   *    ⚠️ 两个字段都**可空**：未绑定办公楼（新用户首次进入）→ `null`，
   *       端上显示引导文案而不是渲染 `undefined`。
   *       注意 `teamLeaderId` 有值但团长已停职时也要能显示名字 ——
   *       故按 id 直查，**不过滤 `status`**（与「跟随团长」的绑定关系无关，
   *       停职是团长侧的运营状态）。
   */
  async profile(userId: number) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new BizException(ErrorCode.USER_NOT_FOUND);

    const leader = await this.leaderRepo.findOne({ where: { userId } });
    const account = leader ? await this.leaderMoney.accountOf(userId) : null;

    /**
     * 「跟随团长」的取数口径（**M5-15 修订 · 原写法是一处身份错乱缺陷**）
     *
     * 判据**只认** `user.teamLeaderId` —— 它是「跟随谁」这件事唯一的存储。
     *
     * ⚠️ 原写法：`user.teamLeaderId ?? leader?.id ?? null`（"自己是团长就退回自己"）。
     *    这条回退制造了**身份错乱**：团长退出后 `user.teamLeaderId` 已被置 null
     *    （`team-leader.service.ts` 的退出分支），但 `ab_team_leader` 记录仍在
     *    （status=2，**刻意留痕**、复职可复用）⇒ `leader` 非空 ⇒ 回退命中自己
     *    ⇒ P8 显示「跟随团长：<自己的名字>」。
     *    端上表现为：「退出团长 / 换号重新注册后，我的页面仍显示旧身份」。
     *
     * ⚠️ 办公楼名**不受影响**：`buildingId` 在下一行有**自己的**回退
     *    （`user.buildingId ?? leader?.buildingId`），当初加这条回退所声称的理由
     *    （"否则团长本人在 P8 上看到未绑定办公楼"）由 `buildingId` 那一路独立满足，
     *    借团长名这条路是**不必要的**。故直接删除，不是"换个地方回退"。
     */
    const followedLeader = user.teamLeaderId
      ? Number(user.teamLeaderId) === Number(leader?.id)
        ? // 数据上确实"跟随自己"（自荐码自绑）—— 复用已查到的对象，避免重复查询
          leader
        : await this.leaderRepo.findOne({ where: { id: Number(user.teamLeaderId) } })
      : null;

    const buildingId = user.buildingId ?? leader?.buildingId ?? null;
    const building = buildingId
      ? await this.buildingRepo.findOne({ where: { id: Number(buildingId) } })
      : null;

    return {
      id: user.id,
      nickname: user.nickname ?? null,
      avatarUrl: user.avatarUrl ?? null,
      /** 取餐人档案：下单页预填免填用（2026-11-18） */
      recipientName: user.recipientName ?? null,
      workstation: user.workstation ?? null,
      phone: user.phone ?? null,
      buildingId: user.buildingId ?? null,
      /** ⭐ 派生：办公楼名称（未绑定 → null），P8「跟随团长：X · {本字段}」 */
      buildingName: building?.name ?? null,
      teamLeaderId: user.teamLeaderId ?? null,
      /** ⭐ 派生：跟随团长姓名（未跟随/已解绑 → null） */
      leaderName: followedLeader?.realName ?? null,
      isLeader: !!leader && leader.status === LeaderStatus.ACTIVE,
      leader: leader
        ? {
            id: leader.id,
            level: leader.level,
            commissionRate: leader.commissionRate,
            /** ⭐ 2026-12-15：**自己**的团长实名（`leaderName` 是「跟随团长」，不是自己） */
            realName: leader.realName ?? null,
            ...leaderBalanceView(account),
            totalOrders: leader.totalOrders,
            totalCommission: leader.totalCommission,
          }
        : null,
    };
  }

  // ==========================================================================
  // 后台账号（A2 登录 / A3 刷新 / A4 登出 / A5 当前登录者）
  //
  // 与小程序用户的**根本差异**：
  //   · 独立账号表 ab_admin_user（与 ab_user 无任何外键关系）
  //   · 角色驱动（role）→ 后端下发 menus[]，前端据此渲染侧边栏
  //   · 口令登录（非微信），带失败锁定（20005）
  // ==========================================================================

  /** 登录失败计数键（按登录名，不按 IP —— 后台账号是已知的少量主体） */
  private static failKey(username: string): string {
    return `admin:login:fail:${username.toLowerCase()}`;
  }

  /** 组装对外的账号对象（**绝不出 passwordHash**） */
  private buildAccount(admin: AdminUser) {
    return {
      id: admin.id,
      username: admin.username,
      name: admin.realName ?? admin.username,
      role: admin.role,
      roleLabel: ROLE_LABEL[admin.role] ?? admin.role,
      /** 供应商账号的身份锚点：S* 与 P21–P26 的数据范围全部按它收窄 */
      supplierId: admin.supplierId ?? null,
      menus: menusOf(admin.role),
    };
  }

  /** 签发一对令牌（access 短 / refresh 长，refresh 带 rt 标记不可用于业务端点） */
  private async issueAdminTokens(admin: AdminUser) {
    const accessTtl = this.config.get<string>('app.adminJwtExpiresIn') ?? '12h';
    const refreshTtl = this.config.get<string>('app.adminRefreshExpiresIn') ?? '7d';

    const base = {
      sub: admin.id,
      typ: 'admin' as const,
      role: admin.role,
      username: admin.username,
      supplierId: admin.supplierId ?? null,
      mustChangePassword: admin.mustChangePassword ?? 0,
    };

    const token = await this.jwt.signAsync(base satisfies JwtPayload, {
      expiresIn: accessTtl,
    });
    const refreshToken = await this.jwt.signAsync(
      { sub: admin.id, typ: 'admin', rt: true } satisfies JwtPayload,
      { expiresIn: refreshTtl },
    );

    return { token, refreshToken, expiresIn: durationToSeconds(accessTtl) };
  }

  /**
   * A2 后台登录（运营 / 供应商同一入口）
   *
   * 校验顺序有意为之：
   *   ① **锁定闸门最先** —— 若先比对口令，攻击者能靠响应差异把接口当密码 oracle；
   *   ② 账号不存在 / 口令错 → 同一个 20005（不区分，防用户名枚举）；
   *   ③ 口令**正确**但账号停用 → 20006（此时才透露账号存在，运营需要明确反馈）。
   */
  async adminLogin(dto: AdminLoginDto) {
    const username = dto.username.trim();
    const failKey = AuthService.failKey(username);
    const maxAttempts = this.config.get<number>('app.adminLoginMaxAttempts') ?? 5;
    const lockSec = this.config.get<number>('app.adminLoginLockSeconds') ?? 900;

    const lockedFails = Number((await this.kv.get(failKey)) ?? 0);
    if (lockedFails >= maxAttempts) {
      this.logger.warn(`后台登录被拒（已锁定）username=${username}`);
      throw new BizException(ErrorCode.ADMIN_LOGIN_LOCKED, '账号或密码错误，已锁定 15 分钟');
    }

    const admin = await this.adminRepo.findOne({ where: { username } });

    // ⚠️ 种子明文口令（`dev_plain:<明文>`）在开发期可用、生产被 `verifyPassword`
    //    fail-closed 拒绝。此处只是让「为什么登不进」在日志里说得出来 —— 否则运维
    //    只会看到一句「账号或密码错误」，而真因是「这个账号还是种子口令」。
    if (admin && isDevPlainHash(admin.passwordHash)) {
      this.logger.error(
        `后台账号 ${username} 仍是种子明文口令（dev_plain:）` +
          `${process.env.NODE_ENV === 'production' ? ' —— 生产已拒绝登录' : ''}` +
          '，上线前必须改为 scrypt 哈希',
      );
    }

    const passwordOk = !!admin && verifyPassword(dto.password, admin.passwordHash);

    if (!admin || !passwordOk) {
      /**
       * ⛔ **fail-closed（N3）**：计数不可用时**拒绝登录**，不放行。
       *    计不到数 ⇒ 无法判断这是第几次失败 ⇒ 锁定保护失效 ⇒
       *    放行等于开放暴力破解（与限流中间件 `failClosed` 同一取舍）。
       *
       * ⚠️ 必须包成 `BizException` —— `KvService.incr` 抛的是**裸 Error**，
       *    裸 Error 会绕过 `AllExceptionsFilter` 的「HTTP 200 + body code」约定，
       *    端上收到的是 500 而不是可解析的 `code`。
       */
      let n: number;
      try {
        n = await this.kv.incr(failKey, lockSec);
      } catch (e) {
        this.logger.error(
          `后台登录失败计数不可用，拒绝登录（fail-closed）username=${username}：` +
            `${(e as Error)?.message ?? e}`,
        );
        throw new BizException(ErrorCode.ADMIN_LOGIN_LOCKED, '登录校验暂不可用，请稍后重试');
      }
      this.logger.warn(`后台登录失败 username=${username}（第 ${n}/${maxAttempts} 次）`);
      throw new BizException(
        ErrorCode.ADMIN_LOGIN_LOCKED,
        n >= maxAttempts
          ? '账号或密码错误，已锁定 15 分钟'
          : `账号或密码错误（还可尝试 ${maxAttempts - n} 次）`,
      );
    }

    if (admin.status !== 1) {
      throw new BizException(ErrorCode.USER_DISABLED, '该后台账号已被停用，请联系超级管理员');
    }

    await this.kv.del(failKey);
    admin.lastLoginAt = new Date();
    await this.adminRepo.save(admin);

    const tokens = await this.issueAdminTokens(admin);
    this.logger.log(`后台登录成功 id=${admin.id} role=${admin.role}`);

    return {
      ...tokens,
      account: this.buildAccount(admin),
      mustChangePassword: admin.mustChangePassword ?? 0,
    };
  }

  // ==========================================================================
  // 员工端 · 企微免登（2026-12-08）
  // ==========================================================================

  /**
   * 员工端第零步：给出企微静默授权地址
   *
   * 之所以由服务端拼而不是前端拼：`redirect_uri` 必须是**配置里那一个**，
   * 前端一旦能指定，本接口就变成开放重定向（授权码可被送到任意域名换走）。
   */
  wecomAuthorizeUrl(state: string = ''): { url: string } {
    return { url: this.wecomAuth.buildAuthorizeUrl(state) };
  }

  /**
   * 员工端第一步：企微 `code` → `UserId` → 已绑定就直发令牌，未绑定只发 `bindTicket`
   *
   * ## 出参两种形态，端上靠 `bound` 分流
   *
   * · `bound: true`  → 与后台登录同一套令牌 + `account`（含 `menus`），直接进员工页；
   * · `bound: false` → 只给 `bindTicket`。**不给令牌** —— 未认人的请求不该拿到任何权限，
   *   否则「拿到链接就能进」。
   *
   * ## 已绑定但角色不是 `staff` 时为什么报错而不是当作未绑定
   *
   * 若返回「未绑定」，员工会反复输账号密码、反复失败，却永远看不到真正的原因
   * （管理员把角色改成了运营/管理员）。这里直接 30030 说清「让管理员改角色」。
   */
  async wecomLogin(code: string) {
    const wecomUserId = await this.wecomAuth.resolveUserId(code);
    const admin = await this.adminRepo.findOne({ where: { wecomUserId } });

    if (!admin) {
      return {
        bound: false as const,
        bindTicket: await this.wecomAuth.issueBindTicket(wecomUserId),
      };
    }
    if (admin.status !== 1) {
      throw new BizException(ErrorCode.USER_DISABLED, '该员工账号已被停用，请联系管理员');
    }
    if (admin.role !== 'staff') {
      throw new BizException(ErrorCode.WECOM_ACCOUNT_NOT_STAFF);
    }

    /**
     * ⚠️ `must_change_password` **不拦免登**：那是为「网页登录后能进后台」设的闸门，
     *    而员工端只有 `/staff/delivery` 一个入口、没有任何后台菜单可点。
     *    在这里拦一次，现场就会多一个「明明绑好了却进不去」的账号。
     *    标志位照常返回给端上，端上可以提示、但不作为准入条件。
     */
    admin.lastLoginAt = new Date();
    await this.adminRepo.save(admin);

    const tokens = await this.issueAdminTokens(admin);
    this.logger.log(`员工免登成功 id=${admin.id}（企微 ${wecomUserId}）`);

    return {
      bound: true as const,
      ...tokens,
      account: this.buildAccount(admin),
      mustChangePassword: admin.mustChangePassword ?? 0,
    };
  }

  /**
   * 员工端第二步（**只发生一次**）：凭 `bindTicket` + 账号密码把企微身份挂到账号上
   *
   * ## 三条硬校验，顺序有意为之
   *
   * ① **口令失败计数与网页登录共用同一 key**：否则绑定接口就是一条绕过锁定的旁路 ——
   *    攻击者在网页上被锁了，换这里继续猜。
   * ② **角色必须是 `staff`**：`/staff/*` 全部 `@Roles('staff')`，把运营账号绑上去
   *    只会得到 403，且现象是「登录成功、页面空白」，最难自查。
   * ③ **一对一双向唯一**：账号已绑别人的企微、或这个企微已绑别的账号，都拒。
   *    唯一索引兜底，本方法负责把它翻译成人话（30031），而不是吐 1062。
   */
  async wecomBind(dto: WecomBindDto) {
    const wecomUserId = await this.wecomAuth.verifyBindTicket(dto.bindTicket);
    const username = dto.username.trim();
    const failKey = AuthService.failKey(username);
    const maxAttempts = this.config.get<number>('app.adminLoginMaxAttempts') ?? 5;
    const lockSec = this.config.get<number>('app.adminLoginLockSeconds') ?? 900;

    // ① 锁定闸门最先（与 adminLogin 同序：先判锁定，避免拿响应差异当口令 oracle）
    const lockedFails = Number((await this.kv.get(failKey)) ?? 0);
    if (lockedFails >= maxAttempts) {
      throw new BizException(ErrorCode.ADMIN_LOGIN_LOCKED, '账号或密码错误，已锁定 15 分钟');
    }

    const admin = await this.adminRepo.findOne({ where: { username } });
    const passwordOk = !!admin && verifyPassword(dto.password, admin.passwordHash);

    if (!admin || !passwordOk) {
      let n: number;
      try {
        n = await this.kv.incr(failKey, lockSec);
      } catch (e) {
        this.logger.error(
          `绑定失败计数不可用，拒绝绑定（fail-closed）username=${username}：` +
            `${(e as Error)?.message ?? e}`,
        );
        throw new BizException(ErrorCode.ADMIN_LOGIN_LOCKED, '登录校验暂不可用，请稍后重试');
      }
      this.logger.warn(`企微绑定口令失败 username=${username}（第 ${n}/${maxAttempts} 次）`);
      throw new BizException(
        ErrorCode.ADMIN_LOGIN_LOCKED,
        n >= maxAttempts
          ? '账号或密码错误，已锁定 15 分钟'
          : `账号或密码错误（还可尝试 ${maxAttempts - n} 次）`,
      );
    }

    await this.kv.del(failKey);

    if (admin.status !== 1) {
      throw new BizException(ErrorCode.USER_DISABLED, '该员工账号已被停用，请联系管理员');
    }
    // ② 角色闸门
    if (admin.role !== 'staff') {
      throw new BizException(ErrorCode.WECOM_ACCOUNT_NOT_STAFF);
    }
    // ③ 双向唯一
    if (admin.wecomUserId && admin.wecomUserId !== wecomUserId) {
      throw new BizException(
        ErrorCode.WECOM_ALREADY_BOUND,
        '这个账号已经绑过另一个企业微信，请让管理员先解绑',
      );
    }
    const occupied = await this.adminRepo.findOne({ where: { wecomUserId } });
    if (occupied && occupied.id !== admin.id) {
      throw new BizException(ErrorCode.WECOM_ALREADY_BOUND);
    }

    admin.wecomUserId = wecomUserId;
    admin.wecomBoundAt = new Date();
    admin.lastLoginAt = new Date();
    await this.adminRepo.save(admin);
    this.logger.log(`员工绑定成功 id=${admin.id}（企微 ${wecomUserId}）`);

    const tokens = await this.issueAdminTokens(admin);
    return {
      ...tokens,
      account: this.buildAccount(admin),
      mustChangePassword: admin.mustChangePassword ?? 0,
    };
  }

  /**
   * A3 刷新令牌
   *
   * ⚠️ 只接受 `typ='admin' && rt=true` 的令牌。用 access token 来刷新会被拒 ——
   *    否则「拿一个即将过期的令牌换一个新的」等于永不过期。
   * ⚠️ 刷新时**重新查库**：账号在令牌有效期内被停用/改角色，刷新即生效
   *    （这是让「12h 的 access」不至于成为 12 小时的权限冻结窗口的关键）。
   */
  async adminRefresh(dto: RefreshTokenDto) {
    let payload: JwtPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtPayload>(dto.refreshToken);
    } catch {
      throw new BizException(ErrorCode.UNAUTHORIZED, '刷新令牌无效或已过期');
    }

    if (payload.typ !== 'admin' || !payload.rt) {
      throw new BizException(ErrorCode.FORBIDDEN, '该令牌不能用于刷新');
    }

    const admin = await this.adminRepo.findOne({ where: { id: payload.sub } });
    if (!admin) throw new BizException(ErrorCode.UNAUTHORIZED, '账号不存在');
    if (admin.status !== 1) {
      throw new BizException(ErrorCode.USER_DISABLED, '该后台账号已被停用');
    }

    return { ...(await this.issueAdminTokens(admin)), account: this.buildAccount(admin) };
  }

  /**
   * A5 当前登录者（含 menus —— 前端刷新页面后重建侧边栏的唯一来源）
   */
  async adminProfile(adminUserId: number) {
    const admin = await this.adminRepo.findOne({ where: { id: adminUserId } });
    if (!admin) throw new BizException(ErrorCode.UNAUTHORIZED, '账号不存在');
    if (admin.status !== 1) {
      throw new BizException(ErrorCode.USER_DISABLED, '该后台账号已被停用');
    }
    return this.buildAccount(admin);
  }

  /**
   * A4 登出
   *
   * ⚠️ **服务端无会话，本接口不吊销任何东西**：JWT 是无状态的，真正的失效
   *    依靠短 TTL（access 12h / refresh 7d）+ 前端清态。
   *    「登出即立刻失效」需要令牌黑名单或改用具名会话 —— 一期不值当，
   *    已在此显式记录，避免后人误以为调用它就安全了。
   */
  adminLogout(): null {
    return null;
  }

  /**
   * A6 修改口令（首次登录强制改密 / 定期改密）
   *
   * 置于 /auth 下、不受 AdminGuard 约束 —— 因此即便 mustChangePassword=1
   * 被系统卡死，用户也**能**调本接口改密（改完清零，重新登录即解锁）。
   * 要求原口令：令牌仅证明身份，不等于免密改密（防令牌泄露被直接改密）。
   */
  async changeAdminPassword(sub: number, oldPassword: string, newPassword: string) {
    const admin = await this.adminRepo.findOne({ where: { id: sub } });
    if (!admin) throw new BizException(ErrorCode.UNAUTHORIZED, '账号不存在');
    if (!verifyPassword(oldPassword, admin.passwordHash)) {
      throw new BizException(ErrorCode.PARAM_INVALID, '原口令错误');
    }
    const issues = this.passwordStrengthIssues(newPassword);
    if (issues.length) {
      throw new BizException(ErrorCode.PARAM_INVALID, '新口令强度不足：' + issues.join('；'));
    }
    admin.passwordHash = hashPassword(newPassword);
    admin.mustChangePassword = 0;
    await this.adminRepo.save(admin);
    this.logger.log(`后台账号改密成功 id=${admin.id}`);
    return { ok: true as const };
  }

  /** 口令强度（与 set-admin-password.mjs 口径一致：≥10 位 · 含字母 · 含数字 · 非高危常见串） */
  private passwordStrengthIssues(pwd: string): string[] {
    const bad: string[] = [];
    if (typeof pwd !== 'string' || pwd.length < 10) bad.push('长度不足 10 位');
    if (!/[A-Za-z]/.test(pwd)) bad.push('不含字母');
    if (!/[0-9]/.test(pwd)) bad.push('不含数字');
    if (/^(admin|password|123456|abox|qwerty)/i.test(pwd)) bad.push('使用了高危常见前缀');
    return bad;
  }
}

/**
 * 团长「余额」视图（M4-4 · 修复《缺陷与陷阱》#69）
 *
 * ## 为什么要有这个函数，而不是直接下发 `leader.balance`
 *
 * `ab_team_leader.balance` 这一列**只在种子里被赋过值、全仓没有任何写点**，
 * 而登录 / 资料两个出参一直把它当「可用余额」下发 —— 于是：
 *
 * · 团长「我的」页显示的是**种子里的死数字**，而「余额明细」页（L11 走 `ab_balance`）
 *   显示的是真值 → **同一个人在同一时刻看到两个不同的余额**，且**两边都不报错**；
 * · 他去提现会被 `50004 可提现余额不足` 拦下（真值可能为 0），
 *   而页面上明明写着有几百块 —— 这是必然会产生的客服工单。
 *
 * 故 `balance` 改为从 `ab_balance`（**余额唯一真源**，与 L11 / D38 同源）派生；
 * 同时补 `balanceFen` / `frozenFen`（**整数分**，端上不必再自己换算元）。
 *
 * ⚠️ `balance`（元字符串）**保留但已废弃** —— 小程序端既有页面在读它，
 *    一次性删掉会造成「字段消失」的静默故障；值本身已改成真值，
 *    新代码请用 `balanceFen`（与全项目「金额出参一律整数分」的纪律一致）。
 */
function leaderBalanceView(account: LeaderAccountSnapshot | null) {
  const zero: LeaderAccountSnapshot = {
    balanceFen: 0,
    frozenFen: 0,
    totalInFen: 0,
    totalOutFen: 0,
    hasAccount: false,
  };
  const a = account ?? zero;

  return {
    /** @deprecated 用 `balanceFen`（整数分）。此处仅为兼容既有端上页面，值取自 `ab_balance` */
    balance: money(toYuan(a.balanceFen)),
    /** 可用余额（整数分）—— 真源 `ab_balance` */
    balanceFen: a.balanceFen,
    /** 冻结额（整数分）—— 提现占用 + D39 手工冻结 */
    frozenFen: a.frozenFen,
    /** `false` = 从未发生资金往来（余额全 0），不是异常 */
    hasBalanceAccount: a.hasAccount,
  };
}

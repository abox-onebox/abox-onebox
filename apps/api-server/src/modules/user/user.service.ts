import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';

import { BuildingStatus, LeaderStatus, ORDER_TERMINAL_STATUS } from '@abox/shared-types';

import { ErrorCode } from '../../common/constants/error-code';
import { CANCELED_NICKNAME, UserStatus } from '../../common/constants/user-status';
import { BizException } from '../../common/exceptions/biz.exception';
import { LeaderMoneyService } from '../../common/services/leader-money.service';
import { checkFollowTarget } from '../../common/utils/leader-scope';
import { Building } from '../../database/entities/building.entity';
import { TeamLeader } from '../../database/entities/leader.entity';
import { Order } from '../../database/entities/order.entity';
import { User } from '../../database/entities/user.entity';
import { ACCOUNT_CANCEL_CONFIRM_TEXT, UserCancelDto } from './dto/user-cancel.dto';
import { BindBuildingDto } from './dto/user-building.dto';
import { BindLeaderDto } from './dto/user-leader.dto';

/** 闸门原因 → 中文（端上不再自造第二份文案；`data.reasons` 给出机器可读的键） */
const REASON_TEXT: Record<string, string> = {
  leader: '你仍是团长身份，请先在「我的 → 团长资料」退出团长',
  balance: '账户余额（或冻结额）不为 0，请先提现或使用完',
  orders: '有未完成的订单，请等订单完成或取消后再来',
};

/**
 * U19 · 账号注销（M5-20）· 个人中心自助注销
 *
 * ## 为什么非做不可
 *
 * 「提供账号注销入口」是**微信小程序提审的硬条件**（《提审自检清单 v1.2》第 10 条
 * 「缺失不通过」；合规侧同条），而本仓库长期只有 **协议页里的一个客服引导**。
 * 它与 U16 协议阅读页（M5-18）是**同一对提审阻塞项**：协议页已收口，本项此前一直
 * 「已在册、未排期」（M6 `K53`）。本批把它落成**端上自助 + 服务端留痕**的闭环。
 *
 * ## ⭐ 语义：注销 = 置 `status=3` + 匿名化，**不是**物理删除
 *
 * | 动作 | 为什么这样做 |
 * |------|--------------|
 * | `status = 3` | 同一微信号再登录 → 20014（`ACCOUNT_CANCELED`），**不给新会话** |
 * | `deleted_at = now` | 与 `status` 构成双证据；后台/排查按同一字段筛 |
 * | 昵称 / 头像 / 手机号(含 hash) / 办公楼 / 所属团长 / 订阅标记 → 清空 | 合规含义是「删除**或**匿名化」；昵称会出现在历史订单与后台列表上 |
 * | `openid` / `unionid` **保留** | 唯一索引在 `openid` 上，清了就没法**拦住再登录**；二者本身不是展示字段 |
 *
 * ⚠️ **刻意不做物理删除**：订单、退款、佣金是**钱**的凭证，删了会让财务对不上。
 *    一期如实告知用户「与订单/资金相关的记录按法律法规要求保留」。
 *
 * ## ⚠️ 三道闸门（fail-closed）—— 都指向同一件事：**注销不能让人损失钱**
 *
 * | 键 | 判据 | 端上要说的 |
 * |----|------|-----------|
 * | `leader` | 该用户是**在职团长**（`ab_team_leader.status = 1`） | 先「退出团长身份」再注销（退出本身已有资金闸门 20008） |
 * | `balance` | `ab_balance` 可用额 **或** 冻结额 > 0 | 先把余额提现 / 用掉（一期无自动退款到微信通道） |
 * | `orders` | 存在**非终态**订单（`ORDER_TERMINAL_STATUS` 之外） | 等这些订单完成或取消后再来 |
 *
 * ⭐ **为什么不做「自动清零余额后注销」**：一期余额出款走灵活用工人工通道
 *    （见自营结算口径），系统**没有**把余额退给用户的能力。自动清零 =
 *    用户的钱被系统吞掉，而且**不会有任何报错**。宁可让他看到一次失败。
 *
 * ## ⚠️ 已知残留（如实登记，不掩盖）
 *
 * JWT 无状态（`auth.service` A4 头注已写明「服务端不吊销任何东西」），
 * 故**注销前已签发的旧 token 在有效期内仍可调用接口** —— 与 `SC-U-28` 记录的
 * 「拉黑用户旧 token 仍可下单」是**同一个形状**。登录侧已拦死（拿不到新 token），
 * 端上注销成功即清本地登录态。彻底解法（令牌黑名单 / 具名会话）一期不值当，
 * 已登记进《已知项与预期行为清单》。
 */
@Injectable()
export class UserService {
  private readonly logger = new Logger('UserService');

  constructor(
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    /** U-B2 自助绑定办公楼：要判「楼是否存在 / 是否营业中」，故借实体而非依赖 BuildingModule */
    @InjectRepository(Building) private readonly buildingRepo: Repository<Building>,
    /** 复用全局余额真源（`ab_balance` 只此一处读）—— 不自己 `SUM` 一次（#69 的形状） */
    private readonly leaderMoney: LeaderMoneyService,
  ) {}

  /**
   * U-B2 · 自助绑定 / 更换办公楼（`PUT /me/building`）
   *
   * ## 为什么必须补这一支
   *
   * `ab_user.building_id` 此前**只有团长邀请链接一个写入口**
   * （`pages/leader-invite` → `MealService` 落地）。于是：
   *   · 没有链接的人（同事扫码进来联调、老用户换楼）永远停在首页空态；
   *   · 更糟的是首页 `emptyText` 对**任何**错误码都显示「本楼今日未开团」，
   *     真实原因（「你还未绑定办公楼」）只在 `emptyHint` 里，用户看不见。
   * 本支 + `GET /building` 把这条链路补成自助闭环。
   *
   * ## ⚠️ 换楼**同时清空 `team_leader_id`**
   *
   * `MealService.resolveLeader` / `OrderService.resolveLeader` 的顺序都是：
   * ① `team_leader_id` 指向且在任 → 用；② 否则本楼 id 最小的在任团长 → 用。
   * 若换楼时保留旧的 `team_leader_id`，用户在新楼下单，佣金却记给**旧楼**的团长
   * —— 两栋楼的团长都不是自己选的错，但钱确实走错了，且没有任何报错。
   * 故楼一变，归属就重算（清 `team_leader_id` 即让 ② 生效）。
   *
   * ## ⚠️ 在职团长**不允许**自助换楼（与 L15 同一口径）
   *
   * `UpdateLeaderDto` 刻意不收 `buildingId`（管理楼栋归属属运营审核事项，
   * 端上 `pages/leader/profile` 的「切换」按钮就是一句「联系客服」）。
   * 若这里放行，一个在职团长就能把 `ab_user.building_id` 改成与
   * `ab_team_leader.building_id` 不一致的楼 —— 两份「他服务哪栋楼」的答案互相矛盾。
   *
   * ## ⚠️ 出参**不带**团长信息
   *
   * 端上要展示的「跟随团长」由换楼后重新拉一次 A2 `GET /auth/me` 得到。
   * 此处若自己算一遍 leaderName，就是**第二份归属判据**
   * （M5-17 缺陷 ⑫ 恰恰是两处判据不一致造成的），故刻意只回楼栋本身。
   */
  async bindBuilding(userId: number, dto: BindBuildingDto) {
    const building = await this.buildingRepo.findOne({
      where: { id: dto.buildingId, deletedAt: IsNull() },
    });
    if (!building) throw new BizException(ErrorCode.BUILDING_NOT_FOUND);
    // 「待开通 / 已暂停」的楼没有开团资格 —— 不给用户一个必然下不了单的选项
    if (building.status !== BuildingStatus.ACTIVE) {
      throw new BizException(
        ErrorCode.BUILDING_NOT_FOUND,
        `「${building.name}」暂未开通，请选择列表中的其他办公楼`,
      );
    }

    // ⭐ 2026-11-11 提审前收口（P0-5）：`GET /building` 已只开放有在职团长的楼，
    //    绑楼口必须同判据，否则绕过列表直接调接口仍能绑到「能看不能买」的楼。
    const activeLeader = await this.leaderRepo.findOne({
      where: { buildingId: dto.buildingId, status: LeaderStatus.ACTIVE },
      order: { id: 'ASC' },
    });
    if (!activeLeader) {
      throw new BizException(
        ErrorCode.BUILDING_NOT_FOUND,
        // ⚠️ 与 `orderability.ts` 的 `leader_unavailable` 同一句（同一处境：这栋楼没团长）
        `「${building.name}」暂未开放预订，请选择其他办公楼，或自己申请成为团长`,
      );
    }

    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new BizException(ErrorCode.USER_NOT_FOUND);
    if (user.status === UserStatus.CANCELED) throw new BizException(ErrorCode.ACCOUNT_CANCELED);

    const leader = await this.leaderRepo.findOne({ where: { userId } });
    if (leader && leader.status === LeaderStatus.ACTIVE) {
      throw new BizException(
        ErrorCode.FORBIDDEN,
        '你是该楼的在职团长，更换服务办公楼需运营审核，请联系客服处理',
      );
    }

    /**
     * ⚠️ **换楼时 `teamLeaderId` 是「清空」而不是「重算」**（X1 · 2026-10-26 澄清）
     *
     * 全仓**没有任何**「按新楼重算跟随团长」的实现 —— 旧注释与日志曾**承诺过一次
     * 并不存在的重算**，会让人以为有兜底任务，从而在真正出问题的时候放松排查。
     * （本注释刻意不复述那个旧词：留着它会让「禁止该承诺」的静态检查永远命中自己。）
     *
     * **清空之后到底会发生什么**（⚠️ 2026-11-29 订正：旧注释写的是「三级兜底 →
     * 新楼在职团长 → 抛 `30007`」，那段兜底**早已不存在**，注释与实际行为相反，
     * 会让人以为有自动归位、从而在真出问题时放松排查）：
     *   ① 用户有 `team_leader_id` 且该团长在职 ⇒ 订单归他；
     *   ② 没有绑定 ⇒ 2026-12-03 起**下单直接被拦**（`30026 LEADER_REQUIRED`），
     *      不再落 NULL —— 用户必须自己选一位本楼团长，或先成为团长（自购单落 NULL）。
     *      存量 NULL 单现在**只对下单人本人可见**（`common/utils/order-scope.ts`），
     *      不再由本楼团长共同照看；归属仍由运营人工指派。
     * 换句话说：换楼后**不会**自动挂到新楼团长，也**不会计佣**直到用户自己重选 ——
     * 这是刻意的，避免把佣金记给一个用户从未同意跟随的人。
     *
     * 若要「归给邀请我的人 / 最近合作过的团长」—— 那是**新功能**，需另行派工。
     */
    const changed = Number(user.buildingId ?? 0) !== dto.buildingId;
    if (changed) {
      await this.userRepo.update(
        { id: userId },
        { buildingId: dto.buildingId, teamLeaderId: null },
      );
      this.logger.log(
        `自助绑定办公楼 user=${userId} building=${dto.buildingId}（原 building=${user.buildingId ?? 'null'}）· 已清空 team_leader_id（不自动挂新楼团长，由用户在首页自行选择）`,
      );
    }

    return {
      buildingId: dto.buildingId,
      buildingName: building.name,
      /** `false` = 选的还是原来那栋（不写库，也不是错误） */
      changed,
      /** 口径说明由服务端下发 —— 端上不复制一份文案 */
      note: changed
        ? '已切换办公楼。原跟随团长已解除（团长只服务本楼），请在首页重新选择团长后再下单。'
        : '你已在该办公楼，无需切换。',
    };
  }

  /**
   * U-B3 · 选择 / 更换跟随团长（`PUT /me/leader`）—— 2026-11-29 新增
   *
   * ## 为什么必须由用户自己选
   *
   * 此前「跟哪个团长」只有一条来源：扫了谁发的邀请码。没扫过的人呢？旧实现是
   * **按楼取 `id` 最小的在职团长**兜底。生产实测的后果：合作伙伴点「跳过」后下单，
   * 订单静默挂到种子假团长 #1，真团长在「本楼订单」里查不到，佣金记给一个
   * 提不了现的人。**「谁 id 小」不是归属规则，是猜测。**
   *
   * 现在归属只能有三个来源，且都由用户显式产生：
   *   ① 扫团长邀请码（登录 / 邀请落地页写入）；
   *   ② 本方法 —— 首页「选择团长」；
   *   ③ 都没有 ⇒ 无归属，订单照下，佣金不产生。
   *
   * ## 校验（与候选池同源，见 `checkFollowTarget`）
   *
   * · 团长存在且在职 —— 停职的团长不能选（选了也下不了单，佣金也发不出）；
   * · **非本人** —— 团长不能跟随自己，否则等于自购计佣（与 `isSelfPurchase` 同源）；
   * · **同楼** —— 团长只服务本楼，跨楼会出现「货 A 送、钱 B 拿」；
   * · 用户必须先有楼 —— 没有楼谈不上「本楼团长」，让他先去选楼。
   *
   * ## ⚠️ 本方法**不动** `building_id`
   *
   * 选团长不改变用户在哪个楼吃饭。改动楼只有 `PUT /me/building` 一条路
   * （且那是「换楼即清空团长」，两条路径不能互相污染）。
   */
  async bindLeader(userId: number, dto: BindLeaderDto) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new BizException(ErrorCode.USER_NOT_FOUND);
    if (user.status === UserStatus.CANCELED) throw new BizException(ErrorCode.ACCOUNT_CANCELED);

    const leader = await this.leaderRepo.findOne({ where: { id: dto.leaderId } });
    if (!leader || leader.status !== LeaderStatus.ACTIVE) {
      throw new BizException(
        ErrorCode.LEADER_NOT_FOUND,
        '该团长已停止服务，请重新选择本楼其他团长',
      );
    }

    const why = checkFollowTarget({
      userId,
      userBuildingId: user.buildingId,
      leaderUserId: leader.userId,
      leaderBuildingId: leader.buildingId,
    });
    if (why === 'self') {
      throw new BizException(ErrorCode.FORBIDDEN, '不能选择自己作为团长');
    }
    if (why === 'no_building') {
      throw new BizException(ErrorCode.PARAM_INVALID, '请先选择你所在的办公楼，再选择该楼的团长');
    }
    if (why === 'cross_building') {
      throw new BizException(
        ErrorCode.LEADER_NOT_FOUND,
        '该团长不服务你所在的办公楼，请选择本楼的团长',
      );
    }

    const changed = Number(user.teamLeaderId ?? 0) !== Number(leader.id);
    if (changed) {
      await this.userRepo.update({ id: userId }, { teamLeaderId: Number(leader.id) });
      this.logger.log(
        `选择跟随团长 user=${userId} leader=${leader.id}(${leader.realName ?? '-'}) ` +
          `building=${leader.buildingId}（原 leader=${user.teamLeaderId ?? 'null'}）`,
      );
    }

    return {
      leaderId: Number(leader.id),
      leaderName: leader.realName ?? null,
      /** `false` = 选的就是原来那位（不写库，也不是错误） */
      changed,
      /** 归属是钱的事，服务端把话说完，端上不自己编 */
      note: '已更新跟随团长，之后的下单佣金归 TA。已成交的订单归属不变。',
    };
  }

  /**
   * 注销当前登录账号
   *
   * @param userId 当前登录身份（`JwtPayload.sub`）
   * @returns 注销时刻 + 被匿名化的字段清单（供端上如实展示「清掉了什么」）
   */
  async cancelAccount(userId: number, dto: UserCancelDto) {
    // ① 确认词（服务端唯一判据；端上那份只是提示文案）
    if ((dto.confirmText ?? '').trim() !== ACCOUNT_CANCEL_CONFIRM_TEXT) {
      throw new BizException(
        ErrorCode.PARAM_INVALID,
        `请逐字输入「${ACCOUNT_CANCEL_CONFIRM_TEXT}」以确认注销`,
        undefined,
        { expect: ACCOUNT_CANCEL_CONFIRM_TEXT },
      );
    }

    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new BizException(ErrorCode.USER_NOT_FOUND);

    // ② 已注销 ⇒ 明确告知，不做静默幂等
    //    （与 20013 / 40013 同哲学：对已处于目标态的重复操作是**错误**，不是成功 ——
    //      否则用户会以为「刚刚才注销成功」，而其实他早就注销过了）
    if (user.status === UserStatus.CANCELED) {
      throw new BizException(ErrorCode.ACCOUNT_CANCELED);
    }

    // ③ 三道闸门（全查一遍再报，让用户一次看到全部原因 —— 逐条报会让他改一轮报一轮）
    const reasons: string[] = [];

    const leader = await this.leaderRepo.findOne({ where: { userId } });
    if (leader && leader.status === LeaderStatus.ACTIVE) reasons.push('leader');

    const account = await this.leaderMoney.accountOf(userId);
    if (account.balanceFen > 0 || account.frozenFen > 0) reasons.push('balance');

    const pendingOrders = await this.orderRepo.count({
      where: { userId, status: Not(In(ORDER_TERMINAL_STATUS)) },
    });
    if (pendingOrders > 0) reasons.push('orders');

    if (reasons.length > 0) {
      throw new BizException(
        ErrorCode.ACCOUNT_CANCEL_BLOCKED,
        `暂不能注销：${reasons.map((r) => REASON_TEXT[r] ?? r).join('；')}`,
        undefined,
        { reasons, pendingOrders },
      );
    }

    // ④ 落库：状态 + 软删时间 + 匿名化（一次 UPDATE，避免「改了状态没清信息」的半截态）
    //
    // ⚠️ **原子占位，不做「读-再写」**（M5-19 的 U11 同纪律）：
    //    上面第 ② 步的「查库判 status」只是**快路径**（错误码更准），不构成并发防护 ——
    //    两个请求同时读到 `status = 1` 时会**双双注销成功**，第二个人拿到的是一份
    //    「刚注销成功」的回执，而他其实早已注销（假回执）。
    //    故 `WHERE status != CANCELED` 进 WHERE 子句，以 `affected = 0` 判归属并**归因到 20014**。
    const canceledAt = new Date();
    const result = await this.userRepo.update(
      { id: userId, status: Not(UserStatus.CANCELED) },
      {
        status: UserStatus.CANCELED,
        deletedAt: canceledAt,
        nickname: CANCELED_NICKNAME,
        avatarUrl: null,
        recipientName: null,
        workstation: null,
        phone: null,
        phoneHash: null,
        buildingId: null,
        teamLeaderId: null,
        subscribeFlag: null,
      },
    );

    // affected = 0 ⇒ 这一轮被另一个并发请求抢先注销了（或用户已被后台注销）
    if (!result.affected) {
      throw new BizException(ErrorCode.ACCOUNT_CANCELED);
    }

    this.logger.log(
      `账号注销 user=${userId}（原因：${dto.reason?.trim() || '未填写'}）· 已匿名化个人资料`,
    );

    return {
      canceledAt: canceledAt.toISOString(),
      status: UserStatus.CANCELED,
      /** 被清空的字段（端上如实展示，不写第二份文案） */
      clearedFields: [
        'nickname',
        'avatarUrl',
        'phone',
        'phoneHash',
        'buildingId',
        'teamLeaderId',
        'subscribeFlag',
      ],
      /**
       * 口径说明由**服务端下发**（端上不复制一份文案）
       *
       * ⚠️ 必须写清「订单与资金记录依法保留」—— 否则用户会以为数据全没了，
       *    而客服在后台仍能看到他的历史订单，两边说法不一致就是**虚假告知**。
       */
      note: '账号已注销：同一微信号将无法再登录本小程序，个人资料已匿名化。与订单、退款、佣金相关的记录按法律法规要求保留。如需恢复，请联系客服。',
    };
  }

  /**
   * 更新头像 URL（2026-11-18 · 微信 chooseAvatar 一键采用）
   *
   * url 由上传端点写入（持久地址，非 chooseAvatar 的临时路径）。
   * 只更新本人（userId 来自 @CurrentUser，不接受外部传入 id）。
   */
  async updateAvatar(userId: number, avatarUrl: string): Promise<void> {
    await this.userRepo.update({ id: userId, status: Not(UserStatus.CANCELED) }, { avatarUrl });
  }
}

import { Body, Controller, Get, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentUser, JwtPayload } from '../../common/decorators/auth.decorator';
import { BizConfigService } from '../../common/services/biz-config.service';
import { LeaderMoneyService } from '../../common/services/leader-money.service';
import { InviteListQueryDto } from '../team-leader/dto/team-leader.dto';
import { LeaderInviteService } from '../team-leader/invite.service';
import { buildUserReferralCode } from '../team-leader/share.service';
import { UserBalanceLogQueryDto } from './dto/user-balance.dto';
import { UserCancelDto } from './dto/user-cancel.dto';
import { BindBuildingDto } from './dto/user-building.dto';
import { BindLeaderDto } from './dto/user-leader.dto';
import { UserService } from './user.service';

/**
 * 个人中心（`/me/*`）· 《接口规范》§3.5
 *
 * ## M2 落 U17；M5-10 补 U13 / U14
 *
 * 规范 §3.5 里 **U12–U16 早已登记**，但实现长期只落了 U17 ——
 * 于是原型 P8「个人中心」的账户余额与 P9「账户余额明细」两页
 * **有版式、有契约、没有后端**（`apps/miniprogram` 里是脚手架占位页）。
 * 本批补齐读侧两支：
 *
 * | 端点 | 契约 | 页面 |
 * |------|------|------|
 * | `GET /me/balance` | U13 可用余额（**单位分**） | P8 个人中心 · P9 顶部大卡 |
 * | `GET /me/balance/logs` | U14 余额明细（M04-03） | P9 流水列表 |
 *
 * ## ⭐ 复用 `LeaderMoneyService`，不自己查 `ab_balance`
 *
 * `ab_balance` / `ab_balance_log` 的维度从来是 **`user_id`**：用户与团长
 * **共用同一小程序身份**，佣金入账与下单抵扣走**同一条余额链路**。
 * 故这里直接用全局的 `LeaderMoneyService`（与 A1 登录、A2 资料、L11、D38
 * 后台余额页**同一个真源**）—— 若此处再 `SUM(ab_balance)` 一次，就会出现
 * 「个人中心与余额明细显示两个余额」的分叉，且**两边都不报错**
 * （M4-4 修掉的 #69 就是这个形状，不要重开）。
 *
 * ## ⚠️ U12 不在这里实现（**刻意的，不是漏了**）
 *
 * 规范 U12 = `GET /me`「用户信息（含所属团长、办公楼）」。仓内已有
 * **A2 `GET /auth/me`**（`AuthService.profile()`）返回同一份数据
 * （该端点自己的注释写着「小程序端便捷别名」）。再建一个 `/me` 就是
 * **两个端点、一份数据**，而 P8 需要的「办公楼名 / 团长名」两个派生字段
 * 已在 A2 出参上补齐（M5-10）。结论：**U12 由 A2 承担**，不另设端点。
 *
 * ## ⚠️ 币种口径：一律**整数分**
 *
 * `ab_balance.balance` 是 `DECIMAL(12,2)`（元）。跨 mysql/sqlite 驱动时
 * TypeORM 取回可能是 string / number，浮点比较会出现
 * `25.80 vs 25.800000000000004` 这类问题，故对外**只给分**，
 * 端上用 `fenToYuanText()` 渲染（与 L11 / D38 一致）。
 */
@ApiTags('个人中心')
@ApiBearerAuth()
@Controller('me')
export class UserController {
  constructor(
    private readonly bizConfig: BizConfigService,
    private readonly leaderMoney: LeaderMoneyService,
    /** M5-20：U19 账号注销的**唯一写点**（见 `UserService.cancelAccount` 头注） */
    private readonly userService: UserService,
    /** 2026-10-23：非团长推荐中心（USR 码 + 推荐列表），复用 LeaderInviteService 同一真源 */
    private readonly inviteService: LeaderInviteService,
  ) {}

  @Get('support')
  @ApiOperation({
    summary:
      'U17 客服入口配置（`csMode` 决定主按钮行为：微信客服 / 原生客服消息 / 复制微信号兜底）',
  })
  support() {
    return this.bizConfig.supportContact();
  }

  /**
   * U13 · 可用余额（单位分）
   *
   * ⚠️ **普通用户也有这个账户**，不要求团长身份 —— 订单退款会退回余额
   *    （下单时可直接抵扣），故「非团长调用本接口」是完全正常的。
   *    这与 `/leader/*` 全族挂 `LeaderGuard` 是**两件事**，勿顺手照抄。
   *
   * ⭐ 无账户（从未发生资金往来）时**返回 0 而不是报错**，并带
   *    `hasBalanceAccount=false`，让端上能区分「确实是 0」与「还没开过户」
   *    （同 D38 的「无账户空视图」口径）。
   *
   * ⚠️ 字段名与 A2 `/auth/me` 的 `leader.hasBalanceAccount` **逐字一致** ——
   *    同一个语义在两处出参里叫两个名字（如 `hasAccount`），端上就得写两套判断，
   *    而两套里漏改一套**不报错**、只是某个页面把「余额 0」显示成「无账户」。
   */
  @Get('balance')
  @ApiOperation({
    summary: 'U13 可用余额（**单位分**）· 退款与佣金入账共用同一账户，不支持充值',
  })
  async balance(@CurrentUser() user: JwtPayload) {
    const snap = await this.leaderMoney.accountOf(user.sub);

    return {
      /** 可用余额（整数分） */
      balanceFen: snap.balanceFen,
      /** 冻结额（整数分） */
      frozenFen: snap.frozenFen,
      /** 累计收入（整数分） */
      totalInFen: snap.totalInFen,
      /** 累计支出（整数分） */
      totalOutFen: snap.totalOutFen,
      /** `false` = 尚无余额账户（余额全 0 是**正常状态**，不是异常） */
      hasBalanceAccount: snap.hasAccount,
      /**
       * ⭐ 口径说明由**服务端下发**（端上不复制一份文案）
       *
       * 余额的**两个来源必须一起讲**：订单退款 + 团长佣金入账
       * （用户与团长共用同一 `ab_balance`，理由见 U14 的注释）。
       * 只写「仅来自订单退款」是原型 v4.10.0 的**过时文案** —— 团长的佣金
       * 就落在同一个账户里，端上照抄这句，用户看到的就是一句
       * **与自己的流水对不上**的说明（大卡金额含佣金、说明却说只有退款）。
       *
       * 「不支持充值」才是真正要告知用户的产品口径（避免形成预付资金负债）。
       * 写在服务端是为了与后台/文档**同一份措辞**；端上手抄一遍，
       * 改了这里没改那里，用户看到的就是过期说明。
       */
      note: '余额来自订单退款与团长佣金入账（用户与团长共用同一账户），不支持充值；下单时可直接抵扣',
    };
  }

  /**
   * U14 · 余额明细（M04-03）
   *
   * ⭐ 与团长侧 L19 `GET /leader/balance-logs` **共用同一实现**
   *    （`LeaderMoneyService.logsOf`）—— 只在入参上把 `leader.userId`
   *    换成 `user.sub`。汇总 `summary` 按**全量**统计，不受分页影响。
   *
   * ## ⚠️ 为什么**不做**「用户只看 order_pay/refund」的默认筛选
   *
   * 原型 P9 的说明条写着「用户账户余额仅来自订单退款……团长佣金余额是**独立账户**」。
   * ⭐ 这句与实装**不一致**：`ab_balance` 的主键是 `user_id`，
   *    用户与团长**共用同一账户**，佣金入账与下单抵扣走同一条链路
   *    （`commission.service.ts` 头注原文：「团长佣金既可提现，也可直接抵餐费」）。
   *
   * 若按原型那样在服务端默认只回两类流水，会造出一个**假的账户切分**：
   * 团长的「账户余额」大卡显示的是含佣金的总额，而下方流水却把佣金藏起来，
   * 用户自己加不出上面那个数 —— 这比多显示几行更难解释。
   *
   * 故：**不传 `type` 即返回全部流水**（与 L19 完全一致），
   * 页面用 `typeText` + 说明条把每一类的来源讲清楚。
   * ⚠️ 原型 P9 的该句口径**已列为待修订**（见《模拟数据与回归测试结果》/批次记录），
   *    实现按**实装口径**走，不按过时文案走。
   */
  @Get('balance/logs')
  @ApiOperation({
    summary: 'U14 余额明细（分页 + 全量收支汇总）· 与 L19 同一实现',
  })
  async balanceLogs(@CurrentUser() user: JwtPayload, @Query() q: UserBalanceLogQueryDto) {
    return this.leaderMoney.logsOf(user.sub, q);
  }

  /**
   * U-B2 · 自助绑定 / 更换办公楼（`PUT /me/building`）
   *
   * 与 `GET /building`（`BuildingController`）配成一对，补的是同一个洞：
   * 在此之前 `ab_user.building_id` **只能由团长邀请链接写入**，
   * 没有链接的人（同事扫码联调、老用户换楼）在首页只能看到一个
   * 被 `emptyText` 吞掉真实原因的空态，且**没有任何自助出口**。
   *
   * ## ⚠️ 为什么是 `PUT` 而不是 `POST`
   *
   * 语义是「设置当前身份的所属楼」—— **幂等**（重复提交同一楼 → `changed=false`，
   * 不写库也不是错误），且不需要 `Idempotency-Key`。
   * 与 L15 `PUT /leader/profile`（改团长档案）同一形态。
   *
   * ## ⚠️ 端上拿到成功回执后要**重新拉 A2 `GET /auth/me`**
   *
   * 本出参刻意**不含团长信息**（避免端上出现第二份归属判据，见
   * `UserService.bindBuilding` 的注释）。「跟随团长」以 A2 为准。
   */
  @Put('building')
  @ApiOperation({
    summary: 'U-B2 自助绑定 / 更换办公楼（换楼即解除跟随团长）',
    description:
      '只接受营业中（`status = 1`）的楼；在职团长调用会被拒（换服务楼需运营审核，走客服）。\n\n' +
      '⚠️ 换楼会**清空 `team_leader_id`**，且**不会自动挂到新楼任何团长** —— ' +
      '团长只服务本楼，系统不替用户挑人。用户需在首页「选择团长」重新选（`PUT /me/leader`）。\n\n' +
      '重复提交同一栋楼返回 `changed=false`，不写库，也不是错误。',
  })
  bindBuilding(@CurrentUser() user: JwtPayload, @Body() dto: BindBuildingDto) {
    return this.userService.bindBuilding(user.sub, dto);
  }

  /**
   * U-B3 · 选择 / 更换跟随团长（`PUT /me/leader`）· 2026-11-29 新增
   *
   * ## 补的是哪个洞
   *
   * 在此之前「跟哪个团长」只能靠扫邀请码。没扫码的人由服务端**按楼取 id 最小的
   * 在职团长**兜底 —— 生产实测把订单挂给了种子假团长 #1，真团长查不到、佣金发不出。
   * 本端点把归属权交回用户：首页「选择团长」弹层列出本楼全部在职团长，选中即写绑定。
   *
   * ## 校验（与候选池同源）
   *
   * 存在且在职 / 非本人 / 同楼 / 用户已有楼 —— 判据在 `common/utils/leader-scope.ts`
   * 的 `checkFollowTarget`，**只有这一份**；候选列表 `MealService.listBuildingLeaders`
   * 用同一组条件，避免「列表里有、选了报错」。
   *
   * ## ⚠️ 幂等与「不动楼」
   *
   * 重复选同一位 → `changed=false`，不写库、不报错。
   * 本端点**不改** `building_id`：选团长不改变你在哪栋楼吃饭，换楼只有 `PUT /me/building`。
   */
  @Put('leader')
  @ApiOperation({
    summary: 'U-B3 选择 / 更换跟随团长（仅限本楼在职团长）',
    description:
      '入参 `leaderId` 取自 `GET /home/daily` 的 `leaders[]`（本楼在职团长）。\n\n' +
      '拒绝场景：团长已停职（30007）、跨楼（30007）、选自己（10003）、' +
      '尚未选楼（10001，请先 `PUT /me/building`）。\n\n' +
      '只影响**之后**的下单佣金归属，已成交订单不变。',
  })
  bindLeader(@CurrentUser() user: JwtPayload, @Body() dto: BindLeaderDto) {
    return this.userService.bindLeader(user.sub, dto);
  }

  /**
   * U19 · 账号注销（M5-20）· **提审硬条件**
   *
   * 微信小程序提审要求「提供账号注销入口」（《提审自检清单 v1.2》第 10 条
   * 「缺失不通过」）。本端点与 U16 协议阅读页（M5-18，端上原生页）是**同一对
   * 提审阻塞项** —— 协议页已收口，本项此前只有「找客服」一句引导。
   *
   * ## ⚠️ 为什么是 `POST /me/cancel` 而不是 `DELETE /me`
   *
   * ① 本动作**不是**删除资源：`ab_user` 行仍在（订单/佣金要引用它），
   *    只是置 `status=3` + 匿名化。用 `DELETE` 会让读者以为库里的行没了，
   *    而排查时按 `deleted_at` 一查——**记录都在**，两边对不上。
   * ② 端上要带**确认词与原因**（`confirmText` / `reason`），`DELETE` 的语义
   *    不鼓励带 body，微信端 H5 与真机对 DELETE body 的支持也不一致。
   *
   * ## ⭐ 幂等性：**刻意不幂等**
   *
   * 重复注销报 `20014`（而不是「成功」）。与 `20013`（团长状态非法）/`40013`
   * （退款单状态非法）同一哲学：**对已处于目标态的重复操作是错误，不是幂等成功** ——
   * 否则用户以为「刚刚才注销成功」，而其实他早就注销过了，审计链上分不清哪次是真的。
   *
   * ⚠️ 三道闸门（在职团长 / 余额未结清 / 有在途订单）与全部语义见 `UserService.cancelAccount`。
   */
  @Post('cancel')
  @ApiOperation({
    summary: 'U19 账号注销（自助 · 不可逆）—— 置 status=3 + 匿名化个人资料',
  })
  cancel(@CurrentUser() user: JwtPayload, @Body() dto: UserCancelDto) {
    return this.userService.cancelAccount(user.sub, dto);
  }

  /**
   * U-B3 · 我的推荐中心（2026-10-23 补 · 非团长也可推荐）
   *
   * 任意登录用户（**不要求团长身份**）都可读：
   *   · `referralCode` —— 自己的确定性 USR 码（如 `USR0001`），用于分享；
   *   · `referralLink` —— 推荐落地链接（`pages/leader-apply/leader-apply?ref=USRxxxx`），
   *     朋友经此申请成为团长后，归属按 `ab_leader_invite.inviter_user_id` 记录；
   *   · `list` —— 我推荐且已申请/已转正的人列表（同 `LeaderInviteService#listMyReferrals`）。
   *
   * ⚠️ 与 `/leader/invites`（团长维度，挂 `LeaderGuard`）是两件事：
   *   本端点面向**普通用户**，记录的是 `inviter_user_id` 维度的裂变，
   *   且不需要任何团长身份即可访问（端上据此区分「我是团长看下级」与「我是用户推荐朋友当团长」）。
   */
  @Get('referral')
  @ApiOperation({
    summary: 'U-B3 我的推荐中心（非团长也可推荐）· USR 码 + 落地链接 + 推荐列表',
  })
  async referral(@CurrentUser() user: JwtPayload, @Query() q: InviteListQueryDto) {
    const referralCode = buildUserReferralCode(user.sub);
    const list = await this.inviteService.listMyReferrals(user.sub, q);
    return {
      referralCode,
      /** 端上可直接拼成可分享的落地链接（小程序内跳转 / 复制给微信好友） */
      referralLink: `pages/leader-apply/leader-apply?ref=${referralCode}`,
      list,
    };
  }
}

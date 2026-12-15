import {
  Body,
  Controller,
  Delete,
  Get,
  Post,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';

import { HEADER } from '@abox/shared-types';

import { CurrentLeader } from '../../common/decorators/leader.decorator';
import { Idempotent } from '../../common/decorators/idempotent.decorator';
import { LeaderGuard } from '../../common/guards/leader.guard';
import { IdempotentInterceptor } from '../../common/interceptors/idempotent.interceptor';
import { TeamLeader } from '../../database/entities/leader.entity';
import { CommissionService } from './commission.service';
import {
  BalanceLogQueryDto,
  LeaderCommissionQueryDto,
  WithdrawApplyReqDto,
  WithdrawalsQueryDto,
} from './dto/finance.dto';
import { ApplyPayoutAuthView, PayoutAuthView } from './dto/payout-authorization.dto';
import { PayoutAuthorizationService } from './payout-authorization.service';
import { WithdrawService } from './withdraw.service';

/**
 * 团长端 · 佣金与提现控制器（《接口规范》§4.4 · L10–L13）
 *
 * 路由前缀与 `team-leader` / `leader-order` 同为 `/api/v1/leader` ——
 * NestJS 允许多个控制器共享前缀，只要**路径段不冲突**：
 *   team-leader → workbench / share* / profile / level-rules / agreement / apply
 *   leader-order → orders* / pickup*
 *   leader-finance → commissions / balance / withdraw / withdrawals
 *
 * ⚠️ 全部挂 `LeaderGuard`（§1.5 身份二次校验）。
 */
@ApiTags('团长端 · 佣金与提现')
@ApiBearerAuth()
@Controller('leader')
export class LeaderFinanceController {
  constructor(
    private readonly commissionService: CommissionService,
    private readonly withdrawService: WithdrawService,
    private readonly payoutAuth: PayoutAuthorizationService,
  ) {}

  // ==========================================================================
  // 「自动到账」授权（2026-12-14）
  //
  // 团长点一次「同意」，此后佣金审批通过即进微信零钱，不必每笔到提现记录里点收款。
  // ⚠️ 授权是**可选**的：不授权就仍是原来的确认模式，两条路并存，不能二选一上线
  //    （否则一旦微信侧授权通道异常，所有提现都卡住）。
  // ==========================================================================

  @Get('payout-authorization')
  @UseGuards(LeaderGuard)
  @ApiOperation({ summary: 'L20 查询「自动到账」授权状态' })
  payoutAuthStatus(@CurrentLeader() leader: TeamLeader): Promise<PayoutAuthView> {
    return this.payoutAuth.status(Number(leader.id));
  }

  @Post('payout-authorization')
  @UseGuards(LeaderGuard)
  @ApiOperation({ summary: 'L21 申请「自动到账」授权（返回拉起授权页的 package_info）' })
  payoutAuthApply(@CurrentLeader() leader: TeamLeader): Promise<ApplyPayoutAuthView> {
    return this.payoutAuth.apply(leader);
  }

  /**
   * 刷新授权状态（回调丢失时的兜底）
   *
   * ⚠️ 用 POST 而不是 GET：它会向微信发起一次查单并可能写库，
   *    GET 被浏览器/网关预取时会**静默产生副作用**。
   */
  @Post('payout-authorization/sync')
  @UseGuards(LeaderGuard)
  @ApiOperation({ summary: 'L22 刷新「自动到账」授权状态（查微信兜底）' })
  payoutAuthSync(@CurrentLeader() leader: TeamLeader): Promise<PayoutAuthView> {
    return this.payoutAuth.sync(Number(leader.id));
  }

  @Delete('payout-authorization')
  @UseGuards(LeaderGuard)
  @ApiOperation({ summary: 'L23 解除「自动到账」授权（回到逐笔确认）' })
  payoutAuthRevoke(@CurrentLeader() leader: TeamLeader): Promise<PayoutAuthView> {
    return this.payoutAuth.revoke(Number(leader.id));
  }

  @Get('commissions')
  @UseGuards(LeaderGuard)
  @ApiOperation({ summary: 'L10 佣金明细（range=day|month）' })
  commissions(@CurrentLeader() leader: TeamLeader, @Query() q: LeaderCommissionQueryDto) {
    return this.commissionService.listCommissions(leader, q);
  }

  @Get('balance')
  @UseGuards(LeaderGuard)
  @ApiOperation({ summary: 'L11 团长余额（提现/消费前的可用额）' })
  balance(@CurrentLeader() leader: TeamLeader) {
    return this.commissionService.getBalance(leader);
  }

  @Get('balance-logs')
  @UseGuards(LeaderGuard)
  @ApiOperation({ summary: 'L19 余额流水（佣金入账 / 下单抵扣 / 提现 / 退款回退）' })
  balanceLogs(@CurrentLeader() leader: TeamLeader, @Query() q: BalanceLogQueryDto) {
    return this.commissionService.listBalanceLogs(leader, q);
  }

  @Post('withdraw')
  @UseGuards(LeaderGuard)
  @UseInterceptors(IdempotentInterceptor)
  @Idempotent({ scope: 'withdraw' })
  @ApiHeader({
    name: HEADER.IDEMPOTENCY_KEY,
    required: true,
    description: '幂等键（**必填**）：提现属资金操作，缺失 → 10001；重复提交 → 10006 + 首次结果',
  })
  // ⚠️ 摘要里**不要写起提金额**：D3 已定稿「起提金额不限」，由 `commission.min_withdraw`
  //    配置决定（线上现为 0.00）。写死 ¥10.00 会误导技术与运营 —— 该项已在 《接口规范 v1.0》
  //    基础上被 D3 取代，勿据此改回（见 `modules/admin/config/config.specs.ts`）。
  @ApiOperation({
    summary: 'L12 提现申请（起提额由 commission.min_withdraw 配置，走灵活用工代发）',
  })
  withdraw(@CurrentLeader() leader: TeamLeader, @Body() dto: WithdrawApplyReqDto) {
    return this.withdrawService.apply(leader, dto);
  }

  @Get('withdrawals')
  @UseGuards(LeaderGuard)
  @ApiOperation({ summary: 'L13 提现记录（分页）' })
  withdrawals(@CurrentLeader() leader: TeamLeader, @Query() q: WithdrawalsQueryDto) {
    return this.withdrawService.listWithdrawals(leader, q);
  }
}

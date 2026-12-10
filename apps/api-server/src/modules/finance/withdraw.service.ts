import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import {
  PayoutChannel,
  ReceiveType,
  WITHDRAW_STATUS_VIEW,
  WithdrawStatus,
} from '@abox/shared-types';

import { ErrorCode } from '../../common/constants/error-code';
import { BizException } from '../../common/exceptions/biz.exception';
import { BizConfigService } from '../../common/services/biz-config.service';
import { maskAccount } from '../../common/utils/crypto';
import { round2 } from '../../common/utils/money';
import { genWithdrawNo } from '../../common/utils/order-no';
import { normalizePage, paginate } from '../../common/utils/response';
import { bjDateTime, todayBj } from '../../common/utils/time';
import { Balance, BalanceLog } from '../../database/entities/finance.entity';
import { TeamLeader } from '../../database/entities/leader.entity';
import { User } from '../../database/entities/user.entity';
import { Withdraw } from '../../database/entities/withdraw.entity';
import { WithdrawApplyReqDto, WithdrawalsQueryDto } from './dto/finance.dto';

/**
 * D3 提现规则定稿（2026-10-26）：计入「当日笔数 / 当日累计额」的提现状态。
 *
 * ⚠️ 刻意**不含** `REJECTED` / `FAILED` —— 这两种状态钱已原路解冻，
 *    再占用当日额度等于罚站长（被驳回不是团长的错）。
 *
 * ⚠️ 与 `summaryOf()` 的「冻结中」判据是**两套口径**，别互相抄：
 *    那里问的是「钱还冻着吗」（排除终态），这里问的是「今天提过吗」（排除作废态）。
 */
const DAILY_COUNTED_STATUS: string[] = [
  WithdrawStatus.PENDING,
  WithdrawStatus.APPROVED,
  WithdrawStatus.PAYING,
  WithdrawStatus.SUCCESS,
];

/**
 * 提现服务（M2 · 2.6 · 接口 L12 / L13）
 *
 * 落点：`modules/finance`（《开发里程碑计划 v1.0》2.6）
 *
 * **C11 出款口径**：
 *   一期 `payout_channel = FLEX_MANUAL` —— 佣金个税与出款走**灵活用工平台**
 *   （代扣代缴，团长拿到手税后金额），系统**不接微信「商家转账到零钱」**。
 *   本服务只负责「申请 → 冻结余额 → 建单（待审批）」；
 *   后台审批与打款批次由 M3（D45/D46）与 `payout.service` 承接。
 *
 * **资金语义**：申请即把金额从 `ab_balance.balance` 移入 `frozen`（可用 → 冻结），
 *   驳回 / 打款失败时原路解冻（`withdraw_refund`）；到账后写 `withdrawn_amount` 快照。
 *
 * **D3 定稿（2026-10-26）**：起提不限 / T+1 / 免手续费 / 单日 ¥2000 / 当日 1 笔。
 *   其中 T+1 在本服务只能落成「**承诺文案 + 可观测**」—— 一期没有自动打款能力
 *   （`markPaid` 是人工回填），要「审批后立即到账」必须先接 `FLEX_API`（二期）。
 */
@Injectable()
export class WithdrawService {
  private readonly logger = new Logger('WithdrawService');

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Withdraw) private readonly withdrawRepo: Repository<Withdraw>,
    @InjectRepository(Balance) private readonly balanceRepo: Repository<Balance>,
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
    /**
     * 只为取 `openid`：改走微信零钱后，**收款人身份由 openid 决定**，
     * 不再是银行卡号/支付宝账号（2026-12-10 晚）。
     */
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly bizConfig: BizConfigService,
    /**
     * 只为「待确认收款」出参取 `mchId` / `appId`
     *
     * `wx.requestMerchantTransfer` 必须带商户号，而小程序拿不到自己的商户号 ——
     * 只能由后端给。商户号不是密钥，且团长端本来就在本商户下收钱，外泄无实际风险。
     */
    private readonly config: ConfigService,
  ) {}

  /**
   * L12 · 提现申请
   *
   * 校验顺序（错误码即端上分支依据）：
   *   1. 金额 ≥ 最低提现额（`commission.min_withdraw`，缺省 **0 = 不限起提** ·
   *      D3 定稿 2026-10-26 用户拍板；地板 ¥0.01 由 DTO `@Min(0.01)` 兜）   → 40003
   *   2. 收款方式已绑定（本次入参 或 团长资料已存）                         → 40007
   *   3. 当日笔数未超 `commission.withdraw_daily_count`（默认 1）           → 40025
   *   4. 当日累计额未超 `commission.withdraw_daily_limit`（默认 ¥2000）     → 40024
   *   5. 可用余额充足                                                      → 50004
   *
   * ⚠️ **第 3、4 步必须在事务内读**（第 5 步的余额写也在同一事务里）：
   *    事务外读、事务内写 ⇒ 两个并发请求「都读到旧值、都通过」，日限额形同虚设。
   *    即便如此仍可能有并发漏网，最终由 `ab_balance` 乐观锁（`version + 1`）兜住 ——
   *    **不需要另加悲观锁**。
   */
  async apply(leader: TeamLeader, dto: WithdrawApplyReqDto) {
    const minYuan = await this.bizConfig.minWithdraw();
    const dailyLimitYuan = await this.bizConfig.withdrawDailyLimit();
    const dailyCount = await this.bizConfig.withdrawDailyCount();
    const amount = round2(dto.amount);
    const minFen = Math.round(minYuan * 100);

    // 1) 最低额
    if (Math.round(amount * 100) < minFen) {
      throw new BizException(
        ErrorCode.WITHDRAW_BELOW_MIN,
        `最低提现金额为 ¥${minYuan.toFixed(2)}`,
        undefined,
        { minFen },
      );
    }

    /**
     * 2) 到账方式：**一律微信零钱**（2026-12-10 晚改）
     *
     * ⛔ 银行卡 / 支付宝**暂停**：平台没走灵活用工，也没有代发通道，
     *    收上来的卡号根本打不出去（一期那套「导出清单 → 提交平台」是空壳）。
     *    收一个打不了的卡号，比不收集更糟 —— 团长以为绑了卡就能到卡里。
     *
     * ⭐ 微信零钱不需要卡号，需要的是 `ab_user.openid`（本小程序下唯一身份）。
     *    `receive_account` 存 openid 全值：它要传给微信发起转账，是**出款定位键**；
     *    出参一律不外露（端上只知道「微信零钱」，看不到 openid）。
     *
     * ⚠️ 这里**不再看 `dto.receiveType/receiveAccount`**：入参是团长端传的，
     *    可伪造；写死的值才是事实。三者保留是为兼容旧端，不再生效。
     */
    const user = await this.userRepo.findOne({ where: { id: Number(leader.userId) } });
    const openid = (user?.openid ?? '').trim();
    if (!openid) {
      throw new BizException(
        ErrorCode.PAYOUT_NOT_BOUND,
        '还没有你的微信身份信息，请重新进入小程序后再提现',
        undefined,
        { field: 'openid' },
      );
    }
    const receiveType = ReceiveType.WECHAT;
    const receiveAccount = openid;
    const receiveName = (leader.realName ?? '').trim();
    if (!receiveName) {
      throw new BizException(ErrorCode.PAYOUT_NOT_BOUND, '团长档案缺少姓名，请先补齐资料');
    }

    /**
     * 出款通道：微信商家转账
     *
     * ⚠️ 曾读 `bizConfig.payoutChannel()`（生产库值是 `FLEX_MANUAL`）——
     *    那个值现在与事实相反：钱既不走灵活用工、也不靠人工导出清单。
     *    保留读配置会让提现单显示「灵活用工平台 · 清单导出」，
     *    运营据此去找一个不存在的导出按钮。
     *    ⇒ 二期真要多通道时，再改回读配置（并把配置值一并改掉）。
     */
    const channel = PayoutChannel.WECHAT_TRANSFER;
    const withdrawNo = genWithdrawNo();

    // 当日区间：北京自然日 [00:00, 次日 00:00)。hour 传 24 = 次日 0 点，正好作含尾上界。
    const dayFrom = bjDateTime(todayBj(), 0);
    const dayTo = bjDateTime(todayBj(), 24);

    const created = await this.dataSource.transaction(async (m) => {
      // 3 + 4) 当日笔数与累计额 —— **同一区间一次查询**（走 idx_withdraw_leader_time）
      const agg = await m
        .createQueryBuilder(Withdraw, 'w')
        .select('COALESCE(SUM(w.amount), 0)', 'sumYuan')
        .addSelect('COUNT(1)', 'cnt')
        .where('w.leaderId = :leaderId', { leaderId: Number(leader.id) })
        .andWhere('w.createdAt >= :from AND w.createdAt < :to', { from: dayFrom, to: dayTo })
        .andWhere('w.status IN (:...counted)', { counted: DAILY_COUNTED_STATUS })
        .getRawOne<{ sumYuan: string; cnt: string }>();

      const usedCount = Number(agg?.cnt ?? 0);
      const usedFen = Math.round(Number(agg?.sumYuan ?? 0) * 100);
      const amountFen = Math.round(amount * 100);

      // 3) 当日笔数（0 = 不限）。**先判笔数** —— daily_count=1 时它必然先于金额命中。
      if (dailyCount > 0 && usedCount >= dailyCount) {
        throw new BizException(
          ErrorCode.WITHDRAW_DAILY_DUPLICATED,
          '今日已有一笔提现在处理中，请等这笔完成后再申请',
          undefined,
          { usedCount, dailyCount },
        );
      }

      // 4) 当日累计额（0 = 不限），**含本次申请额**
      if (dailyLimitYuan > 0) {
        const limitFen = Math.round(dailyLimitYuan * 100);
        if (usedFen + amountFen > limitFen) {
          const remainYuan = Math.max(0, limitFen - usedFen) / 100;
          throw new BizException(
            ErrorCode.WITHDRAW_DAILY_LIMIT_EXCEEDED,
            `今日剩余可提 ¥${remainYuan.toFixed(2)}（单日上限 ¥${dailyLimitYuan.toFixed(2)}）`,
            undefined,
            { usedFen, limitFen },
          );
        }
      }

      const account = await m.findOne(Balance, { where: { userId: Number(leader.userId) } });
      const balance = Number(account?.balance ?? 0);
      const frozen = Number(account?.frozen ?? 0);

      // 5) 余额校验
      if (Math.round(balance * 100) < amountFen) {
        throw new BizException(
          ErrorCode.WITHDRAW_BALANCE_NOT_ENOUGH,
          `可提现余额 ¥${balance.toFixed(2)} 不足`,
        );
      }

      const nextBalance = round2(balance - amount);
      const nextFrozen = round2(frozen + amount);

      // 乐观锁：`ab_balance.version` 防并发双提
      const upd = await m
        .createQueryBuilder()
        .update(Balance)
        .set({
          balance: nextBalance.toFixed(2),
          frozen: nextFrozen.toFixed(2),
          // 申请阶段不计入累计支出（到账后才算支出），此处不动 total_out
          version: () => 'version + 1',
        })
        .where('id = :id AND version = :v', { id: account?.id, v: account?.version })
        .execute();
      if (!upd.affected) {
        throw new BizException(ErrorCode.WITHDRAW_BALANCE_NOT_ENOUGH, '余额已变动，请刷新后重试');
      }

      // 冻结流水（direction=-1 支出方向，remarks 标注为冻结）
      await m.save(
        m.create(BalanceLog, {
          userId: Number(leader.userId),
          type: 'withdraw',
          direction: -1,
          amount: amount.toFixed(2),
          balanceAfter: nextBalance.toFixed(2),
          relatedId: withdrawNo,
          remark: `提现申请（冻结至审批完成）· ${WITHDRAW_STATUS_VIEW[WithdrawStatus.PENDING]}`,
          payoutChannel: channel,
          taxWithheldAmount: '0.00',
        }),
      );

      /**
       * ⛔ 这里**不再回写 `ab_team_leader.payout_*`**（2026-12-10 晚）。
       *
       * 原来「首次提现顺带绑定收款方式」是为了给后续打款留账号；
       * 改走微信零钱后，收款人身份就是 `ab_user.openid`（登录时就有了），
       * 提现单自己存一份 openid 足够。再往团长档案里写 `payout_type='wechat'`
       * 会让资料页显示一个用户没填过、也改不了的"收款方式"。
       * 历史库里已有的银行卡号**保留不动**——那是过去真实发生过的出款依据。
       */

      return m.save(
        m.create(Withdraw, {
          withdrawNo,
          leaderId: Number(leader.id),
          userId: Number(leader.userId),
          amount: amount.toFixed(2),
          taxWithheldAmount: '0.00',
          actualAmount: amount.toFixed(2), // 个税在打款时按实登记（一期人工）
          payoutChannel: channel,
          receiveType,
          /**
           * ⭐ 存**全号**（2026-12-09 起）。一期出款是「导出清单 → 提交灵活用工平台」，
           *    清单上没有完整账号就打不出去。出参一律脱敏（见 `listWithdrawals` 与本方法返回），
           *    全号只出现在受审计的出款链路里。
           */
          receiveAccount,
          receiveName,
          status: WithdrawStatus.PENDING,
        }),
      );
    });

    this.logger.log(
      `提现申请：团长#${leader.id} 单号 ${withdrawNo} 金额 ¥${amount.toFixed(2)} → 待审批`,
    );

    return {
      id: Number(created.id),
      withdrawNo: created.withdrawNo,
      amountFen: Math.round(Number(created.amount) * 100),
      status: created.status,
      statusText: WITHDRAW_STATUS_VIEW[created.status as WithdrawStatus] ?? created.status,
      payoutChannel: created.payoutChannel,
      receiveType: created.receiveType,
      /**
       * ⛔ 零钱单不返回账号：`receive_account` 存的是 openid，
       *    它对团长没有任何可读意义，露出去也只是多一个可被截图的数据点。
       */
      receiveAccount: '',
      // D3 定稿 T+1：审批通过后由后台「发起转账」，钱进微信零钱
      tips:
        '申请已提交，运营审批后 1 个工作日内转到你的微信零钱（节假日顺延）· ' +
        '平台不收手续费；佣金个税由平台依法代扣申报，到账为税后金额',
    };
  }

  /** L13 · 提现记录（分页，可带状态过滤） */
  async listWithdrawals(leader: TeamLeader, q: WithdrawalsQueryDto) {
    const { page, pageSize, skip } = normalizePage(q);
    const where: Record<string, unknown> = { leaderId: Number(leader.id) };
    if (q.status?.trim()) where.status = q.status.trim();

    const [rows, total] = await this.withdrawRepo.findAndCount({
      where,
      order: { createdAt: 'DESC', id: 'DESC' },
      skip,
      take: pageSize,
    });

    return paginate(
      rows.map((w) => ({
        id: Number(w.id),
        withdrawNo: w.withdrawNo,
        amountFen: Math.round(Number(w.amount) * 100),
        taxWithheldFen: Math.round(Number(w.taxWithheldAmount) * 100),
        actualFen: Math.round(Number(w.actualAmount) * 100),
        status: w.status,
        statusText: WITHDRAW_STATUS_VIEW[w.status as WithdrawStatus] ?? w.status,
        payoutChannel: w.payoutChannel,
        payoutBatchNo: w.payoutBatchNo ?? null,
        receiveType: w.receiveType,
        /**
         * 历史银行卡/支付宝单：库里是全号（2026-12-09 起），出参脱敏。
         * ⚠️ 修复前落库的历史单存的是脱敏值，`maskAccount` 对它**幂等**
         *    （再脱一次还是同一个串），所以新旧数据在这条出参上表现一致。
         *
         * 微信零钱单（2026-12-10 起）：`receive_account` 是 openid，
         * 团长看它没有意义 ⇒ 出参给空串，端上按 `receiveType` 显示「微信零钱」。
         */
        receiveAccount:
          w.receiveType === ReceiveType.WECHAT ? '' : (maskAccount(w.receiveAccount) ?? ''),
        /**
         * 「待确认收款」三件套（`wx.requestMerchantTransfer({ mchId, appId, package })`）
         *
         * ⛔ 只在 `paying` 给：`package_info` 24 小时过期，其它状态下它要么没有、
         *    要么已作废（转账已成功）。给了会让端上拉起一个必失败的收款页。
         */
        packageInfo: w.status === WithdrawStatus.PAYING ? (w.packageInfo ?? null) : null,
        transferMchId:
          w.status === WithdrawStatus.PAYING
            ? (this.config.get<string>('wechat.pay.mchId') ?? null)
            : null,
        /** `wx.requestMerchantTransfer` 的 appId（与商户号同源下发，端上不自行探测） */
        transferAppId:
          w.status === WithdrawStatus.PAYING
            ? (this.config.get<string>('wechat.mini.appId') ?? null)
            : null,
        failReason: w.failReason ?? null,
        auditRemark: w.auditRemark ?? null,
        paidAt: w.paidAt ?? null,
        createdAt: w.createdAt,
      })),
      total,
      page,
      pageSize,
    );
  }

  /** 团长维度的提现汇总（供工作台/资料页） */
  async summaryOf(leaderId: number) {
    const rows = await this.withdrawRepo.find({ where: { leaderId: Number(leaderId) } });
    let successFen = 0;
    let frozenFen = 0;
    for (const w of rows) {
      const fen = Math.round(Number(w.amount) * 100);
      if (w.status === WithdrawStatus.SUCCESS) successFen += fen;
      else if (w.status !== WithdrawStatus.REJECTED && w.status !== WithdrawStatus.FAILED) {
        frozenFen += fen;
      }
    }
    return { count: rows.length, successFen, frozenFen };
  }
}

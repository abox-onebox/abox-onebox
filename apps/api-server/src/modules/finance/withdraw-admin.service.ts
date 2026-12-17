import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  LessThanOrEqual,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';

import {
  PAYOUT_CHANNEL_META,
  PayoutChannel,
  RECEIVE_TYPE_VIEW,
  ReceiveType,
  WITHDRAW_STATUS_VIEW,
  WithdrawStatus,
} from '@abox/shared-types';

import { ErrorCode } from '../../common/constants/error-code';
import { BizException } from '../../common/exceptions/biz.exception';
import { maskAccount, maskPhone } from '../../common/utils/crypto';
import { money, toFen, toYuan } from '../../common/utils/money';
import { payoutBatchNoOf } from '../../common/utils/order-no';
import { normalizePage, paginate } from '../../common/utils/response';
import { addDays, bjDateTime, bjMinuteText, now, toBjIso, todayBj } from '../../common/utils/time';
import { Balance, BalanceLog, Commission } from '../../database/entities/finance.entity';
import { TeamLeader } from '../../database/entities/leader.entity';
import { User } from '../../database/entities/user.entity';
import { Withdraw } from '../../database/entities/withdraw.entity';
import { NOTIFY_PAGES } from '../admin/template/message-template.specs';
import { MessageService } from '../message/message.service';
import {
  AdminApproveWithdrawDto,
  AdminFailWithdrawDto,
  AdminPaidWithdrawDto,
  AdminRejectWithdrawDto,
  AdminWithdrawalsQueryDto,
} from './dto/finance.dto';
import { FUND_ACTION_ROLES } from './finance.constants';
import { levelLabel } from './commission.service';
import { PayoutAuthorizationService } from './payout-authorization.service';
import { PayoutService } from './payout.service';

/**
 * 后台 · 提现审批（《接口规范 v1.0》§6.5 · **D45 列表 / D46 批准 / D46a 驳回 /
 * D46b 到账回执 / D46c 打款失败** · 原型 P34 · 模块 M35-08）
 *
 * ## 这一页为什么是本批次才补的（它不是「锦上添花的后台页」）
 *
 * L12（团长提现申请）从 M2 起就实装了：申请一瞬间 `ab_balance.balance -= X`、
 * `frozen += X`。而在本批次之前，**后台没有任何端点能把这张单子往前推** ——
 * 提现单永远停在 `pending`，被冻结的钱既不会出去、也不会回来。三个可观测的后果：
 *
 * 1. **团长的钱被永久锁死**：`frozen` 只增不减，且没有任何界面或接口能让它下降；
 * 2. **`collectQuitBlockers` 把团长永久困住**：该守卫以 `WITHDRAW_FROZEN_STATUS`
 *    （`pending`/`approved`/`paying`）判定「有未完成的提现」→ 只要提过一次现，
 *    C3「退出团长」就**再也不可能成功**，而错误文案还写着「等待提现到账」
 *    （等一个永远不会发生的到账）；
 * 3. **`ab_leader.withdrawn_amount` 永远是种子值**：没有任何写点。
 *
 * ⭐ 所以本服务的定位是「**把 L12 打开的那条资金链收口**」，不是新增一个报表页。
 *
 * ## 状态机与四动作（每个动作都有 e2e 断言）
 *
 * ```
 *                ┌─ D46  approve ─→ approved ─┐
 *   pending ─────┤                            ├─→ D46b paid → success   （钱出平台）
 *                └─ D46a reject  ─→ rejected  │
 *                                            └─→ D46c fail → failed    （钱退回用户）
 * ```
 *
 * ⚠️ **`paying` 一期不提供入口**：它是二期 `FLEX_API`（自动通道）的中间态
 *    —— 运营把清单提交给平台后、回执回来之前。一期是人工通道（`FLEX_MANUAL`），
 *    「已提交平台、等回执」这件事在系统里没有可观测的锚点，造一个 `paying`
 *    只会让运营多点一次按钮、却什么都不改变。但**收口两个动作都接受 `paying` 入参**，
 *    二期接上 API 后无需改动收口逻辑（`WITHDRAW_FROZEN_STATUS` 已把它算作占用中）。
 *
 * ## 三条资金不变量（本文件的全部风险都在这三条上）
 *
 * 1. ⭐⭐ **解冻金额必须与申请冻结额精确相等**，且**解冻前校验冻结额充足**：
 *    `frozen < 申请额` 时 fail-closed `40015`（**不复用 `40002`** —— 前者是
 *    「冻结账对不上」的账实不符信号，要查数据结构；后者是「钱不够花」）。
 *    驳回 / 到账 / 失败三个动作都走**同一个** `releaseFrozen()`，不各写一份。
 * 2. ⭐⭐ **`total_out` 的增量是「申请金额」而非「实付金额」**：
 *    申请时已经从可用余额扣掉 X，到账只是把这笔被冻结的钱正式记为支出。
 *    若按实付（X − 代扣）记，`total_in − total_out` 与 `balance + frozen`
 *    之间会**永久**留下一个等于代扣税额的缺口 —— 账面上看是「平台多留了钱」，
 *    而实际上那笔税是**平台代扣代缴给税务**的，不是平台留存的。
 *    （e2e 用「到账前后 `(total_in − total_out)` 的差值 === 申请金额」钉死。）
 * 3. ⭐⭐ **驳回 / 失败**完全复原申请前状态**：`balance +X / frozen −X`，
 *    `total_in` / `total_out` **都不动**（钱没进出平台，只是从「冻结」挪回「可用」，
 *    与 D39 冻结/解冻同口径）。
 *
 * ## 为什么到账**不写** `ab_balance_log`
 *
 * `ab_balance_log` 的语义是「**可用余额的每一次变化**」（`direction` 只描述可用余额，
 * `balanceAfter` 逐条落痕、末条 === 当前余额 —— L11 ↔ L19 靠这个互验）。
 * 到账那一刻**可用余额不变**（钱早在申请时就被扣走了），故没有一条属于它的行。
 * ⭐ 这不是「账本与快照不同源」：`frozen` 与 `total_out` 的变化**从来**不由流水解释
 * —— D39 的 `freeze` 行就是先例（`direction=-1` 但 `total_out` 刻意不动）。
 * 到账这一事件由 `ab_withdraw` 自身完整记录（`paid_at` / `tax_withheld_amount` /
 * `actual_amount` / `payout_batch_no`），且与提现单一一对应、可逐笔查。
 * e2e 会把「到账后流水条数不变」写成断言 —— 让「为什么没有」变成**声明**，
 * 而不是让后来人以为漏写了。
 */
@Injectable()
export class WithdrawAdminService {
  private readonly logger = new Logger(WithdrawAdminService.name);

  constructor(
    @InjectRepository(Withdraw) private readonly withdrawRepo: Repository<Withdraw>,
    @InjectRepository(Balance) private readonly balanceRepo: Repository<Balance>,
    @InjectRepository(Commission) private readonly commissionRepo: Repository<Commission>,
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly dataSource: DataSource,
    /**
     * 2026-11-18：提现**终态**通知团长（场景 `withdraw_result`）
     *
     * 四种状态里只发三种终结态（驳回 / 到账 / 打款失败），`approve` 不发 ——
     * 理由见 `message-template.specs.ts` 里该场景的 `note`（一次性订阅额度稀缺）。
     */
    private readonly message: MessageService,
    /**
     * 2026-12-10：自动出款通道（微信商家转账）
     *
     * 它**只调用通道**，不写库 —— 状态流转仍全部由本服务收口（见 `payout.service.ts` 头注）。
     * 这样「谁改了余额」永远只有一个答案：`releaseFrozen()`。
     */
    private readonly payout: PayoutService,
    /**
     * 2026-12-14：「自动到账」授权查询（只读）
     *
     * 发起转账前问它一句「这个团长有没有生效中的免确认授权」：
     * 有 → 走 `transfer-bills/transfer`（钱直接进零钱，用户不用点）；
     * 没有 → 走原有确认模式，落 `package_info` 让团长自己领。
     * ⛔ 两条路共用同一个 `out_bill_no`（提现单号）与同一个资金收口 `releaseFrozen()`。
     */
    private readonly payoutAuth: PayoutAuthorizationService,
  ) {}

  /**
   * Tab → 状态集合（分组口径写在服务端，端上不自己拼）
   *
   * `review` / `payout` / `done` 三分对应「运营每天真正要做的三件事」：
   * 审批 → 打款 → 复盘。**没有 `all` 之外的第四种切法**，
   * 故不提供「按金额排序」之类的展示型开关。
   */
  private static readonly TAB_STATUS: Record<string, string[]> = {
    review: [WithdrawStatus.PENDING],
    payout: [WithdrawStatus.APPROVED, WithdrawStatus.PAYING],
    done: [WithdrawStatus.SUCCESS, WithdrawStatus.REJECTED, WithdrawStatus.FAILED],
    all: [],
  };

  /**
   * 占用（冻结）中可用余额的状态集合
   *
   * ⚠️ 从 `WITHDRAW_FROZEN_STATUS` 的语义**重述**而非直接 import：
   *    那边是 shared-types 给团长端 / 守卫用的数组，这里需要的是**同一批取值**。
   *    实际上两处必须一致，故 e2e 断言「`frozenByWithdrawFen` === 三状态金额之和」
   *    把这条一致性钉在行为上（而不是靠注释对齐）。
   */
  private static readonly OCCUPYING: string[] = [
    WithdrawStatus.PENDING,
    WithdrawStatus.APPROVED,
    WithdrawStatus.PAYING,
  ];

  // ==========================================================================
  // D45 · 提现审批列表
  // ==========================================================================

  async list(q: AdminWithdrawalsQueryDto, viewerRole: string) {
    const { page, pageSize, skip } = normalizePage(q);
    const tab = q.tab ?? (q.status ? 'all' : 'review');
    const statuses = q.status ? [q.status] : WithdrawAdminService.TAB_STATUS[tab];

    const build = () => {
      const qb = this.withdrawRepo.createQueryBuilder('w');
      if (statuses?.length) qb.andWhere('w.status IN (:...statuses)', { statuses });
      if (q.payoutBatchNo) qb.andWhere('w.payout_batch_no = :pb', { pb: q.payoutBatchNo });
      if (q.keyword) {
        const kw = `%${q.keyword.trim()}%`;
        /**
         * 关键词跨三处匹配（单号 / 收款人 / 昵称）—— 用**子查询**而非 JOIN：
         * JOIN 会让分页的 `getManyAndCount()` 行数被放大（一个用户多行时 count 失真），
         * 而且 SQLite 的绑定变量上限 999 也要求避免拼大 `IN` 列表（M3-9 已踩过）。
         */
        qb.andWhere(
          '(w.withdraw_no LIKE :kw OR w.receive_name LIKE :kw OR w.leader_id IN ' +
            '(SELECT l1.id FROM ab_team_leader l1 WHERE l1.real_name LIKE :kw) OR ' +
            'w.user_id IN (SELECT u1.id FROM ab_user u1 WHERE u1.nickname LIKE :kw))',
          { kw },
        );
      }
      return qb;
    };

    const [rows, total] = await build()
      .clone()
      // 待审批的最久一笔排最前 —— 运营这一页的动作是「清空队列」，不是「看最新的」
      .orderBy('w.status', 'ASC')
      .addOrderBy('w.id', 'ASC')
      .skip(skip)
      .take(pageSize)
      .getManyAndCount();

    const summary = await this.summaryOf(build);

    return {
      ...paginate(await this.decorate(rows), total, page, pageSize),
      tab,
      summary,
      statusOptions: Object.entries(WITHDRAW_STATUS_VIEW).map(([value, label]) => ({
        value,
        label,
      })),
      tabOptions: [
        { value: 'review', label: '待审批' },
        { value: 'payout', label: '待打款' },
        { value: 'done', label: '已终态' },
        { value: 'all', label: '全部' },
      ],
      actions: {
        /**
         * ⭐ **单一真相**：与 D46 系列四个端点的 `@Roles(...FUND_ACTION_ROLES)` 共用
         * `finance.constants.ts` 的同一常量 —— 结构上不可能出现
         * 「按钮亮着、点了 `10003`」或「按钮灰着、其实有权限」。
         */
        canAudit: (FUND_ACTION_ROLES as readonly string[]).includes(viewerRole),
      },
    };
  }

  /**
   * 汇总
   *
   * ⚠️ 两类量**刻意分开**（同 D38 的纪律）：
   *   · **在途量（时点量）** —— `pending` / `approved` / `frozenByWithdrawFen`
   *     取**全量**，**不随筛选变化**。「平台此刻因提现占用了用户多少钱」不该
   *     因为运营在搜索框里敲了个姓名就变小；三者在同一事务边界内快照，
   *     故 `frozenByWithdrawFen` 恰好是「提现占用的冻结额」，可与
   *     `ab_balance.frozen` 对比（后者还含 D39 的手工冻结，故只比较**增量**）。
   *   · **历史量** —— `paid` / `released` 取**同一过滤条件的全量**
   *     （不受分页影响，翻页时数字不跳，与 D34/D40 同一约定）。
   */
  private async summaryOf(build: () => SelectQueryBuilder<Withdraw>) {
    const scoped = await build().clone().orderBy('w.id', 'ASC').getMany();
    const all = await this.withdrawRepo.createQueryBuilder('w').getMany();

    const sumFen = (list: Withdraw[]) => list.reduce((s, w) => s + toFen(Number(w.amount)), 0);
    const pick = (list: Withdraw[], st: WithdrawStatus) => list.filter((w) => w.status === st);

    const inFlight = all.filter((w) =>
      WithdrawAdminService.OCCUPYING.includes(w.status as WithdrawStatus),
    );

    return {
      /** 快照时刻（运单侧出参带 `asOf` 是既有纪律：时点量必须能被复现） */
      asOf: new Date().toISOString(),
      /** ⭐ 全量 · 时点量（不随筛选变化） */
      pendingCount: pick(all, WithdrawStatus.PENDING).length,
      pendingAmountFen: sumFen(pick(all, WithdrawStatus.PENDING)),
      approvedCount: pick(all, WithdrawStatus.APPROVED).length,
      approvedAmountFen: sumFen(pick(all, WithdrawStatus.APPROVED)),
      payingCount: pick(all, WithdrawStatus.PAYING).length,
      payingAmountFen: sumFen(pick(all, WithdrawStatus.PAYING)),
      /** ⭐⭐ 提现占用的冻结额（= 待审批 + 已批准 + 打款中），可与 `ab_balance.frozen` 的增量互相验算 */
      frozenByWithdrawFen: sumFen(inFlight),
      /** 筛选后的历史量（不受分页影响） */
      paidCount: pick(scoped, WithdrawStatus.SUCCESS).length,
      paidAmountFen: sumFen(pick(scoped, WithdrawStatus.SUCCESS)),
      releasedCount: [
        ...pick(scoped, WithdrawStatus.REJECTED),
        ...pick(scoped, WithdrawStatus.FAILED),
      ].length,
      releasedAmountFen: sumFen([
        ...pick(scoped, WithdrawStatus.REJECTED),
        ...pick(scoped, WithdrawStatus.FAILED),
      ]),
      /** 本页命中数（与上面两类都不同：它是分页的 `total`） */
      scopedTotal: scoped.length,
    };
  }

  // ==========================================================================
  // D46 · 审批通过
  // ==========================================================================

  async approve(
    id: number,
    dto: AdminApproveWithdrawDto,
    operatorId: number,
    operatorName: string,
  ) {
    const row = await this.mustGet(id);
    this.assertStatus(row, [WithdrawStatus.PENDING], '批准');

    const batchNo = dto.payoutBatchNo?.trim() || payoutBatchNoOf();
    const before = toFen(Number(row.amount));

    await this.dataSource.transaction(async (m) => {
      const upd = await m
        .createQueryBuilder()
        .update(Withdraw)
        .set({
          status: WithdrawStatus.APPROVED,
          auditorId: operatorId,
          auditAt: new Date(),
          auditRemark: dto.remark ?? null,
          payoutBatchNo: batchNo,
        })
        // 乐观锁：`ab_withdraw.version` 防并发对同一单重复审批
        .where('id = :id AND status = :st', { id: row.id, st: WithdrawStatus.PENDING })
        .execute();
      if (!upd.affected) {
        throw new BizException(
          ErrorCode.WITHDRAW_STATUS_ILLEGAL,
          '该提现单刚被其他操作改动，请刷新后重试',
        );
      }
    });

    this.logger.log(
      `D46 批准提现单#${row.id}（${row.withdrawNo}·¥${money(before / 100)}）` +
        `→ 批次 ${batchNo}（审批人 ${operatorName}）`,
    );

    return {
      id: Number(row.id),
      withdrawNo: row.withdrawNo,
      status: WithdrawStatus.APPROVED,
      statusText: WITHDRAW_STATUS_VIEW[WithdrawStatus.APPROVED],
      amountFen: before,
      payoutBatchNo: batchNo,
      auditorId: operatorId,
      auditorName: operatorName,
      /** 静默校验用：批准**不动钱**（余额已在上一步冻结） */
      moneyMoved: false,
      nextStep: `提交灵活用工平台后回 D45 登记到账（批次 ${batchNo}）`,
    };
  }

  // ==========================================================================
  // D46a · 审批驳回（原路解冻）
  // ==========================================================================

  async reject(id: number, dto: AdminRejectWithdrawDto, operatorId: number, operatorName: string) {
    const row = await this.mustGet(id);
    this.assertStatus(row, [WithdrawStatus.PENDING], '驳回');

    const before = toFen(Number(row.amount));
    const after = await this.dataSource.transaction(async (m) => {
      const settled = await this.releaseFrozen(m, row, {
        type: 'withdraw_refund',
        remark: `提现驳回退回（${dto.reason}）`,
      });
      await m.update(
        Withdraw,
        { id: row.id },
        {
          status: WithdrawStatus.REJECTED,
          auditorId: operatorId,
          auditAt: new Date(),
          auditRemark: dto.reason,
        },
      );
      return settled;
    });

    this.logger.log(
      `D46a 驳回提现单#${row.id}（${row.withdrawNo}）→ 解冻 ¥${money(before / 100)}` +
        `（审批人 ${operatorName}：${dto.reason}）`,
    );

    // 通知放在事务之后（回滚了却已通知「被驳回」= 假消息）
    // ⚠️ 文案必须是 **≤5 个纯汉字**：模板关键词 `phrase3` 的类型是 `phrase`，
    //    微信硬上限 5 个汉字（超了投递报 47003，且只在**生产投递时**才失败，
    //    本地一切正常）。金额留给小程序提现页，通知只讲「结果」这一件事。
    await this.notifyResult(row, WithdrawStatus.REJECTED, '已驳回');

    return {
      id: Number(row.id),
      withdrawNo: row.withdrawNo,
      status: WithdrawStatus.REJECTED,
      statusText: WITHDRAW_STATUS_VIEW[WithdrawStatus.REJECTED],
      amountFen: before,
      reason: dto.reason,
      auditorId: operatorId,
      auditorName: operatorName,
      ...after,
      /** 给运营 / 客服看的一句话：用户的可用余额此刻回到多少 */
      moneyMoved: true,
      tips: `已退回团长可用余额 ¥${money(before / 100)}，他可在「提现记录」看到「已驳回」`,
    };
  }

  // ==========================================================================
  // D46b · 到账回执登记（一期人工通道的唯一收口）
  // ==========================================================================

  async markPaid(id: number, dto: AdminPaidWithdrawDto, operatorId: number, operatorName: string) {
    const row = await this.mustGet(id);
    this.assertStatus(row, [WithdrawStatus.APPROVED, WithdrawStatus.PAYING], '登记到账');

    const amountFen = toFen(Number(row.amount));

    /**
     * ⭐ 代扣个税与实付必须**自洽**。
     *
     * 规则：`申请金额 − 代扣 = 实付`。四个组合的处理见 DTO 注释；
     * 两者都传却不自洽 → `10001`（**不允许两处各记一套**：
     * 那必然产生「账上代扣 50、实付按另算」的双真相，事后无从判断哪个是真的）。
     */
    let taxFen: number;
    let actualFen: number;
    let taxSource: 'explicit' | 'derived' | 'assumed_zero';
    if (dto.taxWithheldFen === undefined && dto.actualFen === undefined) {
      taxFen = 0;
      actualFen = amountFen;
      taxSource = 'assumed_zero';
    } else if (dto.actualFen === undefined) {
      taxFen = dto.taxWithheldFen!;
      actualFen = amountFen - taxFen;
      taxSource = 'derived';
    } else if (dto.taxWithheldFen === undefined) {
      actualFen = dto.actualFen;
      taxFen = amountFen - actualFen;
      taxSource = 'derived';
    } else {
      taxFen = dto.taxWithheldFen;
      actualFen = dto.actualFen;
      taxSource = 'explicit';
      if (amountFen - taxFen !== actualFen) {
        throw new BizException(
          ErrorCode.PARAM_INVALID,
          `代扣与实付不自洽：申请 ¥${money(toYuan(amountFen))} − 代扣 ` +
            `¥${money(toYuan(taxFen))} ≠ 实付 ¥${money(toYuan(actualFen))}`,
          undefined,
          { field: 'actualFen', amountFen, taxWithheldFen: taxFen, actualFen },
        );
      }
    }
    if (taxFen < 0 || actualFen < 0) {
      throw new BizException(
        ErrorCode.PARAM_INVALID,
        '代扣与实付都不得为负（申请金额小于所填代扣时请先核对回执）',
        undefined,
        { field: 'taxWithheldFen', amountFen, taxWithheldFen: taxFen, actualFen },
      );
    }

    const paidAt = dto.paidAt ? new Date(dto.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime())) {
      throw new BizException(ErrorCode.PARAM_INVALID, 'paidAt 不是合法时间', undefined, {
        field: 'paidAt',
      });
    }

    const after = await this.dataSource.transaction(async (m) => {
      /**
       * 到账：`frozen −X` + `total_out +X`（**X = 申请金额，不是实付**，见文件头不变量 ②）。
       * ⚠️ 不写 `ab_balance_log`（见文件头「为什么到账不写余额流水」）。
       */
      const settled = await this.releaseFrozen(m, row, {
        direction: 'out',
        remark: `提现到账（实付 ¥${money(toYuan(actualFen))}）`,
      });
      await m.update(
        Withdraw,
        { id: row.id },
        {
          status: WithdrawStatus.SUCCESS,
          taxWithheldAmount: money(toYuan(taxFen)),
          actualAmount: money(toYuan(actualFen)),
          paidAt,
          payoutBatchNo: dto.payoutBatchNo?.trim() || row.payoutBatchNo || payoutBatchNoOf(),
          auditorId: row.auditorId ?? operatorId,
          /**
           * ⚠️ 2026-12-09：`dto.remark` 此前**被整段丢弃** —— 页面明写「建议填平台回执流水号，
           *    便于日后查账」，DTO 也收了，但 service 一个字都没写。表现为：运营填了、
           *    提示「已到账」、库里没有。事后拿回执号对账时无处可查。
           *    表上没有独立的 `payout_remark` 列，故追加在 `audit_remark` 尾部
           *    （保留审批备注，不覆盖 —— 覆盖会让「为什么批准」永久消失）。
           */
          auditRemark: mergeRemark(row.auditRemark, dto.remark, '到账备注'),
          failReason: null,
        },
      );
      return settled;
    });

    this.logger.log(
      `D46b 提现到账#${row.id}（${row.withdrawNo}）申请 ¥${money(toYuan(amountFen))} ` +
        `− 代扣 ¥${money(toYuan(taxFen))} = 实付 ¥${money(toYuan(actualFen))}（登记人 ${operatorName}）`,
    );

    /**
     * ⚠️ 报的是 **实付**（`actualFen`），不是申请金额：代扣个税后到账金额不同，
     *    发申请金额会让他对银行短信里的数字产生怀疑 —— 而这正是本条通知要消灭的怀疑。
     * ⚠️ 但 `phrase3` 只容得下 5 个汉字，报不了「¥实付金额」这种带币种符号与数字的值
     *    （`phrase` 类型要求纯汉字，塞 `¥49.80` 会 47003）。故本句只报「到账」事实，
     *    金额的权威展示点在提现页 —— 通知负责**让人知道该去看**，不负责承载账目。
     */
    await this.notifyResult(row, WithdrawStatus.SUCCESS, '已到账', paidAt);

    return {
      id: Number(row.id),
      withdrawNo: row.withdrawNo,
      status: WithdrawStatus.SUCCESS,
      statusText: WITHDRAW_STATUS_VIEW[WithdrawStatus.SUCCESS],
      amountFen,
      taxWithheldFen: taxFen,
      actualFen,
      /** ⭐ `assumed_zero` = 系统替你假设了「无代扣」—— 让人看得见这个假设 */
      taxSource,
      paidAt: toBjIso(paidAt),
      payoutBatchNo: dto.payoutBatchNo?.trim() || row.payoutBatchNo || null,
      auditorId: row.auditorId ?? operatorId,
      auditorName: operatorName,
      ...after,
      tips: `团长实收 ¥${money(toYuan(actualFen))}（平台代扣个税 ¥${money(toYuan(taxFen))} 代缴）`,
    };
  }

  // ==========================================================================
  // D46d · 发起转账（自动通道 · 微信「商家转账」）
  // ==========================================================================

  /**
   * 自动出款通道能力（后台据此决定**是否显示**「发起转账」按钮）
   *
   * ⭐ 有这一条，端上就不用去猜「配置里有没有开」：按钮显示条件与
   *    `initiateTransfer` 的门禁**同一个真源**（`PayoutService`），不会出现
   *    「按钮亮着、点了报未开通」或反之。
   */
  transferCapability() {
    return {
      channel: PayoutChannel.WECHAT_TRANSFER,
      enabled: this.payout.isReady,
      isMock: this.payout.isMock,
      maxFen: this.payout.maxFen,
      maxYuan: money(toYuan(this.payout.maxFen)),
      note: this.payout.isMock
        ? 'mock 通道：点击即成功，但**不会真实出款**（仅本地/联调用）'
        : '真实通道：发起后由微信回调收口，团长需在提现记录点收款（若为确认模式）',
    };
  }

  /**
   * 发起转账：`approved → paying → success`（或 `→ failed`）
   *
   * ## 与 D46b「登记到账」的分工
   *
   * `markPaid` 是**人工**通道的回执登记：钱已经由人打出去了，系统只是记账。
   * 本方法是**自动**通道：系统先把钱发出去，到账由微信回调收口。
   * 两者共用同一个 `markPaid`，因此三条资金不变量不需要写第二遍。
   *
   * ## 状态为什么先落到 `paying`
   *
   * `paying` 原本就是为「已提交通道、回执未回来」预留的中间态（见文件头状态机）。
   * ⭐ 关键差别：`paying` **仍然算「未完成提现」**（`WITHDRAW_FROZEN_STATUS` 含它），
   * 所以中间态不会让团长的「退出团长」守卫误放行；同时它又能让运营看出
   * 「这笔已经在路上了，别再点一次」。
   *
   * ## ⛔ 单号即幂等键
   *
   * `out_bill_no` 用 `withdrawNo`。同一张单被点两次、或回调丢了运营再点一次，
   * 微信侧看到的是**同一个单号**，不会产生第二笔转账。
   * 换成 `PB{yyyyMMdd}` 批次号就会在「同一天两笔 + 重试」时撞号 → 重复出款。
   */
  async initiateTransfer(id: number, operatorName: string) {
    const row = await this.mustGet(id);
    this.assertStatus(row, [WithdrawStatus.APPROVED, WithdrawStatus.PAYING], '发起转账');

    const amountFen = toFen(Number(row.amount));

    const leader = await this.leaderRepo.findOne({ where: { id: row.leaderId } });
    if (!leader) {
      throw new BizException(
        ErrorCode.WITHDRAW_NOT_FOUND,
        `提现单 ${row.withdrawNo} 找不到对应团长（leaderId=${row.leaderId}）`,
        undefined,
        { id },
      );
    }
    const user = await this.userRepo.findOne({ where: { id: leader.userId } });

    /**
     * ⭐ 免确认分支（2026-12-14）
     *
     * 团长开通过「自动到账」时，走 `transfer-bills/transfer`：
     * 钱直接进零钱，**不需要他再点「立即收款」**，也就没有 24 小时过期。
     * 没开通则完全保持原行为（返回 `package_info`，端上出现收款按钮）。
     *
     * ⛔ 两条分支的 `out_bill_no` 相同（提现单号），幂等语义不变：
     *    哪怕团长中途开了授权、同一张单重试，微信侧认的仍是同一张单。
     */
    const authorizationId = await this.payoutAuth.effectiveAuthorizationId(Number(row.leaderId));

    const result = authorizationId
      ? await this.payout.submitByAuthorization({
          outBillNo: row.withdrawNo,
          amountFen,
          remark: `ABox佣金提现 ${row.withdrawNo}`,
          authorizationId,
        })
      : await this.payout.submit({
          outBillNo: row.withdrawNo,
          openid: user?.openid ?? '',
          amountFen,
          remark: `ABox佣金提现 ${row.withdrawNo}`,
          userName: leader.realName,
        });

    /**
     * ⛔ 只有「明确失败 / 明确看不懂」才停手，且**一律不改状态**。
     *    改了状态就等于替微信做了它没做的结论；而钱可能已经受理（甚至已到账），
     *    此时解冻会让同一笔钱同时出现在「团长零钱」和「团长可用余额」里。
     */
    if (result.state === 'FAIL') {
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        `微信明确拒绝该笔转账（${row.withdrawNo}）：${this.failHint(result.raw)}。` +
          '提现单状态未变，可修正收款信息后重试',
        undefined,
        { field: 'state', state: result.state },
      );
    }
    if (result.state === 'UNKNOWN') {
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        `微信返回了无法识别的状态（${row.withdrawNo}）：请用「查询转账结果」确认后再操作`,
        undefined,
        { field: 'state', state: result.state },
      );
    }

    await this.withdrawRepo.update(
      { id: row.id },
      {
        status: WithdrawStatus.PAYING,
        payoutChannel: PayoutChannel.WECHAT_TRANSFER,
        payoutBatchNo: result.billNo ?? row.payoutBatchNo ?? null,
        /**
         * ⛔ 必须落库：`package_info` 只在发起响应里出现一次，
         *    团长要拿它在小程序里「确认收款」（24 小时内不点 ⇒ 单据自动撤销）。
         *    不存 ⇒ 后台显示已发起、团长零钱一分不进、平台资金一直锁着。
         */
        packageInfo: result.packageInfo ?? null,
      },
    );
    const billNo = result.billNo ?? null;

    this.logger.log(
      `D46d 发起转账#${row.id}（${row.withdrawNo}）¥${money(toYuan(amountFen))} ` +
        `state=${result.state} billNo=${billNo ?? '-'} ` +
        `模式=${authorizationId ? '免确认授权' : '用户确认'}（操作人 ${operatorName}）`,
    );

    // 微信偶尔会「发起即到账」（用户已授权自动收款）：那就直接收口，不必等回调
    if (result.state === 'SUCCESS') {
      return this.markPaid(
        row.id,
        {},
        0,
        authorizationId ? '微信转账（授权自动到账）' : '微信转账（实时到账）',
      );
    }

    return {
      id: Number(row.id),
      withdrawNo: row.withdrawNo,
      status: WithdrawStatus.PAYING,
      statusText: WITHDRAW_STATUS_VIEW[WithdrawStatus.PAYING],
      amountFen,
      state: result.state,
      billNo,
      payoutChannel: PayoutChannel.WECHAT_TRANSFER,
      /**
       * ⭐ 端上要拿它调 `wx.requestMerchantTransfer` 拉起收款页；没有这串，
       *    团长就不知道「钱在哪、点哪里领」。空值必须显式返回 null 而不是省略字段，
       *    否则端上 `undefined === undefined` 的分支会查出「一切正常」。
       */
      packageInfo: result.packageInfo ?? null,
      /**
       * 是否走「免确认授权」—— 运营据此判断「这笔不用催团长去点收款」。
       * 端上不用它：免确认的单不会下发 packageInfo，本来就不会出现收款按钮。
       */
      autoCollect: !!authorizationId,
      moneyMoved: false,
      tips:
        result.state === 'WAIT_USER_CONFIRM'
          ? '已发起转账，等待团长在「提现记录」点收款；到账后由微信回调自动收口'
          : '已发起转账，等待微信处理结果；到账后由微信回调自动收口',
    };
  }

  /**
   * 查询转账结果（运营在「不确定发没发出去」时唯一该点的按钮）
   *
   * ⛔ 微信原文要求：发起遇到错误码时**先查单**，明确为 `FAIL` 才允许换单重试。
   * 本方法就是那个「查」。查到 `SUCCESS` 会直接把单收口成 `success`。
   */
  async queryTransfer(id: number) {
    const row = await this.mustGet(id);
    const res = await this.payout.query(row.withdrawNo);

    if (!res.found) {
      return {
        id: Number(row.id),
        withdrawNo: row.withdrawNo,
        found: false,
        state: 'UNKNOWN' as const,
        status: row.status,
        tips: '微信侧查不到这笔转账单（可能从未送达）。可重新发起，单号相同不会重复出款',
      };
    }

    if (res.state === 'SUCCESS' && row.status !== WithdrawStatus.SUCCESS) {
      await this.markPaid(row.id, { payoutBatchNo: res.billNo }, 0, '微信转账查单补收口');
    } else if (
      (res.state === 'FAIL' || res.state === 'CANCELLED') &&
      (row.status === WithdrawStatus.APPROVED || row.status === WithdrawStatus.PAYING)
    ) {
      await this.markFailed(
        row.id,
        // ⚠️ 用 `||` 不用 `??`：微信可能给一个空串的 fail_reason，
        //     `??` 会把它当有效值留下，最终写进 `fail_reason` 的是一句话都没有的空值
        { failReason: res.failReason || '微信转账失败（查单确认）' },
        0,
      );
    }

    return {
      id: Number(row.id),
      withdrawNo: row.withdrawNo,
      found: true,
      state: res.state,
      billNo: res.billNo ?? null,
      failReason: res.failReason ?? null,
      // 收口后重新读，避免返回一个「已经变了」的旧状态
      status: (await this.mustGet(id)).status,
      tips:
        res.state === 'SUCCESS'
          ? '已到账，提现单已收口'
          : res.state === 'FAIL' || res.state === 'CANCELLED'
            ? '微信侧已失败，已原路解冻'
            : '仍在处理中，稍后再查',
    };
  }

  /**
   * 自动查单补齐「打款中」提现单（2026-12-17 · 每 30 分钟跑批调用）
   *
   * ## 为什么必须有（P0-1）
   *
   * 授权后转账接口**不接受 notify_url**（12-17 线上 400），到账结论只剩：
   * 同步响应 `state=SUCCESS`（直接收口）或回调 / 人工「查结果」。
   * 若同步只回过程态（`WAIT_USER_CONFIRM` / `TRANSFERING`）或回调丢失，单据停在
   * `PAYING`、`frozen` 不减 —— 没有定时查单就会**永远挂着**（单边账，且无人发现）。
   *
   * ## 三条纪律
   *   1. **只查单、绝不重发转账**：复用 `queryTransfer()` 同一执行口（微信原文：
   *      遇到错误码先查单、确认 FAIL 才允许换单）；`SUCCESS` → `markPaid`，
   *      `FAIL` / `CANCELLED` → `markFailed`，资金仍只走 `releaseFrozen()` 唯一收口。
   *   2. **只扫超龄的 `PAYING`**：`minAgeMinutes`（默认 5）内的新单不碰，避免与
   *      `initiateTransfer` 的同步收口抢跑。
   *   3. **逐笔隔离**：单笔查询异常只记 `errors` 并继续，不中断整批；查不到单
   *      （`found=false`）**保持 PAYING、不重发**，留给运营核对。
   */
  async reconcilePayingTransfers(opt?: { minAgeMinutes?: number; limit?: number }): Promise<{
    scanned: number;
    paid: number;
    failed: number;
    pending: number;
    missing: number;
    errors: number;
  }> {
    const minAgeMinutes = opt?.minAgeMinutes ?? 5;
    const limit = opt?.limit ?? 100;
    const cutoff = new Date(Date.now() - minAgeMinutes * 60_000);
    const rows = await this.withdrawRepo.find({
      where: {
        status: WithdrawStatus.PAYING,
        payoutChannel: PayoutChannel.WECHAT_TRANSFER,
        updatedAt: LessThanOrEqual(cutoff),
      },
      order: { id: 'ASC' },
      take: limit,
    });

    const outcome = { scanned: rows.length, paid: 0, failed: 0, pending: 0, missing: 0, errors: 0 };
    for (const row of rows) {
      try {
        const res = await this.queryTransfer(row.id);
        if (!res.found) {
          outcome.missing += 1;
          this.logger.warn(
            `自动查单：微信查不到提现单 ${row.withdrawNo}（保持 PAYING、不重发转账，需人工核对）`,
          );
        } else if (res.state === 'SUCCESS') {
          outcome.paid += 1;
        } else if (res.state === 'FAIL' || res.state === 'CANCELLED') {
          outcome.failed += 1;
        } else {
          outcome.pending += 1;
        }
      } catch (e) {
        outcome.errors += 1;
        this.logger.error(`自动查单失败 ${row.withdrawNo}：${(e as Error).message}`);
      }
    }
    return outcome;
  }

  /**
   * 微信转账结果回调（`/pay/transfer-notify`）
   *
   * ⛔ **一律回 `SUCCESS`**：回 `FAIL` 会让微信按退避策略重推最多 8 次，形成重推风暴。
   *    业务上的「失败」是**我们**的解冻动作，与「应答失败」是两件事。
   */
  async handleTransferNotify(
    headers: Record<string, unknown>,
    rawBody: string,
  ): Promise<{ code: string; message: string }> {
    let parsed;
    try {
      parsed = await this.payout.parseNotify(headers, rawBody);
    } catch (e) {
      this.logger.error(`转账回调验签/解析失败：${(e as Error).message}`);
      return { code: 'FAIL', message: '验签失败' };
    }

    if (!parsed.outBillNo) {
      this.logger.error('转账回调缺 out_bill_no，已忽略');
      return { code: 'SUCCESS', message: '成功' };
    }

    const row = await this.withdrawRepo.findOne({ where: { withdrawNo: parsed.outBillNo } });
    if (!row) {
      // 单号对不上（可能是历史单/别的环境的单）：记一条，别抛错让微信一直重推
      this.logger.error(`转账回调找不到提现单 outBillNo=${parsed.outBillNo}`);
      return { code: 'SUCCESS', message: '成功' };
    }

    const terminal: string[] = [
      WithdrawStatus.SUCCESS,
      WithdrawStatus.FAILED,
      WithdrawStatus.REJECTED,
    ];

    try {
      if (parsed.state === 'SUCCESS') {
        if (row.status === WithdrawStatus.SUCCESS) {
          return { code: 'SUCCESS', message: '成功' };
        }
        await this.markPaid(row.id, { payoutBatchNo: parsed.billNo }, 0, '微信转账回调');
      } else if (parsed.state === 'FAIL' || parsed.state === 'CANCELLED') {
        if (terminal.includes(row.status)) {
          return { code: 'SUCCESS', message: '成功' };
        }
        await this.markFailed(
          row.id,
          {
            failReason:
              parsed.failReason ||
              (parsed.state === 'CANCELLED' ? '团长超时未收款，转账已撤销' : '微信转账失败'),
          },
          0,
        );
      } else {
        // WAIT_USER_CONFIRM / TRANSFERING / CANCELING：只是过程态，不动账
        this.logger.log(`转账过程中态 outBillNo=${parsed.outBillNo} state=${parsed.state}`);
      }
    } catch (e) {
      // 收口失败交给查单兜底：回 FAIL 只会让微信重推，问题依旧
      this.logger.error(`转账回调收口失败 outBillNo=${parsed.outBillNo}：${(e as Error).message}`);
    }

    return { code: 'SUCCESS', message: '成功' };
  }

  /** 从微信原始响应里挖一句能给人看的话（失败时用） */
  private failHint(raw: unknown): string {
    const r = (raw ?? {}) as { code?: string; message?: string; fail_reason?: string };
    const parts = [r.fail_reason, r.message, r.code].filter(Boolean);
    return parts.length ? parts.join(' / ') : '未提供原因';
  }

  // ==========================================================================
  // D46c · 打款失败（原路解冻）
  // ==========================================================================

  async markFailed(id: number, dto: AdminFailWithdrawDto, operatorId: number) {
    const row = await this.mustGet(id);
    this.assertStatus(row, [WithdrawStatus.APPROVED, WithdrawStatus.PAYING], '登记打款失败');

    const amountFen = toFen(Number(row.amount));
    const after = await this.dataSource.transaction(async (m) => {
      const settled = await this.releaseFrozen(m, row, {
        type: 'withdraw_refund',
        remark: `打款失败退回（${dto.failReason}）`,
      });
      await m.update(
        Withdraw,
        { id: row.id },
        {
          status: WithdrawStatus.FAILED,
          failReason: dto.failReason,
          auditorId: row.auditorId ?? operatorId,
          /** 同 `markPaid`：追加而不覆盖，审批备注不能因为补一条登记备注就消失 */
          auditRemark: mergeRemark(row.auditRemark, dto.remark, '失败备注'),
          payoutBatchNo: dto.payoutBatchNo?.trim() || row.payoutBatchNo || payoutBatchNoOf(),
        },
      );
      return settled;
    });

    this.logger.warn(
      `D46c 提现打款失败#${row.id}（${row.withdrawNo}）→ 解冻 ¥${money(amountFen / 100)}：${dto.failReason}`,
    );

    // ⚠️ 与 `reject` 的措辞必须可区分：失败多为「收款信息有误」，
    //    他下一步是**改收款方式**再提，而不是直接重提一次。
    // ⚠️ 同驳回：`phrase3` 限 5 个纯汉字，带金额的写法必被微信 47003 拒掉。
    //    与「已驳回」措辞必须不同 —— 驳回可原样再提，打款失败的下一步是改收款方式。
    await this.notifyResult(row, WithdrawStatus.FAILED, '打款失败');

    return {
      id: Number(row.id),
      withdrawNo: row.withdrawNo,
      status: WithdrawStatus.FAILED,
      statusText: WITHDRAW_STATUS_VIEW[WithdrawStatus.FAILED],
      amountFen,
      failReason: dto.failReason,
      ...after,
      moneyMoved: true,
      tips: '已退回团长可用余额，他可在「提现记录」看到「打款失败」并重新申请',
    };
  }

  /**
   * 提现终态通知（驳回 / 到账 / 打款失败）
   *
   * ## 三条取舍
   *
   * 1. **`approve` 刻意不调用本方法**：审批通过只是中间态（钱还在路上），
   *    而一次性订阅**一次授权只有 1 条额度** —— 一笔提现发两条，团长要点两次「允许」。
   *    额度必须留给「钱到了」和「钱没到」这两个他必须知道的时刻。
   * 2. **绝不抛出**：审批已成功、钱已经动了，通知失败只能是「这次没通知到」。
   *    `MessageService.notify()` 本身承诺不抛，但模板表查询仍可能抛 DB 错，故再包一层。
   * 3. **幂等键带状态**：运营重复点「确认打款」不会让团长收到两条。
   */
  private async notifyResult(
    row: Withdraw,
    status: string,
    title: string,
    at: Date = now(),
  ): Promise<void> {
    const resultAt = bjMinuteText(at);
    try {
      const r = await this.message.notify({
        scene: 'withdraw_result',
        userId: Number(row.userId),
        page: NOTIFY_PAGES.leaderWithdraw,
        wxData: {
          /**
           * ⚠️ 不可再截 20 —— 那是 `thing` 类规则，本字段是 `phrase3`（`phrase` 类）。
           *    `phrase` 的上限是 **5 个汉字**，多截或少截都不是保护，真正的保护是
           *    调用方给的值本身就 ≤5 个汉字（见本方法上方三条终态文案）。
           */
          noticeTitle: { value: title },
          resultAt: { value: resultAt },
        },
        variables: { noticeTitle: title, resultAt },
        dedupeKey: `withdraw:${row.id}:${status}`,
      });
      if (r.delivered && !r.ok) {
        this.logger.warn(`提现结果通知未送达（单#${row.id}）：${r.errMsg}`);
      }
    } catch (e) {
      this.logger.warn(`提现结果通知异常（单#${row.id}，不影响审批结果）：${(e as Error).message}`);
    }
  }

  // ==========================================================================
  // 内部：解冻 / 校验 / 装饰
  // ==========================================================================

  /**
   * ⭐⭐ **唯一**的冻结释放口（驳回 / 到账 / 失败三路共用）
   *
   * 三路的差别只在 `direction`：
   *   · `'in'`（驳回 / 失败）—— 把钱**挪回可用余额**：`balance +X / frozen −X`，
   *     `total_in` / `total_out` **都不动**（钱没进出平台）。
   *   · `'out'`（到账）—— 钱**正式出平台**：`frozen −X / total_out +X`，
   *     可用余额不变；且**按申请金额 X 计入 `total_out`**（见文件头不变量 ②）。
   *
   * ⚠️ 三路各写一份的后果不是「重复代码」，而是**其中一路漏掉某个字段**：
   *    例如「到账忘了减 frozen」→ 该用户的冻结额永久虚高，
   *    而同一天其余提现看起来都正常 —— 只有他自己的「可提现余额」越用越少。
   *
   * ⚠️ **解冻前必须先校验 `frozen >= X`**（fail-closed `40015`）：
   *    若冻结额不足，说明存在**绕过冻结口径**的写点（有人直接从别处扣了 `frozen`），
   *    这是**账实不符信号** —— 继续往下走会让 `frozen` 变成负数、
   *    并在下一个用户那里表现为「冻结额凭空多了」。此时应停下查数据，而不是硬扣。
   */
  private async releaseFrozen(
    m: EntityManager,
    row: Withdraw,
    opt: { type?: string; direction?: 'in' | 'out'; remark: string },
  ): Promise<{
    balanceBeforeFen: number;
    frozenBeforeFen: number;
    balanceFen: number;
    frozenFen: number;
    totalInFen: number;
    totalOutFen: number;
  }> {
    const amountFen = toFen(Number(row.amount));
    const userId = Number(row.userId);

    const account = await m.findOne(Balance, { where: { userId } });
    if (!account) {
      throw new BizException(
        ErrorCode.BALANCE_FROZEN_NOT_ENOUGH,
        `用户 #${userId} 没有余额账户，无法释放提现冻结额（账实不符，请查数据）`,
        undefined,
        { userId, withdrawNo: row.withdrawNo, amountFen, hasAccount: false },
      );
    }

    const balanceFen = toFen(Number(account.balance));
    const frozenFen = toFen(Number(account.frozen));
    if (frozenFen < amountFen) {
      throw new BizException(
        ErrorCode.BALANCE_FROZEN_NOT_ENOUGH,
        `冻结余额 ¥${money(toYuan(frozenFen))} 不足以释放提现冻结 ¥${money(toYuan(amountFen))}` +
          `（账实不符，请查数据）`,
        undefined,
        { userId, withdrawNo: row.withdrawNo, amountFen, frozenFen, hasAccount: true },
      );
    }

    const isOut = opt.direction === 'out';
    const nextBalanceFen = isOut ? balanceFen : balanceFen + amountFen;
    const nextFrozenFen = frozenFen - amountFen;
    const nextTotalInFen = toFen(Number(account.totalIn));
    const nextTotalOutFen = isOut
      ? toFen(Number(account.totalOut)) + amountFen
      : toFen(Number(account.totalOut));

    /**
     * 乐观锁：`ab_balance.version`。与 L12 提现 / D39 调账同一处理 ——
     * 抢锁失败即 `10001`「请刷新后重试」，**不重试、不静默覆盖**。
     */
    const upd = await m
      .createQueryBuilder()
      .update(Balance)
      .set({
        balance: money(toYuan(nextBalanceFen)),
        frozen: money(toYuan(nextFrozenFen)),
        totalIn: money(toYuan(nextTotalInFen)),
        totalOut: money(toYuan(nextTotalOutFen)),
        version: () => 'version + 1',
      })
      .where('id = :id AND version = :v', { id: account.id, v: account.version })
      .execute();
    if (!upd.affected) {
      throw new BizException(
        ErrorCode.PARAM_INVALID,
        '该账户余额刚被其他操作改动，请刷新后重试',
        undefined,
        { field: 'id', userId },
      );
    }

    /**
     * 只有 `'in'`（把钱挪回可用余额）才写流水 —— 因为只有它改变了**可用余额**。
     * `'out'`（到账）见文件头「为什么到账不写余额流水」。
     */
    if (!isOut) {
      await m.save(
        m.create(BalanceLog, {
          userId,
          type: opt.type ?? 'withdraw_refund',
          direction: 1,
          amount: money(toYuan(amountFen)),
          balanceAfter: money(toYuan(nextBalanceFen)),
          relatedId: row.withdrawNo,
          remark: opt.remark.slice(0, 256),
          payoutChannel: row.payoutChannel,
          taxWithheldAmount: '0.00',
        }),
      );
    }

    return {
      balanceBeforeFen: balanceFen,
      frozenBeforeFen: frozenFen,
      balanceFen: nextBalanceFen,
      frozenFen: nextFrozenFen,
      totalInFen: nextTotalInFen,
      totalOutFen: nextTotalOutFen,
    };
  }

  /** 取单（不存在 → `40016`） */
  private async mustGet(id: number): Promise<Withdraw> {
    const row = await this.withdrawRepo.findOne({ where: { id: Number(id) } });
    if (!row) {
      throw new BizException(ErrorCode.WITHDRAW_NOT_FOUND, `提现单 #${id} 不存在`, undefined, {
        id,
      });
    }
    return row;
  }

  /**
   * 状态机守卫（fail-closed `40017`）
   *
   * ⚠️ 这里**不是**「顺手加个校验」：四个动作两两之间都可能被误操作
   *    （对已到账的单再点「批准」、对已驳回的单点「到账」），
   *    而每个误操作的后果都是**再动一次钱**。故一律显式返回
   *    「当前状态「已到账」不支持批准」这种**能直接照着排查**的话，
   *    而不是笼统的「操作失败」。
   */
  private assertStatus(row: Withdraw, allowed: WithdrawStatus[], action: string): void {
    const cur = row.status as WithdrawStatus;
    if (!allowed.includes(cur)) {
      throw new BizException(
        ErrorCode.WITHDRAW_STATUS_ILLEGAL,
        `当前状态「${WITHDRAW_STATUS_VIEW[cur] ?? cur}」不支持${action}（提现单 ${row.withdrawNo}）`,
        undefined,
        {
          id: Number(row.id),
          withdrawNo: row.withdrawNo,
          status: cur,
          allowed,
          action,
        },
      );
    }
  }

  /**
   * D3 定稿 T+1 · 预计到账时刻（**仅用于后台标红与端上展示，不参与任何业务判定**）
   *
   * ⚠️ **一期只能算出「承诺时点」，做不出自动到账** —— `markPaid` 是人工回填，
   *    全仓无第三方打款调用。要「审批后立即到账」必须先接 `FLEX_API`（二期）。
   *
   * 口径：审批通过（`auditAt`）后 **1 个工作日** 的 18:00 为承诺时点。
   *
   * ⚠️ 只按**周末**顺延 —— 法定节假日全仓无配置表，故法定假由运营人工兜底。
   *    要在系统里做精确承诺，需落库 `expected_arrival_at` + 节假日表（方案乙）。
   */
  private expectedArrivalOf(w: Withdraw, st: WithdrawStatus): Date | null {
    if (!w.auditAt) return null;
    // 已到账 / 已驳回 / 打款失败都谈不上「还等多久」
    if (st !== WithdrawStatus.APPROVED && st !== WithdrawStatus.PAYING) return null;

    let cur = todayBj(w.auditAt);
    let left = 1;
    while (left > 0) {
      cur = addDays(cur, 1);
      // 正午 UTC 取样 —— 任何服务器时区下都不会因日界偏移把星期几算错
      const dow = new Date(`${cur}T12:00:00Z`).getUTCDay();
      if (dow !== 0 && dow !== 6) left -= 1;
    }
    return bjDateTime(cur, 18);
  }

  /** 行装饰：一次补齐团长 / 用户 / 余额快照（避免前端 N+1） */
  private async decorate(rows: Withdraw[]): Promise<Record<string, unknown>[]> {
    if (!rows.length) return [];

    const leaderIds = [...new Set(rows.map((r) => Number(r.leaderId)))];
    const userIds = [...new Set(rows.map((r) => Number(r.userId)))];

    const [leaders, users, accounts, pendingRows] = await Promise.all([
      this.leaderRepo.find({ where: { id: In(leaderIds.concat([0])) } }),
      this.userRepo.find({ where: { id: In(userIds.concat([0])) } }),
      this.balanceRepo.find({ where: { userId: In(userIds.concat([0])) } }),
      /**
       * 「该团长还有多少佣金待入账」—— D45 页要回答「驳回后他是不是马上又能提」
       * （两段式下 `pending` 天天产生，见 M4-2）。用 `In` 列表安全：
       * 一页 ≤ 100 行 → 去重后的团长数 ≤ 100，远低于 SQLite 的 999 上限。
       */
      this.commissionRepo.find({
        /**
         * ⚠️ 只数 `type='normal'`：`reversal`（退款冲销）是**负额**行，
         *    若一起累加会把「待入账」算小甚至算成负数。两段式下
         *    `pending` 只可能是 `normal`（冲销发生在已入账之后），
         *    但显式写出来，将来若允许「未入账即冲销」也不会静默错账。
         */
        where: { teamLeaderId: In(leaderIds.concat([0])), status: 'pending', type: 'normal' },
      }),
    ]);

    const leaderMap = new Map(leaders.map((l) => [Number(l.id), l]));
    const userMap = new Map(users.map((u) => [Number(u.id), u]));
    const accountMap = new Map(accounts.map((a) => [Number(a.userId), a]));
    const pendingByLeader = new Map<number, number>();
    for (const c of pendingRows) {
      const lid = Number(c.teamLeaderId);
      pendingByLeader.set(lid, (pendingByLeader.get(lid) ?? 0) + toFen(Number(c.amount)));
    }

    return rows.map((w) => {
      const st = w.status as WithdrawStatus;
      const leader = leaderMap.get(Number(w.leaderId));
      const user = userMap.get(Number(w.userId));
      const account = accountMap.get(Number(w.userId));
      const amountFen = toFen(Number(w.amount));
      const taxFen = toFen(Number(w.taxWithheldAmount));
      const actualFen = toFen(Number(w.actualAmount));

      /**
       * ⭐ 每行动作可用性**唯一在服务端**（同 D9/D40 的做法）：
       *    端上照 `can*` 渲染按钮，不自己判状态 —— 否则「前端判断」与
       *    「后端守卫」两套口径必然漂移，且漂移的表现是按钮能点、点了报错。
       */
      const isPending = st === WithdrawStatus.PENDING;
      const isPayable = st === WithdrawStatus.APPROVED || st === WithdrawStatus.PAYING;

      /**
       * D3 定稿 T+1 可观测：`waitHours` 给运营看「压了多久」，`overdue` 供清单标红。
       *
       * ⚠️ 只给**已审批且未终态**的单子算 —— `pending`（还没审）不算「压着」，
       *    那是运营自己的审批节奏，标红只会制造噪音（与 C5「平了就不写日志」同一取舍）。
       */
      const expectedAt = this.expectedArrivalOf(w, st);
      const waitHours =
        expectedAt && w.auditAt
          ? Math.round(((now().getTime() - w.auditAt.getTime()) / 3600000) * 10) / 10
          : null;
      const overdue = !!expectedAt && now().getTime() > expectedAt.getTime();

      return {
        id: Number(w.id),
        withdrawNo: w.withdrawNo,

        amountFen,
        taxWithheldFen: taxFen,
        actualFen,
        /**
         * 一期（人工通道）里 `actual` 在到账登记前始终等于申请金额
         * （`apply()` 就是这么写的），若页面上把「实付」直接当结论展示，
         * 运营会以为个税为 0。故**只在已到账时**把实付视为已知，否则标 `null`。
         */
        actualKnown: st === WithdrawStatus.SUCCESS,
        taxKnown: st === WithdrawStatus.SUCCESS,

        status: st,
        statusText: WITHDRAW_STATUS_VIEW[st] ?? st,
        payoutChannel: w.payoutChannel,
        /**
         * 通道文案由服务端给（与订单状态文案同一纪律：**端上不自造**）。
         * ⚠️ 取不到时**回落原值**而不是给个「未知」——历史流水里可能存着
         *    `WECHAT_TRANSFER` 之外的脏值，直接露出原串才便于排查。
         */
        payoutChannelText:
          PAYOUT_CHANNEL_META[w.payoutChannel as PayoutChannel]?.label ?? w.payoutChannel,
        payoutBatchNo: w.payoutBatchNo ?? null,

        receiveType: w.receiveType,
        receiveTypeText: RECEIVE_TYPE_VIEW[w.receiveType as ReceiveType] ?? w.receiveType,
        /**
         * 历史银行卡/支付宝单：**2026-12-09 起库里存全号**（此前是「申请时脱敏后落库」，
         * 导致出款清单里没有可用的完整账号）。展示层一律脱敏；
         * 修复前的历史单存的是脱敏值，`maskAccount` 对它幂等，表现一致。
         *
         * 微信零钱单（2026-12-10 起）：`receive_account` 是 openid，
         * 运营不需要它（转账由后端发起、用的是单子上的值）⇒ 出参给空串。
         */
        receiveAccount:
          w.receiveType === ReceiveType.WECHAT ? '' : (maskAccount(w.receiveAccount) ?? ''),
        receiveName: w.receiveName,

        user: {
          id: Number(w.userId),
          nickname: user?.nickname ?? null,
          /** 后台列表**同样脱敏** —— 全号属于受审计的导出通道（同 D40） */
          phoneMasked: maskPhone(user?.phone ?? null),
        },
        leader: leader
          ? {
              id: Number(leader.id),
              realName: leader.realName ?? null,
              level: leader.level,
              levelText: levelLabel(leader.level),
              /** 该团长此刻的资产快照 —— 驳回前用它印证「确实冻结着这笔钱」 */
              balanceFen: toFen(Number(account?.balance ?? 0)),
              frozenFen: toFen(Number(account?.frozen ?? 0)),
              pendingCommissionFen: pendingByLeader.get(Number(leader.id)) ?? 0,
            }
          : null,

        auditorId: w.auditorId ?? null,
        auditAt: w.auditAt ? toBjIso(w.auditAt) : null,
        /** D3 T+1：等待时长（小时，1 位小数）· 未审批 / 已终态为 null */
        waitHours,
        /** D3 T+1：承诺到账时刻（审批通过 + 1 个工作日 18:00，周末顺延）· 端上只展示不判定 */
        expectedArrivalAt: expectedAt ? toBjIso(expectedAt) : null,
        /** D3 T+1：已超承诺时点 ⇒ 后台清单标红。**这是唯一该驱动 UI 的布尔位** */
        overdue,
        auditRemark: w.auditRemark ?? null,
        failReason: w.failReason ?? null,
        paidAt: w.paidAt ? toBjIso(w.paidAt) : null,
        createdAt: toBjIso(w.createdAt),

        canApprove: isPending,
        canReject: isPending,
        canMarkPaid: isPayable,
        canMarkFailed: isPayable,
        blockReason:
          isPending || isPayable
            ? null
            : `当前状态「${WITHDRAW_STATUS_VIEW[st] ?? st}」已终态，无需处理`,
      };
    });
  }
}

/**
 * 把「本次登记的备注」追加到既有审批备注之后（**不覆盖**）
 *
 * 为什么必须有它：`audit_remark` 是「为什么批准 / 为什么驳回」的唯一落点，
 * 而到账 / 失败登记还要往里塞回执信息。写成 `dto.remark ?? row.auditRemark`
 * 会让「补一条回执号」把审批理由整段冲掉 —— 审计时只能看到回执，看不到理由。
 *
 * 列宽 `varchar(256)`：按字符截断。超长时优先保住**新备注**
 * （它承载的是可执行的对账线索），旧备注被截尾。
 */
function mergeRemark(
  prev: string | null | undefined,
  note: string | null | undefined,
  label: string,
): string | null {
  const base = (prev ?? '').trim();
  const extra = (note ?? '').trim();
  if (!extra) return base || null;
  const merged = base ? `${base}｜${label}：${extra}` : `${label}：${extra}`;
  return merged.slice(0, 256);
}

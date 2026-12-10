import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, DataSource, EntityManager, FindOptionsWhere, In, Repository } from 'typeorm';

import {
  LEADER_LEVEL_META,
  LeaderLevel,
  PayoutChannel,
  WITHDRAW_FROZEN_STATUS,
} from '@abox/shared-types';

import { ErrorCode } from '../../common/constants/error-code';
import { BALANCE_LOG_TYPE_LABEL } from '../../common/constants/balance-log';
import { BizException } from '../../common/exceptions/biz.exception';
import { BizConfigService } from '../../common/services/biz-config.service';
import { LeaderMoneyService } from '../../common/services/leader-money.service';
import { UserPayeeService } from '../../common/services/user-payee.service';
import { QueueService } from '../../common/queue/queue.service';
import { monthRangeOf, todayBj } from '../../common/utils/time';
import {
  isLeaderActive,
  isOrderAttributedTo,
  isSelfPurchase,
  selfUnlockProbeWhere,
} from '../../common/utils/leader-scope';
import { isLeaderActiveAt, loadLeaderStatusTimeline } from '../../common/utils/leader-status-log';
import { money, round2 } from '../../common/utils/money';
import { normalizePage, paginate } from '../../common/utils/response';
import { Balance, BalanceLog, Commission } from '../../database/entities/finance.entity';
import { TeamLeader } from '../../database/entities/leader.entity';
import { Order } from '../../database/entities/order.entity';
import { Withdraw } from '../../database/entities/withdraw.entity';
import { SettleOrdersPayload } from '../../queues/queue-payloads';
import { MessageService } from '../message/message.service';
import { NOTIFY_PAGES } from '../admin/template/message-template.specs';
import {
  AdminCommissionsQueryDto,
  AdminSettleCommissionsDto,
  BalanceLogQueryDto,
  LeaderCommissionQueryDto,
} from './dto/finance.dto';

/**
 * 佣金与余额服务（M2 · 2.6）
 *
 * 落点：`modules/finance`（《开发里程碑计划 v1.0》2.6 · 接口 L10 / L11）
 *
 * **余额真源口径（2026-09-15 定 · 2026-09-17 M4-4 收紧）**：
 *   · 可用 / 冻结余额的唯一真源 = `ab_balance`（`user_id` 维度）；
 *     用户与团长共用同一小程序身份，佣金入账与下单抵扣是同一条余额链路 ——
 *     团长佣金既可提现，也可直接抵餐费。
 *   · `ab_team_leader.total_commission` 是**事实累计**（入账时由
 *     `creditCommissions()` 累加，是活的），与余额不是一回事。
 *   · ⚠️ `ab_team_leader.withdrawn_amount` / `pending_amount` / `balance` 三列
 *     **从种子之后就没有任何写点**（M4-4 盘出并停用 · 《缺陷与陷阱》#69）——
 *     它们曾被当作「团长维度统计快照」下发，实际展示的是种子里写死的数字。
 *     ⭐ 现已全部改为**派生**，读取口收敛到 `LeaderMoneyService`
 *     （`ab_balance` / `ab_commission` / `ab_withdraw` 三表），列保留但不再读写。
 *     本注释此前写「是团长维度统计快照」，属**文案承诺了一件代码没做的事**。
 *
 * 计佣基数口径（M2 风险项）：**按实发份数**（`completed` 订单份数，剔除已退款），
 *   非下单份数 —— 见《订单状态机》§4 与 `auto-confirm.task`。
 */
/**
 * 入账段的最小单元：一笔佣金「该进多少钱、进谁的账」。
 *
 * `rate` / `level` 是**佣金行的快照**（可选）—— 补结算必须用它而不是团长当前值，
 * 否则流水文案会与实际金额对不上（见 `creditCommissions` 内注释）。
 */
export interface CommissionCredit {
  orderNo: string;
  /** 金额（元 · 正数） */
  amount: number;
  quantity: number;
  rate?: number;
  level?: string;
  /** 自定义流水文案；缺省由 `creditCommissions` 按等级/费率生成 */
  remark?: string;
  /** 提现/发放渠道（取佣金行自己的 `payout_channel`；缺省 `FLEX_MANUAL` 灵活用工） */
  channel?: string;
}

/**
 * `accrueForOrders` 的出参（计佣段的完整结论）
 *
 * ⚠️ **四个跳过/计入口径分开计数，不许合并**：它们的处置完全不同，
 *    合并之后运维看到「跳过了 3 单」根本不知道该找谁。
 */
export interface AccrueForOrdersResult {
  /** 本次**写出佣金行**的单数（含自购返点行） */
  count: number;
  /**
   * 本次**写出佣金行的份数**（含自购返点份数）—— 钱的基数。
   * ⚠️ 与 `total_orders`（事实）不同源，见方法内 ⑥ 的注释。
   */
  quantity: number;
  /** 本次**计佣金额**（分，非到账） */
  amountFen: number;
  orderNos: string[];
  /** 因「团长自购且未解锁返点」被跳过计佣的单数（钱不记，订单照常收口） */
  selfSkipped: number;
  /**
   * 因「订单不归属本团长」被跳过计佣的单数 —— ⚠️ **只统计他人单**。
   *
   * **孤儿单**（`team_leader_id IS NULL`）与**跨团长脏数据**都落这里。
   * 自购单走不到这里：它们在 `selfBuy` 分支里就判完了（归属判据对它们无意义）。
   */
  unattributedSkipped: number;
  /**
   * ⭐ 因「**自购单** + 团长**当下**已停职」被跳过计佣的单数（2026-12-03 二次修正）
   *
   * ⚠️ 名字里的 `Self` 是重点：**它只数自购单**。他人单走下面的
   * `inactiveOtherSkipped`（两件事的处置不同，见该字段注释）。
   *
   * ⚠️ **判据是「当下」（`isLeaderActive(leader.status)`），刻意与 `inactiveOtherSkipped`
   *    的「那一刻」不同**：自购闸门挡的是「停职者用自己账号给自己刷 8~12% 返点」，
   *    改按那一刻判 ⇒ 停职前下的自购单停职后照样拿返点 ⇒ **闸门作废**。
   *    方向相反是刻意的：**自购看今天配不配，他人单看那天在不在岗。**
   *
   * 与另外两个跳过原因**必须分开**：停职是「人已经不在岗」，要查人事流程；
   * 自购未解锁是「规矩如此」，无需动作；未归属是「归属缺失」，要查这单为什么没有团长。
   * 三种混在一起，运营只能看到一堆数字。
   */
  inactiveSelfSkipped: number;
  /**
   * ⭐ 因「**他人单**在**确认收口时刻**团长已停职」被跳过计佣的单数（2026-12-03 新增）
   *
   * ⚠️ **与 `inactiveSelfSkipped` 刻意分开，不许合并**：
   *   · 自购被拦 = 规矩如此，运营**无需动作**；
   *   · 他人单被拦 = **停职之后还有人把他的归属单收口了**（或跑批补收口了存量单），
   *     要去查「这单为什么在停职后还产生交付」——是排期没清、还是补确认批处理扫到了旧单。
   * 合成一个数，这两种处置就分不开，等于把一条业务线索吃掉。
   *
   * ⚠️ 口径分界（本批的核心变更）：**「他人单一律不看团长状态」已废止**。
   * 旧口径（2026-12-03 上一批）认为「停职后不可能产生新归属单」，故他人单不看状态；
   * 用户拍板改为按**收口时刻**卡之后，这句话只对「新下的单」成立，
   * 对「停职前接、停职后收口」的单**不成立** —— 那种单正该被这道闸门拦住。
   *
   * ⚠️ **只有「明确停职」才进这里**（判据 `=== false`）；`null`（无留痕）不进来，
   *    它走 `noStatusLogPassed`（放行）。
   */
  inactiveOtherSkipped: number;
  /**
   * 他人单里「收口时刻**无任何状态留痕**」⇒ **按旧口径放行**的单数（2026-12-03 二次修正）
   *
   * ⛔ 语义是**放行**，不是跳过：这些单的佣金已经照发。把它读成「拦了 N 单」会得出
   *    与实际相反的对账结论。之所以要单独计一个数：它衡量的是**状态写点覆盖得够不够**
   *    （>0 且单子是本批上线后产生的，就说明有写点漏了留痕，需要补），
   *    与「业务上有人违规派单」是两件完全不同的事。
   */
  noStatusLogPassed: number;
  /** ⭐ 本次**自购返点**计佣成功的单数（`ab_commission.source = 'self_unlocked'`） */
  selfAccrued: number;
}

/** D35 出参：按团长拆分的入账明细（运营最关心「谁到账了多少」） */
export interface CommissionSettleLeaderView {
  leaderId: number;
  leaderName: string;
  level: string;
  settled: number;
  amountFen: number;
  quantity: number;
}

/** D35 出参 */
export interface CommissionSettleView {
  /** 限定的出餐日（null = 全部待入账） */
  date: string | null;
  /** 扫描到的 `pending` 佣金条数 */
  scanned: number;
  /** 实际入账条数 */
  settled: number;
  /** 跳过条数（并发已入账 / 团长档案不存在） */
  skipped: number;
  amountFen: number;
  quantity: number;
  leaders: CommissionSettleLeaderView[];
  /**
   * 已入队「佣金入账通知」的团长数（M4-3）
   *
   * ⭐ 为什么要在出参里给这个数：入队失败**不会**让入账失败（这是队列的本分），
   *    于是它就成了一个「不出现在任何地方就没人知道」的静默失败。
   *    给出来之后：`notifyQueued < leaders.length` 直接说明「有人入账了但通知没发出去」，
   *    e2e 也能断言，运维照 `ab_operation_log`（`module=queue`）查详情。
   */
  notifyQueued: number;
  /** 跳过的**原因**（不静默丢弃：运营必须能看见「为什么没结」） */
  skippedReasons: string[];
  /** ⚠️ 口径说明（一期 `pending` 常态为 0 的原因 —— 必须下发给端上） */
  note: string;
}

/**
 * D35 的口径说明（**必须下发**）
 *
 * ⭐ **2026-09-17 · M4-2 定稿：佣金改为两段式** —— 本文案随之重写。
 *
 * 旧版写的是「一期佣金即时入账，故 `pending` 常态为 0 条」；两段式上线后
 * **`pending` 是每天都会出现的正常中间态**，若继续沿用旧文案，运营看到
 * 「待入账 N 条」会以为出了故障，反而去查一批正常数据。
 *
 * ⚠️ 两段式的**业务理由**（不是技术偏好）：自营口径下用户退款**不冲减**供应商
 *   采购款（钱照付，《自营结算口径定义》§5.1）。若佣金在确认当时就入账并被提走，
 *   一单退款就变成平台**双亏** —— 货钱付了、佣金也追不回。隔夜入账（T 日 14:00
 *   确认 → T+1 02:00 入账，约 12 小时）为退款留出一段冷静期。
 */
export const COMMISSION_SETTLE_NOTE =
  '佣金入账 = 把 `ab_commission.status=pending` 的行置为 settled 并计入团长余额。' +
  '⭐ **佣金两段式**：计佣（确认收货时写 pending）与入账（T+1 02:00 跑批进余额）' +
  '分两个时点，故「待入账 N 条」是**每天的常态**，不是故障、也不是「钱没结」。' +
  '本端点既是 `commission-settle.task`（T+1 02:00）的**同一执行口**，' +
  '也用于漏跑批后的手动补跑（传 `date` 限定出餐日；不传 = 全量待入账）。';

@Injectable()
export class CommissionService {
  private readonly logger = new Logger(CommissionService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Commission) private readonly commissionRepo: Repository<Commission>,
    @InjectRepository(Balance) private readonly balanceRepo: Repository<Balance>,
    @InjectRepository(BalanceLog) private readonly balanceLogRepo: Repository<BalanceLog>,
    @InjectRepository(Withdraw) private readonly withdrawRepo: Repository<Withdraw>,
    // M4-3：入账通知要用 `leader → userId` 找收件人（团长表已在 FinanceModule forFeature）
    @InjectRepository(TeamLeader) private readonly teamLeaderRepo: Repository<TeamLeader>,
    private readonly bizConfig: BizConfigService,
    // M4-3：入账后「通知团长」的任务入队口（消费者 `queues/settle-orders.consumer.ts`）
    private readonly queue: QueueService,
    private readonly message: MessageService,
    // M4-4：余额 / 冻结 / 待入账佣金 / 累计已提现的**唯一真源**读取口（#69）
    private readonly leaderMoney: LeaderMoneyService,
    /** F-10：写余额前判「收款人身份状态」（全仓唯一实现 `canReceiveMoney`） */
    private readonly payee: UserPayeeService,
  ) {}

  /**
   * L19 · 余额流水（P17 余额流水的服务端支撑）
   *
   * `ab_balance_log` 是「佣金入账 / 下单抵扣 / 提现冻结 / 退款回退」的**发生额账本**，
   * 与 `ab_balance`（余额快照）同源：每笔写入都在同一事务内留下 `balanceAfter` 落痕，
   * 故本接口与 L11 的 `balanceFen` 可相互验算。
   *
   * 口径：`direction = 1` 收入 / `-1` 支出；**`amountFen` 恒为正数**，方向看 `direction`
   *      （与 L10 佣金明细的「冲销存负数」不同，注意区分）。
   */
  async listBalanceLogs(leader: TeamLeader, q: BalanceLogQueryDto) {
    /**
     * ⭐ M5-10：实现体已提取到 `LeaderMoneyService.logsOf(userId, q)` ——
     * 用户侧 U14（P9 账户余额明细）与团长侧 L19（P17）读的是**同一条余额链路**，
     * 两份实现必然在「全量汇总不受分页影响」这类约定上悄悄分叉。
     * 本方法只剩「把 leader 映射成 userId」这一个职责。
     */
    return this.leaderMoney.logsOf(Number(leader.userId), q);
  }

  /**
   * L10 · 佣金明细
   *
   * `range=day` 取 `date` 当天；`range=month` 取 `date` 所在自然月；缺省今日 + day。
   * 汇总（`summary`）按**全量**统计，不受分页影响。
   */
  async listCommissions(leader: TeamLeader, q: LeaderCommissionQueryDto) {
    const range: 'day' | 'month' = q.range === 'month' ? 'month' : 'day';
    const base = q.date?.trim() || todayBj();
    const { from, to } = monthOrDayRange(base, range);

    const where = { teamLeaderId: Number(leader.id), mealDate: Between(from, to) };
    const { page, pageSize, skip } = normalizePage(q);

    const [rows, total] = await this.commissionRepo.findAndCount({
      where,
      order: { mealDate: 'DESC', id: 'DESC' },
      skip,
      take: pageSize,
    });
    const all = await this.commissionRepo.find({ where });

    let earned = 0;
    let reversed = 0;
    let quantity = 0;
    for (const c of all) {
      const amt = Number(c.amount);
      if (c.type === 'reversal') {
        reversed += amt; // 库中已存负值
      } else {
        earned += amt;
        quantity += Number(c.quantity || 0);
      }
    }

    return {
      summary: {
        range,
        startDate: from,
        endDate: to,
        earnedFen: Math.round(earned * 100),
        reversedFen: Math.round(reversed * 100),
        netFen: Math.round((earned + reversed) * 100),
        /** 计入份数（实发，不含冲销） */
        quantity,
        level: leader.level,
        levelLabel: levelLabel(leader.level),
        rate: Number(leader.commissionRate),
      },
      ...paginate(
        rows.map((c) => ({
          id: Number(c.id),
          orderNo: c.orderNo,
          mealDate: c.mealDate,
          leaderLevel: c.leaderLevel,
          rate: Number(c.rate),
          baseAmountFen: Math.round(Number(c.baseAmount) * 100),
          quantity: Number(c.quantity),
          amountFen: Math.round(Number(c.amount) * 100),
          type: c.type,
          status: c.status,
          /** 代扣个税（C11，团长到手 = 佣金 − 税） */
          taxWithheldFen: Math.round(Number(c.taxWithheldAmount || 0) * 100),
          settledAt: c.settledAt ?? null,
          createdAt: c.createdAt,
        })),
        total,
        page,
        pageSize,
      ),
    };
  }

  /**
   * D34 · 佣金结算明细（**跨团长** · 后台 P34 · M35-02）
   *
   * 与 L10（团长自查明细）的区别：
   *   · L10 是**团长维度**（只看自己、按 range=day/month 汇总）
   *   · D34 是**平台维度**（全部团长、按单个出餐日一张表），并附**按等级拆分**，
   *     因为财务核对时问的是「今天首席/金牌各发了多少佣金」
   *
   * `summary` 一律取**同一过滤条件的全量**（不受分页影响），与 D8 / D40 / D36 同一约定 ——
   * 分页里的合计数是「本页合计」，运营会拿它对账。
   *
   * ⚠️ 手机号一律**脱敏**（团长档案里存的本身就是脱敏号，此处不额外开后门）。
   */
  async listCommissionsForAdmin(q: AdminCommissionsQueryDto) {
    const date = q.date?.trim() || todayBj();
    const kw = q.keyword?.trim();

    const base = this.commissionRepo.createQueryBuilder('c').where('c.mealDate = :date', { date });
    if (q.leaderId) base.andWhere('c.teamLeaderId = :lid', { lid: q.leaderId });
    if (q.status) base.andWhere('c.status = :st', { st: q.status });
    if (q.type) base.andWhere('c.type = :tp', { tp: q.type });
    if (kw) {
      // 关键词命中「订单号」或「团长姓名」——团长姓名要回到 ab_team_leader 查，
      // 故用**子查询**而非拼 id 列表（`ab_commission` 不存团长姓名，这是刻意的：
      // 姓名会改、佣金行不该跟着改）。
      base.andWhere(
        '(c.orderNo LIKE :kw OR c.teamLeaderId IN ' +
          '(SELECT t.id FROM ab_team_leader t WHERE t.real_name LIKE :kw))',
        { kw: `%${kw}%` },
      );
    }

    const { page, pageSize, skip } = normalizePage(q);
    const [rows, total] = await base
      .clone()
      .orderBy('c.id', 'DESC')
      .skip(skip)
      .take(pageSize)
      .getManyAndCount();

    // 汇总 = 全量（不受分页影响）
    const all = await base.clone().getMany();

    let earnedFen = 0;
    let reversedFen = 0;
    let settledFen = 0;
    let pendingFen = 0;
    let cancelledFen = 0;
    let quantity = 0;
    const levelMap = new Map<string, { count: number; amountFen: number; quantity: number }>();
    for (const c of all) {
      const amt = amountFenOf(c.amount);
      if (c.type === 'reversal') {
        reversedFen += amt; // 库中存负值
      } else {
        earnedFen += amt;
        quantity += Number(c.quantity || 0);
      }
      if (c.status === 'settled') settledFen += amt;
      else if (c.status === 'pending') pendingFen += amt;
      else cancelledFen += amt;

      const lv = levelMap.get(c.leaderLevel) ?? { count: 0, amountFen: 0, quantity: 0 };
      lv.count += 1;
      lv.amountFen += amt;
      if (c.type !== 'reversal') lv.quantity += Number(c.quantity || 0);
      levelMap.set(c.leaderLevel, lv);
    }

    // 团长信息批量补齐（一页 ≤ 100 条 → IN 参数安全）
    const leaderIds = [...new Set(rows.map((r) => Number(r.teamLeaderId)))];
    const leaders = leaderIds.length
      ? await this.dataSource
          .getRepository(TeamLeader)
          .createQueryBuilder('t')
          .select(['t.id', 't.realName', 't.phone', 't.level'])
          .where('t.id IN (:...ids)', { ids: leaderIds })
          .getMany()
      : [];
    const leaderMap = new Map(leaders.map((l) => [Number(l.id), l]));

    return {
      date,
      summary: {
        count: all.length,
        quantity,
        earnedFen,
        reversedFen,
        /** 净额 = 正项 + 冲销（冲销为负） */
        netFen: earnedFen + reversedFen,
        settledFen,
        pendingFen,
        cancelledFen,
        byLevel: [...levelMap.entries()]
          .map(([level, v]) => ({
            level,
            levelText: levelLabel(level),
            count: v.count,
            quantity: v.quantity,
            amountFen: v.amountFen,
          }))
          .sort((a, b) => b.amountFen - a.amountFen),
      },
      ...paginate(
        rows.map((c) => {
          const leader = leaderMap.get(Number(c.teamLeaderId));
          return {
            id: Number(c.id),
            orderNo: c.orderNo,
            mealDate: c.mealDate,
            leaderId: Number(c.teamLeaderId),
            /** 团长姓名（档案缺失时回落空串 —— 不编造） */
            leaderName: leader?.realName ?? '',
            /** 与团长档案同源；档案里存的本身就是脱敏号 */
            phoneMasked: leader?.phone ?? '',
            leaderLevel: c.leaderLevel,
            leaderLevelText: levelLabel(c.leaderLevel),
            /** 结算时的费率快照（C2）—— 不是团长当前费率 */
            rate: Number(c.rate),
            baseAmountFen: amountFenOf(c.baseAmount),
            quantity: Number(c.quantity),
            amountFen: amountFenOf(c.amount),
            type: c.type,
            typeText: COMMISSION_TYPE_LABEL[c.type] ?? c.type,
            status: c.status,
            statusText: COMMISSION_STATUS_LABEL[c.status] ?? c.status,
            settledAt: c.settledAt ?? null,
            createdAt: c.createdAt,
          };
        }),
        total,
        page,
        pageSize,
      ),
    };
  }

  /**
   * L11 · 团长余额（提现 / 消费前的可用额）
   *
   * 出参同时给出佣金视角，便于工作台与提现页共用同一份口径。
   */
  async getBalance(leader: TeamLeader) {
    const minWithdrawYuan = await this.bizConfig.minWithdraw();

    /**
     * ⭐ M4-4：五项金额全部走 `LeaderMoneyService`（**唯一真源**）。
     *
     * 改动前本方法有三处各自的毛病，且都不报错：
     *   ① `withdrawnFen` 取 `ab_team_leader.withdrawn_amount` —— 该列**从未被写过**，
     *      提现页「累计已提现」永远是种子值 / 0（#69）；
     *   ② `pendingCommission` 只按 `status='pending'` 过滤、**没排除 `type='reversal'`**
     *      （负额冲销行）→ 一旦出现「已入账后冲销」的行，待入账佣金会被算小
     *      （与 M4-2 修掉的 `monthOrdersOf` 双计是同一族缺陷：漏一个过滤条件，
     *      数字就悄悄错，且没有任何断言会红）；
     *   ③ `inFlightCount` 只数 `status='pending'`，而**紧接着的注释写着**
     *      「待审批 / 已批准 / 打款中」——**文案承诺三个状态、代码只数一个**
     *      （同 M4-1 的 `isRealDate` 文案与代码不一致）。后果：运营一批准，
     *      这数字立刻掉到 0，团长以为「没有处理中的提现」，而那笔钱仍在冻结中。
     */
    const snapshot = await this.leaderMoney.snapshotOf([
      { id: Number(leader.id), userId: Number(leader.userId) },
    ]);
    const snap = snapshot.get(Number(leader.id))!;
    const minFen = Math.round(minWithdrawYuan * 100);

    // 占用（冻结）中的提现单 —— 用 `WITHDRAW_FROZEN_STATUS`（shared-types 单一真相），
    // 不手写状态列表，否则「批准后不算占用」这类漂移会再次发生。
    const inFlight = await this.withdrawRepo.count({
      where: { leaderId: Number(leader.id), status: In([...WITHDRAW_FROZEN_STATUS]) },
    });

    return {
      balanceFen: snap.balanceFen,
      frozenFen: snap.frozenFen,
      pendingCommissionFen: snap.pendingCommissionFen,
      totalInFen: snap.totalInFen,
      totalOutFen: snap.totalOutFen,
      /** 累计已提现（**到账口径**：`ab_withdraw(status='success').actual_amount` 合计） */
      withdrawnFen: snap.withdrawnFen,
      inFlightCount: inFlight,
      minWithdrawFen: minFen,
      /**
       * ⚠️ 2026-12-09：此前写作 `snap.balanceFen >= minFen` —— 而线上 `min_withdraw = 0`，
       *    于是「余额 0」也判为 `true`（`0 >= 0`），余额页的「提现」入口**恒可点**，
       *    点进去看到的是一页 0 元余额。地板是 DTO 的 `@Min(0.01)`（1 分），
       *    故判据取 `max(minFen, 1)`：两者任一成立才真的提得出来。
       */
      canWithdraw: snap.balanceFen >= Math.max(minFen, 1),
      level: leader.level,
      levelLabel: levelLabel(leader.level),
      rate: Number(leader.commissionRate),
      /**
       * ⛔ 不再读 `bizConfig.payoutChannel()`（2026-12-10）
       *
       * 生产库里那个值是 `FLEX_MANUAL`（= 灵活用工人工打款），而事实是：
       * 平台没走灵活用工，佣金由后台「发起转账」直接进团长微信零钱。
       * 继续下发旧值会让端上/后台显示一个不存在的出款方式。
       */
      payoutChannel: PayoutChannel.WECHAT_TRANSFER,
    };
  }

  /**
   * 计佣（写 `ab_commission` 的 `pending` 行）——**不入账**
   *
   * ## ⭐ 这是「两段式」的第一段（2026-09-17 · M4-2 定稿）
   *
   * ```mermaid
   * T 日 14:00  确认收货（团长主动 L9 / 系统兜底 4.4）──► ab_commission(status=pending)
   * T+1 02:00  commission-settle.task ────────────────► status=settled + 进团长余额
   * ```
   *
   * ⚠️ **为什么不再即时入账**（改动的**业务**理由，不是技术偏好）：入账后就是可提现的钱。
   *   自营口径下用户退款**不冲减**供应商采购款（钱照付，《自营结算口径定义》§5.1）——
   *   若佣金在确认当时就被提走，一单退款即成为平台**双亏**。隔夜入账留出约 12 小时冷静期。
   *
   * ⚠️ **出参 `amountFen` 的语义已变**：从「本次到账金额」变为「**本次计佣金额**」。
   *   端上文案必须相应改成「将于次日 02:00 入账」—— 否则团长确认后看不到余额变，
   *   会以为钱丢了。（L9 / 4.4 两侧的出参与文案均已同步。）
   *
   * ## 两条路径共用本方法
   * 口径必须一致，否则同一单经不同路径计佣会得出不同金额：
   *   · L9 团长主动取餐确认（`leader-order.service.ts`）
   *   · 4.4 `auto-confirm.task` T 日 14:00 系统自动兜底确认
   *
   * ## 口径
   *   · 基数 = **实发份数** × 单价（取订单 `total_amount` = 售价 × 份数）
   *   · 费率 = 计佣时**等级快照**（`ab_commission.leader_level` + `rate`，C2）
   *   · 幂等 = `uk_commission_order_type`(orderId, type) 唯一索引 + 先查后写，
   *     重复确认 / 定时任务补跑不会重复计佣
   *   · **跳过判定分成两条互不相交的路**（2026-12-03 用户拍板 · 两条路**判不同的时刻**）：
   *
   *     **自购单**（`isSelfPurchase`）——
   *       ① **当下不在职**（`isLeaderActive(leader.status)`，**不是**那一刻）→ `inactiveSelfSkipped`；
   *       ② **未解锁返点**（`self_unlocked_at` 为空）→ `selfSkipped`；
   *
   *     **他人单** ——
   *       ③ **未归属本团长**（`isOrderAttributedTo`）→ `unattributedSkipped`；
   *       ④ **确认收口时刻不在职**（`isLeaderActiveAt(order.completedAt)`）→ `inactiveOtherSkipped`；
   *       ⑤ **该时刻无任何留痕** ⇒ **放行**（＝旧口径）+ 计入 `noStatusLogPassed` 并 warn。
   *
   *     ## ⚠️ ① 判「当下」、④ 判「那一刻」—— 两条路方向相反，**刻意不统一**
   *
   *     · 自购闸门挡的是「停职者用自己账号给自己刷 8~12% 返点」。改按那一刻判
   *       ⇒ 停职前下的自购单停职后照样拿返点 ⇒ **闸门直接作废**。故必须更严：判当下。
   *     · 他人单判那一刻，是因为「停职前送过的货照发」更公（用户口径的原话）。
   *     一句话：**自购看今天你是否配，他人单看那天他是否在岗。**
   *
   *     ## ⚠️ ⑤ 为什么是放行而不是拦（存量零影响的关键）
   *
   *     旧口径他人单**根本不看状态**。若 `null`（本批上线前的老团长、空窗期）判成拦，
   *     上线当天一批「已停职 + 名下已交付未确认单」会从发翻成不发 —— 那不是零影响，
   *     是一批老单突然不给钱（货是真送了，`completed_at` 有值就是收口过）。
   *     故 `null` ⇒ **完全等于旧口径**，翻面为 0；只有「有留痕且明确停职后收口」才拦。
   *     代价是「写点不完整导致的无留痕停职」会多发 —— 7 处写点补全后不再产生这种形状，
   *     且每次放行都留一条 warn（`noStatusLogPassed`），可事后统计而不是猜。
   *
   *     ⛔ 千万不要把闸门做成「无条件按**当下**在职态 continue」（上一版的形状）：
   *     那会静默吞掉「停职前接、停职后确认」的他人单佣金（货已经送到工位了），且只留一条 warn。
   *     也**不要**把 ③④ 合成一个 `if`：两者的计数与处置不同（见 `inactiveOtherSkipped`）。
   *
   *     四条「跳过」都**只跳钱、不跳收口**，计数互不覆盖，各写一条日志（处置完全不同）；
   *     ⑤ 是「放行」，故不进跳过语义、不占用 `skipped` 计数。
   *
   * ## ⭐ 「事实」与「钱」分开记（两段式的连带后果，务必理解）
   *   · `total_orders` / `last_order_at`（**事实**）→ 在**计佣**时累加（本节）；
   *   · `total_commission`（**钱**）→ 在**入账**时累加（`creditCommissions`）。
   *   若两段式后把「事实」也留到入账才记，`total_orders` 会晚一天且**补跑会重复加**
   *   （`touchOrderStats` 的补账语义就是「只改账不改事实」）。故事实归事实、钱归钱。
   *
   *   ⚠️ 且**事实只数「服务他人」的份数**（`servedQuantity`），自购返点份数不计入 ——
   *   见方法内 ⑥ 的注释（`total_orders` 是「累计服务份数」，自购不是服务别人）。
   */
  async accrueForOrders(
    leader: TeamLeader,
    orders: Order[],
    channel = 'FLEX_MANUAL',
    manager?: EntityManager,
  ): Promise<AccrueForOrdersResult> {
    /** ⚠️ 入账代码**只有一处**（`creditCommissions`）—— 本方法不再调用它，勿在此另写。 */
    const run = async (m: EntityManager) => {
      const rate = Number(leader.commissionRate);
      const selfUserId = Number(leader.userId);
      const selfLeaderId = Number(leader.id);
      let count = 0;
      /** 写出佣金行的**份数**（含自购返点）—— 钱的基数，用于出参 */
      let quantity = 0;
      /** ⭐ 「服务他人」的份数 —— **事实（`total_orders`）只加这个**，见 ⑥ */
      let servedQuantity = 0;
      let amountSum = 0;
      let selfSkipped = 0;
      let unattributedSkipped = 0;
      let inactiveSelfSkipped = 0;
      let inactiveOtherSkipped = 0;
      /** 他人单、该时刻**无任何留痕** ⇒ **放行**（旧口径）的单数 —— 不是「跳过」，是「已发」 */
      let noStatusLogPassed = 0;
      let selfAccrued = 0;
      const orderNos: string[] = [];

      /**
       * ⭐⭐ **在职态判据：他人单按「确认收口时刻」，自购单按「当下」**
       * （2026-12-03 用户拍板 · 两条路刻意不同，见方法头 ①/④ 那段）
       *
       * ## 他人单的口径
       * 停职**前**发生的交付照发，停职**后**产生的不发 —— 判的是
       * `isLeaderActiveAt(确认收口时刻)`，取 **`ab_order.completed_at`**
       * （它不是「物理送达时刻」而是「**确认收口**时刻」：手动确认是点按钮那一刻、
       * 14:00 兜底是兜底那一刻，两者恒晚于送达 ⇒ 判据只会偏保守，不会错发。
       * 也不是 `ab_commission.settled_at`，那只是入账时刻）。
       *
       * ## 为什么必须换成时刻判据（上一批的口径错在哪）
       * 上一批的理由是「停职之后不可能再产生指向他的**新**归属单」（用户绑的团长停职 ⇒
       * 下单撞 `30026`；候选池只返回 `ACTIVE`），故他人单一律不看状态。
       * 那句话对「新下的单」成立，对「**停职前接、停职后确认**」的单**不成立** ——
       * 而后者恰恰是同一批里最容易出现的一类（12-01 03:00 跑批停职、12-01 14:00 兜底收口）。
       * 旧口径把它照发了，也就是「停职后产生的交付照发钱」。
       *
       * ## 三态：`null` ⇒ **放行**（存量零影响的关键，别改回「拦」）
       * `isLeaderActiveAt` 返回 `boolean | null`：
       *   · `true / false` —— 该时刻之前有留痕，直接采信；
       *   · `null` —— **该时刻之前一行日志都没有**（本批上线前的存量团长、空窗期）
       *     ⇒ **按旧口径放行发钱**。旧口径他人单根本不看状态，做成「拦」就等于
       *     上线当天把一批「已停职 + 名下已交付未确认单」从发翻成不发。
       *     故 `null` 必须逐字等于旧行为，翻面为 0。每次放行留一条 warn（`noStatusLogPassed`）。
       *
       * ## N+1（**别再逐单查库**）
       * 状态轴按批次读**一次**（`loadLeaderStatusTimeline`），逐单判定是纯内存计算。
       * 一批 50 单逐单查库，只在「一次确认很多单」时才发作，开发时看不出来。
       */
      const statusTimeline = await loadLeaderStatusTimeline(m, selfLeaderId);
      /**
       * 当下态 —— **自购分支**用它（更严：停职者当下不享返点）
       *
       * ⛔ 不要「为了统一」把它也换成确认收口时刻：自购闸门挡的是「停职者给自己刷返点」，
       *    换掉之后停职前下的自购单在停职后照样拿返点 ⇒ 闸门作废。
       *    与 `isLeaderActiveAt`（他人单）方向相反，是刻意的，见方法头 ①。
       */
      const activeNow = isLeaderActive(leader.status);
      /** 缺确认收口时刻的单号 —— 有值就说明某个调用点没回写实体（本批头号坑） */
      const missingCompletedAt: string[] = [];
      /** 他人单里「该时刻无留痕、按旧口径放行」的单号（供 warn 定位） */
      const noStatusLogOrderNos: string[] = [];

      /**
       * 自购返点的解锁态（**懒判 + 落标记**，本批**只查一次**）
       *
       * ⚠️ 探测条件**跟着闸门走**：自购闸门判的是**当下**在职（①），
       *    故条件就是「当下在职 且 这批里有自购单」—— 与改前的形状一致。
       *    （若他当下已停职，自购单全被 ① 拦掉，探测对他没有任何可影响的结果，白跑一次查询。）
       */
      let selfUnlocked = leader.selfUnlockedAt != null;
      if (!selfUnlocked && activeNow && orders.some((o) => isSelfPurchase(o.userId, selfUserId))) {
        selfUnlocked = await this.ensureSelfUnlocked(m, leader);
      }

      for (const order of orders) {
        /**
         * ⭐ **先分两条路**：自购 / 他人单。
         *
         * ⛔ 这不是「三个 if 排成一列按优先权归因」，而是**两条互不相交的判据链**，
         * 而且两条链**判不同的时刻**（这是本批最容易写错的地方）：
         *   · 自购单 —— 「他**今天**配不配给自己拿返点」（① 当下在职 → ② 解锁）；
         *   · 他人单 —— 「**那单收口时**他是不是在岗」（③ 归属 → ④ 那一刻在职 → ⑤ 无留痕放行）。
         * 方向相反（自购更严、他人更公），**不许为了「统一」把两条合并**。
         */
        const selfBuy = isSelfPurchase(order.userId, selfUserId);

        /** ⚠️ 缺确认收口时刻 = 调用点没回写实体（不静默：循环外 error 一次，且按无留痕处置） */
        if (!order.completedAt) missingCompletedAt.push(order.orderNo);

        if (selfBuy) {
          /**
           * ⭐ **① 在职闸门（自购单）：判「当下」，不是那一刻**
           *
           * 停职者用自己账号下单刷返点没有任何正当性 —— 这是**当下**的事：
           * 他今天已经被停职了，就不该继续从自己账号上拿 8~12%。
           *
           * ⛔ 曾经改成「按那一刻」判，那是错的：停职前下的自购单在停职后照样拿返点
           *    ⇒ 这道闸门等于直接作废（而这正是它存在的唯一理由）。
           *    与 ④（他人单判那一刻）**方向相反、刻意不统一**。
           *
           * 只跳「钱」，订单照常收口（该单的确认推进由调用方负责，与本节无关）。
           */
          if (!activeNow) {
            inactiveSelfSkipped += 1;
            continue;
          }

          /**
           * ⭐ **② 解锁闸门**（2026-11-29 立 · 2026-12-03 加「解锁」例外）
           *
           * ## 为什么自购默认不计佣
           * 团长用自己账号下单，佣金照发给自己 ⇒ 等于永久 8~12% 折扣；
           * 更糟的是晋级按月单/金额算（`promotion.audit` 读 `ab_commission`），
           * 自购能把等级刷上去，费率再从 8% 升到 12%，越刷越划算。
           *
           * ## ⭐ 例外（用户口径 2026-12-03）：**解锁后本人订单也计佣，且永久**
           * 团长拉到 ≥1 笔**他人成交**（已过截单，`SELF_UNLOCK_ORDER_STATUSES`）后，
           * `ab_team_leader.self_unlocked_at` 被写入，此后自购照常计佣
           * （佣金行 `source = 'self_unlocked'`）。解锁是**一次性、永久**的 ——
           * 不因为「这个月没拉到人」而回退（现算会得出按月语义，与口径矛盾）。
           *
           * ⚠️ 只跳过「钱」，订单本身照常收口 —— 货已经送到，事实必须照记。
           */
          if (!selfUnlocked) {
            selfSkipped += 1;
            continue;
          }
        } else {
          /**
           * ⭐ **③ 归属闸门（只对他人单）**（2026-12-03 用户口径）：
           * **未归属本团长的订单不计佣**
           *
           * ## 这条堵的是什么
           * 「未选团长」下的订单刻意落 `team_leader_id = NULL`（不猜归属）。2026-11-29 之前
           * 工作台把「`team_leader_id IS NULL` 且同楼」的单一律划进本楼团长的可见范围
           * ⇒ 他把这些单推进为 `completed` 后，本方法若照单全收就会发佣金；而自动兜底路径
           * （`order.service.ts` 的 `auto-confirm`）把 NULL 归入 `orphans` 不计佣。
           * **同一张单，手动确认发钱、自动确认不发** —— 典型「两个真相」。
           *
           * ## ⚠️ 2026-12-03 之后：可见范围已收紧，但守卫**必须留着**
           * 可见范围改为「归属我的 **或** 同楼 NULL **且下单人就是我**」
           * （唯一实现 `common/utils/order-scope.ts`）⇒ 别人的无归属单他看不见，
           * 源头不再产生这类单。本守卫现在守的是**存量数据与绕过可见范围的入口**
           * （历史孤儿单、后台指派、数据修复脚本、将来的补确认批处理）：
           * 判据写在唯一入口，任何新增调用点自动继承，不需要各自记得判一遍。
           *
           * ## 为什么守卫写在这里、不写在 L9 调用点
           * 调用点会变多（手动确认 / 自动兜底 / 将来补确认 / 数据修复脚本）。
           * 每处各写一遍 `if` 就一定漏，漏的那处照样发钱且**没有任何报错**。
           * 本方法是**所有计佣的唯一入口**，收口在此，新调用点自动继承。
           *
           * ## ⚠️ 本闸门**只管归属**，不管在职（2026-12-03 二次修正）
           * 「在职」由紧跟其后的 ④ 闸门按**确认收口时刻**判 —— 两个判据刻意分开：
           * 归属回答「钱归谁」，在职回答「那一刻他配不配拿」。
           * 把两者揉进一个 `if` 的代价是**计数也合并了**（见 `inactiveOtherSkipped` 的注释），
           * 运营只看到一个「跳过了 N 单」，不知道该找人事还是找派单。
           *
           * ## 判据
           * `isOrderAttributedTo`（`common/utils/leader-scope.ts`，唯一实现）。
           * 孤儿单 `teamLeaderId = null` ⇒ `Number(null) === 0` ≠ `leader.id` ⇒ 被挡
           * （不靠这个巧合：函数内另有空值守卫）。
           *
           * ## 跳过只跳「钱」，不跳「事实」
           * 订单在该单确认时已经推进为 `completed`（收口不受影响，货已送到事实照记）；
           * `unattributedSkipped` 只进返回值与日志，**不写佣金行**、**不动 `total_orders`**
           * —— 后者由下方 `servedQuantity > 0` 把关，孤儿单不计入，故事实也不会被刷。
           */
          if (!isOrderAttributedTo(order.teamLeaderId, selfLeaderId)) {
            unattributedSkipped += 1;
            continue;
          }

          /**
           * ⭐ **④ 在职闸门（他人单 · 按确认收口时刻）**（2026-12-03 用户拍板 · 本批核心变更）
           *
           * ## 这条堵的是什么（旧口径漏掉的那一半）
           * 旧口径「他人单一律不看团长状态」的论据是「停职后不可能产生指向他的**新**单」。
           * 该论据对**新下的单**成立，对**停职前接、停职后确认**的单不成立 ——
           * 后者正是同一批里最常见的一类（12-01 03:00 跑批停职、12-01 14:00 兜底收口），
           * 旧口径把它照发了。用户裁定：**停职前发生的交付照发，停职后产生的不发**。
           *
           * ## 判据 = 那一刻（不是「当下」）
           * `isLeaderActiveAt(statusTimeline, order.completedAt)` 三态：
           *   · `false`（该刻明确停职）⇒ **拦**（本闸门），计 `inactiveOtherSkipped`；
           *   · `true`（该刻在职）⇒ 照发 —— 包括「停职前已交付、事后才补计佣」那一半，
           *     回归保护在 `self-unlock-commission.spec.ts` 的用例 ⑤；
           *   · `null`（该刻之前一行留痕都没有）⇒ **放行**（＝旧口径）+ 计 `noStatusLogPassed`，
           *     见下 ⑤。⛔ 不许把 `null` 并进 `false`：那是「不知道」，不是「不在职」。
           *
           * ## 只跳「钱」，不跳「事实」与「收口」
           * 货已经送到，订单照常 `completed`；本闸门只决定**不发这一笔佣金**，
           * 计数进 `inactiveOtherSkipped` 并单独一条 warn（要人去查「停职后谁还在派单/交付」）。
           */
          const activeAtDelivery = isLeaderActiveAt(statusTimeline, order.completedAt);
          if (activeAtDelivery === false) {
            inactiveOtherSkipped += 1;
            continue;
          }

          /**
           * ⭐ **⑤ 无留痕 ⇒ 放行（＝旧口径）**（2026-12-03 二次修正 · 别改回「拦」）
           *
           * `null` 意味着「那一刻之前这个团长一条状态记录都没有」——
           * 本批上线前的存量团长、或写点漏写造成的空窗。旧口径他人单**根本不看状态**，
           * 若这里判拦，上线当天就会把一批「已停职 + 名下已交付未确认单」从**发**翻成**不发**。
           * 那不是零影响，是一批老单突然不给钱（而货是真送了：`completed_at` 有值就说明
           * 该单被确认收口过）。故此处**照发**，与旧行为逐字相等。
           *
           * 代价与兜底：代价是「写点不完整导致的无留痕停职」会多发 —— 7 处写点补全后
           * 不再产生这种形状；且每次都进 `noStatusLogPassed` + 一条 warn（带单号与当下状态），
           * 事后可统计可定位，而不是靠猜。
           */
          if (activeAtDelivery === null) {
            noStatusLogPassed += 1;
            noStatusLogOrderNos.push(order.orderNo);
          }
        }

        const exist = await m.findOne(Commission, {
          where: { orderId: Number(order.id), type: 'normal' },
        });
        if (exist) continue; // 幂等：该单已计佣

        const base = Number(order.totalAmount);
        const qty = Number(order.quantity || 0);
        const amount = round2(base * rate);

        await m.save(
          m.create(Commission, {
            orderId: Number(order.id),
            orderNo: order.orderNo,
            teamLeaderId: Number(leader.id),
            leaderLevel: leader.level,
            rate: leader.commissionRate, // 快照
            baseAmount: base.toFixed(2),
            quantity: qty,
            amount: amount.toFixed(2),
            type: 'normal',
            /**
             * ⭐ 来源标记（**不参与任何查找条件**）
             *
             * `type='normal'` 保持不变 —— `reversal.service.ts` 靠
             * `WHERE order_id = ? AND type='normal'` 找原行冲销，自购行同样是
             * `normal`，所以**退款照样能冲销自购返点**（团长退了款还想留着返点，
             * 那才是漏钱）。
             */
            source: selfBuy ? 'self_unlocked' : 'normal',
            status: 'pending', // ⭐ 两段式：计佣不入账，等 T+1 02:00 跑批
            settledAt: null,
            mealDate: order.mealDate,
            payoutChannel: channel,
            taxWithheldAmount: '0.00',
          }),
        );

        count += 1;
        quantity += qty;
        amountSum += amount;
        orderNos.push(order.orderNo);
        /**
         * ⭐ **⑥ 事实只数「服务他人」的份数**
         *
         * `total_orders` 的语义是「累计服务份数」（C2 晋级看它，工作台也展示它）。
         * 自购返点虽然计钱，但不是「服务别人」—— 解锁之后团长给自己下单也能刷高它，
         * 那就等于把 C2 的晋级门槛重新变成一个可自刷的数字（原本挡住这件事的正是
         * 「自购不计佣 ⇒ 根本不进这里」）。
         * 故事实口径按「是否自购」拆开算，而**钱**（`quantity` / `amountSum`）仍然合计 ——
         * 两者本来就是两件事（见方法头「事实与钱分开记」）。
         */
        if (selfBuy) {
          selfAccrued += 1;
        } else {
          servedQuantity += qty;
        }
      }

      // 「事实」累加：订单已确认收货 —— 与钱无关，故不等入账。
      // ⚠️ 门槛是 `servedQuantity > 0`（而不是 `count > 0`）：
      //    ① `count === 0` 时不许动 —— 否则重复确认会把单数刷上去；
      //    ② 本批**只有自购返点**时（`count > 0` 但 `servedQuantity === 0`）同样不许动
      //       —— `total_orders` 是「累计服务份数」，自购不是服务别人（见 ⑥ 的注释）。
      //       若继续按 `count` 加，解锁后的团长给自己下 100 单就能把 C2 晋级刷到达标线。
      if (servedQuantity > 0) {
        await m
          .createQueryBuilder()
          .update(TeamLeader)
          .set({
            totalOrders: Number(leader.totalOrders) + servedQuantity,
            lastOrderAt: new Date(),
          })
          .where('id = :id', { id: leader.id })
          .execute();
      }

      /**
       * 四条「跳过」各一条日志 + 一条「放行」日志 —— 合并成一条就等于让运维失去判断依据：
       *   · 自购但当下不在职 → 人事流程（这个人现在不在岗）；
       *   · 自购未解锁 → 规矩如此（解锁前不计佣，无需任何动作）；
       *   · 未归属 → **归属缺失**，要查「这单为什么没有团长」
       *     （选团长未选 / 换楼 / 团长档案被删）；
       *   · 他人单该刻不在职 → **停职后仍有收口**，要去查派单/排期/补确认；
       *   · 他人单该刻**无留痕** → 钱已按旧口径发出去，只是留个可统计的痕（不是错误）。
       */
      if (inactiveSelfSkipped > 0) {
        this.logger.warn(
          `团长#${leader.id}（用户#${selfUserId}，当前 status=${String(leader.status)}）：` +
            `${inactiveSelfSkipped} 笔**自购单**因**当下**已停职不计佣金` +
            `（自购闸门看今天配不配，不看那一刻；恢复在职后新单照常计佣）`,
        );
      }

      if (inactiveOtherSkipped > 0) {
        // ⚠️ 与自购那条**必须分开**：这一条是**业务线索**（停职之后还有人在交付/收口归属他的单），
        //    自购那条只是规矩。合成一条日志，运营就分不清该找人事还是找派单。
        this.logger.warn(
          `团长#${leader.id}（用户#${selfUserId}，当前 status=${String(leader.status)}）：` +
            `${inactiveOtherSkipped} 单**他人单**在**确认收口时刻**团长已停职，已收口但不计佣` +
            `（停职前已交付的照发；请核查这些单为何在停职后收口）`,
        );
      }

      if (noStatusLogPassed > 0) {
        /**
         * ⚠️ 这条**不是告警业务异常**，是「判据退化成旧口径」的**可观测探针**：
         * 说明这位团长在那些单的收口时刻之前**一条状态留痕都没有**（存量 / 写点漏写）。
         * 处置：钱已照发（正确，等于旧口径），需要的是**去补齐写点**，不是去改单。
         *
         * ⚠️ **一条 warn 汇总整批，不要每单一条**：一位无留痕的存量团长若名下几十单，
         *    一次兜底收口就会刷几十条 warn，把真信号淹掉（本项目吃过「日志刷屏 = 没人看」的亏）。
         *    故只给**首单 + 末单**（各一条单号，够定位、不够刷屏）；计数仍逐单累加在
         *    `noStatusLogPassed` 里 —— 两者不冲突：**数是精确的，日志是可读的**。
         */
        const firstNo = noStatusLogOrderNos[0];
        const lastNo = noStatusLogOrderNos[noStatusLogOrderNos.length - 1];
        this.logger.warn(
          `[按旧口径放行] 团长#${leader.id}（用户#${selfUserId}，当前 status=${String(leader.status)}）` +
            `名下 ${noStatusLogPassed} 单在**确认收口时刻**无状态日志记录，按旧口径放行计佣；` +
            `首单 ${firstNo}，末单 ${lastNo}` +
            `（≠ 拦截；若是本批上线后产生的单，说明有状态写点漏了留痕，需补）`,
        );
      }

      if (selfSkipped > 0) {
        this.logger.log(
          `团长#${leader.id}（用户#${selfUserId}）自购 ${selfSkipped} 单：已跳过计佣` +
            `（自购需先由他人成交解锁返点，当前 self_unlocked_at 为空）`,
        );
      }

      if (unattributedSkipped > 0) {
        // ⚠️ 与「自购」分开一条日志：两者的**处置完全不同**，运维看到时必须能区分 ——
        //    自购是团长自己的事（无需处理）；孤儿单是**归属缺失**，需要运营去查
        //    「这单为什么没有团长」（选团长未选 / 换楼 / 团长档案被删）。
        this.logger.warn(
          `团长#${leader.id} 经手 ${unattributedSkipped} 单不归属本人（孤儿单或跨团长脏数据）：` +
            `已收口但不计佣（按口径未归属订单零佣金，请核查这些单的归属）`,
        );
      }

      if (selfAccrued > 0) {
        this.logger.log(
          `团长#${leader.id}（用户#${selfUserId}）自购返点已生效：${selfAccrued} 单计佣` +
            `（source=self_unlocked；自购份数不计入 total_orders）`,
        );
      }

      /**
       * ⛔ **本批头号坑的探针**：调用点用 `update` QB 直写 SQL 后把**内存旧实体**传进来，
       * `order.completedAt` 还是旧值/`undefined` ⇒ 判据拿到 `undefined` ⇒ 返回 `null` ⇒
       * 他人单按旧口径**放行**（多发）、自购单不受影响 ⇒ 新口径静默失效且不报错。
       * 故这里对「缺收口时刻」单独 `error` 一次（带上单号，能直接定位到调用点）。
       * 修复形状唯一：三处调用点都要 `stampCompletedAt(o, <写入 .set() 的同一个变量>)` 后再 push。
       */
      if (missingCompletedAt.length > 0) {
        this.logger.error(
          `团长#${leader.id}：${missingCompletedAt.length} 单缺确认收口时刻（completed_at），` +
            `判据已退化为「无留痕」—— 检查调用点是否漏了 stampCompletedAt：` +
            `${missingCompletedAt.slice(0, 5).join(',')}${missingCompletedAt.length > 5 ? '…' : ''}`,
        );
      }

      return {
        count,
        quantity,
        /** ⚠️ = **本次计佣金额**（非到账金额），见方法头注释 */
        amountFen: Math.round(amountSum * 100),
        orderNos,
        selfSkipped,
        unattributedSkipped,
        inactiveSelfSkipped,
        inactiveOtherSkipped,
        noStatusLogPassed,
        selfAccrued,
      };
    };

    return manager ? run(manager) : this.dataSource.transaction(run);
  }

  /**
   * ⭐ **懒判 + 落标记**：这个团长的自购返点解锁了没有（唯一写 `self_unlocked_at` 的地方）
   *
   * ## 判据（用户口径 2026-12-03）
   * 存在**任一张**「`team_leader_id = 我` 且 `user_id ≠ 我` 且**状态已过截单**」的订单
   * ⇒ 解锁。状态集是 `SELF_UNLOCK_ORDER_STATUSES`（**不含 `paid`** —— 付费即可全额退款，
   * 那样等于零成本解锁一个永久权益；理由写在该常量头上）。
   *
   * ## 为什么是「懒判」而不是在支付回调里写
   * 支付那一刻订单还是 `paid`（可全额退款），此时解锁是**错的**（见上）。
   * 而 `cut_off` 由定时任务批量推进、不逐单通知任何人 ⇒ 没有天然的写点。
   * 放在计佣入口做懒判，是唯一能保证「判断依据与写入时机一致」的位置：
   * 只在**有人真的要拿返点**时才去问「他配不配」，且命中即落标记、此后不再查。
   *
   * ## 唯一写点
   * 全仓**只有这里**写 `self_unlocked_at`。`MealService.daily`（U1）用同一个
   * `selfUnlockProbeWhere` **只读探测**、不写库 —— 「读接口写库」是另一类坑
   * （GET 每次进首页都跑，还要各自保证幂等/事务/在职态），故写点刻意只留一个。
   *
   * ## 「本批只查一次」由调用方保证
   * `accrueForOrders` 在循环**之前**调本方法一次，并用局部 `selfUnlocked` 复用结果 ——
   * 一批 50 张自购单不会产生 50 次查询。
   *
   * ## 幂等与并发
   * 条件读取 + 无条件 `UPDATE ... SET self_unlocked_at = now()`：
   * 并发下两处同时命中会写两次（值略有差异），但**语义相同**（有值即解锁），
   * 故不加 CAS —— 这里争的不是钱，是一个布尔事实。
   * 已经是解锁态时由调用方短路，不会走到这里重写时间戳。
   *
   * @returns 本次是否已解锁（命中后**必定**已落库 + 已回写内存 `leader.selfUnlockedAt`）
   */
  private async ensureSelfUnlocked(m: EntityManager, leader: TeamLeader): Promise<boolean> {
    const selfUserId = Number(leader.userId);
    /** ⚠️ 判据形状唯一：与 U1 的只读探测共用 `selfUnlockProbeWhere`，不许在此手写条件 */
    const hit = await m.findOne(Order, { where: selfUnlockProbeWhere(leader.id, selfUserId) });
    if (!hit) return false;

    const now = new Date();
    await m
      .createQueryBuilder()
      .update(TeamLeader)
      .set({ selfUnlockedAt: now })
      .where('id = :id', { id: leader.id })
      .execute();
    /**
     * 回写内存实体：本次调用之后的所有判断都读它，且同一请求里再调一次
     * `accrueForOrders` 也不会重新探测。写入值与刚落的库值同源（`now`）。
     */
    leader.selfUnlockedAt = now;

    this.logger.log(
      `团长#${leader.id}（用户#${selfUserId}）自购返点解锁：检出他人成交订单 ` +
        `#${String(hit.id)}（${String(hit.orderNo)}，状态 ${String(hit.status)}）` +
        `⇒ 本人订单自此计佣（永久，不回退）`,
    );
    return true;
  }

  /* ------------------------------------------------------------------ *
   * 入账段（**唯一**把佣金写进余额的地方，仅 `settlePending` 调用）
   * ------------------------------------------------------------------ */

  /**
   * 把一批佣金计入团长余额。
   *
   * 写出三样东西，缺一不可：
   *   ① `ab_balance_log`（**每笔一条**，含 `balance_after` 逐步落痕 —— 这是账本，
   *      与 L19 余额流水、L11 余额可相互验算）
   *   ② `ab_balance.balance / total_in`（余额快照）
   *   ③ `ab_team_leader.total_commission`（团长维度统计快照，**不参与提现扣减**）
   *
   * ⚠️ **本方法只改「钱」，从不改「事实」** —— 不碰 `total_orders` / `last_order_at`。
   *   两段式（M4-2）之后，事实（订单已确认收货）在**计佣**时就已由
   *   `accrueForOrders` 记过；入账只是把钱搬进余额，属于**补账语义**。若在此再动
   *   `total_orders`，漏跑批后的补入账会把单数重复加上去、`last_order_at` 也会被
   *   刷成「补跑那天」，把团长活跃度与 C2 晋级审计（按 `month_orders`）一起污染。
   *   —— 原本这里有个 `touchOrderStats` 开关区分两种来源；两段式后计佣不再走本方法，
   *   该开关只剩 `false` 一个取值，成了「永不生效的选项」（《缺陷与陷阱》#52 同族），
   *   故**直接删除**，让「只改账不改事实」成为本方法的不变量。
   *
   * ⚠️ **本方法是把佣金写进余额的唯一实现** —— `accrueForOrders`（计佣）刻意不调用它。
   *   任何时候要「入账」，都走 `settlePending`，不要在别处另写一遍余额加法，
   *   否则同一笔佣金经不同路径会得出不同的 `balanceAfter`（本项目头号顽疾「两个真相」）。
   *
   * ⚠️ **F-10 收款人闸门**：写余额前先判 `leader.userId` 还收不收得了钱
   *   （`UserPayeeService.canReceiveMoney`）。已注销用户的佣金一旦进余额就**永远提不出来**
   *   —— 提现是唯一的出钱口且必须过 `LeaderGuard`，注销身份过不去 ⇒ 钱永久悬空且**零提示**。
   *   ⭐ **正常业务流不会走到这里的失败分支**：唯一调用方 `settlePending` 在**构建
   *   credits 之前**就用同一函数前置跳过并记入 `skippedReasons`（佣金行留在 `pending`
   *   ⇒ 补跑可再拾起），故本处的 `throw` 只是一道**兜底的后墙**：
   *   「**明明有人绕过了前置闸门却还想写钱**」本身就是必须停下的态。
   *   ⚠️ 也因此它**绝不能被当成常规跳过手段** —— 抛错会让 `settlePending` 的
   *   「整批单事务」回滚，当天**所有团长**的佣金一起退回 `pending`（可重入，重跑即可补齐，
   *   与同方法内乐观锁冲突的处理同哲学）。
   */
  private async creditCommissions(
    m: EntityManager,
    leader: TeamLeader,
    credits: CommissionCredit[],
  ): Promise<{ amountFen: number; quantity: number; orderNos: string[] }> {
    if (!credits.length) return { amountFen: 0, quantity: 0, orderNos: [] };

    const leaderUser = Number(leader.userId);
    if (!(await this.payee.canReceiveMoney(leaderUser, m))) {
      throw new BizException(
        ErrorCode.ACCOUNT_CANCELED,
        `团长 #${leader.id}（用户 #${leaderUser}）已注销，${credits.length} 条佣金不能入账` +
          '（钱一旦进余额就永远提不出来）—— 本批结算已回滚，请核对前置闸门后重跑（结算可重入）',
      );
    }

    const account = await m.findOne(Balance, { where: { userId: Number(leader.userId) } });

    let balance = Number(account?.balance ?? 0);
    let totalIn = Number(account?.totalIn ?? 0);
    let amountSum = 0;
    let quantitySum = 0;
    const orderNos: string[] = [];

    for (const c of credits) {
      balance = round2(balance + c.amount);
      totalIn = round2(totalIn + c.amount);
      amountSum = round2(amountSum + c.amount);
      quantitySum += c.quantity;
      orderNos.push(c.orderNo);

      // ⚠️ 流水文案里的等级/费率取**佣金行的快照**（`c.rate`/`c.level`），不是团长当前值 ——
      //    补结算时团长可能已晋级，用当前值会让账本写着「首席 12%」而钱是按 8% 算的。
      const rate = c.rate ?? Number(leader.commissionRate);
      const level = c.level ?? leader.level;
      await m.save(
        m.create(BalanceLog, {
          userId: Number(leader.userId),
          type: 'commission',
          direction: 1,
          amount: c.amount.toFixed(2),
          balanceAfter: balance.toFixed(2),
          relatedId: c.orderNo,
          remark: c.remark ?? `佣金入账 ${levelLabel(level)} ${(rate * 100).toFixed(0)}%`,
          // 渠道取**佣金行自己的** `payout_channel`（每行一条流水，故不必强行统一）——
          // 两段式后补入账可能一次跨多行，各行渠道未必相同，取行值最诚实。
          payoutChannel: c.channel ?? 'FLEX_MANUAL',
          taxWithheldAmount: '0.00',
        }),
      );
    }

    if (account) {
      // ⭐ 乐观锁 · 缺陷 #81 收口 —— **全仓唯一把钱写进余额的入账口**，
      // 也是三处里最该加的一处：它与 T+1 02:00 的佣金入账同源，
      // 而「当天正好有一笔退款退回余额」会撞同一个账户。
      // 旧写法只写 `WHERE id = :id` → 后提交者覆盖先提交者（丢更新），
      // 且两条流水的 `balanceAfter` 各自自洽 → 事后对账**两条都像对的**。
      // ⚠️ `affected = 0` 时**故意抛错让整批回滚**（而不是内部重试）：
      //    本方法的调用方是「**一个事务包住所有团长**」（`settlePending`），
      //    而在同一事务内重读会读到**同一快照**（MySQL REPEATABLE READ）
      //    → 重试必然又失败；要真重试得 `SELECT ... FOR UPDATE`，代价远高于收益。
      //    而结算跑批**本身可重入**（`settlePending` 只捞 `pending` 行），
      //    下一次补跑即可。更重要的是：**持续撞乐观锁本身就是
      //    「有异常写点在抢同一个账户」的信号**，静默重试会把它埋掉。
      const upd = await m
        .createQueryBuilder()
        .update(Balance)
        .set({
          balance: balance.toFixed(2),
          totalIn: totalIn.toFixed(2),
          version: () => 'version + 1',
        })
        .where('id = :id AND version = :v', { id: account.id, v: account.version })
        .execute();
      if (!upd.affected) {
        throw new BizException(
          ErrorCode.BALANCE_CONCURRENT_MODIFIED,
          `团长 #${leader.id} 余额在入账瞬间被其它操作改动，本批结算已回滚（结算可重入，直接重跑即可补齐）`,
        );
      }
    } else {
      await m.save(
        m.create(Balance, {
          userId: Number(leader.userId),
          balance: balance.toFixed(2),
          totalIn: totalIn.toFixed(2),
        }),
      );
    }

    // 团长维度统计快照：**只累加 `total_commission`（钱）**，见方法头注释。
    const totalCommission = round2(Number(leader.totalCommission) + amountSum).toFixed(2);
    await m
      .createQueryBuilder()
      .update(TeamLeader)
      .set({ totalCommission })
      .where('id = :id', { id: leader.id })
      .execute();

    return { amountFen: Math.round(amountSum * 100), quantity: quantitySum, orderNos };
  }

  /* ------------------------------------------------------------------ *
   * D35 · 佣金入账（手动触发 / 补跑）
   * ------------------------------------------------------------------ */

  /**
   * D35 · 把 `ab_commission.status='pending'` 的佣金入账（进余额）。
   *
   * ⭐ **这是 4.5 `commission-settle.task`（T+1 02:00 佣金入账）的同一执行口** ——
   *   跑批与运营手动补跑共用本方法，不存在第二套入账逻辑。
   *
   * ⚠️ **两段式（M4-2 定稿）之后，`pending` 是每天都会出现的正常中间态** ——
   *   T 日确认收货计佣写 `pending`，T+1 02:00 由本方法入账。故 `scanned=0` 只在
   *   「当天没有新确认的订单」时才出现，属正常；`scanned>0` 更是正常。
   *   **不要**再把 `scanned=0` 解释成「钱没结」（旧版注释如此，已随两段式改写）。
   *
   * ⚠️ 本方法**不做「补计佣」**：它只把**已经存在的** pending 行入账，不会去扫描
   *   「该计佣却没有佣金行的订单」。原因是订单表没有「下单/确认时刻的团长等级」快照，
   *   事后补算只能读团长**当前**等级 —— 中间晋级过的团长会被**多算**，且事后无法
   *   证明算错了（《缺陷与陷阱》#51）。**做一个会算错的补算，比不做更危险。**
   *
   * 幂等与并发：
   *   · 逐行 `UPDATE ... WHERE id=? AND status='pending'`，以 `affected` 判定归属 ——
   *     并发下另一处已入账的行 `affected=0`，进 `skipped` 而不是重复加钱；
   *   · **整批单事务**：任一步失败全部回滚（要么全入账、要么全不入账），
   *     不留「一半团长到账、一半没到」的中间态。
   *
   * `settledAt` 取**系统当前时间**（跑批/补跑时刻）而非业务时点 —— 对账要诚实的时间戳，
   * 且 `ab_commission.meal_date` 已记录业务归属日，两者语义不冲突。
   *
   * ⚠️ **F-10**：团长所属用户已注销时，该团长的佣金**整批留在 `pending` 跳过**
   * （见循环内的注释）—— 故 `skipped > 0` 不再只意味着「并发已入账」，
   * 也可能是「这笔钱现在没有可交付的收款人」，原因一律进 `skippedReasons`。
   *
   * ## ⛔ 本方法**不重判在职态**（2026-12-03 · 刻意，别加回来）
   *
   * 有人会想「入账前再按确认收口时刻判一次团长在不在职」。**不做**，三条理由：
   *   ① **纯冗余**：`pending` 行已经由 `accrueForOrders` 按那个**固定的过去时刻**
   *      `completed_at` 裁定过一次；同一时刻、同一条状态轴、同一个判据 ⇒ 必得同结论。
   *   ② **对存量行是致命的**：本批上线前的 `pending` 行，其状态轴可能没有留痕 ⇒
   *      重判得到 `null` ⇒ 若按「拦」处理就**永久卡在 pending**；而 `ab_commission`
   *      没有 `skipped` 终态、`creditCommits` 也没有扣回能力 —— 钱就悬在半空。
   *   ③ **两段式的边界本来就划在「计佣」**：本方法只负责把**已有的事实**搬进余额，
   *      一旦开始在这里改判断，`pending` 就有了两种互相矛盾的语义。
   * 「停职后不该发」的那一半已经由计佣闸门（④）在上游拦掉，本方法不必也不该重复。
   */
  async settlePending(dto: AdminSettleCommissionsDto): Promise<CommissionSettleView> {
    const date = dto.date?.trim() || null;
    const where: FindOptionsWhere<Commission> = { status: 'pending' };
    if (date) where.mealDate = date;

    const rows = await this.commissionRepo.find({ where, order: { id: 'ASC' } });
    if (!rows.length) {
      return {
        date,
        scanned: 0,
        settled: 0,
        skipped: 0,
        amountFen: 0,
        quantity: 0,
        leaders: [],
        notifyQueued: 0,
        skippedReasons: [],
        note: COMMISSION_SETTLE_NOTE,
      };
    }

    const byLeader = new Map<number, Commission[]>();
    for (const r of rows) {
      const id = Number(r.teamLeaderId);
      const list = byLeader.get(id) ?? [];
      list.push(r);
      byLeader.set(id, list);
    }

    const leaders: CommissionSettleLeaderView[] = [];
    const skippedReasons: string[] = [];
    /** 通知种子：事务内收集（要用到 `list` 里的 mealDate），**事务提交后才入队** */
    const notices: SettleOrdersPayload[] = [];
    let settled = 0;
    let skipped = 0;
    let amountFen = 0;
    let quantity = 0;

    await this.dataSource.transaction(async (m) => {
      for (const [leaderId, list] of byLeader) {
        const leader = await m.findOne(TeamLeader, { where: { id: leaderId } });
        if (!leader) {
          // 团长档案已不存在 → 该批佣金**无归属**。不猜、不建号、不静默丢弃：
          // 记进 `skippedReasons` 让运营看见（多半是脏数据，需要人工核）。
          skipped += list.length;
          skippedReasons.push(`团长 #${leaderId} 档案不存在，${list.length} 条佣金跳过`);
          continue;
        }

        /**
         * ⭐ **F-10 前置闸门（写钱最后一道的前一道）**：这个团长还收不收得了钱
         *
         * ⚠️ 必须在**构建 credits 之前**判定 —— 一旦进了下面的循环，佣金行就被
         *    置成 `settled`；此时再判「不可收款」，钱要么沉默地丢（记 settled 不入账），
         *    要么抛错把 `settlePending` 的**整批单事务**回滚、连累当天的**所有团长**。
         *    这里提前 `continue` ⇒ 佣金行**留在 `pending`** ⇒ 下一次跑批/补跑自动再拾起
         *    （本方法天然可重入），同时把原因推进 `skippedReasons` 交运营人工处理
         *    ——「留待人工队列」的具体形态就是这条 pending 队列本身，不需要新表。
         */
        const leaderUser = Number(leader.userId);
        if (!(await this.payee.canReceiveMoney(leaderUser, m))) {
          skipped += list.length;
          skippedReasons.push(
            `团长 #${leaderId}（用户 #${leaderUser}）已注销，` +
              `${list.length} 条佣金留在 pending 未入账（入账即成为永远提不出来的钱，请人工核实）`,
          );
          continue;
        }

        const credits: CommissionCredit[] = [];
        const now = new Date();
        for (const r of list) {
          const upd = await m
            .createQueryBuilder()
            .update(Commission)
            .set({ status: 'settled', settledAt: now })
            .where('id = :id', { id: Number(r.id) })
            .andWhere('status = :st', { st: 'pending' })
            .execute();
          if ((upd.affected ?? 0) === 0) {
            skipped += 1; // 并发下已被别处入账
            continue;
          }
          credits.push({
            orderNo: r.orderNo,
            amount: Number(r.amount),
            quantity: Number(r.quantity),
            // 快照取自佣金行本身（补账时团长等级可能已变）
            rate: Number(r.rate),
            level: r.leaderLevel,
            channel: r.payoutChannel ?? undefined,
            remark: `佣金入账（补结算）${levelLabel(r.leaderLevel)} ${(Number(r.rate) * 100).toFixed(0)}%`,
          });
        }

        if (!credits.length) continue;

        const credited = await this.creditCommissions(m, leader, credits);
        settled += credits.length;
        amountFen += credited.amountFen;
        quantity += credited.quantity;
        leaders.push({
          leaderId,
          leaderName: leader.realName ?? '',
          level: leader.level,
          settled: credits.length,
          amountFen: credited.amountFen,
          quantity: credited.quantity,
        });

        // 通知种子（**只收集，不入队** —— 事务还没提交，此时入队可能发出「假入账」通知）
        notices.push({
          mealDate: this.commonMealDate(list, date),
          leaderId,
          settledCount: credits.length,
          amountFen: credited.amountFen,
        });
      }
    });

    // ⭐ 入队必须在**事务提交之后**：事务若回滚，钱没入账却已发通知 = 退款链路同款「说不清」。
    const notifyQueued = await this.enqueueSettleNotices(notices);

    return {
      date,
      scanned: rows.length,
      settled,
      skipped,
      amountFen,
      quantity,
      leaders,
      notifyQueued,
      skippedReasons,
      note: COMMISSION_SETTLE_NOTE,
    };
  }

  /**
   * 派发「佣金入账通知」任务（**入队失败绝不影响入账结果**）
   *
   * 逐个团长入队：某一条失败只影响那一个人（`enqueue` 单个抛错不中断整批），
   * 且失败必须**喊出来** —— 入账已发生、通知没发，是运营需要知道的状态。
   *
   * @returns 成功入队的条数（`< notices.length` 说明有团长收不到通知）
   */
  private async enqueueSettleNotices(notices: SettleOrdersPayload[]): Promise<number> {
    let queued = 0;
    for (const n of notices) {
      try {
        await this.queue.enqueue('settle-orders', n);
        queued += 1;
      } catch (e) {
        this.logger.error(
          `⚠️ 佣金入账通知入队失败（团长 #${n.leaderId}，${n.mealDate}）：` +
            `${e instanceof Error ? e.message : String(e)} —— 该团长收不到入账通知（**入账本身已完成**）`,
        );
      }
    }
    return queued;
  }

  /**
   * 团长本次入账的归属出餐日（用于通知文案）
   *
   * 正常路径下 D35 的 `date` 必填且与佣金行一致（跑批由 `ScheduleService` 推导「昨日」），
   * 只有**手动补跑不带日期**时才会出现「一个团长跨多个出餐日」。
   * 那种情况下取**最近的一天**并沿用批次 `date`：通知文案只需要一个日期，
   * 精确到日的明细在小程序佣金页里（那里按 `meal_date` 完整展示）。
   */
  private commonMealDate(list: Commission[], batchDate: string | null): string {
    const dates = [...new Set(list.map((r) => String(r.mealDate)))].sort();
    if (dates.length === 1) return dates[0];
    return batchDate ?? dates[dates.length - 1] ?? '';
  }

  /**
   * 投递一条「佣金入账通知」（**由队列消费者调用**，M4-3）
   *
   * ## 为什么通知逻辑在这里，而不在消费者里
   *
   * `leader → userId → openid` 的换算是**本模块的数据**（消费者不该为了发一条通知
   * 去 `forFeature` 团长表）；且这条文案的变量必须与
   * `MESSAGE_TEMPLATE_SPECS.commission_settled` 的白名单一致 —— 两者放同一个仓库层级
   * 才好一起改。消费者只做「拿到载荷 → 调本方法」（与 `order-paid` 调 `markPaid`
   * 完全同构）。
   *
   * ## 三种结局（**抛错 = 需要重试**，见 `queue.types.ts` 处理器契约）
   *
   * | 情况 | 处理 |
   * |------|------|
   * | 团长档案不存在 | WARN 后**正常结束**（脏数据，重试三次也不会有档案） |
   * | 场景未启用 / 缺模板 ID | `notify()` 返回 `delivered=false`，**正常结束**（如实状态，不是失败） |
   * | 查库异常 | 抛出 → 队列退避重试 |
   *
   * ⚠️ 通知**失败不重试到天荒地老**：重试三次仍投不出去 → 进死信 + 写
   *    `ab_operation_log`（`module=queue`），由运维看，而不是无限重推骚扰用户。
   */
  async notifySettled(payload: SettleOrdersPayload): Promise<void> {
    const leader = await this.teamLeaderRepo.findOne({ where: { id: Number(payload.leaderId) } });
    if (!leader) {
      this.logger.warn(
        `入账通知跳过：团长 #${payload.leaderId} 档案不存在（${payload.mealDate}，` +
          `${payload.settledCount} 笔）—— 入账已完成，仅通知无处可发`,
      );
      return;
    }

    const amount = money(payload.amountFen / 100) ?? '0.00';
    try {
      const r = await this.message.notify({
        scene: 'commission_settled',
        userId: Number(leader.userId),
        page: NOTIFY_PAGES.leaderCommission,
        variables: {
          mealDate: payload.mealDate,
          amount,
          settledCount: String(payload.settledCount),
        },
        wxData: {
          mealDate: { value: payload.mealDate },
          amount: { value: amount },
          settledCount: { value: String(payload.settledCount) },
        },
      });
      if (!r.delivered) {
        this.logger.log(`入账通知未投递（团长 #${payload.leaderId}）：${r.reason ?? '-'}`);
      }
    } catch (e) {
      // `MessageService.notify()` 已承诺不抛异常，此处兜底只为「通知永远不会
      // 变成队列任务失败」——否则一次通知故障会白跑三次重试再进死信。
      this.logger.warn(
        `入账通知异常（团长 #${payload.leaderId}）：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}

/** 等级中文名（`LEADER_LEVEL_META` 查表 miss 时回落 key 本身） */
/** `ab_commission.status` → 中文文案（服务端唯一来源，端上不自造） */
export const COMMISSION_STATUS_LABEL: Record<string, string> = {
  pending: '待入账',
  settled: '已入账',
  cancelled: '已冲销',
};

/** `ab_commission.type` → 中文文案（`reversal` 是退款冲销，金额为负） */
export const COMMISSION_TYPE_LABEL: Record<string, string> = {
  normal: '正常计佣',
  reversal: '退款冲销',
};

/** 金额归一（DB 的 DECIMAL 跨驱动类型不一致 → 一律整数分） */
function amountFenOf(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** `ab_balance_log.type` → 中文文案（**服务端唯一来源**，端上不自造） */
export { BALANCE_LOG_TYPE_LABEL };

export function levelLabel(level: string): string {
  return LEADER_LEVEL_META[level as LeaderLevel]?.label ?? level;
}

/**
 * 统计区间（含首含尾）
 * ⚠️ `ab_commission.meal_date` 为 DATE 字符串，`Between` 即 `>= from AND <= to`。
 * 月份边界委托 `common/utils/time.monthRangeOf` —— 晋级审计（C2 月单）与
 * 佣金明细必须用同一套月区间，故不在本文件重复实现。
 */
export function monthOrDayRange(
  base: string,
  range: 'day' | 'month',
): { from: string; to: string } {
  if (range === 'day') return { from: base, to: base };
  return monthRangeOf(base);
}

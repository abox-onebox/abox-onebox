import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';

import { LEADER_LEVEL_META, LeaderLevel, LeaderStatus } from '@abox/shared-types';

import { BizConfigService } from '../../common/services/biz-config.service';
import { isLeaderActive } from '../../common/utils/leader-scope';
import { logLeaderStatusChange } from '../../common/utils/leader-status-log';
import {
  addDays,
  bjMinuteText,
  daysBetween,
  monthRangeOf,
  now,
  toBjIso,
  todayBj,
} from '../../common/utils/time';
import { Commission } from '../../database/entities/finance.entity';
import { TeamLeader } from '../../database/entities/leader.entity';
import { NOTIFY_PAGES } from '../admin/template/message-template.specs';
import { MessageService } from '../message/message.service';
import { LeaderInviteService } from './invite.service';
import { LeaderLevelService } from './level.service';

/** 单次审计结果（供 e2e / 日志观测） */
export interface PromotionAuditResult {
  leaderId: number;
  /** 审计前的等级 */
  before: string;
  /** 审计后的等级（未升级则与 before 相同） */
  after: string;
  /** 是否发生了升级 */
  promoted: boolean;
  /** 本次实算的当月完成份数（已落表） */
  monthOrders: number;
  /** 本次实算的介绍转正数（已落表） */
  invitedFormalCount: number;
  /** 审计后的当前费率（随 `after` 联动；未升级时 = 原费率），供调用方直接回显 */
  rate: number;
  /** 是否因本次审计把「被邀请人已转正」标记为真并回写了邀请人 */
  formalFlipped: boolean;
  /** 链式晋级：邀请人（如有）的审计结果 */
  inviterAudit?: PromotionAuditResult;
}

/** 链式晋级最大递归深度（防数据环：A 邀请 B、B 又邀请 A） */
const MAX_CHAIN_DEPTH = 4;

/**
 * 见习期长度（天）—— 自「最近一次出单」或「建档」起算，超期即停职
 *
 * ⚠️ 失效判定（`expireTrainees`）与到期预警（`warnExpiringTrainees`）**必须**共用它：
 *    两处各写一个 30，改一处漏一处就会出现「预警说还剩 5 天、其实今天已经失效」
 *    这种最难解释的不一致。
 */
export const TRAINEE_EXPIRE_DAYS = 30;

/**
 * 到期预警提前天数 —— 恰好剩这么多天时提醒**一次**
 *
 * 取 7 天（一个完整周盒周期）：够他安排一次促单，又不会早到被遗忘。
 */
export const TRAINEE_WARN_DAYS = 7;

/**
 * 见习到期基准（起算日 → 到期日 → 剩余天数）—— **全仓唯一算法**
 *
 * ## 为什么必须抽出来（2026-11-25）
 *
 * 此前这套算法在 `expireTrainees()`（停职）和 `warnExpiringTrainees()`（预警）里
 * **各写了一遍**，靠注释约束「两处必须同源」。2026-11-25 要给团长端加「见习还剩几天」
 * 倒计时横幅时，如果端上再算一遍，就是**第三份**——三份里的任何一份漂移，都会变成
 * 「横幅说还剩 5 天、其实今天已经停职」这种谁也解释不清的分裂。
 *
 * 故收为一个模块级纯函数：**不依赖 DI、不计时区**，服务与控制器都能直接调用。
 *
 * ## 起算点
 * `lastOrderAt ?? createdAt` —— 从未出单者从建档起算。⚠️ 这是 C2 的既定口径，
 * 不能改成「加入当天」或「首次出单日」。
 *
 * ## 为什么用北京日历日差而不是毫秒
 * 见 `common/utils/time.ts::daysBetween` 的注释：`lastOrderAt` 是 23:50 还是 00:10
 * 对「还剩几天」没有区别，按毫秒算会让同一个人在第 7 天某些小时算 6 天、另一些算 7 天。
 */
export interface TraineeDeadline {
  /** 起算日（北京日期 `YYYY-MM-DD`）= 最近出单日，从未出单则取建档日 */
  anchorDate: string;
  /** 到期日（北京日期） */
  deadline: string;
  /**
   * 剩余天数 = `deadline − 今天`（北京日历日差）
   * - `> 0`：还有这么多天
   * - `= 0`：今天就是最后一天（下一次 03:00 跑批会停职）
   * - `< 0`：已过期（正常流程下此时已被停职，不应再出现在 ACTIVE 名单里）
   */
  daysLeft: number;
}

/**
 * @param leader 需要至少含 `lastOrderAt` / `createdAt`（实体或任意形状均可）
 * @param at     参照时刻（默认当前时刻；单测可构造任意时间轴）
 * @param expireDays 见习期长度（默认 `TRAINEE_EXPIRE_DAYS`；跑批测试会传短周期）
 */
export function traineeDeadline(
  leader: { lastOrderAt?: Date | string | null; createdAt?: Date | string | null },
  at: Date = now(),
  expireDays: number = TRAINEE_EXPIRE_DAYS,
): TraineeDeadline | null {
  const raw = leader.lastOrderAt ?? leader.createdAt;
  if (!raw) return null;
  const anchor = new Date(raw);
  // ⚠️ `toBjIso()` 内部调 `toISOString()`，对 **Invalid Date 会抛 RangeError**（不是返回 null）。
  //    库里 `created_at` 理应非空，但这个函数还会被端上倒计时路径调用 ——
  //    一条脏数据不该让整个工作台 500，故显式挡掉。
  if (Number.isNaN(anchor.getTime())) return null;
  const anchorIso = toBjIso(anchor);
  if (!anchorIso) return null;
  const anchorDate = anchorIso.slice(0, 10);
  const deadline = addDays(anchorDate, expireDays);
  return { anchorDate, deadline, daysLeft: daysBetween(todayBj(at), deadline) };
}

/**
 * 团长晋级审计（C2 · M2-2.9「推荐裂变与晋级审计」）
 *
 * 【为什么需要它】
 *   等级与费率是**结果**，不是输入：`ab_team_leader.level / commission_rate` 必须由
 *   「当月完成份数 + 介绍转正数」**推导**并落表。缺了本服务，`resolveLevel` 只是
 *   一个没人调用的纯函数 —— P16 的进度条会永远停在种子值。
 *
 * 【口径（唯一来源：@abox/shared-types 的 resolveLevel）】
 *   · **月单** = 当自然月 `ab_commission` 的份数合计（按 `meal_date` 归月）
 *     —— 佣金行是按「实发份数」落的（剔除退款），故月单天然等于 C2 语义的
 *        「本月已完成份数」，无需再 JOIN 订单表。
 *     ⚠️ 反向冲销行（M3 `reversal.service`）必须以**负数量**落库，否则本口径会虚高，
 *        故此处显式做 `type='reversal' → -quantity` 折算，不依赖写入方记得取负。
 *   · **介绍转正数** = `ab_leader_invite` 中「本人邀请 且 已达正式及以上」的条数；
 *     与 `ab_team_leader.invited_formal_count`（后台可人工修正）**取大**，
 *     与 L16 的呈现口径一致（否则「能看到晋级却升不了级」）。
 *   · **只升不降**：`resolveLevel` 不满足条件时返回见习，若直接落表会把首席降成见习。
 *     本服务只在 `target` 严格高于当前等级时升级；降级只由 `leader-expire.task`
 *     （见习 30 天未促单）与后台人工操作触发。
 *
 * 【链式晋级】被邀请人升到「正式」及以上时，邀请人的「介绍转正数」+1，
 *   邀请人可能因此**立刻满足**更高一级的门槛（月单 或 介绍转正数） —— 故回写后递归审计邀请人
 *   （深度上限 `MAX_CHAIN_DEPTH`，防数据环）。
 *
 * 【幂等】全部按当前值重算后**条件更新**，重复执行结果一致；不产生重复流水。
 */
@Injectable()
export class LeaderPromotionService {
  private readonly logger = new Logger('LeaderPromotion');

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
    private readonly inviteService: LeaderInviteService,
    private readonly levelService: LeaderLevelService,
    private readonly bizConfig: BizConfigService,
    private readonly message: MessageService,
  ) {}

  /**
   * 当月已完成份数（C2「月单」）
   *
   * ## ⭐ 口径一：`pending` + `settled` 都要算（2026-09-17 · M4-2 两段式定稿）
   *
   * ⚠️ 原先只算 `status='settled'`。两段式（计佣写 `pending` → T+1 02:00 入账）上线后，
   *   若继续只算 `settled`，**一个纯资金动作会把一条业务判定拖慢一天**：团长 T 日
   *   确认的 30 单已让 `month_orders` 达标，却要等 T+1 02:00 入账才被认定为「金牌」。
   *   而「月单」问的是**本月促成了多少单**（事实），不是「多少钱已入账」（钱）。
   *   仍**排除** `cancelled`（佣金被冲销 = 该单退款，事实已不成立）。
   *
   * ## ⭐ 口径二：只数 `type='normal'` 且未被冲销的行（同批修真 bug）
   *
   * 原实现是 `SUM(CASE WHEN type='reversal' THEN -quantity ELSE quantity END)`，
   * 配合 `status='settled'` 过滤 —— **两者互相抵消不掉，反而重复计**：
   *   · 冲销时 `reverseCommission` 会把**原行**置 `cancelled`（→ 被 status 条件排除，−q）
   *   · 同时写一条 `type='reversal'`、`quantity` **为负**的冲销行（`-q`）
   *   · 而 CASE 里 `-c.quantity` 把负号**又翻正**（`+q`）
   * 净效果：退款单被排除后又加了回来 —— **月单不降反平**，团长可以靠退款单把
   * `month_orders` 刷到达标线而晋级（C2 是真金白银的费率提升）。
   *
   * 修法：本方法只回答「**本月有几份有效订单**」，故只取正常行、且已被冲销的行
   * 自然被 `status` 排除；**冲销行整体不参与计数**（钱的反向已由「原行被排除」体现，
   * 再加一条负数量就是重复扣）。写成 `type='normal'` + `status IN (pending, settled)`
   * 是**单一真相**的表述 —— 不要再引入按 `type` 分叉的 CASE。
   *
   * ⚠️ 判据：凡以 `ab_commission.status` 为条件的统计，先问「**它统计的是事实还是钱**」；
   *    事实类（单数、份数、活跃度）不看资金状态、也不能把冲销行当独立事件累加，
   *    钱类（余额、待入账）才看状态。
   *
   * @param at 归月基准（缺省今日）；e2e 可用它构造确定性断言
   */
  async monthOrdersOf(leaderId: number, at: string = todayBj()): Promise<number> {
    const { from, to } = monthRangeOf(at);

    const raw = await this.dataSource
      .getRepository(Commission)
      .createQueryBuilder('c')
      .select('COALESCE(SUM(c.quantity), 0)', 'qty')
      .where('c.teamLeaderId = :id', { id: leaderId })
      // ⭐ 只数正常行；已被冲销的原行为 cancelled、冲销行为 reversal，两者都排除
      .andWhere("c.type = 'normal'")
      /**
       * ⭐ **只数「服务他人」的佣金行**（2026-12-03 新增 · 自购解锁返点）
       *
       * 团长解锁自购返点后，本人订单也会写 `ab_commission` 行
       * （`source = 'self_unlocked'`）。若把它们算进「月单」，就打开了原本被
       * 「自购不计佣」封死的那条刷级通道 —— **拉一个小号下几单解锁，
       * 之后自己反复下单就能把 `month_orders` 刷到首席（12% 费率）**，
       * 而这正是 `isSelfPurchase` 当初要挡的事（《缺陷与陷阱》同族：判据收口在一处，
       * 统计口径在另一处漏开一个口子，钱就按错档发）。
       *
       * ⚠️ 写成**白名单** `source = 'normal'`，不是黑名单 `<> 'self_unlocked'`：
       *    将来若再加第三种来源（如活动奖励佣），白名单自动把它排除在外，
       *    黑名单会静默地把它算进月单 —— 一个「新来源默认算进晋级」的陷阱。
       */
      .andWhere("c.source = 'normal'")
      .andWhere('c.status IN (:...st)', { st: ['pending', 'settled'] })
      .andWhere('c.mealDate BETWEEN :from AND :to', { from, to })
      .getRawOne<{ qty: number | string }>();

    return Math.max(0, Number(raw?.qty ?? 0));
  }

  /**
   * 审计一个团长：实算指标 → 落表 → 必要时升级 → 必要时回写邀请人并**链式**审计
   *
   * @param leaderId  `ab_team_leader.id`（不是 user_id）
   * @param depth     内部使用，限制链式递归
   * @param opts.notify
   *   升级时**是否推送晋级通知**（缺省 `true`）。
   *
   *   ## 为什么默认发、却必须留一个关闭口
   *
   *   晋级 = 佣金率上涨，是本系统里**唯一纯好消息的自动状态翻转**，团长必须知道。
   *   但有两个场景不能发：
   *   ① **L22 团长自己点「重新核算晋级进度」**（`team-leader.controller.ts`）——
   *      升级结果当场显示在他屏幕上，再推一条微信是重复打扰；
   *   ② 后台/脚本的**批量重算**（`auditAll` 用于修数据）—— 一次扫几百人，
   *      会给全体团长群发一遍「恭喜晋级」。此时调用方显式传 `false`。
   *
   *   ⚠️ 判据写成 `opts.notify !== false`（而不是 `=== true`）：漏传要发，
   *      这是刻意的默认值方向 —— **忘了传的代价是「多一条好消息」，
   *      而不是「团长永远不知道自己的费率变了」**。
   */
  async audit(
    leaderId: number,
    depth = 0,
    opts: { notify?: boolean } = {},
  ): Promise<PromotionAuditResult | null> {
    const leader = await this.leaderRepo.findOne({ where: { id: leaderId } });
    if (!leader) return null;

    /**
     * ⚠️ **停职者不进审计**（2026-12-04 修 · 此前只有注释、没有代码）
     *
     * 原注释写着「已停职者不再参与晋级（保留历史等级，复职时由 apply 重置为见习）」，
     * 而下一行只判了**存在性** —— 口径与实现相差一整句。
     *
     * 四个调用方里，危险的只有**链式递归**：被邀请人转正 ⇒ `audit(inviterLeaderId, depth+1)`
     * 不判在职 ⇒ 一位已停职的团长被晋级、`commission_rate` 从 8% 改写成 12%，
     * 而**后台复职（D21 `RESTORE`）明确「等级与费率保持原值」** ⇒ 从此按 12% 计佣。
     * （本人重新申请（L17）会把等级和费率一起重置为见习，那条路径不受伤 ——
     *  但"复职只有一条路"是错的假设，代价全在后台那条路上。）
     * 其余三个调用方本就安全：`auditAll()` 已按 `status: ACTIVE` 过滤，
     * 确认交付那两个入口传的是**刚刚成交的本人**（不在职根本走不到计佣）。
     *
     * 判据走 `isLeaderActive`（`common/utils/leader-scope.ts` 唯一实现）——
     * 不在这里手写 `status === ACTIVE`，那正是「同一判据两份表述」的老病根。
     *
     * 返回 `null` 的语义 = 「本次审计什么都没落表」，与「档案不存在」同一形状
     * （`PromotionAuditResult` 没有「跳过」这种半成品状态可表达）。调用方处置：
     * · `auditAll()` —— 统计的是 `promoted`，`null` 天然不计入，语义不变；
     * · 链式递归 —— 邀请人停职 ⇒ 链条到此为止，正是我们要的；
     * · L22 手动审计 —— 控制器把 `null` 转成 `20003`（不把 `data: null` 交给端上，
     *   端上会去读 `formalFlipped` 而炸在空对象上）。
     *
     * ⚠️ 「指标不落表」是刻意的：停职期间的月单/转正数不该被写成他的成绩。
     *    代价是有**已知残留**（复职后 `countFormal()` 会重算回来），
     *    详见下面邀请人 +1 那段注释 —— 本批不修，但必须让人看见。
     */
    if (!isLeaderActive(leader.status)) {
      this.logger.debug(`跳过审计：团长#${leaderId} 非在职（status=${leader.status}）`);
      return null;
    }
    const monthOrders = await this.monthOrdersOf(leaderId);
    const counted = await this.inviteService.countFormal(leaderId);
    const invitedFormalCount = Math.max(counted, Number(leader.invitedFormalCount));

    const target = this.levelService.resolve(monthOrders, invitedFormalCount);
    const promoted = this.levelService.isHigher(target, leader.level);
    const after = promoted ? target : leader.level;

    // 指标无条件落表（即便未升级）—— 「月单」「介绍转正数」是审计的**产物**，
    // 不落表则 P16 进度条只能用陈旧种子值（这正是 2.9 要补的「数据落表」）。
    const patch: Partial<TeamLeader> = {
      monthOrders,
      invitedFormalCount,
    };
    let rate = Number(leader.commissionRate);
    if (promoted) {
      rate = await this.bizConfig.commissionRate(after);
      patch.level = after;
      patch.levelUpdatedAt = new Date();
      patch.commissionRate = rate.toFixed(4);
    }

    await this.leaderRepo.save({ ...leader, ...patch });

    const result: PromotionAuditResult = {
      leaderId,
      before: leader.level,
      after,
      promoted,
      monthOrders,
      invitedFormalCount,
      rate,
      formalFlipped: false,
    };

    if (promoted) {
      this.logger.log(
        `晋级：团长#${leaderId} ${leader.level} → ${after}` +
          `（月单 ${monthOrders} / 介绍转正 ${invitedFormalCount}，费率 ${patch.commissionRate}）`,
      );
      if (opts.notify !== false) {
        await this.notifyPromoted(Number(leader.userId), leader.level, after, rate);
      }
    }

    // ---- 推荐关系回写：被邀请人达「正式及以上」→ 标记 is_formal 并给邀请人 +1 ----
    const flipped = await this.inviteService.markFormal(leader.userId, after as LeaderLevel);
    if (!flipped) return result;
    result.formalFlipped = true;

    const invite = await this.inviteService.findByInvitee(leader.userId);
    const inviterLeaderId = invite?.inviterLeaderId;
    if (!inviterLeaderId) return result; // 自荐申请无邀请人

    /**
     * 邀请人计数 +1（只增；重复审计不会重复加，因为 markFormal 只翻转一次）
     *
     * ## ⚠️ 邀请人不在职 ⇒ **不加**（2026-12-04）
     * 与「停职后产生的不发」同向。不拦会怎样：一位已停职的团长靠别人转正**躺着涨级**，
     * 复职时离更高一级只差这一条 —— 而这条是他在停职期间长出来的，等于停职不生效。
     * ⚠️ 别指望下面的递归 `audit()` 兜住：它现在会自己拦停职者，但那是**这行 +1 之后**
     *    才发生的事 —— 计数已经写进库了。故必须在写之前单独拦一次。
     *
     * ## ⚠️ 已知残留：`countFormal()` 会把停职期间转正的人**重算回来**（本批不修）
     *
     * 上面算 `invitedFormalCount` 用的是 `Math.max(countFormal(leaderId), leader.invitedFormalCount)`，
     * 而 `invite.service.ts::countFormal()` 只数 `ab_leader_invite.is_formal = 1` 的条数 ——
     * 它**不认停职区间**，只认「谁邀请的 + 是否已转正」。
     * ⇒ 停职期间转正的人，**复职后第一次审计就会被重新计进 `invitedFormalCount`**。
     *    本条守卫挡住的只是「停职当下那一笔 +1」，挡不住「复职后的重算」。
     *
     * 要彻底按停职区间切分，得改 `countFormal` 的统计口径（拿 `ab_leader_invite.formal_at`
     * 比对这位团长的停职区间，只数区间外的）—— 那是**独立一批**，本批不做。
     * 看到这里的人请勿以为已经修干净：**残留仍然存在，只是被写明了**。
     */
    const inviter = await this.leaderRepo.findOne({ where: { id: Number(inviterLeaderId) } });
    if (inviter && isLeaderActive(inviter.status)) {
      await this.leaderRepo.save({
        ...inviter,
        invitedFormalCount: Number(inviter.invitedFormalCount) + 1,
      });
    } else {
      this.logger.warn(
        `邀请人计数未 +1：inviterLeaderId=${inviterLeaderId} invitee=用户#${leader.userId} ` +
          `原因=${inviter ? `邀请人非在职(status=${inviter.status})` : '邀请人档案不存在'}`,
      );
    }

    if (depth + 1 < MAX_CHAIN_DEPTH) {
      // ⚠️ `opts` 必须**透传**：链式晋升里升的是**邀请人**，不是本人 ——
      //    漏传就等于「邀请人被升级了却收不到通知」，而这正是裂变链条上最该被强化的那一环。
      const inviterAudit = await this.audit(Number(inviterLeaderId), depth + 1, opts);
      if (inviterAudit) result.inviterAudit = inviterAudit;
    } else {
      this.logger.warn(
        `晋级链式审计已达深度上限（${MAX_CHAIN_DEPTH}），跳过邀请人 ${inviterLeaderId}`,
      );
    }

    return result;
  }

  /**
   * 批量审计（供定时任务使用）：只处理在职团长
   *
   * @returns 汇总计数
   */
  async auditAll(manager?: EntityManager): Promise<{ scanned: number; promoted: number }> {
    const repo = manager ? manager.getRepository(TeamLeader) : this.leaderRepo;
    const leaders = await repo.find({
      where: { status: LeaderStatus.ACTIVE },
      select: { id: true },
    });

    let promoted = 0;
    for (const l of leaders) {
      // ⚠️ 批量重算是修数据，不是逐人庆祝：一次扫几百人若按默认发通知，
      //    会群发一遍「恭喜晋级」——那些晋级可能已是几天前的事实，纯属骚扰。
      //    真正的业务触发点（确认分发 / 每日自动确认）走 audit() 的默认发。
      const r = await this.audit(Number(l.id), 0, { notify: false });
      if (r?.promoted) promoted += 1;
    }
    return { scanned: leaders.length, promoted };
  }

  /**
   * 见习团长 30 天未促单 → 取消资格（C2 · 停职）
   *
   * 判据：`level = trainee` 且 `status = 在职` 且北京日期差 `≥ 30 天`
   *（即预警文案承诺的失效日当天，由 03:00 跑批停职）。
   * ⚠️ `last_order_at` 为空（从未促单）视为**自建档时间起算** —— 否则「从未出过单」
   *    的见习团长会永久免于失效，与 C2 语义相反。
   *
   * @returns 被停职的团长 id 列表（幂等：重复执行第二次返回空）
   */
  async expireTrainees(days = TRAINEE_EXPIRE_DAYS, at: Date = now()): Promise<number[]> {
    // ⚠️ 与 warnExpiringTrainees 同源：**北京日期差**，不比毫秒。
    //    旧实现是 `anchor < now - 30*24h`：同一天 23:50 出的单，在次日 03:00 会被
    //    多留一天（日期差 30 但毫秒差只有 27h），而预警按日期算「恰好剩 7 天」
    //    已在 7 天前发出 —— 用户被告知 11-18 失效，实际 11-19 才停职。
    const trainees = await this.leaderRepo.find({
      where: { status: LeaderStatus.ACTIVE, level: LeaderLevel.TRAINEE },
    });

    const expiredIds: number[] = [];
    for (const t of trainees) {
      // ⚠️ 与 warnExpiringTrainees **同一函数**（`traineeDeadline`）：旧实现各写一遍，
      //    靠注释约束同源；抽成纯函数后，改一处即两处一起改。
      const dl = traineeDeadline(t, at, days);
      if (!dl) continue;
      // `daysLeft > 0` 等价于旧判据 `daysBetween(anchorDate, today) < days`
      if (dl.daysLeft > 0) continue;

      /**
       * ⭐ **停职 + 状态留痕同事务**（2026-12-03）
       *
       * ## 为什么这条最容易漏、漏了最贵
       * 它是**跑批**：03:00 无人值守，失败只体现在日志里。若这里只改 `status` 不写留痕，
       * 该团长最后一条状态记录仍是「在职」⇒ 佣金判据 `isLeaderActiveAt` 会回答「在职」
       * ⇒ 此后**所有交付照发**。而日志表里**有记录、看起来自洽**，
       * 对账时完全看不出问题 —— 正是「钱发错但事后查不出来」的形状。
       *
       * ## 为什么逐人开事务（而不是整批一个）
       * 原实现是逐条裸 `save()`；本批要求「状态写 + 留痕同生共死」，故每个团长一个事务。
       * 不把整批包成一个大事务是刻意的：一人失败不该把已经停职成功的几十人一起回滚
       * （回滚后他们的 `status` 变回在职、留痕也一起消失，下一轮跑批再判一次即可 ——
       * 但「已经发出的停职通知」收不回来，会变成「通知了但没停」）。
       *
       * `changed_at` 取本次跑批的 `at`（同一批人同一个时刻），不是逐人 `new Date()`：
       * 判据问的是「那一刻在不在职」，同一批停职就应该是同一个边界时刻。
       */
      await this.dataSource.transaction(async (m) => {
        // ⚠️ 这里不需要 `affected` 守卫：`save()` 是真写，且 `t` 来自上面
        //    `where: { status: ACTIVE }` 的查询，`save` 之后必定是「1 → 2」的真变更。
        await m.getRepository(TeamLeader).save({ ...t, status: LeaderStatus.SUSPENDED });
        await logLeaderStatusChange(m, {
          leaderId: Number(t.id),
          fromStatus: t.status,
          toStatus: LeaderStatus.SUSPENDED,
          changedAt: at,
          /**
           * ⚠️ 文案要能**独立还原**这件事：三个月后没人能从「NULL + 空 reason」
           * 看出这是**谁**、**按哪条规则**停了谁的职。故写清「见习 30 天到期 + 自动停职」。
           */
          reason: `C2 见习 30 天到期自动停职：见习期内 ${days} 天未促成订单（每日 03:00 跑批）`,
          /** 跑批没有后台操作人 —— 如实留空（`ab_operation_log` 同款约定），不伪装成管理员操作 */
          operatorAdminId: null,
        });
      });
      expiredIds.push(Number(t.id));
      // ⚠️ 通知**失败不得中断跑批**：一个人发不出去，不该让后面几十个人全都
      //    留在一个「已经在停职中却不知道」的状态里。故单独 try 住、只记日志。
      try {
        await this.notifySuspended(Number(t.userId), `见习期内 ${days} 天未促成订单`, at);
      } catch (e) {
        this.logger.warn(
          `停职通知发送失败（团长#${t.id}，停职本身已生效）：${(e as Error).message}`,
        );
      }
    }

    if (expiredIds.length) {
      this.logger.warn(`见习失效：${expiredIds.length} 名团长已停职（${days} 天未促单）`);
    }
    return expiredIds;
  }

  /**
   * 见习到期预警：找出「恰好还剩 `withinDays` 天到期」的见习团长，逐个提醒
   *
   * ## 为什么判据是「恰好等于」而不是「小于等于」
   *
   * 小于等于会让最后 7 天**每天**发一条 —— 那是骚扰，而且第二天就被无视。
   * 恰好等于 7 天，天然做到「这辈子只发一次」，不需要额外记「发过没发过」的状态。
   *
   * ⚠️ 代价：若某天任务没跑（服务停机 / 锁未释放），这个人就**收不到**预警，
   *    只能等 7 天后的停职通知兜底。这个取舍是刻意的 ——
   *    「偶尔漏一条提醒」比「连续 7 天每天提醒一次」代价小得多。
   *
   * ⚠️ 起算点必须与 `expireTrainees()` **完全同源**（`lastOrderAt ?? createdAt`）：
   *    否则会出现「预警说还有 7 天、失效判据说已经过期」这种谁也解释不清的分裂。
   *
   * @returns 真正发送成功的条数（未启用 / 额度耗尽都不计入）
   */
  async warnExpiringTrainees(withinDays = TRAINEE_WARN_DAYS, at: Date = now()): Promise<number> {
    const today = todayBj(at);
    const trainees = await this.leaderRepo.find({
      where: { status: LeaderStatus.ACTIVE, level: LeaderLevel.TRAINEE },
    });

    let sent = 0;
    for (const t of trainees) {
      // ⚠️ 与 `expireTrainees` **同一函数**：判据「恰好剩 N 天」与「已满 N 天停职」
      //    必须由同一份起算点 / 到期日算出，否则会出现「预警说还有 7 天、失效判据
      //    说已经过期」这种谁也解释不清的分裂。
      const dl = traineeDeadline(t, at);
      if (!dl) continue;
      if (dl.daysLeft !== withinDays) continue;

      const { anchorDate, deadline } = dl;

      /**
       * 文案要说「多久没出单」，**不能说「还差几单」** ——
       * 失效判据是「30 天没有新订单」，与「月度份数没到 30 单」是两件不同的事：
       * 一个首席团长一个月做 5 单照样合规，一个刚上任的见习做 40 单也可能因为
       * 集中在某一天而逼近「30 天无单」。说错这一句，通知就变成了假信息。
       */
      const silentDays = daysBetween(anchorDate, today);
      const title = t.lastOrderAt ? `已 ${silentDays} 天没有新订单` : '上任后一直没有订单';

      try {
        const r = await this.message.notify({
          scene: 'trainee_expiring',
          userId: Number(t.userId),
          // 落工作台：他要看的是「今天有没有团可推」和分享入口，不是佣金明细
          page: NOTIFY_PAGES.leaderWorkbench,
          wxData: {
            noticeTitle: { value: title.slice(0, 20) },
            // 日期口径下 deadline 就是失效日；跑批在当日 03:00 执行，
            // `time` 关键词用 00:00 标定「哪一天」，不要误读成 0 点整停职
            deadlineAt: { value: `${deadline} 00:00` },
          },
          variables: { noticeTitle: title, deadlineAt: deadline },
          dedupeKey: `trainee-warn:${t.id}:${deadline}`,
        });
        if (r.ok) sent += 1;
      } catch (e) {
        this.logger.warn(`到期预警发送失败（团长#${t.id}）：${(e as Error).message}`);
      }
    }

    if (sent) {
      this.logger.log(`见习到期预警：已提醒 ${sent} 名团长（距失效 ${withinDays} 天）`);
    }
    return sent;
  }

  // ==========================================================================
  // 通知投递（2026-11-18 · 团长激活三件套）
  //
  // ## 为什么发通知的代码要收敛到这两个私有方法
  //
  // 晋级有两个触发源（确认分发 / 每日自动确认），停职也有两个（见习期满 / 后台手动）。
  // 每个调用点各自拼一遍 `wxData`，迟早出现「同一件事在两个入口写成两句话」——
  // 与 `cutoffAtText` 被提取进 `time.ts` 是同一个理由（单一实现，不许有第二份）。
  //
  // ## ⚠️ 三条共同纪律
  //
  // 1. **绝不影响主流程**：`MessageService.notify()` 本身承诺不抛异常，但模板表查询
  //    仍可能抛 DB 错。调用方各自 try 住，失败只记 WARN —— 通知是增强，不是业务。
  // 2. **必须带 `dedupeKey`**：同一件事可能经由多个入口触发（见各方法内注）。
  // 3. **`thing` 关键词限 20 字符**：超长微信直接 `47003`，故统一 `slice(0, 20)` 截断。
  // ==========================================================================

  /**
   * 晋级通知（涨钱的事，团长必须知道）
   *
   * @param at 生效时刻；缺省取当前时刻（`bjMinuteText` 按 UTC+8 格式化）
   */
  private async notifyPromoted(
    userId: number,
    before: string,
    after: string,
    rate: number,
    at: Date = now(),
  ): Promise<void> {
    const label = LEADER_LEVEL_META[after as LeaderLevel]?.label ?? after;
    const rateText = pctText(rate);
    // 「金牌团长 · 佣金10%」= 11 字，远未触及 20 字上限，但截断仍要留（等级名可配置）
    const title = `${label}团长 · 佣金${rateText}`.slice(0, 20);
    const effectiveAt = bjMinuteText(at);

    const r = await this.message.notify({
      scene: 'leader_promoted',
      userId,
      page: NOTIFY_PAGES.leaderCommission,
      wxData: {
        noticeTitle: { value: title },
        effectiveAt: { value: effectiveAt },
      },
      variables: { levelLabel: label, rateText, effectiveAt },
      // 同一人同一等级只发一次：链式审计 + 多入口触发之外的第二道保险
      dedupeKey: `promote:${userId}:${after}`,
    });

    if (r.delivered && !r.ok) {
      this.logger.warn(`晋级通知未送达（用户#${userId}，${before}→${after}）：${r.errMsg}`);
    }
  }

  /**
   * 停职通知（必须带上「怎么恢复」这条出路）
   *
   * ⚠️ 停职后 `LeaderGuard` 挡住所有团长端接口、端上 `isLeader` 变 false ⇒
   *    **底部导航的团长入口直接消失**。只说「你被停职了」等于宣布出局，
   *    故落地页指向申请页（`apply` 对停职者有复职分支，等级重置为见习）。
   */
  private async notifySuspended(userId: number, reason: string, at: Date): Promise<void> {
    const suspendedAt = bjMinuteText(at);
    const title = reason.slice(0, 20);

    const r = await this.message.notify({
      scene: 'leader_suspended',
      userId,
      page: NOTIFY_PAGES.leaderApply,
      wxData: {
        noticeTitle: { value: title },
        suspendedAt: { value: suspendedAt },
      },
      variables: { reasonText: reason, suspendedAt },
      dedupeKey: `suspend:${userId}`,
    });

    if (r.delivered && !r.ok) {
      this.logger.warn(`停职通知未送达（用户#${userId}）：${r.errMsg}`);
    }
  }

  /**
   * 供**其他模块**在「运营手动停职」时复用同一条文案与落地页
   *
   * `leader-admin.service.ts` 的 `audit.SUSPEND` 与见习期满自动停职是两回事，
   * 但团长看到的东西必须**一模一样** —— 所以它不能自己拼一份 `wxData`。
   */
  async notifySuspendedFor(userId: number, reason: string): Promise<void> {
    await this.notifySuspended(userId, reason, now());
  }
}

/**
 * 费率 → `8%` / `8.5%` / `12%`
 *
 * ⚠️ 不能用 `replace(/\.?0+$/, '')` 收尾零：`'10.00'` 会被吃成 `'1'`（经典坑），
 *    必须分两步 —— 先删尾零，再删可能残留的小数点。
 */
function pctText(rate: number): string {
  const s = (rate * 100).toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  return `${s}%`;
}

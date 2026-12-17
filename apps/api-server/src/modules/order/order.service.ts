import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm';

import type {
  CancelOrderResult,
  CreateOrderResult,
  OrderDetailResult,
  OrderListItem,
  OrderTimelineNode,
} from '@abox/shared-types';
import { OrderStatus } from '@abox/shared-types';
import { PAGE_DEFAULT } from '@abox/shared-types';
import { LeaderStatus } from '@abox/shared-types';
import { CANCEL_REASON_TIMEOUT_UNPAID, CANCEL_SOURCE } from '@abox/shared-types';

import { ErrorCode } from '../../common/constants/error-code';
import { BizException } from '../../common/exceptions/biz.exception';
import { BizConfigService } from '../../common/services/biz-config.service';
import { LeaderLookupService } from '../../common/services/leader-lookup.service';
import { OrderAvailabilityService } from '../../common/services/order-availability.service';
import { UserPayeeService } from '../../common/services/user-payee.service';
import { blindBoxView } from '../../common/utils/blind-box';
import { maskPhone } from '../../common/utils/crypto';
import {
  isLeaderActive,
  isSelfLeader,
  leaderServesBuilding,
  pickContactLeader,
} from '../../common/utils/leader-scope';
// ⚠️ M4-3：`genRefundNo` 已随「退款单建单下沉到 `RefundService.buildRefundRow`」一并移除
//    —— 本模块不再自己造退款单号（第二份实现必然漂移）
import { genOrderNo } from '../../common/utils/order-no';
import { stampCompletedAt } from '../../common/utils/order-transition';
import { normalizePage, paginate, PageResult } from '../../common/utils/response';
import {
  cutoffAtOf,
  isAfterCutoff,
  isOrderable,
  now as nowTime,
  payExpireAt,
  toBjIso,
  todayBj,
  tomorrowBj,
} from '../../common/utils/time';
import { currentTimeline, formatTimeOfDay } from '../../common/utils/order-timeline';
import { Building } from '../../database/entities/building.entity';
import { Balance, BalanceLog } from '../../database/entities/finance.entity';
import { TeamLeader } from '../../database/entities/leader.entity';
import { MealAssignment, SetMealItem } from '../../database/entities/meal.entity';
import { Order, PaymentLog, Refund } from '../../database/entities/order.entity';
import { OperationLog } from '../../database/entities/system.entity';
import { Item, Supplier } from '../../database/entities/supplier.entity';
import { User } from '../../database/entities/user.entity';
import { WX_PAY_PROVIDER, WxPayProvider } from '../../providers/wx-pay/wx-pay.provider';
import { RefundApplyPayload } from '../../queues/queue-payloads';
import { RatingService } from '../rating/rating.service';
import { CommissionService } from '../finance/commission.service';
import type { AccrueForOrdersResult } from '../finance/commission.service';
import { RefundService } from '../finance/refund.service';
import { LeaderPromotionService } from '../team-leader/promotion.service';
import { CouponService } from '../coupon/coupon.service';
import { buildTimeline, explainSelfCancelBlock, userStatusText } from './order-state-machine';
/**
 * ⭐ 2026-12-03：自动兜底与手动确认（L9）**共用同一判据**
 *
 * 直接 import 判据文件本身（`leader-confirm-gate.ts`），而不是从
 * `leader-order.service` 的 re-export 转一手 —— 判据的**唯一真源**就是那个文件，
 * 少一层中转就少一处可能被改歪的地方（且那个文件不拖 NestJS 依赖链，单测便宜）。
 */
import { canLeaderConfirm, CONFIRMABLE_FROM_STATUSES } from './leader-confirm-gate';
import { CancelOrderReqDto, CreateOrderReqDto } from './dto/order.dto';

/** 元 → 分（金额跨层只在 service 边界换算一次） */
const toFen = (yuan: number | string): number => Math.round(Number(yuan) * 100);
/** 分 → 元（两位小数字符串，落 DECIMAL 列） */
const toYuanStr = (fen: number): string => (fen / 100).toFixed(2);

/** 截单出参（`cutoffByDate` · 跑批与手动补跑共用同一形状） */
export interface CutoffByDateResult {
  date: string;
  /** ① 未支付兜底取消 */
  autoCancelled: { count: number; orderNos: string[]; releasedBalanceFen: number };
  /** ② 已支付锁定 */
  locked: { count: number; orderNos: string[]; totalQuantity: number };
  /** ③ 备料量定格（按楼群） */
  soldByGroup: Array<{ buildingGroupId: number; quantity: number }>;
  totalSoldQuantity: number;
}

/** 自动确认兜底出参（`autoConfirmByDate` · 跑批与手动补跑共用同一形状） */
export interface AutoConfirmByDateResult {
  date: string;
  /**
   * 本次推进为 `completed` 的**归属单**数（走 `byLeader` 那条路径）。
   *
   * ⚠️ 不含孤儿单 —— 孤儿单的收口数看 `orphanConfirmed`（两段分支，两个计数）。
   * `commissionFen` / `leaders` 则**两条路径都算**（钱只有一个真相）：
   * 自购孤儿单一计佣，它的金额会进 `commissionFen`，但单数仍记在 `orphanConfirmed`。
   */
  confirmedCount: number;
  /** 与 `confirmedCount` 同口径的份数（归属单）—— 见上一条的 ⚠️ */
  confirmedQuantity: number;
  /**
   * 本次**计佣**金额（分）—— 两段式：将于次日 02:00 入账，**不是已到账**。
   *
   * ⚠️ 两条路径合计：归属单 + **已解锁自购孤儿单**（2026-12-03 起后者也计佣）。
   *    只算前者会让「兜底确认」少报一笔真金白银 —— 对账时对不上。
   */
  commissionFen: number;
  /** 按团长拆分（运营最关心「谁被确认了多少」）—— 同一团长两条路径的结果**已合并成一行** */
  leaders: Array<{
    leaderId: number;
    leaderName: string;
    count: number;
    quantity: number;
    commissionFen: number;
  }>;
  /**
   * ⭐ **确认前的履约异常快照**：该出餐日到 14:00 仍**没走完正常送达流程**的订单。
   *
   * T 日 11:30 应已送达，到 14:00 仍停在 `paid`/`cut_off`/`cooked`/`delivering`
   * （以及本该在截单时被取消却还活着的 `pending_pay`），说明出餐或配送环节掉了链子。
   * 它回答的是「**这批货是不是没按正常流程送到**」，**不是**「有几单没确认」。
   *
   * ⚠️ **口径变更（2026-12-03）**：这些单里除 `pending_pay` 外，**本次会被系统兜底确认**，
   *    故本字段是「**确认之前**取下的事实快照」，值恒等于「14:00 时的异常面」，
   *    不会因为随后被确认而变 0 —— 否则运营永远看不见履约异常（顺序见
   *    `autoConfirmByDate` 方法头「异常快照必须早于确认」）。
   *    想知道「其中几单已被本次收口」，看 `abnormalConfirmed`。
   */
  notDelivered: { count: number; byStatus: Record<string, number>; orderNos: string[] };
  /**
   * 上述异常快照中，**本次被系统兜底推进为 `completed`** 的单数。
   *
   * 与 `notDelivered.count` 的差 = 仍需人工处理（典型：`pending_pay` 未付款不确认，
   * 退款流程中的单不在可确认集合内）。运营看「差值」才知道还有多少要人管。
   */
  abnormalConfirmed: number;
  /**
   * 无归属团长、但订单仍被确认完成的数量。
   *
   * 履约**已经发生**（货送到了），状态必须收口；但 `team_leader_id` 为空时**没有佣金对象**，
   * 故**不猜团长**（不按楼栋反推），只计数并告警 —— 佣金归零比佣金错付安全。
   *
   * ⭐ 2026-12-03：其中「**下单人本人系在职团长**」的那部分（自购单）现在**会计佣**
   * （自购返点解锁后）。计佣金额进 `commissionFen`，但本计数不区分两种情形 ——
   * 想知道哪几单计了钱，看 `ab_operation_log` 里这些单的 `snapshot.reason`
   * （「已收口并计佣」/「收口但不计佣」两种文案）。
   */
  orphanConfirmed: number;
  /**
   * ⭐ F-10：**「订单照收口、钱没计」的原因清单**（不静默跳过）
   *
   * 团长所属用户已注销（`ab_user.status = 3`）时，佣金一旦计出（甚至只是写 `pending`）
   * 就会在次日 02:00 变成一笔**提不出来的钱** —— 而提现是唯一的出钱口且必须过
   * `LeaderGuard`，注销身份过不去 ⇒ 钱永久悬空且**零提示**。
   *
   * ⚠️ 此时的处理是「**履约照记、佣金停住**」而不是「整批跳过、订单不收口」：
   *    这些单货已经送到（事实已经发生），不推 `completed` 会让它们**永久停在
   *    `delivered`** —— 与 #79「三个状态零写入点、订单永久停在 `cut_off`」同一形状，
   *    且每一轮跑批都会再跳过一次，永远自愈不了。这与本方法既有的
   *    `orphanConfirmed`（无归属团长：收口但不计佣）是同一个处置，只是原因不同，
   *    故**如实把原因报出来**让运营看得见，而不是混进 `orphanConfirmed` 里稀释掉。
   */
  skippedReasons: string[];
  /** 本次确认后触发晋级的团长（C2），供日志与端上展示 */
  promotions: Array<{ leaderId: number; from: string; to: string; rate: number }>;
}

/**
 * `syncFrozenBalance` 的**调用凭证**（κ 批次 · 2026-10-09 新增）
 *
 * 把原先只写在 `@param` 注释里的「调用方必须先做 CAS」变成**必填的入参形状**：
 * 不给 `manager` 编译不过（那条自开事务的死分支已删），不给 `versionBeforeCas` 也编译不过，
 * 给了错的则由方法内的断言在运行时拦住 —— 三层都堵在同一条不变量上。
 */
export interface FrozenSyncCasCtx {
  /** 调用方事务（本方法的一切读写都落在它里面，与调用方同生共死） */
  manager: EntityManager;
  /**
   * 调用方那条 CAS 的 `WHERE version = :v` 里用的**原值**（占位**之前**的快照）
   *
   * ⚠️ 必须与实际写进 CAS 的是**同一个变量**，本方法据此验「行上 version == 它 + 1」。
   * ⚠️ 不要 `?? 0` 兜底：`ab_order.version` 是 `NOT NULL DEFAULT 0`，兜底会把
   *    「快照缺失」伪装成 `version = 0`（理由见 `syncFrozenBalance` 内注释）。
   */
  versionBeforeCas: number;
}

/**
 * 订单服务
 *
 * 覆盖《接口规范 v1.0》：U6 创建订单、U9 订单列表、U10 订单详情、U11 自助取消
 * 状态机依据《订单状态机与全链路流转 v1.0》§二（T1/T3/T4）
 *
 * 幂等（§1.4）分两层：
 *   ① 传输层 —— `Idempotency-Key` 请求头（IdempotentInterceptor，10 分钟内重复即回放首次结果）
 *   ② 业务层 —— 「同用户 + 同出餐日」唯一订单（DB 查重 → `30004`），兜住端上漏传幂等键的情况
 */
@Injectable()
export class OrderService {
  private readonly logger = new Logger('OrderService');

  constructor(
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    @InjectRepository(PaymentLog) private readonly paymentLogRepo: Repository<PaymentLog>,
    @InjectRepository(Refund) private readonly refundRepo: Repository<Refund>,
    @InjectRepository(Balance) private readonly balanceRepo: Repository<Balance>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(Building) private readonly buildingRepo: Repository<Building>,
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
    @InjectRepository(MealAssignment)
    private readonly assignmentRepo: Repository<MealAssignment>,
    @InjectRepository(SetMealItem) private readonly setMealItemRepo: Repository<SetMealItem>,
    @InjectRepository(Item) private readonly itemRepo: Repository<Item>,
    @InjectRepository(Supplier) private readonly supplierRepo: Repository<Supplier>,
    private readonly dataSource: DataSource,
    private readonly bizConfig: BizConfigService,
    /** M5-11：邀请码解析的**唯一实现**（见 `LeaderLookupService` 头注 · 缺陷 #92） */
    private readonly leaderLookup: LeaderLookupService,
    @Inject(WX_PAY_PROVIDER) private readonly wxPay: WxPayProvider,
    /** M4-2 · 4.4 自动确认兜底要计佣（与 L9 共用同一计佣口径） */
    private readonly commission: CommissionService,
    /** M4-2 · 4.4 确认后触发 C2 晋级审计（与 L9 一致） */
    private readonly promotion: LeaderPromotionService,
    /**
     * M4-3 · 退款单构建 + 通道执行（事务外）
     *
     * ⚠️ 取消订单 / 回调延迟到账都要「退微信实付」，这两条路径原本在 `OrderService`
     *    里自己写了一遍「建单 + 调通道」（`refundViaWxpay`），与 `RefundService`
     *    的退款链路是**两套实现**。M4-3 起统一走 `RefundService`：
     *    建单（事务内）与通道调用（事务外，失败入队重试）只有一处实现。
     */
    private readonly refundService: RefundService,
    /** P1-U2：U10 详情的 `rating` 块（canRate/rated/已评回显）由评价域组装 */
    private readonly ratingService: RatingService,
    /** F-10：写钱前判「收款人是否还是个能收钱的人」（`ab_user.status` —— 全仓唯一实现） */
    private readonly payee: UserPayeeService,
    private readonly couponService: CouponService,
    /** N1（P3-4）：下单前的可订性判定，与 U1 / 团长工作台同源 */
    private readonly availability: OrderAvailabilityService,
  ) {}

  /**
   * 14:00 仍**没走完正常送达流程**的状态集 = 履约异常的判据（`autoConfirmByDate` 用）
   *
   * ⚠️ **语义是「履约异常」，不是「未确认」**（2026-12-03 口径变更后尤其要分清）：
   *    异常面 = 到 14:00 还没走到 `delivered` 的那些单。它们如今**会被系统兜底确认**
   *    （`CONFIRMABLE_FROM_STATUSES`，与手动路径同源），但「没按正常流程送到」这个
   *    **事实不会因为被确认而消失** —— 确认只是把订单收口，出餐/配送掉链子这件事仍要
   *    让运营看见。故本集合保留，且它取的是**确认之前**的快照。
   *
   * ⚠️ 只列「仍在履约途中」的状态：`completed`/`cancelled` 是正常终态，退款各态
   *    有自己的流程（用户主动发起，不是履约事故），故都不算异常。
   *    `pending_pay` 在截单时就应被兜底取消，若 14:00 还存在也是异常 —— 一并纳入。
   *    ⚠️ 但 `pending_pay` **不在** `CONFIRMABLE_FROM_STATUSES` 内（钱没付，不构成交付）
   *    ⇒ 它只进异常快照，**不会被确认**。两者的差就是这个集合里唯一「确认不了」的那类。
   */
  private static readonly NOT_DELIVERED_STATUSES: OrderStatus[] = [
    OrderStatus.PENDING_PAY,
    OrderStatus.PAID,
    OrderStatus.CUT_OFF,
    OrderStatus.COOKED,
    OrderStatus.DELIVERING,
  ];

  // ==========================================================================
  // U6 · 创建订单
  // 校验顺序严格对照《接口规范》§3.3：canOrder → 份数 → 团长 → 余额 → 落库
  // ==========================================================================
  async create(userId: number, dto: CreateOrderReqDto): Promise<CreateOrderResult> {
    const mealDate = dto.mealDate ?? tomorrowBj();

    const [cutoffWindow, maxQty, unitPriceYuan, payTimeout] = await Promise.all([
      this.bizConfig.cutoffWindowMinutes(),
      this.bizConfig.maxQuantity(),
      this.bizConfig.unitPriceYuan(),
      this.bizConfig.payTimeoutMinutes(),
    ]);

    // ① 截单窗口（canOrder）→ 30001
    if (!isOrderable(mealDate, cutoffWindow)) {
      throw new BizException(ErrorCode.ORDER_CUTOFF, `${mealDate} 今日 24:00 已截单，明日请早`);
    }

    // ② 份数 1–N（上限读 ab_config）→ 30002
    if (!Number.isInteger(dto.quantity) || dto.quantity < 1 || dto.quantity > maxQty) {
      throw new BizException(
        ErrorCode.QUANTITY_EXCEED,
        `份数需在 1–${maxQty} 之间（当前 ${dto.quantity}）`,
      );
    }

    // ③ 余额抵扣合法性（整数分、非负）→ 30006
    const useBalanceFen = dto.useBalanceFen ?? 0;
    if (!Number.isInteger(useBalanceFen) || useBalanceFen < 0) {
      throw new BizException(ErrorCode.BALANCE_AMOUNT_INVALID);
    }

    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new BizException(ErrorCode.USER_NOT_FOUND);

    /**
     * 取餐人称呼 / 工位（2026-11-18）：入参优先，回退用户档案。
     * · 端上下单必填，正常都会带值；老客户端 / E2E 载荷不带时回退档案，均无则 null。
     * · `trim()` 去空白，空串视作未填，避免团长看到一串空格。
     */
    const inName = dto.recipientName?.trim() || null;
    const inStation = dto.workstation?.trim() || null;
    const recipientName = inName ?? user.recipientName ?? null;
    const workstation = inStation ?? user.workstation ?? null;

    // ④ 团长归属（邀请码优先，回落用户默认绑定）；**都没有 → null**（交给 ⑤·2 决定拦不拦）
    const leader = await this.resolveLeader(dto.leaderCode, user);

    // ⑤ 楼群与分配矩阵命中 → 30005
    const { building, groupId: buildingGroupId } = await this.resolveGroup(user);
    const assignment = await this.assignmentRepo.findOne({
      where: { mealDate, buildingGroupId },
    });
    if (!assignment || assignment.status !== 'active') {
      throw new BizException(ErrorCode.MEAL_NOT_PUBLISHED, `${mealDate} 该办公楼未开团`);
    }

    /**
     * ⑤b 停售层 / 结构层（N1 · P3-4 新增）—— 落在 ⑤ 之后、⑦ 之前
     *
     * ⚠️ 为什么不能在 ① 一起判：这两层需要 `building`，只有 `resolveGroup()` 之后才有。
     *    而 ① 的 `ORDER_CUTOFF`(30001) 是**纯时间维度**、与楼无关，故保留它在最前
     *    —— 沿用既有码与文案，不动既有优先级（改优先级就是改契约）。
     *
     * ⚠️ `not_open_yet` / `cutoff` **不会**走到这里：它们在 ① 已被同一时间层拦掉
     *    （`isOrderable()` 与编排层的时间层是同一个区间），故本处不再重复映射 30001。
     *
     * ⚠️ 号位拆成 60010 / 60011 两码而不是合成一码（合成码已废弃）：
     *    `building_not_grouped` 是**配置缺失**（60011，该告警），
     *    其余三条是**运营主动停用**（60010，无需动作，不该告警）—— 合成一码
     *    会让监控与告警完全同形。
     */
    const availability = await this.availability.forBuilding(mealDate, Number(building.id));
    /**
     * ⚠️ **不对称已收口（2026-10-26 · W1）**：下面 60010 / 60011 两支给 `reason` + `reasonText`，
     *    本支原先只给 `reason`、把原因文案留在 U1 首页 `daily.reason` 渲染（下单 toast 是第二现场）。
     *    但前端 60009 分支**只读 `e.message`、不读 payload**，导致用户在下单这一现场看不到
     *    运营填的停售原因 ⇒ 故补 `message` 而非 `payload`：动态文案住不进 `ERROR_MESSAGE`
     *    静态表，走 `BizException(code, msg)` 才是正解，且**前端零改动**。
     */
    if (availability.reason === 'sales_paused') {
      throw new BizException(
        ErrorCode.SALES_PAUSED,
        availability.reasonText ?? undefined,
        undefined,
        {
          reason: availability.reason,
        },
      );
    }
    if (
      availability.reason === 'building_preparing' ||
      availability.reason === 'building_suspended' ||
      availability.reason === 'group_suspended'
    ) {
      throw new BizException(ErrorCode.BUILDING_SUSPENDED, undefined, undefined, {
        reason: availability.reason,
        reasonText: availability.reasonText,
      });
    }
    if (availability.reason === 'building_not_grouped') {
      throw new BizException(ErrorCode.BUILDING_NOT_GROUPED, undefined, undefined, {
        reason: availability.reason,
        reasonText: availability.reasonText,
      });
    }
    /**
     * ⭐ 2026-11-11 P1 根治：无在职团长在**首页**表现为 `canOrder=false`；
     *    若有人绕过首页直调 `POST /orders`，这里必须显式拦住 —— 不映射就会 fall-through
     *    到金额计算，最后才在 `resolveLeader` 抛 30007，等于把 `availability` 结果静默丢弃。
     *    复用 30007（语义同为「没有可用团长」），但文案取唯一出口 `reasonText`。
     *
     * ⚠️ **2026-12-03 复核：这一支是活路径，不是死代码** —— 别因为「后面已经有 30026」就
     *    把它当「正常流程不可达」删掉或改文案，那会造出本批正在收口的那类注释漂移：
     *
     *    · 判据不同源：`hasActiveLeader`（`order-availability.service.ts:126-129`）查的是
     *      **整栋楼**有没有在职团长；`resolveLeader()` 只查**这个人绑的那一位**。
     *      前者为真推不出后者，但后者有值 ⇒ 本楼至少他那位在职 ⇒ 本支不成立 ——
     *      **反过来不成立**：他没绑 / 绑的已停职，而楼里恰好一个在职团长都没有
     *      （新楼还没招到团长、唯一那位刚被停职）⇒ 走到这里、`leader === null`、本支点火。
     *    · 它**必须**排在 ⑤·2 的 30026 **之前**（顺序见下段）：正是为了让这批人拿到 30007
     *      那句「…或自己申请成为团长」，而不是被 30026 指去一个**空候选列表**（死路里的死路）。
     *    · 单测钉住这条线：`order-leader-required.spec.ts` 的「楼里一个在职团长都没有 ⇒
     *      30007（不是 30026）」；把本支挪到 30026 之后或干脆不映射，该用例立刻变红。
     *    · 保留的第二重价值：它是「楼没团长」这件事**唯一**的映射出口 —— 任何将来复用
     *      `availability` 而不经过本方法前面几层的入口（后台补单 / 脚本），漏了本支就会把
     *      「楼没团长」静默降级成一张无归属单。删了就没有第二道了。
     */
    if (availability.reason === 'leader_unavailable') {
      throw new BizException(
        ErrorCode.LEADER_NOT_FOUND,
        availability.reasonText ?? undefined,
        undefined,
        { reason: availability.reason },
      );
    }

    /**
     * ⑤·2 下单**强制二选一**：没选团长就不能下单，除非自己就是（在职）团长
     * —— 2026-12-03 用户拍板，硬拦不软引导。
     *
     * ## 位置：**在所有「楼维度」判定之后，在金额计算之前**
     *
     * 完整顺序（按这段读，不要按编号猜）：
     * `① 截单(30001) → ② 份数(30002) → ③ 余额入参(30006)
     *  → ④ resolveLeader（只取结果，不抛）
     *  → ⑤ 楼群(20016) + 开团(30005)
     *  → ⑤b 停售/结构(60009/60010/60011) + 无在职团长(30007)
     *  → ⑤·2 **本段(30026)** → ⑦ 金额 → ⑧ 落库`
     *
     * 为什么必须排在 `availability` **之后**（2026-12-03 二次订正，前两版都放早了）：
     *   · 放在 ④ 之后 ⇒ 没选楼的人先被指去「选团长」，点进去又被 `checkFollowTarget` 的
     *     `no_building` 挡回来 —— **绕两圈**（用户投诉的正是这个）；
     *   · 放在 ⑤/⑤b 之间 ⇒ 「楼里一个在职团长都没有」的人拿到 30026，端上跳去选人，
     *     候选列表**是空的** —— 死路里的死路。
     *   · 放在 `availability` 之后 ⇒ 每一层都报**最具体**的那个原因：
     *     没选楼 20016 · 楼没开团 30005 · 楼停售 60010 · **楼里没团长 30007（文案已带
     *     「或自己申请成为团长」）** · 有团长可选但他没选 30026。
     *     「楼里没人」与「他没选人」是两种处境，端上要做的事也不同，不能混成一个码。
     *
     * ## 为什么是硬拦（不是「允许无归属、事后指派」）
     *
     * ABox 的履约是**熟人模型**：一栋楼里有很多团长，每人带自己的同事小团，
     * 团长与团员互相认识。一张「无归属」的单意味着**没有一个熟人对他这顿饭负责** ——
     * 出问题时用户不知道该找谁，平台也没有「本楼团长共同兜底」这回事
     * （那正是旧口径的错：让 20 个团长互相看见对方的团）。
     * 故在**下单这一层**就把归属问清楚：选一位本楼团长，或者自己成为团长。
     *
     * ## 例外：下单人本人就是在职团长 ⇒ 允许，订单落 NULL（自购）
     *
     * 团长不能跟随自己（`checkFollowTarget` 的 `self` 禁令），`resolveLeader` 只认
     * `ab_user.team_leader_id`，所以他自己的单**必然** `leader === null`。
     * 若不给他开这个口子，团长本人就永远下不了单 —— 而这是日常行为（用户原话：
     * 「陌生人大概率选择自己当团长」）。
     * 他的自购单落 NULL 后仍**看得见**（`common/utils/order-scope.ts` 的
     * `user_id = 本团长` 那一段），且不计佣（`isSelfPurchase`，钱的口径不变）。
     *
     * ⚠️ 判据必须复用 `isLeaderActive`（`common/utils/leader-scope.ts` 唯一实现），
     *    与 U1 下发的 `daily.isActiveLeader` **同一个函数**：端上就是据此决定
     *    「要不要劝他去选团长」的，两处若各写一遍 `status === ACTIVE`，
     *    就会出现「首页说你能自购、下单又说你不是团长」。
     * ⚠️ **停职**团长不该继续享受「可下单」的待遇（他没有履约身份，出了问题同样没人负责）。
     *
     * ## ⛔ 绝对不要在这里加「兜底团长」
     *
     * 「未绑定就取本楼 id 最小的在职团长」已于 2026-11-29 **永久废止**：
     * 生产实测把订单记给了种子假团长（#1 李明，phone 18600000001），
     * 真团长查不到单、佣金记到一个不存在的人头上。
     * 任何形态的「按楼挑一个」「取 id 最小」「取最近活跃」都是同一种猜测，
     * 一律不许回到这条路径上（不是「暂缓」，是口径上不存在这回事）。
     *
     * ## 两种文案对应的 `data.action`（端上据此跳不同页面）
     *
     * · `select_leader`  —— 他从没选过团长（`user.teamLeaderId == null`）：
     *   端上应直达「选择团长」候选列表（本楼在职团长，已按楼层聚拢）。
     * · `leader_inactive` —— 选过，但那位团长已停职 / 已不服务本楼：
     *   端上应提示「重新选择」并复用同一条选人链路，而不是让他改什么码。
     *
     * ⚠️ 区分靠的是 `user.teamLeaderId` 是否为 null，**不是**猜：`resolveLeader` 在
     *    `own.status !== ACTIVE` 与「历史跨楼绑定」两种情况下都返回 null，
     *    这两类用户的共同点是「绑定过」，文案与出口一致。
     */
    if (!leader) {
      const selfAsLeader = await this.leaderRepo.findOne({ where: { userId: Number(user.id) } });
      if (!isLeaderActive(selfAsLeader?.status)) {
        const neverPicked = user.teamLeaderId == null;
        throw new BizException(
          ErrorCode.LEADER_REQUIRED,
          neverPicked
            ? '请先选择你认识的团长，或自己申请成为团长后再下单'
            : '你之前选择的团长已不再服务本楼，请重新选择团长或自己成为团长',
          undefined,
          { action: neverPicked ? 'select_leader' : 'leader_inactive' },
        );
      }
    }

    /**
     * ⑥ ~~同用户同出餐日重复下单 → 30004~~ —— **2026-10-03 起移除**
     *
     * ⭐ 口径变更：**一人一日可多单**。原判据把「重复下单」与「追加一单」混为一谈，
     *    于是办公室下午加订三份这种最常见的事，被逼成「先取消上午那单、再下一单」——
     *    等于让用户把已成交的订单退掉再赌一次，既伤成交也伤体验。
     *
     * ⚠️ **移除它不等于丢掉幂等**：真正的重复提交由 `Idempotency-Key` 拦（M1 验收标准 4，
     *    回放同一个键返回 10006 且回吐原 `orderNo`），与「同日允许多少单」是两件事。
     *    换键再下单是用户的新意图，不是重复提交。
     *
     * ⚠️ `ErrorCode.DUPLICATE_ORDER`(30004) **保留不删**：错误码是契约的一部分，
     *    删常量会牵动错误码表与文档；它当前无触发点，留作后续场景（如同日累计份数上限）。
     */

    // ⑦ 金额计算：元为业务口径，落库 DECIMAL(10,2)
    const unitPriceStr = unitPriceYuan.toFixed(2);
    const totalAmountFen = toFen(unitPriceYuan * dto.quantity);
    const balanceUsedFen = useBalanceFen;

    // 余额抵扣不得超过订单总额（超出的部分无意义，且会让实付为负）
    if (balanceUsedFen > totalAmountFen) {
      throw new BizException(ErrorCode.BALANCE_AMOUNT_INVALID, '余额抵扣不得超过订单总额');
    }
    // 实付 = 总额 − 余额抵扣 − 券抵扣（券在事务内核销后回写）
    let payAmountFen = totalAmountFen - balanceUsedFen;

    // ⚠️ 一律走 `nowTime`（全服务端唯一时间源，注入时钟下与 grant 的 validFrom 同源）；
    //    此前误用 `new Date()`，注入态下比 grant 的 `now()` 早一个平移量 → 券被误判「未到生效日」。
    const now = nowTime();
    const orderNo = genOrderNo(now);

    // x 盲盒（轻量小辅助）：下单时从配置池随机抽一个，送达后揭晓
    const blindBoxPool = await this.bizConfig.blindBoxItems();
    const blindBoxName =
      blindBoxPool.length > 0
        ? blindBoxPool[Math.floor(Math.random() * blindBoxPool.length)]
        : null;

    // ⑧ 落库 + 冻结余额 + 核销券（同一事务，避免「订单成了券没扣 / 余额没冻」）
    const order = await this.dataSource.transaction(async (m: EntityManager) => {
      // 代金券核销（若选用）：校验 + 标记已用，返回抵扣额（分）
      let discountFen = 0;
      if (dto.couponCode) {
        discountFen = await this.couponService.reserveForOrder(
          m,
          userId,
          dto.couponCode,
          orderNo,
          totalAmountFen,
          now,
        );
      }

      /**
       * 余额校验（扣除券后剩余可抵扣额度）
       *
       * ## ⭐ 2026-12-03 裁定（用户拍板）· **这里不判团长在职态，不做「停职即禁用余额支付」**
       *
       * 停职团长的余额能不能抵餐费，曾被列为待决项（提案 §4.4 / 决策卡 D2）。
       * 结论是**保持现状、本段一行不动**，三条理由按重要性：
       *
       * ① **停职后他本来就下不了单，本段对停职者不可达。**
       *    下单路径在**本段之前**已硬拦（`create()` 的 ⑤·2，`leader === null` 且本人不是
       *    在职团长 ⇒ `30026 LEADER_REQUIRED`，判据复用 `isLeaderActive`）。停职时
       *    `ab_user.team_leader_id` 被清空（`leader-admin` D22 / `quit`），故「绑的团长」
       *    为空、本人又非在职 ⇒ 走不到这里。在这条链路上再加一道闸门，拦到的只会是
       *    **在职团长与普通用户** —— 真正的停职者一张单都下不出来。
       *
       * ② **他花的是自己挣的钱买饭，属正常消费，不是套利。**
       *    就算他将来恢复在职、或作为普通参团用户点单，余额来源是**已完成订单的佣金**
       *    （停职前发生的交付），抵扣的是**同一平台上的餐费**。拦它等于「发了钱但不许花」，
       *    而这条闸门需要贯穿支付/退款/部分退款三条链路各写一遍 —— 本项目最贵的一种改动。
       *
       * ③ **真正的缺口在提现口，不在这一行，而且它是财务口径不是代码洞。**
       *    停职者取不出钱是因为 `LeaderGuard`（`status !== ACTIVE ⇒ 20003`）挡提现 ——
       *    那是**唯一**的出钱口，且这道守卫「停职即止付」的语义必须保留（提案 §3.2）。
       *    要让他把合法余额取走，走的是**带审批、带留痕、只由后台发起**的一次性出款
       *    （提案 §3.3 复用 `withdraw-admin` 的 `approve → markPaid`），不是在这里放开
       *    或收紧支付链路。
       *
       * ⚠️ 若将来真的要做「停职即禁用余额支付」：它必须先解决「已冻结余额的订单怎么办」，
       *    且不能只改这一行（`freezeBalance` / 退款回退 / 部分退款都读同一账户）。
       *    在那之前，本段**不是**一个待补的洞，是一个已经裁定过的不改动项。
       */
      const balanceUsableFen = totalAmountFen - discountFen;
      if (balanceUsedFen > balanceUsableFen) {
        throw new BizException(
          ErrorCode.BALANCE_AMOUNT_INVALID,
          '余额抵扣不得超过「订单总额 − 券抵扣」',
        );
      }
      if (balanceUsedFen > 0) {
        const bal = await this.getOrCreateBalance(m, userId);
        if (toFen(bal.balance) < balanceUsedFen) {
          // ⑤/④ 的余额校验 → 40002
          throw new BizException(
            ErrorCode.BALANCE_NOT_ENOUGH,
            `可用余额 ¥${bal.balance} 不足抵扣 ¥${toYuanStr(balanceUsedFen)}`,
          );
        }
        await this.freezeBalance(m, userId, balanceUsedFen, orderNo);
      }

      payAmountFen = Math.max(0, totalAmountFen - balanceUsedFen - discountFen);

      const entity = m.getRepository(Order).create({
        orderNo,
        userId,
        teamLeaderId: leader?.id ?? null,
        buildingId: user.buildingId!,
        buildingGroupId,
        setMealId: assignment.setMealId,
        assignmentId: assignment.id,
        mealDate,
        quantity: dto.quantity,
        unitPrice: unitPriceStr,
        totalAmount: toYuanStr(totalAmountFen),
        balanceUsed: toYuanStr(balanceUsedFen),
        discountAmount: toYuanStr(discountFen),
        payAmount: toYuanStr(payAmountFen),
        status: OrderStatus.PENDING_PAY,
        blindBoxName,
        /** 取餐人信息快照（本单定格，团长据此送工位） */
        recipientName,
        workstation,
        version: 0,
      });
      const saved = await m.getRepository(Order).save(entity);

      // 回写用户档案（仅本次入参有值时）：下次下单预填免填。
      // 空值不覆盖，避免老客户端/E2E 不带字段时把已存档案清掉。
      const profilePatch: Partial<typeof user> = {};
      if (inName) profilePatch.recipientName = inName;
      if (inStation) profilePatch.workstation = inStation;
      if (Object.keys(profilePatch).length > 0) {
        await m.getRepository(User).update({ id: userId }, profilePatch);
      }
      return saved;
    });

    const expireAt = payExpireAt(order.createdAt ?? now, payTimeout);

    // ⑨ 全额余额支付（实付 0 分）：无微信收款环节，直接入账转 `paid`
    //    否则订单会永远停在 pending_pay —— 端上无「需支付金额」可付。
    let finalStatus: string = order.status;
    if (payAmountFen === 0) {
      await this.markPaid(order.orderNo, `BALANCE_${order.orderNo}`, 0, {
        via: 'balance_full_settle',
      });
      finalStatus = OrderStatus.PAID;
    }

    this.logger.log(
      `下单成功 orderNo=${orderNo} user=${userId} mealDate=${mealDate} ×${dto.quantity} ` +
        `总额=${totalAmountFen}分 余额抵扣=${balanceUsedFen}分 券抵扣=${toFen(order.discountAmount)}分 ` +
        `实付=${payAmountFen}分 状态=${finalStatus}`,
    );

    return {
      orderNo: order.orderNo,
      mealDate: order.mealDate,
      quantity: order.quantity,
      status: finalStatus,
      unitPriceFen: toFen(order.unitPrice),
      totalAmountFen: toFen(order.totalAmount),
      balanceUsedFen: toFen(order.balanceUsed),
      discountAmountFen: toFen(order.discountAmount),
      payAmountFen: toFen(order.payAmount),
      expireAt: toBjIso(expireAt)!,
    };
  }

  /** 订单实付金额（分）；供支付调试端点复用 */
  async payAmountFenOf(orderNo: string): Promise<number> {
    const order = await this.orderRepo.findOne({ where: { orderNo } });
    if (!order) throw new BizException(ErrorCode.ORDER_NOT_FOUND);
    return toFen(order.payAmount);
  }

  /**
   * P3 · 列出**滞留**的待支付订单（供支付查单补齐扫描）
   *
   * 「滞留」= 仍是 `pending_pay` 且创建时间**早于** `deadline`。
   * 之所以由调用方传 `deadline` 而不是在本服务里算「几分钟前」：
   * 宽限期是**支付侧**的口径（回调一般秒级到，超过宽限才值得查微信），
   * 放在订单域就等于让订单服务替支付策略做决定。
   *
   * ⚠️ 只返回补齐所需的最小字段（**不含**任何金额写入能力）——
   *    补齐动作仍走 `markPaid()`，本方法**只读**。
   *
   * @param deadline 创建时间早于该时刻的才算滞留
   * @param limit    单次最多扫多少单（防止一次捞爆；跑批每轮只会推进一小批）
   */
  async listStalePendingPay(
    deadline: Date,
    limit = 200,
  ): Promise<Array<{ id: number; orderNo: string; payAmountFen: number; createdAt: Date | null }>> {
    const rows = await this.orderRepo
      .createQueryBuilder('o')
      .select(['o.id', 'o.orderNo', 'o.payAmount', 'o.createdAt'])
      .where('o.status = :st', { st: OrderStatus.PENDING_PAY })
      .andWhere('o.createdAt <= :deadline', { deadline })
      .orderBy('o.id', 'ASC')
      .take(limit)
      .getMany();

    return rows.map((o) => ({
      id: Number(o.id),
      orderNo: o.orderNo,
      payAmountFen: toFen(o.payAmount),
      createdAt: o.createdAt ?? null,
    }));
  }

  // ==========================================================================
  // U9 · 订单列表
  // ==========================================================================
  async list(
    userId: number,
    query: { status?: string; page?: unknown; pageSize?: unknown },
  ): Promise<PageResult<OrderListItem>> {
    const { page, pageSize, skip } = normalizePage(query);

    const where: Record<string, unknown> = { userId };
    if (query.status) where.status = query.status;

    const [rows, total] = await this.orderRepo.findAndCount({
      where,
      order: { mealDate: 'DESC', id: 'DESC' },
      skip,
      take: pageSize,
    });

    const mainDish = await this.mainItemNameMap(rows);

    const list: OrderListItem[] = rows.map((o) => ({
      orderNo: o.orderNo,
      status: o.status,
      statusText: userStatusText(o.status),
      mealDate: o.mealDate,
      quantity: o.quantity,
      unitPriceFen: toFen(o.unitPrice),
      totalAmountFen: toFen(o.totalAmount),
      mainItemName: mainDish.get(o.setMealId) ?? null,
      createdAt: toBjIso(o.createdAt)!,
    }));

    return paginate(list, total, page, pageSize);
  }

  // ==========================================================================
  // U10 · 订单详情（含状态机时间线）
  // ==========================================================================
  async detail(userId: number, orderNo: string): Promise<OrderDetailResult> {
    const order = await this.loadOwnOrder(userId, orderNo);

    const [items, contactLeader] = await Promise.all([
      this.setMealItemRepo.find({ where: { setMealId: order.setMealId }, order: { slot: 'ASC' } }),
      this.resolveContactLeader(order),
    ]);

    const itemNames = new Map(
      (
        await this.itemRepo.find({
          where: { id: In(items.map((i) => i.itemId).concat([0])) },
        })
      ).map((d) => [d.id, d.name]),
    );
    const supNames = new Map(
      (
        await this.supplierRepo.find({
          where: { id: In([...new Set(items.map((i) => i.supplierId))].concat([0])) },
        })
      ).map((s) => [s.id, s.name]),
    );

    /**
     * ⚠️ 2026-11-29 修：这里原先以 `order.teamLeaderId` 为条件取楼 —— 于是在
     *    「未选团长」的订单上，楼明明是已知的（下单就写了 `building_id`），
     *    详情页的 `pickup.point` 却显示「待确认」。楼名与「归属谁」是两件事。
     */
    const building = order.buildingId
      ? await this.buildingRepo.findOne({ where: { id: order.buildingId } })
      : null;

    const timeline: OrderTimelineNode[] = buildTimeline({
      status: order.status,
      paidAt: order.paidAt,
      completedAt: order.completedAt,
      cancelledAt: order.cancelledAt,
      cutoffAt: cutoffAtOf(order.mealDate),
      createdAt: order.createdAt,
    }).map((n) => ({ node: n.node, at: toBjIso(n.at), done: n.done, text: n.text }));

    /**
     * ⭐ 2026-11-29：联系方式取 `contactLeader`（归属优先、缺失回落本楼在职团长），
     *    不再直接取 `order.teamLeaderId` —— 未选团长的单原本拿不到任何联系方式，
     *    而端上仍引导「联系团长代退」。判据在 `pickContactLeader`（唯一实现）。
     */
    const leaderContact = contactLeader
      ? { name: contactLeader.realName ?? null, phone: maskPhone(contactLeader.phone) }
      : null;

    /**
     * X 盲盒「这一刻该给用户看什么」—— 判据在 `common/utils/blind-box.ts`
     * （纯函数 + 单测钉死），本处**只消费结果、不复制判据**。
     */
    const blindBox = blindBoxView(order.status, order.blindBoxName);

    return {
      orderNo: order.orderNo,
      status: order.status,
      statusText: userStatusText(order.status),
      mealDate: order.mealDate,
      quantity: order.quantity,
      unitPriceFen: toFen(order.unitPrice),
      totalAmountFen: toFen(order.totalAmount),
      balanceUsedFen: toFen(order.balanceUsed),
      payAmountFen: toFen(order.payAmount),
      remark: order.remark ?? null,
      /**
       * 取餐人 + 工位快照（2026-11-18）
       *
       * 下单必填、订单已存，但此前详情**不出参**：用户把工位写错（3F→5F）后，
       * 端上无从核对，只能等饭送错再找团长。出参后「我的订单」可自证。
       */
      recipientName: order.recipientName ?? null,
      workstation: order.workstation ?? null,
      /**
       * ⭐⭐ x 盲盒 · **服务端遮蔽**（2026-10-27 · 首轮测试反馈后立规）
       *
       * **原状**：`blindBoxName: order.blindBoxName ?? null` —— **无条件下发**，
       *   不按订单状态区分。所谓「送达前不泄露」全靠小程序端**不显示**，
       *   任何人抓一次响应体就能提前知道内容（隐藏 ≠ 拦住）。
       *
       * **现在**：送达（`delivered` / `completed`）之前**一律不下发**。
       *   ⇒ 保密由服务端保证，端上不显示只是第二道防线，不再是唯一防线。
       *
       * ⚠️ **揭晓态的真源在此一处**。端上（原 `order-detail.vue` 的
       *   `blindBoxRevealed`）曾按 `status === DELIVERED || COMPLETED` 自己判一遍 ——
       *   那是第二份判据，与本批在治的「判据两份」同病。现在端上改为
       *   `Boolean(blindBoxName)`（服务端给了非空就是揭晓了），判据收口到服务端。
       *
       * ⚠️ **为什么必须同时给 `blindBoxPending`**：只把 `blindBoxName` 抹成 null，
       *   端上就分不清「有盲盒、待揭晓」和「这单没有盲盒」——占位行会整行消失，
       *   用户连「还有个惊喜」都不知道。`blindBoxPending` 只回答「有没有」，
       *   **不含内容**，可以安全下发。
       */
      /**
       * ⚠️ 判据不在本文件：`blind-box.ts` 的 `blindBoxView()`。
       *    这里只做「取值」，不复制任何状态判断（复制就成了第二份判据）。
       */
      blindBoxPending: blindBox.pending,
      blindBoxName: blindBox.name,
      items: items.map((i) => ({
        /**
         * ⭐ `itemId`（P1-U2 新增）：评价提交按 id 定位商品 ——
         * `ab_item.name` 无唯一约束（A3 批次不变量），按名字定位会把评价
         * 记到别家同名菜头上。
         */
        itemId: Number(i.itemId),
        name: itemNames.get(i.itemId) ?? `商品 ${i.itemId}`,
        slot: i.slot,
        supplierName: supNames.get(i.supplierId) ?? null,
      })),
      /** P1-U2：口味评价状态（canRate/rated/已评回显）—— 评价域组装，口径单点 */
      rating: await this.ratingService.orderRatingView(
        { id: Number(order.id), status: order.status },
        items,
      ),
      timeline,
      pickup: {
        /**
         * ⭐ `point` 的措辞（2026-10-27 修正 · M1 遗留）
         *
         * **原状**：`${building.name} 1 楼大堂` —— 2026-09-15 `130db8d`（feat(m1)）引入，
         *   与「团长送上楼、团员零走动」的交付口径冲突（严禁自提 / 自提点 / 自行领取字样）。
         *
         * **现在**：改为「由团长送到工位」。楼名保留（楼维度信息仍有用），
         *   但**不再指向任何需要用户走动的地点**。
         *
         * ⚠️ 本字段当前**用户端并未展示**（`order-detail.vue` 只取
         *   `pickup.leaderName` / `pickup.expectAt`，第 154 行文案已是
         *   「由团长统一派送，直接送到你的工位」）。改它是**数据卫生 +
         *   防止将来被消费时踩红线**，不是修一个用户可见的缺陷。
         *
         * ⚠️ **别误伤团长端**：团长工作台的 `pickup.point` 是**另一个接口**
         *   （`team-leader/workbench.service.ts:139`），语义是「团长去哪取货」——
         *   团长确实要取餐，那里的「取货点」是**正确**的，不要一起改。
         */
        point: building ? `${building.name} · 由团长送到工位` : '待确认',
        leaderName: contactLeader?.realName ?? null,
        leaderPhone: maskPhone(contactLeader?.phone),
        /**
         * ⭐ 送达时刻（`HH:mm`）—— **新增下发字段**（PR-02 收口 · 2026-09-21）
         *
         * 为什么加：端上两处文案（`order-detail.vue` 取餐卡与「配送途中」提示）原先各写死
         * 一个 `11:30`。端上**无法**知道真源（`currentTimeline()` 只在服务端），若不给字段，
         * 端上就只有两个选择：写死（第二真相）或删掉时刻（丢品牌承诺）。
         * ⇒ 由服务端**派生后下发**，端上只做展示 —— 这是端上唯一的合法来源。
         */
        expectAt: formatTimeOfDay(currentTimeline().arrival),
      },
      createdAt: toBjIso(order.createdAt)!,
      paidAt: toBjIso(order.paidAt),
      leaderContact,
    };
  }

  /**
   * 「这单的代退 / 咨询该找哪位团长」——详情与截单取消共用（同一单两处必须同一个人）
   *
   * 判据本身在 `pickContactLeader`（纯函数 + 单测），本处只负责**按什么顺序取谁**：
   * 有楼就取本楼全部团长（少而稳），无楼（历史脏数据）才退化成按单取那一条。
   *
   * ## ⭐ 三步顺序：归属 → 本人 → 本楼回落（2026-12-04 补第二步）
   *
   * 缺了第二步会怎样（用户能看见的错）：自购单的 `team_leader_id` **恒 NULL**
   * （自购不计佣、也不写归属），于是直接回落 `pickContactLeader` ⇒ 取本楼 **id 最小**的
   * 在职团长。团长自己下单时，如果他不是本楼 id 最小的那一位，订单详情就会显示
   * 「联系团长：**别人的**手机号」，`cancel()` 的 40004「请联系团长协助」也把他引向别人。
   * 权限本身没有错（代退已带 `teamLeaderId == null` 条件），错的是**展示与引导**。
   *
   * ## ⚠️ 顺序不能反：「本人」不能排在「归属」前面
   *
   * **团长可以参别人的团**（他自己的 `ab_user.team_leader_id` 指向另一位团长），
   * 这时他是**买方**，单上带着归属团长的 `team_leader_id` —— 联系人必须是归属团长。
   * 若把「本人」优先，这一类订单的联系人会变成买家自己（一位团长），
   * 而真正该被联系的那位团长在屏幕上消失。故：
   *   ① 归属有值 + 在职 + 服务本楼 ⇒ 用它（**本批不变**）
   *   ② 否则按下单人反查本人团长档案（`uk_team_leader_user` 唯一 ⇒ 至多一条），
   *      在职 + 服务本楼 ⇒ 用本人（自购单走这条）
   *   ③ 否则回落 `pickContactLeader`（本楼 id 最小的在职团长，同批前口径）
   *
   * ⚠️ 返回值形状不变：`detail()` 用它出 `leaderName` / `leaderPhone`，
   *    `cancel()` 用它出 40004 的 `leaderContact`。改成别的形状会同时弄坏这两处。
   */
  private async resolveContactLeader(order: Order): Promise<TeamLeader | null> {
    const rows = order.buildingId
      ? await this.leaderRepo.find({ where: { buildingId: Number(order.buildingId) } })
      : order.teamLeaderId
        ? await this.leaderRepo.find({ where: { id: Number(order.teamLeaderId) } })
        : [];

    // ① 归属优先：把候选收窄到「就是 order.team_leader_id 那一位」再交给判据，
    //    这样拿到的 `attributed` 一定是**真的归属**，而不是 pickContactLeader 的回落结果
    //    （两者形状相同、含义不同 —— 混用就会让 ② 永不生效）。
    const attributed = order.teamLeaderId
      ? pickContactLeader(
          rows.filter((r) => Number(r.id) === Number(order.teamLeaderId)),
          null,
          order.buildingId,
        )
      : null;
    if (attributed) return attributed;

    // ② 本人：`uk_team_leader_user` 唯一 ⇒ 至多一条，用 findOne 不必 findAll
    if (order.userId) {
      const self = await this.leaderRepo.findOne({ where: { userId: Number(order.userId) } });
      if (
        self &&
        isLeaderActive(self.status) &&
        leaderServesBuilding(self.buildingId, order.buildingId)
      ) {
        return self;
      }
    }

    // ③ 回落：本楼在职团长（同一单每次给同一个人）
    return pickContactLeader(rows, null, order.buildingId);
  }

  // ==========================================================================
  // U11 · 自助取消（T4：仅截单前 + pending_pay/paid）
  // ==========================================================================
  async cancel(
    userId: number,
    orderNo: string,
    dto?: CancelOrderReqDto,
  ): Promise<CancelOrderResult> {
    const order = await this.loadOwnOrder(userId, orderNo);
    const status = order.status as OrderStatus;

    const block = explainSelfCancelBlock(status, isAfterCutoff(order.mealDate));
    if (block === 'cutoff') {
      /**
       * 40004：已截单 → 引导联系团长代退（附团长联系方式）
       *
       * ⭐ 2026-11-29：改用 `resolveContactLeader`。此前按 `order.teamLeaderId` 直取，
       *    而「未选团长 / 跨楼绑定」的订单现在**刻意是 NULL** ⇒ 返回 `leaderContact: null`，
       *    与「请联系团长协助」这句自相矛盾（e2e-m1 已真红）。本楼无人时改口让用户找客服。
       */
      const contactLeader = await this.resolveContactLeader(order);
      throw new BizException(
        ErrorCode.REFUND_NOT_ALLOWED,
        contactLeader
          ? '截单后无法自助退款，请联系团长协助'
          : '截单后无法自助退款，请联系平台客服协助',
        undefined,
        {
          leaderContact: contactLeader
            ? { name: contactLeader.realName ?? null, phone: maskPhone(contactLeader.phone) }
            : null,
        },
      );
    }
    if (block === 'status') {
      throw new BizException(
        ErrorCode.ORDER_STATUS_ILLEGAL,
        `当前状态「${userStatusText(status)}」不支持自助取消`,
      );
    }

    const now = nowTime();
    const balanceUsedFen = toFen(order.balanceUsed);
    const payAmountFen = toFen(order.payAmount);
    let refundInitiated = false;

    // 事务内：**只落 DB**（订单原子占位 → 余额退回 → 建微信退款单），不调外部通道（M4-3）
    const refundPayload = await this.dataSource.transaction(
      async (m: EntityManager): Promise<RefundApplyPayload | null> => {
        /**
         * ⭐⭐ 第一步：**原子占位订单**（并发闸门 · 外部测试报告 PR-01 · 2026-09-21 收口）
         *
         * ## 改前是什么（真缺陷 · P1）
         * 顺序是「事务外 `loadOwnOrder` **快照读** → 事务内**无条件** `update({ id }, …)`」，
         * 且余额动作跑在状态写**之前**。于是并发的第二次取消可以插进来：
         *   · 双端同点「取消」／断网重试换了幂等键 ⇒ **解冻 / 退回两次余额**；
         *   · 已支付单还会各建一张退款单（两笔 `out_refund_no` 不同 ⇒ 微信都受理）
         *     ⇒ **账实不符，且任何门禁都不会红**。
         *
         * ## 为什么用 `status = :from` 而不是 `status IN (...)`
         * `from` 是上方 `explainSelfCancelBlock` **校验通过的那个状态**
         * （已保证 ∈ `USER_SELF_CANCEL_ALLOWED`）。用**精确等值**做 compare-and-set，
         * 比「只要还在允许集合里就放行」多挡一档：若这两行之间用户**把这单支付了**
         * （`pending_pay → paid`），按集合判会放行、随后走「未支付」分支去**解冻**
         * 一笔已被支付消费掉的冻结额；按等值判则 `affected = 0`、**fail-closed 拒绝**，
         * 用户重试即走「已支付」分支。与 `finance/refund.service.ts#applyByLeader`
         * （`where('id = :id AND status = :from')`）同款。
         *
         * ## 为什么 `affected = 0` 必须抛错、不能静默返回
         * 抛错让本事务**整体回滚**，钱一动不动；静默返回则会给出一个
         * 「取消成功、退款已发起」的**假回执**（与缺陷 #82 同族：出参说做了、账本没动）。
         *
         * ⚠️ 与跑批侧（截单 `lockPaidOrders` 的原子占位）是**同一族**，那边早已按
         *    `affected` 判归属 —— 本端点（T4 自助取消）此前是**漏网的另一个自己**。
         */
        /**
         * 取消理由（2026-10-04）：**可跳过** —— 不传即 `null`，来源仍记 `user`。
         * ⚠️ `note` 只在 `reason === 'other'` 时落库，其余情况一律丢弃
         *    （不报错：端上多传一个字段不该打断取消这个动作）。
         */
        const cancelReason = dto?.reason ?? null;
        const cancelNote = dto?.reason === 'other' ? dto.note?.trim() || null : null;

        const claim = await m
          .createQueryBuilder()
          .update(Order)
          .set({
            status: OrderStatus.CANCELLED,
            cancelledAt: now,
            cancelReason,
            cancelNote,
            cancelSource: CANCEL_SOURCE.USER,
            // ⭐ 用 SQL 表达式自增，不用内存里的 `order.version`（那是事务外快照值）
            version: () => 'version + 1',
          })
          .where('id = :id AND status = :from', { id: Number(order.id), from: status })
          .execute();
        if ((claim.affected ?? 0) === 0) {
          throw new BizException(
            ErrorCode.ORDER_STATUS_ILLEGAL,
            '订单状态已变更（可能已在别处取消、已完成支付或已进入退款流程），本次操作未执行，请刷新后重试',
          );
        }

        let payload: RefundApplyPayload | null = null;

        // 退券（无论是否已支付）：券在建单时就已核销，订单不成立了必须还原，
        // 否则用户取消一单就白丢一张券（幂等：本单没用券时静默跳过）
        await this.couponService.releaseForOrder(m, order.orderNo);

        if (status === OrderStatus.PENDING_PAY) {
          // 未支付：解冻余额即可（T4 前半段，未收款无需退款）
          if (balanceUsedFen > 0) {
            await this.releaseBalance(m, userId, balanceUsedFen, order.orderNo);
          }
        } else {
          // 已支付：退回余额部分 + **建单**原路退微信部分（T4 后半段）
          if (balanceUsedFen > 0) {
            await this.refundBalance(m, userId, balanceUsedFen, order.orderNo);
          }
          if (payAmountFen > 0) {
            const row = await this.refundService.buildRefundRow(m, order, '截单前用户自助取消');
            if (row) {
              payload = {
                refundId: Number(row.id),
                orderNo: order.orderNo,
                refundNo: row.refundNo,
                wxFen: payAmountFen,
                totalFen: toFen(Number(order.totalAmount)),
                reason: '截单前用户自助取消',
              };
            }
          }
        }

        return payload;
      },
    );

    // 事务外：调微信通道（同步试一次，失败入队重试 —— 不回滚已落库的取消与余额退回）
    if (refundPayload) {
      const r = await this.refundService.deliverOrQueueRefund(refundPayload);
      refundInitiated = r.ok;
    }

    this.logger.log(
      `订单已取消 orderNo=${orderNo} 原状态=${status} 退余额=${balanceUsedFen}分 ` +
        `原路退款=${payAmountFen}分 通道受理=${refundInitiated}` +
        (refundPayload && !refundInitiated ? '（已入队重试）' : ''),
    );

    return {
      orderNo: order.orderNo,
      status: OrderStatus.CANCELLED,
      statusText: userStatusText(OrderStatus.CANCELLED),
      refundInitiated,
      refundedBalanceFen: balanceUsedFen,
    };
  }

  // ==========================================================================
  // 截单（T-1 24:00 · T5 / T6）—— 跑批入口，由 `tasks/cutoff.task.ts` 委托
  // ==========================================================================

  /**
   * 截单：① 未支付兜底取消 ② 已支付锁定 ③ 定格备料量基数
   *
   * 口径依据：《订单状态机与全链路流转 v1.0》§3 T-1 24:00 · §二 T5/T6
   *
   * ## 为什么这一整套必须写在订单域
   * 截单要动两样东西：**订单状态**与**分配表的备料量基数**。后者的口径是
   * 「**哪些订单算生产**」—— 这个判断只有订单域做得对（要区分 `pending_pay` 未付款、
   * `cancelled` 已取消、以及后续可能出现的退款态）。若让 meal 域或 supplier 域
   * 各自去查订单表，同一句「哪些订单算数」就会有第二份实现（本项目头号顽疾）。
   *
   * ## ⭐ 为什么顺带回写 `sold_count`（本次修复的真实缺口）
   * `ab_meal_assignment.sold_count` 注释写着「已订份数（实时累加）」，但**全仓没有任何
   * 累加点** —— 下单不加、取消不减、退款不管，它只在种子里被赋过值。而供应商的
   * 备料量（`ab_supplier_item_daily.plan_quantity`）正是拿它当聚合基数，
   * 于是**跑批推给供应商的份数恒为 0**（`ensureProducePlan` 里那句
   * 「`sold_count=0` 的分配很常见」其实不是「常见」，是「唯一可能」）。
   *
   * 收口方式与「生产计划生成即冻结」同族：**不引入实时累加**（那要在下单 / 取消 /
   * 超时 / 退款四条路径上同步维护，漏一条就是静默错账），而是**在截单这一「定格」
   * 时刻从订单表聚合一次并落库**。语义随之明确为「**截单定格的已售份数**」：
   *   · 截单前：可能为 0 或种子值 —— 此时它不承诺准确（页面勿据此下结论）
   *   · 截单后：**定格**，不再随退款 / 改单变化
   *
   * ## 备料量口径
   * 计入 `status NOT IN ('pending_pay', 'cancelled')` 的订单：
   *   · 排除未支付 —— 钱没到、单已作废
   *   · 排除已取消 —— 截单时刚被本方法置为取消
   *   · **包含后续状态（cooked / delivered / …）与退款态** —— 手动补跑时订单可能已
   *     流转到 T 日之后；而这些货**已经做了**（自营口径下采购款按实收量付，与用户
   *     是否退款无关），所以计在生产量内。截单定格后也不会因退款而回退。
   *
   * ## 幂等
   * 以 `meal_date` 为键：第二次执行时已无 `pending_pay` / `paid` 的订单，
   * 两个分支各自自然为空 —— **不需要额外幂等占位表**（与 4.11 一致）。
   *
   * ## ⚡ 批量化与并发（M5-6 · 收口报告 §二 P1-2）
   * 改前每个分支是「逐单 `findOne` 复核 + 逐单 `update` + 逐单 `insert` 审计」，
   * N 单 ≈ 3N 条 SQL，而且**每一对「复核 + 改写」之间都有一个窗口**。本批两件事一起做：
   *
   *  ① **读与审计批量化**（语义不变，纯省往返）
   *     · `findOne` ×N → 一条 `id IN (…)`。分支 ① 要的是事务内**当下**的 `balance_used`
   *       —— 运营改抵扣额走 `order-admin.service.ts#syncFrozenBalance` 会动这一列，
   *       故**不能**复用事务外 `find()` 的快照（拿旧值解冻 = 少退/多退，都是钱）。
   *     · `ab_operation_log` 逐条 `insert` → 事务末尾**一条多值 INSERT**。
   *  ② **把「复核 + 改写」合成原子占位**（顺带修掉一个同族并发缺陷）
   *     改前是「先 `findOne` 看状态、再**无条件** `update`」，两条语句之间任何并发迁移
   *     都会被**覆盖**回去：分支 ① 会**重复解冻余额**（平台多退一份钱）；
   *     分支 ② 会把一笔正在退款流程里的单**硬拉回** `cut_off`（`REFUNDABLE_STATUS`
   *     明确含 `paid`）。改后以条件更新的 `affected` 判定归属 —— **占位失败的绝不往下走**，
   *     与 P1-1（退款冲销）同一收口方式。
   *
   * ⚠️ 剩下的 **N 条条件更新是刻意保留的，不是漏改**：集合更新只回总数、不回「哪几行归我」，
   *    而每张订单都要落**独立**审计行、`balance_used` 也因人而异。替代方案三条都比它风险大：
   *    MySQL 8 无 `UPDATE … RETURNING`；`SELECT … FOR UPDATE` 在 sqlite 上不受支持
   *    （本地/生产会分叉）；基于时间戳的归因在「两次并发补跑」下会重复认领。
   *    故本批把往返数从 ~3N+1 降到 ~N+3，**没有**把 O(N) 洗成 O(1)。
   *
   * @param date 出餐日（由 `ScheduleService.targetDate('today')` 得出，即 T 日）
   */
  async cutoffByDate(date: string, operatorId?: number | null): Promise<CutoffByDateResult> {
    const now = nowTime();
    const logRepoOf = (m: EntityManager) => m.getRepository(OperationLog);

    // ---- ① 未支付 → 取消（解冻余额）--------------------------------------
    const pendings = await this.orderRepo.find({
      where: { mealDate: date, status: OrderStatus.PENDING_PAY },
      order: { id: 'ASC' },
    });
    const cancelledNos: string[] = [];
    let releasedBalanceFen = 0;

    if (pendings.length) {
      await this.dataSource.transaction(async (m: EntityManager) => {
        // ⚡ 批量重读（**1 条 SQL 取代 N 条 `findOne`**）：要的是事务内「当下」的值。
        //    ⚠️ 不能复用事务外那次 `find()` 的快照 —— `balance_used` 在 `pending_pay`
        //    期间**并非只读**：运营改抵扣额走 `order-admin.service.ts#syncFrozenBalance`，
        //    它改的正是这一列。拿旧值解冻 = 少退 / 多退，都是钱。
        const freshById = new Map(
          (await m.find(Order, { where: { id: In(pendings.map((o) => o.id)) } })).map((r) => [
            r.id,
            r,
          ]),
        );

        // 审计行先攒起来，事务末尾**一次多值 INSERT** 落库（N 条 INSERT → 1 条）
        const logs: QueryDeepPartialEntity<OperationLog>[] = [];

        for (const o of pendings) {
          const fresh = freshById.get(o.id);
          if (!fresh) continue; // 行已不存在（理论不可达：刚查出来过）

          /**
           * ⭐ 原子占位（本批修正 ①）
           *
           * 改前是「先 `findOne` 复核状态、再**无条件** `update`」——
           * 两条语句之间并发的用户自助取消（T4）可以插进来，后果是**重复解冻余额**：
           *   本跑批 `findOne` 读到 `pending_pay` → 用户取消（解冻一次）→ 本跑批再解冻
           *   第二次 = 平台**多退一份钱**；同时把对方的 `cancelledAt` / `version` 覆盖掉。
           * 与 P1-1（退款冲销「先查后写」）是**同一族**缺陷。
           *
           * 收口方式同族：把「状态复核」与「状态改写」合成**一条**条件更新，以 `affected`
           * 判定归属 —— **占位失败的绝不往下走**（钱一动不动）。
           * 这也是**批量化不能被压成一条集合更新**的原因：集合更新只给总数、不给
           * 「哪几行归我」，而下面每一行都要落一条独立审计、且`balanceUsed` 因人而异。
           */
          const claim = await m
            .createQueryBuilder()
            .update(Order)
            .set({
              status: OrderStatus.CANCELLED,
              cancelledAt: now,
              /**
               * 系统自动取消（2026-10-04）：理由固定 `timeout_unpaid`、来源 `system`。
               * ⭐ 这一行是「三处全记」里量最大的一块 —— 若不给它标 system，
               * 这批「忘付款被清」的订单会混进用户主动放弃的统计里，把流失结论带偏。
               */
              cancelReason: CANCEL_REASON_TIMEOUT_UNPAID,
              cancelSource: CANCEL_SOURCE.SYSTEM,
              version: () => 'version + 1',
            })
            .where('id = :id', { id: o.id })
            .andWhere('status = :st', { st: OrderStatus.PENDING_PAY })
            .execute();
          if ((claim.affected ?? 0) === 0) continue; // 已被 T4 自助取消处理 → 不重复退钱

          // 退券：与 T4 自助取消同一口径（券在建单时已核销，订单不成立须还原）
          await this.couponService.releaseForOrder(m, fresh.orderNo);

          const fen = toFen(fresh.balanceUsed);
          if (fen > 0) {
            await this.releaseBalance(m, fresh.userId, fen, fresh.orderNo);
            releasedBalanceFen += fen;
          }

          // 状态机 §2.1.5：每次迁移落 `ab_operation_log`。跑批没有 HTTP 请求，
          // 全局拦截器不生效，故在此**显式写入**（来源标 system）。
          logs.push({
            adminUserId: operatorId ?? null,
            module: 'order',
            action: '截单取消',
            targetId: String(fresh.id),
            requestData: { orderNo: fresh.orderNo, mealDate: date },
            snapshot: {
              fromStatus: OrderStatus.PENDING_PAY,
              toStatus: OrderStatus.CANCELLED,
              source: 'system',
              reason: 'T-1 24:00 截单：未支付兜底取消',
            },
          });
          cancelledNos.push(fresh.orderNo);
        }

        if (logs.length) await logRepoOf(m).insert(logs);
      });
    }

    // ---- ② 已支付 → 已截单（锁定，不可逆）--------------------------------
    const paids = await this.orderRepo.find({
      where: { mealDate: date, status: OrderStatus.PAID },
      order: { id: 'ASC' },
    });
    const lockedNos: string[] = [];
    let lockedQuantity = 0;

    if (paids.length) {
      await this.dataSource.transaction(async (m: EntityManager) => {
        const logs: QueryDeepPartialEntity<OperationLog>[] = [];

        for (const o of paids) {
          /**
           * ⭐ 原子占位（本批修正 ②）：同 ①，但**后果更重** —— `cut_off` 是
           * 状态机里**不可逆**的节点（`cut_off → 退款` 只能走 C6 三段式）。
           *
           * 改前是「先 `findOne` 复核、再**无条件** `update`」。并发的团长代退
           * （`REFUNDABLE_STATUS` 明确包含 `paid`，见 `refund.service.ts`）会把订单
           * 移出 `paid`，而随后的无条件 update 把它**硬拉回** `cut_off`：
           * 一笔正在退款流程里的单被重新锁死，退款链路的 `order_status_before`
           * 与真实状态就此错位。条件更新让这种行 `affected=0`，**放过而不是覆盖**。
           */
          const claim = await m
            .createQueryBuilder()
            .update(Order)
            .set({ status: OrderStatus.CUT_OFF, version: () => 'version + 1' })
            .where('id = :id', { id: o.id })
            .andWhere('status = :st', { st: OrderStatus.PAID })
            .execute();
          if ((claim.affected ?? 0) === 0) continue;

          // 状态机 §2.1.5：每次迁移落 `ab_operation_log`。跑批没有 HTTP 请求，
          // 全局拦截器不生效，故在此**显式写入**（来源标 system）。
          logs.push({
            adminUserId: operatorId ?? null,
            module: 'order',
            action: '截单锁定',
            targetId: String(o.id),
            requestData: { orderNo: o.orderNo, mealDate: date },
            snapshot: {
              fromStatus: OrderStatus.PAID,
              toStatus: OrderStatus.CUT_OFF,
              source: 'system',
              reason: 'T-1 24:00 截单：锁定并不可逆',
            },
          });
          lockedNos.push(o.orderNo);
          lockedQuantity += Number(o.quantity ?? 0);
        }

        if (logs.length) await logRepoOf(m).insert(logs);
      });
    }

    // ---- ③ 定格备料量基数 ------------------------------------------------
    const sold = await this.freezeSoldCounts(date);

    this.logger.log(
      `截单完成 date=${date} 取消未支付 ${cancelledNos.length} 单（解冻 ${releasedBalanceFen} 分）` +
        `锁定已支付 ${lockedNos.length} 单（${lockedQuantity} 份）` +
        `备料量定格 ${sold.totalQuantity} 份 / ${sold.byGroup.length} 个楼群` +
        (operatorId ? `（操作人#${operatorId}）` : '（跑批）'),
    );

    return {
      date,
      autoCancelled: {
        count: cancelledNos.length,
        orderNos: cancelledNos,
        releasedBalanceFen,
      },
      locked: { count: lockedNos.length, orderNos: lockedNos, totalQuantity: lockedQuantity },
      soldByGroup: sold.byGroup,
      totalSoldQuantity: sold.totalQuantity,
    };
  }

  // ==========================================================================
  // 自动确认兜底（T 日 14:00 · T11）—— 跑批入口，由 `tasks/auto-confirm.task.ts` 委托
  // ==========================================================================

  /**
   * 自动确认兜底：把「交付日已到、仍未确认」的单批量收口为 `completed`，并按归属计佣
   *
   * ## ⭐ 判据与手动路径（L9 `confirmPickup`）**同源** —— 2026-12-03 用户口径
   * 用户原话：「团长不手动确认时，自动兜底要能兜住，且与手动判据同源。」
   *
   * 判据一律 `canLeaderConfirm(status, mealDate, today)`（`leader-confirm-gate.ts`）：
   *   · 状态 ∈ `CONFIRMABLE_FROM_STATUSES`（paid / cut_off / cooked / delivering / delivered）；
   *   · **且** `mealDate <= 今天`（未来单一律不许确认 —— 「提前拿佣金」的风险靠这条封住）。
   *
   * ⚠️ **本方法不得再手写一份状态数组**。改前它只认 `delivered`，于是出现
   *    「团长在团长页点得动、系统 14:00 不认」—— 同一张单两条路径两种结论。
   *    生产实证：一笔 `meal_date = 2026-11-30` 的单停在 `cut_off`，既没确认也没取消，
   *    佣金一分不产生、用户端一直显示未完结。
   *
   * ## 为什么要它
   * 团长可能根本不点「一键分发」（忘了 / 忙 / 失联）。若没有兜底，这些单会永远不闭环：
   * **订单不闭环、佣金不到账、用户端一直显示「待取餐」**。这条任务是「**不依赖人操作**」
   * 的兜底能力 —— 团长配合时走 L9（即时），不配合时走它。
   *
   * ## ⭐ 异常快照必须早于确认（顺序不能反）
   * `notDelivered` 的语义是「**确认前的履约异常快照**」：到 14:00 还没走完
   * `cooked → delivering → delivered`，说明出餐/配送环节掉了链子。
   * 快照**必须**在批量确认之前取 —— 一旦先确认再统计，凡是能确认的都已成 `completed`，
   * 计数恒为 0，运营就**永远看不到**「这批货没按正常流程送到」。
   * 其中 `pending_pay` **不在** `CONFIRMABLE_FROM_STATUSES` 内（钱没付，不构成交付）
   * ⇒ 只计入快照、**不确认**。
   *
   * ## ⭐ 无归属单照常收口（钱另算）
   * `team_leader_id IS NULL`（用户未选团长）或团长档案已不存在 ⇒ 订单**照常**推进
   * `completed`（货送到了，事实必须照记），佣金交给 `accrueForOrders` 内部的
   * `isOrderAttributedTo` 归属守卫。本方法**不另写**归属判断 —— 第三份表述必然漂移。
   *
   * ⭐ 2026-12-03：孤儿单里「下单人本人系在职团长」的那部分（自购单）**要计佣**
   * （自购返点解锁后）。本方法只做一件不属于归属判断的事 ——
   * 「按下单人反查在职团长档案」（一次 `IN` 查询），判「该不该给钱」仍然全部交给
   * `accrueForOrders`。**不要**在这里另写自购/解锁判据（理由见 ③ 的注释）。
   *
   * ## 幂等与并发
   * 逐单条件更新（`WHERE id = ? AND status IN (:...CONFIRMABLE_FROM_STATUSES)`），
   * 以 `affected` 判定归属：并发下已被 L9 或上一次跑批推进过的单 `affected = 0`，
   * 跳过、且**不计佣**（计佣本身还有 `uk_commission_order_type` 兜底，双层保险）。
   * 故**重跑与手动补跑都安全**，且能补上「上次因故没跑到的单」。
   *
   * ⚡ M5-6 批量化：审计行改为**每个事务末尾一次多值 `INSERT`**（N 条 → 1 条）。
   *    判定归属的条件更新**保留逐条**，理由见 `cutoffByDate` 的「批量化与并发」小节
   *    （集合更新不回「哪几行归我」，而每张单都要落独立审计行）。
   *
   * ## 事务边界：**按团长分批**
   * 每个团长一个事务（而不是全量一个大事务）：某个团长的数据异常不会把其他团长的
   * 确认与佣金一起回滚掉。代价是理论上可能「A 团长成功、B 团长失败」—— 而失败会
   * 触发锁释放（见 `ScheduleService.run()`），补跑一遍即可，且补跑是幂等的。
   *
   * ⚠️ **晋级审计在事务外**（与 L9 一致）：钱已经计了，审计失败不该把「已确认 + 已计佣」
   *    整体回滚，故只记日志、不抛错。
   *
   * ## 审计：必须能看出「这单是系统替人确认的」
   * 每张被挂上 `completed` 的单落一条 `ab_operation_log`，其中
   *   · `snapshot.trigger = 'auto_confirm_fallback'` —— 机器可判的「系统兜底」标记；
   *   · `snapshot.fromStatus` = **确认前的真实状态**（`paid`/`cut_off`/`cooked`/`delivering`/
   *     `delivered` 之一，不再是写死的 `delivered`）—— 纠纷时能看出这单当时走到哪一步；
   *   · `snapshot.reason` 用自然语言写明「系统代替人工确认」。
   * ⚠️ `fromStatus` 取自本方法 SELECT 时的快照。并发下若该行被别处从 `paid` 推到 `cut_off`、
   *    再被本方法推进，日志里的 `fromStatus` 会是最初读到的值 —— 这是有意的取舍（宁可记
   *    「它曾经是什么」，也不为了一个更精确的 from 去多读一次数据库、把事务拖长）。
   */
  async autoConfirmByDate(
    date: string,
    operatorId?: number | null,
  ): Promise<AutoConfirmByDateResult> {
    const at = nowTime();
    const today = todayBj();
    const logRepoOf = (m: EntityManager) => m.getRepository(OperationLog);

    // ---- ① 履约异常快照（**必须在确认之前**取，见方法头「顺序不能反」）--------
    const abnormal = await this.orderRepo.find({
      where: { mealDate: date, status: In(OrderService.NOT_DELIVERED_STATUSES) },
      order: { id: 'ASC' },
    });
    const byStatus: Record<string, number> = {};
    for (const o of abnormal) byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;

    // ---- ② 待确认：与 L9 **同源**（状态集 + 交付日已到）----------------------
    const scoped = await this.orderRepo.find({
      where: { mealDate: date, status: In(CONFIRMABLE_FROM_STATUSES) },
      order: { id: 'ASC' },
    });
    /**
     * 双重过滤，两件事各管一半，不是重复：
     *   · 上面的 `In(...)` 是**取数范围**（用同一个常量，别再手写一份）；
     *   · 这里的 `canLeaderConfirm` 是**唯一判据**（含 `mealDate <= 今天` 的时间闸）。
     * 手动补跑允许传入未来日期，此时 `mealDate = date` 恰好会把未来单取进来 ——
     * 时间闸必须逐单过，不能靠调用方传对日期。
     *
     * ⚠️ 门禁代价（如实登记，别以为它在盯着）：`order:edges` **静态解析不了**
     *    `CONFIRMABLE_FROM_STATUSES` 这种**跨文件 import 的常量数组**，故本方法下面两处
     *    条件更新会成为「未解析（守卫是动态值）」并被显式列出（`order:edges` 输出里点名的
     *    `order.service.ts:1320` / `:1429`）。补偿控制是
     *    `test/unit/leader-confirm-gate.spec.ts` 那条「`CONFIRMABLE_FROM_STATUSES` 与
     *    `ORDER_TRANSITIONS` 的 `→completed` 源状态集**双向相等**」——所以：
     *    **要改可确认的状态集，改常量，别在这里写第二个数组**。
     */
    const confirmables = scoped.filter((o) => canLeaderConfirm(o.status, o.mealDate, today));

    const byLeader = new Map<number, Order[]>();
    const orphans: Order[] = [];
    for (const o of confirmables) {
      const lid = o.teamLeaderId == null ? null : Number(o.teamLeaderId);
      if (!lid) {
        orphans.push(o);
        continue;
      }
      const list = byLeader.get(lid) ?? [];
      list.push(o);
      byLeader.set(lid, list);
    }

    const leaders: AutoConfirmByDateResult['leaders'] = [];
    const promotions: AutoConfirmByDateResult['promotions'] = [];
    /** ⭐ F-10：「钱停住了」的原因一律进这里（与 `settlePending` 的 `skippedReasons` 同名同义） */
    const skippedReasons: string[] = [];
    /**
     * ⭐ **计佣侧的跳过原因聚合**（2026-12-04 新增 · 可观测性）
     *
     * ## 为什么必须补这一块
     * `skippedReasons` 原先只收「团长已注销」一类。而 `accrueForOrders` 内部有**四个
     * `continue`**（自购未解锁 / 未归属本团长 / 自购×当下停职 / 他人单×收口时刻停职），
     * **一条都不进**这里。于是日志只会说：
     *
     *     自动确认 date=2026-05-10 确认 6 单（0 份 / 1 个团长）计佣 ¥0.00
     *
     * —— **「6 单」和「0 份」同时出现，却说不出为什么**。2026-12-04 排查 `§29` 那 16 条
     * 红时，正是被这句话卡了半小时：确认了事实、没有计佣对象，两种可能（自购 / 未归属）
     * 在日志上长得一模一样，只能去读代码。
     *
     * ## 为什么聚合、不逐单
     * 一批 50 单若逐单 push，WARN 会刷成 50 行，「哪一类问题」反而看不见。
     * 聚合后每类最多一行，带上单数 —— 运营一眼能判「要不要动作」。
     *
     * ## ⚠️ 四类**绝不能合并**（见 `AccrueForOrdersResult` 各字段注释）
     *   · `self`（自购未解锁）= 规矩如此，**无需动作**；
     *   · `unattributed`（未归属）= 归属缺失，**要查**这单为什么没有团长；
     *   · `inactiveSelf`（自购 × 当下停职）= 停职者不给返点，查人事流程；
     *   · `inactiveOther`（他人单 × 收口时刻停职）= **停职后还有人把单收口了**，要查派单/交付。
     * 合成一个数，四种处置就分不开，等于把业务线索吃掉。
     */
    const accSkip = {
      self: 0,
      unattributed: 0,
      inactiveSelf: 0,
      inactiveOther: 0,
      /**
       * ⚠️ 语义是**放行**，不是跳过 —— 这些单的佣金**已经照发**。
       * 它衡量的是「状态留痕写点覆盖得够不够」，与「业务上有人违规派单」是两件不同的事。
       * 文案里必须说清，否则运营会反向理解成「有 N 单没给钱」。
       */
      noStatusLog: 0,
    };
    /** 本次**真正**推进成功的订单 id（用于算「异常快照里有几单已被收口」） */
    const confirmedIds = new Set<number>();
    let confirmedCount = 0;
    let confirmedQuantity = 0;
    let commissionFen = 0;

    /**
     * 把一次「确认 + 计佣」的结论并入**按团长**的汇总行
     *
     * ⚠️ 必须**合并**而不是 push：同一个团长可能从两条路径各来一批
     * （归属他的单走 `byLeader`，他本人的自购孤儿单走 ③）——
     * 直接 push 会在 `leaders` 里出现两行同一团长，运营按行加总就对不上 `commissionFen`。
     */
    const mergeLeaderStat = (
      leaderId: number,
      leaderName: string,
      count: number,
      quantity: number,
      fen: number,
    ): void => {
      if (!count) return;
      const row = leaders.find((l) => Number(l.leaderId) === Number(leaderId));
      if (row) {
        row.count += count;
        row.quantity += quantity;
        row.commissionFen += fen;
        return;
      }
      leaders.push({ leaderId, leaderName, count, quantity, commissionFen: fen });
    };

    for (const [leaderId, orders] of byLeader) {
      const leader = await this.leaderRepo.findOne({ where: { id: leaderId } });
      if (!leader) {
        // 团长档案已不存在 → 单仍要收口（履约已发生），但**不猜团长、不计佣**。
        // 归入 orphan 统计（下面统一处理），并留下告警。
        this.logger.warn(`自动确认：团长档案 #${leaderId} 不存在，${orders.length} 单转无归属处理`);
        orphans.push(...orders);
        continue;
      }

      /**
       * ⭐ F-10 闸门（写钱第一道）：这个团长**还是不是个能收钱的人**
       *
       * 放在事务**外**、且**不抛异常**（与写钱款 `settlePending` 同款纪律）：
       *   · 不抛 —— `byLeader` 是**逐团长**处理的，抛错会连带把**后面所有团长**的
       *     确认与计佣一起中断，而它们与这笔坏账毫无关系；
       *   · 判定用全局唯一实现 `UserPayeeService.canReceiveMoney`，不在此自写 if。
       * `false` ⇒ 订单**照常收口**（货已送到，事实照记），但**不计佣**，
       * 并把原因推进 `skippedReasons` 让运营看见。
       */
      const leaderUser = Number(leader.userId);
      const canReceive = await this.payee.canReceiveMoney(leaderUser);
      if (!canReceive) {
        this.logger.warn(
          `自动确认：团长 #${leaderId}（用户 #${leaderUser}）已注销或不具备收款资格，` +
            `${orders.length} 单收口但**不计佣**（不产生取不出来的钱，请人工核实这笔佣金的归属）`,
        );
      }

      const outcome = await this.dataSource.transaction(async (m: EntityManager) => {
        const transitioned: Order[] = [];
        const logs: QueryDeepPartialEntity<OperationLog>[] = [];
        for (const o of orders) {
          /**
           * 条件更新：仅当**仍是可确认状态**才推进（防与 L9 / 重复跑批 / 退款并发）。
           *
           * 守卫用 `CONFIRMABLE_FROM_STATUSES`（与手动路径 L9 同一条集合）：
           * 改前写死 `status = 'delivered'`，于是卡在 `cut_off` 的单永远推进不了。
           */
          const upd = await m
            .createQueryBuilder()
            .update(Order)
            .set({ status: OrderStatus.COMPLETED, completedAt: at })
            .where('id = :id', { id: o.id })
            .andWhere('status IN (:...st)', { st: CONFIRMABLE_FROM_STATUSES })
            .execute();
          if ((upd.affected ?? 0) === 0) continue;

          /**
           * ⭐ **顺序铁律**：① 先把「确认前的真实状态」取进局部变量 →
           * ② 用它构造审计行 → ③ 再回写内存实体 → ④ 最后 push 进 `transitioned`
           *
           * ⛔ 不许颠倒，也不许回写 `o.status`：
           *   · 回写 `o.status = completed` 之后，下面两处 `snapshot.fromStatus` /
           *     `requestData.fromStatus` 会一起变成 `completed → completed`，
           *     「这次是**系统替人**兜底收口」的机器可判证据（`trigger`）就假了 ——
           *     而 `order:edges` 只对账「哪些边声明了」，查不出「某一行记错了边」。
           *   · 回写 `o.completedAt` 是**必须**的（本批头号坑）：佣金判据按
           *     `completed_at` 判「那一刻团长在不在职」，不回写就拿到 `undefined`
           *     ⇒ 他人单会按旧口径**放行多发**，且不报错。
           * 形状收在 `stampCompletedAt`（唯一实现），三处调用点共用。
           */
          const fromStatus = o.status;
          // 状态机 §2.1.5：每次迁移落 `ab_operation_log`。跑批没有 HTTP 请求，
          // 全局拦截器不生效，故在此**显式写入**（来源标 system）。
          // ⚡ 攒到事务末尾**一次多值 INSERT**（N 条 INSERT → 1 条）——
          //    `affected` 已经把「哪些真的迁移了」判死，故归因不受批量化影响。
          logs.push({
            adminUserId: operatorId ?? null,
            module: 'order',
            action: '自动确认收货',
            targetId: String(o.id),
            requestData: {
              orderNo: o.orderNo,
              mealDate: date,
              teamLeaderId: leaderId,
              /** 与 `snapshot.fromStatus` 同值，放这里是为了用单号直查日志时也能看到 */
              fromStatus,
            },
            snapshot: {
              /** ⭐ **确认前的真实状态**（不是写死的 `delivered`）—— 见方法头「审计」 */
              fromStatus,
              toStatus: OrderStatus.COMPLETED,
              source: 'system',
              /** 机器可判的来源标记：这单是**系统替人确认**的，不是团长亲手点的 */
              trigger: 'auto_confirm_fallback',
              reason:
                `T 日 14:00 系统兜底收口（团长未确认交付）：` +
                `确认前状态 ${fromStatus}，未走完 cooked→delivering→delivered 正常送达流程，` +
                `由系统代替人工确认`,
            },
          });

          transitioned.push(stampCompletedAt(o, at));
        }
        if (logs.length) await logRepoOf(m).insert(logs);

        // 计佣：只对**本次真正推进**的单计（口径与 L9 共用 `accrueForOrders`，写 pending）
        // ⚠️ F-10：团长不可收款 ⇒ 一分钱都不计（也不写 pending），避免次日自动变成悬空钱
        /**
         * ⚠️ 类型必须是 `AccrueForOrdersResult`，**不能写回手写内联形状**（2026-12-04 订正）
         *
         * 原先这里写的是 `{ count; quantity; amountFen; orderNos }` 四个字段 —— 于是
         * `acc.selfSkipped` / `acc.unattributedSkipped` 这些字段**静态上根本拿不到**，
         * 跳过原因也就顺理成章地没人去用（TS 直接报「属性不存在」）。
         * **类型把可观测性挡掉了**，而运行时那些字段一直都在。
         */
        const acc: AccrueForOrdersResult = canReceive
          ? await this.commission.accrueForOrders(leader, transitioned, 'FLEX_MANUAL', m)
          : {
              count: 0,
              quantity: 0,
              amountFen: 0,
              orderNos: [],
              // 不可收款时压根没进计佣判定，故四类跳过恒 0 —— 它本身的原因见上方
              // `canReceive === false` 的 `skippedReasons`（团长已注销）。
              selfSkipped: 0,
              unattributedSkipped: 0,
              inactiveSelfSkipped: 0,
              inactiveOtherSkipped: 0,
              noStatusLogPassed: 0,
              selfAccrued: 0,
            };
        return { transitioned, acc };
      });

      confirmedCount += outcome.transitioned.length;
      confirmedQuantity += outcome.acc.quantity;
      commissionFen += outcome.acc.amountFen;
      /**
       * ⭐ 计佣侧跳过原因聚合（见 `accSkip` 定义处）
       * `accrueForOrders` 对本团长的 `transitioned` 是**整批一次**调用，
       * 故这里的计数本身就等于「该团长在本批被跳过的单数」，无需再分摊。
       */
      accSkip.self += outcome.acc.selfSkipped;
      accSkip.unattributed += outcome.acc.unattributedSkipped;
      accSkip.inactiveSelf += outcome.acc.inactiveSelfSkipped;
      accSkip.inactiveOther += outcome.acc.inactiveOtherSkipped;
      accSkip.noStatusLog += outcome.acc.noStatusLogPassed;
      for (const o of outcome.transitioned) confirmedIds.add(Number(o.id));

      if (outcome.transitioned.length) {
        mergeLeaderStat(
          leaderId,
          leader.realName ?? '',
          outcome.transitioned.length,
          outcome.acc.quantity,
          outcome.acc.amountFen,
        );
      }

      // ⭐ F-10 留痕：**只有真正收口了单却一分没计**才值得报（否则只是空跑）
      //    这里刻意带上单号数量与出餐日，运营能直接拿着去后台核这一个团长。
      if (!canReceive && outcome.transitioned.length) {
        skippedReasons.push(
          `团长 #${leaderId}（用户 #${leaderUser}）已注销，` +
            `${outcome.transitioned.length} 单已收口但未计佣（佣金悬空，请人工核实这笔钱的归属）`,
        );
      }

      // C2 晋级审计（事务外，与 L9 一致）：计佣即改变「月单」，故必须重算。
      // ⚠️ `monthOrdersOf` 两段式后已改为统计 `pending + settled`
      //    （见 `promotion.service.ts`），否则晋级会晚一天。
      try {
        const audit = await this.promotion.audit(leaderId);
        if (audit?.promoted) {
          promotions.push({
            leaderId,
            from: audit.before,
            to: audit.after,
            rate: audit.rate,
          });
        }
      } catch (e) {
        this.logger.warn(
          `自动确认：团长 #${leaderId} 晋级审计失败（不影响确认与计佣）：${(e as Error).message}`,
        );
      }
    }

    // ---- ③ 无归属团长的单：**照常收口**；其中「本人是团长」的自购单还要计佣 ----
    /**
     * ⚠️ 改前这里对孤儿单**直接跳过确认**（`continue`）⇒ 若团长不点，订单永远不闭环。
     *    用户口径是「**能确认、但不给钱**」：
     *      · 收口 —— 货送到了，事实必须照记（否则每一轮跑批都会再跳过它，永远自愈不了）；
     *      · 钱   —— `team_leader_id` 为空就没有佣金对象，本方法**不在这里判归属**
     *               （唯一实现是 `accrueForOrders` 内的 `isOrderAttributedTo`）。
     *
     * ## ⭐⭐ 2026-12-03：自购返点上线后，这里**必须接上计佣**（否则「谁点谁有钱」）
     *
     * 孤儿单里有一类是**团长自购**（下单强制二选一，本人系在职团长时订单落 NULL）。
     * 自购返点解锁后，这张单在**手动确认**（L9）路径上会计佣；若本方法不接，
     * 就变成：
     *   · 团长手动点确认 → **有返点**；
     *   · 他不点、靠 14:00 兜底 → **没有返点**。
     * 同一张单两条路径两种结论 —— 正是本项目头号顽疾「两个真相」。
     * （自动确认与手动确认**必须同源**，这条纪律在本方法头已经写过一次。）
     *
     * ## 怎么判「这单的下单人是不是某位在职团长」
     * 孤儿单的 `team_leader_id` 为空，故只能按下单人反查：
     * `ab_team_leader WHERE user_id IN (...) AND status = ACTIVE`。
     * **一次查询**取回后建 `Map<userId, leader>` —— 严禁在循环里逐单查（N+1）。
     *
     * ## ⚠️ 计佣必须走同一入口
     * 逐单调 `accrueForOrders(leader, [o], 'FLEX_MANUAL', m)`，**不要**在这里另写一份
     * 「是不是自购 / 解锁了没有」的判据 —— 那会马上变成第三份表述，且下一批改口径必漏。
     * 交给它判的结果是诚实的：没解锁 ⇒ `selfSkipped`（零佣金）；解锁 ⇒ 计价。
     *
     * ## ⚠️ 哪些孤儿单**不**走计佣
     * `team_leader_id` **非空但指向已删档案**的那些（上一段 `byLeader` 循环把它们推进
     * `orphans`）：归属是存在的、只是对象消失了。兜底路径**不据此改判给下单人** ——
     * 那等于「谁的档案被删了，钱就归下单的人」，一条没人验证过的规则。
     * 它们维持原口径：只收口、不计佣，并在审计行里写明原因。
     */
    let orphanConfirmed = 0;
    if (orphans.length) {
      /**
       * 自购孤儿单的下单人 → 在职团长档案（**一次查询**）
       *
       * 只取 `team_leader_id IS NULL` 的那些单号对应的人：
       * 归属指向已删档案的单不参与（见上「哪些孤儿单不走计佣」）。
       */
      const selfUserIds = [
        ...new Set(
          orphans
            .filter((o) => o.teamLeaderId == null)
            .map((o) => Number(o.userId))
            .filter((id) => Number.isFinite(id) && id > 0),
        ),
      ];
      const selfLeaders = selfUserIds.length
        ? await this.leaderRepo.find({
            where: { userId: In(selfUserIds), status: LeaderStatus.ACTIVE },
          })
        : [];
      const selfLeaderOf = new Map(selfLeaders.map((l) => [Number(l.userId), l]));

      /**
       * F-10 收款资格（事务外批量判一次，与 `byLeader` 分支同一实现）
       *
       * 注销用户的佣金一旦计出（哪怕只是 `pending`）次日就会变成提不出来的钱；
       * 本分支是新开的一条写钱路径，**必须**继承同一道闸门，不能因为「只是自购返点」
       * 就绕过 —— 钱的性质与被拦的那笔完全一样。
       */
      const accruableLeaderIds = new Set<number>();
      for (const [uid, l] of selfLeaderOf) {
        if (await this.payee.canReceiveMoney(uid)) {
          accruableLeaderIds.add(Number(l.id));
        } else {
          skippedReasons.push(
            `团长 #${l.id}（用户 #${uid}）已注销，其自购孤儿单将收口但未计佣` +
              `（佣金悬空，请人工核实这笔钱的归属）`,
          );
        }
      }

      await this.dataSource.transaction(async (m: EntityManager) => {
        const logs: QueryDeepPartialEntity<OperationLog>[] = [];
        for (const o of orphans) {
          const upd = await m
            .createQueryBuilder()
            .update(Order)
            .set({ status: OrderStatus.COMPLETED, completedAt: at })
            .where('id = :id', { id: o.id })
            .andWhere('status IN (:...st)', { st: CONFIRMABLE_FROM_STATUSES })
            .execute();
          if ((upd.affected ?? 0) === 0) continue;

          /**
           * ⭐ **顺序铁律（本分支尤其危险）**：先取 `fromStatus` → 再回写实体 → 再算钱 → 再构造 logs
           *
           * ⛔ 本分支的 `accrueForOrders` 在 `logs.push` **之前**（byLeader 分支在之后），
           *    所以这里若回写 `o.status`，下面两处 `fromStatus` 会读成 `completed`
           *    ⇒ 审计行变成「completed → completed」，证据作废。
           *    **同一个回写动作在一处安全、另一处不安全 —— 这正说明 `o.status` 不该回写。**
           *
           * ⚠️ 诚实边界：本分支今天只对**自购单**计佣，而自购判的是「当下在职」
           *    （不读 `completed_at`）⇒ 这条回写**当前不改变任何金额**。仍然写，两个理由：
           *    ① 形状统一：三处调用点共用同一个函数，少一处就多一个「下一个人照抄错」的机会；
           *    ② 变体保护：若将来这条分支允许「他人孤儿单」计佣（判据就会读那一刻），
           *    缺这行会**静默放开**（`undefined` ⇒ 无留痕 ⇒ 按旧口径放行）。
           *    ⑫d 用例从**入参侧**钉住它（行为侧今天观测不到差别）。
           */
          const fromStatus = o.status;
          stampCompletedAt(o, at);

          orphanConfirmed += 1;
          confirmedIds.add(Number(o.id));

          /**
           * 计佣（**只对「`team_leader_id IS NULL` 且下单人是在职团长 且 团长就服务这栋楼」的单**）
           *
           * ⚠️ 计佣结果以 `acc.count > 0` 为准，不以「有没有找到团长」为准：
           *    找到了团长但**没解锁返点**时 `accrueForOrders` 会跳过（`selfSkipped`），
           *    此时若照「找到团长」写「已计佣」，审计行就是假的。
           *
           * ## ⭐ 换楼守卫（2026-12-03 · P1-5）
           *
           * 反查到的团长必须**服务这单所在的楼**，否则当作「没有自购团长」：
           * 订单照常收口，**不计佣**，走无归属分支。
           *
           * 理由（不是洁癖，是同一条判据被违反）：`common/utils/order-scope.ts` 头注写着
           * 「**归属（钱）与可见范围（看）是同一件事**」。团长从 3 号楼调到 7 号楼之后：
           *   · 他在 3 号楼的旧自购单**他自己已经看不见**（可见范围条件带
           *     `buildingId = 团长当前楼`）；
           *   · 而本处按「下单人 = 某在职团长」就计佣 ⇒ **看不见的单照拿钱**。
           * 这正是那句话被违反的形状，且方向与「多发」一致（多发收不回）。
           *
           * 判据用唯一实现 `leaderServesBuilding`（**不要**在这里手写
           * `Number(a) === Number(b)`：它还要处理 `buildingId` 缺值 ——
           * `null` 时返回 false，即「没有楼就没有服务关系」，与 `pickContactLeader` 同口径）。
           *
           * ⚠️ 保留批量反查（`leaderRepo.find` **一次**）再逐单判：换楼判定是纯内存比较，
           *    绝不能退化成「每单查一次团长」（N+1，一批 50 单就是 50 次点查）。
           */
          const selfLeaderRaw =
            o.teamLeaderId == null ? selfLeaderOf.get(Number(o.userId)) : undefined;
          /** 换楼：档案在、但服务楼与本单不一致 ⇒ 视为「没有自购团长」（见上） */
          const selfLeaderMovedAway =
            selfLeaderRaw != null && !leaderServesBuilding(selfLeaderRaw.buildingId, o.buildingId);
          const selfLeader = selfLeaderMovedAway ? undefined : selfLeaderRaw;
          const acc =
            selfLeader && accruableLeaderIds.has(Number(selfLeader.id))
              ? await this.commission.accrueForOrders(selfLeader, [o], 'FLEX_MANUAL', m)
              : null;
          const credited = acc?.count ?? 0;
          /**
           * ⭐ 同上（见 `accSkip` 定义处）。
           * ⚠️ 与 byLeader 分支的差别：本分支是**逐单**调用 `accrueForOrders`，
           *    所以这里逐单累加；`acc` 为 `null`（没找到自购团长 / 不可收款）时不计。
           */
          if (acc) {
            accSkip.self += acc.selfSkipped;
            accSkip.unattributed += acc.unattributedSkipped;
            accSkip.inactiveSelf += acc.inactiveSelfSkipped;
            accSkip.inactiveOther += acc.inactiveOtherSkipped;
            accSkip.noStatusLog += acc.noStatusLogPassed;
          }

          if (credited > 0 && selfLeader) {
            commissionFen += acc!.amountFen;
            mergeLeaderStat(
              Number(selfLeader.id),
              selfLeader.realName ?? '',
              credited,
              acc!.quantity,
              acc!.amountFen,
            );
          }

          logs.push({
            adminUserId: operatorId ?? null,
            module: 'order',
            action: '自动确认收货',
            targetId: String(o.id),
            requestData: {
              orderNo: o.orderNo,
              mealDate: date,
              teamLeaderId: o.teamLeaderId ?? null,
              fromStatus,
            },
            snapshot: {
              fromStatus,
              toStatus: OrderStatus.COMPLETED,
              source: 'system',
              trigger: 'auto_confirm_fallback',
              /**
               * ⚠️ **三种**原因必须写清楚是哪一种（运维据此决定要不要动手）：
               *   · 自购单 + 已计佣 → 正常业务，无需动作；
               *   · 无归属 + 未计佣 → 归属缺失，要去查这单为什么没有团长；
               *   · 下单人是团长但**已不在本楼服务** + 未计佣 → 换楼遗留，属正常
               *     （他要是在新楼，旧楼那张单按口径不计佣），**但要能看出来**：
               *     否则它会和「归属缺失」同形，运维会去追一个不存在的团长。
               * 只在 requestData 里给 `teamLeaderId: null` 是**看不出来的**：三种情形都是 null。
               */
              reason:
                credited > 0
                  ? `T 日 14:00 系统兜底收口（团长未确认交付）：确认前状态 ${fromStatus}；` +
                    `下单人本人系在职团长 ⇒ 判定为自购单，已收口并计佣` +
                    `（source=self_unlocked，团长 #${Number(selfLeader!.id)}）`
                  : selfLeaderMovedAway && selfLeaderRaw
                    ? `T 日 14:00 系统兜底收口（团长未确认交付）：确认前状态 ${fromStatus}；` +
                      `下单人本人是在职团长 #${Number(selfLeaderRaw.id)}，` +
                      `但其现在服务楼#${Number(selfLeaderRaw.buildingId)} 与本单楼#${Number(o.buildingId)} ` +
                      `不一致（换楼遗留的旧楼自购单）⇒ 收口但不计佣：` +
                      `可见范围与归属同口径，他看不见这单也就不该拿这单的钱`
                    : `T 日 14:00 系统兜底收口（团长未确认交付）：确认前状态 ${fromStatus}；` +
                      `无归属团长（team_leader_id 为空或团长档案不存在）⇒ 收口但不计佣`,
            },
          });
        }
        if (logs.length) await logRepoOf(m).insert(logs);
      });
    }

    /**
     * 异常快照里**已被本次收口**的单数（`notDelivered.count - 它` = 仍需人工处理）。
     *
     * 典型「仍需人工处理」= `pending_pay`（未付款不确认）与退款流程中的单。
     */
    const abnormalConfirmed = abnormal.filter((o) => confirmedIds.has(Number(o.id))).length;
    const notDeliveredCount = abnormal.length;
    const stillAbnormal = notDeliveredCount - abnormalConfirmed;
    this.logger.log(
      `自动确认 date=${date} 确认 ${confirmedCount} 单（${confirmedQuantity} 份 / ${leaders.length} 个团长）` +
        `计佣 ¥${(commissionFen / 100).toFixed(2)}（pending，次日 02:00 入账）` +
        `· 无归属收口 ${orphanConfirmed} 单` +
        `· 确认前履约异常 ${notDeliveredCount} 单（其中 ${abnormalConfirmed} 单已兜底收口）` +
        (operatorId ? `（操作人#${operatorId}）` : '（跑批）'),
    );
    /**
     * ⭐ **计佣侧跳过原因落进 WARN**（2026-12-04 补 · 见 `accSkip` 定义处）
     *
     * 每类最多一行、带单数，且文案直接写**该做什么动作** —— 运营不该靠读代码去判断
     * 「自购未解锁」和「未归属」哪个要找人对账。四类的处置完全不同，故不合并。
     */
    if (accSkip.self) {
      skippedReasons.push(
        `自购未解锁返点 ${accSkip.self} 单未计佣` +
          `（规矩如此、无需动作：团长本人订单在自购返点解锁前不发钱，解锁后照常计佣）`,
      );
    }
    if (accSkip.unattributed) {
      skippedReasons.push(
        `未归属本团长 ${accSkip.unattributed} 单未计佣` +
          `（**要查**：订单无归属团长或归属指向别人 —— 这条说「事实有、钱不该给他」）`,
      );
    }
    if (accSkip.inactiveSelf) {
      skippedReasons.push(
        `自购单但团长当下已停职 ${accSkip.inactiveSelf} 单未计佣` +
          `（停职者不给返点，查人事流程）`,
      );
    }
    if (accSkip.inactiveOther) {
      skippedReasons.push(
        `他人单在确认收口时刻团长已停职 ${accSkip.inactiveOther} 单未计佣` +
          `（**要查**：停职之后还有谁把这些单收口了 —— 排期没清，还是补确认批处理扫到了旧单）`,
      );
    }
    if (accSkip.noStatusLog) {
      skippedReasons.push(
        `⚠️ 他人单在收口时刻无任何状态留痕、按旧口径放行 ${accSkip.noStatusLog} 单` +
          `（**这些单的佣金已照发**：此数衡量的是状态写点覆盖不足，不是「有单没给钱」）`,
      );
    }
    // ⭐ F-10：钱被拦下的原因必须进 WARN（与 `commission-settle.task.ts:83` 同款）
    if (skippedReasons.length) {
      this.logger.warn(`自动确认 date=${date} 有跳过项：${skippedReasons.join('；')}`);
    }
    /**
     * ⚠️ 这条 WARN 措辞得小心：`notDelivered` 是**确认前**的快照，其中大部分单本次已被
     *    兜底收口。喊它的目的不是「快去看那些没确认的单」，而是
     *    「**这批货没按正常流程送到**，出餐/配送环节多半掉了链子，请核查」。
     */
    if (notDeliveredCount) {
      this.logger.warn(
        `自动确认 date=${date} 有 ${notDeliveredCount} 单到 14:00 仍未走完正常送达流程` +
          `（${Object.entries(byStatus)
            .map(([s, n]) => `${s}=${n}`)
            .join(' / ')}）` +
          `—— 其中 ${abnormalConfirmed} 单已由系统兜底收口，` +
          `${stillAbnormal} 单仍停在原状态（多为未支付/退款中），请核查出餐与配送环节`,
      );
    }

    return {
      date,
      confirmedCount,
      confirmedQuantity,
      commissionFen,
      leaders,
      notDelivered: {
        count: notDeliveredCount,
        byStatus,
        orderNos: abnormal.map((o) => o.orderNo),
      },
      abnormalConfirmed,
      orphanConfirmed,
      skippedReasons,
      promotions,
    };
  }

  /**
   * 按楼群聚合「计入生产」的订单份数，回写 `ab_meal_assignment.sold_count`
   *
   * 口径见 `cutoffByDate()` 注释。本方法**幂等**（每次按当前订单重算覆盖），
   * 因此手动补跑能得到与跑批相同的数。
   */
  private async freezeSoldCounts(date: string): Promise<{
    byGroup: Array<{ buildingGroupId: number; quantity: number }>;
    totalQuantity: number;
  }> {
    const rows = await this.orderRepo
      .createQueryBuilder('o')
      .select('o.building_group_id', 'buildingGroupId')
      .addSelect('SUM(o.quantity)', 'quantity')
      .where('o.meal_date = :date', { date })
      .andWhere('o.status NOT IN (:...excluded)', {
        excluded: [OrderStatus.PENDING_PAY, OrderStatus.CANCELLED],
      })
      .groupBy('o.building_group_id')
      .getRawMany<{ buildingGroupId: string | number; quantity: string | number }>();

    const byGroup = rows.map((r) => ({
      buildingGroupId: Number(r.buildingGroupId),
      quantity: Number(r.quantity ?? 0),
    }));

    const assignments = await this.assignmentRepo.find({ where: { mealDate: date } });
    const qtyOf = new Map(byGroup.map((g) => [g.buildingGroupId, g.quantity]));
    for (const a of assignments) {
      const next = qtyOf.get(a.buildingGroupId) ?? 0;
      if (Number(a.soldCount) === next) continue;
      /**
       * ⚠️ 本处**刻意**保留「内存快照自增」写法（2026-10-08 复查裁定：不收口）
       *
       * 与钱/订单状态那几处不同，这里可接受的三条理由：
       *   ① **写的是重算值，不是读-改-写**：`next` 由当日订单聚合得出，本方法幂等
       *      （见方法头注释「每次按当前订单重算覆盖」）—— 即使两路并发，写进去的是
       *      **同一个数**，不存在「后写覆盖掉一个不同的值」；
       *   ② **单写者**：只有 4.x 备货定格跑批与它的手动补跑口会调本方法，
       *      且跑批侧有任务锁，补跑是幂等的；
       *   ③ 改真 CAS 要连带改这里的「重算 → 覆盖」语义，回归面会扩到备货链路，
       *      收益不匹配（见 2026-10-08 批次裁定）。
       * ⚠️ 若将来出现**第二个会动 `sold_count` 的写点**，第 ① 条即失效，
       *    那时必须改成 `version: () => 'version + 1'` + `WHERE version = :v`。
       */
      await this.assignmentRepo.update(
        { id: a.id },
        { soldCount: next, version: (a.version ?? 0) + 1 },
      );
    }

    return {
      byGroup,
      totalQuantity: byGroup.reduce((s, g) => s + g.quantity, 0),
    };
  }

  // ==========================================================================
  // 支付成功入账（由 payment 域在回调/轮询确认后调用，T2）
  // ==========================================================================
  async markPaid(
    orderNo: string,
    transactionId: string,
    amountFen: number,
    raw?: unknown,
  ): Promise<{ changed: boolean; reason?: string }> {
    const order = await this.orderRepo.findOne({ where: { orderNo } });
    if (!order) {
      this.logger.error(`支付回调对应的订单不存在：orderNo=${orderNo}（不予入账）`);
      return { changed: false, reason: 'order_not_found' };
    }

    // 幂等：已是 paid 及之后的状态，直接返回（微信重复通知）
    if (order.status !== OrderStatus.PENDING_PAY) {
      if (order.status === OrderStatus.CANCELLED && amountFen > 0) {
        // 状态机 §七 风险项：回调延迟到账（>30min 已取消）→ 自动原路退款 + 告警
        this.logger.error(
          `⚠️ 支付回调延迟到达，订单已取消 orderNo=${orderNo}，将自动原路退款 ${amountFen} 分`,
        );
        // M4-3：建单在事务内、通道调用走队列（异常路径不要求即时，自愈优先）。
        // ⚠️ 三处「退微信实付」的路径（取消 / 延迟到账 / 审批退款）从此共用
        //    RefundService 的建单 + 通道执行，不再各写一套。
        const r = await this.refundService.refundLatePayment(
          orderNo,
          amountFen,
          '回调延迟到达（订单已取消）自动退款',
        );
        if (!r.queued) {
          this.logger.error(`⚠️ 自动退款未入队（${r.reason ?? '-'}），订单 ${orderNo} 需人工核对`);
        }
      }
      return { changed: false, reason: `status=${order.status}` };
    }

    // 金额核对：实付金额必须与订单 payAmount 一致，否则告警但不入账（防篡改）
    const expectedFen = toFen(order.payAmount);
    if (amountFen !== expectedFen) {
      this.logger.error(
        `⚠️ 支付金额不一致，拒绝入账 orderNo=${orderNo} 期望=${expectedFen}分 实收=${amountFen}分`,
      );
      return { changed: false, reason: 'amount_mismatch' };
    }

    const now = nowTime();
    let applied = false;
    await this.dataSource.transaction(async (m: EntityManager) => {
      // ⭐ 先抢占状态（**带守卫**），再谈扣钱。
      //    事务外的 `order` 只是一份**快照**：从读到写之间，订单可能已被
      //    · 用户自助取消（U11）/ 团长代退 → `cancelled`
      //    · 截单跑批 → `cancelled`
      //    · 另一次重复的支付回调 → 已是 `paid`
      //    此前这里写成 `.update({ id }, { status: PAID })` —— **WHERE 只有 id**，
      //    于是上面的任何一种并发都会把订单**写回 paid**（已取消的单复活），
      //    而 `version: (order.version ?? 0) + 1` 用的是内存快照值，乐观锁等于没上。
      //    ⭐ 全仓 11 处订单写入点，本处曾是全仓**唯一**不带 status 条件的
      //       （同文件 U11 自助取消 `:545` 即是正确范式），2026-10-07 整体复查①补齐。
      const claim = await m
        .createQueryBuilder()
        .update(Order)
        .set({
          status: OrderStatus.PAID,
          paidAt: now,
          // ⭐ SQL 表达式自增，不用内存快照值
          version: () => 'version + 1',
        })
        .where('id = :id AND status = :from', {
          id: Number(order.id),
          from: OrderStatus.PENDING_PAY,
        })
        .execute();

      if ((claim.affected ?? 0) === 0) {
        // 并发落空：**不扣余额、不写流水**（否则就是「订单已取消，钱还被扣了」）。
        // 这是**幂等成功**不是错误 —— 微信会重推通知，重复到达必须安全返回。
        return;
      }
      applied = true;

      // ⭐ 事务内重读：`balanceUsed` 可能与快照不同（D10 改单可改抵扣额）。
      //    本文件 `:701-710`（`cutoffByDate`）已立此纪律，此处照办。
      const fresh = await m.findOne(Order, { where: { id: order.id } });

      // 余额抵扣由冻结转为实际支出（T2）
      const balanceUsedFen = toFen(fresh?.balanceUsed ?? 0);
      if (balanceUsedFen > 0) {
        await this.consumeBalance(m, order.userId, balanceUsedFen, order.orderNo);
      }

      // 支付流水（永久保留 · 合规要求）；uk_payment_order 保证一单一条
      const logs = m.getRepository(PaymentLog);
      const existed = await logs.findOne({ where: { orderId: order.id } });
      if (existed) {
        // 用实体赋值 + save（而非 update 的 partial）：`raw_response` 列类型为 json/unknown，
        // TypeORM 的 _QueryDeepPartialEntity 无法收窄 unknown → update() 会报 TS2322。
        existed.transactionId = transactionId;
        existed.payAmount = toYuanStr(amountFen);
        existed.status = 'success';
        existed.paidAt = now;
        existed.rawResponse = raw ?? null;
        await logs.save(existed);
      } else {
        await logs.save(
          logs.create({
            orderId: order.id,
            orderNo: order.orderNo,
            transactionId,
            payAmount: toYuanStr(amountFen),
            payMethod: 'wxpay_jsapi',
            status: 'success',
            paidAt: now,
            rawResponse: raw ?? null,
          }),
        );
      }
    });

    if (!applied) {
      // 并发落空后重读一次，把「为什么落空」说清楚 —— 对账告警要能定位。
      // ⚠️ 这里**不**自动退款：上面的「延迟到账」分支（事务外已见 `cancelled`）已覆盖
      //    绝大多数情况；本分支是「取消与回调**真正并发**」的窄窗口，自动退款会把
      //    同一笔钱退两次的风险引进事务边界，故只报错日志交人工对账。
      const after = await this.orderRepo.findOne({ where: { orderNo } });
      this.logger.error(
        `⚠️ 支付回调并发落空（未入账、未扣余额、未写流水）orderNo=${orderNo} ` +
          `txn=${transactionId} 当前状态=${after?.status ?? '-'} 实收=${amountFen}分`,
      );
      return { changed: false, reason: `status_changed:${after?.status ?? '-'}` };
    }

    this.logger.log(`订单已支付 orderNo=${orderNo} 实付=${amountFen}分 txn=${transactionId}`);
    return { changed: true };
  }

  /**
   * D10 改单专用：把该订单的**冻结余额**同步到新的抵扣额
   *
   * 为什么必须单独有这个方法：下单时 `balanceUsed` 是从可用余额**冻结**过去的
   * （`freezeBalance`），并没有真正花掉。改单改了抵扣额却不调整冻结额，
   * 就会出现「订单只抵 ¥10、却冻着 ¥25.80」—— 用户余额凭空少了一截，
   * 而且在他自己那侧看不到任何解释。
   *
   * 余额的四个动作（冻结 / 解冻 / 消费 / 退回）都留在本文件，
   * 就是为了让「钱的状态」只有一处实现、只有一处能改错。
   *
   * ## ⭐⭐ 调用契约：**必须**落在「调用方已做完真 CAS 的同一个事务」里
   *
   * 本方法**既不自己开事务、也不自增 `version`**，只负责改 `balance_used` 与动余额。
   * 三个版本是怎么走到这里的：
   *
   *  · **最初**：自己开事务先提交，调用方（`order-admin.service.ts#manualAdjust`）再写第二次
   *    ⇒ 同一笔改单的「钱」与「单」分处两个事务，中间失败即**账实不符**（冻结额改了、份数没改）。
   *  · **2026-10-08（P1-5 / BE-05）**：事务改由调用方传入，两次写一起提交或一起回滚；同时把
   *    原先的内存快照自增（`version: (order.version ?? 0) + 1`，缺陷 #81 同族）去掉。
   *    ⚠️ 那版留了个坑：`m` 是**可选**的，方法内部按 `versionBump` 布尔值二选一，
   *    而「传 `m` 即意味调用方已 CAS」这条**跨方法不变量只写在 `@param` 注释里**。
   *    静态门禁 `lock:version` 只扫 `version: (x.version ?? 0) + 1` 这类装饰性写法，
   *    **扫不到「条件性不带 version」** ⇒ 这条不变量当时没有任何东西在看。
   *  · **本次（κ 批次 · 2026-10-09）**：把注释**升格成运行时断言** ——
   *    ① 删掉「不传事务则自开事务并自增」那条**从无调用方的死分支**（它没有测试覆盖，
   *       留着就是「钱的路径上有一段没人跑过的代码」），使本方法**只有一种调用形态**；
   *    ② 调用方必须交出它占位**之前**的 `version`，本方法进来就验「行上 version == 该值 + 1」。
   *      将来谁新增一个「传了事务却没做 CAS」的调用点，**当场报错**，而不是静默丢锁。
   *
   * ⚠️ 为什么同一行在一次事务里**只许 bump 一次**：若本方法也 bump，调用方那条
   *    `WHERE version = :v` 会永远失配 ⇒ 该行**再也更新不了**（静默失败，比丢更新更糟）。
   *
   * @param callerCas 调用方的 CAS 凭证：`manager` = 调用方事务；`versionBeforeCas` = 调用方那条
   *                  CAS 的 `WHERE version = :v` 里用的**原值**（占位**之前**的快照）。
   *                  两者都是必填 —— **少给一个是编译错**，给错了由下方断言在运行时拦住。
   * @returns `deltaFen > 0` 表示多冻了，`< 0` 表示解冻了
   */
  async syncFrozenBalance(
    orderId: number,
    newBalanceUsedFen: number,
    callerCas: FrozenSyncCasCtx,
  ): Promise<number> {
    const { manager: mm, versionBeforeCas } = callerCas;
    /** 调用方 CAS 之后、本方法**应当**看到的行版本 —— 唯一的期望值 */
    const expectedVersion = versionBeforeCas + 1;

    const order = await mm.findOne(Order, { where: { id: orderId } });
    if (!order) throw new BizException(ErrorCode.ORDER_NOT_FOUND);

    /**
     * ⭐⭐ 跨方法不变量的**运行时证明**（2026-10-09 起不再只是注释）
     *
     * 进到这里时，行必须处于「已被调用方 CAS 占位」的状态 ⇒ `version` 恰好比调用方
     * 占位前的值大 1。不满足只有两种可能，每一种都必须炸响而不是继续：
     *   · **调用方漏做 CAS**（`version` 根本没动）⇒ 本方法会在没有锁保护的情况下动钱；
     *   · **调用方拿了过期快照**（差得更多）⇒ 正在把别人的结果覆盖回去。
     *
     * ⚠️ `order.version` 不兜底 `?? 0`：`ab_order.version` 是 `INT UNSIGNED NOT NULL DEFAULT 0`
     *    （迁移 `1700000000000-init.ts:243`），列值不可能为 NULL；一旦 `order` 是缺列的部分查询，
     *    `?? 0` 会把「快照缺失」伪装成 `version = 0` ⇒ 断言静默失真。不兜底则会当场报错。
     */
    if (order.version !== expectedVersion) {
      /**
       * ⚠️ **先把真相打进服务端日志**，再抛业务码 —— 两者的读者不是同一批人：
       *
       * 抛的是 `ErrorCode.ORDER_FROZEN_SYNC_CAS_VIOLATION`(30023)：本处失败的性质是
       * **调用方违约**（漏做 CAS / 拿了过期快照）⇒ **重试无用**。它与「真并发」的
       * `30022` 不是一回事 —— 两类在 λ 批次（#38-A）已拆成两个码，理由见
       * `error-code.ts` 里 30023 的注释（一句话：为的是**可观测性 + 可断言性**，
       * 不是给端上分派重试策略）。
       *
       * ⇒ 日志里仍写明「不是并发、重试无用、去看哪个调用点」，且**拆码后本行日志
       *    一行未动**：错误码给**排查与断言**分派入口，日志给人看现场 ——
       *    两者不是一回事，不该二选一。
       *
       * （原「怕新增错误码牵动 `errcode:message` 的 84 条对账」这个顾虑**不成立**：
       *   那条门禁的码数是**由源码派生**的，加一个码不需要改它 —— 见 #38 只读定位。）
       */
      this.logger.error(
        `syncFrozenBalance 调用方违约（**不是并发**，重试无用）：订单 #${orderId} ` +
          `期望 version=${expectedVersion}（调用方占位前 ${versionBeforeCas} + 1），实测 ${order.version}` +
          ' —— 调用方要么漏做了 `WHERE version = :v` 的 CAS 占位，要么拿的是过期快照。' +
          '本次一分钱未动且整笔事务回滚；请检查该调用点（契约见 `FrozenSyncCasCtx`，' +
          '静态门禁 `lock:frozen-sync` 管的是「交没交凭证」，这里管的是「凭证对不对」）。',
      );
      throw new BizException(
        ErrorCode.ORDER_FROZEN_SYNC_CAS_VIOLATION,
        `订单 #${orderId} 在 syncFrozenBalance 入口的 version=${order.version}，` +
          `不等于「调用方占位前 version(${versionBeforeCas}) + 1」= ${expectedVersion} —— ` +
          '本方法要求调用方在同一事务内先用 `WHERE version = :v` 占位；' +
          '本次一分钱未动且整笔事务回滚，请检查该调用点是否漏做 CAS',
      );
    }

    const oldFen = toFen(order.balanceUsed);
    const delta = newBalanceUsedFen - oldFen;
    if (delta === 0) return 0;

    if (delta > 0) {
      // 抵扣额变大 → 再冻一部分（可用余额不足 → 40002）
      const bal = await this.getOrCreateBalance(mm, order.userId);
      if (toFen(bal.balance) < delta) {
        throw new BizException(
          ErrorCode.BALANCE_NOT_ENOUGH,
          `可用余额 ¥${bal.balance} 不足以再多抵扣 ¥${toYuanStr(delta)}`,
        );
      }
      await this.freezeBalance(mm, order.userId, delta, order.orderNo);
    } else {
      // 抵扣额变小 → 解冻差额（冻结额不会小于抵扣额，故不会解出负数）
      await this.releaseBalance(mm, order.userId, -delta, order.orderNo);
    }

    /**
     * ⭐ 写本身也带 `version` 谓词 —— **只做谓词、不自增**（见上文「只许 bump 一次」）
     *
     * 入口那条断言已经证明过同一件事，这里再写一遍的分工是：
     * 断言管「进来的那一刻」，谓词管「落库的那一刻」。将来若有人挪动或删掉断言，
     * 这条 UPDATE 自己就会 `affected = 0` 而报错，不需要第二个人记得补。
     * 钱这条路上，同一条不变量有**两道**机械证据不算多。
     */
    const written = await mm
      .createQueryBuilder()
      .update(Order)
      .set({ balanceUsed: toYuanStr(newBalanceUsedFen) })
      .where('id = :id AND version = :expected', { id: order.id, expected: expectedVersion })
      .execute();
    if (!written.affected) {
      // 同上：先把「这不是普通并发」的真相写进日志（λ 批次 / #38-A 已拆出独立码 30023）
      this.logger.error(
        `syncFrozenBalance 写回抵扣额 0 行受影响（**不是并发**，重试无用）：订单 #${orderId} ` +
          `期望 version=${expectedVersion}，入口断言时实测 ${order.version} —— ` +
          '该行在断言之后、写回之前又被改过，或调用方凭证与真实 CAS 不一致。' +
          '整笔事务回滚、金额不会落库。',
      );
      throw new BizException(
        ErrorCode.ORDER_FROZEN_SYNC_CAS_VIOLATION,
        `订单 #${orderId} 写回抵扣额时 0 行受影响（期望 version=${expectedVersion}）—— ` +
          '整笔事务回滚、金额不会落库，请检查该调用点是否漏做 CAS',
      );
    }
    return delta;
  }

  /** 支付单创建前需要的信息（供 payment 域 U7 使用） */ async preparePrepay(
    userId: number,
    orderNo: string,
  ) {
    const order = await this.loadOwnOrder(userId, orderNo);
    if (order.status !== OrderStatus.PENDING_PAY) {
      throw new BizException(
        ErrorCode.ORDER_STATUS_ILLEGAL,
        `订单当前状态「${userStatusText(order.status)}」不可发起支付`,
      );
    }
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new BizException(ErrorCode.USER_NOT_FOUND);

    return {
      orderNo: order.orderNo,
      openid: user.openid,
      quantity: order.quantity,
      payAmountFen: toFen(order.payAmount),
      mealDate: order.mealDate,
    };
  }

  /** U8 支付结果（端上轮询 / 回跳） */
  async payResult(userId: number, orderNo: string) {
    const order = await this.loadOwnOrder(userId, orderNo);
    return {
      orderNo: order.orderNo,
      status: order.status,
      statusText: userStatusText(order.status),
      paid: [
        OrderStatus.PAID,
        OrderStatus.CUT_OFF,
        OrderStatus.COOKED,
        OrderStatus.DELIVERING,
        OrderStatus.DELIVERED,
        OrderStatus.COMPLETED,
      ].includes(order.status as OrderStatus),
      payAmountFen: toFen(order.payAmount),
      paidAt: toBjIso(order.paidAt),
      failReason:
        order.status === OrderStatus.CANCELLED ? '订单已取消（超时未支付或主动取消）' : null,
      // ⭐ 截单时刻（2026-10-07 复查⑰）：端上支付结果页原先**写死「今晚 24:00」**，
      //    而截单是可配的生效时间轴 ⇒ 改由服务端下发，与 `MealService.daily.cutoffAt`
      //    同源（`cutoffAtOf` → `currentTimeline().cutoff`）。端上拿不到就整行不显示。
      cutoffAt: toBjIso(cutoffAtOf(order.mealDate)),
    };
  }

  // ==========================================================================
  // 内部工具
  // ==========================================================================

  private async loadOwnOrder(userId: number, orderNo: string): Promise<Order> {
    const order = await this.orderRepo.findOne({ where: { orderNo } });
    // 不区分「不存在」与「非本人」，避免越权探测订单号是否存在
    if (!order || order.userId !== userId) {
      throw new BizException(ErrorCode.ORDER_NOT_FOUND);
    }
    return order;
  }

  /**
   * 团长归属：邀请码优先，回落用户默认绑定；**都没有则返回 `null`（无归属）**
   *
   * ⚠️ M5-11（缺陷 #92 收口）：**邀请码解析已收敛到 `LeaderLookupService`** ——
   *    此前本方法内联抄了一份与 `MealService.findLeaderByCode` 同样的正则，
   *    「同一件事的第二份表述」。本方法现在只剩「无效 / 停职即抛 30007」这条**策略**，
   *    解析与查表交给那唯一一份实现。
   *
   * ## ⭐ 2026-11-29 去掉「猜团长」的兜底（真实故障复盘）
   *
   * 原第三条分支：`buildingId` 有值就取该楼 `status=1` 里 **id 最小**的团长兜底。
   * 实测后果（2026-11-29 生产）：合作伙伴经分享卡片进入后点了「跳过」未绑定，
   * 下单被静默挂给 **#1 李明**（种子假团长、phone 18600000001）——
   * 订单在真团长的「本楼订单」里查不到，佣金也记到一个不存在的真人头上。
   * 「id 最小」在任何业务口径下都不是「该给谁」，这是**猜测**而不是**归属规则**。
   *
   * 现在的语义：
   *   · 有邀请码 → 用它（无效/停职照旧抛 30007）；
   *   · 有绑定且在职 → 用它；
   *   · 都没有 → `null`，由**调用方** `create()` 的 ⑤·2 硬拦（见该处注释）。
   *
   * ## ⭐ 2026-12-03 恢复「无归属即不许下单」（用户拍板）
   *
   * 2026-11-29 去猜团长的同时，把「未绑团长」也放行了（订单落 NULL 进「本楼未归属」池，
   * 由本楼团长事后指派）。2026-12-03 的熟人模型要求**下单层强制二选一**：
   * 要么选一位本楼团长，要么自己就是团长（自购）。理由不是转化，而是履约：
   * 一栋楼有多个熟人小团时，「无归属」等于**没有一个熟人对他这顿饭负责**，
   * 而过去的兜底做法（同楼团长共同可见）让 A 团长的团员信息暴露给 B 团长。
   *
   * ⚠️ 因此 `resolveLeader` 返回 `null` 已**不再是可放行的信号** —— 它就是
   *    「需要拦」的信号，判据在 `create()` 的 ⑤·2（唯一落点，`30026 LEADER_REQUIRED`）。
   *    本方法只负责「归谁」，**不负责**抛不抛；两件事分开才不会出现
   *    「改文案要去改解析逻辑」这种耦合。
   *
   * ⚠️ 顺序（2026-12-03 定稿）：硬拦**不在本方法之后执行**，而是排在
   *    `resolveGroup()`（20016 未选楼）→ 开团校验（30005）→ `availability`
   *    （停售 60010 / 楼里无在职团长 30007）**之后**。每一层都先报最具体的原因：
   *    没选楼 → 20016；楼没开团 → 30005；楼停售 → 60010；楼里没团长 → 30007
   *    （文案已带「或自己申请成为团长」）；都在、但他没选 → **30026**。
   *    判据见 `create()` 的 ⑤·2。
   */
  private async resolveLeader(
    leaderCode: string | undefined,
    user: User,
  ): Promise<TeamLeader | null> {
    /**
     * ⭐ 2026-11-29 追加「**团长只服务本楼**」这条硬口径（用户当面确认）
     *
     * 为什么必须有：`user.building_id` 与 `user.team_leader_id` 是**两个互不校验的事实** ——
     * `AuthService.bindInvite` 的规则是「换团长不换楼」，于是完全可能出现
     * 「楼还在 D 座、团长已是 A 座的大路」。此时排期与交付按 D 座
     * （下单写的是 `buildingId: user.buildingId`），佣金却归 A 座团长
     * ⇒ **货由 D 座团长送、钱进 A 座团长口袋**，而 D 座团长连这单都看不到
     * （它不是「无归属」，是明确挂了别人）。
     */
    if (leaderCode) {
      const byCode = await this.leaderLookup.requireActiveByCode(leaderCode);
      /**
       * ⭐ **团长填的码指向他自己 ⇒ 归属落 `NULL`（自购）**（2026-12-03 · P2-1）
       *
       * ## 补的是哪一格
       * 本仓有一条不变量：**自购单的 `team_leader_id` 必为 `NULL`**
       * （团长不能跟随自己 —— `checkFollowTarget` 的 `self`、`AuthService.bindInvite`
       * 对本人团长的码也已直接返回提示；可见范围与自购返点都建立在这条不变量上）。
       * 而 `leaderCode` 这一支是它**唯一的漏口**：`requireActiveByCode` 只校验
       * 「码有效、团长在职」，**不看填码的人是谁** ⇒ 团长随手填自己的团长码（分享链接
       * 点回自己、端上按钮回调、手工调试），订单就带着 `team_leader_id = 自己的档案 id`
       * 落库，于是：
       *   · 这不是自购（`isSelfPurchase` 仍为 true，但归属判据也 true）——
       *     两个判据同时成立，`accrueForOrders` 会走**他人单**分支（先判自购，仍会走自购，
       *     但 `unattributedSkipped` / 解锁探测的条件集合随之变成两套口径）；
       *   · 可见范围里它属于「归属我的单」，工作台看起来正常 —— **错的那部分看不见**；
       *   · 退款代退判据同理（`isOrderAttributedTo` 直接放行，与自购分支重叠）。
       * 一句话：这条不变量一旦被打破，所有「先判自购、再判归属」的链路都会走进
       * **两条判据同时为真的夹缝**，而每一处看起来都工作正常。
       *
       * ## 为什么返回 `null` 而不是抛错
       * 他自己就是那位团长 —— 归属目标本来就是「他自己」，而这在不变量里就写作 `NULL`。
       * 抛错等于告诉他「你不能给自己下单」，与 `create()` ⑤·2 明文给团长开的自购口子冲突。
       * 落 `NULL` 后：⑤·2 查到本人在职团长 ⇒ 放行；钱走自购闸门（解锁才计佣）；
       * 可见范围靠 `user_id = 本人` 那一段（`common/utils/order-scope.ts` ③）。
       *
       * ⚠️ 顺序刻意在 `leaderServesBuilding` **之前**：跨楼填自己的码也一样是自购，
       *    不该报「该团长不服务你所在的办公楼」（他自己服务哪栋楼与这单归谁无关）。
       */
      if (isSelfLeader(user.id, byCode.userId)) return null;
      if (leaderServesBuilding(byCode.buildingId, user.buildingId)) return byCode;
      // 显式点了不服务本楼的团长 ⇒ 明确报错，不静默改归属（用户要看得见原因）
      throw new BizException(
        ErrorCode.LEADER_NOT_FOUND,
        '该团长不服务你所在的办公楼，请选择本楼的团长',
      );
    }

    const own = user.teamLeaderId
      ? await this.leaderRepo.findOne({ where: { id: user.teamLeaderId } })
      : null;
    if (!own || own.status !== LeaderStatus.ACTIVE) return null;

    if (leaderServesBuilding(own.buildingId, user.buildingId)) return own;

    // 历史跨楼绑定 ⇒ 视为未绑定（落 NULL，不猜、不拦下单），留一条可追的告警
    this.logger.warn(
      `用户#${user.id} 绑定的团长#${own.id}（楼#${own.buildingId}）` +
        `与用户所在楼#${user.buildingId} 不一致 ⇒ 本单按无归属处理，需用户重选本楼团长`,
    );
    return null;
  }

  /**
   * 用户所属楼群（U6 下单 · 缺失即报错）
   *
   * ⚠️ 返回 `{ building, groupId }`：`building.status` 要喂给可订性判定，
   *    只带 `groupId` 出去等于在这一步丢掉楼宇状态（N1 的洞）。
   *
   * ⚠️ 与「未绑团长」是两件事，不要混改：「未绑楼」在这里报 `USER_BUILDING_UNBOUND`(20016)，
   *    端上据此换「去选楼」空态；而「未绑团长」自 2026-11-29 起**不再报错**（订单落 NULL 无归属，
   *    见 `resolveLeader` 注释）—— 旧注释里那句「请通过团长邀请链接进入」已随兜底一并删除。
   */
  private async resolveGroup(user: User): Promise<{ building: Building; groupId: number }> {
    if (!user.buildingId) {
      /**
       * ⚠️ 契约变更（N1 · P3-4）：`NOT_FOUND`(10004) → `USER_BUILDING_UNBOUND`(20016)
       *
       * 与 `meal.service.ts` 的**同一条件**对齐 —— 那边早就是 20016，只有下单这条路径
       * 是漏网之鱼。端上已支持：`index.vue` 按 `code === 20016` 换空态主按钮。
       *
       * ⚠️ 文案**不照抄** meal 那句「选好即可查看次日套餐」：这里是下单场景，
       *    给「去看套餐」的指引是错的。同码不同文案不是第二真相 ——
       *    同一文案对应两个码才是病，同一码在不同场景给不同行动指引是正常的。
       */
      throw new BizException(ErrorCode.USER_BUILDING_UNBOUND, '你还没有选择办公楼，选好即可下单');
    }
    const building = await this.buildingRepo.findOne({ where: { id: user.buildingId } });
    if (!building?.buildingGroupId) {
      /** 同 `meal.service`：**配置缺失**而非资源不存在 ⇒ 60011（见该处注释） */
      throw new BizException(ErrorCode.BUILDING_NOT_GROUPED);
    }
    return { building, groupId: building.buildingGroupId };
  }

  /** 批量取「主荤菜名」（slot=1），避免列表页 N+1 */
  private async mainItemNameMap(orders: Order[]): Promise<Map<number, string | null>> {
    const map = new Map<number, string | null>();
    const setMealIds = [...new Set(orders.map((o) => o.setMealId))];
    if (setMealIds.length === 0) return map;

    const dishes = await this.setMealItemRepo.find({
      where: { setMealId: In(setMealIds), slot: 1 },
    });
    if (dishes.length === 0) return map;

    const items = await this.itemRepo.find({ where: { id: In(dishes.map((i) => i.itemId)) } });
    const itemNames = new Map(items.map((d) => [d.id, d.name]));
    for (const it of dishes) {
      map.set(it.setMealId, itemNames.get(it.itemId) ?? null);
    }
    return map;
  }

  private async getOrCreateBalance(m: EntityManager, userId: number): Promise<Balance> {
    const repo = m.getRepository(Balance);
    let row = await repo.findOne({ where: { userId } });
    if (!row) {
      row = await repo.save(repo.create({ userId, balance: '0.00', frozen: '0.00' }));
    }
    return row;
  }

  /** 余额流水（direction：1 收入 / -1 支出） */
  private async writeBalanceLog(
    m: EntityManager,
    userId: number,
    type: string,
    direction: number,
    amountFen: number,
    balanceAfterYuan: string,
    remark: string,
    relatedId: string,
  ): Promise<void> {
    const repo = m.getRepository(BalanceLog);
    await repo.save(
      repo.create({
        userId,
        type,
        direction,
        amount: toYuanStr(amountFen),
        balanceAfter: balanceAfterYuan,
        relatedId,
        remark,
      }),
    );
  }

  /**
   * 余额行**乐观锁**写入（本文件唯一入口 · 缺陷 #81 同款收口）
   *
   * ⭐ 与 `finance/reversal.service.ts:128` / `finance/withdraw.service.ts:96` /
   *    `finance/balance-admin.service.ts:321` **同款**。本文件此前是同一族的**漏网处**：
   *    `freezeBalance` / `releaseBalance` / `consumeBalance` / `refundBalance` 四处都写成
   *    `.update({ id: row.id }, { …, version: (row.version ?? 0) + 1 })`
   *    —— `version` **只在 SET 里自增、WHERE 里没有它** ⇒ **乐观锁是装饰性的**：
   *    读与写之间若有另一路写点（T+1 02:00 佣金入账跑批 / 另一笔退款 / 双端取消）提交，
   *    这里会把**过期值**写回去（丢更新）；而且 `ab_balance_log.balanceAfter` 记的是
   *    **自己算的那个错值** —— 流水与余额**一起错、彼此自洽**，事后对账抓不住。
   *    同一缺陷在 finance 域已收口（#81），订单域这四处属**改一处漏一处**的再次复现。
   *
   * ⚠️ `affected = 0` 必须 **fail-closed 抛 `40018`**，不能 `logger.warn` 后继续：
   *    继续下去就会写出「余额没动、流水说动了」的记录（与缺陷 #82 同族）。
   *    `40018` 是 M5-7 就为此定义的码（`error-code.ts:224-231`），此前在本文件**不可达**。
   */
  private async updateBalanceRow(
    m: EntityManager,
    row: Balance,
    delta: { balance?: string; frozen?: string; totalOut?: string },
  ): Promise<void> {
    const upd = await m
      .createQueryBuilder()
      .update(Balance)
      .set({ ...delta, version: () => 'version + 1' })
      .where('id = :id AND version = :v', { id: row.id, v: row.version ?? 0 })
      .execute();
    if (!upd.affected) {
      throw new BizException(
        ErrorCode.BALANCE_CONCURRENT_MODIFIED,
        '余额已被其它操作改动，本次操作未执行，请重试',
      );
    }
  }

  /**
   * 冻结额扣减前 fail-closed 校验（2026-12-17 · P0-2）
   *
   * ⛔ 此前 `releaseBalance` / `consumeBalance` 写 `Math.max(0, frozen − X)`：
   *    `frozen` 被别的收口（如提现冻结被静默吃掉）多减时，这里**静默截断**成 0，
   *    不再报错，账面看起来自洽 —— 与提现侧 `releaseFrozen()` 的 `40015` 口径相反。
   *    改为不足即抛 `40015`（保全事务回滚），让账实不符立刻暴露而不是继续扩散；
   *    与 `withdraw-admin.service.ts` 的 `releaseFrozen()` 同一判据。
   */
  private assertFrozenEnough(
    row: Balance,
    amountFen: number,
    orderNo: string,
    action: string,
  ): number {
    const frozenFen = toFen(row.frozen);
    if (frozenFen < amountFen) {
      throw new BizException(
        ErrorCode.BALANCE_FROZEN_NOT_ENOUGH,
        `冻结余额 ¥${toYuanStr(frozenFen)} 不足以${action} ¥${toYuanStr(amountFen)}（订单 ${orderNo}）—— 账实不符，请查数据`,
      );
    }
    return frozenFen;
  }

  /** T1 · 冻结余额（可用 → 冻结） */
  private async freezeBalance(
    m: EntityManager,
    userId: number,
    amountFen: number,
    orderNo: string,
  ): Promise<void> {
    const row = await this.getOrCreateBalance(m, userId);
    const balance = toFen(row.balance) - amountFen;
    const frozen = toFen(row.frozen) + amountFen;
    await this.updateBalanceRow(m, row, {
      balance: toYuanStr(balance),
      frozen: toYuanStr(frozen),
    });
    await this.writeBalanceLog(
      m,
      userId,
      'order_pay',
      -1,
      amountFen,
      toYuanStr(balance),
      '下单冻结（余额抵扣）',
      orderNo,
    );
  }

  /** T4（未支付）· 解冻（冻结 → 可用） */
  private async releaseBalance(
    m: EntityManager,
    userId: number,
    amountFen: number,
    orderNo: string,
  ): Promise<void> {
    const row = await this.getOrCreateBalance(m, userId);
    const frozen = this.assertFrozenEnough(row, amountFen, orderNo, '解冻') - amountFen;
    const balance = toFen(row.balance) + amountFen;
    await this.updateBalanceRow(m, row, {
      balance: toYuanStr(balance),
      frozen: toYuanStr(frozen),
    });
    await this.writeBalanceLog(
      m,
      userId,
      'order_pay',
      1,
      amountFen,
      toYuanStr(balance),
      '取消订单解冻（余额退回）',
      orderNo,
    );
  }

  /** T2 · 消费冻结（冻结 → 累计支出） */
  private async consumeBalance(
    m: EntityManager,
    userId: number,
    amountFen: number,
    orderNo: string,
  ): Promise<void> {
    const row = await this.getOrCreateBalance(m, userId);
    const frozen = this.assertFrozenEnough(row, amountFen, orderNo, '消费冻结') - amountFen;
    const totalOut = toFen(row.totalOut) + amountFen;
    await this.updateBalanceRow(m, row, {
      frozen: toYuanStr(frozen),
      totalOut: toYuanStr(totalOut),
    });
    await this.writeBalanceLog(
      m,
      userId,
      'order_pay',
      -1,
      amountFen,
      row.balance,
      '支付成功（余额抵扣已消费）',
      orderNo,
    );
  }

  /** T4（已支付）· 退回可用余额（原余额支付部分不进微信退款通道） */
  private async refundBalance(
    m: EntityManager,
    userId: number,
    amountFen: number,
    orderNo: string,
  ): Promise<void> {
    const row = await this.getOrCreateBalance(m, userId);
    const balance = toFen(row.balance) + amountFen;
    const totalOut = Math.max(0, toFen(row.totalOut) - amountFen);
    await this.updateBalanceRow(m, row, {
      balance: toYuanStr(balance),
      totalOut: toYuanStr(totalOut),
    });
    await this.writeBalanceLog(
      m,
      userId,
      'refund',
      1,
      amountFen,
      toYuanStr(balance),
      '取消订单退回（原余额支付部分）',
      orderNo,
    );
  }
}

/** 供其它模块复用的默认值导出（避免各处硬编码 pageSize） */
export const DEFAULT_PAGE = PAGE_DEFAULT;

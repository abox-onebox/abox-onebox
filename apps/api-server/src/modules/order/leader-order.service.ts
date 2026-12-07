import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository, SelectQueryBuilder } from 'typeorm';

import {
  DELIVERY_STATUS_LABEL,
  DeliveryStatus,
  ORDER_STATUS_VIEW,
  OrderStatus,
} from '@abox/shared-types';

import { maskPhone } from '../../common/utils/crypto';
import { toFen } from '../../common/utils/money';
import { applyLeaderOrderScope, LEADER_ORDER_ALIAS } from '../../common/utils/order-scope';
import { stampCompletedAt } from '../../common/utils/order-transition';
import { normalizePage, paginate } from '../../common/utils/response';
import { now as nowTime, todayBj } from '../../common/utils/time';
import { TeamLeader } from '../../database/entities/leader.entity';
import { DeliveryRecord, Order } from '../../database/entities/order.entity';
import { OperationLog } from '../../database/entities/system.entity';
import { User } from '../../database/entities/user.entity';
import { CommissionService } from '../finance/commission.service';
import { LeaderPromotionService } from '../team-leader/promotion.service';
import {
  LeaderAbnormalQueryDto,
  LeaderExportQueryDto,
  LeaderOrdersQueryDto,
  PickupConfirmReqDto,
} from './dto/leader-order.dto';
import { canLeaderConfirm, CONFIRMABLE_FROM_STATUSES } from './leader-confirm-gate';

/**
 * 团长确认交付的准入判据已抽到 `./leader-confirm-gate`（纯函数，可单测、不拖 DI）。
 *
 * 这里保留 re-export：外部一直从本文件取这两个符号，改 import 路径属于无谓的扩散。
 * ⚠️ 口径与「为什么从状态门槛改成时间门槛」全部写在那个文件的头注里。
 */
export { CONFIRMABLE_FROM_STATUSES, canLeaderConfirm } from './leader-confirm-gate';

/**
 * 团长侧订单服务（M2 · 2.3 / 2.5）
 *
 * 落点：`modules/order`（《开发里程碑计划 v1.0》2.3、2.5）
 * 覆盖《接口规范》§4.2 订单聚合（L4/L5/L6）与 §4.3 取餐确认（L8/L9）。
 *
 * **「所辖订单」口径**（2026-12-03 收紧，唯一实现 = `common/utils/order-scope.ts`）：
 * `team_leader_id = 本团长`，**或** `team_leader_id IS NULL` 且 `building_id = 本团长所属楼`
 * 且 `user_id = 本团长的用户 id`（即团长本人的自购单）。
 * ⚠️ 旧口径的第三段只到「同楼」，于是**同楼别的团长的孤儿单也划给他**（含取餐人姓名、
 *    工位、脱敏手机）。一栋楼 20 个团长时这是互相可见，熟人模型不成立；
 *    用户 2026-12-03 口径：别人的单我看不见，我也不对他负责。
 *
 * ⚠️ 手机号出参**一律脱敏**（§1.6）；仅 L5 导出返回完整号且**必须写操作日志**。
 * ⚠️ 计佣基数 = **实发份数**（M2 风险项），由 `CommissionService.accrueForOrders` 承担，
 *    本服务只负责「确认分发」这一触发点。
 */
@Injectable()
export class LeaderOrderService {
  private readonly logger = new Logger('LeaderOrderService');

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(DeliveryRecord) private readonly deliveryRepo: Repository<DeliveryRecord>,
    @InjectRepository(OperationLog) private readonly opLogRepo: Repository<OperationLog>,
    private readonly commissionService: CommissionService,
    private readonly promotionService: LeaderPromotionService,
  ) {}

  // ---------------------------------------------------------------------------
  // L4 · 订单列表（手机号脱敏）
  // ---------------------------------------------------------------------------
  async listOrders(leader: TeamLeader, q: LeaderOrdersQueryDto) {
    const mealDate = q.mealDate?.trim() || todayBj();
    const { page, pageSize, skip } = normalizePage(q);

    const qb = this.orderRepo.createQueryBuilder('o').where('o.mealDate = :mealDate', { mealDate });
    this.applyScope(qb, leader);

    if (q.status?.trim()) qb.andWhere('o.status = :st', { st: q.status.trim() });
    if (q.keyword?.trim()) qb.andWhere('o.orderNo LIKE :kw', { kw: `%${q.keyword.trim()}%` });

    const [rows, total] = await qb
      .orderBy('o.createdAt', 'DESC')
      .skip(skip)
      .take(pageSize)
      .getManyAndCount();

    const users = await this.loadUsers(rows);
    return {
      mealDate,
      ...paginate(
        rows.map((o) => this.toView(o, users.get(Number(o.userId)))),
        total,
        page,
        pageSize,
      ),
    };
  }

  // ---------------------------------------------------------------------------
  // L5 · 导出（完整手机号 + 写操作日志）
  // ---------------------------------------------------------------------------
  async exportOrders(leader: TeamLeader, q: LeaderExportQueryDto, ip?: string) {
    const mealDate = q.mealDate?.trim() || todayBj();

    const qb = this.orderRepo
      .createQueryBuilder('o')
      .where('o.mealDate = :mealDate', { mealDate })
      .andWhere('o.status NOT IN (:...ex)', { ex: [OrderStatus.CANCELLED] });
    this.applyScope(qb, leader);

    const rows = await qb.orderBy('o.createdAt', 'ASC').getMany();
    const users = await this.loadUsers(rows);

    // ⚠️ 合规要求：导出完整手机号必须留痕（《接口规范》§4.2 L5）
    await this.opLogRepo.save(
      this.opLogRepo.create({
        adminUserId: null,
        module: 'leader',
        action: 'export_orders',
        targetId: mealDate,
        requestIp: ip ?? null,
        requestData: { leaderId: Number(leader.id), mealDate },
        responseData: { count: rows.length },
        snapshot: {
          exportedPhoneCount: rows.filter((o) => users.get(Number(o.userId))?.phone).length,
        },
      }),
    );
    this.logger.warn(
      `团长#${leader.id} 导出 ${mealDate} 订单明细（含完整手机号）共 ${rows.length} 条`,
    );

    return {
      fileName: `ABox_订单明细_${mealDate}_${leader.realName}.csv`,
      mealDate,
      count: rows.length,
      /** 导出列（端上据表头写 CSV） */
      headers: [
        '订单号',
        '用户昵称',
        '取餐人',
        '工位',
        '手机号',
        '份数',
        '金额(元)',
        '状态',
        '备注',
        '下单时间',
      ],
      list: rows.map((o) => {
        const u = users.get(Number(o.userId));
        return [
          o.orderNo,
          u?.nickname ?? '',
          o.recipientName ?? '',
          o.workstation ?? '',
          u?.phone ?? '', // 完整手机号（仅此接口）
          String(o.quantity),
          Number(o.totalAmount).toFixed(2),
          ORDER_STATUS_VIEW[o.status as OrderStatus]?.leader ?? o.status,
          o.remark ?? '',
          formatBj(o.createdAt),
        ];
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // L6 · 异常订单（待支付催促）
  // ---------------------------------------------------------------------------
  async listAbnormal(leader: TeamLeader, q: LeaderAbnormalQueryDto) {
    const mealDate = q.mealDate?.trim() || todayBj();

    const qb = this.orderRepo
      .createQueryBuilder('o')
      .where('o.mealDate = :mealDate', { mealDate })
      .andWhere('o.status = :st', { st: OrderStatus.PENDING_PAY });
    this.applyScope(qb, leader);

    const rows = await qb.orderBy('o.createdAt', 'ASC').getMany();
    const users = await this.loadUsers(rows);
    const now = Date.now();

    return {
      mealDate,
      count: rows.length,
      totalQuantity: rows.reduce((s, o) => s + Number(o.quantity || 0), 0),
      list: rows.map((o) => {
        const u = users.get(Number(o.userId));
        const ageMin = Math.max(0, Math.floor((now - new Date(o.createdAt).getTime()) / 60000));
        return {
          ...this.toView(o, u),
          /** 未支付已持续分钟数，供端上标红催促 */
          unpaidMinutes: ageMin,
          urgeLevel: ageMin >= 20 ? 'high' : ageMin >= 10 ? 'mid' : 'low',
        };
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // L8 · 本楼今日取餐
  // ---------------------------------------------------------------------------
  async pickupToday(leader: TeamLeader, mealDateInput?: string) {
    const mealDate = mealDateInput?.trim() || todayBj();

    const qb = this.orderRepo
      .createQueryBuilder('o')
      .where('o.mealDate = :mealDate', { mealDate })
      .andWhere('o.status NOT IN (:...ex)', {
        ex: [OrderStatus.CANCELLED, OrderStatus.REFUNDED],
      });
    this.applyScope(qb, leader);

    const rows = await qb.orderBy('o.createdAt', 'ASC').getMany();
    const users = await this.loadUsers(rows);

    const totalQuantity = rows.reduce((s, o) => s + Number(o.quantity || 0), 0);
    /**
     * ⚠️ 2026-12-03 口径修正：`pending` 由「未到楼」改为「**未确认**」。
     *    确认门槛放宽到「交付日已到即可」（见 L9 方法头裁决①）之后，
     *    「已送达但团长还没点」与「还在路上」对团长是**同一件事：我还要确认**。
     *    旧写法把 `delivered` 排除在 pending 外，会让页面显示「0 份待交付」
     *    而按钮其实还能点 —— 数字与可操作性互相矛盾。
     */
    const confirmedQuantityOf = (list: typeof rows): number =>
      list
        .filter((o) => o.status === OrderStatus.COMPLETED)
        .reduce((s, o) => s + Number(o.quantity || 0), 0);

    // 配送记录按楼群维度（uk_delivery_date_group = mealDate + buildingGroupId）
    const groupId = rows[0]?.buildingGroupId;
    const delivery = groupId
      ? await this.deliveryRepo.findOne({
          where: { mealDate, buildingGroupId: Number(groupId) },
        })
      : null;

    return {
      mealDate,
      totalQuantity,
      /** 已确认（completed）份数 */
      confirmedQuantity: confirmedQuantityOf(rows),
      /** 尚未确认的份数（= 总额 − 已完成；含仍在途的） */
      pendingQuantity: totalQuantity - confirmedQuantityOf(rows),
      /**
       * ⭐ 与 L9 **同源**：`CONFIRMABLE_FROM_STATUSES`（方法头裁决①）。
       *
       * 改前这里写死 `[delivering, delivered]` —— 与 L9 实际只认 `delivered` 的口径**不一致**：
       * 团长的确认按钮亮着（本字段为 true），点下去却被 L9 判「货还在路上、没有待确认」而空转。
       * 同一口径各写一份必然漂移，故此处不再复写字面量。
       */
      canConfirm: rows.some((o) => CONFIRMABLE_FROM_STATUSES.includes(o.status as OrderStatus)),
      delivery: delivery
        ? {
            status: delivery.status,
            statusText: DELIVERY_STATUS_LABEL[delivery.status] ?? delivery.status,
            expectedAt: delivery.expectedAt,
            actualAt: delivery.actualAt ?? null,
            driverName: delivery.driverName ?? null,
            driverPhone: delivery.driverPhone ?? null,
            plateNo: delivery.plateNo ?? null,
          }
        : null,
      members: rows.map((o) => this.toView(o, users.get(Number(o.userId)))),
    };
  }

  // ---------------------------------------------------------------------------
  // L9 · 确认收货并一键分发（幂等 · 按实发份数计佣）
  // ---------------------------------------------------------------------------
  /**
   * L9 · 确认收货并一键分发（幂等 · 按实发份数计佣）
   *
   * ## ⭐ 2026-10-08 裁决（缺陷 BE-01 / BE-02 收口 —— 改前这两处都在偷偷犯错）
   *
   *   ① **交付日已到即可确认，不再要求先被标成 `delivered`**（`CONFIRMABLE_FROM_STATUSES`）。
   *      2026-10-08 的旧裁决只认 `delivered`，本意是「防止货没到就确认、团长提前拿佣金」。
   *      但生产实测暴露了它的致命副作用：`cut_off → cooked → delivering → delivered`
   *      全靠供应商/运营在后台人工点，**没人点就永久停在 `cut_off`** ——
   *      而团长连自己的单都确认不了，于是 25 笔订单卡在已截单（最早跨了一个多月）。
   *      团长「亲手把东西发到工位」是交付事实最可靠的来源，故门槛改为
   *      **交付日已过或当天**（`mealDate <= 今天`），而不是「别人有没有在后台点过」。
   *      终态与退款态不在集合内（各自有流程）；`pending_pay` 也不在（没付钱不构成交付）。
   *      ⚠️ 日期上限仍是**今天**：未来单（`mealDate > 今天`）一律不可确认 ——
   *         否则「明天的单今天就确认」会直接绕开时间约束。
   *   ② **未到交付日的单必须如实暴露**：以 `skippedFutureCount` 下发，端上据此提示
   *      「还有 N 单没到交付日」。静默跳过后团长只会反复点按钮，看不出是「还没到」。
   *   ③ **计佣入参 = 真正推进成功的行**（BE-02）：改为逐单条件更新、收集 `affected = 1`
   *      的那些单。集合 UPDATE 只回一个总数、**不回「哪几行归我」**（本仓
   *      `order.service.ts:674-678` 已就这一取舍写过裁决）；若拿 SELECT 读到的集合去计佣，
   *      并发下被别人抢走的单会被照算佣金，并污染 `ab_team_leader.total_orders`。
   */
  async confirmPickup(leader: TeamLeader, dto: PickupConfirmReqDto) {
    /**
     * ⭐ 定向补确认（带 `orderNos`）允许**跨日**，无单号的批量确认仍只认**今天**。
     *
     * 为什么两种口径：过去的单若不补确认，会永久停在已截单（见方法头裁决①）；
     * 但无单号时若也放开 `<= 今天`，一通点击就会把历史上所有未完结单（含种子数据）
     * 全部确认并计佣 —— 那是会直接改动账目的操作，不能由一个不带参数的请求触发。
     */
    const today = todayBj();
    const scoped = !!dto.orderNos?.length;

    const orders = await this.buildPickupQuery(leader, today, dto.orderNos, !scoped)
      .andWhere('o.status IN (:...st)', { st: CONFIRMABLE_FROM_STATUSES })
      .getMany();

    /**
     * 本次**刻意不推进**的单 = 交付日还没到（`mealDate > 今天`）。
     *
     * 复用 `applyScope` 收窄，避免把别团长的单算进来（IDOR）。
     * ⚠️ 只在带了单号时才有意义：无单号走的是「今天」精确匹配，查不到未来单。
     */
    const skippedFutureCount = scoped
      ? await this.buildPickupQuery(leader, today, dto.orderNos, false)
          .andWhere('o.mealDate > :today', { today })
          .andWhere('o.status IN (:...st)', { st: CONFIRMABLE_FROM_STATUSES })
          .getCount()
      : 0;

    if (!orders.length) {
      // 已全部确认时重复点击：返回零值而非报错（幂等友好）
      return {
        mealDate: today,
        confirmedCount: 0,
        confirmedQuantity: 0,
        commissionFen: 0,
        repeated: true,
        /** 见方法头裁决②：有未到交付日的单时，把「为什么没有待确认」如实给端上 */
        skippedFutureCount,
        tips:
          skippedFutureCount > 0
            ? `有 ${skippedFutureCount} 单还没到交付日，到当天才能确认`
            : '没有待确认的订单（可能已全部确认）',
      };
    }

    /**
     * 本次收口的业务时刻 —— **与 `order.service.ts` 同一个时钟源**（`nowTime()`）
     *
     * ⚠️ 原先是裸 `new Date()`。生产 `SHIFT_MS=0` 时两者等价，但 e2e 注入态下
     *    会差一个平移量：判据按 `completed_at` 判「那一刻在不在职」，
     *    时钟源不一致会让「同一批单时间戳不一致」这类问题**查不出来**，验收假绿。
     */
    const now = nowTime();
    const { confirmed, accrued } = await this.dataSource.transaction(async (m) => {
      /**
       * ⭐ 逐单条件更新（防并发重复确认 + 拿到「哪几行归我」）
       *
       * 改前是一条集合 UPDATE：`affected` 只给总数，随后却拿**全部 SELECT 结果**去计佣
       * ⇒ 被并发抢走的单照样计佣（BE-02）。逐单后 `confirmed` 就是唯一可信的集合。
       */
      const transitioned: Order[] = [];
      for (const o of orders) {
        const upd = await m
          .createQueryBuilder()
          .update(Order)
          .set({ status: OrderStatus.COMPLETED, completedAt: now })
          .where('id = :id', { id: o.id })
          .andWhere('status IN (:...st)', { st: CONFIRMABLE_FROM_STATUSES })
          .execute();
        if ((upd.affected ?? 0) === 0) continue; // 已被别处推进 / 已转退款 → 不计佣
        /**
         * ⛔ **必须回写 `completedAt`**（本批头号坑），**但 `o.status` 一个字都不写**
         *
         * 上面那条 `update` QB 是**直发 SQL**，不会回填 `o`：`o.completedAt` 还是旧值/
         * `undefined`。而佣金判据按**确认收口时刻**（`completed_at`）判「那一刻团长在不在职」
         * ——不回写的话判据拿到 `undefined` ⇒ 退化为「无留痕」⇒ 他人单按旧口径放行**多发**，
         * 且不报错、日志也照写。
         *
         * 本文件不写 `ab_operation_log` 的订单级审计行（无 `fromStatus` 消费者），
         * 但**形状照样只回写 `completedAt`**：三处调用点共用同一个函数，
         * 若这里多写一个 `o.status`，下一处照抄就会污染审计（见 `order.service.ts` 两处）。
         * 形状收在 `stampCompletedAt`（唯一实现），三处调用点共用。
         */
        transitioned.push(stampCompletedAt(o, now));
      }

      if (transitioned.length !== orders.length) {
        // 不静默：并发下「看到了 N 单、只推进了 M 单」是可对账的事实，必须留痕
        this.logger.warn(
          `一键分发：团长#${leader.id} 选中 ${orders.length} 单，实际推进 ${transitioned.length} 单` +
            `（${orders.length - transitioned.length} 单已被别处处理，本次不计佣）`,
        );
      }

      // 计佣（幂等：已计佣的订单会被跳过）—— 入参**只**是真正推进成功的行
      const acc = await this.commissionService.accrueForOrders(leader, transitioned, undefined, m);
      return { confirmed: transitioned, accrued: acc };
    });

    this.logger.log(
      `一键分发：团长#${leader.id} 确认 ${confirmed.length} 单 / ${accrued.quantity} 份，` +
        `计佣 ¥${(accrued.amountFen / 100).toFixed(2)}（费率 ${Number(leader.commissionRate) * 100}%）` +
        (skippedFutureCount ? ` · 未到交付日 ${skippedFutureCount} 单` : ''),
    );

    /**
     * ⭐ D64（2026-12-07）：确认成功后**顺带收口当天的配送单**
     *
     * 背景：配送单四态（pending → called → en_route → arrived）是为「有司机、要叫车」设计的，
     * 而当前业务是「一栋楼、团长自己送」—— 三个中间态全空转，生产实证 7 张单全停在 pending
     * （最早 10-28），后台看板长期挂着一排「待叫车」。
     *
     * 为什么不要求运营在后台点三次：①订单量少，没有专人盯；②供应商账号开不出来。
     * 为什么不在 `DeliveryService.advance` 里放行跳级：那条注释是对的 —— 跳级会静默跳过
     * 订单联动（`pending → arrived` 只跑 T9，命中不了 `cooked` 的单）。**本方法不走那条路**，
     * 它是另一件事：不是「补记过程」，而是**由唯一可信的交付事件（团长确认）直接宣告已送达**。
     *
     * 放置位置：事务**外**、确认日志之后。失败只告警不回滚 —— 单一事由是「团长确认」，
     * 配送单收口是附带的账面对齐，把它做成强一致会让「确认」因配送单缺行而整体失败。
     */
    await this.settleDeliveryAfterConfirm(leader, confirmed, now);

    // C2 晋级审计（M2-2.9）：计佣即改变「月单」，故在事务**外**重算并落表。
    // ⚠️ 放事务外是刻意的 —— 审计失败不该把「已确认分发 + 已计佣」整体回滚
    //    （钱已经进账了），故此处只记日志、不抛错。
    let level: string = leader.level;
    let rate = Number(leader.commissionRate);
    try {
      const audit = await this.promotionService.audit(Number(leader.id));
      if (audit) {
        level = audit.after;
        rate = audit.rate;
      }
    } catch (e) {
      this.logger.warn(`晋级审计失败（不影响分发与计佣）：${(e as Error).message}`);
    }

    return {
      mealDate: today,
      /** 本次**真正**完成状态推进的订单数（== 计佣入参的行数，见方法头裁决③） */
      confirmedCount: confirmed.length,
      confirmedQuantity: accrued.quantity,
      /**
       * 本次**计佣**金额（分）—— 验收标准 3：实发份数 × 等级费率
       *
       * ⚠️ **不是「本次到账金额」**（M4-2 两段式后语义变化）：佣金先记 `pending`，
       *    T+1 02:00 由 `commission-settle.task` 统一入账。端上文案须写明
       *    「将于次日 02:00 入账」，否则团长确认后看不到余额变，会以为钱丢了。
       */
      commissionFen: accrued.amountFen,
      commissionYuan: (accrued.amountFen / 100).toFixed(2),
      /** 本次确认的订单单号（端上展示「已确认哪几单」） */
      orderNos: accrued.orderNos,
      rate,
      level,
      repeated: false,
      /** 见方法头裁决②：同范围内**未到交付日**的单数（本次未确认） */
      skippedFutureCount,
      confirmedAt: now,
    };
  }

  /**
   * D64：由「团长确认交付」收口当天的配送单（`pending / called / en_route → arrived`）
   *
   * ## 收口判据：该**楼群**当天已无「待交付」订单（不是「我确认的这几单都完成了」）
   *
   * 配送单是**楼群 × 交付日**维度（`uk_delivery_date_group`），一张单代表一车货。
   * 故判据必须按楼群算，而不是按「本次请求涉及的单」算 —— 否则一栋楼有两位团长
   * （或存在无归属孤儿单）时，第一位团长一点就把整车的配送单提前收口，
   * 剩下那位的用户还没拿到货，后台却显示「已送达」。
   *
   * `CONFIRMABLE_FROM_STATUSES` 里不含 `pending_pay`，未付款的单不阻塞收口（它本来就不发车）。
   *
   * ## 为什么允许「跳级」而 `DeliveryService.advance` 不允许
   * 那条禁令针对的是**人工补记过程**：`pending → arrived` 只跑 T9（`delivering → delivered`），
   * 命中不了还在 `cooked` 的单 ⇒ 一单不动且不报错。而这里订单侧**已经**由确认动作推到
   * `completed`（本方法在事务之后调用），配送单只是账面对齐，不存在「订单联动被跳过」的风险。
   *
   * ## 幂等与并发
   * 带 `version` 做 CAS；已是 `arrived` 直接跳过。多团长并发确认时，后到的那次
   * `affected=0`，只记一条 warn，不抛错。
   */
  private async settleDeliveryAfterConfirm(
    leader: TeamLeader,
    confirmed: Order[],
    now: Date,
  ): Promise<void> {
    if (!confirmed.length) return;

    // 本次涉及到的「交付日 × 楼群」去重（数据来自订单本身，不做 building→group 反查）
    const keys = new Map<string, { mealDate: string; buildingGroupId: number }>();
    for (const o of confirmed) {
      const gid = Number(o.buildingGroupId);
      if (!gid) continue; // 孤儿/脏数据：没有楼群就无从收口，跳过而不是猜
      keys.set(`${o.mealDate}#${gid}`, { mealDate: o.mealDate, buildingGroupId: gid });
    }

    for (const { mealDate, buildingGroupId } of keys.values()) {
      try {
        const remaining = await this.orderRepo
          .createQueryBuilder('o')
          .where('o.mealDate = :mealDate', { mealDate })
          .andWhere('o.buildingGroupId = :gid', { gid: buildingGroupId })
          .andWhere('o.status IN (:...st)', { st: CONFIRMABLE_FROM_STATUSES })
          .getCount();
        if (remaining > 0) continue; // 该楼群当天还有待交付的单，一车货没送完

        const rec = await this.deliveryRepo.findOne({
          where: { mealDate, buildingGroupId },
        });
        if (!rec) continue; // 没生成过配送单（如当日无排期），不是本次范围
        if (rec.status === DeliveryStatus.ARRIVED) continue; // 幂等：已收口

        const from = rec.status;
        const upd = await this.deliveryRepo
          .createQueryBuilder()
          .update(DeliveryRecord)
          .set({
            status: DeliveryStatus.ARRIVED,
            actualAt: now,
            version: rec.version + 1,
            updatedAt: now,
            remark: `团长确认交付联动收口（原状态 ${DELIVERY_STATUS_LABEL[from] ?? from}）`,
          })
          .where('id = :id AND version = :version', { id: rec.id, version: rec.version })
          .execute();

        if (!(upd.affected ?? 0)) {
          this.logger.warn(
            `配送单联动收口跳过：单#${rec.id} 版本已变（${mealDate} 楼群${buildingGroupId}）`,
          );
          continue;
        }

        await this.opLogRepo.save(
          this.opLogRepo.create({
            adminUserId: null,
            module: 'delivery',
            action: 'leader_confirm_settle',
            targetId: String(rec.id),
            requestIp: null,
            requestData: { leaderId: Number(leader.id), mealDate, buildingGroupId },
            responseData: { from, to: DeliveryStatus.ARRIVED },
            snapshot: {
              reason: '团长确认交付，该楼群当日已无待交付订单',
              leaderName: leader.realName,
              remainingOrders: 0,
            },
          }),
        );
        this.logger.log(
          `配送单#${rec.id} 由团长#${leader.id} 确认交付联动收口：${from} → arrived（${mealDate}）`,
        );
      } catch (e) {
        // 账面对齐失败不该让「确认 + 计佣」整体报错（那是已经发生的事实）
        this.logger.warn(
          `配送单联动收口失败（不影响确认与计佣）：${mealDate} 楼群${buildingGroupId} ` +
            `${(e as Error).message}`,
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 内部工具
  // ---------------------------------------------------------------------------

  /**
   * L9 的选单范围（`mealDate` + 团长所辖 + 可选单号集合）
   *
   * ⭐ **每次调用都新建一个 QB**：`applyScope` 是**原地** `andWhere`，复用同一个实例
   *    会把两个不同状态的查询条件叠在一起（查「已送达」与查「配送途中」各要一份）。
   */
  private buildPickupQuery(
    leader: TeamLeader,
    date: string,
    orderNos: string[] | undefined,
    exactDate: boolean,
  ): SelectQueryBuilder<Order> {
    const qb = this.orderRepo.createQueryBuilder('o');
    // exactDate=true → 只认当天（无单号的批量确认）；false → 交付日已到的全部（定向补确认）
    if (exactDate) qb.where('o.mealDate = :d', { d: date });
    else qb.where('o.mealDate <= :d', { d: date });
    this.applyScope(qb, leader);
    if (orderNos?.length) qb.andWhere('o.orderNo IN (:...nos)', { nos: orderNos });
    return qb;
  }

  /**
   * 所辖订单范围 —— **判据不在本文件**，唯一实现在
   * `common/utils/order-scope.ts` 的 `applyLeaderOrderScope`。
   *
   * 这里刻意只留一行转调：本方法有 5 个调用点（L4 列表 / L5 导出 / L6 异常单 /
   * L9 确认 / 补确认），把 SQL 写回这里就等于又开了一份可漂移的表述 ——
   * 而 `LeaderWorkbenchService.scopeOrders` 那边还有一份一摸一样的。
   * 2026-12-03 的范围收紧只改了那个 util 一处，5 个调用点与工作台同时生效。
   */
  private applyScope(qb: SelectQueryBuilder<Order>, leader: TeamLeader): void {
    applyLeaderOrderScope(qb, leader, LEADER_ORDER_ALIAS);
  }

  /** 批量取用户（避免 N+1） */
  private async loadUsers(rows: Order[]): Promise<Map<number, User>> {
    const ids = [...new Set(rows.map((r) => Number(r.userId)))];
    if (!ids.length) return new Map();
    const users = await this.userRepo.find({ where: { id: In(ids) } });
    return new Map(users.map((u) => [Number(u.id), u]));
  }

  /** 团长视角订单视图（手机号脱敏） */
  private toView(o: Order, u?: User) {
    return {
      orderNo: o.orderNo,
      userName: u?.nickname ?? null,
      /** 取餐人 + 工位快照（下单定格，团长据此送工位；2026-11-18） */
      recipientName: o.recipientName ?? null,
      workstation: o.workstation ?? null,
      /** ⚠️ 脱敏：138****0007 */
      phoneMasked: maskPhone(u?.phone),
      quantity: Number(o.quantity || 0),
      unitPriceFen: toFen(Number(o.unitPrice)),
      totalAmountFen: toFen(Number(o.totalAmount)),
      payAmountFen: toFen(Number(o.payAmount)),
      status: o.status,
      statusText: ORDER_STATUS_VIEW[o.status as OrderStatus]?.leader ?? o.status,
      /**
       * 这一单现在能不能由团长确认交付（端上据此亮按钮）。
       * ⚠️ 与 L9 同源：状态在 `CONFIRMABLE_FROM_STATUSES` 内 **且** 交付日已到（`<= 今天`）。
       *    只判状态不判日期的话，明天的单也会亮按钮，点下去必被后端拒。
       */
      canConfirm: canLeaderConfirm(o.status, o.mealDate, todayBj()),
      mealDate: o.mealDate,
      remark: o.remark ?? null,
      createdAt: o.createdAt,
      completedAt: o.completedAt ?? null,
    };
  }
}

/** 北京时间 yyyy-MM-dd HH:mm（导出用） */
function formatBj(d: Date): string {
  const t = new Date(new Date(d).getTime() + 8 * 3600 * 1000);
  return t.toISOString().slice(0, 16).replace('T', ' ');
}

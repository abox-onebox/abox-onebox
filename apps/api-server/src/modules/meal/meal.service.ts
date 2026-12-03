import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';

import type {
  HomeDailyResult,
  HomeHistoryItem,
  HomeLeaderBrief,
  HomeLeaderInfo,
  MealItemView,
} from '@abox/shared-types';
import { OrderStatus } from '@abox/shared-types';
import { LeaderStatus } from '@abox/shared-types';
import { normalizeLabelInfo } from '../../common/utils/label-info';
import {
  isLeaderActive,
  isSelfLeader,
  leaderServesBuilding,
  selfUnlockProbeWhere,
} from '../../common/utils/leader-scope';
import { displayCategory } from '../../common/utils/dish-category';
import { splitStapleRow } from '../../common/utils/staple-row';

import { ErrorCode } from '../../common/constants/error-code';
import { BizException } from '../../common/exceptions/biz.exception';
import { BizConfigService } from '../../common/services/biz-config.service';
import { LeaderLookupService } from '../../common/services/leader-lookup.service';
import { OrderAvailabilityService } from '../../common/services/order-availability.service';
import { paginate, PageResult } from '../../common/utils/response';
import {
  cutoffAtOf,
  publishAtOf,
  secondsToCutoff,
  toBjIso,
  todayBj,
  tomorrowBj,
} from '../../common/utils/time';
import { currentTimeline, formatTimeOfDay } from '../../common/utils/order-timeline';
import { Building } from '../../database/entities/building.entity';
import { TeamLeader } from '../../database/entities/leader.entity';
import { MealAssignment, SetMeal, SetMealItem } from '../../database/entities/meal.entity';
import { Order } from '../../database/entities/order.entity';
import { Item, Supplier } from '../../database/entities/supplier.entity';
import { User } from '../../database/entities/user.entity';
import { SLOT_LABEL } from './dto/meal.dto';

/**
 * 套餐 / 首页服务
 *
 * 覆盖《接口规范 v1.0》§3.1：U1 明日套餐、U2 历史套餐归档
 *
 * ⚠️ C8 硬约束：发给用户端的商品视图**严禁**包含供应商状态、供价、分账比例、
 *    备选商家清单与供应商联系方式。本服务只输出菜名 / 档位 / 图片 / 供应商**展示名与 id**。
 *
 * ⭐ M5-17：`items[].supplierId` 与 `leader.source` 为本批新增（见各自字段头注）；
 *    `resolveLeader` 的在职判据与 `OrderService.resolveLeader` 对齐（缺陷 ⑫ 收口）。
 */
@Injectable()
export class MealService {
  private readonly logger = new Logger('MealService');

  constructor(
    @InjectRepository(MealAssignment) private readonly assignmentRepo: Repository<MealAssignment>,
    @InjectRepository(SetMeal) private readonly setMealRepo: Repository<SetMeal>,
    @InjectRepository(SetMealItem) private readonly setMealItemRepo: Repository<SetMealItem>,
    @InjectRepository(Item) private readonly itemRepo: Repository<Item>,
    @InjectRepository(Supplier) private readonly supplierRepo: Repository<Supplier>,
    @InjectRepository(Building) private readonly buildingRepo: Repository<Building>,
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly bizConfig: BizConfigService,
    /** M5-11：邀请码解析的**唯一实现**（见 `LeaderLookupService` 头注 · 缺陷 #92） */
    private readonly leaderLookup: LeaderLookupService,
    /** N1（P3-4）：「此刻能否下单」的唯一判定口，与 U6 / 团长工作台同源 */
    private readonly availability: OrderAvailabilityService,
  ) {}

  /**
   * U1 · 明日套餐
   * @param userId 当前登录用户（JWT sub）
   * @param mealDate 指定出餐日（缺省 = 明日 T+1）
   */
  async daily(userId: number, mealDate?: string): Promise<HomeDailyResult> {
    const targetDate = mealDate ?? tomorrowBj();
    // ⚠️ 截单窗口不再在这里读：它已随「能否下单」下沉到 `OrderAvailabilityService`，
    //    本服务再读一份就是第二条口径来源（改一处漏一处）。
    const priceFen = await this.bizConfig.unitPriceFen();

    const { building, groupId: buildingGroupId } = await this.resolveUserGroup(userId);

    // 该楼群在该出餐日的分配（已取消的不算）
    const assignment = await this.assignmentRepo.findOne({
      where: { mealDate: targetDate, buildingGroupId, status: Not('cancelled') },
    });

    if (!assignment) {
      throw new BizException(ErrorCode.MEAL_NOT_PUBLISHED, `${targetDate} 该办公楼未开团`);
    }

    const [setMeal, rawItems, leader, existingOrders, leaders, selfLeader] = await Promise.all([
      this.setMealRepo.findOne({ where: { id: assignment.setMealId } }),
      this.itemsOfSetMeal(assignment.setMealId),
      this.resolveLeader(userId),
      /**
       * ⭐ 一人一日**可多单**（2026-10-03 口径变更）：故这里必须 `find` 全量未取消单，
       *    不能再用 `findOne`。已取消的不计入 —— 否则用户取消后首页仍显示「已订」，
       *    而后端其实已经放他重新下单了，两边会对不上。
       */
      this.orderRepo.find({
        where: { userId, mealDate: targetDate, status: Not(OrderStatus.CANCELLED) },
        order: { id: 'DESC' },
      }),
      /**
       * ⭐ 2026-11-29：「本楼有哪些团长可选」随首页一次下发。
       *
       * 为什么不另开一个 `GET /leader/choices`：首页首屏多一次往返，而这份数据
       * 与 `daily` 的其余字段同源同生命周期（都依赖 `building.id`）。用户点开弹层时
       * 手上已经有列表，不必等请求。
       *
       * ⚠️ 与 `resolveLeader` **同用一份口径**（在职 + 同楼），否则会出现
       *    「列表里有他、选了却报错」这种自相矛盾。
       */
      this.listBuildingLeaders(Number(building.id), userId),
      /**
       * ⭐ 本人是不是**在职团长**（U1 的 `isActiveLeader`，2026-12-03）
       *
       * 下单硬拦后：团长不能跟随自己 ⇒ 他本人的 `leader` 恒为 `null`，
       * 端上只判 `!leader` 就会**每次下单都劝他「去选团长」**（而他点提交是能成功的）。
       *
       * ⚠️ 必须**实时查库**，不能读 JWT / 端上缓存的 `isLeader`：那个值在登录那一刻定格，
       *    7 天有效期内团长可能已被停职（`LeaderGuard` 头注有同款说明）。
       * ⚠️ 判据只有一份：`isLeaderActive`（`common/utils/leader-scope.ts`），
       *    与下单的自购例外**同一个函数** —— 两处若各写一遍 `status === ACTIVE`，
       *    就会出现「首页说你是团长、下单又说你不是」。
       * ⚠️ 走 `uk_team_leader_user` 唯一索引，单次点查，不引入 N+1。
       */
      this.leaderRepo.findOne({ where: { userId } }),
    ]);

    /**
     * ⚠️ 「此刻能不能下单」由编排层统一判定（N1 · P3-4 接线）
     *
     * 原写法 `assignment.status === 'active' && isOrderable(...)` **完全不参与楼宇状态** ——
     *    楼被停用（`status=3`）或所属楼群被停用时，这里照样 `canOrder = true`，
     *    用户点下单才在 U6 撞墙。两处口径不一致 = 首页说能订、下单说不能。
     *
     * 用 `forBuilding` 而不是 `forUser`：`resolveUserGroup()` 已经把 `building` 取出来了，
     *    走 `forUser` 会为了拿同一个 buildingId 再查一次 `ab_user`。
     *
     * `reason` 文案一律取编排层的 `reasonText`（`reasonText()` 是文案**唯一出口**）——
     *    本处不再自己拼：那会是第五份文案，且 `not_open_yet` / `cutoff` 漏插值就是空文案。
     */
    const availability = await this.availability.forBuilding(targetDate, Number(building.id));

    // 底部那一行（零食=饮品 · 菜品=米饭）：**两类套餐走同一条链路**
    //   把 slot 5 的商品名与其品牌（供应商展示名）分别填进 `rice` / `riceFrom`，
    //   其余档位进 `items` 网格。
    // ⭐ 2026-11-26 用户裁定：菜品套餐与零食套餐完全同构，米饭**不得写死**——
    //   它改为一件事实的商品（挂在随附档位），换米饭种类只需换挂的商品，
    //   端上与接口都不用改。旧口径「集散中心统一供米、不建商品项」已作废。
    //   ⚠️ 没有随附档位时 `rice=null`，端上 `v-if="daily.rice"` 整行不渲染（兼容无主食的历史套餐）。
    // 拆分实现收口到 `splitStapleRow`（纯函数 · 有单测）：判定只看 slot 5，不看 kind。
    const { items, rice, riceFrom } = splitStapleRow(rawItems);

    /**
     * ⭐ A7 · 本人作为团长是否**已解锁自购返点**（U1 的 `selfUnlocked`，2026-12-03）
     *
     * ## 为什么必须下发（否则团长会以为公司扣了他的钱）
     * 解锁前后他本人自购单的结论完全不同：未解锁 ⇒ 不产生佣金；已解锁 ⇒ 计佣 X%，
     * 但**不计入晋级进度**（`monthOrdersOf` 只数「服务他人」的份数）。端上要在自购说明卡
     * 上讲清后者 —— 否则团长看到「钱到账了、月单没涨」，只会得出「系统算错了 /
     * 有人动了我的账」。数据全对而用户读到两个矛盾结论，就是「两个真相」的体验版。
     *
     * ## 判据：**一个标记 + 一次只读探测**，不写库
     *   · 标记有值（`self_unlocked_at` 非空）⇒ 已解锁，**不再探测**（省一次查询）；
     *   · 标记为空 ⇒ 现算一次「名下有没有一笔他人下的、已过截单的单」。
     *     探测条件走 `selfUnlockProbeWhere` —— **与计佣处同一个函数**（该函数头顶写了
     *     「两处各写一遍一定会漏一处」的代价：计佣按新口径、首页按旧口径，谁也解释不清）。
     *
     * ## ⚠️ 为什么 GET 不顺手落标记（与「懒判落标记」不冲突）
     * 写点只有一个：`CommissionService.ensureSelfUnlocked`（计佣时、同事务、命中才写）。
     * 让首页 UPDATE 一行是「读接口写库」——GET 每次进首页都跑，一旦要写就得各自保证
     * 幂等 / 事务 / 在职态，还多出一个能与计佣处漂移的写点。故这里**只读**：
     * 结论仍然准确（现算），只是不把它固化下来。
     *
     * ## ⚠️ 只在「本人是**在职**团长」时探测
     * 非团长（无档案）与停职者一律 `false` 且**不查订单**：停职者不享返点，
     * 查了只是白跑一次查询。在职判据同样复用 `isLeaderActive`，不在此自写
     * `status === ACTIVE`（否则会出现「首页说你能返点、计佣时又不算」）。
     */
    const selfUnlocked =
      isLeaderActive(selfLeader?.status) &&
      (selfLeader!.selfUnlockedAt != null ||
        (await this.hasOtherMemberDeal(Number(selfLeader!.id), Number(selfLeader!.userId))));

    return {
      mealDate: targetDate,
      publishAt: toBjIso(publishAtOf(targetDate))!,
      cutoffAt: toBjIso(cutoffAtOf(targetDate))!,
      // ⭐ 送达时刻（PR-02 收口）：与 `cutoffAt` **同源派生** —— 端上「下单确认页」不再写死 `11:30`
      deliverAt: formatTimeOfDay(currentTimeline().arrival),
      canOrder: availability.canOrder,
      countdownSec: secondsToCutoff(targetDate),
      reason: availability.reasonText,
      setName: setMeal?.name ?? null,
      items,
      rice,
      riceFrom,
      kind: setMeal?.kind ?? 'meal',
      priceFen,
      // MVP 不设总份数上限（供应商按备料量生产），故返回 null 表示不限量；
      // 后续若启用产能上限，改读 ab_supplier.capacity_per_day 汇总。
      stockLeft: null,
      existingOrderNo: existingOrders[0]?.orderNo ?? null,
      existingOrderCount: existingOrders.length,
      existingQuantity: existingOrders.reduce((n, o) => n + (o.quantity || 0), 0),
      leader,
      leaders,
      /**
       * 自团长下单的第二道门（端上据此不再劝他去选团长）——
       * 语义与 `OrderService.create()` 的 ⑤·2 自团长例外**同源**（都是 `isLeaderActive`）。
       */
      isActiveLeader: isLeaderActive(selfLeader?.status),
      /**
       * 自购返点解锁态 —— 判据与计佣处同源（`selfUnlockProbeWhere`），
       * 含义与端上用法见 `HomeDailyResult.selfUnlocked` 的注释。
       */
      selfUnlocked,
    };
  }

  /**
   * 「这位团长名下有没有一笔**他人成交**」的只读探测（U1 用）
   *
   * ⚠️ 条件**不在这里写**：`selfUnlockProbeWhere` 是唯一形状，与计佣处
   * （`CommissionService.ensureSelfUnlocked`）共用。本方法只负责「只取 id」
   * （`select: ['id']` —— 首页不关心是哪一单，只需要一个布尔）。
   *
   * ⚠️ **不写库**：`self_unlocked_at` 的唯一写点是计佣那处（见 `daily()` 内注释）。
   */
  private async hasOtherMemberDeal(leaderId: number, leaderUserId: number): Promise<boolean> {
    const hit = await this.orderRepo.findOne({
      where: selfUnlockProbeWhere(leaderId, leaderUserId),
      select: ['id'],
    });
    return hit != null;
  }

  /**
   * U2 · 历史套餐归档（出餐日 ≤ 今日，按日期倒序）
   *
   * ⚠️ M5-17：**端上首页已不再展示本接口**（用户要求首页保持简单，砍掉「往日这盒」）。
   *    接口与端上 `api/meal.ts fetchHistory` **均保留**：它是 M1 的既有验收点，
   *    且「历史归档」这件事本身仍然成立 —— 只是当前不占首页版位。
   *    保留而非删除，是为了下一次要做「订单/历史」入口时**直接可用**，不必重写聚合。
   */
  async history(userId: number, page = 1, pageSize = 20): Promise<PageResult<HomeHistoryItem>> {
    const { groupId: buildingGroupId } = await this.resolveUserGroup(userId);
    const today = todayBj();

    const qb = this.assignmentRepo
      .createQueryBuilder('a')
      .where('a.building_group_id = :g', { g: buildingGroupId })
      .andWhere('a.meal_date <= :today', { today })
      .andWhere('a.status != :cancelled', { cancelled: 'cancelled' })
      .orderBy('a.meal_date', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const [rows, total] = await qb.getManyAndCount();

    const list: HomeHistoryItem[] = [];
    for (const a of rows) {
      const [setMeal, items, ordersCount] = await Promise.all([
        this.setMealRepo.findOne({ where: { id: a.setMealId } }),
        this.itemsOfSetMeal(a.setMealId),
        this.orderRepo.count({
          where: { mealDate: a.mealDate, buildingGroupId, status: Not(OrderStatus.CANCELLED) },
        }),
      ]);
      list.push({
        mealDate: a.mealDate,
        setName: setMeal?.name ?? null,
        itemNames: items.map((d) => d.name),
        priceFen: Math.round(Number(setMeal?.price ?? 0) * 100),
        ordersCount,
      });
    }

    return paginate(list, total, page, pageSize);
  }

  /** U3 · 团长邀请落地（免登录） */
  async inviteLanding(leaderCode: string) {
    const leader = await this.findLeaderByCode(leaderCode);
    if (!leader || leader.status !== LeaderStatus.ACTIVE) {
      return {
        leaderCode,
        // 无效码没有团长可指，显式 null —— 端上据此不渲染「跟随」入口
        leaderId: null,
        leaderName: '',
        building: null,
        floor: null,
        slogan: '邀请码已失效，可正常浏览套餐',
        // 无效码也照下发：落地页是免登录页，文案「由团长统一取餐分发」仍需展示，
        // 若此处缺失会让端上被迫写死一个时刻（PR-02 要消灭的正是这个）。
        deliverAt: formatTimeOfDay(currentTimeline().arrival),
        valid: false,
      };
    }

    const building = await this.buildingRepo.findOne({ where: { id: leader.buildingId } });

    return {
      leaderCode,
      leaderId: Number(leader.id),
      leaderName: leader.realName,
      building: building?.name ?? null,
      /**
       * 团长所在楼层（U3 落地页「XX 在 12F 等你」）
       *
       * ⚠️ 原先是硬编码 `null`，与候选列表 / 首页跟随卡的口径不一致（2026-12-03 修）：
       *    落地页是**免登录**第一触点，用户在这里认人，楼层缺席等于让他去猜。
       */
      floor: floorKey(leader.floor),
      slogan: `${building?.name ?? '本楼'} 团长 ${leader.realName} 邀你一起尝今日精选零食`,
      // ⭐ 送达时刻（PR-02 收口）：落地页免登录、无法借其它接口取到该值，故随本响应下发
      deliverAt: formatTimeOfDay(currentTimeline().arrival),
      valid: true,
    };
  }

  /**
   * 解析邀请码 → 团长
   *
   * ⚠️ M5-11（缺陷 #92 收口）：**实现已收敛到 `LeaderLookupService`** ——
   *    此前本方法、`OrderService.resolveLeader` 各抄了一份同样的正则，
   *    「同一件事的第二份表述」。本方法保留成薄壳只是为了不改调用方签名与
   *    「无效返回 null、由落地页降级展示」的既有语义。
   */
  async findLeaderByCode(code: string): Promise<TeamLeader | null> {
    return this.leaderLookup.byCode(code);
  }

  /**
   * 用户所属楼群（缺失即报错，避免「未绑定办公楼」被静默当成可下单）
   *
   * ⚠️ 返回 `{ building, groupId }`：`building.status` 是「此刻能否下单」的判据之一，
   *    只带 `groupId` 出去就等于在这一步把楼宇状态丢掉（N1 的洞）。
   */
  private async resolveUserGroup(userId: number): Promise<{ building: Building; groupId: number }> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) throw new BizException(ErrorCode.USER_NOT_FOUND);
    if (!user.buildingId) {
      // ⚠️ 20016 而不是 10004：两者用户可执行的动作不同（自助选楼 / 找运营），
      //    合成一码端上就只能给一句两可的兜底文案 —— 见 ErrorCode.USER_BUILDING_UNBOUND。
      //    文案也改了：「请通过团长邀请链接进入」是**唯一绑楼途径**时的说法，
      //    现在有 `GET /building` + `PUT /me/building` 自助链路了。
      throw new BizException(
        ErrorCode.USER_BUILDING_UNBOUND,
        '你还没有选择办公楼，选好即可查看次日套餐',
      );
    }

    const building = await this.buildingRepo.findOne({ where: { id: user.buildingId } });
    if (!building?.buildingGroupId) {
      /**
       * ⚠️ 契约变更（N1 · P3-4）：`NOT_FOUND`(10004) → `BUILDING_NOT_GROUPED`(60011)
       *
       * 10004 是「资源不存在」，而这里是**配置缺失** —— 楼在、楼群没配。两者处置动作不同：
       * 前者该查数据，后者该找运营配楼群。合成一码，监控与告警就完全同形，
       * 60011 的默认文案统一由 `ERROR_MESSAGE` 提供，调用点不再内联覆写。
       */
      throw new BizException(ErrorCode.BUILDING_NOT_GROUPED);
    }
    /**
     * ⚠️ 返回 `building` 而不仅是 `groupId`：N1 的洞正是「楼宇状态不参与下单判定」——
     *    以前只把 `buildingGroupId` 带出来，`status` 在这一步被丢掉，
     *    于是楼已停用也照样 `canOrder = true`。
     */
    return { building, groupId: building.buildingGroupId };
  }

  /**
   * 当前用户跟随的团长（U1 `leader` 出参）
   *
   * ## ⚠️ 本方法必须与 `OrderService.resolveLeader` 同判据（缺陷 ⑫ · M5-17 收口）
   *
   * 两处都回答「这一单佣金归谁」，判据此前不同（一侧在职才用、一侧不看在职），
   * 于是「团长停职 → 用户未重绑」时首页显示 A、下单却记 B 的佣金。
   *
   * ## ⭐ 2026-11-29 彻底去掉「按楼猜一个」的兜底
   *
   * 旧实现第三条分支：未绑定就取本楼「id 最小」的在职团长并标 `building_default`。
   * 这条兜底造成的真实故障（生产实测）：合作伙伴没绑定时下单，订单被静默记给
   * **种子假团长 #1**；真团长在「本楼订单」里查不到，佣金记给一个提不了现的人。
   *
   * 现在的语义**只有一条**：
   *   ① `team_leader_id` 指向在职且**服务本楼**的团长 → 用他（`source='bound'`）；
   *   ② 其余一律 `null` —— 不猜、不兜底。
   *
   * 未绑定时端上展示「选择团长」入口，候选池由 `listBuildingLeaders` 给出，
   * 与 `PUT /me/leader` 的校验用同一份口径（同楼 + 在职 + 非本人）。
   *
   * ⚠️ 历史绑定若跨楼（`auth.service` 的「换团长不换楼」遗留），这里按未绑定处理 ——
   *    与 `OrderService.resolveLeader` 完全一致，避免出现「首页说跟随他、下单却不归他」。
   */
  private async resolveLeader(userId: number): Promise<HomeLeaderInfo | null> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user || !user.teamLeaderId) return null;

    const own = await this.leaderRepo.findOne({ where: { id: user.teamLeaderId } });
    if (!own || own.status !== LeaderStatus.ACTIVE) return null;
    if (!leaderServesBuilding(own.buildingId, user.buildingId)) return null;

    const building = await this.buildingRepo.findOne({ where: { id: own.buildingId } });
    return {
      id: own.id,
      name: own.realName ?? null,
      building: building?.name ?? null,
      /**
       * 楼层 —— **必须是团长档案上的 `floor`，不能硬编码 `null`**（2026-12-03 修）
       *
       * 硬编码 null 的后果：候选列表里每个人带「12F / 9F」，而用户选完之后
       * 首页顶部「当前跟随的团长」那一栏**没有楼层** —— 熟人模型下用户靠楼层认人，
       * 少了它他会以为「选完之后换了个同名的别人」，或者根本确认不了选对了没。
       * 同一份数据在两张卡上两个样子，就是「两个真相」的最小形态。
       *
       * ⚠️ 与 `HomeLeaderBrief.floor` **同源归一**（`floorKey` / 空白串当未填）：
       *    两个字段同属「让用户认出这个人」，取值口径不许分叉。
       */
      floor: floorKey(own.floor),
      source: 'bound',
    };
  }

  /**
   * 本楼在职团长全量（U1 `leaders` 出参 · 首页「选择团长」候选池）
   *
   * 排序：**楼层聚拢（`floor` 升序，未填楼层的排最后）+ `id` 升序**
   *
   * ⚠️ 排序只为**聚拢展示**，**不表达任何优先级**：熟人模型下用户靠「同楼层」认人，
   *    同一楼层的团长排在一起才好逐行看过去。旧的「id 最小即默认团长」正是把
   *    排序当成了业务规则（生产实测把订单记给了种子假团长），那条兜底已于
   *    2026-11-29 永久废止 —— 别再让任何判定读这个顺序。
   *
   * ⚠️ 为什么在内存里排而不是写进 SQL 的 `ORDER BY`：
   *    MySQL 的 `ASC` 把 NULL 排**最前**，而这里要求**最后**；
   *    `NULLS LAST` 是 PostgreSQL 语法，MySQL 不支持。用 `o.floor IS NULL` 这类表达式
   *    排序会引入方言差异（`schema:parity` / `index:parity` 之外的又一门方言债），
   *    而本列表是**单楼全量**（几十条量级、不分页），内存排序的代价可以忽略。
   *    基础顺序仍由 DB 的 `id ASC` 给出，保证同一层内稳定、两次刷新不跳位。
   */
  private async listBuildingLeaders(
    buildingId: number,
    excludeUserId?: number,
  ): Promise<HomeLeaderBrief[]> {
    if (!buildingId) return [];
    const rows = await this.leaderRepo.find({
      where: { buildingId, status: LeaderStatus.ACTIVE },
      order: { id: 'ASC' },
    });
    return (
      rows
        /**
         * ⭐ 2026-11-29：**排除候选人自己**
         *
         * 团长也是用户（`ab_user` 是唯一身份），他能加入别的团长的团当普通参团人。
         * 但候选池若把他自己列进去，点下去必被 `checkFollowTarget` 判 `self` 报
         * 「不能选择自己作为团长」—— 列表里有他、点了却报错，正是本判据要消灭的形态。
         *
         * ⚠️ 判据必须与 `checkFollowTarget` 同源（那边也是 `userId === leader.userId`）：
         *    这里比的是 **user_id**，不是 `ab_team_leader.id` —— 两者是不同的数，
         *    拿 leader.id 去比会把「恰好 user_id 与别的 leader.id 相同的人」误伤。
         */
        .filter((l) => !isSelfLeader(excludeUserId, l.userId))
        .sort(compareLeaderByFloor)
        .map((l) => ({
          id: Number(l.id),
          name: l.realName ?? null,
          level: (l.level as string | null) ?? null,
          /**
           * 楼层（`12F`）—— 端上按此聚拢展示，不做任何业务判定（见方法头注释）
           *
           * ⚠️ 与排序**同源**用 `floorKey`：空白串归一成 `null`、两端空白去掉。
           *    若这里直接 `l.floor ?? null`，排序会把 `'  '` 当「未填」排到最后，
           *    而下发的是两个空格 —— 端上有值却不显示，用户看到一行空白楼层。
           */
          floor: floorKey(l.floor),
        }))
    );
  }

  /** 套餐商品视图（含供应商展示名与 id，不含任何价格/分账字段 —— C8） */
  private async itemsOfSetMeal(setMealId: number): Promise<MealItemView[]> {
    const dishes = await this.setMealItemRepo.find({
      where: { setMealId },
      order: { slot: 'ASC' },
    });
    if (dishes.length === 0) return [];

    const [items, suppliers] = await Promise.all([
      this.itemRepo.find({ where: { id: In(dishes.map((i) => i.itemId)) } }),
      this.supplierRepo.find({ where: { id: In([...new Set(dishes.map((i) => i.supplierId))]) } }),
    ]);

    const dishMap = new Map(items.map((d) => [d.id, d]));
    const supMap = new Map(suppliers.map((s) => [s.id, s]));

    return dishes.map((i) => {
      const dish = dishMap.get(i.itemId);
      return {
        name: dish?.name ?? `商品 ${i.itemId}`,
        slot: i.slot,
        /**
         * ⚠️ `category` 会**直接显示**在商品弹窗角标（`ab-dish-popup` 的 `dp__badge`），
         *    卡片上那处被 A/B/o 角标挡住、不显示。所以这里下发的必须是中文。
         *
         * 现做菜的 `ab_item.category` 是**英文枚举**（main / half / veg / soup / staple），
         * 直接下发会让用户看到角标写着 "main" ⇒ 统一经 `DISH_CATEGORY_LABEL` 转中文；
         * 未知取值原样保留（宁可露出原文，也不静默吞成一个错的中文）。
         * 快消单品 `category` 为 NULL ⇒ 回落槽位标签（主件/辅品/素品/随附），与旧口径一致。
         */
        category: displayCategory(dish?.category, SLOT_LABEL[i.slot] ?? null),
        imageUrl: dish?.imageUrl ?? null,
        description: dish?.description ?? null,
        labelInfo: normalizeLabelInfo(dish?.labelInfo),
        supplierName: supMap.get(i.supplierId)?.name ?? null,
        // 端上「来自：X」点击后跳溯源页并**按 id 定位**（name 无唯一约束，不按名定位）
        supplierId: i.supplierId,
      };
    });
  }
}

/**
 * 候选团长的展示排序：**楼层聚拢 + id 稳定**（2026-12-03）
 *
 * 1. 有楼层的排在前面，按楼层字符串升序（`12F` < `9F`，按列原值排，不做数值化猜测）；
 * 2. 楼层为 `null` / 空串的排**最后**（没填楼层的团长不该插在 12F 与 15F 之间）；
 * 3. 同楼层（或同为未填）按 `ab_team_leader.id` 升序 —— 只为**可复现**：
 *    同一份候选池两次刷新不会跳位，端上不会出现「刚想点的那一行换了人」。
 *
 * ⚠️ **本函数不表达任何优先级**（不是「排第一的就是默认团长」）。
 *    旧口径「id 最小即本楼默认团长」已于 2026-11-29 永久废止（生产把订单记给了
 *    种子假团长），任何业务判定都不许读这里的顺序。
 * ⚠️ 为什么不写进 SQL：MySQL 的 `ASC` 把 NULL 排最前、且不支持 `NULLS LAST`；
 *    此处要保持跨库一致，故取回后再排（单楼全量、几十条，代价可忽略）。
 */
export function compareLeaderByFloor(
  a: { floor?: string | null; id: number | string },
  b: { floor?: string | null; id: number | string },
): number {
  const fa = floorKey(a.floor);
  const fb = floorKey(b.floor);
  if (fa !== fb) {
    if (fa === null) return 1;
    if (fb === null) return -1;
    if (fa < fb) return -1;
    if (fa > fb) return 1;
  }
  return Number(a.id) - Number(b.id);
}

/** 楼层归一：`null` / `undefined` / 空白串一律视为「未填」（返回 null） */
function floorKey(floor: string | null | undefined): string | null {
  if (typeof floor !== 'string') return null;
  const v = floor.trim();
  return v.length > 0 ? v : null;
}

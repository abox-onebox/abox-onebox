import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { SET_MEAL_COMPOSITION, SET_MEAL_SELECTABLE_SLOTS } from '@abox/shared-utils';
import { DataSource, EntityManager, In, Repository } from 'typeorm';

import { ErrorCode } from '../../common/constants/error-code';
import { BizException } from '../../common/exceptions/biz.exception';
import { BizConfigService } from '../../common/services/biz-config.service';
import { paginate, PageResult } from '../../common/utils/response';
import {
  addDays,
  cutoffAtOf,
  cutoffAtText,
  isAfterCutoff,
  isDateStr,
  toBjIso,
  todayBj,
} from '../../common/utils/time';
import {
  generateMealTemplateDraft,
  revalidateMealTemplateDraft,
  type MealTemplateDraft,
  type MealTemplateGenResult,
} from '../../common/utils/meal-template';
import { AiInsightService } from '../wecom-kb/ai-insight.service';
import { Building, BuildingGroup } from '../../database/entities/building.entity';
import { DistributionCenter } from '../../database/entities/finance.entity';
import { TeamLeader } from '../../database/entities/leader.entity';
import { MealAssignment, SetMeal, SetMealItem } from '../../database/entities/meal.entity';
import { Item, Supplier } from '../../database/entities/supplier.entity';
import { User } from '../../database/entities/user.entity';
import { LeaderStatus } from '@abox/shared-types';
import { UserStatus } from '../../common/constants/user-status';
import { currentTimeline } from '../../common/utils/order-timeline';
import { NOTIFY_PAGES } from '../admin/template/message-template.specs';
import { MessageService } from '../message/message.service';
import {
  CopyAssignmentsDto,
  CreateAssignmentDto,
  CreateSetMealTemplateDto,
  GenerateTemplateDraftDto,
  MATRIX_MAX_DAYS,
  MealMatrixQueryDto,
  SET_MEAL_COMPOSITION_RULE,
  SET_MEAL_REQUIRED_SLOTS,
  SET_MEAL_STAPLE_REQUIRED_KINDS,
  SET_MEAL_STAPLE_SLOT,
  SetMealItemInputDto,
  SetMealTemplateQueryDto,
  UpdateAssignmentDto,
  UpdateSetMealTemplateDto,
} from './dto/meal-admin.dto';
import { SLOT_LABEL } from './dto/meal.dto';

/** 矩阵网格数上限（dates × groups）：超过则拒绝，避免一次查询把端上撑爆 */
const MAX_CELLS = 400;

/** 分配状态 → 说明（与 ab_meal_assignment.status 一致） */
const STATUS_HINT: Record<string, string> = {
  pending: '已排期未上架',
  active: '已上架',
  cancelled: '已取消',
};

/** 跑批开团出参（`publishByDate` · 4.1） */
export interface PublishByDateResult {
  date: string;
  /** 该日分配总数 */
  total: number;
  /** 本次上架数 */
  published: number;
  publishedIds: number[];
  /** 幂等命中：已是上架态 */
  alreadyActive: number;
  /** 已停团，跑批不复活 */
  skippedCancelled: number;
  /** 该出餐日已过截单时刻 —— 整批未动 */
  blockedByCutoff: boolean;
}

interface MatrixGroup {
  id: number;
  name: string;
  buildingIds: number[];
  /** 楼群内 status=1（合作中）的办公楼 —— 即「已分配」 */
  assignedBuildings: number[];
  /** 楼群内 status≠1（停用 / 待分配）的办公楼 —— 即 D1 契约里的 emptyBuildings */
  emptyBuildings: number[];
}

interface MatrixCell {
  mealDate: string;
  groupId: number;
  assignmentId: number | null;
  setMealId: number | null;
  setMealName: string | null;
  setMealPriceFen: number | null;
  status: string | null;
  statusHint: string | null;
  itemCount: number;
  distributionCenterId: number | null;
  distributionCenterName: string | null;
  assignedBuildings: number[];
  emptyBuildings: number[];
  soldCount: number;
  /** 是否已过硬截单时刻（T 日 00:00）—— 已截单则不可再上架 */
  cutoffPassed: boolean;
  canPublish: boolean;
}

interface TemplateRow {
  id: number;
  name: string | null;
  priceFen: number;
  costPriceFen: number;
  oneLiner: string | null;
  status: number;
  statusText: string;
  /** 套餐类型：meal 饭类 / fmcg 快消品（去餐化·2026-10-15） */
  kind: string;
  itemCount: number;
  items: Array<{
    itemId: number;
    slot: number;
    slotLabel: string;
    name: string;
    supplierId: number;
  }>;
  usedCount: number;
}

/**
 * 后台 · 套餐编排服务（《接口规范 v1.0》§6.1 D1–D7）
 *
 * ## 与 `MealService` 的分工
 * `MealService` 服务**用户端**（U1/U2/U3），只读且受 C8 约束（严禁吐供价/供应商状态）；
 * 本服务服务**运营后台**，可读写，且**必须**给出成本与供应商维度信息。
 * 两者共用 `ab_meal_assignment` 这一张表 —— 后台改的东西，用户端下一个请求就能看到，
 * 这正是「编排 → 上架 → 用户可下单」闭环的基础。
 *
 * ## 三个必须守住的契约（否则用户端与后台会各说各话）
 * 1. **`ab_meal_assignment` 的粒度是「出餐日 × 楼群」**，没有「楼栋级分配」表。
 *    因此 D1 的 `assignedBuildings` / `emptyBuildings` 是**派生值**：
 *    楼群内 `status=1`（合作中）的楼栋算已分配，`status≠1`（停用 / 待分配）算未分配。
 *    原型 P27 里「C 座 · 待分配」是禁用复选框，与本口径同源。
 * 2. **创建 ≠ 上架**：D2 建出来的分配是 `pending`，用户端看到的是「今日未开团」；
 *    必须再走 D4 `publish` 才变 `active`、用户端才 `canOrder=true`。
 *    两步分离的意义是「编排可以提前几天做，开团是临近时的动作」。
 * 3. **已过硬截单（T 日 00:00）不许再上架** → `30013`。
 *    放行的话用户端会显示「可下单」，但下单必被截单硬闸（`30001`）拦下 ——
 *    等于让运营亲手制造一个「看得见点不动」的套餐。
 */
@Injectable()
export class MealAdminService {
  private readonly logger = new Logger('MealAdmin');

  constructor(
    @InjectRepository(MealAssignment) private readonly assignmentRepo: Repository<MealAssignment>,
    @InjectRepository(SetMeal) private readonly setMealRepo: Repository<SetMeal>,
    @InjectRepository(SetMealItem) private readonly setMealItemRepo: Repository<SetMealItem>,
    @InjectRepository(Item) private readonly itemRepo: Repository<Item>,
    @InjectRepository(Supplier) private readonly supplierRepo: Repository<Supplier>,
    @InjectRepository(DistributionCenter) private readonly dcRepo: Repository<DistributionCenter>,
    @InjectRepository(BuildingGroup) private readonly groupRepo: Repository<BuildingGroup>,
    @InjectRepository(Building) private readonly buildingRepo: Repository<Building>,
    /** 开团通知：楼 → 团长（`ab_team_leader.building_id`） */
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
    /** 开团通知：团长 → 用户（取 openid） */
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly bizConfig: BizConfigService,
    private readonly dataSource: DataSource,
    private readonly aiInsight: AiInsightService,
    /**
     * 开团通知的投递口（跨模块，`MessageModule` 已 export `MessageService`）
     *
     * ⚠️ 只用来**发通知**，绝不让通知失败影响开团本身：`notify()` 已承诺不抛异常，
     *    调用点也一律放在 `save()` 之后（事务外）—— 开团成功、通知失败是可以接受的；
     *    开团本身因为发通知而失败则不可接受。
     */
    private readonly message: MessageService,
  ) {}

  // ==========================================================================
  // D1 · 日期 × 楼群 二维矩阵
  // ==========================================================================

  /**
   * 矩阵返回**完整网格**（dates × groups 每格都有 cell，无分配时 `assignmentId=null`）。
   * 只回「有分配的格子」会让前端不得不自己拼空格，且「哪几天漏排了」这件事
   * 恰恰是运营最需要一眼看到的 —— 空格子本身就是信息。
   */
  async matrix(q: MealMatrixQueryDto) {
    const startDate = q.startDate ?? todayBj();
    const endDate = q.endDate ?? addDays(startDate, 6);

    if (endDate < startDate) {
      throw new BizException(ErrorCode.PARAM_INVALID, 'endDate 不能早于 startDate');
    }
    const dates = dateRange(startDate, endDate);
    if (dates.length > MATRIX_MAX_DAYS) {
      throw new BizException(
        ErrorCode.PARAM_INVALID,
        `一次最多查询 ${MATRIX_MAX_DAYS} 天（当前 ${dates.length} 天）`,
      );
    }

    const groups = await this.groupRepo.find({ where: { status: 1 }, order: { id: 'ASC' } });
    if (dates.length * groups.length > MAX_CELLS) {
      throw new BizException(
        ErrorCode.PARAM_INVALID,
        `网格过大（${dates.length} 天 × ${groups.length} 楼群 = ${dates.length * groups.length} 格，上限 ${MAX_CELLS}）`,
      );
    }

    const [allBuildings, assignments] = await Promise.all([
      this.buildingRepo.find(),
      this.assignmentRepo
        .createQueryBuilder('a')
        .where('a.meal_date BETWEEN :s AND :e', { s: startDate, e: endDate })
        .getMany(),
    ]);
    // ⚠️ 不在 SQL 里写 `building_group_id != NULL`（SQL 三值逻辑下恒为假 → 一行都查不到），
    //    改为取全量后在内存过滤。办公楼数量是「几十」量级，成本可忽略。
    const buildings = allBuildings.filter(
      (b) => b.buildingGroupId !== null && b.buildingGroupId !== undefined,
    );

    const grouped: MatrixGroup[] = groups.map((g) => {
      const mine = buildings.filter((b) => b.buildingGroupId === g.id);
      return {
        id: g.id,
        name: g.name,
        buildingIds: mine.map((b) => b.id),
        assignedBuildings: mine.filter((b) => b.status === 1).map((b) => b.id),
        emptyBuildings: mine.filter((b) => b.status !== 1).map((b) => b.id),
      };
    });

    // 批量取套餐名 / 商品数 / 集散中心名，避免网格里 N+1 查询
    const setMealIds = [...new Set(assignments.map((a) => a.setMealId))];
    const dcIds = [
      ...new Set(
        assignments
          .map((a) => a.distributionCenterId)
          .filter((v): v is number => typeof v === 'number'),
      ),
    ];

    const [setMeals, itemCounts, dcs] = await Promise.all([
      setMealIds.length ? this.setMealRepo.find({ where: { id: In(setMealIds) } }) : [],
      setMealIds.length
        ? this.setMealItemRepo
            .createQueryBuilder('i')
            .select('i.set_meal_id', 'setMealId')
            .addSelect('COUNT(*)', 'n')
            .where('i.set_meal_id IN (:...ids)', { ids: setMealIds })
            .groupBy('i.set_meal_id')
            .getRawMany<{ setMealId: number; n: string }>()
        : [],
      dcIds.length ? this.dcRepo.find({ where: { id: In(dcIds) } }) : [],
    ]);

    const setMealMap = new Map(setMeals.map((s) => [s.id, s]));
    const dishCountMap = new Map(itemCounts.map((r) => [Number(r.setMealId), Number(r.n)]));
    const dcMap = new Map(dcs.map((d) => [d.id, d]));
    const asgMap = new Map(assignments.map((a) => [`${a.mealDate}#${a.buildingGroupId}`, a]));

    const cells: MatrixCell[] = [];
    let assignedCells = 0;
    let publishedCells = 0;
    let totalSold = 0;

    for (const date of dates) {
      for (const g of grouped) {
        const a = asgMap.get(`${date}#${g.id}`) ?? null;
        const sm = a ? setMealMap.get(a.setMealId) : null;
        const cutoffPassed = isAfterCutoff(date);
        if (a) {
          assignedCells += 1;
          if (a.status === 'active') publishedCells += 1;
          totalSold += a.soldCount ?? 0;
        }
        cells.push({
          mealDate: date,
          groupId: g.id,
          assignmentId: a?.id ?? null,
          setMealId: a?.setMealId ?? null,
          setMealName: sm?.name ?? null,
          setMealPriceFen: sm ? Math.round(Number(sm.price) * 100) : null,
          status: a?.status ?? null,
          statusHint: a ? (STATUS_HINT[a.status] ?? a.status) : null,
          itemCount: a ? (dishCountMap.get(a.setMealId) ?? 0) : 0,
          distributionCenterId: a?.distributionCenterId ?? null,
          distributionCenterName: a?.distributionCenterId
            ? (dcMap.get(a.distributionCenterId)?.name ?? null)
            : null,
          assignedBuildings: g.assignedBuildings,
          emptyBuildings: g.emptyBuildings,
          soldCount: a?.soldCount ?? 0,
          cutoffPassed,
          // 无分配可上架吗？不可 —— 上架的前提是先有分配（D2）
          canPublish: !!a && !cutoffPassed,
        });
      }
    }

    return {
      startDate,
      endDate,
      dates,
      groups: grouped,
      cells,
      stats: {
        dateCount: dates.length,
        groupCount: grouped.length,
        cellCount: cells.length,
        assignedCells,
        publishedCells,
        emptyCells: cells.length - assignedCells,
        totalSold,
      },
      note:
        'assignedBuildings = 楼群内「合作中」办公楼；emptyBuildings = 停用 / 待分配办公楼（UI 以禁用复选框呈现）。' +
        '单元格 status：pending 已排期未上架 / active 已上架 / cancelled 已取消。',
    };
  }

  // ==========================================================================
  // D2 · 创建套餐分配
  // ==========================================================================

  async createAssignment(dto: CreateAssignmentDto) {
    await this.assertSetMeal(dto.setMealId);
    await this.assertGroup(dto.buildingGroupId);
    if (dto.distributionCenterId) await this.assertDistributionCenter(dto.distributionCenterId);

    const existing = await this.assignmentRepo.findOne({
      where: { mealDate: dto.mealDate, buildingGroupId: dto.buildingGroupId },
    });

    if (existing && existing.status !== 'cancelled') {
      throw new BizException(
        ErrorCode.MEAL_ASSIGNMENT_EXISTS,
        `${dto.mealDate} 该楼群已有套餐分配（#${existing.id}），请直接编辑`,
      );
    }

    // 已取消的历史行复用（唯一索引 uk_meal_assignment_date_group 占着这个位）
    if (existing) {
      existing.setMealId = dto.setMealId;
      existing.distributionCenterId = dto.distributionCenterId ?? null;
      existing.status = 'pending';
      existing.publishAt = null;
      existing.cutoffAt = cutoffAtOf(dto.mealDate);
      existing.soldCount = 0;
      await this.assignmentRepo.save(existing);
      this.logger.log(
        `复用已取消的分配 #${existing.id}（${dto.mealDate} / 楼群 ${dto.buildingGroupId}）`,
      );
      return this.assignmentView(existing);
    }

    const saved = await this.assignmentRepo.save(
      this.assignmentRepo.create({
        mealDate: dto.mealDate,
        buildingGroupId: dto.buildingGroupId,
        setMealId: dto.setMealId,
        distributionCenterId: dto.distributionCenterId ?? null,
        status: 'pending',
        // pending 阶段不写 publishAt（它记录的是「实际开团时刻」）；cutoff_at 由日期决定，先冗余落库
        cutoffAt: cutoffAtOf(dto.mealDate),
        soldCount: 0,
      }),
    );
    return this.assignmentView(saved);
  }

  // ==========================================================================
  // D3 · 编辑套餐分配
  // ==========================================================================

  /**
   * 只允许改「套餐」与「集散中心」。
   * 改「出餐日 / 楼群」不在这里 —— 那等于换成另一条分配，语义上是「删旧建新」，
   * 混进 PUT 会让幂等与操作日志的「改前值 / 改后值」都失去意义。
   * 已过截单日期的分配不可再改（订单已产生，改套餐会让「用户买到的」与「后台记的」不一致）。
   */
  async updateAssignment(id: number, dto: UpdateAssignmentDto) {
    const a = await this.assignmentRepo.findOne({ where: { id } });
    if (!a) throw new BizException(ErrorCode.MEAL_ASSIGNMENT_NOT_FOUND);

    if (isAfterCutoff(a.mealDate)) {
      throw new BizException(
        ErrorCode.ORDER_STATUS_ILLEGAL,
        `${a.mealDate} 已截单，不能再修改套餐分配`,
      );
    }

    if (dto.setMealId !== undefined) {
      await this.assertSetMeal(dto.setMealId);
      a.setMealId = dto.setMealId;
    }
    if (dto.distributionCenterId !== undefined) {
      await this.assertDistributionCenter(dto.distributionCenterId);
      a.distributionCenterId = dto.distributionCenterId;
    }

    await this.assignmentRepo.save(a);
    return this.assignmentView(a);
  }

  // ==========================================================================
  // D4 · 上架 / 下架
  // ==========================================================================

  /**
   * `publish`：pending → active（写 `publish_at` = 当前时刻，`cutoff_at` = T 日 00:00）
   * `unpublish`：active → pending（清 `publish_at`）
   *
   * **幂等**：重复上架 / 重复下架都返回当前状态，不报错 —— 运营双击按钮不该看到红字。
   * 注意这与「按 `Idempotency-Key` 去重」是两套机制：这里的状态迁移本身天然幂等，
   * 不需要调用方额外带幂等键。
   *
   * ⚠️ 下架**不设**截单闸门：紧急下架是安全阀（套餐出问题要立刻停止接单）。
   *    已产生的订单不受影响，需要退款走 D11 强制退款。
   */
  async publishAssignment(id: number, action: 'publish' | 'unpublish') {
    const a = await this.assignmentRepo.findOne({ where: { id } });
    if (!a) throw new BizException(ErrorCode.MEAL_ASSIGNMENT_NOT_FOUND);

    if (action === 'publish') {
      if (a.status === 'active') return this.assignmentView(a);
      if (isAfterCutoff(a.mealDate)) {
        throw new BizException(
          ErrorCode.MEAL_PUBLISH_AFTER_CUTOFF,
          `${a.mealDate} 已过截单时刻（T 日 00:00），上架后用户端也无法下单`,
        );
      }
      a.status = 'active';
      a.publishAt = new Date();
      a.cutoffAt = cutoffAtOf(a.mealDate);
    } else {
      if (a.status === 'pending') return this.assignmentView(a);
      a.status = 'pending';
      a.publishAt = null;
    }

    await this.assignmentRepo.save(a);

    /**
     * ⭐ 开团通知（2026-11-18）—— 放在 `save()` **之后**，且只在上架分支
     *
     * 这是「开团」的**第二个落点**（第一个是 `publishByDate` 跑批）：矩阵页单条上架、
     * 以及企微「确认开团」逐条 `assign → publish` 最终都走到这里。只挂跑批的话，
     * 运营手动补开团的那天，团长**一条通知都收不到**。
     *
     * ⚠️ `await` 而非 `void`：`notify()` 不抛异常，await 只是让投递结果在响应返回前
     *    落定（团长人数少，串行代价可接受）。通知失败**不影响**开团结果。
     */
    if (action === 'publish') {
      await this.notifyGroupOpen([
        { mealDate: a.mealDate, buildingGroupId: a.buildingGroupId, setMealId: a.setMealId },
      ]);
    }

    return this.assignmentView(a);
  }

  // ==========================================================================
  // 4.1 · 跑批开团（T-1 14:00 开「明日」的团）
  // ==========================================================================

  /**
   * 开团：把某出餐日的全部 `pending` 分配置为 `active`
   *
   * 由 `tasks/meal-publish.task.ts` 委托，目标日期 = **明日**
   * （D 日 14:00 开的是 D+1 的团 —— D+1 的开团时刻正是 D 日 14:00）。
   *
   * ## 与 `publishAssignment(id,'publish')` 的关系
   * 同一段状态迁移逻辑（`status=active` + `publish_at` + `cutoff_at`），
   * 差别只在「单个 / 按日整批」与错误处理：
   *   · 单条：过截单 → **抛 `MEAL_PUBLISH_AFTER_CUTOFF`**（运营点按钮，必须当场知道）
   *   · 整批：过截单 → **整批记为 blocked 不抛**（跑批/补跑不该因一个日期就中断，且
   *     「补跑一个已过去的日期」本身就是无意义操作，如实回报比抛错有用）
   *
   * ## 幂等
   * 只有 `pending` 才迁移。重复执行时全部已是 `active` → 归入 `alreadyActive`，
   * **不产生任何写入**（4.11「重复触发不产生重复数据」）。
   *
   * ⚠️ `cancelled`（已停团）**不复活** —— 停团是人工决策，跑批无权撤销。
   *
   * @param date 出餐日（由 `ScheduleService.targetDate('tomorrow')` 得出）
   */
  async publishByDate(date: string): Promise<PublishByDateResult> {
    const list = await this.assignmentRepo.find({
      where: { mealDate: date },
      order: { id: 'ASC' },
    });

    const result: PublishByDateResult = {
      date,
      total: list.length,
      published: 0,
      publishedIds: [],
      alreadyActive: 0,
      skippedCancelled: 0,
      blockedByCutoff: false,
    };

    if (!list.length) return result;

    // 已过该日截单时刻 —— 上架了用户也下不了单（`isOrderable` 恒假），故整批不动
    if (isAfterCutoff(date)) {
      result.blockedByCutoff = true;
      this.logger.warn(
        `开团跳过 date=${date}：已过截单时刻（${toBjIso(cutoffAtOf(date))}），` +
          '上架亦无法下单。若需补开团请先确认出餐日是否正确',
      );
      return result;
    }

    const now = new Date();
    const cutoffAt = cutoffAtOf(date);
    const toPublish: MealAssignment[] = [];

    for (const a of list) {
      if (a.status === 'active') {
        result.alreadyActive += 1;
        continue;
      }
      if (a.status === 'cancelled') {
        result.skippedCancelled += 1;
        continue;
      }
      a.status = 'active';
      a.publishAt = now;
      a.cutoffAt = cutoffAt;
      toPublish.push(a);
    }

    if (toPublish.length) {
      await this.assignmentRepo.save(toPublish);
      result.published = toPublish.length;
      result.publishedIds = toPublish.map((a) => a.id);
      this.logger.log(
        `开团 date=${date} 上架 ${toPublish.length} 个楼群` +
          `（已上架 ${result.alreadyActive} / 已停团 ${result.skippedCancelled}）` +
          ` 截单时刻 ${toBjIso(cutoffAt)}`,
      );

      // 开团通知（场景 `group_open`）：只发给**本次真的开团成功**的楼群团长。
      // 放在 save 之后、事务外；`alreadyActive` 的不带进来 —— 否则补跑一次就重复打扰。
      await this.notifyGroupOpen(
        toPublish.map((a) => ({
          mealDate: a.mealDate,
          buildingGroupId: a.buildingGroupId,
          setMealId: a.setMealId,
        })),
      );
    }

    return result;
  }

  // ==========================================================================
  // 4.2 · 开团通知（场景 `group_open` · 2026-11-18）
  // ==========================================================================

  /**
   * 开团通知 —— 告诉团长「你楼里的团已经开了，可以开始分享」
   *
   * ## 为什么必须由**开团动作**触发，而不是定时器
   *
   * 开团是一个**事件**（`pending → active`），不是一个时刻。用定时器另起一条
   * 「14:00 发通知」会让两者脱钩：运营 16:00 才补开团，通知却按 14:00 发过或压根没发。
   * 挂在这里，**谁让楼里变成可下单，谁就负责通知**。
   *
   * ## 三个入口，两个落点（少挂一处就会漏）
   *
   * | 入口 | 落点 |
   * |---|---|
   * | T-1 14:00 跑批开团 | `publishByDate()` |
   * | 矩阵页单条上架 | `publishAssignment()` |
   * | 企微「确认开团」逐条 `assign → publish` | 同上（最终都调 `publishAssignment`） |
   *
   * ## 只发「这次真的开团成功」的楼群
   *
   * 未归群 / 已停团 / 没排期的楼群不发 —— 发一条「开团了」而他楼里根本下不了单，
   * 比不发更糟：他会照此去群里吆喝，用户点开却买不了。
   *
   * ## ⚠️ `dedupeKey` 里必须含 `userId`
   *
   * 少了它，同群**第一个**团长投递成功后，其余团长会在查重时被判成「今天已发」而
   * **全部静默跳过** —— 一个楼群多个团长时，只有一个人收到通知，且没有任何报错。
   *
   * ## 失败不影响开团
   *
   * `notify()` 承诺不抛异常；这里只汇总 WARN。开团成功、通知失败可以接受；
   * 开团因发通知而失败不可接受。
   *
   * @param rows 本次**真正从 pending 变 active** 的分配（同一楼群只取一条）
   */
  private async notifyGroupOpen(
    rows: Array<{ mealDate: string; buildingGroupId: number; setMealId: number | null }>,
  ): Promise<void> {
    if (!rows.length) return;

    // 同一「出餐日 + 楼群」只发一次（一个群一天只有一个分配，这里再兜一层防重）
    const seen = new Set<string>();
    const targets = rows.filter((r) => {
      const k = `${r.mealDate}#${r.buildingGroupId}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    try {
      const groupIds = [...new Set(targets.map((t) => t.buildingGroupId))];
      const buildings = await this.buildingRepo.find({
        where: { buildingGroupId: In(groupIds), status: 1 },
        select: { id: true, buildingGroupId: true },
      });
      if (!buildings.length) return;

      const buildingIds = buildings.map((b) => b.id);
      const leaders = await this.leaderRepo.find({
        where: { buildingId: In(buildingIds), status: LeaderStatus.ACTIVE },
        select: { id: true, userId: true, buildingId: true },
      });
      if (!leaders.length) return;

      const userIds = [...new Set(leaders.map((l) => l.userId))];
      const users = await this.userRepo.find({
        where: { id: In(userIds), status: UserStatus.NORMAL },
        select: { id: true, openid: true },
      });
      const openidOf = new Map(users.filter((u) => u.openid).map((u) => [u.id, u.openid!]));

      const setMealIds = [
        ...new Set(targets.map((t) => t.setMealId).filter((v): v is number => Boolean(v))),
      ];
      const meals = setMealIds.length
        ? await this.setMealRepo.find({
            where: { id: In(setMealIds) },
            select: { id: true, name: true },
          })
        : [];
      const mealNameOf = new Map(meals.map((m) => [m.id, m.name ?? '今日套餐']));

      // 楼 → 楼群（一个团长只绑一栋楼，通知里要给出是哪个群开的团）
      const groupOfBuilding = new Map(buildings.map((b) => [b.id, b.buildingGroupId] as const));
      const targetOfGroup = new Map(targets.map((t) => [t.buildingGroupId, t] as const));

      let delivered = 0;
      let ok = 0;
      let failed = 0;

      for (const l of leaders) {
        const gid = groupOfBuilding.get(l.buildingId);
        if (!gid) continue;
        const t = targetOfGroup.get(gid);
        if (!t) continue;

        const openid = openidOf.get(l.userId);
        if (!openid) continue;

        const mealName = t.setMealId ? mealNameOf.get(t.setMealId) : undefined;
        const cutoffText = cutoffAtText(t.mealDate, currentTimeline().cutoff);
        // `thing` 类型微信限 20 字符，超长截断（不截会 47003，整条发不出去）
        const noticeTitle = `${monthDayText(t.mealDate)}午餐 · ${mealName ?? '今日套餐'}`.slice(
          0,
          20,
        );

        const r = await this.message.notify({
          scene: 'group_open',
          userId: l.userId,
          openid,
          page: NOTIFY_PAGES.leaderShare,
          wxData: {
            noticeTitle: { value: noticeTitle },
            cutoffAt: { value: cutoffText },
          },
          variables: {
            mealDate: t.mealDate,
            setMealName: mealName ?? '',
            cutoffAt: cutoffText,
          },
          dedupeKey: `group_open:${t.mealDate}#g${gid}#u${l.userId}`,
        });
        if (r.delivered) {
          delivered += 1;
          if (r.ok) ok += 1;
          else failed += 1;
        }
      }

      if (delivered || failed) {
        this.logger.log(
          `开团通知 楼群${groupIds.join('/')} 出餐日${targets[0]?.mealDate} ` +
            `投递${delivered} 成功${ok} 失败${failed}`,
        );
      }
    } catch (e) {
      // 通知链路的任何异常都不许冒泡到开团结果（见上方「失败不影响开团」）
      this.logger.warn(`开团通知异常（不影响开团结果）：${e instanceof Error ? e.message : e}`);
    }
  }

  // ==========================================================================
  // D5 · 批量复制
  // ==========================================================================

  /**
   * 把某日的编排复制到若干目标日期。
   *
   * 三条口径（都是为了让「复制」这个动作**不会悄悄改变已有安排**）：
   * 1. **不覆盖**：目标日已有该楼群的分配 → 跳过并在 `skipped[]` 里说明原因。
   *    运营复制时最怕的就是「覆盖了我昨天精心调过的排期」。
   * 2. **一律重置为 `pending`**：绝不能把源日的 `active` 复制成目标日也 `active` ——
   *    那样会绕过 D4 的开团动作，让未来若干天的套餐同时对外可下单。
   * 3. **已截单的目标日跳过**：过去的日期补排餐没有意义。
   */
  async copyAssignments(dto: CopyAssignmentsDto) {
    const sources = await this.assignmentRepo.find({
      where: {
        mealDate: dto.fromDate,
        ...(dto.buildingGroupIds?.length ? { buildingGroupId: In(dto.buildingGroupIds) } : {}),
      },
      order: { buildingGroupId: 'ASC' },
    });

    if (sources.length === 0) {
      throw new BizException(
        ErrorCode.MEAL_ASSIGNMENT_NOT_FOUND,
        `${dto.fromDate} 没有可复制的套餐分配`,
      );
    }

    // 去重 + 排除源日本身（把 9-16 复制到 9-16 是无操作，不该报错也不该算创建）
    const targets = [...new Set(dto.targetDates)].filter((d) => d !== dto.fromDate);

    const created: Array<{ mealDate: string; buildingGroupId: number; assignmentId: number }> = [];
    const skipped: Array<{ mealDate: string; buildingGroupId: number; reason: string }> = [];

    if (targets.length === 0) {
      return {
        fromDate: dto.fromDate,
        targetDates: [],
        created,
        createdCount: 0,
        skipped,
        skippedCount: 0,
        note: '目标日期里没有需要复制的日期（与源日相同已自动剔除）。',
      };
    }

    const sourceGroupIds = [...new Set(sources.map((s) => s.buildingGroupId))];
    const existing = await this.assignmentRepo
      .createQueryBuilder('a')
      .where('a.meal_date IN (:...dates)', { dates: targets })
      .andWhere('a.building_group_id IN (:...gids)', { gids: sourceGroupIds })
      .getMany();
    const taken = new Set(existing.map((a) => `${a.mealDate}#${a.buildingGroupId}`));

    const rows: MealAssignment[] = [];
    for (const date of targets) {
      for (const s of sources) {
        if (isAfterCutoff(date)) {
          skipped.push({ mealDate: date, buildingGroupId: s.buildingGroupId, reason: '已截单' });
          continue;
        }
        if (taken.has(`${date}#${s.buildingGroupId}`)) {
          skipped.push({
            mealDate: date,
            buildingGroupId: s.buildingGroupId,
            reason: '已存在分配',
          });
          continue;
        }
        rows.push(
          this.assignmentRepo.create({
            mealDate: date,
            buildingGroupId: s.buildingGroupId,
            setMealId: s.setMealId,
            distributionCenterId: s.distributionCenterId ?? null,
            status: 'pending',
            publishAt: null,
            cutoffAt: cutoffAtOf(date),
            soldCount: 0,
          }),
        );
      }
    }

    if (rows.length) {
      // 一个事务写入：批量复制的语义是「要么都建好，要么都不建」，
      // 部分成功会让运营无法判断到底哪几天已经排好了。
      const saved = await this.dataSource.transaction((m) => m.save(rows));
      for (const s of saved) {
        created.push({
          mealDate: s.mealDate,
          buildingGroupId: s.buildingGroupId,
          assignmentId: s.id,
        });
      }
    }

    return {
      fromDate: dto.fromDate,
      targetDates: targets,
      created,
      createdCount: created.length,
      skipped,
      skippedCount: skipped.length,
      note: '复制出的分配一律为 pending（未上架），需另行上架才会对用户端开放下单。',
    };
  }

  // ==========================================================================
  // D6 · 套餐模板库
  // ==========================================================================

  async listTemplates(q: SetMealTemplateQueryDto): Promise<PageResult<TemplateRow>> {
    const page = Number(q.page) >= 1 ? Math.floor(Number(q.page)) : 1;
    const pageSize = q.pageSize ? Math.min(Math.max(Math.floor(q.pageSize), 1), 100) : 20;

    const qb = this.setMealRepo.createQueryBuilder('s');
    if (q.keyword) qb.andWhere('s.name LIKE :kw', { kw: `%${q.keyword}%` });
    if (q.status !== undefined) qb.andWhere('s.status = :st', { st: q.status });
    if (q.kind !== undefined) qb.andWhere('s.kind = :k', { k: q.kind });
    qb.orderBy('s.id', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const [rows, total] = await qb.getManyAndCount();
    const ids = rows.map((r) => r.id);
    const dishes = ids.length
      ? await this.setMealItemRepo.find({ where: { setMealId: In(ids) }, order: { slot: 'ASC' } })
      : [];
    const itemIds = [...new Set(dishes.map((i) => i.itemId))];
    const items = itemIds.length ? await this.itemRepo.find({ where: { id: In(itemIds) } }) : [];
    const dishMap = new Map(items.map((d) => [d.id, d]));

    // 该模板被多少个「未取消的分配」用过 —— 模板库里最有用的一列
    const used = ids.length
      ? await this.assignmentRepo
          .createQueryBuilder('a')
          .select('a.set_meal_id', 'setMealId')
          .addSelect('COUNT(*)', 'n')
          .where('a.set_meal_id IN (:...ids)', { ids })
          .andWhere('a.status != :c', { c: 'cancelled' })
          .groupBy('a.set_meal_id')
          .getRawMany<{ setMealId: number; n: string }>()
      : [];
    const usedMap = new Map(used.map((u) => [Number(u.setMealId), Number(u.n)]));

    const list: TemplateRow[] = rows.map((r) => {
      const mine = dishes.filter((i) => i.setMealId === r.id);
      return {
        id: r.id,
        name: r.name ?? null,
        priceFen: Math.round(Number(r.price) * 100),
        costPriceFen: Math.round(Number(r.costPrice) * 100),
        oneLiner: r.oneLiner ?? null,
        status: r.status,
        statusText: r.status === 1 ? '启用' : '停用',
        kind: r.kind ?? 'meal',
        itemCount: mine.length,
        items: mine.map((i) => ({
          itemId: i.itemId,
          slot: i.slot,
          slotLabel: SLOT_LABEL[i.slot] ?? String(i.slot),
          name: dishMap.get(i.itemId)?.name ?? `商品 ${i.itemId}`,
          supplierId: i.supplierId,
        })),
        usedCount: usedMap.get(r.id) ?? 0,
      };
    });

    return paginate(list, total, page, pageSize);
  }

  // ==========================================================================
  // D7 · 存为模板
  // ==========================================================================

  /**
   * 商品项两种来源：显式 `items[]` 或 `sourceSetMealId`（另存现有套餐）。
   * `supplierId` 由商品反查、`costPrice` 由商品供价求和 —— 见 DTO 注释里的理由。
   */
  async createTemplate(dto: CreateSetMealTemplateDto, operatorId?: number) {
    const kind = dto.kind ?? 'meal';
    const { plan, dishMap } = await this.resolvePlanAndDishes(dto.items, dto.sourceSetMealId, kind);
    const price = dto.price ?? (await this.bizConfig.unitPriceYuan());
    const costPrice = this.sumCost(plan, dishMap);

    const saved = await this.dataSource.transaction(async (m) => {
      const sm = await m.save(
        m.create(SetMeal, {
          name: dto.name,
          price: price.toFixed(2),
          costPrice,
          oneLiner: dto.oneLiner ?? null,
          description: dto.description ?? null,
          coverUrl: dto.coverUrl ?? null,
          status: 1,
          kind,
          createdBy: operatorId ?? null,
        }),
      );
      await m.save(this.buildItems(m, sm.id, plan, dishMap));
      return sm;
    });

    this.logger.log(
      `新建套餐模板 #${saved.id}「${dto.name}」· ${plan.length} 项 · 成本 ¥${costPrice}`,
    );
    return this.templateView(saved, plan, dishMap);
  }

  // ==========================================================================
  // #A · 供给侧 AI 建模板（草稿生成 + 确认入库）
  // ==========================================================================

  /**
   * #A 生成套餐模板草稿：拉取实时在售菜品作白名单，交脚本让 AI 产出草稿。
   * **不写库**；返回草稿（每项附带菜品名便于人工核对）+ 落败原因 + 提示。
   */
  async generateTemplateDraft(dto: GenerateTemplateDraftDto) {
    const kind = dto.kind ?? 'meal';
    const dishes = await this.itemRepo.find({ where: { status: 1 } });
    const existing = await this.setMealRepo.find({ select: ['id', 'name'] });

    const input = {
      proposalText: dto.proposalText ?? '',
      kind,
      dishes: dishes.map((d) => ({
        id: d.id,
        name: d.name,
        category: (d as { category?: string }).category ?? '',
        costPrice: String(d.costPrice ?? ''),
        status: d.status,
      })),
      existingTemplates: existing.map((t) => ({ id: t.id, name: t.name ?? undefined })),
    };

    const result: MealTemplateGenResult = await generateMealTemplateDraft(input);

    // 回显时把 itemId 解析成菜品名，省去前端再查
    const nameById = new Map<number, string>();
    for (const d of dishes) nameById.set(d.id, d.name);

    const drafts = (result.drafts ?? []).map((d: MealTemplateDraft) => ({
      ...d,
      items: d.items.map((it) => ({ ...it, name: nameById.get(it.itemId) ?? `#${it.itemId}` })),
    }));

    return {
      ok: result.ok,
      kind: result.kind,
      mode: result.mode,
      drafts,
      dropped: result.dropped ?? [],
      notes: result.notes ?? [],
      message: result.message,
      generatedAt: result.generatedAt,
      dishCount: dishes.length,
    };
  }

  /**
   * #A 确认入库：先以实时菜品集复核（防生成后菜品下架 / 改名），通过则调 D7 入库并记 AI 台账。
   * 这是「AI 出方案、人执行」的最后一关；controller 已把端点限制为负责人角色。
   */
  async confirmTemplateDraft(dto: CreateSetMealTemplateDto, operatorId: number) {
    // 必带 category：确认闸要按单品品类隔离（fmcg 模板不得混现做菜）
    const liveDishes = await this.itemRepo.find({ select: ['id', 'status', 'category'] });
    const existing = await this.setMealRepo.find({ select: ['id', 'name'] });
    const existingNames = new Set(
      existing
        .map((t) =>
          String(t.name ?? '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    );

    const check = revalidateMealTemplateDraft(dto as unknown as MealTemplateDraft, {
      dishes: liveDishes.map((d) => ({
        id: d.id,
        status: d.status,
        category: d.category ?? null,
      })),
      existingNames,
    });
    if (!check.ok) {
      throw new BizException(
        ErrorCode.PARAM_INVALID,
        `模板草稿复核未通过：${check.blocked.detail}`,
      );
    }

    const saved = await this.createTemplate(dto, operatorId);

    // 记 AI 台账（kind=meal_template）；record 永不抛错，不影响主流程
    await this.aiInsight.record({
      kind: 'meal_template',
      title: `AI 模板入库：${dto.name}`,
      content: JSON.stringify({
        name: dto.name,
        kind: dto.kind ?? 'meal',
        price: dto.price,
        items: dto.items,
        confirmedBy: operatorId,
      }),
      source: 'admin',
      actorId: operatorId,
      meta: { mode: 'admin_confirm', payload: { templateId: (saved as { id?: number }).id } },
    });

    return saved;
  }

  // ==========================================================================
  // D7b · 编辑模板（M5-15 新增）
  // ==========================================================================

  /**
   * 编辑套餐模板 —— 展示类字段随时可改，**构成与售价在「已排期」时冻结**
   *
   * 「已排期」判据 = 该模板被**至少一个未取消的分配**引用
   * （`ab_meal_assignment.status != 'cancelled'`）。理由与回带字段见 `30019` 的注释。
   *
   * ⚠️ 先查用度、再决定是否允许改构成 —— 顺序不能反：
   *    否则「改成功了但当天菜单被追溯改掉」这件事不会报错。
   */
  async updateTemplate(id: number, dto: UpdateSetMealTemplateDto) {
    const sm = await this.setMealRepo.findOne({ where: { id } });
    if (!sm) throw new BizException(ErrorCode.MEAL_NOT_FOUND);

    const touchesComposition = dto.items !== undefined || dto.price !== undefined;
    const usage = touchesComposition ? await this.templateUsage(id) : null;
    if (usage && usage.usedCount > 0) {
      // 回带"被哪几天占着"，运营据此决定：先取消那些分配，或另存一条新模板。
      // （BizException 第 4 参才是 payload；第 3 参是 httpStatus，故显式占位。）
      throw new BizException(ErrorCode.MEAL_TEMPLATE_IN_USE, undefined, undefined, {
        usedCount: usage.usedCount,
        assignmentDates: usage.dates,
      });
    }

    // ---- 展示类字段：不传 = 不改；传 null = 清空（仅限可空字段） ----
    const patch: Partial<SetMeal> = {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.oneLiner !== undefined) patch.oneLiner = dto.oneLiner;
    if (dto.description !== undefined) patch.description = dto.description;
    if (dto.coverUrl !== undefined) patch.coverUrl = dto.coverUrl;
    if (dto.status !== undefined) patch.status = dto.status;
    // kind 是展示 / 行为标记（非构成 / 非售价），不受「已排期冻结」限制，随时可改
    if (dto.kind !== undefined) patch.kind = dto.kind;

    // ---- 构成类字段：整组替换（不是增量），并重算成本 ----
    let plan: Array<{ itemId: number; slot: number }> | null = null;
    let dishMap: Map<number, Item> | null = null;
    if (dto.items !== undefined) {
      // 改构成时：若显式传 kind 用传值；否则沿用本模板既有 kind
      const opKind = dto.kind !== undefined ? dto.kind : (sm.kind ?? 'meal');
      const resolved = await this.resolvePlanAndDishes(dto.items, undefined, opKind);
      plan = resolved.plan;
      dishMap = resolved.dishMap;
      patch.costPrice = this.sumCost(plan, dishMap);
    }
    if (dto.price !== undefined) patch.price = dto.price.toFixed(2);

    if (Object.keys(patch).length === 0 && !plan) {
      throw new BizException(ErrorCode.PARAM_INVALID, '没有需要修改的字段');
    }

    // 闭包里 narrowing 对 `let` 不成立 → 先固定成 const 再进事务
    const nextPlan = plan;
    const nextDishMap = dishMap;

    const saved = await this.dataSource.transaction(async (m) => {
      await m.update(SetMeal, id, patch);
      if (nextPlan && nextDishMap) {
        // 整组替换：先删后插（同一事务内，不会出现"一半新一半旧"的中间态）
        await m.delete(SetMealItem, { setMealId: id });
        await m.save(this.buildItems(m, id, nextPlan, nextDishMap));
      }
      return m.findOne(SetMeal, { where: { id } });
    });
    if (!saved) throw new BizException(ErrorCode.MEAL_NOT_FOUND);

    // 未改构成时，明细要按**库里现存**的那一组回显（不能拿请求里的部分数据凑）
    let viewPlan: Array<{ itemId: number; slot: number }> = plan ?? [];
    if (!plan) {
      const rows = await this.setMealItemRepo.find({
        where: { setMealId: id },
        order: { slot: 'ASC' },
      });
      viewPlan = rows.map((r) => ({ itemId: r.itemId, slot: r.slot }));
    }
    let viewDishMap: Map<number, Item> = dishMap ?? new Map<number, Item>();
    if (!dishMap) {
      const ids = [...new Set(viewPlan.map((p) => p.itemId))];
      const items = ids.length ? await this.itemRepo.find({ where: { id: In(ids) } }) : [];
      viewDishMap = new Map(items.map((d) => [d.id, d]));
    }

    this.logger.log(
      `编辑套餐模板 #${id}「${saved.name}」· 改字段 [${[
        ...Object.keys(patch),
        ...(plan ? ['items'] : []),
      ].join(', ')}]`,
    );
    return this.templateView(saved, viewPlan, viewDishMap);
  }

  /**
   * 该模板被多少个**未取消的分配**引用，以及是哪些出餐日。
   *
   * ⚠️ 与 D6 模板库 `usedCount` 用**同一判据**（`status != 'cancelled'`）：
   *    两处若各写一套，"列表显示 0 在用、编辑却报已被占用"这种矛盾迟早出现。
   */
  private async templateUsage(setMealId: number): Promise<{ usedCount: number; dates: string[] }> {
    const rows = await this.assignmentRepo
      .createQueryBuilder('a')
      .select('a.meal_date', 'mealDate')
      .where('a.set_meal_id = :id', { id: setMealId })
      .andWhere('a.status != :c', { c: 'cancelled' })
      .orderBy('a.meal_date', 'ASC')
      .getRawMany<{ mealDate: string }>();
    return { usedCount: rows.length, dates: rows.map((r) => r.mealDate) };
  }

  // ==========================================================================
  // 私有 · 模板构成（新建 / 编辑**共用**，杜绝两处规则漂移）
  // ==========================================================================

  /**
   * 归一化「商品项从哪来」+ 三道校验，**一次性**返回 `plan` 与 `dishMap`。
   *
   * ⚠️ 两个调用点（D7 新建 / D7b 编辑）必须走同一份实现 ——
   *    否则"新建时强制三菜 + 主食、编辑时却放行"这种漏洞迟早出现。
   *
   * ⚠️ **校验顺序是契约的一部分**（e2e 逐条断言它）：
   *     ① 同一道菜重复       → `10001`（「两道素菜」得是两道**不同**的素菜）
   *     ② 商品不存在 / 已下架 → `30008`
   *     ③ 饭类套餐的构成（三菜 + 主食）→ `10001`（快消品套餐跳过此步）
   *    ① → ② → ③ 不能调换：请求里若有「不存在的菜」，
   *    运营要看到的是"商品不存在"，而不是被一句"缺了半荤"盖过去。
   */
  private async resolvePlanAndDishes(
    items: SetMealItemInputDto[] | undefined,
    sourceSetMealId: number | undefined,
    kind: string = 'meal',
  ): Promise<{ plan: Array<{ itemId: number; slot: number }>; dishMap: Map<number, Item> }> {
    let plan: Array<{ itemId: number; slot: number }>;

    if (items?.length) {
      plan = items.map((i) => ({ itemId: i.itemId, slot: i.slot }));
    } else if (sourceSetMealId) {
      const src = await this.setMealRepo.findOne({ where: { id: sourceSetMealId } });
      if (!src) throw new BizException(ErrorCode.MEAL_NOT_FOUND);
      const srcItems = await this.setMealItemRepo.find({ where: { setMealId: src.id } });
      if (srcItems.length === 0) {
        throw new BizException(ErrorCode.MEAL_NOT_FOUND, '被复制的套餐没有商品明细');
      }
      plan = srcItems.map((i) => ({ itemId: i.itemId, slot: i.slot }));
    } else {
      throw new BizException(ErrorCode.PARAM_INVALID, 'items 与 sourceSetMealId 至少给一个');
    }

    // ① 同一道菜不允许重复出现
    const itemIds = plan.map((p) => p.itemId);
    if (new Set(itemIds).size !== itemIds.length) {
      throw new BizException(ErrorCode.PARAM_INVALID, '同一道菜不能重复出现');
    }

    // ② 商品必须存在且上架
    const dishMap = await this.assertDishesUsable(plan);

    // ③ 饭类套餐强制「三菜 + 主食」；快消品套餐不强制（任意档位、任意件数，由 ArrayNotEmpty 保底 ≥1）
    this.assertComposition(plan, kind);

    return { plan, dishMap };
  }

  /**
   * 「三菜 + 主食」机械判据（M5-15 · 2026-11-26 由「一饭四菜」改）
   *
   * 仅对**饭类套餐**（`kind='meal'`）生效：恰好覆盖 `SET_MEAL_REQUIRED_SLOTS`
   * （主件 / 辅品 / 素品）**各一道**，另**必须**包含一个 `SET_MEAL_STAPLE_SLOT`
   * （随附 · 主食）—— 缺了它「一饭」不成立，首页底部主食行会整行不渲染。
   *
   * ⭐ 2026-11-26 用户裁定：菜品套餐与零食套餐**完全同构**——
   *    三张真实商品卡（A/B/o）+ 第四张 x 盲盒（端上合成，不建项）+ 底部一行主食。
   *    因此主食从「集散中心统一供米、不建商品项」改为**一件商品**（饭类必填），
   *    与快消品套餐把饮品放 slot 5 走完全同一条链路 ⇒ 换米饭种类只需换挂的商品。
   *
   * 快消品套餐（`kind='fmcg'`，去餐化 · 2026-10-15）**跳过此判据**：档位仅用于排序展示，
   * 不强制覆盖（只要 ≥1 件，由入参 `@ArrayNotEmpty` 保底）。
   *
   * ⚠️ 本方法必须排在「重复菜」与「商品存在性」**之后**调用
   *    （顺序契约写在 `resolvePlanAndDishes` 的注释里）。
   */
  private assertComposition(
    plan: Array<{ itemId: number; slot: number }>,
    kind: string = 'meal',
  ): void {
    // 快消品套餐：不强制结构
    if (kind === 'fmcg') return;

    const slots = plan.map((p) => p.slot);
    const missing = SET_MEAL_REQUIRED_SLOTS.filter((s) => !slots.includes(s));
    // 允许集 = 必选三档 ∪ 随附档（`SET_MEAL_SELECTABLE_SLOTS`）—— 后台编排页渲染下拉框
    // 用的就是同一个集合，两边不可能漂移。主食档是合法档位，不算「多了」；
    // 其余未声明档位（当前只有已废止的 slot4 附品）一律拒绝。
    const extra = slots.filter((s) => !SET_MEAL_SELECTABLE_SLOTS.includes(s));
    // ⭐ 饭类套餐必须带主食：缺了它首页底部主食行整行不渲染，与「三菜 + 主食」文案矛盾。
    //   快消品套餐不强制（只有零食是合法组合），故按 kind 判定，见共享常量注释。
    const stapleMissing =
      SET_MEAL_STAPLE_REQUIRED_KINDS.includes(kind) && !slots.includes(SET_MEAL_STAPLE_SLOT);
    if (missing.length || extra.length || stapleMissing) {
      const parts: string[] = [];
      if (missing.length) {
        parts.push(`缺少档位 ${missing.map((s) => SLOT_LABEL[s] ?? s).join(' / ')}`);
      }
      if (stapleMissing) {
        parts.push(
          `缺少随附档位（${SLOT_LABEL[SET_MEAL_STAPLE_SLOT] ?? '主食'}）—— 饭类套餐必须挂一件主食，如米饭`,
        );
      }
      if (extra.length) {
        parts.push(
          `多了不允许的档位 ${[...new Set(extra)]
            .map((s) => SLOT_LABEL[s] ?? s)
            .join(' / ')}（菜品套餐为「三菜 + 盲盒 + 主食行」，主食请放随附档位）`,
        );
      }
      throw new BizException(
        ErrorCode.PARAM_INVALID,
        `${SET_MEAL_COMPOSITION_RULE}。${parts.join('；')}。`,
      );
    }
  }

  /** 商品存在性 + 上架状态校验，返回 id → 商品 映射（新建 / 编辑共用） */
  private async assertDishesUsable(
    plan: Array<{ itemId: number; slot: number }>,
  ): Promise<Map<number, Item>> {
    const itemIds = plan.map((p) => p.itemId);
    const items = await this.itemRepo.find({ where: { id: In(itemIds) } });
    const dishMap = new Map(items.map((d) => [d.id, d]));
    const missing = itemIds.filter((id) => !dishMap.has(id));
    if (missing.length) {
      throw new BizException(ErrorCode.MEAL_NOT_FOUND, `商品不存在：${missing.join(', ')}`);
    }
    const offShelf = itemIds.filter((id) => dishMap.get(id)?.status !== 1);
    if (offShelf.length) {
      throw new BizException(ErrorCode.MEAL_NOT_FOUND, `商品已下架：${offShelf.join(', ')}`);
    }
    return dishMap;
  }

  /** 成本 = 各商品供价求和（C9：逐菜协商价，不用供应商整体分成比例） */
  private sumCost(
    plan: Array<{ itemId: number; slot: number }>,
    dishMap: Map<number, Item>,
  ): string {
    return plan
      .reduce((sum, p) => sum + Number(dishMap.get(p.itemId)?.costPrice ?? 0), 0)
      .toFixed(2);
  }

  /** 构造待落库的明细行（`supplierId` / 分账单价均由商品反查，不由前端提交） */
  private buildItems(
    m: EntityManager,
    setMealId: number,
    plan: Array<{ itemId: number; slot: number }>,
    dishMap: Map<number, Item>,
  ): SetMealItem[] {
    return plan.map((p) =>
      m.create(SetMealItem, {
        setMealId,
        itemId: p.itemId,
        supplierId: dishMap.get(p.itemId)!.supplierId,
        // 分账单价 = 该商品供价（C9：逐菜协商价）
        shareAmount: dishMap.get(p.itemId)!.costPrice,
        slot: p.slot,
      }),
    );
  }

  // ==========================================================================
  // 辅助 · 商品选择器（D7 编排页的前置数据源）
  // ==========================================================================

  /**
   * 商品库（供 D7「选商品组成三菜 + 主食」）
   *
   * 商品的**管理**属供应商模块（D23–D32），本接口只做**只读挑选用**，
   * 因此刻意不放进 `admin/supplier/*` —— 编排页不该依赖尚未落地的模块。
   *
   * 只返回上架商品（`status=1`）：编排页选中一道已下架的菜，D7 提交时必被
   * `createTemplate` 的「商品已下架」校验打回 —— 与其让运营在提交后才发现，
   * 不如根本不给选。按品类排序，贴合「主件 → 辅品 → 素品 → 主食」的选菜顺序。
   */
  async dishOptions(keyword?: string) {
    const qb = this.itemRepo
      .createQueryBuilder('d')
      .where('d.status = :st', { st: 1 })
      .orderBy('d.category', 'ASC')
      .addOrderBy('d.id', 'ASC');
    if (keyword) qb.andWhere('d.name LIKE :kw', { kw: `%${keyword}%` });

    const items = await qb.getMany();
    const supplierIds = [...new Set(items.map((d) => d.supplierId))];
    const suppliers = supplierIds.length
      ? await this.supplierRepo.find({ where: { id: In(supplierIds) } })
      : [];
    const supplierMap = new Map(suppliers.map((s) => [s.id, s]));

    return {
      // 档位选项由服务端给出：端上不需要维护一份「1=主件…」的映射（口径唯一）
      // ⚠️ 下发的是 1–5 **全量**（含已废止的 slot4「附品」）——「界面该显示哪几档」
      //    由共享常量 `SET_MEAL_SELECTABLE_SLOTS` = `[1,2,3,5]` 决定，后台按它过滤后再渲染。
      //    2026-12-04 之前后台直接 v-for 这个全量数组 ⇒ 渲染出 1/2/3/4 四个下拉。
      slots: Object.entries(SLOT_LABEL).map(([value, label]) => {
        const v = Number(value);
        return {
          value: v,
          label,
          required: (SET_MEAL_COMPOSITION.requiredSlots as readonly number[]).includes(v),
          isStaple: v === SET_MEAL_COMPOSITION.stapleSlot,
        };
      }),
      /** 「三菜 + 主食」构成判据（端上提示文案与提交前自检共用同一句） */
      composition: SET_MEAL_COMPOSITION,
      list: items.map((d) => ({
        id: d.id,
        name: d.name,
        category: d.category ?? null,
        imageUrl: d.imageUrl ?? null,
        supplierId: d.supplierId,
        supplierName: supplierMap.get(d.supplierId)?.name ?? null,
        supplierStatus: supplierMap.get(d.supplierId)?.status ?? null,
        costPriceFen: Math.round(Number(d.costPrice) * 100),
        status: d.status,
      })),
      total: items.length,
    };
  }

  // ==========================================================================
  // 辅助 · 集散中心选择器（D2/D3 的前置数据源）
  // ==========================================================================

  /**
   * 集散中心（供 D2 创建 / D3 编辑时挑选）
   *
   * 与 `dishOptions` 同一理由：集散中心的**管理**属供应商模块（D29–D32），
   * 本接口只做**只读挑选用**。集散中心是可选字段 —— C9 口径下集散复用合作供应商
   * 场地，场地费默认 ¥0，因此「不选」是合法状态，前端需允许清空。
   */
  async distributionCenterOptions() {
    const dcs = await this.dcRepo.find({ order: { id: 'ASC' } });
    return {
      list: dcs.map((d) => ({
        id: d.id,
        name: d.name,
        address: d.address ?? null,
        status: d.status,
      })),
      total: dcs.length,
      // ⚠️ M4-0 起不再下发 `supplierId` / `supplierName`：加工场所（集散中心）属
      //    **ABox 自有**，不归属任何合作供应商（`ab_distribution_center.supplier_id` 已停用）。
      note: '集散中心 = **ABox 自有加工 / 出餐场所**（半成品在此热加工后打包），不归属供应商。',
    };
  }

  // ==========================================================================
  // 私有
  // ==========================================================================

  private async assertSetMeal(id: number): Promise<SetMeal> {
    const sm = await this.setMealRepo.findOne({ where: { id } });
    if (!sm) throw new BizException(ErrorCode.MEAL_NOT_FOUND);
    if (sm.status !== 1) throw new BizException(ErrorCode.MEAL_NOT_FOUND, '该套餐模板已停用');
    return sm;
  }

  private async assertGroup(id: number): Promise<void> {
    const g = await this.groupRepo.findOne({ where: { id } });
    if (!g) throw new BizException(ErrorCode.NOT_FOUND, `楼群不存在：#${id}`);
  }

  private async assertDistributionCenter(id: number): Promise<void> {
    const dc = await this.dcRepo.findOne({ where: { id } });
    if (!dc) throw new BizException(ErrorCode.NOT_FOUND, `集散中心不存在：#${id}`);
  }

  private async assignmentView(a: MealAssignment) {
    const sm = await this.setMealRepo.findOne({ where: { id: a.setMealId } });
    return {
      id: a.id,
      mealDate: a.mealDate,
      buildingGroupId: a.buildingGroupId,
      setMealId: a.setMealId,
      setMealName: sm?.name ?? null,
      distributionCenterId: a.distributionCenterId ?? null,
      status: a.status,
      statusHint: STATUS_HINT[a.status] ?? a.status,
      publishAt: toBjIso(a.publishAt),
      cutoffAt: toBjIso(a.cutoffAt),
      cutoffPassed: isAfterCutoff(a.mealDate),
      soldCount: a.soldCount,
    };
  }

  private templateView(
    sm: SetMeal,
    plan: Array<{ itemId: number; slot: number }>,
    dishMap: Map<number, Item>,
  ) {
    return {
      id: sm.id,
      name: sm.name ?? null,
      priceFen: Math.round(Number(sm.price) * 100),
      costPriceFen: Math.round(Number(sm.costPrice) * 100),
      oneLiner: sm.oneLiner ?? null,
      status: sm.status,
      kind: sm.kind ?? 'meal',
      itemCount: plan.length,
      items: plan.map((p) => ({
        itemId: p.itemId,
        slot: p.slot,
        slotLabel: SLOT_LABEL[p.slot] ?? String(p.slot),
        name: dishMap.get(p.itemId)?.name ?? null,
        supplierId: dishMap.get(p.itemId)?.supplierId ?? null,
      })),
    };
  }
}

/** 闭区间日期序列（含首含尾）· 纯 UTC 运算，跨月/跨年安全 */
function dateRange(start: string, end: string): string[] {
  if (!isDateStr(start) || !isDateStr(end)) return [];
  const out: string[] = [];
  let cur = start;
  // 双保险：即便调用方绕过 DTO 校验，也不会死循环
  for (let i = 0; i <= MATRIX_MAX_DAYS * 4 && cur <= end; i += 1) {
    out.push(cur);
    cur = addDays(cur, 1);
  }
  return out;
}

/**
 * `2026-11-19` → `11月19日`（开团通知的 `thing` 关键词用）
 *
 * ⚠️ 为什么不复用「日期展示」类工具：后台的完整日期（`2026-11-19`）塞进微信 `thing`
 *    会占掉 10 个字符并挤掉套餐名，而通知的接收场景是**今天下午看明天的饭** ——
 *    「11月19日」足够，年份在这里没有信息量。
 * ⚠️ 取不到合法日期时返回**空串**（由调用方拼成「午餐 · 套餐名」）：宁可不显示日期，
 *    也不要显示 `NaN月NaN日` —— 那会直接触发微信 `47003`，整条通知发不出去。
 */
function monthDayText(mealDate: string): string {
  if (!isDateStr(mealDate)) return '';
  const [, m, d] = mealDate.split('-');
  return `${Number(m)}月${Number(d)}日`;
}

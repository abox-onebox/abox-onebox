import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { FindOptionsWhere } from 'typeorm';
import { Repository } from 'typeorm';

import { ErrorCode } from '../../common/constants/error-code';
import {
  incidentStatusText,
  incidentTypeText,
  isIncidentStatus,
  normalizeIncidentPhotos,
} from '../../common/constants/delivery-incident';
import { BizException } from '../../common/exceptions/biz.exception';
import { toBizDateStr, toBjIso } from '../../common/utils/time';
import { BuildingGroup } from '../../database/entities/building.entity';
import { DeliveryIncident, DeliveryRecord } from '../../database/entities/order.entity';
import {
  DeliveryIncidentCreateDto,
  DeliveryIncidentHandleDto,
  DeliveryIncidentListQueryDto,
} from './dto/delivery-incident.dto';

/** 一条异常出参（员工端与后台**同一份形状** —— 两套字段会让同一件事有两种表述） */
export interface DeliveryIncidentItem {
  id: number;
  deliveryRecordId: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  type: string;
  typeText: string;
  /** 涉及份数；`null` = 不适用（**不是 0**） */
  quantity: number | null;
  note: string | null;
  photos: string[];
  status: string;
  statusText: string;
  /** 是否由当前令牌的人上报（员工端用来区分「我报的」与「别人报的」） */
  byMe: boolean;
  reportedBy: number;
  handledBy: number | null;
  handledAt: string | null;
  handleNote: string | null;
  createdAt: string;
}

export interface DeliveryIncidentListResult {
  date: string | null;
  list: DeliveryIncidentItem[];
  summary: {
    count: number;
    openCount: number;
    /** 按类型分布（只列实际出现的类型） */
    byType: Array<{ type: string; typeText: string; count: number; quantity: number }>;
  };
  /** 口径说明（随出参下发 · 端上不复制第二份文案） */
  note: string;
}

export const DELIVERY_INCIDENT_LIST_NOTE =
  '异常与「送达凭证」是两件事：凭证（`kind=photo/sign`）是「货送到了」的举证，' +
  '异常是「货没送全 / 送坏了」的记录 —— 所以上报异常**不会**让「今天还缺几个楼群凭证」变少。' +
  '同一楼群当天可以有多条异常（陆续发现），每条各自留痕。';

/**
 * JSON 列归一化成 `string[]`
 *
 * ⚠️ **必须做**：MySQL8 + mysql2 会把 JSON 列直接解析成对象，而本地 e2e 跑的
 *    **sqlite** 把 JSON 存成文本、读回来是**字符串**。不归一化的话，
 *    同一条记录在 e2e 里 `photos` 是 `'["/static/a.jpg"]'`、在生产是 `['/static/a.jpg']` ——
 *    端上 `photos.length` 一个等于 26、一个等于 1，而**两边都不报错**。
 *    这类「同一份数据两种形态」只在换环境时才炸，属于最难查的一类。
 */
function photosOf(v: unknown): string[] {
  const pick = (arr: unknown): string[] =>
    Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  if (Array.isArray(v)) return pick(v);
  if (typeof v === 'string' && v.trim()) {
    try {
      return pick(JSON.parse(v));
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * 交付异常服务（第四批 · 2026-12-07）
 *
 * ## 为什么不塞进 `DeliveryService`
 *
 * 那个类已经 1800 行，且它的职责是「配送单状态机 + 份数」。异常是一条**旁路**：
 * 它读配送单只为拿 `meal_date` / `building_group_id` 两个快照，从不改配送单状态
 * （异常 ≠ 没送到：少送 3 份仍然是送到了）。
 * 混进去会让「推进状态」与「记录异常」共享一个类的事务边界，将来很容易
 * 顺手在一个方法里把另一件事也做了 —— 本项目反复踩的就是这个。
 */
@Injectable()
export class DeliveryIncidentService {
  private readonly logger = new Logger(DeliveryIncidentService.name);

  constructor(
    @InjectRepository(DeliveryIncident)
    private readonly repo: Repository<DeliveryIncident>,
    @InjectRepository(DeliveryRecord)
    private readonly deliveryRepo: Repository<DeliveryRecord>,
    @InjectRepository(BuildingGroup)
    private readonly groupRepo: Repository<BuildingGroup>,
  ) {}

  /**
   * 上报一条异常
   *
   * ## 为什么日期与楼群从**配送单**读，而不是让调用方传
   *
   * 与订单明细同一条理由：让前端传 `mealDate` + `buildingGroupId`，就能造出
   * 「A 楼的异常记到 B 楼那天」——查得到、不报错、统计还对不上。
   * 且 `record.mealDate` 是 **Date 对象**（mysql2 读 DATE 列），必须 `toBizDateStr()`
   * 再落库，否则跨零点会写到隔壁那天（同 `backfillCookedOnDelivery` 的教训）。
   */
  async report(
    recordId: number,
    dto: DeliveryIncidentCreateDto,
    operatorId: number,
  ): Promise<DeliveryIncidentItem> {
    const record = await this.deliveryRepo.findOne({ where: { id: recordId } });
    if (!record) {
      throw new BizException(ErrorCode.DELIVERY_NOT_FOUND, `配送单 #${recordId} 不存在`);
    }

    const photoResult = normalizeIncidentPhotos(dto.photos);
    if (!photoResult.ok) {
      throw new BizException(ErrorCode.PARAM_INVALID, photoResult.reason);
    }

    const mealDate = toBizDateStr(record.mealDate);
    const saved = await this.repo.save(
      this.repo.create({
        deliveryRecordId: record.id,
        mealDate,
        buildingGroupId: record.buildingGroupId,
        type: dto.type,
        // 可空 ≠ 0：留空原样落 null，不补 0（补 0 会让「少了几份」的汇总变成假精确）
        quantity: dto.quantity ?? null,
        note: dto.note?.trim() || null,
        // 空数组落 null：'[]' 与 NULL 是两种含义，库里只留一种
        photos: photoResult.photos.length ? photoResult.photos : null,
        status: 'open',
        reportedBy: operatorId,
      }),
    );

    const group = await this.groupRepo.findOne({ where: { id: record.buildingGroupId } });
    this.logger.log(
      `异常上报 delivery=${record.id}（${mealDate} / 楼群 ${record.buildingGroupId}）` +
        `type=${dto.type} quantity=${dto.quantity ?? '-'} photos=${photoResult.photos.length}`,
    );

    return this.toItem(saved, group?.name ?? null, operatorId);
  }

  /**
   * 某张配送单的异常清单（员工端点开一张卡看「我刚才报的还在不在」）
   *
   * 不校验配送单是否存在：直接拿 id 来查，不存在的单自然返回空列表。
   * 这里不需要区分「单不存在」与「单存在但没异常」—— 两种都表示「没有要处理的事」。
   */
  async listOfRecord(recordId: number, operatorId?: number): Promise<DeliveryIncidentItem[]> {
    const rows = await this.repo.find({
      where: { deliveryRecordId: recordId },
      // 最新的在上：现场刚报的那条要立刻能看见，而不是滚到最下面
      order: { id: 'DESC' },
    });
    if (!rows.length) return [];

    // 一张配送单只对应一个楼群 ⇒ 取第一行的楼群即可（`Set` 只是为了脏数据时不重复查）
    const groupId = Number(rows[0].buildingGroupId);
    const group = await this.groupRepo.findOne({ where: { id: groupId } });

    return rows.map((r) => this.toItem(r, group?.name ?? null, operatorId));
  }

  /**
   * 后台异常列表
   *
   * `date` 缺省 = **最近有异常的那一天**（不是今天）：
   * 今天可能一条都没有，而昨天那批还没处理完 —— 默认落在「有东西可看」的那天，
   * 比默认今天再显示一句「今天没有异常」有用。
   */
  async list(q: DeliveryIncidentListQueryDto): Promise<DeliveryIncidentListResult> {
    const date = q.date ?? (await this.latestIncidentDate());

    const where: FindOptionsWhere<DeliveryIncident> = {};
    if (date) where.mealDate = date;
    if (q.status) where.status = q.status;
    if (q.buildingGroupId) where.buildingGroupId = q.buildingGroupId;

    const rows = date ? await this.repo.find({ where, order: { id: 'DESC' } }) : [];

    const groupIds = [...new Set(rows.map((r) => Number(r.buildingGroupId)))];
    const groups = groupIds.length
      ? await this.groupRepo.find({ where: groupIds.map((id) => ({ id })) })
      : [];
    const nameOf = new Map(groups.map((g) => [Number(g.id), g.name ?? null]));

    const list = rows.map((r) => this.toItem(r, nameOf.get(Number(r.buildingGroupId)) ?? null));

    const byTypeMap = new Map<string, { count: number; quantity: number }>();
    for (const it of list) {
      const cur = byTypeMap.get(it.type) ?? { count: 0, quantity: 0 };
      cur.count += 1;
      cur.quantity += it.quantity ?? 0;
      byTypeMap.set(it.type, cur);
    }

    return {
      date: date ? toBizDateStr(date) : null,
      list,
      summary: {
        count: list.length,
        openCount: list.filter((x) => x.status === 'open').length,
        byType: [...byTypeMap.entries()]
          .map(([type, v]) => ({ type, typeText: incidentTypeText(type), ...v }))
          .sort((a, b) => b.count - a.count),
      },
      note: DELIVERY_INCIDENT_LIST_NOTE,
    };
  }

  /**
   * 处理 / 回退一条异常
   *
   * ## 为什么允许重复处理与退回
   *
   * 这条记录承载的是「**当前结论**」，不是流水：写错了一句说明要能改，
   * 手滑点了「已处理」要能退回。真正的历史看操作日志 —— 该端点挂了
   * `@OperationLog`，每次 before/after 都在里面。
   * ⚠️ 退回 `open` 时会清掉处理人 / 处理时刻 / 说明：留下会把「这条已被处理」
   *    和「它其实还没处理」同时写在同一行上，读的人只能靠 `status` 猜哪个是真的。
   */
  async handle(
    id: number,
    dto: DeliveryIncidentHandleDto,
    operatorId: number,
  ): Promise<DeliveryIncidentItem> {
    const row = await this.repo.findOne({ where: { id } });
    if (!row) {
      throw new BizException(ErrorCode.DELIVERY_INCIDENT_NOT_FOUND, `异常记录 #${id} 不存在`);
    }
    if (!isIncidentStatus(dto.status)) {
      throw new BizException(ErrorCode.PARAM_INVALID, '处理状态不合法');
    }

    row.status = dto.status;
    if (dto.status === 'handled') {
      row.handledBy = operatorId;
      row.handledAt = new Date();
      row.handleNote = dto.handleNote?.trim() || null;
    } else {
      row.handledBy = null;
      row.handledAt = null;
      row.handleNote = null;
    }
    const saved = await this.repo.save(row);

    const group = await this.groupRepo.findOne({ where: { id: row.buildingGroupId } });
    this.logger.log(`异常处理 id=${id} → ${dto.status}（操作人 ${operatorId}）`);
    return this.toItem(saved, group?.name ?? null, operatorId);
  }

  /** 最近一条异常的出餐日（`list` 的 `date` 缺省） */
  private async latestIncidentDate(): Promise<string | null> {
    const rows = await this.repo.find({ order: { mealDate: 'DESC' }, take: 1 });
    return rows[0] ? toBizDateStr(rows[0].mealDate) : null;
  }

  private toItem(
    r: DeliveryIncident,
    buildingGroupName: string | null,
    operatorId?: number,
  ): DeliveryIncidentItem {
    return {
      id: r.id,
      deliveryRecordId: r.deliveryRecordId,
      // ⚠️ DATE 列读出来是 Date 对象（实体声明 string，tsc 拦不住）
      mealDate: toBizDateStr(r.mealDate),
      buildingGroupId: Number(r.buildingGroupId),
      buildingGroupName,
      type: r.type,
      typeText: incidentTypeText(r.type),
      quantity: r.quantity === null || r.quantity === undefined ? null : Number(r.quantity),
      note: r.note ?? null,
      photos: photosOf(r.photos),
      status: r.status,
      statusText: incidentStatusText(r.status),
      byMe: operatorId !== undefined && Number(r.reportedBy) === Number(operatorId),
      reportedBy: Number(r.reportedBy),
      handledBy: r.handledBy === null || r.handledBy === undefined ? null : Number(r.handledBy),
      handledAt: r.handledAt ? toBjIso(r.handledAt) : null,
      handleNote: r.handleNote ?? null,
      // `createdAt` 是 CreateDateColumn（恒有值），但 `toBjIso` 签名允许空 ⇒ 兜底空串
      createdAt: toBjIso(r.createdAt) ?? '',
    };
  }
}

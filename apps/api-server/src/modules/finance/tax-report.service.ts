import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { Building } from '../../database/entities/building.entity';
import { Commission } from '../../database/entities/finance.entity';
import { TeamLeader } from '../../database/entities/leader.entity';

/** 季度区间（北京时区，左闭右开） */
export interface QuarterRange {
  /** 归一化标签，如 `2026Q4` */
  label: string;
  /** 起始日 `YYYY-MM-DD` */
  startDate: string;
  /** 结束日 `YYYY-MM-DD`（含） */
  endDate: string;
  /** 查询用左边界 ISO（含） */
  startIso: string;
  /** 查询用右边界 ISO（不含） */
  nextStartIso: string;
}

/**
 * 解析季度参数（`2026Q4` / `2026-Q4`，大小写不敏感）
 *
 * ⚠️ 不在这里抛 `BizException`：本函数被单测直接调用，纯字符串进、纯结构出，
 *    抛什么异常由调用方决定（控制器 → 400，脚本 → 直接退出）。
 */
export function parseQuarter(raw: string): QuarterRange | null {
  const m = /^(\d{4})-?Q([1-4])$/i.exec((raw ?? '').trim());
  if (!m) return null;
  const year = Number(m[1]);
  const q = Number(m[2]);
  if (year < 2020 || year > 2100) return null;
  const pad = (n: number): string => String(n).padStart(2, '0');
  const startMonth = (q - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  // 季度末 = 下季度首月 1 日的前一天；用 UTC 构造避免本地时区把日期算歪
  const lastDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate();
  const nextMonth = endMonth === 12 ? 1 : endMonth + 1;
  const nextYear = endMonth === 12 ? year + 1 : year;
  return {
    label: `${year}Q${q}`,
    startDate: `${year}-${pad(startMonth)}-01`,
    endDate: `${year}-${pad(endMonth)}-${pad(lastDay)}`,
    startIso: `${year}-${pad(startMonth)}-01T00:00:00+08:00`,
    nextStartIso: `${nextYear}-${pad(nextMonth)}-01T00:00:00+08:00`,
  };
}

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  return `"${s.replace(/"/g, '""')}"`;
}

function toYuan(raw: unknown): string {
  const n = Number(raw);
  return Number.isFinite(n) ? n.toFixed(2) : '0.00';
}

/**
 * 平台涉税信息导出（2026-12-10）
 *
 * ## 这张表是干什么的
 *
 * 《互联网平台企业涉税信息报送规定》（国务院令第 810 号）+ 国家税务总局
 * 2025 年第 15 号公告要求平台企业按季度报送平台内从业人员的**身份信息**与
 * **上季度收入信息**。本服务把这两件事从库里拼成一份 CSV，供财务：
 *   1. 向主管税务机关报送（电子税务局「平台企业涉税信息报送」入口）；
 *   2. 年度/季度留痕备查（规定第 9 条要求规范保存）。
 *
 * ## 为什么身份与收入合成一张表
 *
 * 税局的《身份信息报送表》和《收入信息报送表》是**两张表**，但两者用
 * 「用户唯一标识码」作主键对齐，而电子税务局是网页表单逐个填 / 模板导入。
 * 财务真正需要的是「一个人一行、一眼看全」的**底稿**，不是两份互相对不上的清单 ——
 * 拆成两个文件只会让人在两张表之间来回对 ID。
 *
 * ⚠️ 因此本文件**不是税局模板**，列名与模板不一致属预期；模板以电子税务局
 *    下载的为准，本文件负责「数据对、人认得出、缺什么一眼看见」。
 *
 * ## 口径（三处容易错）
 *
 * - **收入口径 = 佣金**，不是订单销售额。从业人员通过平台取得的收入就是他拿到的那笔佣金；
 *   把团长带来的 GMV 报上去会把税基放大一个数量级。
 * - **期间口径 = 佣金成立日**（`ab_commission.created_at`），不是订单日、不是结算日。
 *   退款冲销（`type='reversal'`）按它**自己的发生日**计入当期，所以「收入总额」与
 *   「退款金额」都是**当期发生额**，净额 = 两者之差 —— 与 15 号公告「上季度」的
 *   期间语义一致。
 * - **证件号码留空 = 待补录**，绝不填假值、也不填脱敏值。税局对不合法证件号是
 *   **整批退回**，而「这一行缺证件」财务一眼能看出来并去补；填 `110***` 反而会被
 *   当成合法数据报上去。
 */
@Injectable()
export class TaxReportService {
  private readonly logger = new Logger('TaxReport');

  constructor(
    @InjectRepository(Commission) private readonly commissionRepo: Repository<Commission>,
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
    @InjectRepository(Building) private readonly buildingRepo: Repository<Building>,
  ) {}

  /** 生成季度 CSV（返回文本，由控制器负责响应头；便于单测直接断言内容） */
  async buildQuarterCsv(
    rawQuarter: string,
  ): Promise<{ fileName: string; count: number; csv: string; missingIdCard: number }> {
    const range = parseQuarter(rawQuarter);
    if (!range) throw new BadRequestException('季度格式应为 2026Q4 这样的形式');

    const agg = await this.commissionRepo
      .createQueryBuilder('c')
      .select('c.team_leader_id', 'leaderId')
      .addSelect("SUM(CASE WHEN c.type = 'normal' THEN c.amount ELSE 0 END)", 'gross')
      .addSelect("SUM(CASE WHEN c.type = 'reversal' THEN -c.amount ELSE 0 END)", 'refund')
      .addSelect("COUNT(DISTINCT CASE WHEN c.type = 'normal' THEN c.order_id END)", 'orders')
      .addSelect(
        "SUM(CASE WHEN c.type = 'normal' AND c.status = 'settled' THEN c.amount ELSE 0 END)",
        'settled',
      )
      .addSelect(
        "SUM(CASE WHEN c.type = 'normal' AND c.status = 'pending' THEN c.amount ELSE 0 END)",
        'pending',
      )
      .where('c.created_at >= :from AND c.created_at < :to', {
        from: range.startIso,
        to: range.nextStartIso,
      })
      .groupBy('c.team_leader_id')
      .orderBy('c.team_leader_id', 'ASC')
      .getRawMany<{
        leaderId: string;
        gross: string;
        refund: string;
        orders: string;
        settled: string;
        pending: string;
      }>();

    const leaderIds = agg.map((r) => Number(r.leaderId)).filter((v) => v > 0);
    const leaders = leaderIds.length
      ? await this.leaderRepo.find({ where: { id: In(leaderIds) }, withDeleted: true })
      : [];
    const buildingIds = Array.from(new Set(leaders.map((l) => Number(l.buildingId))));
    const buildings = buildingIds.length
      ? await this.buildingRepo.find({ where: { id: In(buildingIds) }, withDeleted: true })
      : [];
    const leaderMap = new Map(leaders.map((l) => [Number(l.id), l]));
    const buildingMap = new Map(buildings.map((b) => [Number(b.id), b]));

    const headers = [
      '用户唯一标识(团长ID)',
      '姓名',
      '证件类型',
      '证件号码(空=待补录)',
      '联系电话',
      '所在办公楼(联系地址)',
      '楼层',
      '团长状态',
      '佣金收入总额(元)',
      '退款金额(元)',
      '收入净额(元)',
      '计佣订单数',
      '其中已结算(元)',
      '其中待入账(元)',
    ];

    let missingIdCard = 0;
    const list = agg.map((r) => {
      const leaderId = Number(r.leaderId);
      const leader = leaderMap.get(leaderId);
      const building = leader ? buildingMap.get(Number(leader.buildingId)) : undefined;
      const idCard = (leader?.idCard ?? '').trim();
      if (!idCard) missingIdCard += 1;
      const gross = Number(r.gross) || 0;
      const refund = Number(r.refund) || 0;
      return [
        String(leaderId),
        leader?.realName ?? `(团长#${leaderId} 已不存在)`,
        '居民身份证',
        // ⚠️ 全号：报送必需。本接口挂 @OperationLog，导出行为留痕（含操作人）。
        idCard,
        leader?.phone ?? '',
        building?.name ?? '',
        leader?.floor ?? '',
        leader?.status === 1 ? '在职' : leader?.status === 2 ? '已停职' : '未知',
        toYuan(gross),
        toYuan(refund),
        toYuan(gross - refund),
        String(Number(r.orders) || 0),
        toYuan(r.settled),
        toYuan(r.pending),
      ];
    });

    const csv = `\uFEFF${[headers, ...list].map((row) => row.map(csvCell).join(',')).join('\r\n')}`;
    this.logger.warn(
      `导出平台涉税信息 ${range.label}（${range.startDate}~${range.endDate}）：` +
        `${list.length} 人，其中 ${missingIdCard} 人缺证件号码`,
    );

    return {
      fileName: `ABox_平台涉税信息_${range.label}.csv`,
      count: list.length,
      csv,
      missingIdCard,
    };
  }
}

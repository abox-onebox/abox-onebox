/**
 * 平台涉税信息季度导出（2026-12-10）
 *
 * ## 这批测试防的是什么
 *
 * 这份 CSV 是**报给税务局**的底稿，三类错都不会在本地报错、只会在报送时炸：
 *
 * 1. **季度边界算错**（Q4 写成 12-30 结束、Q1 忘了 3 月有 31 天）——
 *    少一天就把那天发生的佣金漏报，多一天就把下季度首日的重复报一次。
 *    所以 `parseQuarter` 单独测四个季度 + 闰年，并断言**查询用的是左闭右开**。
 * 2. **收入口径写成订单销售额**（而不是佣金）—— 数字看起来"更大更完整"，
 *    但税基直接放大一个数量级。断言：净额 = 佣金总额 − 退款冲销。
 * 3. **缺证件号时填假值/填脱敏值** —— 税局对不合法证件号是整批退回。
 *    断言：缺证件号的行**必须为空**，且被计入 `missingIdCard`。
 *
 * ⚠️ 这里的 repo 替身**只回放固定行、不验证 SQL**：SQL 里 `type='normal'`
 *    这类条件测不到。故追加一条断言 —— **where 的日期参数必须是季度边界**
 *    （这是唯一能在单测里钉住的查询契约）。
 */
import { BadRequestException } from '@nestjs/common';

import { TaxReportService, parseQuarter } from '../../src/modules/finance/tax-report.service';

describe('parseQuarter：四个季度与边界', () => {
  it('Q1 → 01-01 ~ 03-31（不能把 3 月按 30 天算）', () => {
    const r = parseQuarter('2026Q1');
    expect(r?.startDate).toBe('2026-01-01');
    expect(r?.endDate).toBe('2026-03-31');
    expect(r?.nextStartIso).toBe('2026-04-01T00:00:00+08:00');
  });

  it('Q2 → 04-01 ~ 06-30', () => {
    const r = parseQuarter('2026Q2');
    expect(r?.startDate).toBe('2026-04-01');
    expect(r?.endDate).toBe('2026-06-30');
  });

  it('Q3 → 07-01 ~ 09-30', () => {
    const r = parseQuarter('2026Q3');
    expect(r?.startDate).toBe('2026-07-01');
    expect(r?.endDate).toBe('2026-09-30');
  });

  it('Q4 → 10-01 ~ 12-31，右边界跨到下一年 01-01', () => {
    const r = parseQuarter('2026Q4');
    expect(r?.startDate).toBe('2026-10-01');
    expect(r?.endDate).toBe('2026-12-31');
    expect(r?.nextStartIso).toBe('2027-01-01T00:00:00+08:00');
  });

  it('闰年 Q1 仍是 03-31（2 月天数不影响季度末）', () => {
    expect(parseQuarter('2028Q1')?.endDate).toBe('2028-03-31');
  });

  it('接受 2026-Q4 与小写 q', () => {
    expect(parseQuarter('2026-q4')?.label).toBe('2026Q4');
    expect(parseQuarter('2026-Q4')?.label).toBe('2026Q4');
  });

  it('非法格式 / 越界年份 → null（由调用方决定报什么错）', () => {
    expect(parseQuarter('2026Q5')).toBeNull();
    expect(parseQuarter('2026Q0')).toBeNull();
    expect(parseQuarter('26Q4')).toBeNull();
    expect(parseQuarter('')).toBeNull();
    expect(parseQuarter('2019Q1')).toBeNull();
  });
});

/** 构造一个只回放固定行、并记录 where 参数的 QueryBuilder 替身 */
function makeService(
  rows: Array<Record<string, string>>,
  leaders: Array<Record<string, unknown>>,
  buildings: Array<Record<string, unknown>>,
): { svc: TaxReportService; whereParams: () => Record<string, unknown> } {
  let captured: Record<string, unknown> = {};
  const qb: Record<string, unknown> = {};
  for (const m of ['select', 'addSelect', 'groupBy', 'orderBy']) {
    qb[m] = () => qb;
  }
  qb.where = (_sql: string, params: Record<string, unknown>) => {
    captured = params;
    return qb;
  };
  qb.getRawMany = async () => rows;

  const svc = new TaxReportService(
    { createQueryBuilder: () => qb } as never,
    { find: async () => leaders } as never,
    { find: async () => buildings } as never,
  );
  return { svc, whereParams: () => captured };
}

const LEADER_A = {
  id: 6,
  buildingId: 3,
  realName: '大路',
  phone: '18811139008',
  floor: '18F',
  status: 1,
  idCard: '110105199003070017',
};
const LEADER_B = {
  id: 7,
  buildingId: 3,
  realName: '柯昌学',
  phone: '17778178002',
  floor: '12F',
  status: 2,
  idCard: null,
};
const BUILDING = { id: 3, name: '国贸三期 A 座' };

/** 按列名取某一行（只取第 dataIndex 条数据行）的单元格 */
function cellOf(csv: string, column: string, dataIndex = 0): string {
  const lines = csv.split('\r\n');
  const headers = lines[0].replace(/^\uFEFF/, '').split(',');
  const idx = headers.findIndex((h) => h.replace(/"/g, '') === column);
  expect(idx).toBeGreaterThanOrEqual(0);
  const cells = lines[dataIndex + 1].split(',');
  return cells[idx].replace(/^"|"$/g, '');
}

describe('buildQuarterCsv：内容与口径', () => {
  it('净额 = 佣金总额 − 退款冲销（按列定位，不靠「全文里出现过这个数字」）', async () => {
    const { svc } = makeService(
      [
        {
          leaderId: '6',
          gross: '10.00',
          refund: '2.06',
          orders: '4',
          // ⚠️ 刻意与净额**不同**：早先版本用 settled=7.94，与净额恰好相等，
          //    于是「净额算错」也能被 `toContain('7.94')` 命中而假绿。
          settled: '3.00',
          pending: '4.94',
        },
      ],
      [LEADER_A],
      [BUILDING],
    );
    const r = await svc.buildQuarterCsv('2026Q4');
    expect(cellOf(r.csv, '佣金收入总额(元)')).toBe('10.00');
    expect(cellOf(r.csv, '退款金额(元)')).toBe('2.06');
    expect(cellOf(r.csv, '收入净额(元)')).toBe('7.94');
    expect(cellOf(r.csv, '其中已结算(元)')).toBe('3.00');
    expect(cellOf(r.csv, '其中待入账(元)')).toBe('4.94');
    expect(r.fileName).toBe('ABox_平台涉税信息_2026Q4.csv');
    expect(r.count).toBe(1);
    expect(r.missingIdCard).toBe(0);
  });

  it('证件号为全号（报送要用全号，不是脱敏值）', async () => {
    const { svc } = makeService(
      [
        {
          leaderId: '6',
          gross: '1.00',
          refund: '0',
          orders: '1',
          settled: '1.00',
          pending: '0.00',
        },
      ],
      [LEADER_A],
      [BUILDING],
    );
    const r = await svc.buildQuarterCsv('2026Q4');
    expect(r.csv).toContain('110105199003070017');
    expect(r.csv).not.toContain('110************017');
  });

  it('缺证件号 → 该格为空并计入 missingIdCard（不填假值）', async () => {
    const { svc } = makeService(
      [
        {
          leaderId: '7',
          gross: '2.06',
          refund: '0',
          orders: '1',
          settled: '2.06',
          pending: '0.00',
        },
      ],
      [LEADER_B],
      [BUILDING],
    );
    const r = await svc.buildQuarterCsv('2026Q4');
    expect(r.missingIdCard).toBe(1);
    // 该行身份证列必须是空串（前后都在引号里），不能是「待补录」或脱敏串
    expect(r.csv).toContain('"居民身份证",""');
    // ⚠️ 表头本身就写着「证件号码(空=待补录)」，所以这里不能断言「全文不含待补录」——
    //    只看**数据行**（去掉首行表头后）有没有被塞进占位文字。
    const dataLines = r.csv.split('\r\n').slice(1).join('\r\n');
    expect(dataLines).not.toContain('待补录');
    expect(dataLines).not.toContain('*');
  });

  it('身份列取真实字段，状态翻译成人话', async () => {
    const { svc, whereParams } = makeService(
      [{ leaderId: '7', gross: '0', refund: '0', orders: '0', settled: '0', pending: '0.00' }],
      [LEADER_B],
      [BUILDING],
    );
    const r = await svc.buildQuarterCsv('2026Q4');
    expect(r.csv).toContain('柯昌学');
    expect(r.csv).toContain('国贸三期 A 座');
    expect(r.csv).toContain('已停职');
    expect(whereParams()).toEqual({
      from: '2026-10-01T00:00:00+08:00',
      to: '2027-01-01T00:00:00+08:00',
    });
  });

  it('团长已被删除时不静默丢行（用 id 兜底，仍计入缺证件号）', async () => {
    const { svc } = makeService(
      [
        {
          leaderId: '99',
          gross: '5.00',
          refund: '0',
          orders: '2',
          settled: '5.00',
          pending: '0.00',
        },
      ],
      [],
      [],
    );
    const r = await svc.buildQuarterCsv('2026Q4');
    expect(r.count).toBe(1);
    expect(r.csv).toContain('(团长#99 已不存在)');
    expect(r.missingIdCard).toBe(1);
  });

  it('CSV 带 BOM 与表头（Excel 直开中文不乱码）', async () => {
    const { svc } = makeService([], [], []);
    const r = await svc.buildQuarterCsv('2026Q4');
    expect(r.csv.startsWith('\uFEFF')).toBe(true);
    expect(r.csv).toContain('佣金收入总额(元)');
    expect(r.count).toBe(0);
  });

  it('非法季度 → 抛 400（不生成一份空文件让人误以为「本期无收入」）', async () => {
    const { svc } = makeService([], [], []);
    await expect(svc.buildQuarterCsv('2026Q9')).rejects.toBeInstanceOf(BadRequestException);
  });
});

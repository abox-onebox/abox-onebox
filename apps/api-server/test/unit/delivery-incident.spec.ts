import { ErrorCode } from '../../src/common/constants/error-code';
import { DeliveryIncidentService } from '../../src/modules/delivery/delivery-incident.service';
import { BuildingGroup } from '../../src/database/entities/building.entity';
import { DeliveryIncident, DeliveryRecord } from '../../src/database/entities/order.entity';

/**
 * 交付异常（第四批 · `POST/GET /staff/deliveries/:id/incidents` + `/admin/incidents`）
 *
 * ## 本文件钉住八件事
 *   ① 日期 / 楼群来自**配送单**，且 Date 对象归一到 `YYYY-MM-DD`
 *      （mysql2 读 DATE 列是 Date，直绑跨零点写到隔壁那天且**不报错**）；
 *   ② `quantity` 留空落 `null`，**不补 0**（0 会让「少了几份」汇总变成假精确）；
 *   ③ 照片：非法 url 拒绝 / 超 3 张拒绝 / **同址去重** / 空数组落 `null`；
 *   ④ ⭐ `photos` 读出时归一化成数组 —— sqlite 把 JSON 存成文本，
 *      不归一化的话 e2e（sqlite）得到字符串、生产（MySQL）得到数组，**两边都不报错**；
 *   ⑤ `handle` 记处理人 / 时刻；退回 `open` 要**清掉**处理痕迹；
 *   ⑥ 异常不存在 ⇒ 30027；配送单不存在 ⇒ 30017；
 *   ⑦ `list` 的 `date` 缺省 = 最近**有异常**的一天（不是今天）；
 *   ⑧ ⭐ **结构性**：本服务改不到配送单 —— mock 的配送单仓库只暴露 `findOne`，
 *      实现若真去 `save/update` 配送单，测试当场炸（异常 ≠ 没送到）。
 */

interface FakeOpts {
  /** 配送单不存在 */
  noRecord?: boolean;
  /** 把 mealDate 造成 Date 对象，模拟 mysql2 读 DATE 列 */
  mealDateAsDate?: Date;
  /** 异常行不存在 */
  noIncident?: boolean;
  /** `list` 用：内存里的异常行 */
  rows?: Array<Record<string, unknown>>;
}

function makeSvc(opts: FakeOpts = {}) {
  const calls = {
    saved: null as Record<string, unknown> | null,
    findWheres: [] as Array<Record<string, unknown>>,
    /** 异常仓库的写调用次数（断言「上报=插入一条」） */
    saveCount: 0,
  };

  const record = {
    id: 9,
    mealDate: opts.mealDateAsDate ?? ('2026-12-07' as unknown as Date),
    buildingGroupId: 1,
  } as unknown as DeliveryRecord;

  /**
   * ⚠️ 只给 `findOne`：没有 `save` / `update` / `createQueryBuilder`。
   * 若实现试图改配送单，这里会 `TypeError` —— 这正是要的那个红灯。
   */
  const deliveryRepo = {
    findOne: async () => (opts.noRecord ? null : record),
  };

  const groupRepo = {
    findOne: async () => ({ id: 1, name: '国贸三期 A 座' }) as unknown as BuildingGroup,
    find: async () => [{ id: 1, name: '国贸三期 A 座' }] as unknown as BuildingGroup[],
  };

  const incidentRepo = {
    create: (v: Record<string, unknown>) => v,
    save: async (v: Record<string, unknown>) => {
      calls.saveCount += 1;
      calls.saved = v;
      return {
        ...v,
        id: 501,
        createdAt: new Date('2026-12-07T12:00:00+08:00'),
        updatedAt: new Date('2026-12-07T12:00:00+08:00'),
      };
    },
    findOne: async () =>
      opts.noIncident
        ? null
        : ({
            id: 501,
            deliveryRecordId: 9,
            mealDate: '2026-12-07',
            buildingGroupId: 1,
            type: 'shortage',
            quantity: 3,
            note: '少 3 份',
            photos: null,
            status: 'open',
            reportedBy: 77,
            handledBy: null,
            handledAt: null,
            handleNote: null,
            createdAt: new Date('2026-12-07T12:00:00+08:00'),
            updatedAt: new Date('2026-12-07T12:00:00+08:00'),
          } as unknown as DeliveryIncident),
    find: async (arg?: { where?: Record<string, unknown> }) => {
      calls.findWheres.push(arg?.where ?? {});
      return (opts.rows ?? []) as unknown as DeliveryIncident[];
    },
  };

  const svc = new DeliveryIncidentService(
    incidentRepo as never,
    deliveryRepo as never,
    groupRepo as never,
    // 推群要读真人名；本用例不断言群消息，通道也未启用（notify* 首行即返回）
    { findOne: async () => null } as never,
    { enabled: false } as never,
  );

  return { svc, calls, record };
}

describe('交付异常 · 上报', () => {
  it('① 日期与楼群来自配送单，Date 对象归一化为 YYYY-MM-DD', async () => {
    const { svc, calls } = makeSvc({ mealDateAsDate: new Date(2026, 11, 7) as unknown as Date });
    const r = await svc.report(9, { type: 'shortage', quantity: 3 }, 77);

    expect(r.mealDate).toBe('2026-12-07');
    expect(r.buildingGroupId).toBe(1);
    // 落库值也必须是字符串 —— Date 直绑会带时间部分
    expect(calls.saved?.mealDate).toBe('2026-12-07');
    expect(typeof calls.saved?.mealDate).toBe('string');
    expect(calls.saved?.deliveryRecordId).toBe(9);
  });

  it('② quantity 留空落 null，不补 0', async () => {
    const { svc, calls } = makeSvc();
    const r = await svc.report(9, { type: 'absent' }, 77);

    expect(calls.saved?.quantity).toBeNull();
    expect(r.quantity).toBeNull();
  });

  it('③ 照片：非法 url 拒绝 / 超 3 张拒绝 / 同址去重 / 空数组落 null', async () => {
    const { svc, calls } = makeSvc();

    await expect(
      svc.report(9, { type: 'other', photos: ['javascript:alert(1)'] }, 77),
    ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID });

    await expect(
      svc.report(
        9,
        {
          type: 'other',
          photos: ['/static/a.jpg', '/static/b.jpg', '/static/c.jpg', '/static/d.jpg'],
        },
        77,
      ),
    ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID });

    await svc.report(9, { type: 'damaged', photos: ['/static/a.jpg', '/static/a.jpg'] }, 77);
    expect(calls.saved?.photos).toEqual(['/static/a.jpg']);

    await svc.report(9, { type: 'other', photos: [] }, 77);
    // '[]' 与 NULL 是两种含义，库里只留一种
    expect(calls.saved?.photos).toBeNull();
  });

  it('⑧ 结构性：上报改不到配送单（mock 只给 findOne，实现若 save 会炸）', async () => {
    const { svc, calls } = makeSvc();
    await svc.report(9, { type: 'shortage', quantity: 1 }, 77);
    // 只发生一次写，且写的是异常表
    expect(calls.saveCount).toBe(1);
    expect(calls.saved?.type).toBe('shortage');
    expect(calls.saved?.status).toBe('open');
    expect(calls.saved?.reportedBy).toBe(77);
  });

  it('⑥ 配送单不存在 ⇒ 30017，且不写库', async () => {
    const { svc, calls } = makeSvc({ noRecord: true });
    await expect(svc.report(9, { type: 'shortage' }, 77)).rejects.toMatchObject({ code: 30017 });
    expect(calls.saveCount).toBe(0);
  });
});

describe('交付异常 · 回显与列表', () => {
  it('④ photos 是 sqlite 文本时也要归一化成数组', async () => {
    // 本地 e2e 跑 sqlite：JSON 列存的是文本，读回来是 string
    const { svc } = makeSvc({
      rows: [
        {
          id: 501,
          deliveryRecordId: 9,
          mealDate: '2026-12-07',
          buildingGroupId: 1,
          type: 'damaged',
          quantity: 2,
          note: null,
          photos: '["/static/a.jpg","/static/b.jpg"]',
          status: 'open',
          reportedBy: 77,
          handledBy: null,
          handledAt: null,
          handleNote: null,
          createdAt: new Date('2026-12-07T12:00:00+08:00'),
        },
      ],
    });

    const list = await svc.listOfRecord(9, 77);
    expect(Array.isArray(list[0].photos)).toBe(true);
    expect(list[0].photos).toEqual(['/static/a.jpg', '/static/b.jpg']);
    // 员工端要能分辨「我报的」
    expect(list[0].byMe).toBe(true);
  });

  it('⑦ list 的 date 缺省取最近有异常的一天（不是今天）', async () => {
    const { svc, calls } = makeSvc({
      rows: [
        {
          id: 501,
          deliveryRecordId: 9,
          mealDate: '2026-12-05',
          buildingGroupId: 1,
          type: 'shortage',
          quantity: 3,
          note: null,
          photos: null,
          status: 'open',
          reportedBy: 77,
          handledBy: null,
          handledAt: null,
          handleNote: null,
          createdAt: new Date('2026-12-05T12:00:00+08:00'),
        },
      ],
    });

    const r = await svc.list({} as never);
    // 第一次 find 是 latestIncidentDate（DESC take 1），第二次是列表查询
    expect(r.date).toBe('2026-12-05');
    expect(r.summary.count).toBe(1);
    expect(r.summary.openCount).toBe(1);
    expect(r.summary.byType[0]).toMatchObject({
      type: 'shortage',
      typeText: '少送 / 缺份',
      count: 1,
      quantity: 3,
    });
    expect(calls.findWheres.length).toBeGreaterThanOrEqual(2);
  });
});

describe('交付异常 · 处理', () => {
  it('⑤ handled 记处理人与时刻；退回 open 清掉痕迹', async () => {
    const { svc, calls } = makeSvc();

    const handled = await svc.handle(501, { status: 'handled', handleNote: '已补送 3 份' }, 88);
    expect(handled.status).toBe('handled');
    expect(handled.statusText).toBe('已处理');
    expect(handled.handledBy).toBe(88);
    expect(handled.handledAt).not.toBeNull();
    expect(handled.handleNote).toBe('已补送 3 份');

    const reopened = await svc.handle(501, { status: 'open' }, 88);
    expect(reopened.status).toBe('open');
    // 留下会让「已被处理」与「其实还没处理」同写在一行上
    expect(reopened.handledBy).toBeNull();
    expect(reopened.handledAt).toBeNull();
    expect(reopened.handleNote).toBeNull();
    expect(calls.saveCount).toBe(2);
  });

  it('⑥ 异常记录不存在 ⇒ 30027，且不写库', async () => {
    const { svc, calls } = makeSvc({ noIncident: true });
    await expect(svc.handle(501, { status: 'handled' }, 88)).rejects.toMatchObject({ code: 30027 });
    expect(calls.saveCount).toBe(0);
  });
});

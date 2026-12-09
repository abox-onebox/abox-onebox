import type { FindOperator } from 'typeorm';

import { OrderStatus } from '@abox/shared-types';

import { DeliveryService } from '../../src/modules/delivery/delivery.service';
import { DeliveryRecord, Order } from '../../src/database/entities/order.entity';

/**
 * 楼群订单明细（员工端 · 第三批 `GET /staff/deliveries/:id/orders`）
 *
 * ## 本文件钉住八件事
 *   ① 明细行数 / 份数加总如实（`totalQuantity` = 各行 quantity 之和）；
 *   ② ⭐ **份数口径与卡片同一份排除集** —— 明细 `where.status` 与列表聚合
 *      `aggregateOrderQuantity()` 的 `excluded` 必须逐项相等（同为待支付 / 已取消）。
 *      这是本批最要紧的一条：两处漂移的形态是「卡片说 23 份、点开数一遍 21 份」，
 *      一旦发生，此后每个数字都会被现场人工重数一遍，整套工具就废了；
 *   ③ `meal_date` 从 Date 对象归一到 `YYYY-MM-DD`（mysql2 读 DATE 列就是 Date，
 *      直绑会带时间部分，跨零点查到隔壁那天，且**不报错**）；
 *   ④ 取数只认**配送单自己**的日期与楼群（入参只有 id，前端无法错配）；
 *   ⑤ 出参**不含**手机号 / 金额 / 订单备注 / 盲盒（见 `DeliveryOrderItem` 注释）；
 *   ⑥ 排序：工位文本升序、空工位沉底、同工位按 id；
 *   ⑦ 配送单不存在 ⇒ 30017，且不查订单；
 *   ⑧ 楼群被删 / 当天没单 ⇒ 不抛错，`buildingGroupName` 可为 null。
 */

/** 一张「当天该楼群的订单」，字段按履约现场要用到的取（其余不参与断言） */
interface FakeOrder {
  id: number;
  orderNo: string;
  buildingGroupId: number;
  mealDate: string;
  recipientName: string | null;
  workstation: string | null;
  quantity: number;
  status: string;
  /** 以下三项刻意塞进 mock —— 用来断言**没有**漏进出参 */
  userId: number;
  remark: string | null;
  blindBoxName: string | null;
}

const DEFAULT_ORDERS: FakeOrder[] = [
  {
    id: 101,
    orderNo: 'AB202612070101',
    buildingGroupId: 1,
    mealDate: '2026-12-07',
    recipientName: '张三',
    workstation: 'B 座 8 层',
    quantity: 1,
    status: OrderStatus.CUT_OFF,
    userId: 1111,
    remark: '对花生过敏',
    blindBoxName: '卤蛋',
  },
  {
    id: 102,
    orderNo: 'AB202612070102',
    buildingGroupId: 1,
    mealDate: '2026-12-07',
    recipientName: '李四',
    workstation: 'A 座 12 层',
    quantity: 2,
    status: OrderStatus.COOKED,
    userId: 2222,
    remark: null,
    blindBoxName: null,
  },
  {
    id: 103,
    orderNo: 'AB202612070103',
    buildingGroupId: 1,
    mealDate: '2026-12-07',
    recipientName: '王五',
    workstation: null,
    quantity: 1,
    status: OrderStatus.DELIVERED,
    userId: 3333,
    remark: null,
    blindBoxName: '酸奶',
  },
];

interface FakeOpts {
  orders?: FakeOrder[];
  /** 不存在配送单（测 30017） */
  noRecord?: boolean;
  /** 楼群查不到（被删 / id 悬空） */
  noGroup?: boolean;
  /** 把 `mealDate` 造成 Date 对象，模拟 mysql2 读 DATE 列 */
  mealDateAsDate?: Date;
}

/** 把 `Not(In([...]))` 还原成那个数组（口径断言用） */
function excludedOf(status: unknown): string[] {
  const f = status as FindOperator<unknown> | undefined;
  if (f?.type !== 'not') return [];
  const child = f.child as FindOperator<unknown> | undefined;
  if (child?.type !== 'in') return [];
  return (child.value as string[]) ?? [];
}

function makeSvc(opts: FakeOpts = {}) {
  const calls = {
    /** 明细 `orderRepo.find` 收到的 where */
    orderWheres: [] as Array<Record<string, unknown>>,
    /** 列表聚合 `aggregateOrderQuantity` 的 excluded */
    aggExcluded: [] as string[][],
    orderFindCount: 0,
  };

  const orders = opts.orders ?? DEFAULT_ORDERS;
  const mealDate = opts.mealDateAsDate ?? ('2026-12-07' as unknown as Date);

  const record = {
    id: 9,
    mealDate,
    buildingGroupId: 1,
    totalQuantity: 4,
    status: 'pending',
    version: 2,
    actualAt: null,
    expectedAt: new Date('2026-12-07T11:30:00+08:00'),
    driverName: null,
    driverPhone: null,
    plateNo: null,
    remark: null,
  } as unknown as DeliveryRecord;

  const deliveryRepo = {
    findOne: async () => (opts.noRecord ? null : record),
    find: async () => (opts.noRecord ? [] : [record]),
  };

  const group = { id: 1, name: '国贸三期 A 座' };
  const groupRepo = {
    findOne: async () => (opts.noGroup ? null : group),
    find: async () => (opts.noGroup ? [] : [group]),
  };

  /** 通用链式 qb（列表侧有两个聚合 + 凭证计数，都只需要「能跑完」） */
  const chain = () => {
    const qb: Record<string, unknown> = {};
    const same = () => qb;
    qb.select = same;
    qb.addSelect = same;
    qb.where = same;
    qb.andWhere = same;
    qb.groupBy = same;
    qb.addGroupBy = same;
    qb.order = same;
    qb.getRawMany = async () => [];
    return qb;
  };

  const orderRepo = {
    find: async (arg?: { where?: Record<string, unknown> }) => {
      calls.orderFindCount += 1;
      calls.orderWheres.push(arg?.where ?? {});
      const ex = excludedOf(arg?.where?.status);
      // 按收到的 where **真实过滤**，让「漏传排除集 ⇒ 明细变多」也能体现出来
      return orders
        .filter((o) => o.buildingGroupId === Number(arg?.where?.buildingGroupId))
        .filter((o) => !ex.includes(o.status))
        .map((o) => ({ ...o })) as unknown as Order[];
    },
    createQueryBuilder: () => {
      const qb = chain();
      qb.andWhere = (_sql: unknown, params?: Record<string, unknown>) => {
        if (Array.isArray(params?.excluded)) calls.aggExcluded.push(params.excluded as string[]);
        return qb;
      };
      return qb;
    },
  };

  const proofRepo = { createQueryBuilder: () => chain() };

  const svc = new DeliveryService(
    { manager: { createQueryBuilder: () => chain() } } as never,
    deliveryRepo as never,
    orderRepo as never,
    groupRepo as never,
    null as never,
    proofRepo as never,
    null as never,
    // 送达群通知：模板仓储与通道都不参与本用例（`notifyArrived` 见通道未启用即返回）
    { enabled: false } as never,
    // 送达通知的收件人仓储：通道未启用时走不到查询
    null as never,
    // 楼级到达仓储 + 楼名：本用例只读订单明细，不走送达
    null as never,
    null as never,
  );

  return { svc, calls, record };
}

describe('楼群订单明细（员工端 · 点开一张配送单卡）', () => {
  it('① 行数与份数加总如实', async () => {
    const { svc } = makeSvc();
    const r = await svc.listOrdersOfRecord(9);

    expect(r.deliveryId).toBe(9);
    expect(r.mealDate).toBe('2026-12-07');
    expect(r.buildingGroupId).toBe(1);
    expect(r.buildingGroupName).toBe('国贸三期 A 座');
    expect(r.orderCount).toBe(3);
    // 1 + 2 + 1
    expect(r.totalQuantity).toBe(4);
    expect(r.list.reduce((s, x) => s + x.quantity, 0)).toBe(r.totalQuantity);
  });

  it('② ⭐ 明细与卡片的份数排除集必须同一份（漂移的形态是「卡片 23、点开 21」）', async () => {
    const { svc, calls } = makeSvc();

    await svc.listByDate({} as never);
    await svc.listOrdersOfRecord(9);

    const cardExcluded = calls.aggExcluded[0];
    const detailExcluded = excludedOf(calls.orderWheres[0].status);

    expect(cardExcluded).toEqual([OrderStatus.PENDING_PAY, OrderStatus.CANCELLED]);
    expect(detailExcluded).toEqual(cardExcluded);
  });

  it('③ meal_date 是 Date 对象时归一到 YYYY-MM-DD（否则跨零点差一天且不报错）', async () => {
    const { svc, calls } = makeSvc({
      mealDateAsDate: new Date(2026, 11, 7) as unknown as Date,
    });
    const r = await svc.listOrdersOfRecord(9);

    expect(r.mealDate).toBe('2026-12-07');
    expect(calls.orderWheres[0].mealDate).toBe('2026-12-07');
    expect(typeof calls.orderWheres[0].mealDate).toBe('string');
  });

  it('④ 取数只认配送单自己的日期与楼群（入参只有 id，前端错配不了）', async () => {
    const { svc, calls, record } = makeSvc();
    await svc.listOrdersOfRecord(9);

    expect(calls.orderWheres[0].mealDate).toBe('2026-12-07');
    expect(Number(calls.orderWheres[0].buildingGroupId)).toBe(Number(record.buildingGroupId));
  });

  it('⑤ 出参不含手机号 / 金额 / 订单备注 / 盲盒', async () => {
    const { svc } = makeSvc();
    const r = await svc.listOrdersOfRecord(9);

    // 键集合写死：多一个字段就红（防止将来「顺手」把 userId 加进去）
    expect(Object.keys(r.list[0]).sort()).toEqual(
      ['id', 'orderNo', 'quantity', 'recipientName', 'status', 'statusText', 'workstation'].sort(),
    );

    const raw = JSON.stringify(r);
    expect(raw).not.toContain('remark');
    expect(raw).not.toContain('过敏'); // 订单备注里的原文不许出现在现场屏幕上
    expect(raw).not.toContain('blindBox');
    expect(raw).not.toContain('卤蛋');
    expect(raw).not.toContain('酸奶');
    expect(raw).not.toContain('userId');
    expect(raw).not.toContain('phone');
  });

  it('⑥ 排序：工位文本升序、空工位沉底、同工位按 id', async () => {
    const { svc } = makeSvc();
    const r = await svc.listOrdersOfRecord(9);

    // 'A 座 12 层' < 'B 座 8 层'；没工位的排最后
    expect(r.list.map((x) => x.id)).toEqual([102, 101, 103]);
    expect(r.list[2].workstation).toBeNull();
  });

  it('⑦ 配送单不存在 ⇒ 30017，且不去查订单', async () => {
    const { svc, calls } = makeSvc({ noRecord: true });
    await expect(svc.listOrdersOfRecord(9)).rejects.toMatchObject({ code: 30017 });
    expect(calls.orderFindCount).toBe(0);
  });

  it('⑧ 楼群被删 / 当天没单 ⇒ 不抛错，name 可 null', async () => {
    const noGroup = makeSvc({ noGroup: true });
    const r1 = await noGroup.svc.listOrdersOfRecord(9);
    expect(r1.buildingGroupName).toBeNull();
    expect(r1.orderCount).toBe(3);

    const empty = makeSvc({ orders: [] });
    const r2 = await empty.svc.listOrdersOfRecord(9);
    expect(r2.orderCount).toBe(0);
    expect(r2.totalQuantity).toBe(0);
    expect(r2.list).toEqual([]);
    expect(r2.buildingGroupName).toBe('国贸三期 A 座');
  });
});

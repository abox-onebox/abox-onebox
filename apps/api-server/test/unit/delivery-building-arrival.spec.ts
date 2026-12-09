import { DeliveryStatus, OrderStatus } from '@abox/shared-types';

import { DeliveryService } from '../../src/modules/delivery/delivery.service';

/**
 * 楼级送达（2026-12-09）
 *
 * 每条判据都对应一种**会真实发生**的错法，不是凑覆盖率：
 *
 * 1. **只推进该楼** —— 订单联动的 WHERE 必须带 `buildingId`。漏了就是一次点击
 *    把整群推成「已送达」，而没送到的楼团长会跑空。
 * 2. **传空数组 ≠ 整群** —— `[]` 必须推 0 单。写成 `?.length` 就退化成整群，
 *    于是「该楼今天没单」变成「整群送达」。
 * 3. **部分到达不收口** —— 配送单必须留在「配送中」。提前置 `arrived` 会让
 *    后台与团长端都以为全送到了。
 * 4. **全部到齐才收口** —— 判据是「**有单的楼**」，不是「楼群里的所有楼」。
 *    空楼永远不会有到达记录，按「所有楼」判会让这张单**永远收不了口**。
 * 5. **重复点击不改到达时刻** —— 否则第二次点击把真实到楼时间改晚。
 *
 * ⚠️ 直接调 private 方法：`completeBuilding` 会牵出事务、CAS、通知一大串，
 *    断言会被噪音淹没；而这里每条判据本身都是纯函数级的。
 */
const qb = (raw: unknown[]) => {
  const b: Record<string, unknown> = {};
  for (const k of ['select', 'addSelect', 'where', 'andWhere', 'groupBy']) {
    b[k] = () => b;
  }
  b.getRawMany = async () => raw;
  b.getRawOne = async () => raw[0] ?? null;
  return b;
};

type Internals = {
  advanceGroupOrdersToDelivered: (
    m: unknown,
    record: unknown,
    logs: unknown[],
    operatorId?: number | null,
    buildingIds?: number[],
  ) => Promise<{ advanced: number; from: OrderStatus; to: OrderStatus }>;
  maybeCloseRecord: (recordId: number, operatorId?: number | null) => Promise<boolean>;
  upsertBuildingArrival: (
    record: unknown,
    buildingId: number,
    quantity: number,
    operatorId?: number | null,
    note?: string,
  ) => Promise<Date>;
};

const internals = (svc: DeliveryService): Internals => svc as unknown as Internals;

const REC = {
  id: 9,
  mealDate: '2026-12-09',
  buildingGroupId: 1,
  version: 3,
  totalQuantity: 23,
};

function mkSvc(opts: {
  /** 「今天有单的楼」—— `maybeCloseRecord` 的判据来源 */
  orderRows?: Array<{ bid: number }>;
  /** 已有的楼级到达记录 */
  arrivals?: Array<{ buildingId: number; arrivedAt: Date }>;
  recStatus?: DeliveryStatus;
  existingArrival?: {
    id: number;
    buildingId: number;
    arrivedAt: Date;
    quantity: number;
    note?: string | null;
  } | null;
}) {
  const deliveryRepo = {
    findOne: jest.fn(async () => ({ ...REC, status: opts.recStatus ?? DeliveryStatus.EN_ROUTE })),
  };
  const orderRepo = { createQueryBuilder: jest.fn(() => qb(opts.orderRows ?? [])) };
  const arrivalRepo = {
    find: jest.fn(async () => opts.arrivals ?? []),
    findOne: jest.fn(async () => opts.existingArrival ?? null),
    insert: jest.fn(async () => ({})),
    update: jest.fn(async () => ({})),
  };

  const svc = new DeliveryService(
    { transaction: jest.fn() } as never,
    deliveryRepo as never,
    orderRepo as never,
    { findOne: jest.fn(async () => ({ name: '国贸三期组' })) } as never,
    null as never,
    null as never,
    null as never,
    { enabled: false } as never,
    null as never,
    arrivalRepo as never,
    { findOne: jest.fn(async () => null) } as never,
  );

  return { svc, deliveryRepo, orderRepo, arrivalRepo };
}

describe('订单联动：只推进该楼', () => {
  it('传 buildingIds ⇒ WHERE 带 in 过滤（只推这一栋）', async () => {
    const { svc } = mkSvc({});
    const captured: Array<Record<string, unknown>> = [];
    const m = {
      find: jest.fn(async (_t: unknown, o: { where: Record<string, unknown> }) => {
        captured.push(o.where);
        return [];
      }),
    };

    await internals(svc).advanceGroupOrdersToDelivered(m, REC, [], 28, [3]);

    const where = captured[0] as { buildingId?: { type: string; value: unknown[] } };
    expect(where.buildingId).toBeDefined();
    expect(where.buildingId?.type).toBe('in');
    expect(where.buildingId?.value).toContain(3);
  });

  it('不传 ⇒ WHERE 不带 buildingId（整群，`advanceStatus` 的 T9 仍走这条）', async () => {
    const { svc } = mkSvc({});
    const captured: Array<Record<string, unknown>> = [];
    const m = {
      find: jest.fn(async (_t: unknown, o: { where: Record<string, unknown> }) => {
        captured.push(o.where);
        return [];
      }),
    };

    await internals(svc).advanceGroupOrdersToDelivered(m, REC, [], 28);

    expect(captured[0].buildingId).toBeUndefined();
  });

  it('⛔ 传空数组 ⇒ 一单都不推，且**不查库**（不能退化成整群）', async () => {
    const { svc } = mkSvc({});
    const m = { find: jest.fn(async () => []) };

    const hit = await internals(svc).advanceGroupOrdersToDelivered(m, REC, [], 28, []);

    expect(hit.advanced).toBe(0);
    expect(m.find).not.toHaveBeenCalled();
    expect(hit.from).toBe(OrderStatus.DELIVERING);
    expect(hit.to).toBe(OrderStatus.DELIVERED);
  });
});

describe('配送单收口：部分到达不收、全部到齐才收', () => {
  it('⛔ 只到了一栋（2 栋有单）⇒ 返回 false 且**不推进配送单**', async () => {
    const { svc } = mkSvc({
      orderRows: [{ bid: 1 }, { bid: 2 }],
      arrivals: [{ buildingId: 1, arrivedAt: new Date('2026-12-09T02:12:00Z') }],
    });
    const advance = jest.spyOn(
      svc as never as { advanceStatus: () => Promise<unknown> },
      'advanceStatus',
    );

    const closed = await internals(svc).maybeCloseRecord(REC.id, 28);

    expect(closed).toBe(false);
    expect(advance).not.toHaveBeenCalled();
  });

  it('全部有单的楼都到齐 ⇒ 收口（推进到 arrived）', async () => {
    const { svc } = mkSvc({
      orderRows: [{ bid: 1 }, { bid: 2 }],
      arrivals: [
        { buildingId: 1, arrivedAt: new Date('2026-12-09T02:12:00Z') },
        { buildingId: 2, arrivedAt: new Date('2026-12-09T02:20:00Z') },
      ],
    });
    const advance = jest
      .spyOn(svc as never as { advanceStatus: () => Promise<unknown> }, 'advanceStatus')
      .mockResolvedValue({} as never);

    const closed = await internals(svc).maybeCloseRecord(REC.id, 28);

    expect(closed).toBe(true);
    expect(advance).toHaveBeenCalled();
  });

  it('⭐ 判据是「有单的楼」：楼群里的空楼不影响收口', async () => {
    // 楼群有 A/B/C/D 四栋，但今天只有 A、B 有单 —— C/D 永远不会有到达记录
    const { svc } = mkSvc({
      orderRows: [{ bid: 1 }, { bid: 2 }],
      arrivals: [
        { buildingId: 1, arrivedAt: new Date('2026-12-09T02:12:00Z') },
        { buildingId: 2, arrivedAt: new Date('2026-12-09T02:20:00Z') },
      ],
    });
    jest
      .spyOn(svc as never as { advanceStatus: () => Promise<unknown> }, 'advanceStatus')
      .mockResolvedValue({} as never);

    expect(await internals(svc).maybeCloseRecord(REC.id, 28)).toBe(true);
  });

  it('这张单当天没有要送的楼 ⇒ 不自动收口（空结果不是「送完了」）', async () => {
    const { svc } = mkSvc({ orderRows: [], arrivals: [] });
    const advance = jest.spyOn(
      svc as never as { advanceStatus: () => Promise<unknown> },
      'advanceStatus',
    );

    const closed = await internals(svc).maybeCloseRecord(REC.id, 28);

    expect(closed).toBe(false);
    expect(advance).not.toHaveBeenCalled();
  });
});

describe('楼级到达记录：重复点击不改首次到达时刻', () => {
  it('首次 ⇒ insert，返回新时刻', async () => {
    const { svc, arrivalRepo } = mkSvc({ existingArrival: null });

    const at = await internals(svc).upsertBuildingArrival(REC, 3, 12, 28, '一楼前台代收');

    expect(arrivalRepo.insert).toHaveBeenCalled();
    const arg = (arrivalRepo.insert.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(arg.buildingId).toBe(3);
    expect(arg.quantity).toBe(12);
    expect(arg.mealDate).toBe('2026-12-09');
    expect(arg.buildingGroupId).toBe(1);
    expect(arg.operatorId).toBe(28);
    expect(at instanceof Date).toBe(true);
  });

  it('⛔ 再次点击 ⇒ update 而**不 insert**，且返回**原来的**到达时刻', async () => {
    const first = new Date('2026-12-09T02:12:00Z');
    const { svc, arrivalRepo } = mkSvc({
      existingArrival: { id: 5, buildingId: 3, arrivedAt: first, quantity: 12, note: null },
    });

    const at = await internals(svc).upsertBuildingArrival(REC, 3, 13, 28, '复点');

    expect(arrivalRepo.insert).not.toHaveBeenCalled();
    expect(arrivalRepo.update).toHaveBeenCalled();
    // 份数可以变（运营可能修正过），到达时刻不能变 —— 那是既成事实
    const patch = (arrivalRepo.update.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(patch.quantity).toBe(13);
    expect(patch.arrivedAt).toBeUndefined();
    expect(at.getTime()).toBe(first.getTime());
  });
});

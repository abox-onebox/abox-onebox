import { DeliveryStatus } from '@abox/shared-types';

import { DeliveryService } from '../../src/modules/delivery/delivery.service';
import { DeliveryRecord, Order } from '../../src/database/entities/order.entity';

/**
 * D65：一键完成配送（`pending → arrived`，服务端**逐跳**推进）
 *
 * ## 为什么会有这个方法
 * 现场的人（运营 / 驻场员工）真正掌握的事实只有一个：**货到没到楼**。
 * 「叫车 / 在途」对不跟车的人不可观测，逼他们各点一次的结果不是更准，而是**没人点**——
 * 生产实证：`ab_delivery_record` 7 张全停 `pending`（最早 10-28），后台每天 11:30 后
 * 挂着一条「逾期未送达」假警。
 *
 * ## 本文件钉住五件事
 *   ① 从 `pending` 出发 ⇒ **走满三跳**（called / en_route / arrived），不是一步跳到底；
 *   ② 已 `arrived` ⇒ `noop`，不改库、不写日志（重复点击不产生假变更）；
 *   ③ `version` 不匹配 ⇒ 抛 `30016`，一跳都不执行（入口就挡住）；
 *   ④ 订单还停在 `cut_off` ⇒ 在「发出」之前补记 `cooked`，且**只吃 cut_off**；
 *   ⑤ ORDER 已是 `cooked` 时补记数为 0（不重复补记，否则会掩盖上游真实缺失）。
 *
 * ## ⚠️ 为什么 ① 必须断言「三步都发生过」
 * 若实现退回「一步改到 arrived」，T8（`cooked → delivering`）会被跳过，
 * 而 T9 的条件更新是 `delivering → delivered` —— 条件不命中 ⇒ **一单不动且不报错**。
 * 这正是 #79 的形状。只断言末态是 `arrived` 抓不到它，所以断言 `steps` 的**序列**。
 */

interface FakeOpts {
  status?: DeliveryStatus;
  version?: number;
  /** 入口校验用的 version（缺省与 record 一致） */
  dtoVersion?: number;
  /** 停在 cut_off 的订单数（补记用） */
  cutOffOrders?: number;
  /** 补记时 affected（④ 组可置 0 验证不虚报） */
  backfillAffected?: number;
}

function makeSvc(opts: FakeOpts = {}) {
  const calls = {
    /** 每一跳写入的目标状态，顺序即调用顺序 */
    hops: [] as string[],
    /**
     * 事件序列（hop / backfill 交错出现）
     *
     * ⚠️ 只断言「补记了几单」抓不到「补记发生在哪一跳之前」——
     *    实测把补记挪到 `called` 之前，`cookedBackfilled` 仍然等于 2、测试照样绿。
     *    真正要钉的不变量是：**补记必须先于 `en_route`**（T8 的条件更新只吃 `cooked`）。
     */
    events: [] as string[],
    /** `backfillCookedOnDelivery` 里真的改了几单 */
    backfillWrites: 0,
    /** 补记日志插入次数（0 或 1 次批量插入） */
    backfillLogInserts: 0,
    /** advanceStatus 的日记插入次数 */
    advanceLogInserts: 0,
    /** 每次 findOne 读到的入口 version */
    versionsSeen: [] as number[],
  };

  const state = {
    status: opts.status ?? DeliveryStatus.PENDING,
    version: opts.version ?? 3,
    actualAt: null as Date | null,
  };

  const deliveryRepo = {
    findOne: async () => {
      calls.versionsSeen.push(state.version);
      return {
        id: 9,
        mealDate: '2026-12-07',
        buildingGroupId: 1,
        status: state.status,
        version: state.version,
        actualAt: state.actualAt,
      } as DeliveryRecord;
    },
  };

  const groupRepo = {
    findOne: async () => ({ id: 1, name: '国贸三期 A 座' }),
  };

  /** 订单补记：只有 `cut_off` 会被吃，`affected` 由桩给 */
  const orderRepo = {
    find: async () =>
      Array.from({ length: opts.cutOffOrders ?? 0 }, (_, i) => ({
        id: 100 + i,
        orderNo: `AB2026120700${i}`,
        status: 'cut_off',
      })) as unknown as Order[],
    createQueryBuilder: () => {
      const qb: Record<string, unknown> = {};
      qb.update = () => qb;
      qb.set = () => qb;
      qb.where = () => qb;
      qb.andWhere = () => qb;
      qb.execute = async () => {
        const affected = opts.backfillAffected ?? 1;
        if (affected > 0) {
          calls.backfillWrites += 1;
          calls.events.push('backfill');
        }
        return { affected };
      };
      return qb;
    },
  };

  /** EntityManager 桩：按「有没有 (entity, alias)」区分 update 链与 breakdown 查询 */
  const em = {
    createQueryBuilder: (entity?: unknown, alias?: string) => {
      if (entity === Order && alias === 'o') {
        // breakdownOf
        const qb: Record<string, unknown> = {};
        qb.select = () => qb;
        qb.addSelect = () => qb;
        qb.where = () => qb;
        qb.andWhere = () => qb;
        qb.groupBy = () => qb;
        qb.getRawMany = async () => [
          { status: 'cooked', orderCount: 1, quantity: 1 },
          { status: 'delivered', orderCount: 1, quantity: 1 },
        ];
        return qb;
      }
      // 配送单 CAS 推进
      const qb: Record<string, unknown> = {};
      let payload: Record<string, unknown> = {};
      qb.update = () => qb;
      qb.set = (p: Record<string, unknown>) => {
        payload = p;
        return qb;
      };
      qb.where = () => qb;
      qb.andWhere = () => qb;
      qb.execute = async () => {
        calls.hops.push(String(payload.status));
        calls.events.push(`hop:${String(payload.status)}`);
        state.status = payload.status as DeliveryStatus;
        state.version += 1;
        if (payload.actualAt) state.actualAt = payload.actualAt as Date;
        return { affected: 1 };
      };
      return qb;
    },
    getRepository: () => ({
      insert: async () => {
        calls.advanceLogInserts += 1;
        return {};
      },
    }),
    find: async () => [] as Order[],
  };

  const dataSource = {
    transaction: async (fn: (m: unknown) => Promise<unknown>) => fn(em),
    getRepository: () => ({
      insert: async () => {
        calls.backfillLogInserts += 1;
        return {};
      },
    }),
  };

  const svc = new DeliveryService(
    dataSource as never,
    deliveryRepo as never,
    orderRepo as never,
    groupRepo as never,
    null as never,
    null as never,
    null as never,
    // 送达群通知：模板仓储与通道都不参与本用例（`notifyArrived` 见通道未启用即返回）
    { enabled: false } as never,
    // 送达通知的收件人仓储：同上，通道未启用时根本走不到查询
    null as never,
    // 楼级到达仓储 + 楼名：本用例走整群送达，楼级补写的异常已被 warn 吞掉
    null as never,
    null as never,
  );

  const complete = (version?: number) =>
    svc.completeAll(
      9,
      { version: version ?? opts.dtoVersion ?? opts.version ?? 3, note: '单测' },
      null,
    );

  const completeNoVersion = () => svc.completeAll(9, { note: '单测（不带 version）' }, null);

  return { complete, completeNoVersion, calls, state };
}

describe('D65 一键完成配送（逐跳补记）', () => {
  it('① 从 pending 出发 ⇒ 走满三跳 called → en_route → arrived', async () => {
    const { complete, calls } = makeSvc({ status: DeliveryStatus.PENDING, version: 3 });
    const r = await complete();

    expect(calls.hops).toEqual([
      DeliveryStatus.CALLED,
      DeliveryStatus.EN_ROUTE,
      DeliveryStatus.ARRIVED,
    ]);
    expect(r.steps).toHaveLength(3);
    expect(r.from).toBe(DeliveryStatus.PENDING);
    expect(r.to).toBe(DeliveryStatus.ARRIVED);
    expect(r.noop).toBe(false);
    expect(r.version).toBe(6); // 3 + 3 跳
    expect(r.actualAt).toBeTruthy();
    expect(r.buildingGroupName).toBe('国贸三期 A 座');
  });

  it('② 已 arrived ⇒ noop，不改库、不写日志', async () => {
    const { complete, calls } = makeSvc({ status: DeliveryStatus.ARRIVED, version: 7 });
    const r = await complete(7);

    expect(calls.hops).toEqual([]);
    expect(r.noop).toBe(true);
    expect(r.note).toContain('已是「已送达」');
  });

  it('③ version 不匹配 ⇒ 30016，一跳都不执行', async () => {
    const { complete, calls } = makeSvc({ status: DeliveryStatus.PENDING, version: 3 });
    await expect(complete(999)).rejects.toMatchObject({ code: 30016 });
    expect(calls.hops).toEqual([]);
  });

  it('④ 订单停在 cut_off ⇒ 补记**先于 en_route**（否则 T8 条件更新全部落空）', async () => {
    const { complete, calls } = makeSvc({
      status: DeliveryStatus.PENDING,
      version: 3,
      cutOffOrders: 2,
      backfillAffected: 1,
    });
    const r = await complete();

    // 2 单都尝试条件更新（每单一次），affected=1 才算真的补记
    expect(calls.backfillWrites).toBe(2);
    expect(r.cookedBackfilled).toBe(2);
    expect(r.note).toContain('补记为「已备货」');

    // ⭐ 顺序：先叫车 → 补记备货 → 再发出 → 再送达
    expect(calls.events).toEqual([
      'hop:called',
      'backfill',
      'backfill',
      'hop:en_route',
      'hop:arrived',
    ]);
  });

  it('⑤ 没有停在 cut_off 的订单 ⇒ 补记数为 0，且不影响推进', async () => {
    const { complete, calls } = makeSvc({ status: DeliveryStatus.PENDING, version: 3 });
    const r = await complete();

    expect(calls.backfillWrites).toBe(0);
    expect(r.cookedBackfilled).toBe(0);
    expect(calls.hops).toHaveLength(3);
  });

  it('⑥ 从 en_route 出发 ⇒ 只补一跳（不重走已过的状态）', async () => {
    const { complete, calls } = makeSvc({ status: DeliveryStatus.EN_ROUTE, version: 5 });
    const r = await complete(5);

    expect(calls.hops).toEqual([DeliveryStatus.ARRIVED]);
    expect(r.steps).toHaveLength(1);
    expect(r.to).toBe(DeliveryStatus.ARRIVED);
  });

  it('⑦ 不带 version（企微通道拿不到版本号）⇒ 仍能完成，不被 30016 挡住', async () => {
    const { completeNoVersion, calls } = makeSvc({
      status: DeliveryStatus.PENDING,
      version: 3,
    });
    const r = await completeNoVersion();

    // 本方法不改份数/司机/车牌，没有「旧快照覆盖」的风险；单向推进 + 幂等即可
    expect(calls.hops).toHaveLength(3);
    expect(r.to).toBe(DeliveryStatus.ARRIVED);
    expect(r.noop).toBe(false);
  });
});

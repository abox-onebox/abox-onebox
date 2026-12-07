import { DeliveryStatus } from '@abox/shared-types';

import { DeliveryRecord, Order } from '../../src/database/entities/order.entity';
import { LeaderOrderService } from '../../src/modules/order/leader-order.service';

/**
 * D64：团长确认交付 ⇒ 顺带收口当天配送单（2026-12-07）
 *
 * ## 缺陷原样（改前）
 * 配送单四态（`pending → called → en_route → arrived`）是为「有司机、要叫车」设计的，
 * 当前业务是「一栋楼、团长自己送」，三个中间态全空转。生产实证：`ab_delivery_record`
 * 7 张单**全部停在 `pending`**（最早 10-28），后台看板长期挂着一排「待叫车」。
 * 同期 11-30 的一笔订单停在 `cut_off` 7 天 —— 用户端看不到任何进度变化。
 *
 * ## 本文件钉住六件事
 *   ① 楼群当天**还有**待交付单 ⇒ **不收口**（多团长/孤儿单场景不能被第一个人提前收口）；
 *   ② 楼群当天已无待交付单 ⇒ `pending / called / en_route` 一律收口到 `arrived`，并写审计行；
 *   ③ 已是 `arrived` ⇒ 幂等跳过（不重复写日志、不重复推进）；
 *   ④ `version` 冲突（并发）⇒ `affected=0`，**不抛错**（确认与计佣不能被它带崩）；
 *   ⑤ 当天没有配送单（无排期/未生成）⇒ 静默跳过，不报错；
 *   ⑥ 同一「交付日 × 楼群」的多张订单只查一次（去重），不是 N 次。
 *
 * ## 为什么用假 repo 而不是 DB
 * 本方法的判据只有「剩余待交付数」与「配送单当前状态/版本」两件事，把这两件做成
 * 可编程的桩即可精确覆盖分支；真实 SQL 由 e2e 覆盖（`e2e:m3` 的配送段）。
 * ⚠️ 桩**不写死 affected=1**：④ 组刻意让 affected=0，否则并发分支永远测不出来。
 */

interface FakeOpts {
  remaining: number;
  record?: Partial<DeliveryRecord> | null;
  affected?: number;
}

function makeSvc(opts: FakeOpts) {
  const calls = {
    count: 0,
    findOne: 0,
    update: 0,
    opLogSave: 0,
    setPayload: null as Record<string, unknown> | null,
  };

  const orderRepo = {
    createQueryBuilder: () => {
      const qb: Record<string, unknown> = {};
      qb.where = () => qb;
      qb.andWhere = () => qb;
      qb.getCount = async () => {
        calls.count += 1;
        return opts.remaining;
      };
      return qb;
    },
  };

  const deliveryRepo = {
    findOne: async () => {
      calls.findOne += 1;
      if (opts.record === null) return null;
      return {
        id: 9,
        mealDate: '2026-12-07',
        buildingGroupId: 1,
        status: DeliveryStatus.PENDING,
        version: 3,
        ...(opts.record ?? {}),
      };
    },
    createQueryBuilder: () => {
      const qb: Record<string, unknown> = {};
      qb.update = () => qb;
      qb.set = (payload: Record<string, unknown>) => {
        calls.setPayload = payload;
        return qb;
      };
      qb.where = () => qb;
      qb.execute = async () => {
        calls.update += 1;
        return { affected: opts.affected ?? 1 };
      };
      return qb;
    },
  };

  const opLogRepo = {
    create: (v: Record<string, unknown>) => v,
    save: async () => {
      calls.opLogSave += 1;
      return {};
    },
  };

  const svc = new LeaderOrderService(
    null as never,
    orderRepo as never,
    null as never,
    deliveryRepo as never,
    opLogRepo as never,
    null as never,
    null as never,
  );

  const settle = (orders: Order[]): Promise<void> =>
    (
      svc as unknown as {
        settleDeliveryAfterConfirm: (
          leader: unknown,
          confirmed: Order[],
          now: Date,
        ) => Promise<void>;
      }
    ).settleDeliveryAfterConfirm(LEADER, orders, new Date('2026-12-07T11:35:00+08:00'));

  return { settle, calls };
}

const LEADER = { id: 6, realName: '大路' };

const ORDER = {
  mealDate: '2026-12-07',
  buildingGroupId: 1,
  status: 'completed',
} as unknown as Order;

describe('D64 团长确认交付联动收口配送单', () => {
  it('① 楼群当天还有待交付单 ⇒ 不收口', async () => {
    const { settle, calls } = makeSvc({ remaining: 2 });
    await settle([ORDER]);
    expect(calls.update).toBe(0);
    expect(calls.findOne).toBe(0);
    expect(calls.opLogSave).toBe(0);
  });

  it('② 已无待交付单 ⇒ pending 收口到 arrived，并写审计行', async () => {
    const { settle, calls } = makeSvc({ remaining: 0 });
    await settle([ORDER]);
    expect(calls.update).toBe(1);
    expect(calls.opLogSave).toBe(1);
    expect(calls.setPayload?.status).toBe(DeliveryStatus.ARRIVED);
    expect(calls.setPayload?.version).toBe(4); // 3 + 1
    expect(String(calls.setPayload?.remark)).toContain('团长确认交付联动收口');
    expect(calls.setPayload?.actualAt).toBeInstanceOf(Date);
  });

  it('③ 已是 arrived ⇒ 幂等跳过', async () => {
    const { settle, calls } = makeSvc({
      remaining: 0,
      record: { status: DeliveryStatus.ARRIVED },
    });
    await settle([ORDER]);
    expect(calls.update).toBe(0);
    expect(calls.opLogSave).toBe(0);
  });

  it('④ version 冲突 ⇒ affected=0 不抛错、不写审计', async () => {
    const { settle, calls } = makeSvc({ remaining: 0, affected: 0 });
    await expect(settle([ORDER])).resolves.toBeUndefined();
    expect(calls.update).toBe(1);
    expect(calls.opLogSave).toBe(0);
  });

  it('⑤ 当天没有配送单 ⇒ 跳过', async () => {
    const { settle, calls } = makeSvc({ remaining: 0, record: null });
    await settle([ORDER]);
    expect(calls.update).toBe(0);
    expect(calls.opLogSave).toBe(0);
  });

  it('⑥ 同一「交付日 × 楼群」多单只查一次；无 confirmed 直接返回', async () => {
    const a = makeSvc({ remaining: 0 });
    await a.settle([ORDER, ORDER, ORDER]);
    expect(a.calls.count).toBe(1);

    const b = makeSvc({ remaining: 0 });
    await b.settle([]);
    expect(b.calls.count).toBe(0);
    expect(b.calls.update).toBe(0);
  });
});

import { DeliveryStatus } from '@abox/shared-types';

import { DeliveryService } from '../../src/modules/delivery/delivery.service';
import { DeliveryRecord, Order } from '../../src/database/entities/order.entity';

/**
 * 员工端「已备货，可发车」（`POST /staff/deliveries/:id/prepared`）
 *
 * ## 本文件钉住六件事
 *   ① 有 N 单停在 `cut_off` ⇒ 推 N 单，`preparedCount` 如实等于实推数；
 *   ② 日志 `source` 必须是 `staff_prepared`（与「货已到楼事后推定」分开，
 *      否则事后无法回答「到底是货真做好了、还是到楼才回头补一笔」）；
 *   ③ ⛔ **不产任何计费数据** —— 日志里不许出现 `actualQuantity` 一类字段；
 *   ④ `meal_date` 从 Date 对象归一到 `YYYY-MM-DD`（mysql2 读 DATE 列就是 Date，
 *      直绑会带连接时区，跨零点能差一天 ⇒ 补记到隔壁那天，且不报错）；
 *   ⑤ 已无 `cut_off` 单 / 该楼群本来没单 ⇒ 两种 0 单要给出**不同**的 note；
 *   ⑥ 幂等：连点两次，第二次 `preparedCount = 0`，不重复推进。
 *
 * ## ⚠️ 「不会改供应商货款」是**结构性**保证，不是断言出来的
 * `DeliveryService` 的构造函数里**没有**供应商日表仓库（`SupplierItemDaily` /
 * `SupplierItemCenterDaily`）—— 它拿不到那两个 Repository，也就不可能写进去。
 * 这里能断言的是「本路径产出的日志里不含计费字段」，作为第二道闸。
 */

interface FakeOpts {
  status?: DeliveryStatus;
  version?: number;
  dtoVersion?: number;
  cutOffOrders?: number;
  /** 补记时逐单 affected（置 0 可验证「不虚报」） */
  backfillAffected?: number;
  /** `breakdownOf` 的原始行（决定 note 里的「有没有单」） */
  breakdownRows?: Array<{ status: string; orderCount: number; quantity: number }>;
  /** 把 `mealDate` 造成 Date 对象，模拟 mysql2 读 DATE 列 */
  mealDateAsDate?: Date;
}

function makeSvc(opts: FakeOpts = {}) {
  const calls = {
    /** 每次 `orderRepo.find` 收到的 where（用来断言日期已归一化） */
    findWheres: [] as Array<Record<string, unknown>>,
    /** 逐单条件更新次数 */
    updateAttempts: 0,
    /** 真的改到的单数 */
    updated: 0,
    /** 落库的操作日志（展开成一条数组） */
    logRows: [] as Array<Record<string, unknown>>,
  };

  /** 可变状态：让「连点两次」的第二次看到 cut_off 已清空 */
  const state = {
    cutOff: opts.cutOffOrders ?? 0,
    version: opts.version ?? 3,
  };

  const mealDate = opts.mealDateAsDate ?? ('2026-12-07' as unknown as Date);

  const deliveryRepo = {
    findOne: async () =>
      ({
        id: 9,
        mealDate,
        buildingGroupId: 1,
        status: opts.status ?? DeliveryStatus.PENDING,
        version: state.version,
        actualAt: null,
      }) as unknown as DeliveryRecord,
  };

  const groupRepo = {
    findOne: async () => ({ id: 1, name: '国贸三期 A 座' }),
  };

  const orderRepo = {
    find: async (arg?: { where?: Record<string, unknown> }) => {
      calls.findWheres.push(arg?.where ?? {});
      return Array.from({ length: state.cutOff }, (_, i) => ({
        id: 100 + i,
        orderNo: `AB2026120700${i}`,
        status: 'cut_off',
      })) as unknown as Order[];
    },
    createQueryBuilder: () => {
      const qb: Record<string, unknown> = {};
      qb.update = () => qb;
      qb.set = () => qb;
      qb.where = () => qb;
      qb.andWhere = () => qb;
      qb.execute = async () => {
        calls.updateAttempts += 1;
        const affected = opts.backfillAffected ?? 1;
        if (affected > 0) {
          calls.updated += 1;
          // 真实库里这一单已经不在 cut_off 了 —— 镜像下来才能测出「第二次点会 0 单」
          state.cutOff = Math.max(0, state.cutOff - 1);
        }
        return { affected };
      };
      return qb;
    },
  };

  /** `breakdownOf` 走的是 `dataSource.manager.createQueryBuilder(Order, 'o')` */
  const manager = {
    createQueryBuilder: (entity?: unknown, alias?: string) => {
      const qb: Record<string, unknown> = {};
      if (entity === Order && alias === 'o') {
        qb.select = () => qb;
        qb.addSelect = () => qb;
        qb.where = () => qb;
        qb.andWhere = () => qb;
        qb.groupBy = () => qb;
        qb.getRawMany = async () => opts.breakdownRows ?? [];
        return qb;
      }
      return qb;
    },
  };

  const dataSource = {
    manager,
    getRepository: () => ({
      insert: async (rows: Array<Record<string, unknown>> | Record<string, unknown>) => {
        const list = Array.isArray(rows) ? rows : [rows];
        calls.logRows.push(...list);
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
    // 送达通知的收件人仓储：通道未启用时走不到查询
    null as never,
    // 楼级到达仓储 + 楼名：本用例只登记「已备货」，不走送达
    null as never,
    null as never,
  );

  const prepared = (version?: number) =>
    svc.confirmPrepared(9, { version: version ?? opts.dtoVersion, note: '单测' }, 77);

  return { prepared, calls, state };
}

describe('员工端「已备货，可发车」（cut_off → cooked）', () => {
  it('① 2 单停在 cut_off ⇒ 推 2 单，preparedCount 如实', async () => {
    const { prepared } = makeSvc({ cutOffOrders: 2, breakdownRows: [] });
    const r = await prepared();

    expect(r.preparedCount).toBe(2);
    expect(r.noop).toBe(false);
    expect(r.buildingGroupName).toBe('国贸三期 A 座');
    expect(r.note).toContain('2 单');
  });

  it('② 日志 source 必须是 staff_prepared（与「货已到楼」可区分）', async () => {
    const { prepared, calls } = makeSvc({ cutOffOrders: 1 });
    await prepared();

    expect(calls.logRows).toHaveLength(1);
    const snap = calls.logRows[0].snapshot as Record<string, unknown>;
    expect(snap.source).toBe('staff_prepared');
    expect(snap.fromStatus).toBe('cut_off');
    expect(snap.toStatus).toBe('cooked');
    // 操作人必须落到日志里 —— 将来对账要回答「谁点的」
    expect(calls.logRows[0].adminUserId).toBe(77);
  });

  it('③ ⛔ 不产任何计费字段（供应商日表才是货款真源）', async () => {
    const { prepared, calls } = makeSvc({ cutOffOrders: 1 });
    await prepared();

    const raw = JSON.stringify(calls.logRows);
    expect(raw).not.toContain('actualQuantity');
    expect(raw).not.toContain('planQuantity');
    expect(raw).not.toContain('supplierId');
  });

  it('④ meal_date 是 Date 对象时归一到 YYYY-MM-DD（否则跨零点会差一天）', async () => {
    // mysql2 读 DATE 列得到的就是 Date（实体声明是 string，tsc 拦不住）
    const { prepared, calls } = makeSvc({
      cutOffOrders: 1,
      mealDateAsDate: new Date(2026, 11, 7) as unknown as Date,
    });
    const r = await prepared();

    expect(r.mealDate).toBe('2026-12-07');
    // ⭐ 真正要紧的是**查订单时**用的是字符串：日期绑错就会「补记到隔壁那天」且不报错
    expect(calls.findWheres[0].mealDate).toBe('2026-12-07');
    expect(typeof calls.findWheres[0].mealDate).toBe('string');
  });

  it('⑤ 两种「0 单」必须给出不同的 note（已备过 ≠ 这天没单）', async () => {
    const noCutOff = makeSvc({
      cutOffOrders: 0,
      breakdownRows: [{ status: 'cooked', orderCount: 2, quantity: 2 }],
    });
    const r1 = await noCutOff.prepared();
    expect(r1.preparedCount).toBe(0);
    expect(r1.noop).toBe(true);
    expect(r1.note).toContain('已越过');

    const noOrders = makeSvc({ cutOffOrders: 0, breakdownRows: [] });
    const r2 = await noOrders.prepared();
    expect(r2.note).toContain('没有订单');
    expect(r2.note).not.toBe(r1.note);
  });

  it('⑥ 幂等：连点两次，第二次不重复推进', async () => {
    const { prepared } = makeSvc({ cutOffOrders: 2, breakdownRows: [] });

    const first = await prepared();
    const second = await prepared();

    expect(first.preparedCount).toBe(2);
    expect(second.preparedCount).toBe(0);
    expect(second.noop).toBe(true);
  });

  it('⑦ version 不匹配 ⇒ 30016，一单都不改', async () => {
    const { prepared, calls } = makeSvc({ cutOffOrders: 2, version: 3 });
    await expect(prepared(999)).rejects.toMatchObject({ code: 30016 });
    expect(calls.updateAttempts).toBe(0);
  });

  it('⑧ 不带 version ⇒ 仍可登记（本动作不改份数/司机，无旧快照覆盖风险）', async () => {
    const { prepared } = makeSvc({ cutOffOrders: 1, version: 5 });
    const r = await prepared(undefined);
    expect(r.preparedCount).toBe(1);
  });
});

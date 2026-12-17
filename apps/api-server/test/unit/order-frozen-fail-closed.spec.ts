/**
 * 订单余额冻结 fail-closed（P0-2 · 2026-12-17）
 *
 * 此前 `releaseBalance` / `consumeBalance` 写 `Math.max(0, frozen − X)`：
 * 冻结额不足时静默截断成 0（可能吃掉提现占用的冻结额，之后提现解冻撞 40015），
 * 且账面看起来自洽。现改为不足即抛 `40015 BALANCE_FROZEN_NOT_ENOUGH`，
 * 让事务回滚、账实不符立刻暴露 —— 与提现侧 `releaseFrozen()` 同一判据。
 */
import { ErrorCode } from '../../src/common/constants/error-code';
import { Balance } from '../../src/database/entities/finance.entity';
import { OrderService } from '../../src/modules/order/order.service';

interface Bal {
  id: number;
  userId: number;
  balance: string;
  frozen: string;
  totalOut: string;
  version: number;
  [k: string]: unknown;
}

function makeService() {
  const svc = new OrderService(
    {} as never, // orderRepo
    {} as never, // paymentLogRepo
    {} as never, // refundRepo
    {} as never, // balanceRepo（私有方法全走 EntityManager，不经此仓库）
    {} as never, // userRepo
    {} as never, // buildingRepo
    {} as never, // leaderRepo
    {} as never, // assignmentRepo
    {} as never, // setMealItemRepo
    {} as never, // itemRepo
    {} as never, // supplierRepo
    {} as never, // dataSource
    {} as never, // bizConfig
    {} as never, // leaderLookup
    {} as never, // wxPay
    {} as never, // commission
    {} as never, // promotion
    {} as never, // refundService
    {} as never, // ratingService
    {} as never, // payee
    {} as never, // couponService
    {} as never, // availability
  );
  return svc as unknown as {
    releaseBalance: (
      m: unknown,
      userId: number,
      amountFen: number,
      orderNo: string,
    ) => Promise<void>;
    consumeBalance: (
      m: unknown,
      userId: number,
      amountFen: number,
      orderNo: string,
    ) => Promise<void>;
  };
}

function makeManager(bal: Bal) {
  const logs: Array<Record<string, unknown>> = [];
  let patch: Record<string, unknown> = {};
  const qb = {
    update: () => qb,
    set: (p: Record<string, unknown>) => {
      patch = p;
      return qb;
    },
    where: () => qb,
    execute: async () => {
      for (const [k, v] of Object.entries(patch)) {
        if (typeof v !== 'function') bal[k] = v;
      }
      return { affected: 1 };
    },
  };
  const balanceRepo = {
    findOne: async () => bal,
    create: (v: Record<string, unknown>) => v,
    save: async (v: Record<string, unknown>) => v,
  };
  const logRepo = {
    create: (v: Record<string, unknown>) => v,
    save: async (v: Record<string, unknown>) => {
      logs.push(v);
      return v;
    },
  };
  const manager = {
    getRepository: (entity: unknown) => (entity === Balance ? balanceRepo : logRepo),
    createQueryBuilder: () => qb,
  };
  return { manager, logs };
}

const baseBal = (over: Partial<Bal>): Bal => ({
  id: 1,
  userId: 1111,
  balance: '0.00',
  frozen: '0.00',
  totalOut: '0.00',
  version: 0,
  ...over,
});

describe('订单侧余额冻结 fail-closed（不再 Math.max 静默截断）', () => {
  it('解冻时 frozen 不足 → 抛 40015，账户与流水都不动', async () => {
    const svc = makeService();
    const bal = baseBal({ balance: '0.00', frozen: '0.50' });
    const { manager, logs } = makeManager(bal);

    await expect(svc.releaseBalance(manager, 1111, 100, 'NO1')).rejects.toMatchObject({
      code: ErrorCode.BALANCE_FROZEN_NOT_ENOUGH,
    });
    expect(bal.balance).toBe('0.00');
    expect(bal.frozen).toBe('0.50');
    expect(logs).toHaveLength(0);
  });

  it('解冻足额 → 冻结 → 可用，落一条退回流水', async () => {
    const svc = makeService();
    const bal = baseBal({ balance: '0.00', frozen: '1.00' });
    const { manager, logs } = makeManager(bal);

    await svc.releaseBalance(manager, 1111, 100, 'NO2');
    expect(bal.balance).toBe('1.00');
    expect(bal.frozen).toBe('0.00');
    expect(logs).toHaveLength(1);
    expect((logs[0] as { direction?: number }).direction).toBe(1);
  });

  it('支付消费冻结时 frozen 不足 → 抛 40015，不把 total_out 加错', async () => {
    const svc = makeService();
    const bal = baseBal({ frozen: '0.50', totalOut: '0.00' });
    const { manager, logs } = makeManager(bal);

    await expect(svc.consumeBalance(manager, 1111, 100, 'NO3')).rejects.toMatchObject({
      code: ErrorCode.BALANCE_FROZEN_NOT_ENOUGH,
    });
    expect(bal.frozen).toBe('0.50');
    expect(bal.totalOut).toBe('0.00');
    expect(logs).toHaveLength(0);
  });

  it('支付消费足额 → 冻结 −X / 累计支出 +X，可用余额不变', async () => {
    const svc = makeService();
    const bal = baseBal({ balance: '5.00', frozen: '1.00', totalOut: '0.00' });
    const { manager, logs } = makeManager(bal);

    await svc.consumeBalance(manager, 1111, 100, 'NO4');
    expect(bal.balance).toBe('5.00');
    expect(bal.frozen).toBe('0.00');
    expect(bal.totalOut).toBe('1.00');
    expect(logs).toHaveLength(1);
  });
});

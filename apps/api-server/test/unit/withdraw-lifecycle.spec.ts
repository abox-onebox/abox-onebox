/**
 * 提现四动作资金不变量（2026-12-09）
 *
 * ## 为什么必须有这一套
 *
 * 查证结果：`releaseFrozen()` 是驳回 / 到账 / 打款失败**三条资金链的唯一收口**，
 * 但全仓 98 个套件里**没有一条执行过它**；e2e 对 `/admin/finance/withdrawals/*`
 * 只做过一次 `GET` 列表与一次 L12 申请。也就是说这套代码上线以来**从未真正跑过**，
 * 而它的三条不变量当时只写在注释里（注释不是断言）。
 *
 * ## 三条不变量（每条都单独钉）
 *
 * 1. **解冻额 === 申请冻结额**，且解冻前校验 `frozen >= X`（不足 → `40015`，不复用 `40002`）
 * 2. **`total_out` 的增量是「申请金额」而非「实付金额」**
 *    （否则 `total_in − total_out` 与 `balance + frozen` 之间永久留下等于代扣税额的缺口）
 * 3. **驳回 / 失败完全复原**：`balance +X / frozen −X`，`total_in` / `total_out` 都不动
 *
 * 另加一条恒等式断言 `total_in − total_out === balance + frozen`：
 * 它不属于上面三条中的任何一条，却能一次抓住三条里任意一条被破坏。
 */
import { ErrorCode } from '../../src/common/constants/error-code';
import { BizException } from '../../src/common/exceptions/biz.exception';
import { Balance } from '../../src/database/entities/finance.entity';
import { Withdraw } from '../../src/database/entities/withdraw.entity';
import { WithdrawAdminService } from '../../src/modules/finance/withdraw-admin.service';

interface Bal {
  id: number;
  userId: number;
  balance: string;
  frozen: string;
  totalIn: string;
  totalOut: string;
  version: number;
}

interface Row {
  id: number;
  withdrawNo: string;
  leaderId: number;
  userId: number;
  amount: string;
  status: string;
  payoutChannel: string;
  payoutBatchNo: string | null;
  taxWithheldAmount: string;
  actualAmount: string;
  receiveType: string;
  receiveAccount: string;
  receiveName: string;
  auditAt: Date | null;
  auditorId: number | null;
  auditRemark: string | null;
  failReason: string | null;
  paidAt: Date | null;
}

const fen = (v: string | number): number => Math.round(Number(v) * 100);

/**
 * 造一个「能真正跑事务」的最小管理器
 *
 * ⚠️ 它必须**真的改状态**（把 `set()` 的值合并进余额对象），不能只返回 `{affected:1}` ——
 *    后者会让「到账忘了减 frozen」这类缺陷照样全绿，等于没测。
 */
function harness(input: { row: Partial<Row>; bal: Partial<Bal> | null; affected?: number }) {
  const row: Row = {
    id: 1,
    withdrawNo: 'WD2026121000000001',
    leaderId: 7,
    userId: 1118,
    amount: '2.06',
    status: 'pending',
    payoutChannel: 'FLEX_MANUAL',
    payoutBatchNo: null,
    taxWithheldAmount: '0.00',
    actualAmount: '2.06',
    receiveType: 'bank',
    receiveAccount: '6222000011111234',
    receiveName: '柯昌学',
    auditAt: null,
    auditorId: null,
    auditRemark: null,
    failReason: null,
    paidAt: null,
    ...input.row,
  };
  const bal: Bal | null = input.bal
    ? {
        id: 9,
        userId: 1118,
        balance: '0.00',
        frozen: '0.00',
        totalIn: '0.00',
        totalOut: '0.00',
        version: 0,
        ...input.bal,
      }
    : null;

  const logs: Array<Record<string, unknown>> = [];
  const notified: Array<Record<string, unknown>> = [];

  const makeQb = () => {
    let entity: unknown;
    let patch: Record<string, unknown> = {};
    const api: Record<string, unknown> = {
      update: (e: unknown) => {
        entity = e;
        return api;
      },
      set: (s: Record<string, unknown>) => {
        patch = s;
        return api;
      },
      where: () => api,
      execute: async () => {
        if (input.affected === 0) return { affected: 0 };
        if (entity === Balance && bal) {
          for (const [k, v] of Object.entries(patch)) {
            if (typeof v === 'function') continue; // `version: () => 'version + 1'`
            (bal as unknown as Record<string, unknown>)[k] = v;
          }
          bal.version += 1;
        }
        if (entity === Withdraw) Object.assign(row, patch);
        return { affected: 1 };
      },
    };
    return api;
  };

  const mgr = {
    createQueryBuilder: () => makeQb(),
    findOne: async (entity: unknown) => (entity === Balance ? bal : null),
    create: (_e: unknown, v: unknown) => v,
    save: async (v: unknown) => {
      logs.push(v as Record<string, unknown>);
      return v;
    },
    update: async (_e: unknown, _w: unknown, patch: Record<string, unknown>) => {
      Object.assign(row, patch);
      return { affected: 1 };
    },
  };

  const svc = new WithdrawAdminService(
    { findOne: async () => (input.row ? row : null), find: async () => [] } as never,
    { find: async () => [] } as never,
    { find: async () => [] } as never,
    { find: async () => [] } as never,
    { find: async () => [] } as never,
    { transaction: async (fn: (m: unknown) => Promise<unknown>) => fn(mgr) } as never,
    {
      notify: async (v: Record<string, unknown>) => {
        notified.push(v);
        return { delivered: true, ok: true };
      },
    } as never,
    // 2026-12-10：第 8 个参数 = 微信商家转账编排（本套件不跑自动通道，给空实现）
    {} as never,
    // 2026-12-15：第 9 个参数 = 免确认收款授权查询（本套件不跑自动到账，给空实现）
    {} as never,
  );

  /** 恒等式：`total_in − total_out === balance + frozen`（三条不变量被破坏时必红） */
  const identityHolds = (): boolean =>
    !!bal && fen(bal.totalIn) - fen(bal.totalOut) === fen(bal.balance) + fen(bal.frozen);

  return { svc, row, bal, logs, notified, identityHolds };
}

/** 冻结着 ¥2.06 的账户（申请阶段之后的典型状态） */
const FROZEN_206: Partial<Bal> = {
  balance: '0.00',
  frozen: '2.06',
  totalIn: '2.06',
  totalOut: '0.00',
};

const BALANCE_LOG = (logs: Array<Record<string, unknown>>) =>
  logs.filter((l) => (l as { direction?: number }).direction !== undefined);

describe('D46a 驳回：原路解冻，total_in / total_out 都不动', () => {
  it('balance +2.06 / frozen −2.06，且写一条 direction=+1 的退回流水', async () => {
    const h = harness({ row: { status: 'pending' }, bal: FROZEN_206 });
    const res = (await h.svc.reject(1, { reason: '账号与实名不一致' } as never, 1, 'admin')) as {
      balanceFen: number;
      frozenFen: number;
    };

    expect(h.bal!.balance).toBe('2.06');
    expect(h.bal!.frozen).toBe('0.00');
    expect(h.bal!.totalIn).toBe('2.06');
    expect(h.bal!.totalOut).toBe('0.00');
    expect(h.identityHolds()).toBe(true);

    expect(res.balanceFen).toBe(206);
    expect(res.frozenFen).toBe(0);

    const l = BALANCE_LOG(h.logs);
    expect(l).toHaveLength(1);
    expect(l[0].direction).toBe(1);
    expect(l[0].type).toBe('withdraw_refund');
    expect(l[0].balanceAfter).toBe('2.06');
    expect(h.row.status).toBe('rejected');
  });

  it('驳回理由进 audit_remark（事后唯一能回答「为什么打回来」的地方）', async () => {
    const h = harness({ row: { status: 'pending' }, bal: FROZEN_206 });
    await h.svc.reject(1, { reason: '收款人与团长实名不符' } as never, 1, 'admin');
    expect(h.row.auditRemark).toBe('收款人与团长实名不符');
  });
});

describe('D46b 到账：frozen −X / total_out +X，可用余额不变，且不写流水', () => {
  it('按申请金额（不是实付）计入 total_out', async () => {
    const h = harness({ row: { status: 'approved' }, bal: FROZEN_206 });
    const res = (await h.svc.markPaid(1, {} as never, 1, 'admin')) as {
      taxWithheldFen: number;
      actualFen: number;
      taxSource: string;
    };

    expect(h.bal!.balance).toBe('0.00'); // 钱在申请时已扣走
    expect(h.bal!.frozen).toBe('0.00');
    expect(h.bal!.totalOut).toBe('2.06'); // ⭐ 申请额，不是实付
    expect(h.bal!.totalIn).toBe('2.06');
    expect(h.identityHolds()).toBe(true);

    // 两栏都不填 → 系统假设「无代扣」，且这个假设必须可见
    expect(res.taxSource).toBe('assumed_zero');
    expect(res.taxWithheldFen).toBe(0);
    expect(res.actualFen).toBe(206);
    expect(h.row.status).toBe('success');
  });

  it('代扣个税不改变 total_out 口径（否则账面永久缺一个税额）', async () => {
    const h = harness({ row: { status: 'approved' }, bal: FROZEN_206 });
    await h.svc.markPaid(1, { taxWithheldFen: 6, actualFen: 200 } as never, 1, 'admin');

    expect(h.bal!.totalOut).toBe('2.06');
    expect(h.identityHolds()).toBe(true);
    expect(h.row.taxWithheldAmount).toBe('0.06');
    expect(h.row.actualAmount).toBe('2.00');
  });

  it('到账不写 ab_balance_log（可用余额没变，写了才是错账）', async () => {
    const h = harness({ row: { status: 'approved' }, bal: FROZEN_206 });
    await h.svc.markPaid(1, {} as never, 1, 'admin');
    expect(BALANCE_LOG(h.logs)).toHaveLength(0);
  });

  it('⭐ 回执备注必须落库（页面让运营填「平台回执流水号」）', async () => {
    const h = harness({ row: { status: 'approved' }, bal: FROZEN_206 });
    await h.svc.markPaid(1, { remark: '回执 PL20261210-0042' } as never, 1, 'admin');
    expect(h.row.auditRemark ?? '').toContain('PL20261210-0042');
  });

  it('代扣与实付不自洽 → 10001（不允许两处各记一套）', async () => {
    const h = harness({ row: { status: 'approved' }, bal: FROZEN_206 });
    await expect(
      h.svc.markPaid(1, { taxWithheldFen: 6, actualFen: 100 } as never, 1, 'admin'),
    ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID });
    expect(h.bal!.frozen).toBe('2.06'); // 校验失败不得动钱
  });

  it('代扣大于申请额 → 10001（实付变负数）', async () => {
    const h = harness({ row: { status: 'approved' }, bal: FROZEN_206 });
    await expect(
      h.svc.markPaid(1, { taxWithheldFen: 300 } as never, 1, 'admin'),
    ).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID });
    expect(h.bal!.frozen).toBe('2.06');
  });
});

describe('D46c 打款失败：与驳回同一解冻口径，但状态与文案必须可区分', () => {
  it('balance +X / frozen −X，写 withdraw_refund 流水', async () => {
    const h = harness({ row: { status: 'approved' }, bal: FROZEN_206 });
    await h.svc.markFailed(1, { failReason: '平台回执：户名不符' } as never, 1);

    expect(h.bal!.balance).toBe('2.06');
    expect(h.bal!.frozen).toBe('0.00');
    expect(h.bal!.totalOut).toBe('0.00');
    expect(h.identityHolds()).toBe(true);
    expect(h.row.status).toBe('failed');
    expect(h.row.failReason).toBe('平台回执：户名不符');
  });
});

describe('fail-closed：冻结额不足 / 无账户一律 40015（账实不符信号）', () => {
  it('冻结额 < 申请额 → 40015，且一分钱都不动', async () => {
    const h = harness({
      row: { status: 'approved' },
      bal: { balance: '0.00', frozen: '1.00', totalIn: '1.00', totalOut: '0.00' },
    });
    await expect(h.svc.markPaid(1, {} as never, 1, 'admin')).rejects.toBeInstanceOf(BizException);
    await expect(h.svc.markPaid(1, {} as never, 1, 'admin')).rejects.toMatchObject({
      code: ErrorCode.BALANCE_FROZEN_NOT_ENOUGH,
    });
    expect(h.bal!.frozen).toBe('1.00');
    expect(h.row.status).toBe('approved');
  });

  it('用户没有余额账户 → 40015（不复用 40002「钱不够花」）', async () => {
    const h = harness({ row: { status: 'pending' }, bal: null });
    await expect(
      h.svc.reject(1, { reason: '测试无账户' } as never, 1, 'admin'),
    ).rejects.toMatchObject({ code: ErrorCode.BALANCE_FROZEN_NOT_ENOUGH });
  });
});

describe('状态机守卫：误点不能再动一次钱', () => {
  it('已到账的单不能再「批准」→ 40017', async () => {
    const h = harness({ row: { status: 'success' }, bal: FROZEN_206 });
    await expect(h.svc.approve(1, {} as never, 1, 'admin')).rejects.toMatchObject({
      code: ErrorCode.WITHDRAW_STATUS_ILLEGAL,
    });
  });

  it('待审批的单不能直接「到账登记」→ 40017', async () => {
    const h = harness({ row: { status: 'pending' }, bal: FROZEN_206 });
    await expect(h.svc.markPaid(1, {} as never, 1, 'admin')).rejects.toMatchObject({
      code: ErrorCode.WITHDRAW_STATUS_ILLEGAL,
    });
  });

  it('批准只登记批次，不动任何金额', async () => {
    const h = harness({ row: { status: 'pending' }, bal: FROZEN_206 });
    const res = (await h.svc.approve(1, {}, 1, 'admin')) as {
      moneyMoved: boolean;
      payoutBatchNo: string;
    };
    expect(res.moneyMoved).toBe(false);
    expect(res.payoutBatchNo).toMatch(/^PB\d{8}$/);
    expect(h.bal!.balance).toBe('0.00');
    expect(h.bal!.frozen).toBe('2.06');
    expect(h.bal!.version).toBe(0); // 没碰余额行
    expect(h.identityHolds()).toBe(true);
  });
});

describe('终态通知：幂等键带状态（重复点不会让团长收到两条）', () => {
  it('驳回 / 到账 / 失败三条通知的 dedupeKey 各不相同', async () => {
    const seq: Array<Record<string, unknown>> = [];
    for (const status of ['pending', 'approved', 'approved'] as const) {
      const h = harness({ row: { status }, bal: FROZEN_206 });
      if (status === 'pending') await h.svc.reject(1, { reason: '理由充足' } as never, 1, 'a');
      else if (seq.length === 1) await h.svc.markPaid(1, {} as never, 1, 'a');
      else await h.svc.markFailed(1, { failReason: '户名不符' } as never, 1);
      seq.push(...h.notified);
    }
    const keys = seq.map((n) => String(n.dedupeKey));
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((k) => k.startsWith('withdraw:1:'))).toBe(true);
  });
});

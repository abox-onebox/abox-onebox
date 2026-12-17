/**
 * 提现转账自动查单补齐（P0-1 · 2026-12-17）
 *
 * 锁住三件事：
 *   1. 只扫「PAYING + 微信转账通道 + 超过 minAgeMinutes 未动」的提现单
 *      （新单不碰，避免与 initiateTransfer 的同步收口抢跑）；
 *   2. 逐笔按查单结果归类：SUCCESS → paid / FAIL|CANCELLED → failed /
 *      过程态 → pending / found=false → missing（保持状态不重发）；
 *   3. 单笔异常只记 errors 不中断整批；整条路径**绝不调用发起转账**。
 */
import { PayoutChannel, WithdrawStatus } from '@abox/shared-types';

import { WithdrawAdminService } from '../../src/modules/finance/withdraw-admin.service';

function makeService(rows: Array<{ id: number; withdrawNo: string }>) {
  const withdrawRepo = {
    find: jest.fn(async () => rows),
    findOne: jest.fn(async () => null),
  };
  const payout = {
    submit: jest.fn(),
    submitByAuthorization: jest.fn(),
    query: jest.fn(),
  };
  const svc = new WithdrawAdminService(
    withdrawRepo as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    payout as never,
    {} as never,
  );
  return { svc, withdrawRepo, payout };
}

describe('reconcilePayingTransfers · 自动查单补齐「打款中」提现单', () => {
  it('只扫 PAYING + WECHAT_TRANSFER + 超龄单，逐笔按查单结果归类', async () => {
    const rows = [1, 2, 3, 4, 5].map((id) => ({ id, withdrawNo: `WD${id}` }));
    const { svc, withdrawRepo, payout } = makeService(rows);
    const spy = jest.spyOn(svc, 'queryTransfer').mockImplementation(async (id: number) => {
      if (id === 1) return { found: true, state: 'SUCCESS' } as never;
      if (id === 2) return { found: true, state: 'FAIL' } as never;
      if (id === 3) return { found: true, state: 'CANCELLED' } as never;
      if (id === 4) return { found: false, state: 'UNKNOWN' } as never;
      return { found: true, state: 'TRANSFERING' } as never;
    });

    const out = await svc.reconcilePayingTransfers();

    expect(out).toEqual({ scanned: 5, paid: 1, failed: 2, pending: 1, missing: 1, errors: 0 });
    expect(spy).toHaveBeenCalledTimes(5);

    const opt = (withdrawRepo.find.mock.calls[0] as unknown[])[0] as {
      where: { status: string; payoutChannel: string; updatedAt: { type?: string } };
      order: { id: string };
      take: number;
    };
    expect(opt.where.status).toBe(WithdrawStatus.PAYING);
    expect(opt.where.payoutChannel).toBe(PayoutChannel.WECHAT_TRANSFER);
    // 只查「超过 5 分钟没动」的单（避免与发起时的同步收口抢跑）
    expect(opt.where.updatedAt.type).toBe('lessThanOrEqual');
    expect(opt.order.id).toBe('ASC');
    expect(opt.take).toBe(100);
    // 只查单，绝不重发转账
    expect(payout.submit).not.toHaveBeenCalled();
    expect(payout.submitByAuthorization).not.toHaveBeenCalled();
  });

  it('单笔查单抛错不中断整批：errors 计数并继续后面的单', async () => {
    const rows = [
      { id: 1, withdrawNo: 'WD1' },
      { id: 2, withdrawNo: 'WD2' },
    ];
    const { svc } = makeService(rows);
    jest.spyOn(svc, 'queryTransfer').mockImplementation(async (id: number) => {
      if (id === 1) throw new Error('微信超时');
      return { found: true, state: 'SUCCESS' } as never;
    });

    const out = await svc.reconcilePayingTransfers();

    expect(out).toEqual({ scanned: 2, paid: 1, failed: 0, pending: 0, missing: 0, errors: 1 });
  });

  it('queryTransfer：微信 SUCCESS → 走 markPaid 收口（与后台「查结果」同一执行口）', async () => {
    const row = { id: 4, withdrawNo: 'WD2026121640379701', status: WithdrawStatus.PAYING };
    const withdrawRepo = {
      find: jest.fn(async () => []),
      findOne: jest.fn(async () => row),
    };
    const payout = {
      submit: jest.fn(),
      submitByAuthorization: jest.fn(),
      query: jest.fn(async () => ({ found: true, state: 'SUCCESS', billNo: 'B1' })),
    };
    const svc = new WithdrawAdminService(
      withdrawRepo as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      payout as never,
      {} as never,
    );
    const markPaid = jest.spyOn(svc, 'markPaid').mockResolvedValue({} as never);

    const res = await svc.queryTransfer(4);

    expect(res.found).toBe(true);
    expect(res.state).toBe('SUCCESS');
    expect(markPaid).toHaveBeenCalledTimes(1);
    expect(markPaid).toHaveBeenCalledWith(4, { payoutBatchNo: 'B1' }, 0, '微信转账查单补收口');
  });
});

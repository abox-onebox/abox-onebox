/**
 * 提现「发起转账」两条分支（2026-12-15）
 *
 * ## 为什么必须补这一套
 *
 * `withdraw-lifecycle.spec.ts` 里第 8 / 9 个构造参数（`payout` / `payoutAuth`）
 * 都是 `{} as never` 空实现 —— 也就是说：
 *   「团长开了自动到账授权时，发起转账到底有没有真的走 `submitByAuthorization`」
 *   这一条**直接决定资金走哪条路的判据，一直没有任何断言钉住**。
 * 授权服务自己的 20 条单测再全，也挡不住 `initiateTransfer` 里把
 * `authorizationId` 判反、或把 openid 一起塞进授权转账入参这类改错。
 *
 * ## 两条分支的硬契约
 *
 * 1. **授权生效**（`effectiveAuthorizationId()` 返回非空）：
 *    只调 `submitByAuthorization`，**入参绝不带 openid**（收款人由授权单决定，
 *    多传 openid 微信直接 PARAM_ERROR）；不返回 `packageInfo`（用户不用点收款）；
 *    `autoCollect=true` 供运营识别。
 * 2. **授权未生效 / 没开**：照旧 `submit`（确认模式），必须带团长 openid + 实名，
 *    返回 `packageInfo` 让端上拉起收款页；`autoCollect=false`。
 * 3. 两条路共用同一张单号（`outBillNo === withdrawNo`）——幂等键不变。
 * 4. 微信明确 `FAIL`：抛错且**不动单据状态**（钱可能已受理，不能替微信下结论）。
 * 5. 非 `approved / paying` 的单：状态机先拦住，通道一次都不调。
 */
import { PayoutChannel, WithdrawStatus } from '@abox/shared-types';

import { ErrorCode } from '../../src/common/constants/error-code';
import { BizException } from '../../src/common/exceptions/biz.exception';
import { WithdrawAdminService } from '../../src/modules/finance/withdraw-admin.service';

interface Row {
  id: number;
  withdrawNo: string;
  leaderId: number;
  amount: string;
  status: string;
  payoutChannel: string;
  payoutBatchNo: string | null;
  packageInfo: string | null;
}

interface TransferResultLike {
  state: string;
  billNo?: string;
  packageInfo?: string;
  raw?: unknown;
}

function harness(input: {
  status?: string;
  amount?: string;
  effectiveAuth?: string | null;
  openid?: string | null;
  realName?: string;
  result?: TransferResultLike;
}) {
  const row: Row = {
    id: 21,
    withdrawNo: 'WD2026121500000021',
    leaderId: 7,
    amount: input.amount ?? '100.00',
    status: input.status ?? WithdrawStatus.APPROVED,
    payoutChannel: 'FLEX_MANUAL',
    payoutBatchNo: null,
    packageInfo: null,
  };

  const patches: Array<Record<string, unknown>> = [];
  const authQueries: number[] = [];
  const authTransferCalls: Array<Record<string, unknown>> = [];
  const confirmTransferCalls: Array<Record<string, unknown>> = [];

  const result: TransferResultLike = input.result ?? {
    state: 'TRANSFERING',
    billNo: 'B100',
    raw: { ok: true },
  };

  const svc = new WithdrawAdminService(
    // withdrawRepo
    {
      findOne: async () => row,
      update: async (_criteria: unknown, patch: Record<string, unknown>) => {
        patches.push(patch);
        Object.assign(row, patch);
        return { affected: 1 };
      },
    } as never,
    {} as never, // balanceRepo（本分支不碰余额）
    {} as never, // commissionRepo
    // leaderRepo
    {
      findOne: async () => ({
        id: 7,
        userId: 100,
        realName: input.realName ?? '张三',
      }),
    } as never,
    // userRepo
    {
      findOne: async () => ({
        id: 100,
        openid: input.openid === undefined ? 'o_leader_openid' : input.openid,
      }),
    } as never,
    {} as never, // dataSource（本分支不开事务）
    {} as never, // message（状态变化才通知，这里停在 paying）
    // payout
    {
      submitByAuthorization: async (args: Record<string, unknown>) => {
        authTransferCalls.push(args);
        return result;
      },
      submit: async (args: Record<string, unknown>) => {
        confirmTransferCalls.push(args);
        return result;
      },
    } as never,
    // payoutAuth
    {
      effectiveAuthorizationId: async (leaderId: number) => {
        authQueries.push(leaderId);
        return input.effectiveAuth ?? null;
      },
    } as never,
  );

  return { svc, row, patches, authQueries, authTransferCalls, confirmTransferCalls };
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

async function expectBizError(p: Promise<unknown>, code: ErrorCode): Promise<BizException> {
  let caught: unknown;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(BizException);
  expect((caught as BizException).code).toBe(code);
  return caught as BizException;
}

describe('initiateTransfer · 授权生效（免确认自动到账）', () => {
  it('只走 submitByAuthorization，入参绝不带 openid，单号仍是提现单号', async () => {
    const h = harness({ effectiveAuth: 'AUTH20261215000001' });
    const res = (await h.svc.initiateTransfer(21, 'admin')) as Record<string, unknown>;

    expect(h.authQueries).toEqual([7]);
    expect(h.confirmTransferCalls).toHaveLength(0);
    expect(h.authTransferCalls).toHaveLength(1);

    const args = h.authTransferCalls[0];
    expect(args.outBillNo).toBe(h.row.withdrawNo);
    expect(args.amountFen).toBe(10000);
    expect(args.authorizationId).toBe('AUTH20261215000001');
    expect(hasOwn(args, 'openid')).toBe(false);
    expect(hasOwn(args, 'userName')).toBe(false);

    expect(res.autoCollect).toBe(true);
    expect(res.packageInfo).toBeNull();
    expect(res.status).toBe(WithdrawStatus.PAYING);
    expect(res.payoutChannel).toBe(PayoutChannel.WECHAT_TRANSFER);
  });

  it('落库：paying + 真实通道 + 账单号，packageInfo 为空（语义上没有「点收款」这步）', async () => {
    const h = harness({ effectiveAuth: 'AUTH20261215000002' });
    await h.svc.initiateTransfer(21, 'admin');

    expect(h.patches).toHaveLength(1);
    expect(h.patches[0].status).toBe(WithdrawStatus.PAYING);
    expect(h.patches[0].payoutChannel).toBe(PayoutChannel.WECHAT_TRANSFER);
    expect(h.patches[0].payoutBatchNo).toBe('B100');
    expect(h.patches[0].packageInfo).toBeNull();
  });
});

describe('initiateTransfer · 授权未生效（确认模式回落）', () => {
  it('走 submit，带团长 openid + 实名，不带 authorizationId', async () => {
    const h = harness({
      effectiveAuth: null,
      openid: 'o_leader_openid',
      realName: '李团长',
      result: { state: 'WAIT_USER_CONFIRM', billNo: 'B200', packageInfo: 'PKG-200' },
    });
    const res = (await h.svc.initiateTransfer(21, 'admin')) as Record<string, unknown>;

    expect(h.authQueries).toEqual([7]);
    expect(h.authTransferCalls).toHaveLength(0);
    expect(h.confirmTransferCalls).toHaveLength(1);

    const args = h.confirmTransferCalls[0];
    expect(args.outBillNo).toBe(h.row.withdrawNo);
    expect(args.amountFen).toBe(10000);
    expect(args.openid).toBe('o_leader_openid');
    expect(args.userName).toBe('李团长');
    expect(hasOwn(args, 'authorizationId')).toBe(false);

    expect(res.autoCollect).toBe(false);
    expect(res.packageInfo).toBe('PKG-200');
    expect(res.status).toBe(WithdrawStatus.PAYING);
  });

  it('packageInfo 必须落库（只在发起响应出现一次，丢了团长就无处领钱）', async () => {
    const h = harness({
      effectiveAuth: null,
      result: { state: 'WAIT_USER_CONFIRM', billNo: 'B201', packageInfo: 'PKG-201' },
    });
    await h.svc.initiateTransfer(21, 'admin');

    expect(h.patches[0].status).toBe(WithdrawStatus.PAYING);
    expect(h.patches[0].packageInfo).toBe('PKG-201');
  });
});

describe('initiateTransfer · 失败与非法状态', () => {
  it('微信明确 FAIL → 抛 PAY_CREATE_FAILED，且一次都不改单据', async () => {
    const h = harness({
      effectiveAuth: 'AUTH20261215000003',
      result: {
        state: 'FAIL',
        billNo: 'B300',
        raw: { state: 'FAIL', fail_reason: 'PAYEE_ACCOUNT_ABNORMAL' },
      },
    });

    await expectBizError(h.svc.initiateTransfer(21, 'admin'), ErrorCode.PAY_CREATE_FAILED);
    expect(h.patches).toHaveLength(0);
    expect(h.row.status).toBe(WithdrawStatus.APPROVED);
  });

  it('已到账的单再点发起转账 → 状态机拦下，通道一次都不调', async () => {
    const h = harness({ status: WithdrawStatus.SUCCESS, effectiveAuth: 'AUTH20261215000004' });

    await expectBizError(h.svc.initiateTransfer(21, 'admin'), ErrorCode.WITHDRAW_STATUS_ILLEGAL);
    expect(h.authQueries).toHaveLength(0);
    expect(h.authTransferCalls).toHaveLength(0);
    expect(h.confirmTransferCalls).toHaveLength(0);
    expect(h.patches).toHaveLength(0);
  });
});

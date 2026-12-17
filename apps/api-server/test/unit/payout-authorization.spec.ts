import { ErrorCode } from '../../src/common/constants/error-code';
import { BizException } from '../../src/common/exceptions/biz.exception';
import { PayoutAuthorizationService } from '../../src/modules/finance/payout-authorization.service';
import { buildAuthorizedTransferBody } from '../../src/providers/wx-transfer/real-wx-transfer.provider';
import { sanitizeUserDisplayName } from '../../src/providers/wx-transfer/wx-transfer.provider';

/**
 * 免确认收款授权（自动到账）守卫测试（2026-12-15）
 *
 * 这是**资金功能**：出款前问它要 `authorization_id`，拿到就走 `transfer-bills/transfer`
 * （钱直接进零钱，用户不用点）。所以这几条必须钉死：
 *   1. 非生效态绝不能返回 `authorization_id`（否则出款会拿一个无效单号去调微信）
 *   2. 回调验签失败必须抛错（不能当成"验签没过也认"）
 *   3. 已生效不重复申请（微信同场景限 5 个待确认+已生效单）
 *   4. 授权失败/未开通只能降级，不能把提现链路带崩
 *   5. 自动转账 body **绝不带 openid**（多传会 PARAM_ERROR，且报错不说是多了字段）
 */

type Row = Record<string, unknown> | null;

function build(opts: { row?: Row; openid?: string | null; ready?: boolean } = {}) {
  const state: {
    row: Row;
    updated: Array<{ where: unknown; patch: Record<string, unknown> }>;
    inserted: Array<Record<string, unknown>>;
  } = { row: opts.row ?? null, updated: [], inserted: [] };

  const repo = {
    findOne: async () => state.row,
    update: async (where: unknown, patch: Record<string, unknown>) => {
      state.updated.push({ where, patch });
      if (state.row) Object.assign(state.row, patch);
      return { affected: 1 };
    },
    insert: async (v: Record<string, unknown>) => {
      state.inserted.push(v);
      state.row = { id: 1, ...v };
    },
  };
  const leaderRepo = { find: async () => [] };
  const userRepo = {
    findOne: async () => (opts.openid === null ? null : { id: 1, openid: opts.openid ?? 'o-1' }),
  };
  const payout = {
    isReady: opts.ready ?? true,
    authorize: jest.fn(async () => ({
      state: 'WAIT_USER_CONFIRM' as const,
      packageInfo: 'PKG-ABC',
    })),
    parseAuthorizationNotify: jest.fn(),
    revokeAuthorization: jest.fn(async () => undefined),
    queryAuthorization: jest.fn(async () => ({ found: false, state: 'UNKNOWN' })),
  };
  const config = {
    get: (k: string) => {
      if (k === 'wechat.pay.transfer.authNotifyUrl')
        return 'https://api.xunlizhinian.cn/api/v1/pay/authorization-notify';
      if (k === 'wechat.pay.transfer.sceneId') return '1000';
      if (k === 'wechat.pay.mchId') return 'mch-1';
      if (k === 'wechat.mini.appId') return 'wx-1';
      return undefined;
    },
  };

  const svc = new PayoutAuthorizationService(
    repo as never,
    leaderRepo as never,
    userRepo as never,
    payout as never,
    config as never,
  );
  return { svc, state, payout };
}

const leader = { id: 7, userId: 21, realName: '李团长' } as never;

describe('PayoutAuthorizationService · 状态查询', () => {
  it('未申请：state=NONE，authorized=false，available 随通道', async () => {
    const { svc } = build({ ready: true });
    const v = await svc.status(7);
    expect(v.state).toBe('NONE');
    expect(v.authorized).toBe(false);
    expect(v.hasAuthorizationId).toBe(false);
    expect(v.available).toBe(true);
  });

  it('通道未开通：available=false 且 note 给出降级提示（不抛错）', async () => {
    const { svc } = build({ ready: false });
    const v = await svc.status(7);
    expect(v.available).toBe(false);
    expect(v.note).toContain('未开通');
  });

  it('状态里只回 hasAuthorizationId 布尔值，不回凭据原值', async () => {
    const { svc } = build({
      row: { id: 1, leaderId: 7, state: 'TAKING_EFFECT', authorizationId: 'AUTH-SECRET' },
    });
    const v = await svc.status(7);
    expect(v.hasAuthorizationId).toBe(true);
    expect(JSON.stringify(v)).not.toContain('AUTH-SECRET');
  });
});

describe('PayoutAuthorizationService · apply 防重复与降级', () => {
  it('已生效 + 有 authorizationId：直接返回已授权，不调微信', async () => {
    const { svc, payout } = build({
      row: { id: 1, leaderId: 7, state: 'TAKING_EFFECT', authorizationId: 'AUTH-1' },
    });
    const v = await svc.apply(leader);
    expect(v.authorized).toBe(true);
    expect(v.state).toBe('TAKING_EFFECT');
    expect(payout.authorize).not.toHaveBeenCalled();
  });

  it('首次申请：落库 WAIT_USER_CONFIRM + packageInfo 原样回给端上', async () => {
    const { svc, state } = build();
    const v = await svc.apply(leader);
    expect(v.state).toBe('WAIT_USER_CONFIRM');
    expect(v.packageInfo).toBe('PKG-ABC');
    expect(state.inserted).toHaveLength(1);
    expect(state.inserted[0]).toMatchObject({
      leaderId: 7,
      userId: 21,
      openid: 'o-1',
      state: 'WAIT_USER_CONFIRM',
      packageInfo: 'PKG-ABC',
    });
  });

  it('已有行（曾在待确认）：走 update 而不是 insert（一团长唯一行）', async () => {
    const { svc, state } = build({
      row: { id: 9, leaderId: 7, state: 'WAIT_USER_CONFIRM', outAuthorizationNo: 'PA-old' },
    });
    await svc.apply(leader);
    expect(state.inserted).toHaveLength(0);
    expect(state.updated).toHaveLength(1);
    expect(state.updated[0].patch.state).toBe('WAIT_USER_CONFIRM');
  });

  it('待确认且 24h 内已有 packageInfo：复用原授权单，不再调微信（防撞 5 单上限）', async () => {
    const { svc, payout, state } = build({
      row: {
        id: 9,
        leaderId: 7,
        state: 'WAIT_USER_CONFIRM',
        outAuthorizationNo: 'PA-old',
        packageInfo: 'PKG-OLD',
        updatedAt: new Date(Date.now() - 3600_000),
      },
    });
    const v = await svc.apply(leader);
    expect(payout.authorize).not.toHaveBeenCalled();
    expect(v.state).toBe('WAIT_USER_CONFIRM');
    expect(v.authorized).toBe(false);
    expect(v.packageInfo).toBe('PKG-OLD');
    expect(v.mchId).toBe('mch-1');
    expect(v.appId).toBe('wx-1');
    expect(state.inserted).toHaveLength(0);
    expect(state.updated).toHaveLength(0);
  });

  it('待确认但已超过 24h：重新申请并换号覆盖（旧 package 已过期）', async () => {
    const { svc, payout, state } = build({
      row: {
        id: 9,
        leaderId: 7,
        state: 'WAIT_USER_CONFIRM',
        outAuthorizationNo: 'PA-old',
        packageInfo: 'PKG-OLD',
        updatedAt: new Date(Date.now() - 25 * 3600_000),
      },
    });
    const v = await svc.apply(leader);
    expect(payout.authorize).toHaveBeenCalledTimes(1);
    expect(v.packageInfo).toBe('PKG-ABC');
    expect(state.updated).toHaveLength(1);
    expect(state.updated[0].patch.outAuthorizationNo).not.toBe('PA-old');
  });

  it('通道未开通：抛 BizException(PAY_CREATE_FAILED)，不落库', async () => {
    const { svc, state, payout } = build({ ready: false });
    await expect(svc.apply(leader)).rejects.toBeInstanceOf(BizException);
    expect(payout.authorize).not.toHaveBeenCalled();
    expect(state.inserted).toHaveLength(0);
  });

  it('账号没有 openid：抛 PAYOUT_NOT_BOUND，不调微信', async () => {
    const { svc, payout } = build({ openid: null });
    await expect(svc.apply(leader)).rejects.toMatchObject({
      code: ErrorCode.PAYOUT_NOT_BOUND,
    });
    expect(payout.authorize).not.toHaveBeenCalled();
  });
});

describe('PayoutAuthorizationService · handleNotify 回调', () => {
  it('验签失败（parseAuthorizationNotify 抛错）：必须向上抛，不吞', async () => {
    const { svc, state, payout } = build({
      row: { id: 1, leaderId: 7, state: 'WAIT_USER_CONFIRM', outAuthorizationNo: 'PA-1' },
    });
    payout.parseAuthorizationNotify.mockRejectedValue(new Error('验签失败'));
    await expect(svc.handleNotify({}, 'raw')).rejects.toThrow('验签失败');
    expect(state.updated).toHaveLength(0);
  });

  it('生效回调：写 TAKING_EFFECT + authorizationId + authorizedAt', async () => {
    const { svc, state, payout } = build({
      row: { id: 1, leaderId: 7, state: 'WAIT_USER_CONFIRM', outAuthorizationNo: 'PA-1' },
    });
    payout.parseAuthorizationNotify.mockResolvedValue({
      outAuthorizationNo: 'PA-1',
      authorizationId: 'AUTH-9',
      state: 'TAKING_EFFECT',
      effective: true,
    });
    const r = await svc.handleNotify({}, 'raw');
    expect(r).toEqual({ code: 'SUCCESS', message: '成功' });
    expect(state.updated[0].patch).toMatchObject({
      state: 'TAKING_EFFECT',
      authorizationId: 'AUTH-9',
    });
    expect(state.updated[0].patch.authorizedAt).toBeInstanceOf(Date);
  });

  it('找不到授权单：仍回 SUCCESS（避免微信无限重试），但不改库', async () => {
    const { svc, state, payout } = build({ row: null });
    payout.parseAuthorizationNotify.mockResolvedValue({
      outAuthorizationNo: 'PA-GHOST',
      state: 'TAKING_EFFECT',
      effective: true,
    });
    const r = await svc.handleNotify({}, 'raw');
    expect(r.code).toBe('SUCCESS');
    expect(state.updated).toHaveLength(0);
  });

  it('CLOSED 回调：标 CLOSED + revokedAt', async () => {
    const { svc, state, payout } = build({
      row: { id: 1, leaderId: 7, state: 'TAKING_EFFECT', outAuthorizationNo: 'PA-1' },
    });
    payout.parseAuthorizationNotify.mockResolvedValue({
      outAuthorizationNo: 'PA-1',
      state: 'CLOSED',
      effective: false,
    });
    await svc.handleNotify({}, 'raw');
    expect(state.updated[0].patch.state).toBe('CLOSED');
    expect(state.updated[0].patch.revokedAt).toBeInstanceOf(Date);
  });
});

describe('PayoutAuthorizationService · effectiveAuthorizationId 出款取号', () => {
  it('非生效态（待确认）即使有 authorizationId 也返回 null', async () => {
    const { svc } = build({
      row: { id: 1, leaderId: 7, state: 'WAIT_USER_CONFIRM', authorizationId: 'AUTH-1' },
    });
    await expect(svc.effectiveAuthorizationId(7)).resolves.toBeNull();
  });

  it('生效态但 authorizationId 为空 → null（退回确认模式）', async () => {
    const { svc } = build({
      row: { id: 1, leaderId: 7, state: 'TAKING_EFFECT', authorizationId: null },
    });
    await expect(svc.effectiveAuthorizationId(7)).resolves.toBeNull();
  });

  it('生效态 + 有 authorizationId → 返回它', async () => {
    const { svc } = build({
      row: { id: 1, leaderId: 7, state: 'TAKING_EFFECT', authorizationId: 'AUTH-1' },
    });
    await expect(svc.effectiveAuthorizationId(7)).resolves.toBe('AUTH-1');
  });
});

describe('PayoutAuthorizationService · revoke 解除', () => {
  it('生效态解除：调微信解除 + 本地标 CLOSED 且清凭据', async () => {
    const { svc, state, payout } = build({
      row: {
        id: 1,
        leaderId: 7,
        state: 'TAKING_EFFECT',
        outAuthorizationNo: 'PA-1',
        authorizationId: 'AUTH-1',
        packageInfo: 'PKG',
      },
    });
    const v = await svc.revoke(7);
    expect(payout.revokeAuthorization).toHaveBeenCalledWith('PA-1');
    expect(v.state).toBe('CLOSED');
    expect(v.hasAuthorizationId).toBe(false);
    expect(state.updated[0].patch).toMatchObject({
      state: 'CLOSED',
      authorizationId: null,
      packageInfo: null,
    });
  });

  it('微信侧解除失败：本地仍标 CLOSED（更保守的方向），不抛错', async () => {
    const { svc, payout, state } = build({
      row: { id: 1, leaderId: 7, state: 'TAKING_EFFECT', outAuthorizationNo: 'PA-1' },
    });
    payout.revokeAuthorization.mockRejectedValue(new Error('SYSTEM_ERROR'));
    const v = await svc.revoke(7);
    expect(v.state).toBe('CLOSED');
    expect(state.updated[0].patch.state).toBe('CLOSED');
  });
});

describe('buildAuthorizedTransferBody · 自动转账请求体', () => {
  const ctx = {
    appId: 'wx-1',
    sceneId: '1000',
    reportJobType: '返佣',
    reportJobDesc: '团长佣金',
  };

  it('带 authorization_id，且绝不带 openid（多传会 PARAM_ERROR）', () => {
    const body = buildAuthorizedTransferBody(
      {
        outBillNo: 'WD1',
        authorizationId: 'AUTH-9',
        amountFen: 100,
        remark: '佣金',
      },
      ctx,
    );
    expect(body.authorization_id).toBe('AUTH-9');
    expect(body).not.toHaveProperty('openid');
    expect(body.out_bill_no).toBe('WD1');
    expect(body.transfer_amount).toBe(100);
    expect(body.appid).toBe('wx-1');
  });

  it('绝不带 notify_url（2026-12-17 微信 400：该接口不支持传入notify_url参数）', () => {
    const body = buildAuthorizedTransferBody(
      {
        outBillNo: 'WD1',
        authorizationId: 'AUTH-9',
        amountFen: 100,
        remark: '佣金',
      },
      ctx,
    );
    expect('notify_url' in body).toBe(false);
  });
});

describe('sanitizeUserDisplayName · 用户展示名称清洗（2026-12-15 线上 400）', () => {
  it('普通空格被微信判为控制字符：必须剔除（巡礼之年 大路 → 巡礼之年大路）', () => {
    expect(sanitizeUserDisplayName('巡礼之年 大路')).toBe('巡礼之年大路');
  });

  it('无异常的名字原样保留', () => {
    expect(sanitizeUserDisplayName('柯昌学')).toBe('柯昌学');
    expect(sanitizeUserDisplayName('ZhangSan01')).toBe('ZhangSan01');
  });

  it('表情 / 全角空格 / 零宽 / 控制字符 / 标点一律剔除', () => {
    expect(sanitizeUserDisplayName('团长🍱\u3000A\u200B-B\u0000C')).toBe('团长ABC');
  });

  it('只剩非法字符或为空时用兜底名（绝不可空串）', () => {
    expect(sanitizeUserDisplayName('🍱🍱 ', 'ABox团长7')).toBe('ABox团长7');
    expect(sanitizeUserDisplayName(null, 'ABox团长7')).toBe('ABox团长7');
  });

  it('超长截到 32 字符（按码点，不产生半个代理对）', () => {
    const out = sanitizeUserDisplayName('张'.repeat(40));
    expect(Array.from(out)).toHaveLength(32);
  });
});

describe('PayoutAuthorizationService.apply · 展示名称清洗已接线', () => {
  it('团长名含空格：传给通道的是清洗后的值', async () => {
    const { svc, payout } = build();
    await svc.apply({ id: 6, userId: 21, realName: '巡礼之年 大路' } as never);
    expect(payout.authorize).toHaveBeenCalledWith(
      expect.objectContaining({ userDisplayName: '巡礼之年大路' }),
    );
  });

  it('团长名为空或全表情：落到带 id 的兜底名', async () => {
    const { svc, payout } = build();
    await svc.apply({ id: 9, userId: 21, realName: '🍱' } as never);
    expect(payout.authorize).toHaveBeenCalledWith(
      expect.objectContaining({ userDisplayName: 'ABox团长9' }),
    );
  });
});

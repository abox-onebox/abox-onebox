/**
 * 收款账号「存全号 / 出参脱敏」契约（2026-12-09）
 *
 * ## 这批测试防的是什么
 *
 * 修复前，收款账号在**落库那一刻**就被 `maskAccount()` 切成 `6222****1234`，
 * 全仓既没有加解密工具、也没有第二份副本 —— 绑定即永久丢失全号。
 * 而一期出款是「导出清单 → 提交灵活用工平台 → 登记回执」，
 * 清单上没有完整账号就打不出去，表现为**流程全绿、钱交付不了**。
 *
 * 修法的关键不是「去掉 maskAccount」这一行，而是**把脱敏挪到出口**：
 * 库里存全号，所有出参脱敏。所以下面两类断言必须成对存在 ——
 *
 *   · 只测「库里有全号」→ 有人把出参的脱敏删了，测试仍然全绿，全号就泄露到端上；
 *   · 只测「出参是脱敏」→ 有人把落库的脱敏加回来，测试仍然全绿，账号又丢了。
 *
 * 另有一条**幂等陷阱**单独测：`maskAccount` 对已脱敏串再脱一次结果不变。
 * 这正是「把回显的 `****` 当完整账号提交」不会报任何错的原因，
 * 只能靠 `checkPayoutAccount` 里那条 `*` 判据拦住。
 */
import { ErrorCode } from '../../src/common/constants/error-code';
import { BizException } from '../../src/common/exceptions/biz.exception';
import { checkPayoutAccount, maskAccount } from '../../src/common/utils/crypto';
import type { TeamLeader } from '../../src/database/entities/leader.entity';
import { Withdraw } from '../../src/database/entities/withdraw.entity';
import { WithdrawAdminService } from '../../src/modules/finance/withdraw-admin.service';
import { WithdrawService } from '../../src/modules/finance/withdraw.service';
import { TeamLeaderService } from '../../src/modules/team-leader/team-leader.service';

/** 一个合法的银行卡号（带空格，验证清洗） */
const RAW_CARD = '6222 0000 1111 1234';
/** 清洗后的全号 */
const FULL_CARD = '6222000011111234';
/** 出参应当呈现的样子 */
const MASKED_CARD = '6222****1234';

describe('checkPayoutAccount：入参判据', () => {
  it('清洗空白后通过，返回全号', () => {
    expect(checkPayoutAccount(RAW_CARD)).toEqual({ value: FULL_CARD, error: null });
  });

  it('含 * 一律拒绝（拦「把脱敏回显当完整账号提交」）', () => {
    const r = checkPayoutAccount(MASKED_CARD);
    expect(r.error).not.toBeNull();
    expect(r.error).toContain('脱敏');
  });

  it('太短拒绝', () => {
    expect(checkPayoutAccount('622').error).not.toBeNull();
  });

  it('超过列宽 64 拒绝', () => {
    expect(checkPayoutAccount('1'.repeat(65)).error).not.toBeNull();
    // 64 位边界仍应通过（列宽就是 64）
    expect(checkPayoutAccount('1'.repeat(64)).error).toBeNull();
  });
});

describe('maskAccount：幂等性（这是 `*` 判据存在的理由）', () => {
  it('对已脱敏串再脱敏，结果不变', () => {
    expect(maskAccount(MASKED_CARD)).toBe(MASKED_CARD);
    expect(maskAccount(maskAccount(FULL_CARD))).toBe(MASKED_CARD);
  });

  it('null 透传为 null（未绑定不该变成空串）', () => {
    expect(maskAccount(null)).toBeNull();
  });
});

describe('TeamLeaderService.updateProfile：落库全号 / 出参脱敏', () => {
  function build(leader: TeamLeader) {
    const saved: TeamLeader[] = [];
    const leaderRepo = {
      findOne: async () => leader,
      save: async (l: TeamLeader) => {
        saved.push(l);
        return l;
      },
    };
    const svc = new TeamLeaderService(
      leaderRepo as never,
      { findOne: async () => ({ name: '国贸三期 A 座' }) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { accountOf: async () => ({ balanceFen: 0, frozenFen: 0 }) } as never,
      {} as never,
    );
    return { svc, saved };
  }

  const base = { id: 7, userId: 1118, realName: '柯昌学', status: 1, buildingId: 1 } as TeamLeader;

  it('库里存的是全号（不是脱敏值）', async () => {
    const { svc, saved } = build({ ...base, payoutAccount: null } as TeamLeader);
    await svc.updateProfile(1118, { payoutAccount: RAW_CARD } as never);
    expect(saved).toHaveLength(1);
    expect(saved[0].payoutAccount).toBe(FULL_CARD);
    // 反向断言：绝不能把 **** 写进库
    expect(saved[0].payoutAccount).not.toContain('*');
  });

  it('出参是脱敏值（端上拿不到全号）', async () => {
    const { svc } = build({ ...base, payoutAccount: null } as TeamLeader);
    const profile = (await svc.updateProfile(1118, { payoutAccount: RAW_CARD } as never)) as {
      payoutAccount: string | null;
    };
    expect(profile.payoutAccount).toBe(MASKED_CARD);
  });

  it('入参含 * 时抛 10001，且不落库', async () => {
    const { svc, saved } = build({ ...base, payoutAccount: null } as TeamLeader);
    await expect(
      svc.updateProfile(1118, { payoutAccount: MASKED_CARD } as never),
    ).rejects.toBeInstanceOf(BizException);
    expect(saved).toHaveLength(0);
  });

  it('传空串 = 主动解绑，落 null（不经过判据）', async () => {
    const { svc, saved } = build({ ...base, payoutAccount: FULL_CARD } as TeamLeader);
    await svc.updateProfile(1118, { payoutAccount: '' } as never);
    expect(saved[0].payoutAccount).toBeNull();
  });
});

describe('WithdrawService.apply：一律微信零钱（2026-12-10 起）', () => {
  const OPENID = 'oX7Yz5AbCdEfGhIjKlMnOpQrStUv';

  function build(opts: { openid?: string | null } = {}) {
    const saved: unknown[] = [];
    /** 链式查询构造器：聚合查询与 UPDATE 各一套，按实体类型区分 */
    const chain = (kind: 'agg' | 'upd') => {
      const qb: Record<string, unknown> = {};
      if (kind === 'agg') {
        Object.assign(qb, {
          select: () => qb,
          addSelect: () => qb,
          where: () => qb,
          andWhere: () => qb,
          getRawOne: async () => ({ sumYuan: '0', cnt: '0' }),
        });
      } else {
        Object.assign(qb, {
          update: () => qb,
          set: () => qb,
          where: () => qb,
          execute: async () => ({ affected: 1 }),
        });
      }
      return qb;
    };

    const mgr = {
      createQueryBuilder: (entity: unknown) => chain(entity === Withdraw ? 'agg' : 'upd'),
      findOne: async () => ({
        id: 9,
        balance: '5.00',
        frozen: '0.00',
        totalIn: '5.00',
        totalOut: '0.00',
        version: 3,
      }),
      create: (_cls: unknown, v: unknown) => v,
      save: async (v: unknown) => {
        saved.push(v);
        return v;
      },
      update: async () => ({ affected: 1 }),
    };

    const svc = new WithdrawService(
      { transaction: async (fn: (m: unknown) => Promise<unknown>) => fn(mgr) } as never,
      { findAndCount: async () => [[], 0] } as never,
      {} as never,
      {} as never,
      // userRepo：改走零钱后，收款人身份由 openid 决定
      {
        findOne: async () => ({ openid: opts.openid === undefined ? OPENID : opts.openid }),
      } as never,
      {
        minWithdraw: async () => 0,
        withdrawDailyLimit: async () => 2000,
        withdrawDailyCount: async () => 1,
      } as never,
      { get: () => undefined } as never,
    );
    return { svc, saved };
  }

  /**
   * ⚠️ 团长档案里还留着历史银行卡（生产真实存在）——
   *    本组用例证明「档案里有卡」不再影响提现走哪条路。
   */
  const leader = {
    id: 7,
    userId: 1118,
    realName: '柯昌学',
    payoutType: 'bank',
    payoutAccount: FULL_CARD,
    payoutName: '柯昌学',
  } as unknown as TeamLeader;

  /** 从 save 调用里挑出提现单（其余是余额流水） */
  const withdrawOf = (saved: unknown[]): Record<string, unknown> =>
    saved.find((s) => (s as { withdrawNo?: string }).withdrawNo !== undefined) as Record<
      string,
      unknown
    >;

  it('提现单落库：收款方式是微信零钱，账号位存 openid（转账定位键）', async () => {
    const { svc, saved } = build();
    await svc.apply(leader, { amount: 2.06 } as never);
    const row = withdrawOf(saved);
    expect(row.receiveType).toBe('wechat');
    expect(row.receiveAccount).toBe(OPENID);
    // ⛔ 绝不能落银行卡：那张卡打不出去（无代发通道）
    expect(row.receiveAccount).not.toBe(FULL_CARD);
    expect(row.payoutChannel).toBe('WECHAT_TRANSFER');
  });

  it('入参传银行卡也不生效（写死零钱，入参可伪造）', async () => {
    const { svc, saved } = build();
    await svc.apply(leader, { amount: 1, receiveType: 'bank', receiveAccount: FULL_CARD } as never);
    const row = withdrawOf(saved);
    expect(row.receiveType).toBe('wechat');
    expect(row.receiveAccount).toBe(OPENID);
  });

  it('没有 openid → 40007（收不了钱，提单前就拦住）', async () => {
    const { svc } = build({ openid: null });
    await expect(svc.apply(leader, { amount: 1 } as never)).rejects.toMatchObject({
      code: ErrorCode.PAYOUT_NOT_BOUND,
    });
  });

  it('申请出参不暴露 openid（团长只需知道「微信零钱」）', async () => {
    const { svc } = build();
    const res = (await svc.apply(leader, { amount: 2.06 } as never)) as {
      receiveAccount: string;
      receiveType: string;
    };
    expect(res.receiveType).toBe('wechat');
    expect(res.receiveAccount).toBe('');
  });

  it('余额不足仍然是 50004（不让 openid 判据掩盖真正的拒绝原因）', async () => {
    const { svc } = build();
    await expect(svc.apply(leader, { amount: 99 } as never)).rejects.toMatchObject({
      code: ErrorCode.WITHDRAW_BALANCE_NOT_ENOUGH,
    });
  });
});

describe('WithdrawAdminService.decorate：后台出参同样脱敏', () => {
  it('库里全号 → 后台列表下发脱敏值', async () => {
    const svc = new WithdrawAdminService(
      {} as never,
      { find: async () => [] } as never,
      { find: async () => [] } as never,
      { find: async () => [] } as never,
      { find: async () => [] } as never,
      {} as never,
      {} as never,
      {} as never,
      // 2026-12-15：第 9 个参数 = 免确认收款授权查询（本套件不跑自动到账，给空实现）
      {} as never,
    );
    const row = {
      id: 1,
      withdrawNo: 'WD1',
      leaderId: 7,
      userId: 1118,
      amount: '2.06',
      status: 'pending',
      receiveType: 'bank',
      receiveAccount: FULL_CARD,
      receiveName: '柯昌学',
      payoutChannel: 'FLEX_MANUAL',
      taxWithheldAmount: '0.00',
      actualAmount: '2.06',
      createdAt: new Date(),
      auditAt: null,
      auditorId: null,
      paidAt: null,
      payoutBatchNo: null,
      auditRemark: null,
      failReason: null,
    };
    const decorate = (
      svc as unknown as { decorate(rows: unknown[]): Promise<Record<string, unknown>[]> }
    ).decorate.bind(svc);
    const out = await decorate([row]);
    expect(out[0].receiveAccount).toBe(MASKED_CARD);
  });
});

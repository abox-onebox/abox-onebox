import { Logger } from '@nestjs/common';

import { LeaderLevel, LeaderStatus } from '@abox/shared-types';

import { UserStatus } from '../../src/common/constants/user-status';
import { LeaderInviteService } from '../../src/modules/team-leader/invite.service';

/**
 * 转正返券前必须复核「收券人是否可用」（2026-12-04）
 *
 * ## 补的是哪一个口子
 * `markFormal()` 决定返券对象时，两条分支拿到的 `couponToUserId` **一次都没查过
 * `ab_user`**：
 *   · `inviterUserId` 分支 ⇒ 指向一个**已注销（3）/ 已拉黑（2）**的账号，
 *     券落进一个再也登录不了的账号 —— 没人能消费，也没人会来对账；
 *   · CHIEF 分支 ⇒ 同上（团长档案在、用户已注销）。
 * `couponService.grant()` 本身不做用户存在性校验，所以这层必须在这里补。
 *
 * ## 口径边界（**故意**不拦的那一半）
 * 团长**停职不影响**返券：券是给「人」的，停职只摘掉团长身份，他仍是能登录、能消费的
 * 个人用户。故 `inviterLeaderId` 分支**不加在职判断** —— 用例 ③ 钉住这一点，
 * 防止下一个人顺手把「停职」也并进「不可用」里。
 *
 * ## 反向自证
 * 删掉 `if (!payee || Number(payee.status) !== UserStatus.NORMAL)` 整段（只保留 grant）
 * ⇒ **只有 ① 红**（grant 被调用），② ③ 仍绿（它们钉的是「可用用户照常发」与
 * 「停职不影响返券」，与这层校验无关）。
 */

type InviteRow = Record<string, unknown>;

/** 构造服务（构造参数顺序：inviteRepo / userRepo / leaderRepo / couponService） */
function makeService(opts: {
  invite: InviteRow;
  users?: Array<{ id: number; status: number }>;
  leaders?: Array<{ id: number; userId: number; level: string; status?: number }>;
}) {
  const inviteRepo = {
    findOne: jest.fn(async () => opts.invite),
    save: jest.fn(async (row: InviteRow) => row),
    count: jest.fn(async () => 0),
  };

  const userRepo = {
    findOne: jest.fn(
      async (o: { where: { id: number } }) =>
        (opts.users ?? []).find((u) => Number(u.id) === Number(o?.where?.id)) ?? null,
    ),
  };

  const leaderRepo = {
    findOne: jest.fn(
      async (o: { where: { id: number } }) =>
        (opts.leaders ?? []).find((l) => Number(l.id) === Number(o?.where?.id)) ?? null,
    ),
  };

  /** ⚠️ 必须显式声明入参：否则 `mock.calls` 的元组是 `[]`，取 `calls[0][0]` 过不了 tsc */
  const couponService = {
    grant: jest.fn(async (payload: { userId: number; faceValueFen: number }) => ({
      id: 1,
      ...payload,
    })),
  };

  const svc = new LeaderInviteService(
    inviteRepo as never,
    userRepo as never,
    leaderRepo as never,
    couponService as never,
  );

  return { svc, inviteRepo, userRepo, leaderRepo, couponService };
}

describe('markFormal · 返券前复核收券人状态', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    jest.restoreAllMocks();
  });

  it('① 非团长推荐人已注销（status=3）⇒ 不发券 + 留痕；转正本身仍成功', async () => {
    const { svc, couponService, inviteRepo } = makeService({
      invite: { id: 9, inviteeUserId: 2002, inviterUserId: 8888, isFormal: 0 },
      users: [{ id: 8888, status: UserStatus.CANCELED }],
    });

    const ok = await svc.markFormal(2002, LeaderLevel.FORMAL);

    expect(ok).toBe(true); // 转正是事实，返券是 best-effort
    expect(couponService.grant).not.toHaveBeenCalled();
    // 转正标记照常落表（券的事不影响主流程）
    expect(inviteRepo.save).toHaveBeenCalled();
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join(' | ');
    expect(warned).toContain('8888');
    expect(warned).toContain(`status=${UserStatus.CANCELED}`);
  });

  it('② 收券人正常（status=1）⇒ 照常发券（本层不误伤正常路径）', async () => {
    const { svc, couponService } = makeService({
      invite: { id: 10, inviteeUserId: 2002, inviterUserId: 8888, isFormal: 0 },
      users: [{ id: 8888, status: UserStatus.NORMAL }],
    });

    await svc.markFormal(2002, LeaderLevel.FORMAL);

    expect(couponService.grant).toHaveBeenCalledTimes(1);
    expect(couponService.grant.mock.calls[0][0]).toMatchObject({
      userId: 8888,
      faceValueFen: 500,
      obtainedFrom: 'referral',
    });
  });

  it('③ 首席团长**已停职** ⇒ 仍发券（券是给「人」不是给「身份」，停职不没收奖励）', async () => {
    const { svc, couponService } = makeService({
      invite: { id: 11, inviteeUserId: 2002, inviterLeaderId: 5, isFormal: 0 },
      leaders: [{ id: 5, userId: 5001, level: LeaderLevel.CHIEF, status: LeaderStatus.SUSPENDED }],
      users: [{ id: 5001, status: UserStatus.NORMAL }],
    });

    await svc.markFormal(2002, LeaderLevel.FORMAL);

    expect(couponService.grant).toHaveBeenCalledTimes(1);
    expect(couponService.grant.mock.calls[0][0]).toMatchObject({ userId: 5001 });
  });
});

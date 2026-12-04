import { Logger } from '@nestjs/common';

import { LeaderLevel, LeaderStatus } from '@abox/shared-types';

import { LeaderPromotionService } from '../../src/modules/team-leader/promotion.service';

/**
 * 晋级审计的两条在职闸门（2026-12-04）
 *
 * ## 补的是哪一个口子
 * `LeaderPromotionService.audit()` 开头原来写着「已停职者不再参与晋级」，而代码只判
 * **存在性**（`if (!leader) return null;`）—— 注释与实现差一整句。四个调用方里三个
 * 天然安全（`auditAll` 已过滤 `status: ACTIVE`、确认交付传的是刚成交的本人），
 * 唯一危险的是**链式递归** `audit(inviterLeaderId, depth + 1)`：一位已停职的团长
 * 会因「被邀请人转正」被晋级，`commission_rate` 从 8% 改成 12%，而**后台复职
 * （D21 `RESTORE`）明确「等级与费率保持原值」** ⇒ 从此按 12% 计佣。
 *
 * 第二道闸门在邀请人计数 +1 那里：递归拦得住「晋级」，拦不住「这行 +1 已经写进库」——
 * 停职者照样能躺着涨「介绍转正数」。故必须在写之前单独拦一次。
 *
 * ## 反向自证（实测，跑完再改回来）
 * · 删掉 `if (!isLeaderActive(leader.status))` 整段 ⇒ **①② 都红**：
 *   ① 直接因为它（`save` 被调、`level` 被 patch）；② 因为递归 `audit(5)` 不再返回 `null`
 *   ⇒ 停职邀请人被写了一次（`save` 变成 2 次）。这两条红点不同，说明闸门在
 *   「本人审计」与「链式递归」两条路径上都真的生效。
 * · 只把 `if (inviter && isLeaderActive(inviter.status))` 里的在职判据换成
 *   `inviter.status != null`（只判存在、不判状态）⇒ **只有 ② 红**，① 仍绿。
 *   这一条单独证明了「+1」那道闸门不是被 audit 自己的闸门顺带挡住的。
 *
 * ## 为什么桩要把「整条路径」铺通
 * 若桩让 `audit()` 走到一半就抛错，用例会因为**崩了**而红，不是因为判据错 ——
 * 那种红自证不了任何事。故下面的桩（月单 QB / 等级解析 / 费率配置 / 通知）都返回
 * 合法值，让「没闸门时会一路写到 `save()`」这件事真的发生。
 */

type LeaderRow = {
  id: number;
  userId: number;
  status: number;
  level: string;
  commissionRate: string;
  invitedFormalCount: number;
  monthOrders?: number;
};

/**
 * 构造服务（构造参数顺序：dataSource / leaderRepo / inviteService / levelService /
 * bizConfig / message）
 */
function makeService(opts: {
  leaders: LeaderRow[];
  /** `markFormal` 是否翻转（true ⇒ 会继续走「邀请人 +1 + 递归审计」） */
  formalFlip?: boolean;
  inviterLeaderId?: number | null;
}) {
  const leaders = opts.leaders;

  const qb = {
    select: () => qb,
    where: () => qb,
    andWhere: () => qb,
    getRawOne: async () => ({ qty: 0 }),
  };
  const dataSource = { getRepository: () => ({ createQueryBuilder: () => qb }) };

  const leaderRepo = {
    findOne: jest.fn(
      async (o: { where: { id: number } }) =>
        leaders.find((l) => Number(l.id) === Number(o?.where?.id)) ?? null,
    ),
    save: jest.fn(async (row: Record<string, unknown>) => row),
  };

  const inviteService = {
    countFormal: jest.fn(async () => 0),
    markFormal: jest.fn(async () => opts.formalFlip === true),
    findByInvitee: jest.fn(async () =>
      opts.inviterLeaderId ? { inviterLeaderId: opts.inviterLeaderId } : null,
    ),
  };

  /** 目标是见习 ⇒ `isHigher` 恒 false（本文件不测「晋级」，只测「停职者是否被算」） */
  const levelService = {
    resolve: jest.fn(() => LeaderLevel.TRAINEE),
    isHigher: jest.fn(() => false),
  };

  const bizConfig = { commissionRate: jest.fn(async () => 0.08) };
  const message = { notify: jest.fn(async () => ({ ok: true, delivered: true })) };

  const svc = new LeaderPromotionService(
    dataSource as never,
    leaderRepo as never,
    inviteService as never,
    levelService as never,
    bizConfig as never,
    message as never,
  );

  return { svc, leaderRepo, inviteService };
}

const GOLD = {
  id: 7,
  userId: 7001,
  status: LeaderStatus.ACTIVE,
  level: LeaderLevel.GOLD,
  commissionRate: '0.1000',
  invitedFormalCount: 2,
};

describe('audit() · 停职者不进晋级', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    jest.restoreAllMocks();
  });

  it('① 团长已停职 ⇒ 返回 null，且**一个字段都没落表**（level / commissionRate 原样不动）', async () => {
    const suspended = { ...GOLD, status: LeaderStatus.SUSPENDED };
    const { svc, leaderRepo, inviteService } = makeService({ leaders: [suspended] });

    const r = await svc.audit(GOLD.id);

    expect(r).toBeNull();
    // 关键断言：连「指标落表」都不许发生 —— 停职期间的月单/转正数不是他的成绩
    expect(leaderRepo.save).not.toHaveBeenCalled();
    // 晋级判据与邀请人回写也不该被触达
    expect(inviteService.countFormal).not.toHaveBeenCalled();
    expect(inviteService.markFormal).not.toHaveBeenCalled();
    // 档案原样（未被 patch 覆盖）
    expect(suspended.level).toBe(LeaderLevel.GOLD);
    expect(suspended.commissionRate).toBe('0.1000');
  });

  it('② 邀请人已停职 ⇒ invitedFormalCount 不 +1，且递归审计没把邀请人晋级', async () => {
    const invitee = { ...GOLD, id: 7, userId: 7001, invitedFormalCount: 0 };
    const suspendedInviter = {
      id: 5,
      userId: 5001,
      status: LeaderStatus.SUSPENDED,
      level: LeaderLevel.FORMAL,
      commissionRate: '0.0900',
      invitedFormalCount: 2,
    };
    const { svc, leaderRepo } = makeService({
      leaders: [invitee, suspendedInviter],
      formalFlip: true,
      inviterLeaderId: 5,
    });

    const r = await svc.audit(invitee.id);

    // 被邀请人自己那一次落表照旧（它是在职的）
    expect(leaderRepo.save).toHaveBeenCalledTimes(1);
    expect(leaderRepo.save.mock.calls[0][0]).toMatchObject({ id: 7 });

    // 关键断言：邀请人**没有被写**（既没 +1，也没改等级/费率）
    const touchedInviter = leaderRepo.save.mock.calls.some(
      (c) => Number((c[0] as { id?: number }).id) === 5,
    );
    expect(touchedInviter).toBe(false);
    expect(suspendedInviter.invitedFormalCount).toBe(2);

    // 递归 audit 在停职者上返回 null ⇒ 结果里没有 inviterAudit
    expect(r?.inviterAudit).toBeUndefined();

    // 留痕要能回答「谁的转正数没记上」
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join(' | ');
    expect(warned).toContain('inviterLeaderId=5');
    expect(warned).toContain('非在职');
  });
});

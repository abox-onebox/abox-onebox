import { Logger } from '@nestjs/common';
import { LeaderStatus } from '@abox/shared-types';

import { LeaderInviteService } from '../../src/modules/team-leader/invite.service';

/**
 * L17 申请团长 · 推荐人校验（2026-12-04）
 *
 * ## 补的是哪一个口子
 * `TeamLeaderService.apply` 的 `referralCode` 走 `parseReferralCode()` —— 那是**纯解码、
 * 无签名**（`share.service.ts`），末尾还留着「纯数字按团长 id 处理」的联调兼容分支。
 * 于是 `bindOnApply` 此前**没有任何 `leaderRepo.findOne`**，请求体里填任意正整数
 * 就会原样写成 `ab_leader_invite.inviter_leader_id`。
 *
 * 对照：登录路径（`AuthService.bindInvite`）走 `requireActiveByCode()`，码无效 / 团长停职
 * 都会被拦。两条路径写的是同一张表、同一个列，严格度却不一样 —— 本文件钉住「现在一致」。
 *
 * ## 脏数据为什么能长成钱
 * `LeaderInviteService.countFormal()` 按 `inviter_leader_id` 统计「介绍**转正**团长数」，
 * 那是 C2 晋级第二条件。若这个 id 指向**已停职**的团长，之后别人的转正就计进一个
 * 本不该再晋级的人名下 ⇒ 费率 8% → 12%。
 * （注意：这不是「一次请求刷成」的现货漏洞 —— 要等对方档案变正式才计入；
 *  但口径上不该留这个口子。）
 *
 * ## 两条语义各钉一遍
 *   ① 校验不过 ⇒ 该字段落 `NULL`（**不抛错**）：C3 是「申请即生效、无人工审核」，
 *      L17 必须照常成功，丢的只是推荐关系（用例 2 / 3 都断言 `save` 收到了记录）；
 *   ② 已存在的邀请人**不重校验**：邀请人是历史事实（谁 +1 / 谁领券都挂在它上面），
 *      不因对方今天停职而改写（用例 7）。
 *
 * ## 反向自证（两次实测，都是真的跑过再改回来）
 *
 * **第一次 · 整体废掉校验**：把 `verifiedInviter()` 的正文换成
 * `if (inviterLeaderId || inviterUserId) return { inviterLeaderId, inviterUserId };`
 * （即恢复成「入参原样落库」）⇒ ② ③ ⑤ ⑥ ⑦ ⑨ **六条转红**，
 * ① ④ ⑧ 仍绿（它们钉的是「正常落库 / 不传不查 / 历史不改写」，与校验无关 ——
 * 这正是反向自证要区分的：红的那几条才是真钉在校验上的）。
 *
 * **第二次 · 只废掉「在职」判据**：把 `!isLeaderActive(leader.status)` 换成恒假
 * （保留存在性查询）⇒ **只有 ③ 红**，其余 8 条全绿。说明「存在性」与「在职」
 * 是两条独立断言，没有任何一条互相顶替。
 */

type LeaderRow = { id: number; status: number };
type UserRow = { id: number };

/**
 * 构造服务。四个构造参数里本文件只用到前三个：
 * `inviteRepo`（找/存推荐关系）/ `userRepo`（校验 USR 推荐人）/ `leaderRepo`（校验 LDR 推荐人）。
 * `couponService` 只有 `markFormal` 用到，本文件走不到，给个空壳。
 */
function makeService(opts: {
  leaders?: LeaderRow[];
  users?: UserRow[];
  existed?: Record<string, unknown> | null;
}) {
  const leaders = opts.leaders ?? [];
  const users = opts.users ?? [];

  const inviteRepo = {
    findOne: jest.fn(async () => opts.existed ?? null),
    save: jest.fn(async (row: Record<string, unknown>) => ({ id: 1, ...row })),
    count: jest.fn(async () => 0),
  };

  const leaderRepo = {
    findOne: jest.fn(async (opt: { where: { id: number } }) => {
      const hit = leaders.find((l) => Number(l.id) === Number(opt?.where?.id));
      return hit ?? null;
    }),
  };

  const userRepo = {
    findOne: jest.fn(async (opt: { where: { id: number } }) => {
      const hit = users.find((u) => Number(u.id) === Number(opt?.where?.id));
      return hit ?? null;
    }),
  };

  const svc = new LeaderInviteService(
    inviteRepo as never,
    userRepo as never,
    leaderRepo as never,
    {} as never, // couponService：本文件不触达
  );

  return { svc, inviteRepo, leaderRepo, userRepo };
}

const APPLY = { userId: 2002, leaderId: 31, level: 'trainee' as never };

describe('L17 bindOnApply · 推荐人校验', () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    // 留痕是这条修复的一部分（事后能查出「谁的推荐关系被吞了」），顺手钉一下
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('① 邀请人存在且在职 ⇒ inviter_leader_id 正确落库', async () => {
    const { svc, inviteRepo } = makeService({
      leaders: [{ id: 6, status: LeaderStatus.ACTIVE }],
    });

    await svc.bindOnApply(APPLY.userId, APPLY.leaderId, APPLY.level, {
      inviterLeaderId: 6,
      channel: 'link',
    });

    expect(inviteRepo.save).toHaveBeenCalledTimes(1);
    expect(inviteRepo.save.mock.calls[0][0]).toMatchObject({
      inviterLeaderId: 6,
      inviterUserId: null,
      inviteeUserId: 2002,
      inviteeLeaderId: 31,
    });
    // 正常路径不该产生任何「落空」告警
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('② 邀请人不存在 ⇒ 落 null，且**申请本身仍成功**（不抛错、照常落库）', async () => {
    const { svc, inviteRepo } = makeService({ leaders: [] });

    // 不抛错 = L17 不被一个坏码卡死（C3：提交即生效）
    await expect(
      svc.bindOnApply(APPLY.userId, APPLY.leaderId, APPLY.level, {
        inviterLeaderId: 9999,
        channel: 'link',
      }),
    ).resolves.toBeDefined();

    expect(inviteRepo.save).toHaveBeenCalledTimes(1);
    expect(inviteRepo.save.mock.calls[0][0]).toMatchObject({
      inviterLeaderId: null,
      inviteeLeaderId: 31,
      channel: 'link',
    });
    // 要留痕：否则运营永远不知道「这条推荐关系为什么没了」
    expect(String(warnSpy.mock.calls[0][0])).toContain('9999');
    expect(String(warnSpy.mock.calls[0][0])).toContain('不存在');
  });

  it('③ 邀请人已停职（status=2）⇒ 落 null，申请仍成功（否则转正数会记进不该晋级的人名下）', async () => {
    const { svc, inviteRepo } = makeService({
      leaders: [{ id: 7, status: LeaderStatus.SUSPENDED }],
    });

    await expect(
      svc.bindOnApply(APPLY.userId, APPLY.leaderId, APPLY.level, {
        inviterLeaderId: 7,
        channel: 'link',
      }),
    ).resolves.toBeDefined();

    expect(inviteRepo.save.mock.calls[0][0]).toMatchObject({ inviterLeaderId: null });
    expect(String(warnSpy.mock.calls[0][0])).toContain('非在职');
  });

  it('④ 不传邀请人（自荐）⇒ null，且**不查库**（行为与本批之前完全一致）', async () => {
    const { svc, inviteRepo, leaderRepo, userRepo } = makeService({ leaders: [] });

    await svc.bindOnApply(APPLY.userId, APPLY.leaderId, APPLY.level);

    expect(inviteRepo.save.mock.calls[0][0]).toMatchObject({
      inviterLeaderId: null,
      inviterUserId: null,
      channel: 'self', // 自荐默认 channel
    });
    expect(leaderRepo.findOne).not.toHaveBeenCalled();
    expect(userRepo.findOne).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('⑤ 事务内调用 ⇒ 用 `manager` 的仓储查，不用注入的那个（同一快照，读不到事务外旧态）', async () => {
    const { svc, leaderRepo } = makeService({
      leaders: [{ id: 6, status: LeaderStatus.ACTIVE }],
    });
    const txLeaderRepo = {
      findOne: jest.fn(async () => ({ id: 6, status: LeaderStatus.ACTIVE })),
    };
    const txInviteRepo = {
      findOne: jest.fn(async () => null),
      save: jest.fn(async (row: Record<string, unknown>) => ({ id: 1, ...row })),
    };
    const manager = {
      getRepository: jest.fn((entity: { name: string }) =>
        entity.name === 'TeamLeader' ? txLeaderRepo : txInviteRepo,
      ),
    };

    await svc.bindOnApply(
      APPLY.userId,
      APPLY.leaderId,
      APPLY.level,
      { inviterLeaderId: 6 },
      manager as never,
    );

    expect(txLeaderRepo.findOne).toHaveBeenCalledWith({ where: { id: 6 } });
    expect(leaderRepo.findOne).not.toHaveBeenCalled(); // 注入的那个不许被用（会读到事务外）
    expect(txInviteRepo.save).toHaveBeenCalledTimes(1);
  });

  it('⑥ USR 推荐人不存在 ⇒ inviter_user_id 落 null（否则转正时给幽灵用户发 5 元券）', async () => {
    const { svc, inviteRepo, leaderRepo } = makeService({ users: [] });

    await svc.bindOnApply(APPLY.userId, APPLY.leaderId, APPLY.level, {
      inviterUserId: 8888,
    });

    expect(inviteRepo.save.mock.calls[0][0]).toMatchObject({
      inviterUserId: null,
      inviterLeaderId: null,
    });
    // 走 USR 分支时不该白查一次团长表
    expect(leaderRepo.findOne).not.toHaveBeenCalled();
    expect(String(warnSpy.mock.calls[0][0])).toContain('8888');
  });

  it('⑦ USR 推荐人是自己 ⇒ 落 null（否则转正时自己领自己的推荐奖励）', async () => {
    const { svc, inviteRepo, userRepo } = makeService({
      users: [{ id: APPLY.userId }],
    });

    await svc.bindOnApply(APPLY.userId, APPLY.leaderId, APPLY.level, {
      inviterUserId: APPLY.userId,
    });

    expect(inviteRepo.save.mock.calls[0][0]).toMatchObject({ inviterUserId: null });
    expect(userRepo.findOne).not.toHaveBeenCalled(); // 自己不需要查库
    expect(String(warnSpy.mock.calls[0][0])).toContain('自己');
  });

  it('⑧ 已有记录且已有邀请人 ⇒ 不覆盖、不重校验（历史事实，不因对方今天停职而改写）', async () => {
    const existed = {
      id: 12,
      inviteeUserId: 2002,
      inviterLeaderId: 5,
      inviterUserId: null,
      inviteeLeaderId: null,
      inviteeLevel: null,
      channel: 'poster',
    };
    const { svc, inviteRepo, leaderRepo } = makeService({
      existed,
      // 团长 5 现在已停职 —— 但那条邀请关系是**过去**发生的，不重校验
      leaders: [{ id: 5, status: LeaderStatus.SUSPENDED }],
    });

    await svc.bindOnApply(APPLY.userId, APPLY.leaderId, APPLY.level, { inviterLeaderId: 6 });

    expect(inviteRepo.save.mock.calls[0][0]).toMatchObject({
      inviterLeaderId: 5, // 原样保留
      inviteeLeaderId: 31, // 只补被邀请人这一侧
    });
    expect(leaderRepo.findOne).not.toHaveBeenCalled();
  });

  it('⑨ 已有记录但**没有**邀请人 ⇒ 补填前同样要校验（补填路径不是后门）', async () => {
    const existed = {
      id: 13,
      inviteeUserId: 2002,
      inviterLeaderId: null,
      inviterUserId: null,
      inviteeLeaderId: null,
      inviteeLevel: null,
      channel: 'poster',
    };
    const { svc, inviteRepo } = makeService({ existed, leaders: [] });

    await svc.bindOnApply(APPLY.userId, APPLY.leaderId, APPLY.level, { inviterLeaderId: 4242 });

    expect(inviteRepo.save.mock.calls[0][0]).toMatchObject({
      inviterLeaderId: null,
      inviteeLeaderId: 31,
    });
    expect(warnSpy).toHaveBeenCalled();
  });
});

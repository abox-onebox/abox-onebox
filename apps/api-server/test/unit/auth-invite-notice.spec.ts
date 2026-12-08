import { AuthService } from '../../src/modules/auth/auth.service';

/**
 * 登录邀请码 —— **跨楼不写归属，但必须把原因说出口**（2026-11-29）
 *
 * ## 这条防的是什么
 *
 * `bindInvite` 跨楼时不写 `ab_user.team_leader_id`（团长只服务本楼），登录本身
 * 仍然成功、`login` 也不抛错。于是端上 `bindLeaderByInvite` 以「没抛异常」判成功 ⇒
 * 弹「已加入，下单将自动跟随该团长」，用户回首页看到的却是「尚未选择团长」。
 * **说了一件事、做的是另一件事** —— 比不提示更坏。
 *
 * 修法：`bindInvite` 返回 `string | null`（需要告知用户的文案），`login` 透传到
 * 响应体 `inviteNotice`，端上据此改判失败并原样展示。
 *
 * ## 判据是「返回值 + 有没有写库」两件一起看
 *
 * 只看返回值不够：把 `crossBuilding` 判断整个删掉、让跨楼也写绑定，返回值可能是
 * `null`（看着像成功了），而 `userRepo.update` 已被调用 —— 那条才是「货 A 送、
 * 钱 B 拿」的真故障。所以下面每条都同时断言 `update` 的调用次数。
 *
 * ## 反向自证（实测）
 *
 * 把跨楼分支的 `return` 文案改成 `return null;`（即恢复「静默不绑」）⇒
 * 「跨楼必须给出两侧楼名」与「跨楼要提示」两条红，其余绿。
 */

type Over = {
  leaderBuildingId?: number;
  userBuildingId?: number | null;
  userTeamLeaderId?: number | null;
  leaderId?: number;
  userId?: number;
  code?: string;
};

function make(over: Over = {}) {
  const leader = {
    id: over.leaderId ?? 6,
    userId: 1111,
    buildingId: over.leaderBuildingId ?? 4,
    realName: '大路',
    status: 1,
  };

  const userRepo = { update: jest.fn().mockResolvedValue({}), findOne: jest.fn() };
  /** 楼名按 id 固定：1 = A 座、4 = D 座（够表达「哪栋」即可） */
  const buildingRepo = {
    findOne: jest.fn(({ where }: { where: { id: number } }) =>
      Promise.resolve(
        where.id === 1 ? { id: 1, name: '国贸三期 A 座' } : { id: 4, name: '国贸三期 D 座' },
      ),
    ),
  };
  const leaderLookup = { requireActiveByCode: jest.fn().mockResolvedValue(leader) };
  const inviteService = { bindOnInvite: jest.fn().mockResolvedValue({}) };

  const svc = new AuthService(
    userRepo as never,
    {} as never,
    {} as never,
    buildingRepo as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    leaderLookup as never,
    inviteService as never,
    /**
     * 员工端企微免登（2026-12-08）：本套用例只覆盖「邀请归属」，不走免登，
     * 故传空实现 —— 但**参数位必须占住**，否则后续再插依赖时这里会静默错位。
     */
    {} as never,
  );

  const user = {
    id: over.userId ?? 1118,
    buildingId: over.userBuildingId === undefined ? 4 : over.userBuildingId,
    teamLeaderId: over.userTeamLeaderId ?? null,
  };

  const call = () =>
    (
      svc as unknown as {
        bindInvite: (u: typeof user, code: string) => Promise<string | null>;
      }
    ).bindInvite(user, over.code ?? 'LDR0006');

  return { svc, user, userRepo, inviteService, buildingRepo, call };
}

describe('AuthService.bindInvite（跨楼邀请）', () => {
  it('跨楼 ⇒ 不写绑定，但返回含两侧楼名的提示', async () => {
    // 团长在 A 座(#1)，用户在 D 座(#4)
    const { call, userRepo, inviteService } = make({ leaderBuildingId: 1, userBuildingId: 4 });
    const notice = await call();

    expect(userRepo.update).not.toHaveBeenCalled();
    // 推荐关系仍要记（团长招募统计不能丢）—— 这与「归属不写」是两件事
    expect(inviteService.bindOnInvite).toHaveBeenCalledWith(
      1118,
      expect.objectContaining({ inviterLeaderId: 6 }),
    );
    expect(notice).toContain('国贸三期 A 座');
    expect(notice).toContain('国贸三期 D 座');
    expect(notice).toContain('佣金不计给他');
  });

  it('同楼 ⇒ 写绑定，且无提示（正常路径不许冒提示）', async () => {
    const { call, userRepo } = make({ leaderBuildingId: 4, userBuildingId: 4 });
    const notice = await call();

    expect(notice).toBeNull();
    expect(userRepo.update).toHaveBeenCalledWith(1118, { teamLeaderId: 6 });
  });

  it('同楼且本来就跟随他 ⇒ 不重复写库，也无提示', async () => {
    const { call, userRepo } = make({
      leaderBuildingId: 4,
      userBuildingId: 4,
      userTeamLeaderId: 6,
    });
    const notice = await call();

    expect(notice).toBeNull();
    expect(userRepo.update).not.toHaveBeenCalled();
  });

  it('用户还没选楼 ⇒ 视为可绑（首次扫码补楼），不冒跨楼提示', async () => {
    const { call, userRepo } = make({ leaderBuildingId: 4, userBuildingId: null });
    const notice = await call();

    expect(notice).toBeNull();
    expect(userRepo.update).toHaveBeenCalledWith(1118, { teamLeaderId: 6, buildingId: 4 });
  });

  it('无法识别的码 ⇒ 静默跳过，返回 null（不许把人锁在门外）', async () => {
    const { call, userRepo, inviteService } = make({ code: 'ZZZ999' });
    const notice = await call();

    expect(notice).toBeNull();
    expect(userRepo.update).not.toHaveBeenCalled();
    expect(inviteService.bindOnInvite).not.toHaveBeenCalled();
  });
});

/**
 * 团长扫**自己的**码（D1 · 2026-11-29 专项复测真跑抓到）
 *
 * 候选池按 `isSelfLeader` 排除了本人、`checkFollowTarget` 也把「跟随自己」判成 `self`，
 * 但 `bindInvite` 这条**写入路径**此前没调任何判据，直接写 `teamLeaderId = leader.id`
 * ⇒ 首页出现「跟随团长：自己」，落地页还弹「已加入」。自购不计佣让钱上无害，
 * 但这是用户能直接看到的怪状态，且与首页口径冲突。
 *
 * 反向自证（实测）：去掉 `isSelfLeader` 那段守卫 ⇒ 本组 2 条红（写库了、以及推荐关系被记）。
 */
describe('AuthService.bindInvite（团长扫自己的码）', () => {
  it('本人就是该团长 ⇒ 不写归属、不记推荐关系，并给出说明文案', async () => {
    // user.id 1111 == leader.userId 1111
    const { call, userRepo, inviteService } = make({ userId: 1111, leaderId: 6 });
    const notice = await call();

    expect(userRepo.update).not.toHaveBeenCalled();
    // 自己邀请自己不是招募：记进去只会虚增招募数
    expect(inviteService.bindOnInvite).not.toHaveBeenCalled();
    expect(notice).toContain('不需要跟随自己');
    expect(notice).toContain('自购');
  });

  it('自己扫自己的码且跨楼 ⇒ 说「自己」，不说「佣金不计给他」（两条都真，但先说自己）', async () => {
    const { call } = make({ userId: 1111, leaderBuildingId: 1, userBuildingId: 4 });
    const notice = await call();

    expect(notice).toContain('不需要跟随自己');
    expect(notice).not.toContain('佣金不计给他');
  });

  it('同楼但不是本人（普通团员）⇒ 照常写绑定，不冒提示', async () => {
    const { call, userRepo } = make({ userId: 1118, leaderBuildingId: 4 });
    const notice = await call();

    expect(notice).toBeNull();
    expect(userRepo.update).toHaveBeenCalledWith(1118, { teamLeaderId: 6 });
  });
});

/**
 * USR 自荐（2026-12-04）—— 「填自己的用户推荐码」
 *
 * ## 这是 leader 分支那个洞的另一半
 * `isSelfLeader` 守卫只加在 leader 分支（团长扫自己的码）上，USR 分支只判了「推荐人存在」。
 * 而 `markFormal` 会按 `inviter_user_id` 发 5 元 referral 券、`couponService.grant`
 * 又不校验用户存在性 ⇒ 自荐者转正那天，券从自己名下走一圈回到自己兜里；
 * 同时 `listMyReferrals` 的裂变数会凭空 +1（自己推荐自己不是招募）。
 *
 * ## 为什么两分支的「话」不同
 * LDR 是**跟随归属**（关乎钱），出错必须说出口（`30007` / 一句说明文案）；
 * USR 只是「谁推荐你当团长」，出问题静默忽略即可 —— 与本方法头注 ② 同一档，
 * 不许因为一个推荐码把人锁在门外。所以这里断言的是「返回 null 且不抛」。
 *
 * ## 反向自证（实测）
 * 去掉 `if (isSelfLeader(user.id, parsed.id)) { … return null; }` 那段 ⇒
 * 下面第 1 条转红（`bindOnInvite` 被调用、推荐关系落库了），第 2 条仍绿
 * （它走的是别人的码，与守卫无关）。
 */
describe('AuthService.bindInvite（USR 自己推荐自己）', () => {
  it('USR 码指向本人 ⇒ 不落推荐关系、返回 null 且登录不失败', async () => {
    const { call, userRepo, inviteService } = make({ userId: 1118, code: 'USR1118' });
    // 自荐守卫在查库**之前**就返回 ⇒ findOne 不该被调用（省一次查询，也避免「先查后判」）
    userRepo.findOne.mockResolvedValue({ id: 1118 });

    const notice = await call();

    expect(notice).toBeNull();
    expect(inviteService.bindOnInvite).not.toHaveBeenCalled();
    expect(userRepo.findOne).not.toHaveBeenCalled();
    // 不写归属：USR 码本来就不该碰 team_leader_id / building_id
    expect(userRepo.update).not.toHaveBeenCalled();
  });

  it('USR 码指向别人 ⇒ 照旧落 inviter_user_id（正常路径不许被守卫误伤）', async () => {
    const { call, userRepo, inviteService } = make({ userId: 1118, code: 'USR1188' });
    userRepo.findOne.mockResolvedValue({ id: 1188 });

    const notice = await call();

    expect(notice).toBeNull();
    expect(inviteService.bindOnInvite).toHaveBeenCalledWith(
      1118,
      expect.objectContaining({ inviterUserId: 1188 }),
    );
    // USR 不写归属（见本方法头注 ⑤）
    expect(userRepo.update).not.toHaveBeenCalled();
  });
});

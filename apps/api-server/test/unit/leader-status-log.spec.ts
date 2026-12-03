import { Logger } from '@nestjs/common';

import { LeaderLevel, LeaderStatus } from '@abox/shared-types';

import {
  isLeaderActiveAt,
  loadLeaderStatusTimeline,
  logLeaderStatusChange,
} from '../../src/common/utils/leader-status-log';
import { LeaderAdminService } from '../../src/modules/team-leader/leader-admin.service';
import { LeaderPromotionService } from '../../src/modules/team-leader/promotion.service';
import { TeamLeaderService } from '../../src/modules/team-leader/team-leader.service';
import { LeaderStatusLog } from '../../src/database/entities/leader.entity';

/**
 * 团长状态留痕（`ab_leader_status_log`）—— 判据 + **7 个写点**的接入级单测
 *
 * ## 为什么判据对了还不够
 * 判据（`isLeaderActiveAt`）只证明「给我一条轴，我算得对」。它证明不了
 * **轴上真的有人写**。本项目已经栽过同型坑多次：判据写好、调用点漏了，
 * 单测全绿而生产上的结论是错的。
 *
 * 这一次漏写的代价特别隐蔽：**表里有行、看起来自洽**，但最后一条是「在职」，
 * 于是「停职后交付的单」照发佣金 —— 多发收不回，且对账时一切正常。
 * 故本文件的两半必须都在：
 *
 * | 段落 | 钉住什么 |
 * |---|---|
 * | ① | 判据三态（`true` / `false` / **`null`**）与边界（早于首行、缺值、非法 id） |
 * | ② | **全部状态写点**各自真的写一行，且 `from/to/changed_at/operator` 如实 |
 *
 * ## 为什么「全部」是 7 处，而不是 `leader-admin` 里那 4 处
 * `ab_team_leader.status` 的写点散在三个服务：D20 任命/转交（2 处）、D22 停职/恢复（2 处）、
 * L17 申请/复职（1 处）、L20 本人退出（1 处）、C2 见习到期跑批（1 处）。
 * 少接任何一处，那一条链路的状态变更就**没有留痕**，判据会沿用上一条记录 ——
 * 跑批那条尤其致命（03:00 无人值守，失败只体现在日志里）。
 */

/* ==================================================================== *
 * 假 manager —— 记录被 `save` 的行（状态留痕走 `m.save(m.create(LeaderStatusLog, ...))`）
 * ==================================================================== */

function makeManager() {
  const saved: Array<Record<string, unknown>> = [];
  const manager = {
    create: jest.fn((cls: unknown, v: Record<string, unknown>) => ({ __cls: cls, ...v })),
    save: jest.fn(async (e: Record<string, unknown>) => {
      saved.push(e);
      return e;
    }),
    /** `m.find(LeaderStatusLog, ...)`（判据读轴用）—— 默认空轴 */
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    getRepository: jest.fn(() => ({
      update: jest.fn(async () => ({ affected: 1 })),
      /**
       * ⚠️ 必须**补一个 id**：真实 repo 落库后 `save()` 会回填自增主键，
       * 而留痕写点用的是 `saved.id`。桩原样返回会让 id 是 `undefined` ⇒
       * `logLeaderStatusChange` 的 leaderId 守卫立刻抛错（守卫本身是对的，
       * 它挡的正是「拿一个 NaN 去写日志」）。桩不模拟自增，就等于用桩的缺陷去测守卫。
       */
      save: jest.fn(async (e: Record<string, unknown>) => ({ id: 1003, ...e })),
      insert: jest.fn(async () => ({ identifiers: [] })),
      find: jest.fn(async () => []),
      create: jest.fn((v: Record<string, unknown>) => v),
    })),
    createQueryBuilder: jest.fn(() => ({
      update: () => ({
        set: () => ({
          where: () => ({ andWhere: () => ({ execute: async () => ({ affected: 1 }) }) }),
        }),
      }),
    })),
  };
  return { manager, saved };
}

/**
 * 让 `getRepository()` 返回一个**条件写打空**的桩（`affected: 0`），其余方法照常
 *
 * 用它模拟并发：`audit` / `quit` / `requireActiveLeader` 都是**无锁读后写**，
 * 另一个请求先改了状态 ⇒ 后到的 `UPDATE` 打空。此时若仍插一行留痕，
 * 就是**凭空造一个从没发生过的状态变更** —— 判据随后会按这行「事实」错发/错发钱，
 * 而表里有行、看起来自洽，事后查不出来。
 */
function makeRacedManager() {
  const saved: Array<Record<string, unknown>> = [];
  const repo = {
    update: jest.fn(async () => ({ affected: 0 })),
    save: jest.fn(async (e: Record<string, unknown>) => {
      saved.push({ ...e });
      return { id: 1003, ...e };
    }),
    find: jest.fn(async () => []),
    create: jest.fn((v: Record<string, unknown>) => ({ __cls: LeaderStatusLog, ...v })),
    insert: jest.fn(async () => ({ identifiers: [] })),
  };
  const manager = {
    create: jest.fn((cls: unknown, v: Record<string, unknown>) => ({ __cls: cls, ...v })),
    save: jest.fn(async (e: Record<string, unknown>) => {
      saved.push(e);
      return e;
    }),
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    getRepository: jest.fn(() => repo),
    createQueryBuilder: jest.fn(() => ({
      update: () => ({
        set: () => ({
          where: () => ({ andWhere: () => ({ execute: async () => ({ affected: 1 }) }) }),
        }),
      }),
    })),
  };
  return { manager, saved, repo };
}

/** 只留下状态留痕行的视图（`create()` 出来的对象带 `__cls`，可直接按类判） */
function statusRows(saved: Array<Record<string, unknown>>) {
  return saved.filter((r) => r.__cls === LeaderStatusLog);
}

/**
 * 把 `manager.getRepository()` 换成**同一个可断言的桩**
 *
 * `makeManager` 里每次 `getRepository()` 都返回**新对象**，于是 `update` 的
 * `jest.fn` 抓不到 `mock.calls`。本批要钉「纯新增时**一次条件写都没有**」、
 * 「显式转交时**只**改被点名那一位」，就必须拿到同一个 spy。
 * 只替换 `getRepository`，其余（`m.save` / `m.find` / `create`）仍走 `makeManager`。
 */
function installRepoStub(manager: unknown) {
  const repo = {
    update: jest.fn(async () => ({ affected: 1 })),
    save: jest.fn(async (e: Record<string, unknown>) => ({ id: 1003, ...e })),
    insert: jest.fn(async () => ({ identifiers: [] })),
    find: jest.fn(async () => []),
    create: jest.fn((v: Record<string, unknown>) => v),
  };
  (manager as { getRepository: unknown }).getRepository = jest.fn(() => repo);
  return repo;
}

/**
 * 只挑出「状态条件写」（`update(条件, { status })`）—— `ab_team_leader.status` 的写点
 *
 * 为什么不能直接数 `repo.update` 的调用次数：`appoint` 还会
 * `update(User, { buildingId })`（用户归属楼同步，既有行为），它也是 `repo.update`。
 * 把两者混在一起数，「新增不动任何人」与「转交只动一个人」两条断言都会失去意义
 * （一条会假红、另一条要写成 `toHaveBeenCalledTimes(2)` 这种看不懂的数字）。
 */
function statusWrites(repo: { update: jest.Mock }): unknown[][] {
  return repo.update.mock.calls.filter(
    (c) => typeof c[1] === 'object' && c[1] !== null && 'status' in (c[1] as object),
  );
}

const LEADER = {
  id: 6,
  userId: 1111,
  buildingId: 1,
  phone: '13800000006',
  realName: '李明',
  floor: null,
  level: LeaderLevel.GOLD,
  commissionRate: '0.1000',
  status: LeaderStatus.ACTIVE,
  totalOrders: 0,
  monthOrders: 0,
  invitedFormalCount: 0,
  totalCommission: '0.00',
  version: 0,
  createdAt: new Date('2026-10-01T00:00:00.000Z'),
  updatedAt: new Date('2026-10-01T00:00:00.000Z'),
};

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});

/* ==================================================================== *
 * ① 判据
 * ==================================================================== */

describe('isLeaderActiveAt · 三态与边界', () => {
  const T = (iso: string) => new Date(iso);
  const timeline = [
    { changedAt: T('2026-11-01T00:00:00.000+08:00'), toStatus: LeaderStatus.ACTIVE },
    { changedAt: T('2026-12-01T03:00:00.000+08:00'), toStatus: LeaderStatus.SUSPENDED },
    { changedAt: T('2026-12-05T00:00:00.000+08:00'), toStatus: LeaderStatus.ACTIVE },
  ];

  it('区间内 ⇒ 按「该时刻之前最后一行」判（停职期间 false / 恢复之后 true）', () => {
    expect(isLeaderActiveAt(timeline, T('2026-11-15T00:00:00.000+08:00'))).toBe(true);
    expect(isLeaderActiveAt(timeline, T('2026-12-03T00:00:00.000+08:00'))).toBe(false);
    expect(isLeaderActiveAt(timeline, T('2026-12-06T00:00:00.000+08:00'))).toBe(true);
  });

  it('变更那一毫秒**含在区间内**（`<=` 而非 `<`）', () => {
    // 停职那一行生效的瞬间就已经是停职态 —— 差一毫秒会让「停职后交付」漏掉一笔拦截
    expect(isLeaderActiveAt(timeline, T('2026-12-01T03:00:00.000+08:00'))).toBe(false);
  });

  it('早于第一条留痕 ⇒ **null（未知）**，不许当在职', () => {
    expect(isLeaderActiveAt(timeline, T('2026-10-20T00:00:00.000+08:00'))).toBeNull();
  });

  it('空轴 / 缺时刻 / 非法字符串一律 null（未知 ≠ 在职）', () => {
    expect(isLeaderActiveAt([], T('2026-12-03T00:00:00.000+08:00'))).toBeNull();
    expect(isLeaderActiveAt(timeline, null)).toBeNull();
    expect(isLeaderActiveAt(timeline, undefined)).toBeNull();
    expect(isLeaderActiveAt(timeline, 'not-a-date')).toBeNull();
  });

  it('字符串 ISO 与 Date 等价（DAO 读回可能是字符串）', () => {
    expect(isLeaderActiveAt(timeline, '2026-12-03T00:00:00.000+08:00')).toBe(false);
  });

  it('`loadLeaderStatusTimeline`：leaderId 非法时**不查库**直接返回空轴', async () => {
    const { manager } = makeManager();
    expect(await loadLeaderStatusTimeline(manager as never, null)).toEqual([]);
    expect(await loadLeaderStatusTimeline(manager as never, 0)).toEqual([]);
    expect(manager.find).not.toHaveBeenCalled();
  });
});

/* ==================================================================== *
 * ①b 写入原语
 * ==================================================================== */

describe('logLeaderStatusChange · 落库前守卫', () => {
  it('leaderId 非法 ⇒ **抛错**（宁可失败，也不要写一行永远查不到的日志）', async () => {
    const { manager } = makeManager();
    await expect(
      logLeaderStatusChange(manager as never, {
        leaderId: Number(null),
        fromStatus: null,
        toStatus: LeaderStatus.SUSPENDED,
        changedAt: new Date(),
      }),
    ).rejects.toThrow(/leaderId 非法/);
  });

  it('changedAt 非法 ⇒ **抛错**（不许拿插入时刻代替业务时刻）', async () => {
    const { manager } = makeManager();
    await expect(
      logLeaderStatusChange(manager as never, {
        leaderId: 6,
        fromStatus: 1,
        toStatus: LeaderStatus.SUSPENDED,
        changedAt: new Date('bad'),
      }),
    ).rejects.toThrow(/changedAt 非法/);
  });

  it('正常写入：字段一一落位（`operator_admin_id` 缺省为 null 而不是 0）', async () => {
    const { manager, saved } = makeManager();
    const at = new Date('2026-12-01T03:00:00.000+08:00');
    await logLeaderStatusChange(manager as never, {
      leaderId: 6,
      fromStatus: undefined,
      toStatus: LeaderStatus.ACTIVE,
      changedAt: at,
    });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      teamLeaderId: 6,
      fromStatus: null,
      toStatus: LeaderStatus.ACTIVE,
      changedAt: at,
      reason: null,
      operatorAdminId: null,
    });
  });
});

/* ==================================================================== *
 * ①b 判据**可复现性**：同毫秒并列时「最后一行」必须是确定的一行
 *
 * 为什么单独立一节：整个「`(team_leader_id, changed_at, id)` 索引 + `id` 破平」方案
 * 只有在**能自证**的时候才算方案，否则只是「希望它确定」。
 * 而这类缺陷的后果特别贵：计佣有幂等（先查后写），一次判错就**永久提交且无法复现**。
 * ==================================================================== */

describe('判定顺序 · 同 `changed_at` 并列 ⇒ 靠 `id` 解成全序', () => {
  it('查询必须带 `order: { changedAt: ASC, id: ASC }`（`id` 破平就是这一行）', async () => {
    /**
     * 这条钉的是**排序声明本身**。只写 `changedAt` 时 SQL 是 `ORDER BY changed_at ASC`，
     * 同毫秒两行的先后由存储引擎决定（不保证稳定）⇒「最后一行」不定。
     * 删掉 `id: 'ASC'`，本条立刻转红。
     */
    const { manager } = makeManager();
    await loadLeaderStatusTimeline(manager as never, 6);

    const opt = (manager.find as jest.Mock).mock.calls[0][1] as {
      where: Record<string, unknown>;
      order: Record<string, string>;
    };
    expect(opt.where).toEqual({ teamLeaderId: 6 });
    expect(opt.order).toEqual({ changedAt: 'ASC', id: 'ASC' });
  });

  it('同一毫秒的两行 ⇒ 取 `id` **大**的那一行（＝升序轴里的最后一行）', () => {
    const T = new Date('2026-12-01T03:00:00.000+08:00');
    /**
     * 两行 `changed_at` 完全相等、`to_status` 相反 —— 结论只能由 `id` 决定。
     * 轴是**升序**（`id` 升序），故「最后一行」= `id` 大的那条：
     *   · `id=1` 在职 / `id=2` 停职 ⇒ 判「停职」（false）
     *   · 反过来（`id=1` 停职 / `id=2` 在职）⇒ 判「在职」（true）
     * 若实现取「第一行」或「任意一行」，这两条必有一条红 —— 这就是可复现性的自证。
     */
    expect(
      isLeaderActiveAt(
        [
          { changedAt: T, toStatus: LeaderStatus.ACTIVE },
          { changedAt: T, toStatus: LeaderStatus.SUSPENDED },
        ],
        T,
      ),
    ).toBe(false);
    expect(
      isLeaderActiveAt(
        [
          { changedAt: T, toStatus: LeaderStatus.SUSPENDED },
          { changedAt: T, toStatus: LeaderStatus.ACTIVE },
        ],
        T,
      ),
    ).toBe(true);
  });

  it('等价于逐单 `ORDER BY changed_at DESC, id DESC LIMIT 1`：并列时它拿到 `id` 大的那行', () => {
    /**
     * 把「读整轴 + 内存扫描」与「逐单 DESC LIMIT 1」摆在一起对账 ——
     * 两种写法结论必须一致，否则批处理与单条查询会互相打架。
     * 这里用同一条 SQL 语义模拟后者（`sort` 后取第 0 条），与判据结果比。
     */
    const rows = [
      {
        id: 1,
        changedAt: new Date('2026-11-01T00:00:00.000+08:00'),
        toStatus: LeaderStatus.ACTIVE,
      },
      {
        id: 2,
        changedAt: new Date('2026-12-01T03:00:00.000+08:00'),
        toStatus: LeaderStatus.SUSPENDED,
      },
      {
        id: 3,
        changedAt: new Date('2026-12-01T03:00:00.000+08:00'),
        toStatus: LeaderStatus.ACTIVE,
      },
    ];
    const at = new Date('2026-12-01T12:00:00.000+08:00');

    // ① 生产实现：整轴升序（`changed_at ASC, id ASC`）+ 扫到 <= at 的最后一行为止
    const asc = rows
      .slice()
      .sort((a, b) => a.changedAt.getTime() - b.changedAt.getTime() || a.id - b.id)
      .map((r) => ({ changedAt: r.changedAt, toStatus: r.toStatus }));
    const byTimeline = isLeaderActiveAt(asc, at);

    // ② 等价写法：`ORDER BY changed_at DESC, id DESC LIMIT 1`（限定 <= at）
    const bySingle = rows
      .filter((r) => r.changedAt.getTime() <= at.getTime())
      .sort((a, b) => b.changedAt.getTime() - a.changedAt.getTime() || b.id - a.id)[0];

    expect(bySingle.id).toBe(3); // 并列里 id 大的那行
    expect(byTimeline).toBe(Number(bySingle.toStatus) === LeaderStatus.ACTIVE);
    expect(byTimeline).toBe(true); // id=3 是在职
  });
});

/* ==================================================================== *
 * ② 七个写点
 * ==================================================================== */

/** `appoint` 可显式转交的那位（#11 · 用户 #901，与楼 1 同楼、在职） */
const TRANSFERABLE = {
  id: 11,
  userId: 901,
  buildingId: 1,
  realName: '要腾位置的团长',
  phone: '13800000011',
  level: LeaderLevel.GOLD,
  status: LeaderStatus.ACTIVE,
};

/** D20/D22 所需的依赖桩（`audit` / `appoint` 都会走到 `decorateRoster`） */
function makeLeaderAdmin(
  leader: Record<string, unknown>,
  manager: unknown,
  over: { transferable?: Record<string, unknown> | null } = {},
) {
  const transferable = over.transferable === undefined ? TRANSFERABLE : over.transferable;
  const dataSource = {
    transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => cb(manager)),
  };
  const buildingRepo = {
    /** 楼 1 / 楼 2 各自有名字（D21 换楼的 `changes` 要能看出前后是哪两栋） */
    findOne: jest.fn(async (opt: { where: { id: number } }) => ({
      id: Number(opt.where.id),
      name: Number(opt.where.id) === 2 ? '国贸 B 座' : '国贸 A 座',
      status: 1,
      buildingGroupId: 1,
    })),
    find: jest.fn(async () => []),
  };
  const userRepo = {
    findOne: jest.fn(async () => ({ id: 1002, status: 1, nickname: '王芳', openid: 'o-1002' })),
    find: jest.fn(async () => []),
  };
  /**
   * `findOne` 靠 `where` 的键区分三种查法：`id` / `userId` / `phone`。
   *
   * ⛔ **`buildingId` 那一支故意抛错**（2026-12-03 · P0-2）：
   * D20 已改为「**默认新增一位团长**」，不再按楼反查「现任团长」。
   * 若有人把那道「一栋楼一个团长」的占位闸门加回来，本桩会**响亮失败**
   * —— 而不是悄悄返回一个 occupant 让旧行为复活、用例照绿（这正是假绿的最常见形状）。
   */
  const leaderRepo = {
    findOne: jest.fn(async (opt: { where: Record<string, unknown> }) => {
      const w = opt.where ?? {};
      if ('id' in w) {
        if (Number(w.id) === Number(leader.id)) return leader;
        if (transferable && Number(w.id) === Number(transferable.id)) return transferable;
        return null;
      }
      if ('userId' in w) return null; // 被任命者尚无档案
      if ('phone' in w) return null; // 手机号未被占用
      if ('buildingId' in w) {
        /**
         * ⛔ **这是刻意的 fail-closed 探针，不是「桩写得太严」**
         *
         * 若这是**合法的新需求**（真的需要按楼反查团长），**改这个桩，别绕过它** ——
         * 绕过（放宽条件、加白名单、`try/catch` 吞掉）等于把「一条已经被废止的路径」
         * 重新放回可写状态：D20 一旦又能按楼挑一个人，同楼多人时「被停的是谁」
         * 就又变成存储引擎决定，而「以为是转交、其实是新增」会静默多出一位团长。
         * 改桩时请连同 `leader-admin.service.ts` 的契约注释一起改，并补一条断言级用例。
         */
        throw new Error(
          `D20 不许再按楼反查现任团长（where=${JSON.stringify(w)}）——` +
            '一栋楼可以有多位在职团长，占位闸门已废止。' +
            '若这是合法的新需求，改这个桩、别绕过它（绕过＝把已废止的路径放回可写状态）',
        );
      }
      return null;
    }),
    find: jest.fn(async () => []),
  };
  const svc = new LeaderAdminService(
    leaderRepo as never, // leaderRepo
    {} as never, // inviteRepo
    buildingRepo as never, // buildingRepo
    { find: jest.fn(async () => []) } as never, // groupRepo
    userRepo as never, // userRepo
    { find: jest.fn(async () => []) } as never, // balanceRepo
    {} as never, // commissionRepo
    {} as never, // opLogRepo
    dataSource as never, // dataSource
    { snapshotOf: jest.fn(async () => new Map()) } as never, // leaderMoney
    { commissionRate: jest.fn(async () => 0.08) } as never, // bizConfig
    { notifySuspendedFor: jest.fn(async () => undefined) } as never, // promotion
  );
  return { svc, dataSource, leaderRepo };
}

describe('写点 · leader-admin（D20 任命/转交 · D22 停职/恢复）', () => {
  it('D22 停职 ⇒ 写一行 `1 → 2`，`changed_at` 是业务时刻、`operator_admin_id` 是真操作人', async () => {
    const { manager, saved } = makeManager();
    const leader = { ...LEADER };
    const { svc } = makeLeaderAdmin(leader, manager);

    await svc.audit(6, { action: 'suspend', reason: '连续 3 次无故爽约' } as never, 99);

    const rows = statusRows(saved);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      teamLeaderId: 6,
      fromStatus: LeaderStatus.ACTIVE,
      toStatus: LeaderStatus.SUSPENDED,
      reason: '连续 3 次无故爽约',
      operatorAdminId: 99,
    });
    expect(rows[0].changedAt).toBeInstanceOf(Date);
  });

  it('D22 停职 · 并发**打空**（affected=0）⇒ **不写留痕 + 报错**（不做成功假象）', async () => {
    /**
     * 两个后果一起钉：
     *   ① 若去掉 `if (!suspended.affected)` 守卫，本条会看到 1 行留痕 —— 而那一行记的是
     *      一次**没有发生**的状态变更，判据随后会把它当成「从这个时刻起停职」；
     *   ② 即使不写留痕，也**不能回一句「已停职」**：库里他可能仍是团长，
     *      于是出现「后台说已停职 / 库里仍是团长」两个真相。故要求抛错（事务回滚）。
     */
    const { manager, saved } = makeRacedManager();
    const { svc } = makeLeaderAdmin({ ...LEADER }, manager);

    await expect(
      svc.audit(6, { action: 'suspend', reason: '并发场景' } as never, 99),
    ).rejects.toThrow(/并发修改/);

    expect(statusRows(saved)).toHaveLength(0);
  });

  it('D22 恢复 ⇒ 写一行 `2 → 1`（且恢复也进事务了）', async () => {
    const { manager, saved } = makeManager();
    const leader = { ...LEADER, status: LeaderStatus.SUSPENDED };
    const { svc, dataSource } = makeLeaderAdmin(leader, manager);

    await svc.audit(6, { action: 'restore', reason: '误停，恢复' } as never, 99);

    const rows = statusRows(saved);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      teamLeaderId: 6,
      fromStatus: LeaderStatus.SUSPENDED,
      toStatus: LeaderStatus.ACTIVE,
      operatorAdminId: 99,
    });
    // ⚠️ 恢复原先不在事务里 —— 写在事务外就可能「恢复了、没留痕」，判据会一直当他停职
    expect(dataSource.transaction).toHaveBeenCalled();
  });

  /**
   * ⭐ D20 契约变更（2026-12-03 · P0-2）：**默认＝新增一位团长**
   *
   * 旧用例（本处原先那条）钉的是「不传 `transferFromLeaderId` ⇒ 20012 占位闸门」，
   * 那条口径已废止：一栋楼多个团长是**预期状态**。现在两条用例分别钉住新契约的两半：
   *   · 不传 ⇒ 纯新增：前两位在职团长的状态**一分不动**（连 `update` 都不发），只写 1 行留痕；
   *   · 传了 ⇒ **只**停被点名的那一位，共 2 行留痕。
   * 若有人把「按楼找现任」加回来，`leaderRepo` 的 `buildingId` 分支会直接抛错（响亮失败）。
   */
  it('D20 纯新增（不传 transferFromLeaderId）⇒ 同楼已有 2 位在职团长也能成功，前两位状态不变、只 1 行留痕', async () => {
    const { manager, saved } = makeManager();
    const repo = installRepoStub(manager);
    const { svc, leaderRepo } = makeLeaderAdmin({ ...LEADER }, manager);

    const r = await svc.appoint(
      {
        buildingId: 1,
        userId: 1002,
        phone: '13800001002',
        realName: '王芳',
      } as never,
      99,
    );

    // ① 没有「转交」这回事：出参如实为 null，新语义下也没有任何人被停职
    expect(r.transferredFrom).toBeNull();
    // ② **一次状态条件写都没有**（`ab_team_leader.status` 一个字节都没动）。
    //    ⚠️ 只过滤 `set` 里带 `status` 的那些：本方法还会 `update(User, { buildingId })`
    //    （用户归属楼同步），那是既有行为，不是状态变更。
    expect(statusWrites(repo)).toHaveLength(0);
    // ③ 也**没有按楼反查现任**（那个 buildingId 分支在桩里是抛错的，走到即红）
    const wheres = (leaderRepo.findOne as jest.Mock).mock.calls.map((c) => c[0].where);
    expect(wheres.some((w: Record<string, unknown>) => 'buildingId' in w)).toBe(false);
    // ④ 留痕只有 1 行：被任命者建档（变更前不存在 ⇒ null → 在职）
    const rows = statusRows(saved);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      fromStatus: null,
      toStatus: LeaderStatus.ACTIVE,
      operatorAdminId: 99,
    });
  });

  it('D20 显式转交（传 transferFromLeaderId）⇒ 只停**该 id**，共 2 行留痕', async () => {
    const { manager, saved } = makeManager();
    const repo = installRepoStub(manager);
    const { svc } = makeLeaderAdmin({ ...LEADER }, manager);

    await svc.appoint(
      {
        buildingId: 1,
        userId: 1002,
        phone: '13800001002',
        realName: '王芳',
        transferFromLeaderId: TRANSFERABLE.id,
      } as never,
      99,
    );

    /**
     * 状态条件写**只发了一次**，且对象是点名的 #11（不是「楼里随便一个」）：
     * 旧实现在同楼多人时 `findOne` 无 `order`，命中的可能是别人 —— 本条钉住这一点。
     */
    const statusUpdates = statusWrites(repo);
    expect(statusUpdates).toHaveLength(1);
    expect(statusUpdates[0]).toEqual([
      { id: TRANSFERABLE.id, status: LeaderStatus.ACTIVE },
      { status: LeaderStatus.SUSPENDED },
    ]);

    const rows = statusRows(saved);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      teamLeaderId: TRANSFERABLE.id,
      fromStatus: LeaderStatus.ACTIVE,
      toStatus: LeaderStatus.SUSPENDED,
      operatorAdminId: 99,
    });
    expect(rows[1]).toMatchObject({
      toStatus: LeaderStatus.ACTIVE,
      fromStatus: null, // 首次建档：变更前不存在
      operatorAdminId: 99,
    });
  });

  it('D21 换楼 ⇒ 目标楼**已有在职团长也允许**调入（不再 20012，也不再按楼反查）', async () => {
    /**
     * ⭐ P0-2 的第二半（2026-12-03）：D21 的「目标楼已被占」闸门整体删除。
     *
     * 两条断言缺一不可：
     *   · 换楼**成功**（`changes` 记下 A 座 → B 座，档案真的 save 了）；
     *   · 过程中**没有**任何 `findOne({ buildingId, ... })` —— 桩里那条分支是抛错的，
     *     所以「把闸门加回来」这件事会立刻响亮失败（而不是悄悄返回一个 occupant）。
     */
    const { manager } = makeManager();
    const repo = installRepoStub(manager);
    const { svc, leaderRepo } = makeLeaderAdmin({ ...LEADER }, manager);

    const r = await svc.update(6, { buildingId: 2, reason: '调往 B 座' } as never);

    expect(r.changes.join('；')).toContain('办公楼 国贸 A 座 → 国贸 B 座');
    expect(repo.save).toHaveBeenCalled();
    // ⭐ 新楼**真的落库**：只改 `changes` 文案而忘了写 `building_id`，本行转红
    const savedRow = repo.save.mock.calls[0][0] as { buildingId?: number };
    expect(Number(savedRow.buildingId)).toBe(2);
    const wheres = (leaderRepo.findOne as jest.Mock).mock.calls.map(
      (c) => c[0].where as Record<string, unknown>,
    );
    expect(wheres.some((w) => 'buildingId' in w)).toBe(false);
  });

  it('D20 转交给它栋的 id ⇒ 报 20013 且**一行留痕都不写**（校验在事务之前）', async () => {
    const { manager, saved } = makeManager();
    const repo = installRepoStub(manager);
    // 被点名的 #11 其实服务的是楼 2 ⇒ 与本次任命的楼 1 不符
    const crossBuilding = { ...TRANSFERABLE, buildingId: 2 };
    const { svc } = makeLeaderAdmin({ ...LEADER }, manager, { transferable: crossBuilding });

    await expect(
      svc.appoint(
        {
          buildingId: 1,
          userId: 1002,
          phone: '13800001002',
          realName: '王芳',
          transferFromLeaderId: crossBuilding.id,
        } as never,
        99,
      ),
    ).rejects.toThrow(/服务的是楼/);

    // 校验在事务之前 ⇒ 状态没动、留痕为空（不是「先停了再报错」）
    expect(statusWrites(repo)).toHaveLength(0);
    expect(statusRows(saved)).toHaveLength(0);
  });
});

describe('写点 · leader-admin · 条件写打空（并发）', () => {
  it('D20 转交 · 被点名那位停职打空 ⇒ **整笔任命回滚**（不留半截状态）', async () => {
    const { manager, saved } = makeRacedManager();
    const { svc } = makeLeaderAdmin({ ...LEADER }, manager);

    await expect(
      svc.appoint(
        {
          buildingId: 1,
          userId: 1002,
          phone: '13800001002',
          realName: '王芳',
          transferFromLeaderId: TRANSFERABLE.id,
        } as never,
        99,
      ),
    ).rejects.toThrow(/并发修改/);

    // 现任的停职没发生 ⇒ 不写留痕；被任命者的建档也不该发生（管理员前提已失效）
    expect(statusRows(saved)).toHaveLength(0);
  });
});

describe('写点 · team-leader（L17 申请/复职 · L20 本人退出）', () => {
  function makeTeamLeaderService(
    manager: unknown,
    existed: Record<string, unknown> | null,
    over: { inviter?: Record<string, unknown> | null } = {},
  ) {
    const dataSource = {
      transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => cb(manager)),
    };
    const leaderRepo = {
      findOne: jest.fn(async (opt: { where: Record<string, unknown> }) => {
        const w = opt.where ?? {};
        if ('userId' in w) return existed;
        if ('phone' in w) return null;
        return existed;
      }),
      find: jest.fn(async () => []),
    };
    const inviteService = {
      /** 默认没有邀请关系；L17「不继承邀请人」那条用例传一个邀请人进来 */
      findByInvitee: jest.fn(async () => over.inviter ?? null),
      bindOnApply: jest.fn(async () => undefined),
    };
    const svc = new TeamLeaderService(
      leaderRepo as never, // leaderRepo
      {
        findOne: jest.fn(async () => ({ id: 1, name: '国贸 A 座', status: 1 })),
      } as never, // buildingRepo
      {
        findOne: jest.fn(async () => null),
        createQueryBuilder: () => ({
          select: () => ({ where: () => ({ getRawOne: async () => ({ total: '0.00' }) }) }),
        }),
      } as never, // balanceRepo
      { count: jest.fn(async () => 0) } as never, // withdrawRepo
      { count: jest.fn(async () => 0) } as never, // commissionRepo
      inviteService as never, // inviteService
      {} as never, // levelService
      dataSource as never, // dataSource
      { notify: jest.fn(async () => ({ delivered: false })) } as never, // message
      {
        snapshotOf: jest.fn(async () => new Map()),
        accountOf: jest.fn(async () => ({
          balanceFen: 0,
          frozenFen: 0,
          pendingCommissionFen: 0,
          withdrawnFen: 0,
          totalInFen: 0,
          totalOutFen: 0,
        })),
      } as never, // leaderMoney（`toProfile` 要 `accountOf`）
      { commissionRate: jest.fn(async () => 0.08) } as never, // bizConfig
    );
    return { svc, dataSource, leaderRepo, inviteService };
  }

  it('L17 首次申请 ⇒ 一行 `null → 1`（建档即在职，`operator` 留空不伪装成管理员）', async () => {
    const { manager, saved } = makeManager();
    const { svc } = makeTeamLeaderService(manager, null);

    await svc.apply(1002, {
      buildingId: 1,
      phone: '13800001002',
      realName: '王芳',
      agreementVersion: 'v1.0',
    } as never);

    const rows = statusRows(saved);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      fromStatus: null,
      toStatus: LeaderStatus.ACTIVE,
      operatorAdminId: null,
    });
  });

  it('L17 停职者重新申请 ⇒ 一行 `2 → 1`（复职也是区间边界）', async () => {
    const { manager, saved } = makeManager();
    const { svc } = makeTeamLeaderService(manager, {
      ...LEADER,
      status: LeaderStatus.SUSPENDED,
      level: LeaderLevel.TRAINEE,
    });

    await svc.apply(1002, {
      buildingId: 1,
      phone: '13800000006',
      realName: '李明',
      agreementVersion: 'v1.0',
    } as never);

    const rows = statusRows(saved);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      fromStatus: LeaderStatus.SUSPENDED,
      toStatus: LeaderStatus.ACTIVE,
      operatorAdminId: null,
    });
  });

  /**
   * ⭐ P1-4（2026-12-03）：**L17 申请成为团长不再继承邀请人**
   *
   * 为什么这条必须单独钉住：改前「同楼邀请人」会被写成新团长的
   * `ab_user.team_leader_id`，于是他的自购单归**邀请人** —— 他自己工作台看不见、
   * 自购返点无从谈起，而三处判据（归属 / 可见范围 / 计佣）各自看着都正常。
   * 这里断言的是**写库入参**（`teamLeaderId` 必须是 `null` 这个常量），
   * 因为行为侧的差别要等到他下单才显现，且那时已经有别的用例在测。
   *
   * ⚠️ 同时钉住「推荐关系不受影响」：`bindOnApply` 仍要收到邀请人 ——
   * 招募统计与「这单归谁」是两件事，切开的只能是后者。
   */
  it('L17 申请成为团长 ⇒ `ab_user.team_leader_id` **一律清空**（不继承邀请人）', async () => {
    const { manager } = makeManager();
    const repo = installRepoStub(manager);
    const inviter = {
      id: 3,
      userId: 1200,
      buildingId: 1,
      realName: '同楼邀请人',
      status: LeaderStatus.ACTIVE,
    };
    const { svc, inviteService } = makeTeamLeaderService(manager, null, {
      inviter: { inviterLeaderId: inviter.id, inviterUserId: null },
    });

    await svc.apply(1002, {
      buildingId: 1,
      phone: '13800001002',
      realName: '王芳',
      agreementVersion: 'v1.0',
    } as never);

    // ① 写库入参：楼改新楼、跟随团长为 null（**不是**邀请人的 id）
    expect(repo.update).toHaveBeenCalledWith(1002, {
      buildingId: 1,
      teamLeaderId: null,
    });
    // ② 推荐关系照旧落库（邀请人 #3 仍在 `bindOnApply` 的入参里）
    expect(inviteService.bindOnApply).toHaveBeenCalledWith(
      1002,
      1003,
      LeaderLevel.TRAINEE,
      { inviterLeaderId: inviter.id, inviterUserId: null },
      manager,
    );
  });

  it('L20 本人退出 ⇒ 一行 `1 → 2`（退出之后交付的单不再发佣金）', async () => {
    const { manager, saved } = makeManager();
    const { svc } = makeTeamLeaderService(manager, { ...LEADER });

    await svc.quit(1111, { reason: '换工作' } as never);

    const rows = statusRows(saved);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      teamLeaderId: 6,
      fromStatus: LeaderStatus.ACTIVE,
      toStatus: LeaderStatus.SUSPENDED,
      operatorAdminId: null,
    });
    expect(String(rows[0].reason)).toContain('换工作');
  });

  it('L20 退出 · 并发**打空** ⇒ 不写留痕 + 报错（不返回「已退出」的假成功）', async () => {
    const { manager, saved } = makeRacedManager();
    const { svc } = makeTeamLeaderService(manager, { ...LEADER });

    await expect(svc.quit(1111, { reason: '并发场景' } as never)).rejects.toThrow(/并发修改/);

    expect(statusRows(saved)).toHaveLength(0);
  });
});

describe('写点 · promotion（C2 见习到期跑批）', () => {
  it('见习 30 天未促单 ⇒ 停职并留痕，`changed_at` 取跑批时刻（不是逐人 `new Date()`）', async () => {
    const { manager, saved } = makeManager();
    const dataSource = {
      transaction: jest.fn(async (cb: (m: unknown) => Promise<unknown>) => cb(manager)),
    };
    const leaderRepo = {
      find: jest.fn(async () => [
        {
          ...LEADER,
          id: 7,
          level: LeaderLevel.TRAINEE,
          status: LeaderStatus.ACTIVE,
          lastOrderAt: null,
          createdAt: new Date('2026-10-01T00:00:00.000Z'),
        },
      ]),
    };
    const svc = new LeaderPromotionService(
      dataSource as never, // dataSource
      leaderRepo as never, // leaderRepo
      {} as never, // inviteService
      {} as never, // levelService
      {} as never, // bizConfig
      {
        notify: jest.fn(async () => {
          throw new Error('模板未配置');
        }),
      } as never, // message（跑批通知失败不得中断跑批）
    );

    const at = new Date('2026-12-02T03:00:00.000+08:00');
    const ids = await svc.expireTrainees(30, at);

    expect(ids).toEqual([7]);
    const rows = statusRows(saved);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      teamLeaderId: 7,
      fromStatus: LeaderStatus.ACTIVE,
      toStatus: LeaderStatus.SUSPENDED,
      operatorAdminId: null,
    });
    // ⚠️ 跑批：同一批人必须同一个边界时刻，逐人取 now 会让区间边界与「批次」脱钩
    expect((rows[0].changedAt as Date).getTime()).toBe(at.getTime());
  });
});

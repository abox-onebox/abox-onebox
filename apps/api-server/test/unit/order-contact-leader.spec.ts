import { LeaderStatus } from '@abox/shared-types';

import { OrderService } from '../../src/modules/order/order.service';
import type { Order } from '../../src/database/entities/order.entity';

/**
 * 订单详情 / 40004 的「联系团长」指向谁（2026-12-04）
 *
 * ## 补的是哪一个口子
 * 自购单的 `team_leader_id` **恒 NULL**（自购不计佣、也不写归属），于是
 * `resolveContactLeader` 直接回落 `pickContactLeader` ⇒ 取本楼 **id 最小**的在职团长。
 * 团长自己下单时，若他不是本楼 id 最小的那一位，订单详情就显示
 * 「联系团长：**别人的**手机号」，`cancel()` 的 40004「请联系团长协助」也把他引向别人。
 * 权限本身没错（代退已带 `teamLeaderId == null` 条件）—— 错的是展示与引导。
 *
 * ## ⚠️ 用例 ② 是防「顺序搞反」的那一条
 * **团长可以参别人的团**（他自己的 `ab_user.team_leader_id` 指向另一位团长），这时他是
 * **买方**：单上带着归属团长的 `team_leader_id`，联系人必须是**归属团长**。
 * 若把「本人」放在「归属」前面，这类订单的联系人会变成买家自己 —— 用例 ② 会转红。
 *
 * ## 反向自证
 * · 删掉「② 本人」那一段（恢复成本批之前的单行 `return pickContactLeader(...)`）
 *   ⇒ **只有 ① 红**（自购单回落到 id 最小的别人），② ③ 仍绿；
 * · 把「② 本人」提到「① 归属」前面 ⇒ **只有 ② 红**，① ③ 仍绿。
 *   两次红的是不同用例，说明三条各自钉住一个顺序位，不存在互相顶替。
 */

/** `ab_team_leader` 行（本文件只用到这四个字段） */
type LeaderRow = {
  id: number;
  userId: number;
  buildingId: number;
  status: number;
  realName: string;
  phone: string;
};

/** 本楼四位团长：id 3 最小、6 是「本人」、8 是另一位团长的归属、9 已停职 */
const LEADERS: LeaderRow[] = [
  {
    id: 3,
    userId: 1112,
    buildingId: 4,
    status: LeaderStatus.ACTIVE,
    realName: '王三',
    phone: '13900000003',
  },
  {
    id: 6,
    userId: 1111,
    buildingId: 4,
    status: LeaderStatus.ACTIVE,
    realName: '李六',
    phone: '13900000006',
  },
  {
    id: 8,
    userId: 1113,
    buildingId: 4,
    status: LeaderStatus.ACTIVE,
    realName: '赵八',
    phone: '13900000008',
  },
  {
    id: 9,
    userId: 1114,
    buildingId: 4,
    status: LeaderStatus.SUSPENDED,
    realName: '钱九',
    phone: '13900000009',
  },
];

/** 只构造本文件用到的四列（其余列由实体默认值兜底，判据不读） */
function makeOrder(o: {
  userId: number;
  teamLeaderId: number | null;
  buildingId: number | null;
}): Order {
  return o as unknown as Order;
}

/**
 * 构造服务：`OrderService` 的 22 个构造参数里本文件只触达第 7 个（`leaderRepo`）。
 * 其余给 `{}` —— 若判据意外用到它们，会以「不是函数」当场炸掉，而不是静默通过。
 */
function makeService() {
  const leaderRepo = {
    find: jest.fn(async (o: { where: { buildingId?: number; id?: number } }) => {
      if (o?.where?.id != null) return LEADERS.filter((l) => l.id === Number(o.where.id));
      return LEADERS.filter((l) => l.buildingId === Number(o?.where?.buildingId));
    }),
    findOne: jest.fn(
      async (o: { where: { userId?: number; id?: number } }) =>
        LEADERS.find(
          (l) => l.userId === Number(o?.where?.userId) || l.id === Number(o?.where?.id),
        ) ?? null,
    ),
  };

  const svc = new OrderService(
    {} as never, // orderRepo
    {} as never, // paymentLogRepo
    {} as never, // refundRepo
    {} as never, // balanceRepo
    {} as never, // userRepo
    {} as never, // buildingRepo
    leaderRepo as never, // leaderRepo ← 唯一被用到
    {} as never, // assignmentRepo
    {} as never, // setMealItemRepo
    {} as never, // itemRepo
    {} as never, // supplierRepo
    {} as never, // dataSource
    {} as never, // bizConfig
    {} as never, // leaderLookup
    {} as never, // wxPay
    {} as never, // commission
    {} as never, // promotion
    {} as never, // refundService
    {} as never, // ratingService
    {} as never, // payee
    {} as never, // couponService
    {} as never, // availability
  );

  return { svc, leaderRepo };
}

/** `resolveContactLeader` 是私有方法：按签名取一个类型安全的调用器（不用 `any`） */
function contactOf(svc: OrderService, order: Order) {
  return (
    svc as unknown as { resolveContactLeader(o: Order): Promise<LeaderRow | null> }
  ).resolveContactLeader(order);
}

describe('resolveContactLeader（归属 → 本人 → 本楼回落）', () => {
  it('① 自购单（teamLeaderId=NULL，下单人就是团长本人）⇒ 联系人 = 本人，不是 id 最小的别人', async () => {
    const { svc } = makeService();

    const hit = await contactOf(
      svc,
      makeOrder({ userId: 1111, teamLeaderId: null, buildingId: 4 }),
    );

    expect(hit?.id).toBe(6);
    expect(hit?.realName).toBe('李六');
  });

  it('② 团长参别人的团（归属指向 8）⇒ 联系人 = **归属团长 8**，不是下单人自己', async () => {
    const { svc } = makeService();

    // 下单人 1111 自己也是团长（id 6）—— 但他是**买方**，联系人必须是归属团长
    const hit = await contactOf(svc, makeOrder({ userId: 1111, teamLeaderId: 8, buildingId: 4 }));

    expect(hit?.id).toBe(8);
    expect(hit?.realName).toBe('赵八');
  });

  it('③ 普通用户没选团长 ⇒ 回落本楼 id 最小的在职团长（与改动前逐字一致）', async () => {
    const { svc } = makeService();

    const hit = await contactOf(
      svc,
      makeOrder({ userId: 2001, teamLeaderId: null, buildingId: 4 }),
    );

    // 2001 没有团长档案 ⇒ 走回落；id 3 是本楼最小的在职，9 已停职被排除
    expect(hit?.id).toBe(3);
  });

  it('④ 归属团长已停职 ⇒ 不把停职者的手机号给用户，退回本楼在职（既有口径不变）', async () => {
    const { svc } = makeService();

    const hit = await contactOf(svc, makeOrder({ userId: 2001, teamLeaderId: 9, buildingId: 4 }));

    expect(hit?.id).toBe(3);
  });
});

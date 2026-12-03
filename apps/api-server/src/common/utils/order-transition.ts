/**
 * 「确认收口」时**内存实体**的回写形状 —— 一个函数，三处计佣调用点共用
 *
 * ## 它解决的是一个很具体、很容易再犯的坑
 *
 * 三处计佣调用点（`leader-order.service.ts` 一键分发、`order.service.ts` 自动兜底两处）
 * 都是这个形状：
 *
 * ```ts
 * const upd = await m.createQueryBuilder().update(Order)
 *   .set({ status: COMPLETED, completedAt: at })     // ← 只写了 SQL
 *   .where('id = :id').andWhere('status IN (:...st)').execute();
 * if ((upd.affected ?? 0) === 0) continue;
 * transitioned.push(o);                              // ← o 是**内存旧实体**
 * ```
 *
 * `update()` 走 QueryBuilder 直发 SQL，**不会**回填 `o`：`o.status` 还是 `delivered`、
 * `o.completedAt` 还是旧值或 `undefined`。而佣金判据自 2026-12-03 起要读
 * **确认收口时刻**（`completed_at`）判「那一刻他在不在职」——
 * 不回写的后果是判据拿到 `undefined` ⇒ 退回当下判据 ⇒ **新口径在最主要路径上静默失效**：
 * 不报错、不少写日志、单测若只造 `completed` 的 fixture 也全绿。
 *
 * ## ⛔ 只回写 `completedAt`，**`o.status` 一个字都不许写**（2026-12-03 二次修正）
 *
 * 第一版这里连 `o.status = COMPLETED` 一起回写了，那是**错的**，两个理由：
 *
 * 1. **消费者是 0**：`accrueForOrders` 读的订单字段只有 `userId` / `teamLeaderId` /
 *    `totalAmount` / `quantity` / `mealDate` / `completedAt` —— **从不读 `status`**。
 *    回写它没有任何收益。
 * 2. **代价很实在**：`order.service.ts` 两处审计行拿 `o.status` 记
 *    **「确认前的真实状态」**（`snapshot.fromStatus` / `requestData.fromStatus`）。
 *    先回写再构造 logs ⇒ 审计行变成 `completed → completed`，
 *    「这次是系统替人兜底收口」这条**唯一的机器可判证据**就假了
 *    （`order:edges` 只对账「哪些边声明了」，查不出「某一行记错了边」）。
 *
 * 而且这两处的 accrue 与 logs 顺序**天然不同**（一处在 logs 之后、一处在之前），
 * 同一份回写代码在一处安全、一处不安全 —— 这本身就说明 `o.status` 回写不该存在。
 * 正确顺序（调用点照此写）：**先取局部 `const fromStatus = o.status;` → 用它构造 logs
 * → 再 `stampCompletedAt(o, at)` → 最后 push**。取局部变量是为了让「后来有人再加回写」
 * 也污染不到已经算好的审计值。
 *
 * ## 为什么做成函数而不是每处写两行
 *
 * 三处各写一遍 `o.completedAt = at` 就是同一件事实的三份表述，下一批加字段必漏一处，
 * 而漏的那处照样不报错。收成一个函数之后，调用点只剩「我给的是这次推进成功的行」
 * 这一个决定，字段怎么回写不存在第二种写法。
 *
 * ⚠️ 它**不做幂等/条件判断**：该不该推进已经由 `affected` 判死（`affected === 0` 的行
 *    必须在调用本函数**之前** `continue` 掉）。本函数只负责「推进成功之后，
 *    内存实体必须与刚写的 SQL 同值」。
 */

import type { Order } from '../../database/entities/order.entity';

/**
 * 把刚被 `UPDATE` 推进为 `completed` 的订单的**确认收口时刻**回写到内存实体
 * （原对象就地修改并返回；**不碰 `status`**，理由见文件头 ⛔ 那段）
 *
 * @param order 本次真正推进成功的那一行（`affected > 0`）
 * @param at    本次收口时刻 —— 与写进 SQL 的 `completed_at` **必须同一个变量**
 *              （不是「再取一次 now」，那样会得到几毫秒差，判据与账本就对不上了；
 *              也不是字面量：三处调用点的时钟变量分别是 `now` / `at`，
 *              写成字面量会让「同一批单时间戳不一致」这类问题查不出来）
 * @returns `order` 本身（便于 `transitioned.push(stampCompletedAt(o, at))`）
 *
 * ⚠️ `at` 非法时**抛错**而不是兜底成 `new Date()`：收口时刻决定「那一刻他在不在职」，
 *    兜底成当前时刻会把一笔「停职前交付」的单判成「停职后」，静默少发合法佣金。
 */
export function stampCompletedAt(order: Order, at: Date): Order {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) {
    throw new Error(
      `stampCompletedAt: 确认收口时刻非法（${String(at)}）—— ` +
        '它必须与写进 `ab_order.completed_at` 的值是同一个 Date 变量，不许缺省成当前时刻',
    );
  }
  order.completedAt = at;
  return order;
}

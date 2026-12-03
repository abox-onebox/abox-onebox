/**
 * 团长「确认交付」的准入判据（L9 的唯一 JS 表述）
 *
 * ## 为什么单独成文件
 * 判据要能被单测直接钉住。放在 `leader-order.service.ts` 里的话，import 它会连带拉起
 * NestJS 的 `@Injectable()` / `@InjectRepository()` 装饰器与整条依赖链，
 * 单测为了断言一个布尔函数得先造一个容器 —— 那种测试迟早会被跳过。
 *
 * ## ⭐ 口径（2026-12-03 业务决策变更：由「状态门槛」改为「时间门槛」）
 *
 * **交付日已到即可确认**，不再要求订单先被别人标成 `delivered`。
 *
 * 旧口径（2026-10-08 裁决 · BE-01）只认 `delivered`，本意是「防止货没到就确认、
 * 团长提前拿佣金」。但它把确认权完全交给了「后台有没有点过出餐 / 配送 / 送达」——
 * 那三步全靠人工，没人点就永久停在 `cut_off`，而团长连自己的单都确认不了。
 * 生产实测：25 笔订单卡在已截单，最早跨了一个多月，用户端与团长页一直显示未完结。
 *
 * 团长的确认本来就是「我亲手把东西发到工位了」这个事实最可靠的来源，
 * 所以判据改成**时间**（交付日已过/当天）而不是**状态**（别人点没点过）。
 * 「提前拿佣金」的风险仍然封着：未来单（`mealDate > 今天`）一律不可确认。
 *
 * ## 三处必须一致（改任意一处都要同步全部）
 *   ① 本文件（JS 实现，端上按钮亮不亮 / SQL 的条件都照它）；
 *   ② `order-state-machine.ts` 的 `ORDER_TRANSITIONS` —— 允许确认的状态必须等于
 *      「`ORDER_TRANSITIONS[from]` 含 `COMPLETED` 的那些 `from`」；
 *      门禁 `order:edges` 机械对账，**只改一边必红**；
 *   ③ `leader-order.service.ts` L9 的 SQL（`status IN (...) AND mealDate <= :today`）。
 *      JS 与 SQL 无法共用实现，故由单测同时钉住函数与常量。
 *
 * ⚠️ **与「自动确认」不是一回事**：`auto-confirm.task` 仍只推进 `delivered`，
 *    对卡在更前面的单只告警、**不猜**（fail-closed）。本判据只服务**人工**确认路径。
 */
import { OrderStatus } from '@abox/shared-types';

/**
 * 允许被团长确认的源状态。
 *
 * 排除项及理由：
 *   · `pending_pay` —— 钱没付，不构成交付；
 *   · `completed` / `cancelled` / `refunded` —— 终态，重复确认无意义且会重复计佣；
 *   · `refund_applying` / `refunding` —— 退款流程中的单不该被确认成交付。
 */
export const CONFIRMABLE_FROM_STATUSES: OrderStatus[] = [
  OrderStatus.PAID,
  OrderStatus.CUT_OFF,
  OrderStatus.COOKED,
  OrderStatus.DELIVERING,
  OrderStatus.DELIVERED,
];

/**
 * 团长此刻能否确认这一单。
 *
 * @param status   订单当前状态
 * @param mealDate 交付日（`YYYY-MM-DD`，北京时间）
 * @param today    今天（`YYYY-MM-DD`，北京时间）—— 由调用方给，便于测试注入
 *
 * 两个条件缺一不可：状态允许 **且** 交付日已到。
 */
export function canLeaderConfirm(status: string, mealDate: string, today: string): boolean {
  return CONFIRMABLE_FROM_STATUSES.includes(status as OrderStatus) && mealDate <= today;
}

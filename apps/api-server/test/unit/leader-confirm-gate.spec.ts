import { OrderStatus } from '@abox/shared-types';

import {
  canLeaderConfirm,
  CONFIRMABLE_FROM_STATUSES,
} from '../../src/modules/order/leader-confirm-gate';
import { ORDER_TRANSITIONS } from '../../src/modules/order/order-state-machine';

/**
 * 团长「确认交付」准入判据（2026-12-03 由状态门槛改为时间门槛）
 *
 * 为什么值得单独测：这个判据直接决定**佣金能不能计出来**。
 * 放宽得太松 → 没送达的单被确认、提前计佣；收得太紧 → 订单永久卡在已截单
 * （生产实测 25 笔，最早跨一个多月，用户端一直显示未完结）。
 */
describe('团长确认交付准入（canLeaderConfirm）', () => {
  const TODAY = '2026-12-03';
  const PAST = '2026-11-30';
  const FUTURE = '2026-12-04';

  describe('交付日已到：截单后的每个阶段都能确认', () => {
    // 这五个状态正是「后台没人点就永远卡住」的那条链，缺一个就留一个死角
    it.each([
      OrderStatus.PAID,
      OrderStatus.CUT_OFF,
      OrderStatus.COOKED,
      OrderStatus.DELIVERING,
      OrderStatus.DELIVERED,
    ])('%s + 往期 → 可确认', (status) => {
      expect(canLeaderConfirm(status, PAST, TODAY)).toBe(true);
    });

    it('交付日 **等于** 今天也可以确认（当天送到当天点）', () => {
      expect(canLeaderConfirm(OrderStatus.DELIVERED, TODAY, TODAY)).toBe(true);
    });
  });

  describe('时间闸：未来单一律不可确认', () => {
    // 放宽状态集合后，「提前拿佣金」这条风险全靠这个时间闸封住。
    // 去掉它，任何人拿明天的单号就能立刻套出一笔佣金。
    it.each([
      OrderStatus.PAID,
      OrderStatus.CUT_OFF,
      OrderStatus.COOKED,
      OrderStatus.DELIVERING,
      OrderStatus.DELIVERED,
    ])('%s + 未来 → 拒绝', (status) => {
      expect(canLeaderConfirm(status, FUTURE, TODAY)).toBe(false);
    });
  });

  describe('状态闸：不可交付的状态即便交付日已到也拒绝', () => {
    it.each([
      // 钱没付，不构成交付
      OrderStatus.PENDING_PAY,
      // 终态：重复确认无意义，且会重复计佣
      OrderStatus.COMPLETED,
      OrderStatus.CANCELLED,
      OrderStatus.REFUNDED,
      // 退款流程中：不该被确认成「已交付」
      OrderStatus.REFUND_APPLYING,
      OrderStatus.REFUNDING,
    ])('%s → 拒绝', (status) => {
      expect(canLeaderConfirm(status, PAST, TODAY)).toBe(false);
    });
  });

  it('未知状态串不抛错、判拒绝（状态机升级时不至于炸掉整个列表）', () => {
    expect(canLeaderConfirm('zzz_unknown', PAST, TODAY)).toBe(false);
  });

  /**
   * ⭐ 这条是注释里那句「三处必须一致」的机械版本。
   *
   * 若只改 `CONFIRMABLE_FROM_STATUSES` 不改 `ORDER_TRANSITIONS`，
   * 状态机就会「声明不允许、实现却在写」—— 门禁 `order:edges` 也会红。
   * 反过来（改了声明没改这里）则会出现「状态机允许、按钮却是灰的」。
   */
  it('与 ORDER_TRANSITIONS 的声明边集双向相等（不允许只改一边）', () => {
    const declaredFrom = Object.entries(ORDER_TRANSITIONS)
      .filter(([, to]) => to.includes(OrderStatus.COMPLETED))
      .map(([from]) => from)
      .sort();

    expect([...CONFIRMABLE_FROM_STATUSES].sort()).toEqual(declaredFrom);
  });
});

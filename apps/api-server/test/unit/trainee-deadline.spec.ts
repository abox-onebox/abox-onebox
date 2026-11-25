/**
 * `traineeDeadline()` 单测 —— 见习到期「唯一算法」的锁
 *
 * ## 为什么这个函数必须有单测
 *
 * 2026-11-25 之前，这套算法在 `expireTrainees()`（停职）与 `warnExpiringTrainees()`
 * （订阅预警）里**各写了一遍**，只靠注释约束「两处必须同源」。当天给团长端加
 * 「见习还剩几天」倒计时时，端上若再算一份就是第三份 —— 三份里任何一份漂移，
 * 都会变成「横幅说还剩 5 天、其实今天已经停职」这种谁也解释不清的分裂。
 *
 * 抽出后，**停职 / 预警 / 端上倒计时三处共用它**，所以它一旦错，错的是三处。
 *
 * ## 时区
 *
 * `toBjIso()` 与 `todayBj()` 内部都做固定的 +08:00 平移，**与运行机器时区无关**，
 * 故本文件所有入参都显式带 `+08:00`，在 UTC 机器上跑结果一致。
 */
import {
  TRAINEE_EXPIRE_DAYS,
  TRAINEE_WARN_DAYS,
  traineeDeadline,
} from '../../src/modules/team-leader/promotion.service';

/** 构造「北京某天上午 10 点」的时刻（跑批在 03:00，用 10:00 避免贴边歧义） */
const at = (bjDate: string): Date => new Date(`${bjDate}T10:00:00+08:00`);

describe('traineeDeadline · 见习到期基准', () => {
  it('常量自证：见习期 30 天、预警提前 7 天（改动须同步文档与运营口径）', () => {
    expect(TRAINEE_EXPIRE_DAYS).toBe(30);
    expect(TRAINEE_WARN_DAYS).toBe(7);
  });

  it('从未出单 ⇒ 起算点取 `createdAt`', () => {
    const d = traineeDeadline(
      { createdAt: '2026-11-01T04:00:00+08:00', lastOrderAt: null },
      at('2026-11-20'),
    );
    expect(d).toEqual({ anchorDate: '2026-11-01', deadline: '2026-12-01', daysLeft: 11 });
  });

  it('出过单 ⇒ 起算点取 `lastOrderAt`（压过 createdAt）', () => {
    const d = traineeDeadline(
      { createdAt: '2026-10-01T04:00:00+08:00', lastOrderAt: '2026-11-01T04:00:00+08:00' },
      at('2026-11-20'),
    );
    expect(d?.anchorDate).toBe('2026-11-01');
    expect(d?.deadline).toBe('2026-12-01');
  });

  it('⭐ 恰好剩 7 天 ⇒ daysLeft === TRAINEE_WARN_DAYS（订阅预警的唯一触发点）', () => {
    const d = traineeDeadline({ createdAt: '2026-11-01T04:00:00+08:00' }, at('2026-11-24'));
    expect(d?.daysLeft).toBe(TRAINEE_WARN_DAYS);
  });

  it('⭐ 恰好满 30 天 ⇒ daysLeft === 0（当天 03:00 跑批停职）', () => {
    const d = traineeDeadline({ createdAt: '2026-11-01T04:00:00+08:00' }, at('2026-12-01'));
    expect(d?.daysLeft).toBe(0);
  });

  it('已过期 ⇒ daysLeft 为负（正常流程下此时应已停职，不应再出现在 ACTIVE 名单）', () => {
    const d = traineeDeadline({ createdAt: '2026-11-01T04:00:00+08:00' }, at('2026-12-05'));
    expect(d?.daysLeft).toBe(-4);
  });

  it('⭐⭐ 负控：同一天的不同时刻必须得到**相同**结果（不能用毫秒取整）', () => {
    // 旧实现用 `anchor < now - 30*24h`：同一天 23:50 出的单，在次日 03:00 会被多留一天，
    // 而预警按日期算「恰好剩 7 天」已在 7 天前发出 —— 用户被告知 11-18 失效，实际 11-19 才停职。
    const midnight = traineeDeadline({ createdAt: '2026-11-01T00:10:00+08:00' }, at('2026-12-01'));
    const lateNight = traineeDeadline({ createdAt: '2026-11-01T23:50:00+08:00' }, at('2026-12-01'));
    expect(midnight?.anchorDate).toBe('2026-11-01');
    expect(lateNight?.anchorDate).toBe('2026-11-01');
    expect(midnight?.daysLeft).toBe(lateNight?.daysLeft);
    // 反向自证：两个 Date 的毫秒差确实存在（否则本用例是空转，证明不了什么）
    expect(new Date('2026-11-01T23:50:00+08:00').getTime()).not.toBe(
      new Date('2026-11-01T00:10:00+08:00').getTime(),
    );
  });

  it('`expireDays` 可注入（跑批测试用短周期）', () => {
    const d = traineeDeadline({ createdAt: '2026-11-01T04:00:00+08:00' }, at('2026-11-01'), 7);
    expect(d?.deadline).toBe('2026-11-08');
    expect(d?.daysLeft).toBe(7);
  });

  it('起算点两字段都缺 ⇒ null（不编造一个「今天」）', () => {
    expect(traineeDeadline({}, at('2026-11-20'))).toBeNull();
    expect(traineeDeadline({ createdAt: null, lastOrderAt: null }, at('2026-11-20'))).toBeNull();
  });

  it('⚠️ 非法日期 ⇒ null 而不是抛异常（脏数据不该让工作台 500）', () => {
    // toBjIso 内部调 toISOString，对 Invalid Date 会抛 RangeError —— 必须在这里挡掉
    expect(() => traineeDeadline({ createdAt: 'not-a-date' }, at('2026-11-20'))).not.toThrow();
    expect(traineeDeadline({ createdAt: 'not-a-date' }, at('2026-11-20'))).toBeNull();
  });

  it('接受 Date 对象（DAO 出参形态）与字符串两种入参', () => {
    const viaStr = traineeDeadline({ createdAt: '2026-11-01T04:00:00+08:00' }, at('2026-11-20'));
    const viaDate = traineeDeadline(
      { createdAt: new Date('2026-11-01T04:00:00+08:00') },
      at('2026-11-20'),
    );
    expect(viaDate).toEqual(viaStr);
  });
});

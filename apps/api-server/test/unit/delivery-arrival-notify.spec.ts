import { DeliveryStatus } from '@abox/shared-types';

import { DeliveryService } from '../../src/modules/delivery/delivery.service';

/**
 * 送达通知的**收件人规则**与**团长群文案**（2026-12-09）
 *
 * 这两件事都有过真实错法，必须钉住：
 *
 * 1. **收件人曾等于操作人自己** —— 发 `@all`，而应用可见范围只有点按钮的员工一人，
 *    于是「点了货已到楼 → 自己收到一条已送达」。所以这里第一条断言就是「排除自己」。
 * 2. **团长群文案必须从库里渲染** —— 未送达时不能返回「已到达」文案，否则团长
 *    以为货到了，跑到楼下去等。
 *
 * ⚠️ 直接调 private 方法（`as never` 收窄）：`notifyArrived` / `arrivalAudience`
 *    是内部实现，但它们的规则本身就是被测对象；绕 `completeAll` 去测会引入
 *    大量与本主题无关的 mock（推进循环、订单联动），断言会被噪音淹没。
 */

const ARRIVED_REC = {
  id: 9,
  mealDate: '2026-12-09',
  buildingGroupId: 3,
  status: DeliveryStatus.ARRIVED,
  actualAt: new Date('2026-12-09T03:32:00.000Z'),
  totalQuantity: 23,
};

function mkSvc(opts: {
  admins?: Array<{ id: number; wecomUserId?: string | null }>;
  tpl?: { enabled: number; groupContent: string | null } | null;
  rec?: Record<string, unknown> | null;
  group?: { name: string } | null;
  notifyEnabled?: boolean;
}) {
  const emitted: Array<{ content: string; toUser?: string | null }> = [];
  const rec = opts.rec === undefined ? ARRIVED_REC : opts.rec;

  const deliveryRepo = { findOne: jest.fn(async () => (rec === null ? null : { ...rec })) };
  const groupRepo = { findOne: jest.fn(async () => opts.group ?? null) };
  const templateRepo = { findOne: jest.fn(async () => opts.tpl ?? null) };
  const adminRepo = { find: jest.fn(async () => opts.admins ?? []) };
  const notify = {
    enabled: opts.notifyEnabled ?? true,
    entryUrl: 'https://staff.xunlizhinian.cn/entry',
    emit: jest.fn(async (content: string, toUser?: string | null) => {
      emitted.push({ content, toUser });
      return { ok: true };
    }),
    // L1 协议入口：用真实渲染器把 Payload 降级成正文，让下面针对文案的断言仍有效
    emitNotice: jest.fn(
      async (
        payload: import('../../src/modules/wecom-kb/notice-format').NoticePayload,
        toUser?: string | null,
      ) => {
        const { buildNotice, renderAppMarkdown } =
          await import('../../src/modules/wecom-kb/notice-format');
        emitted.push({ content: renderAppMarkdown(buildNotice(payload)), toUser });
        return { ok: true };
      },
    ),
  };

  const svc = new DeliveryService(
    null as never,
    deliveryRepo as never,
    null as never,
    groupRepo as never,
    null as never,
    null as never,
    templateRepo as never,
    notify as never,
    adminRepo as never,
    // 楼级到达仓储 + 楼名：本 spec 只测通知规则，不走楼级送达
    null as never,
    null as never,
  );
  return { svc, emitted, notify, deliveryRepo, adminRepo };
}

/**
 * private 方法的访问口
 *
 * ⛔ 不能写成 `svc as never as DeliveryService & { notifyArrived: Function }`：
 *    交叉类型里同名成员一处 private、一处 public 会把整个类型收敛成 `never`，
 *    报错还很难看懂（TS2339 "does not exist on type 'never'"）。
 */
type SvcInternals = {
  notifyArrived: (
    rec: Record<string, unknown>,
    opts: {
      groupName: string | null;
      buildingName?: string | null;
      quantity?: number;
      arrivedAt?: Date | null;
      operatorId?: number | null;
    },
  ) => Promise<void>;
  arrivalAudience: (operatorId?: number | null) => Promise<string[]>;
};

const internals = (svc: DeliveryService): SvcInternals => svc as unknown as SvcInternals;

describe('送达通知收件人：排除操作人本人', () => {
  it('只发给「除操作人外」绑了企微身份的成员', async () => {
    const { svc } = mkSvc({
      admins: [
        { id: 28, wecomUserId: 'KeChangXue' },
        { id: 30, wecomUserId: 'YunYing01' },
      ],
    });
    const ids = await internals(svc).arrivalAudience(28);
    expect(ids).toEqual(['YunYing01']);
  });

  it('⛔ 可见范围只有操作人一人 ⇒ 收件人为空（这正是线上的现状）', async () => {
    const { svc } = mkSvc({ admins: [{ id: 28, wecomUserId: 'KeChangXue' }] });
    const ids = await internals(svc).arrivalAudience(28);
    expect(ids).toEqual([]);
  });

  it('收件人为空时**不发**，且不调用通道（不能退化成 @all）', async () => {
    const { svc, emitted, notify } = mkSvc({ admins: [{ id: 28, wecomUserId: 'KeChangXue' }] });
    await internals(svc).notifyArrived(ARRIVED_REC, { groupName: '国贸三期 A 座', operatorId: 28 });
    expect(notify.emit).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
  });

  it('多个收件人用 | 拼接；同一企微身份只算一次（防同人收两条）', async () => {
    const { svc, emitted } = mkSvc({
      admins: [
        { id: 28, wecomUserId: 'KeChangXue' },
        { id: 30, wecomUserId: 'YunYing01' },
        { id: 31, wecomUserId: ' YunYing01 ' },
      ],
    });
    await internals(svc).notifyArrived(ARRIVED_REC, { groupName: '国贸三期 A 座', operatorId: 28 });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].toUser).toBe('YunYing01');
  });

  it('空串 / 纯空格的 wecom_userid 不算收件人', async () => {
    const { svc } = mkSvc({
      admins: [
        { id: 28, wecomUserId: 'KeChangXue' },
        { id: 30, wecomUserId: '' },
        { id: 31, wecomUserId: '   ' },
      ],
    });
    const ids = await internals(svc).arrivalAudience(28);
    expect(ids).toEqual([]);
  });

  it('操作人未知（无登录态）时不能误发给自己：只发绑定成员，不退化 @all', async () => {
    const { svc, emitted } = mkSvc({
      admins: [{ id: 30, wecomUserId: 'YunYing01' }],
    });
    await internals(svc).notifyArrived(ARRIVED_REC, {
      groupName: '国贸三期 A 座',
      operatorId: null,
    });
    expect(emitted[0].toUser).toBe('YunYing01');
    expect(emitted[0].toUser).not.toBe('@all');
  });

  it('L1 协议文案：状态前置 + 楼群/份数/到达时刻对齐 + 操作收敛成单一动作', async () => {
    const { svc, emitted, notify } = mkSvc({ admins: [{ id: 30, wecomUserId: 'YunYing01' }] });
    await internals(svc).notifyArrived(ARRIVED_REC, { groupName: '国贸三期 A 座', operatorId: 28 });
    const c = emitted[0].content;
    // 状态前置：第一行就是 [完成]，扫一眼即知送达
    expect(c.split('\n')[0]).toContain('[完成]');
    expect(c).toContain('国贸三期 A 座');
    expect(c).toContain('23 份');
    // 操作指引收敛成动作按钮，不再是一段操作说明混在正文里
    expect(c).toContain('复制团长群文案');
    expect(notify.emitNotice).toHaveBeenCalledTimes(1);
    expect(notify.emit).not.toHaveBeenCalled();
  });

  it('通道未配置 ⇒ 直接返回，连收件人都不查', async () => {
    const { svc, adminRepo, notify } = mkSvc({ notifyEnabled: false });
    await internals(svc).notifyArrived(ARRIVED_REC, { groupName: '国贸三期 A 座', operatorId: 28 });
    expect(adminRepo.find).not.toHaveBeenCalled();
    expect(notify.emit).not.toHaveBeenCalled();
  });
});

describe('团长群文案：leaderCopy', () => {
  const TPL = {
    enabled: 1,
    groupContent:
      '【ABox 送达提醒】{{mealDate}} 的午餐已于 {{arriveTime}} 送达 {{buildingName}} 楼下，共 {{quantity}} 份。',
  };

  it('按模板渲染，四个变量全部替换，不残留 {{...}}', async () => {
    const { svc } = mkSvc({ tpl: TPL, group: { name: '国贸三期 A 座' } });
    const r = await svc.leaderCopy(9);
    expect(r.enabled).toBe(true);
    expect(r.text).toContain('国贸三期 A 座');
    expect(r.text).toContain('23 份');
    expect(r.text).toContain('2026-12-09');
    expect(r.text).not.toMatch(/\{\{/);
  });

  it('⛔ 未送达 ⇒ 不给文案（绝不能让人复制出「已送达」去误导团长）', async () => {
    const { svc } = mkSvc({
      tpl: TPL,
      group: { name: '国贸三期 A 座' },
      rec: { ...ARRIVED_REC, status: DeliveryStatus.EN_ROUTE },
    });
    const r = await svc.leaderCopy(9);
    expect(r.enabled).toBe(false);
    expect(r.text).toBe('');
    expect(r.note).toContain('还未送达');
  });

  it('已送达但缺少实际到达时刻 ⇒ 同样不给（不拿「刚刚」凑数）', async () => {
    const { svc } = mkSvc({
      tpl: TPL,
      group: { name: '国贸三期 A 座' },
      rec: { ...ARRIVED_REC, actualAt: null },
    });
    const r = await svc.leaderCopy(9);
    expect(r.enabled).toBe(false);
    expect(r.text).toBe('');
  });

  it('模板被关掉 ⇒ enabled=false 并说明原因（不是抛错）', async () => {
    const { svc } = mkSvc({ tpl: { ...TPL, enabled: 0 }, group: { name: '国贸三期 A 座' } });
    const r = await svc.leaderCopy(9);
    expect(r.enabled).toBe(false);
    expect(r.note).toContain('未启用');
  });

  it('模板正文为空 ⇒ enabled=false', async () => {
    const { svc } = mkSvc({ tpl: { enabled: 1, groupContent: '   ' }, group: { name: 'x' } });
    const r = await svc.leaderCopy(9);
    expect(r.enabled).toBe(false);
    expect(r.note).toContain('为空');
  });

  it('配送单不存在 ⇒ 抛 30017（不是返回空文案）', async () => {
    const { svc } = mkSvc({ rec: null });
    await expect(svc.leaderCopy(9)).rejects.toMatchObject({ code: 30017 });
  });
});

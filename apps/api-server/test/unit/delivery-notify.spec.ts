import { DeliveryNotifyService } from '../../src/modules/delivery/delivery-notify.service';
import { WecomAppNotifyService } from '../../src/providers/wecom-app-notify/wecom-app-notify.service';

/**
 * 现场通知的**通道选择**（2026-12-09 从群机器人改为「应用消息优先」）
 *
 * ## 本文件钉住的四件事
 *   ① 应用消息可用 ⇒ 走应用消息，且**群通道一次都不许被调用**（否则同一件事响两遍）；
 *   ② 应用消息不可用、群可用 ⇒ 退回群（配置没迁移时不至于静默失联）；
 *   ③ 两者都不可用 ⇒ `skipped`，**不抛错**（通知不是业务前提）；
 *   ④ 收件人：不指定时 `@all`；指定了就发给他（异常回执定向回上报人）。
 *
 * ## 为什么必须断言「群没被调用」
 * 只断言「应用消息被调用了」抓不到重复推送 —— 那正是最伤人的形态：员工在私聊里
 * 收到一条，群里又响一条，于是所有人开始屏蔽这个应用。
 *
 * ## ⚠️ 为什么用 markdown 而不是 text
 * 异常上报的文案里写了 `**现场异常 · 缺份数**` 和 `> 楼群：…`。按 text 下发会把星号
 * 原样打出来；按 markdown 下发才是加粗与引用。故这里断言走的是 `sendMarkdown`。
 */

/** 造一个只记录调用、不发请求的 token 服务 */
function makeTokens(result: { ok: boolean; errcode?: number; errmsg?: string } = { ok: true }) {
  const calls: { method: string; toUser: string; content: string; opts?: unknown }[] = [];
  const svc = {
    sendMarkdown: jest.fn(async (toUser: string, content: string, opts?: unknown) => {
      calls.push({ method: 'sendMarkdown', toUser, content, opts });
      return result;
    }),
    sendText: jest.fn(async (toUser: string, content: string) => {
      calls.push({ method: 'sendText', toUser, content });
      return result;
    }),
  };
  return { svc, calls };
}

describe('WecomAppNotifyService', () => {
  const KEYS = ['WECOM_STAFF_AGENT_ID', 'WECOM_STAFF_SECRET'] as const;
  const backup: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of KEYS) backup[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (backup[k] === undefined) delete process.env[k];
      else process.env[k] = backup[k];
    }
  });

  const arm = () => {
    process.env.WECOM_STAFF_AGENT_ID = '1000014';
    process.env.WECOM_STAFF_SECRET = 'secret-for-test';
  };

  it('① 凭据不全 ⇒ enabled=false，且一个请求都不发', async () => {
    delete process.env.WECOM_STAFF_AGENT_ID;
    process.env.WECOM_STAFF_SECRET = 'secret-for-test';
    const { svc: tokens, calls } = makeTokens();
    const s = new WecomAppNotifyService(tokens as never);

    expect(s.enabled).toBe(false);
    const r = await s.send(null, 'hello');
    expect(r).toEqual({ ok: false, skipped: true });
    expect(calls).toHaveLength(0);
  });

  it('② 未指定收件人 ⇒ @all（不是报错、不是空串）', async () => {
    arm();
    const { svc: tokens, calls } = makeTokens();
    const s = new WecomAppNotifyService(tokens as never);

    const r = await s.send(null, '正文');
    expect(r.ok).toBe(true);
    expect(calls[0].toUser).toBe('@all');
  });

  it('③ 指定收件人 ⇒ 原样发给他', async () => {
    arm();
    const { svc: tokens, calls } = makeTokens();
    const s = new WecomAppNotifyService(tokens as never);

    await s.send('KeChangXue', '正文');
    expect(calls[0].toUser).toBe('KeChangXue');
  });

  it('④ 走 markdown（文案里的 **粗体** 才不会露出星号）', async () => {
    arm();
    const { svc: tokens, calls } = makeTokens();
    const s = new WecomAppNotifyService(tokens as never);

    await s.send(null, '**现场异常**');
    expect(calls[0].method).toBe('sendMarkdown');
    expect(calls.map((c) => c.method)).not.toContain('sendText');
  });

  it('⑤ 发送失败 ⇒ ok=false（不许伪装成功）+ 带上 errcode', async () => {
    arm();
    const { svc: tokens } = makeTokens({ ok: false, errcode: 60020, errmsg: 'not allow' });
    const s = new WecomAppNotifyService(tokens as never);

    const r = await s.send(null, '正文');
    expect(r.ok).toBe(false);
    expect(r.skipped).toBeUndefined();
    expect(r.errMsg).toContain('60020');
  });

  it('⑥ 必须用 staff 应用的凭据（不是知识助手应用的）', async () => {
    arm();
    const { svc: tokens, calls } = makeTokens();
    const s = new WecomAppNotifyService(tokens as never);

    await s.send(null, '正文');
    expect(calls[0].opts).toEqual({
      secretEnv: 'WECOM_STAFF_SECRET',
      agentIdEnv: 'WECOM_STAFF_AGENT_ID',
    });
  });
});

describe('DeliveryNotifyService（通道互斥）', () => {
  const make = (appOn: boolean, groupOn: boolean) => {
    const appCalls: string[] = [];
    const groupCalls: string[] = [];
    const app = {
      enabled: appOn,
      send: async (toUser: string | null | undefined, content: string) => {
        appCalls.push(`${toUser ?? '(null)'}|${content}`);
        return { ok: true };
      },
    };
    const group = {
      enabled: groupOn,
      sendMarkdown: async (content: string) => {
        groupCalls.push(content);
        return { ok: true };
      },
    };
    return {
      svc: new DeliveryNotifyService(app as never, group as never),
      appCalls,
      groupCalls,
    };
  };

  it('① 应用消息可用 ⇒ 只走应用，群一次都不调', async () => {
    const { svc, appCalls, groupCalls } = make(true, true);
    expect(svc.enabled).toBe(true);
    const r = await svc.emit('正文');
    expect(r.ok).toBe(true);
    expect(appCalls).toHaveLength(1);
    expect(groupCalls).toHaveLength(0);
  });

  it('② 应用不可用 ⇒ 退回群', async () => {
    const { svc, appCalls, groupCalls } = make(false, true);
    const r = await svc.emit('正文');
    expect(r.ok).toBe(true);
    expect(appCalls).toHaveLength(0);
    expect(groupCalls).toEqual(['正文']);
  });

  it('③ 都不可用 ⇒ skipped，且 enabled=false（调用方可省掉文案拼接）', async () => {
    const { svc, appCalls, groupCalls } = make(false, false);
    expect(svc.enabled).toBe(false);
    const r = await svc.emit('正文');
    expect(r).toEqual({ ok: false, skipped: true });
    expect(appCalls).toHaveLength(0);
    expect(groupCalls).toHaveLength(0);
  });

  it('④ 定向收件人透传到应用通道（异常回执用）', async () => {
    const { svc, appCalls } = make(true, false);
    await svc.emit('正文', 'KeChangXue');
    expect(appCalls).toEqual(['KeChangXue|正文']);
  });

  it('⑤ 群通道忽略收件人（群没有「只发给某人」这个概念）', async () => {
    const { svc, groupCalls } = make(false, true);
    await svc.emit('正文', 'KeChangXue');
    expect(groupCalls).toEqual(['正文']);
  });
});

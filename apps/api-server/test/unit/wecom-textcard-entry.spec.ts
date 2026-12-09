import { DeliveryNotifyService, cardOf } from '../../src/modules/delivery/delivery-notify.service';
import { WecomAppNotifyService } from '../../src/providers/wecom-app-notify/wecom-app-notify.service';
import { WecomTokenService, clipUtf8 } from '../../src/modules/wecom-kb/wecom-token.service';

/**
 * 现场通知的**可点击入口**（2026-12-09）
 *
 * ## 为什么要专门一个 spec
 *
 * 上线后同事反馈「只收到信息，没看到任何可操作的按钮」—— 这是**功能缺失**，
 * 不是文案问题：应用消息只有 `text` / `markdown` 两种是不带跳转的，员工收到后
 * 还得自己回工作台找应用。本 spec 钉住三件事：
 *
 *   ① 默认发的是 **`textcard`**，且 `url` 落在**员工免登域名的 `/entry`**；
 *   ② 入口域名没配 / 显式传 `null` 时**退回 markdown**，绝不发一张点了报错的卡片；
 *   ③ `textcard` 的字段上限按**字节**裁剪，且**不切出 `�`**。
 *
 * ## 为什么断言 `fetch` 的请求体
 *
 * 这条链路的失败是**静默**的：`errcode=0` 只代表「企微收到了」。卡片点不点得开
 * 取决于 `msgtype` 与 `url` 是否真的写对了 —— 只有请求体里能看到。
 */

const ENV_KEYS = [
  'WECOM_CORP_ID',
  'WECOM_STAFF_AGENT_ID',
  'WECOM_STAFF_SECRET',
  'WECOM_STAFF_REDIRECT_URI',
] as const;

/** 造一套「企微正常应答」的 fetch，并把 `message/send` 的请求体收上来 */
function armFetch(result: { errcode?: number; errmsg?: string } = { errcode: 0, errmsg: 'ok' }) {
  const sent: Array<Record<string, unknown>> = [];
  const fn = jest.fn(async (url: unknown, init?: { body?: string }) => {
    if (String(url).includes('/gettoken')) {
      return { json: async () => ({ access_token: 'tk-test', expires_in: 7200 }) };
    }
    if (init?.body) sent.push(JSON.parse(init.body) as Record<string, unknown>);
    return { json: async () => result };
  });
  (global as unknown as { fetch: unknown }).fetch = fn;
  return { sent };
}

/**
 * ⚠️ 环境变量按**文件级**备份/恢复。
 *
 * 曾按 describe 分开管理，结果「凭据不全」那条删掉 `WECOM_STAFF_AGENT_ID` 却不恢复，
 * 后面 describe 全部命中 `enabled=false` —— 那几条**看起来仍然绿**（都是断言 skipped），
 * 但断言的东西已经不是被测对象了。这是最坏的绿：判据还在跑，被测对象跑了。
 */
const envBackup: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) envBackup[k] = process.env[k];
  process.env.WECOM_CORP_ID = 'corp-test';
  process.env.WECOM_STAFF_AGENT_ID = '1000014';
  process.env.WECOM_STAFF_SECRET = 'secret-test';
  process.env.WECOM_STAFF_REDIRECT_URI = 'https://staff.xunlizhinian.cn/wecom-callback';
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (envBackup[k] === undefined) delete process.env[k];
    else process.env[k] = envBackup[k];
  }
});

function makeApp(result?: { errcode?: number; errmsg?: string }) {
  const tokens = new WecomTokenService();
  const app = new WecomAppNotifyService(tokens);
  const sent = armFetch(result).sent;
  return { app, sent };
}

describe('clipUtf8：按字节裁剪且不切碎汉字', () => {
  it('没超上限 ⇒ 原样返回', () => {
    expect(clipUtf8('送达 · A 座', 128)).toBe('送达 · A 座');
  });

  it('超上限 ⇒ 字节数 ≤ 上限，且**不含替换符 `\\uFFFD`**', () => {
    const long = '送达'.repeat(100); // 600 字节
    const out = clipUtf8(long, 128);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(128);
    // ⛔ 一刀切在汉字中间会解出 U+FFFD —— 那是用户可见的乱码
    expect(out.includes('\uFFFD')).toBe(false);
    expect(out.length % 2).toBe(0); // 全是双字词，被切半就会落成奇数
  });

  it('恰好等于上限 ⇒ 不裁剪', () => {
    const s = '一二'; // 6 字节
    expect(clipUtf8(s, 6)).toBe(s);
  });
});

describe('cardOf：markdown 正文改写成卡片字段', () => {
  it('首行进 title，去掉 `**` 与 `>`；其余行去标记后进 description', () => {
    const c = cardOf(
      ['**送达 · 国贸三期 A 座**', '> 23 份 · 11:32 到达', '', '团长群文案已备好'].join('\n'),
      'https://staff.xunlizhinian.cn/entry',
    );
    expect(c.title).toBe('送达 · 国贸三期 A 座');
    expect(c.description).toContain('23 份 · 11:32 到达');
    expect(c.description).toContain('团长群文案已备好');
    // ⛔ textcard 的 description 不渲染 markdown，残留星号就是用户看到的星号
    expect(c.description.includes('*')).toBe(false);
    expect(c.description.includes('>')).toBe(false);
    expect(c.url).toBe('https://staff.xunlizhinian.cn/entry');
    expect(c.btntxt).toBe('去处理');
  });

  it('整段空 ⇒ 用兜底标题，不发一张没有标题的卡片', () => {
    const c = cardOf('   \n\n  ', 'https://x/entry');
    expect(c.title).toBe('现场作业');
    expect(c.description).toBe('现场作业');
  });
});

describe('WecomTokenService.sendCard：请求体形状与字段上限', () => {
  it('msgtype=textcard，四个字段齐全，agentid 取自 staff 应用', async () => {
    const { app, sent } = makeApp();
    const r = await app.sendCard('KeChangXue', {
      title: '送达 · A 座',
      description: '23 份 · 11:32 到达',
      url: 'https://staff.xunlizhinian.cn/entry',
    });

    expect(r.ok).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      touser: 'KeChangXue',
      msgtype: 'textcard',
      agentid: 1000014,
      textcard: {
        title: '送达 · A 座',
        description: '23 份 · 11:32 到达',
        url: 'https://staff.xunlizhinian.cn/entry',
        btntxt: '去处理',
      },
    });
  });

  it('超长标题被裁到 128 字节以内（企微超限会截断或 40058）', async () => {
    const { app, sent } = makeApp();
    await app.sendCard('KeChangXue', {
      title: '超'.repeat(200),
      description: '正文',
      url: 'https://staff.xunlizhinian.cn/entry',
    });
    const payload = sent[0].textcard as Record<string, string>;
    expect(Buffer.byteLength(payload.title, 'utf8')).toBeLessThanOrEqual(128);
    expect(payload.title.includes('\uFFFD')).toBe(false);
  });

  it('失败 ⇒ ok=false，不许伪装成功', async () => {
    const { app } = makeApp({ errcode: 40058, errmsg: 'invalid textcard' });
    const r = await app.sendCard('KeChangXue', {
      title: 't',
      description: 'd',
      url: 'https://staff.xunlizhinian.cn/entry',
    });
    expect(r.ok).toBe(false);
    expect(r.errMsg).toContain('40058');
  });

  it('凭据不全 ⇒ skipped，一个请求都不发', async () => {
    delete process.env.WECOM_STAFF_AGENT_ID;
    const tokens = new WecomTokenService();
    const app = new WecomAppNotifyService(tokens);
    const { sent } = armFetch();
    const r = await app.sendCard(null, { title: 't', description: 'd', url: 'https://x/e' });
    expect(r).toEqual({ ok: false, skipped: true });
    expect(sent).toHaveLength(0);
  });
});

describe('DeliveryNotifyService：链接分流', () => {
  /** 真实通道 + 只记录调用的群通道 */
  const build = (groupOn = false) => {
    const tokens = new WecomTokenService();
    const app = new WecomAppNotifyService(tokens);
    const sent = armFetch().sent;
    const group: string[] = [];
    const groupSvc = {
      enabled: groupOn,
      sendMarkdown: async (c: string) => {
        group.push(c);
        return { ok: true };
      },
    };
    return {
      svc: new DeliveryNotifyService(app, groupSvc as never),
      sent,
      group,
    };
  };

  it('⭐ 默认发卡片（不是纯 markdown），url 落在免登域名的 /entry', async () => {
    const { svc, sent } = build();
    const r = await svc.emit('**送达 · A 座**\n> 23 份 · 11:32 到达', 'KeChangXue');

    expect(r.ok).toBe(true);
    expect(sent[0].msgtype).toBe('textcard');
    expect((sent[0].textcard as { url: string }).url).toBe('https://staff.xunlizhinian.cn/entry');
    expect(svc.entryUrl).toBe('https://staff.xunlizhinian.cn/entry');
  });

  it('link=null ⇒ 强制退回 markdown（不发卡片）', async () => {
    const { svc, sent } = build();
    await svc.emit('正文', 'KeChangXue', null);
    expect(sent[0].msgtype).toBe('markdown');
  });

  it('⛔ 入口域名没配 ⇒ 退回 markdown，绝不发一张点了报错的卡片', async () => {
    delete process.env.WECOM_STAFF_REDIRECT_URI;
    const { svc, sent } = build();
    expect(svc.entryUrl).toBe('');
    await svc.emit('正文', 'KeChangXue');
    expect(sent[0].msgtype).toBe('markdown');
  });

  it('回调地址是脏值 ⇒ entryUrl 为空串（不抛错、不退化成半截域名）', () => {
    process.env.WECOM_STAFF_REDIRECT_URI = 'not-a-url';
    const { svc } = build();
    expect(svc.entryUrl).toBe('');
  });

  it('应用通道不可用 + 入口也没配 ⇒ 群收到纯正文（不拼半截链接）', async () => {
    delete process.env.WECOM_STAFF_AGENT_ID;
    delete process.env.WECOM_STAFF_REDIRECT_URI;
    const { svc, group } = build(true);
    await svc.emit('正文');
    expect(group).toEqual(['正文']);
  });

  it('群通道带得上链接时，链接是可点的 markdown 语法', async () => {
    const tokens = new WecomTokenService();
    const app = new WecomAppNotifyService(tokens);
    armFetch();
    const group: string[] = [];
    // 让应用通道「不可用」以便走群：清空 staff 凭据
    delete process.env.WECOM_STAFF_AGENT_ID;
    const svc = new DeliveryNotifyService(app, {
      enabled: true,
      sendMarkdown: async (c: string) => {
        group.push(c);
        return { ok: true };
      },
    } as never);

    await svc.emit('正文', null, 'https://staff.xunlizhinian.cn/entry');
    expect(group[0]).toContain('[👉 进入现场作业](https://staff.xunlizhinian.cn/entry)');
  });
});

import { Injectable, Logger } from '@nestjs/common';

/**
 * 企业微信 access_token 获取 + 文本消息下发
 *
 * 走官方 HTTP API（qyapi.weixin.qq.com），不依赖 WorkBuddy 企业微信连接器——
 * 连接器是便利性封装，bot 核心逻辑用官方 API 即可独立运行。
 * 凭据：WECOM_CORP_ID / WECOM_AGENT_ID / WECOM_SECRET。
 *
 * access_token 按 expires_in 缓存，提前 5 分钟刷新，避免临界失效。
 *
 * ⚠️ **按应用分别缓存**（2026-12-08）：不同自建应用的 `corpsecret` 换来的 token
 *    彼此不可通用，混用会得到 `errcode 60020`（不合法的 access_token）。故 `getAccessToken`
 *    接受一个「承载 secret 的环境变量名」，每个应用各存一份。
 *    同一个应用**只能有一个缓存**：`gettoken` 每次都会签发新 token 且旧 token 5 分钟后失效，
 *    两处各自缓存会互相顶掉（随机 42001，双方日志都显示「刚刷新过」）。
 */
@Injectable()
export class WecomTokenService {
  private readonly logger = new Logger(WecomTokenService.name);
  /** key = 承载 corpsecret 的环境变量名（如 `WECOM_SECRET` / `WECOM_STAFF_SECRET`） */
  private readonly caches = new Map<string, { token: string; expireAt: number }>();

  private need(name: string): string {
    const v = process.env[name];
    if (!v?.trim())
      throw new Error(`企业微信凭据缺失：${name}（建应用后在企业微信后台获取，写入 .env）`);
    return v;
  }

  async getAccessToken(secretEnv: string = 'WECOM_SECRET'): Promise<string> {
    const cached = this.caches.get(secretEnv);
    if (cached && cached.expireAt > Date.now()) return cached.token;
    const corpid = this.need('WECOM_CORP_ID');
    const corpsecret = this.need(secretEnv);
    const url =
      `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(corpid)}` +
      `&corpsecret=${encodeURIComponent(corpsecret)}`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const json = (await resp.json()) as {
      errcode?: number;
      errmsg?: string;
      access_token?: string;
      expires_in?: number;
    };
    if (json.errcode) {
      throw new Error(
        `企业微信获取 access_token 失败 errcode=${json.errcode} errmsg=${json.errmsg}`,
      );
    }
    const token = json.access_token as string;
    const expire = (json.expires_in as number) || 7200;
    this.caches.set(secretEnv, { token, expireAt: Date.now() + (expire - 300) * 1000 });
    this.logger.log(`企业微信 access_token 已刷新（${secretEnv}）`);
    return token;
  }

  /**
   * 主动下发文本消息给指定 userid（回调处理完异步发送，避免 5s 超时重试）
   *
   * `userId` 支持企微的两种写法：单个 UserId / `@all`（应用可见范围内全部成员）/
   * 多个用竖线分隔（`a|b|c`）。
   *
   * ⚠️ **必须能指定应用**（2026-12-09）：同一个 corp 下有多个自建应用，
   *    `agentid` 与 `corpsecret` 必须成对来自同一个应用，否则 `errcode 60020`。
   *    默认值仍是知识助手应用（`WECOM_SECRET` / `WECOM_AGENT_ID`），
   *    现场作业通知要显式传 `WECOM_STAFF_SECRET` / `WECOM_STAFF_AGENT_ID`。
   */
  async sendText(
    userId: string,
    content: string,
    opts?: { secretEnv?: string; agentIdEnv?: string },
  ): Promise<{ ok: boolean; errcode?: number; errmsg?: string }> {
    return this.sendMsg(userId, 'text', { content }, opts);
  }

  /**
   * 发 markdown（应用消息）
   *
   * ⚠️ 与群机器人的 markdown **不完全相同**：应用消息支持标题 `##`、`**粗体**`、
   *    `> 引用`、`<font color>`，但同样**不支持表格**。现场通知的文案（异常上报明细）
   *    用的是 `**标题**` + `> 引用` 的组合，两边都能正常渲染。
   */
  async sendMarkdown(
    userId: string,
    content: string,
    opts?: { secretEnv?: string; agentIdEnv?: string },
  ): Promise<{ ok: boolean; errcode?: number; errmsg?: string }> {
    return this.sendMsg(userId, 'markdown', { content }, opts);
  }

  /**
   * 发**图文卡片**（`textcard`）—— 现场作业通知的可点击入口（2026-12-09）
   *
   * ## 为什么需要它
   *
   * markdown / text 消息是**纯信息**：员工收到「货已到楼」以后，还得自己回工作台找应用。
   * 而工作台的入口在企微侧（应用主页），一旦没配好，员工就只剩「一条看得见、点不动的消息」。
   * `textcard` 把「点哪」直接放进消息里：整张卡可点，右下角还有一枚按钮文字。
   *
   * ## 字段上限（超了企微会截断或直接 40058，故发送前按**字节**裁剪）
   *
   * | 字段 | 上限 | 备注 |
   * |---|---|---|
   * | `title` | 128 字节 | 约 42 个汉字 |
   * | `description` | 512 字节 | 约 170 个汉字；支持 `\n` 换行，**不支持 markdown** |
   * | `url` | 2048 字节 | 必须落在应用的「可信域名」内，否则手机端提示「非企业可信域名」 |
   * | `btntxt` | 4 个汉字 | 不传即「详情」 |
   */
  async sendCard(
    userId: string,
    card: WecomTextCard,
    opts?: { secretEnv?: string; agentIdEnv?: string },
  ): Promise<{ ok: boolean; errcode?: number; errmsg?: string }> {
    return this.sendMsg(
      userId,
      'textcard',
      {
        title: clipUtf8(card.title, 128),
        description: clipUtf8(card.description, 512),
        url: card.url,
        btntxt: clipUtf8(card.btntxt ?? '去处理', 12),
      },
      opts,
    );
  }

  /** 各类消息共用的发送实现（差别只在 msgtype 与正文 payload） */
  private async sendMsg(
    userId: string,
    msgtype: 'text' | 'markdown' | 'textcard',
    payload: Record<string, unknown>,
    opts?: { secretEnv?: string; agentIdEnv?: string },
  ): Promise<{ ok: boolean; errcode?: number; errmsg?: string }> {
    try {
      // 「WECOM_SECRET」是**环境变量名**的缺省值，不是密钥值（密钥由 need(secretEnv) 从 env 读取）
      // security-scan:allow（环境变量名默认值，非密钥；生产漏配会在 need() 处直接抛错）
      const secretEnv = opts?.secretEnv ?? 'WECOM_SECRET';
      const agentIdEnv = opts?.agentIdEnv ?? 'WECOM_AGENT_ID';
      const token = await this.getAccessToken(secretEnv);
      const agentid = Number(this.need(agentIdEnv));
      const url = `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`;
      const body = { touser: userId, msgtype, agentid, [msgtype]: payload };
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        // ⚠️ 必须带超时：通知是「顺带说一声」，不能因为企微慢就把调用方挂在这里
        signal: AbortSignal.timeout(5000),
      });
      const json = (await resp.json()) as { errcode?: number; errmsg?: string };
      if (json.errcode) {
        this.logger.error(
          `企业微信发消息失败 touser=${userId} type=${msgtype} errcode=${json.errcode} errmsg=${json.errmsg}`,
        );
        return { ok: false, errcode: json.errcode, errmsg: json.errmsg };
      }
      this.logger.log(`企业微信消息已下发 touser=${userId} type=${msgtype}`);
      return { ok: true };
    } catch (e) {
      this.logger.error(`企业微信发消息异常 touser=${userId}：${(e as Error).message}`);
      return { ok: false, errmsg: (e as Error).message };
    }
  }
}

/** `textcard` 入参（字段上限见 `sendCard`） */
export interface WecomTextCard {
  title: string;
  description: string;
  /** 点击卡片打开的地址；移动端要求域名在该应用的「可信域名」内 */
  url: string;
  /** 右下角按钮文字，最多 4 个汉字，不传即「详情」 */
  btntxt?: string;
}

/**
 * 按 **UTF-8 字节**上限裁剪，且**不切碎汉字**
 *
 * ⚠️ 不能写成 `s.slice(0, max)`：`max` 是字节数、`slice` 按字符数切，
 *    中文一字符 3 字节 ⇒ 128 字节能装 42 个汉字，按字符切片等于允许 128 个汉字
 *    （384 字节），企微那边会截断或报错。
 * ⚠️ 也不能 `Buffer.subarray(0, max).toString()`：切在汉字中间会解出一枚 `�`
 *    （U+FFFD），那是**可见的乱码**。`TextDecoder` 的 `stream: true` 会丢弃不完整尾序列。
 */
export function clipUtf8(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  return new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, maxBytes), {
    stream: true,
  });
}

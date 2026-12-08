import { Injectable, Logger } from '@nestjs/common';

/**
 * 企业微信群机器人（webhook）—— **现场作业的「通知出去」通道**
 *
 * ## 为什么是「可缺省」，而不是像其他 provider 那样按 mock/real 切
 *
 * 其他外部通道（支付、订阅消息、存储）是**业务流程的一环**：没有它，下单/退款就走不通，
 * 所以必须有 mock 兜底把链路跑通。群通知不是 —— 它只是「顺带告诉人一声」，
 * 业务事实（送达、异常）早已落库。因此本通道的设计前提是：
 *
 * - **没配置 = 静默跳过**，返回 `skipped`，不抛错、不写假成功；
 * - **发送失败 = 只记 warn**，绝不回滚业务。⛔ 尤其不能因为群消息发不出去，
 *   就把一次真实的「货已到楼」退回未送达 —— 那是拿次要事实否定主要事实。
 *
 * ⚠️ 与 `MockWxNotifyProvider` 那个历史坑同源（2026-11-18 线上 `ab_message`
 *   写满 success 而微信一条没收到）：**这里绝不返回 `ok:true` 来假装发过**。
 *   未配置返回 `skipped: true`，失败返回 `ok: false` + `errMsg`，两者都能在日志里区分。
 *
 * ## 配置方式（两种都支持，任选其一）
 *
 * 1. `WECOM_GROUP_WEBHOOK` —— 完整 URL（企微群 → 群机器人 → 复制 Webhook 地址）
 * 2. `WECOM_GROUP_WEBHOOK_KEY` —— 只给 `key=xxx` 里那串 key，URL 由本服务拼
 *
 * 选 2 的理由：企微复制出来的整条 URL 很长，塞进 `.env.prod` 时容易被 shell
 * 当成多段而截断（本项目 `.env.prod` 是 python3 拼装，不是手工编辑）。
 */
@Injectable()
export class WecomGroupService {
  private readonly logger = new Logger('WecomGroup');
  private readonly url: string;

  constructor() {
    const full = (process.env.WECOM_GROUP_WEBHOOK ?? '').trim();
    const key = (process.env.WECOM_GROUP_WEBHOOK_KEY ?? '').trim();
    this.url = full || (key ? `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${key}` : '');
    if (this.url) this.logger.log('企业微信群通知已启用');
    else
      this.logger.log('企业微信群通知未配置（WECOM_GROUP_WEBHOOK 为空）—— 现场事件只落库、不推群');
  }

  /** 是否已配置。调用方可据此决定「要不要拼文案」，省一次无意义拼接 */
  get enabled(): boolean {
    return this.url !== '';
  }

  /**
   * 发一条 markdown 到群
   *
   * ⚠️ 企微群机器人 markdown **不支持标题（`#`）与表格**，只支持 `**粗体**`、
   *    `> 引用`、`<font color>`、链接与换行。写 `#` 会原样显示成井号。
   */
  async sendMarkdown(content: string): Promise<WecomGroupSendResult> {
    if (!this.enabled) return { ok: false, skipped: true };

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'markdown', markdown: { content } }),
        signal: ctrl.signal,
      });
      const json = (await res.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
      if (json.errcode !== 0) {
        // `93000` 一般是 webhook key 失效；`45009` 是群机器人 20 条/分钟限频
        this.logger.warn(`群通知发送失败 errcode=${json.errcode} errmsg=${json.errmsg ?? '-'}`);
        return { ok: false, errMsg: `${json.errcode ?? '?'} ${json.errmsg ?? ''}`.trim() };
      }
      return { ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`群通知异常 ${msg}`);
      return { ok: false, errMsg: msg };
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface WecomGroupSendResult {
  ok: boolean;
  /** 未配置通道（**不是失败**，调用方不该因此调整业务结果） */
  skipped?: boolean;
  errMsg?: string;
}

/**
 * 把 `{{var}}` 占位替换成实际值
 *
 * ⚠️ 只替换**白名单里出现过的**占位（调用方传入的 `vars`）。未识别的 `{{xxx}}`
 *    **原样保留** —— 不删、不填空。理由：留着能让人一眼看出「这条文案配错了」；
 *    悄悄抹掉会让群里出现「共  份」这种读不出问题的残缺句子。
 */
export function renderGroupTemplate(
  template: string,
  vars: Record<string, string | number | null | undefined>,
): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name] ?? '') : whole,
  );
}

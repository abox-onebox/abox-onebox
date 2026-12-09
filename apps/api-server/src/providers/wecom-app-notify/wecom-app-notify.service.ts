import { Injectable, Logger } from '@nestjs/common';

import { WecomTokenService } from '../../modules/wecom-kb/wecom-token.service';
import type { WecomTextCard } from '../../modules/wecom-kb/wecom-token.service';

/**
 * 企业微信**自建应用消息**——现场作业的「通知到人」通道
 *
 * ## 为什么不用群机器人
 *
 * 群机器人要有人在群里手工建一个、再把 Webhook 地址贴进 `.env.prod`；而消息进了群
 * 就变成「所有人可见」，既不能只通知该通知的人，也没法定向发给上报人做回执。
 * 自建应用消息直接发给指定成员：不打扰无关的人，回执能精准回到上报人。
 *
 * 凭据复用「ABox现场作业」这个应用（`WECOM_STAFF_AGENT_ID` / `WECOM_STAFF_SECRET`），
 * 也就是员工免登用的那一个 —— 员工既然已经能用它免登，就一定能收到它的消息，
 * 不需要额外授权、不需要重新拉人。
 *
 * ## 与 `WecomGroupService` 同源的纪律
 *
 * - **没配置 = 静默跳过**（`skipped: true`），不抛错、**绝不返回 `ok:true`**；
 * - **发送失败 = 只记 warn**，绝不回滚业务事实（送达、异常上报早已落库）。
 *
 * ⚠️ 收件人 `@all` 不是「全公司」：企微把它解释为**本应用可见范围内的成员**。
 *    所以要控制打扰范围，去企微后台改应用的「可见范围」，不要在代码里硬编码名单。
 */
@Injectable()
export class WecomAppNotifyService {
  private readonly logger = new Logger('WecomAppNotify');

  constructor(private readonly tokens: WecomTokenService) {}

  /** 是否可用（凭据齐了才算，缺一个都不发，避免半配置状态下静默失败） */
  get enabled(): boolean {
    return Boolean(
      (process.env.WECOM_STAFF_AGENT_ID ?? '').trim() &&
      (process.env.WECOM_STAFF_SECRET ?? '').trim(),
    );
  }

  /**
   * 发一条消息给指定成员
   *
   * 按 **markdown** 下发：异常上报的文案本身用了 `**标题**` + `> 引用`，
   * 发成 text 会把星号原样显示出来。应用消息的 markdown 与群机器人基本一致
   * （同样不支持表格）。
   *
   * @param toUser 企微 UserId；支持 `@all`、多个用 `|` 分隔。传空则退化为 `@all`
   * @param content 已渲染好的正文
   */
  async send(toUser: string | null | undefined, content: string): Promise<WecomAppSendResult> {
    if (!this.enabled) return { ok: false, skipped: true };
    const target = (toUser ?? '').trim() || '@all';

    try {
      const r = await this.tokens.sendMarkdown(target, content, {
        secretEnv: 'WECOM_STAFF_SECRET',
        agentIdEnv: 'WECOM_STAFF_AGENT_ID',
      });
      if (!r.ok) {
        // 常见：60020 可信 IP 未配 / 42001 token 失效 / 81013 收件人不在应用可见范围
        this.logger.warn(
          `应用消息发送失败 touser=${target} errcode=${r.errcode ?? '?'} ${r.errmsg ?? ''}`,
        );
        return { ok: false, errMsg: `${r.errcode ?? '?'} ${r.errmsg ?? ''}`.trim() };
      }
      this.logger.log(`应用消息已下发 touser=${target} 字数=${content.length}`);
      return { ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`应用消息异常 touser=${target}：${msg}`);
      return { ok: false, errMsg: msg };
    }
  }

  /**
   * 发一张**可点击的卡片**
   *
   * 与 `send()` 的区别只有一个：卡片带 `url`，点了就能进现场作业页。
   * 这是「员工收到消息却不知道点哪」的正解（2026-12-09）。
   *
   * ⚠️ `url` 的域名必须在应用「可信域名」内。本项目用的就是员工免登域名
   *    （`WECOM_STAFF_REDIRECT_URI` 的 origin），它已经被企微校验过 —— 若换成别的
   *    域名（比如后台那个 `http://154.8.164.180:8080`），手机端会提示
   *    「非企业可信域名」并且**不给跳转**，而服务端这边 errcode=0，看起来是发成功了。
   */
  async sendCard(
    toUser: string | null | undefined,
    card: WecomTextCard,
  ): Promise<WecomAppSendResult> {
    if (!this.enabled) return { ok: false, skipped: true };
    const target = (toUser ?? '').trim() || '@all';

    try {
      const r = await this.tokens.sendCard(target, card, {
        secretEnv: 'WECOM_STAFF_SECRET',
        agentIdEnv: 'WECOM_STAFF_AGENT_ID',
      });
      if (!r.ok) {
        this.logger.warn(
          `应用卡片发送失败 touser=${target} errcode=${r.errcode ?? '?'} ${r.errmsg ?? ''}`,
        );
        return { ok: false, errMsg: `${r.errcode ?? '?'} ${r.errmsg ?? ''}`.trim() };
      }
      this.logger.log(`应用卡片已下发 touser=${target} url=${card.url}`);
      return { ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`应用卡片异常 touser=${target}：${msg}`);
      return { ok: false, errMsg: msg };
    }
  }
}

export interface WecomAppSendResult {
  ok: boolean;
  /** 未配置通道（**不是失败**，调用方不该因此调整业务结果） */
  skipped?: boolean;
  errMsg?: string;
}

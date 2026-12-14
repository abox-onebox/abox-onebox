import { Injectable, Logger } from '@nestjs/common';

import { WecomAppNotifyService } from '../../providers/wecom-app-notify/wecom-app-notify.service';
import { WecomGroupService } from '../../providers/wecom-group/wecom-group.service';
import {
  buildNotice,
  renderAppCard,
  renderAppMarkdown,
  renderGroupMarkdown,
  type NoticePayload,
} from '../wecom-kb/notice-format';
import type { WecomTextCard } from '../wecom-kb/wecom-token.service';

/**
 * 现场作业通知的**通道选择层**
 *
 * ## 为什么要有这一层
 *
 * 送达、异常上报、异常回执这三条通知，文案与调用时机都相同，差别只在「发给谁」。
 * 若让每个调用点各自判断通道，很快就会出现「这一处走了群、那一处走了应用」，
 * 以及最坏的一种：**两条通道都发**，同一件事在群里和私聊里各响一次。
 *
 * 所以规定：**业务代码只调 `emit()`，通道由本服务一处决定，且互斥**。
 *
 * ## 优先级：应用消息 > 群机器人
 *
 * - 应用消息能指定收件人、能定向回执，打扰面最小；
 * - 群机器人需要有人手工建、消息全员可见，只在**应用消息不可用**时兜底。
 *
 * 两者都未配置 ⇒ `skipped: true`。⛔ 绝不返回 `ok: true` 假装发过
 * （2026-11-18 `MockWxNotifyProvider` 假成功的老坑）。
 *
 * ## 收件人规则
 *
 * | 场景 | 收件人 | 理由 |
 * |---|---|---|
 * | 送达提醒 | `@all` | 谁在场谁要交接，无法预先知道今天谁接手 |
 * | 异常上报 | `@all` | 缺份数必须让调度立刻看到，漏看一次就是少送 |
 * | 异常回执 | 上报人本人 | 他报的，结果只对他有意义；查不到人才退化 `@all` |
 *
 * ⚠️ `@all` 在企微里等于「**本应用可见范围**内的成员」，不是全公司。
 *    控制打扰面的开关在企微后台的应用「可见范围」，不要在代码里写名单。
 */
@Injectable()
export class DeliveryNotifyService {
  private readonly logger = new Logger('DeliveryNotify');

  constructor(
    private readonly app: WecomAppNotifyService,
    private readonly group: WecomGroupService,
  ) {
    this.logger.log(
      `现场通知通道：应用消息=${this.app.enabled ? '可用' : '未配置'} · 群机器人=${this.group.enabled ? '可用' : '未配置'}`,
    );
  }

  /** 任一通道可用。调用方可据此省掉无意义的文案拼接 */
  get enabled(): boolean {
    return this.app.enabled || this.group.enabled;
  }

  /**
   * 发一条通知
   *
   * @param content 已渲染好的正文（markdown 口径；群通道按 markdown 发、卡片通道去标记）
   * @param toUser 指定收件人（企微 UserId）。不传即 `@all`；群通道忽略此参数
   * @param link 点击跳转地址
   *   · **省略** ⇒ 自动带「现场作业入口」（`entryUrl`），这是常态；
   *   · `null` / 空串 ⇒ 强制不带走链接，退回纯 markdown（入口域名没配时的兜底）；
   *   · 传值 ⇒ 用指定的地址（测试 / 将来指向具体单据）。
   */
  async emit(
    content: string,
    toUser?: string | null,
    link?: string | null,
  ): Promise<{ ok: boolean; skipped?: boolean; errMsg?: string }> {
    const url = link === undefined ? this.entryUrl : (link ?? '');
    if (this.app.enabled) {
      // 有链接就发卡片：员工在消息里直接点得动，不用回工作台找应用
      if (url) return this.app.sendCard(toUser, cardOf(content, url));
      return this.app.send(toUser, content);
    }
    if (this.group.enabled) {
      // 群机器人不支持 textcard，退回 markdown 链接（同样点得动）
      return this.group.sendMarkdown(url ? `${content}\n\n[👉 进入现场作业](${url})` : content);
    }
    return { ok: false, skipped: true };
  }

  /**
   * 发一条**结构化**通知（L1 协议入口，与 {@link emit} 通道语义完全一致）
   *
   * ## 与 `emit()` 的关系
   * `emit()` 收「已拼好的正文」，给尚未改造的调用点用；本方法收 {@link NoticePayload}，
   * 由协议层统一渲染。两者共用同一套通道互斥规则（应用优先、群兜底、都不可用 skipped），
   * **不新增通道、不改变收件人规则、不碰业务事实**。
   *
   * ## 通道差异（同一 Payload，三种降级）
   * - 应用 + 有链接 ⇒ `textcard`：状态标题 + 纯文本字段 + 单按钮；
   * - 应用 + 无链接 ⇒ markdown：状态 + 字段 + 行内链接；
   * - 群 ⇒ markdown：字段表 + 行内链接（群没有按钮）。
   *
   * ## 失败策略
   * 渲染抛错（畸形 Payload）⇒ 回退到 `buildNotice` 的最低限度标题，
   * **保证消息一定发出去**，不让呈现层的 bug 把通知整条吃掉。
   */
  async emitNotice(
    payload: NoticePayload,
    toUser?: string | null,
    link?: string | null,
  ): Promise<{ ok: boolean; skipped?: boolean; errMsg?: string }> {
    const url = link === undefined ? this.entryUrl : (link ?? '');
    // build 是纯函数且内部已逐项降级、永不抛错；这里再兜一层，确保万无一失
    let p: NoticePayload;
    try {
      p = buildNotice(payload);
    } catch {
      p = buildNotice({ tone: 'info', kind: 'notice', title: '现场作业', fields: [] });
    }

    if (this.app.enabled) {
      if (url) return this.app.sendCard(toUser, renderAppCard(p, url));
      return this.app.send(toUser, renderAppMarkdown(p));
    }
    if (this.group.enabled) {
      return this.group.sendMarkdown(renderGroupMarkdown(p));
    }
    return { ok: false, skipped: true };
  }

  /**
   * 现场作业的入口地址（按登录角色自动分流到员工端 / 后台配送页）
   *
   * ⭐ **域名从 `WECOM_STAFF_REDIRECT_URI` 派生，不新增环境变量**：
   *    那个地址就是员工免登的回调地址，它必然落在应用的「可信域名」内 ——
   *    而 `textcard` 的 `url` 也要求同一份可信域名。两者同源，才不会出现
   *    「消息发成功、点开提示非可信域名」这种服务端看不见的失败。
   *
   * ⚠️ 没配就返回空串 ⇒ 退化成纯 markdown（**不发卡片**）。宁可少一个按钮，
   *    也不发一张点了报错的卡片。
   */
  get entryUrl(): string {
    const redirect = process.env.WECOM_STAFF_REDIRECT_URI?.trim();
    if (!redirect) return '';
    try {
      return `${new URL(redirect).origin}/entry`;
    } catch {
      return '';
    }
  }
}

/**
 * 把 markdown 正文改写成卡片的「标题 + 描述」
 *
 * `textcard` 的 `description` **不支持 markdown** —— 原样塞进去，用户看到的是
 * `**送达 · A 座**` 和一堆 `>`。故在这里去掉标记：
 * 首行（去掉 `**`/`#`/`>`）作标题，其余行去标记后作描述。
 */
export function cardOf(content: string, url: string): WecomTextCard {
  const lines = content.split('\n');
  const strip = (s: string) =>
    s
      .replace(/^#{1,6}\s*/, '')
      .replace(/^>\s*/, '')
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/`/g, '')
      .trim();

  const firstIdx = lines.findIndex((l) => strip(l).length > 0);
  const title = firstIdx >= 0 ? strip(lines[firstIdx]) : '现场作业';
  const description = lines
    .slice(firstIdx + 1)
    .map(strip)
    .filter((l) => l.length > 0)
    .join('\n');

  return { title, description: description || title, url, btntxt: '去处理' };
}

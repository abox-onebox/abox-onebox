import { Injectable, Logger } from '@nestjs/common';

import { WecomAppNotifyService } from '../../providers/wecom-app-notify/wecom-app-notify.service';
import { WecomGroupService } from '../../providers/wecom-group/wecom-group.service';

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
   * @param content 已渲染好的正文（纯文本；群通道会按 markdown 发，纯文本同样正常显示）
   * @param toUser 指定收件人（企微 UserId）。不传即 `@all`；群通道忽略此参数
   */
  async emit(
    content: string,
    toUser?: string | null,
  ): Promise<{ ok: boolean; skipped?: boolean; errMsg?: string }> {
    if (this.app.enabled) return this.app.send(toUser, content);
    if (this.group.enabled) return this.group.sendMarkdown(content);
    return { ok: false, skipped: true };
  }
}

import {
  buildNotice,
  clipNoticeUtf8,
  renderAppCard,
  renderAppMarkdown,
  renderAssistantHeader,
  renderGroupMarkdown,
  renderNotice,
  renderTitleLine,
  type NoticePayload,
} from '../../src/modules/wecom-kb/notice-format';

/**
 * 通知呈现协议（L1）· 纯函数单测
 *
 * ## 本文件钉住五件事
 *  ① 状态前置：非法 tone 降级 info，标题行永远带 `[状态]` 前缀；
 *  ② 字段对齐：`标签 · 值`，空字段省略（不补 0 / 无，不造假）；
 *  ③ 三通道各自降级：应用 markdown / textcard / 群 markdown 形状正确；
 *  ④ 字节裁剪：超长按 UTF-8 字节裁且不切出 U+FFFD 乱码；
 *  ⑤ 白名单红线：协议只渲染调用方显式给的字段，绝不 dump 原始对象原值。
 *
 * 纯函数层零 I/O，测试不发任何请求、不碰任何库。
 */

const FULL: NoticePayload = {
  tone: 'success',
  kind: 'delivery.arrived',
  title: '送达 · 国贸三期 A 座',
  fields: [
    { label: '交付日', value: '12-14' },
    { label: '份数', value: '23 份' },
    { label: '到楼', value: '11:32' },
  ],
  action: {
    label: '复制团长群文案',
    btnLabel: '去复制',
    url: 'https://staff.xunlizhinian.cn/entry',
  },
};

describe('clipNoticeUtf8：按字节裁剪且不切碎汉字', () => {
  it('没超上限 ⇒ 原样返回', () => {
    expect(clipNoticeUtf8('送达 · A 座', 128)).toBe('送达 · A 座');
  });

  it('超上限 ⇒ 字节数 ≤ 上限，且不含替换符 U+FFFD', () => {
    const out = clipNoticeUtf8('送达'.repeat(100), 128);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(128);
    expect(out.includes('\uFFFD')).toBe(false);
  });

  it('恰好等于上限 ⇒ 不裁剪', () => {
    const s = '一二'; // 6 字节
    expect(clipNoticeUtf8(s, 6)).toBe(s);
  });
});

describe('buildNotice：非法降级 + 空值省略（不造假）', () => {
  it('① 非法 tone ⇒ info，标题行前缀是 [通知]', () => {
    const p = buildNotice({ ...FULL, tone: 'bogus' as never });
    expect(p.tone).toBe('info');
    expect(renderTitleLine(p)).toContain('[通知]');
  });

  it('① 四种合法 tone 各有稳定前缀', () => {
    expect(renderTitleLine(buildNotice({ ...FULL, tone: 'success' }))).toContain('[完成]');
    expect(renderTitleLine(buildNotice({ ...FULL, tone: 'info' }))).toContain('[通知]');
    expect(renderTitleLine(buildNotice({ ...FULL, tone: 'warning' }))).toContain('[注意]');
    expect(renderTitleLine(buildNotice({ ...FULL, tone: 'danger' }))).toContain('[异常]');
  });

  it('② 空标题 ⇒ 兜底「通知」，绝不发没标题的消息', () => {
    expect(buildNotice({ ...FULL, title: '   ' }).title).toBe('通知');
  });

  it('② 空字段（label 或 value 缺一）⇒ 省略，不补 0 / 无', () => {
    const p = buildNotice({
      ...FULL,
      fields: [
        { label: '份数', value: '23 份' },
        { label: '', value: ' ghosts' },
        { label: '到楼', value: '   ' },
      ],
    });
    expect(p.fields).toEqual([{ label: '份数', value: '23 份' }]);
  });

  it('② code / note 为空 ⇒ 不带该行', () => {
    const p = buildNotice({ ...FULL, code: '  ', note: '' });
    expect(p.code).toBeUndefined();
    expect(p.note).toBeUndefined();
  });

  it('③ action 缺 url 或 label ⇒ 整条省略（不发点了没反应的按钮）', () => {
    const noUrl = buildNotice({ ...FULL, action: { label: '去处理', url: '' } });
    const noLabel = buildNotice({ ...FULL, action: { label: '', url: 'https://x' } });
    expect(noUrl.action).toBeUndefined();
    expect(noLabel.action).toBeUndefined();
  });

  it('③ 超长字段值按字节裁剪到上限内', () => {
    const p = buildNotice({
      ...FULL,
      fields: [{ label: '说明', value: '备'.repeat(200) }],
    });
    expect(Buffer.byteLength(p.fields[0].value, 'utf8')).toBeLessThanOrEqual(100);
  });
});

describe('三通道渲染：同一 Payload 的三种降级', () => {
  it('① 应用 markdown：状态行 + 分隔线 + 对齐字段 + 行内动作', () => {
    const md = renderAppMarkdown(buildNotice(FULL));
    const lines = md.split('\n');
    expect(lines[0]).toBe('[完成] 送达 · 国贸三期 A 座');
    expect(lines[1]).toBe('──────────');
    expect(md).toContain('交付日 · 12-14');
    expect(md).toContain('份数 · 23 份');
    // 单一动作收敛成行内链接，不再是一段操作说明混在正文里
    expect(md).toContain('[👉 复制团长群文案](https://staff.xunlizhinian.cn/entry)');
  });

  it('② textcard：标题带状态、描述是纯文本无 markdown 标记、按钮取短文案', () => {
    const card = renderAppCard(buildNotice(FULL), 'https://staff.xunlizhinian.cn/entry');
    expect(card.title).toBe('[完成] 送达 · 国贸三期 A 座');
    expect(card.description).toContain('份数 · 23 份');
    // ⛔ textcard.description 不渲染 markdown，残留标记就是用户看到的标记
    expect(card.description).not.toContain('**');
    expect(card.description).not.toContain('👉');
    // 企微按钮 ≤4 汉字 ⇒ 用 btnLabel，不是被拦腰截断的完整文案
    expect(card.btntxt).toBe('去复制');
    expect(card.url).toBe('https://staff.xunlizhinian.cn/entry');
  });

  it('② textcard 无 action ⇒ btntxt 回落「去处理」', () => {
    const card = renderAppCard(buildNotice({ ...FULL, action: undefined }), 'https://x/e');
    expect(card.btntxt).toBe('去处理');
  });

  it('② textcard 标题超长按字节裁剪且不乱码', () => {
    const card = renderAppCard(buildNotice({ ...FULL, title: '送达'.repeat(100) }), 'https://x/e');
    expect(Buffer.byteLength(card.title, 'utf8')).toBeLessThanOrEqual(120);
    expect(card.title.includes('\uFFFD')).toBe(false);
  });

  it('③ 群 markdown：字段表与应用通道一致，动作仍可点（行内链接）', () => {
    const group = renderGroupMarkdown(buildNotice(FULL));
    const app = renderAppMarkdown(buildNotice(FULL));
    expect(group).toBe(app);
    expect(group).toContain('份数 · 23 份');
    expect(group).toContain('](https://staff.xunlizhinian.cn/entry)');
  });

  it('④ renderNotice 统一入口按通道分流', () => {
    const p = buildNotice(FULL);
    expect(typeof renderNotice(p, 'app-markdown')).toBe('string');
    expect(typeof renderNotice(p, 'group-markdown')).toBe('string');
    const card = renderNotice(p, 'app-card', 'https://x/e') as { btntxt: string };
    expect(card.btntxt).toBe('去复制');
  });
});

describe('白名单红线：只渲染显式给的字段', () => {
  it('⑤ 传入的原始对象里即使有 passwordHash，也不会出现在渲染结果中', () => {
    // 协议层只认 fields 数组；调用方没往 fields 里放的东西，一律不出现
    const p = buildNotice({
      ...FULL,
      // @ts-expect-error 故意塞一个敏感字段，验证它不会被协议渲染
      passwordHash: 'super-secret-hash',
      fields: [{ label: '楼栋', value: 'A 座' }],
    });
    const all = [renderAppMarkdown(p), JSON.stringify(renderAppCard(p, 'https://x/e'))].join('\n');
    expect(all).not.toContain('super-secret-hash');
    expect(all).not.toContain('passwordHash');
  });

  it('⑤ 空 Payload 也永不抛错，渲染出最低限度的中性消息', () => {
    const p = buildNotice(null as never);
    expect(() => renderAppMarkdown(p)).not.toThrow();
    expect(renderTitleLine(p)).toContain('[通知]');
  });
});

/**
 * 助手回复链头部（批次 B）· 只加呈现层，不动正文
 *
 * 钉住四件事：① 查询/办妥两种徽标；② 与推送共享同一条分隔线；
 * ③ 空场景回落、超长按字节裁剪；④ 头部函数绝不吞正文、不碰业务语义。
 * 正文的正确性由 `wecom-result-summary.spec.ts` 的 20+ 条断言独立把守，本组不重复。
 */
describe('renderAssistantHeader：助手链统一头部（保留正文语义）', () => {
  it('① 只读查询 ⇒ [查询] 徽标 + 场景名 + 分隔线', () => {
    expect(renderAssistantHeader('订单列表')).toBe('[查询] 订单列表\n──────────');
  });

  it('① 写操作成功 ⇒ [完成] 徽标，与推送链的 success 前缀同款', () => {
    expect(renderAssistantHeader('确认开团', 'done')).toBe('[完成] 确认开团\n──────────');
  });

  it('② 非法 kind 降级为查询，绝不误报「办妥」', () => {
    expect(renderAssistantHeader('订单', 'bogus' as never)).toContain('[查询]');
  });

  it('② 分隔线与推送链共用同一条（视觉语言统一）', () => {
    const p = buildNotice(FULL);
    expect(renderAssistantHeader('订单列表').split('\n')[1]).toBe(
      renderAppMarkdown(p).split('\n')[1],
    );
  });

  it('③ 空场景 ⇒ 回落「操作」，绝不发没名字的头部', () => {
    expect(renderAssistantHeader('   ')).toBe('[查询] 操作\n──────────');
  });

  it('③ 超长场景按字节裁剪且不切碎汉字', () => {
    const h = renderAssistantHeader('订单'.repeat(100));
    expect(h.split('\n')[0].length).toBeLessThan('订单'.repeat(100).length);
    expect(h.includes('\uFFFD')).toBe(false);
  });

  it('④ 头部只产出两行壳，正文原样拼接后业务语义不丢', () => {
    // 模拟 wecom-chat.service 的拼法：头部 + 正文。正文里的人话摘要必须逐字保留。
    const body = '共 1 条\n1. 10-29 · AB1 · 李明 · 2 份 · ¥51.60';
    const reply = `${renderAssistantHeader('订单列表')}\n${body}`;
    expect(reply).toContain('[查询] 订单列表');
    expect(reply).toContain('AB1 · 李明 · 2 份 · ¥51.60');
    // 头部里没有任何业务字段，不可能覆盖/篡改正文
    expect(renderAssistantHeader('订单列表')).not.toContain('AB1');
  });
});

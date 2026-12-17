import { toAssistantMarkdown } from '../../src/modules/wecom-kb/assistant-md';

describe('toAssistantMarkdown — 助手回复呈现层', () => {
  // 正文已重构为主次两行（result-summary.ts）；次行以两个全角空格打头
  const REPLY = [
    '[查询] 订单列表',
    '──────────',
    '共 98 条（这页 4 条）',
    '合计：有效单数 21 · 有效份数 22 · 有效金额 ¥567.60 · 异常 0',
    '1. 10-29 · 单号AB1 · ¥51.60',
    '　　李明 · 国贸A座 · 已完成 · 2份',
    '2. 10-29 · 单号AB2 · ¥77.40',
    '　　张伟 · 国贸B座 · 待确认 · 3份',
    '（还有 94 条，去后台看）',
  ].join('\n');

  it('① 标题转 markdown 二级标题 + 颜色，分隔线转水平线', () => {
    const out = toAssistantMarkdown(REPLY);
    expect(out).toContain('## <font color="info">[查询]</font> 订单列表');
    expect(out).not.toContain('──────────');
    expect(out).toContain('\n---\n');
  });

  it('② 合计行加粗且全部字段值原样保留（不吞字、不补字）', () => {
    const out = toAssistantMarkdown(REPLY);
    for (const frag of ['有效单数 21', '有效份数 22', '有效金额 ¥567.60', '异常 0']) {
      expect(out).toContain(frag);
    }
    expect(out).toContain('**合计：');
  });

  it('③ 主行加粗锚点+金额色、次行转引用块弱化（每个业务值都在、顺序不变）', () => {
    const out = toAssistantMarkdown(REPLY);
    for (const frag of [
      '单号AB1',
      '李明',
      '国贸A座',
      '已完成',
      '2份',
      '¥51.60',
      '张伟',
      '¥77.40',
    ]) {
      expect(out).toContain(frag);
    }
    expect(out).toContain('**1. 10-29**');
    expect(out).toContain(`<font color="warning">¥51.60</font>`);
    // 次行 → 引用块 + 次要色；全角空格结构标记被吃掉，不留缩进在成品里
    expect(out).toContain(`> <font color="comment">李明 · 国贸A座 · 已完成 · 2份</font>`);
    expect(out).not.toContain('　　李明');
    // 主次行各归其位：金额在主行、细节在次行，不串味
    expect(out).not.toContain('单号AB1 · 李明');
  });

  it('④ 不认识的正文行原样透传', () => {
    const out = toAssistantMarkdown(REPLY);
    expect(out).toContain('（还有 94 条，去后台看）');
    expect(out).toContain('共 98 条（这页 4 条）');
  });

  it('⑤ 交互提示词原样保留（关键词一字不改，只加引用块）', () => {
    const lines = [
      '[完成] 开团草稿',
      '回 1 执行；回 2 取消。',
      '「查订单」还需要：orderNo（订单号）',
      '回数字选一项；要停就回「取消」。',
      '直接回值就行；要停就回「取消」。',
      '只有 3 个，回 1 到 3。',
    ].join('\n');
    const out = toAssistantMarkdown(lines);
    expect(out).toContain('## <font color="info">[完成]</font> 开团草稿');
    expect(out).toContain('> <font color="comment">回 1 执行；回 2 取消。</font>');
    expect(out).toContain('还需要：orderNo（订单号）');
    expect(out).toContain('回数字选一项；要停就回「取消」。');
    expect(out).toContain('只有 3 个，回 1 到 3。');
  });

  it('⑥ [完成] 标题也转标题，语义前缀仍在（试跑台断言的词不丢）', () => {
    const out = toAssistantMarkdown('[完成] 提交草稿\n──────────\n已执行。');
    expect(out).toContain('[完成]');
    expect(out).toContain('已执行。');
  });

  it('⑦ 空串 / 非字符串输入永不抛错、原样返回', () => {
    expect(toAssistantMarkdown('')).toBe('');
    expect(toAssistantMarkdown(null as never)).toBe('');
    expect(toAssistantMarkdown(undefined as never)).toBe('');
    expect(toAssistantMarkdown(123 as never)).toBe('');
  });

  it('⑧ 单行普通文本（无结构）原样透传，不加任何标记', () => {
    const plain = '你的账号还没绑到后台，请联系管理员。';
    expect(toAssistantMarkdown(plain)).toBe(plain);
  });

  it('⑨ 白名单红线：绝不改写字段值里的特殊字符', () => {
    const weird = '[查询] 用户\n──────────\n1. 账号 admin · 备注 a<b>c · ¥1,234.50';
    const out = toAssistantMarkdown(weird);
    expect(out).toContain('admin');
    expect(out).toContain('a<b>c');
    expect(out).toContain('¥1,234.50');
  });
});

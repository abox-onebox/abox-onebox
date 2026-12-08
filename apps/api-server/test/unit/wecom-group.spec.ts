import {
  WecomGroupService,
  renderGroupTemplate,
} from '../../src/providers/wecom-group/wecom-group.service';

/**
 * 群通知通道（2026-12-08 · 现场作业「通知出去」的唯一出口）
 *
 * ## 本文件钉住三件事
 *   ① `{{变量}}` 只替换**本次传入的**键：未识别的占位**原样保留**。
 *      悄悄抹掉会让群里出现「共  份」这种读不出问题的残缺句子；
 *   ② 通道未配置 ⇒ `enabled=false` 且 `send` 返回 `skipped`，**不抛错**。
 *      这是「送达/异常已经落库、通知只是顺带」这条边界的代码化；
 *   ③ 只给 KEY 也能用（服务自拼 URL）—— 生产 `.env.prod` 是脚本拼的，
 *      整条 URL 容易被截断，故保留两种配置形态。
 */
describe('renderGroupTemplate', () => {
  it('替换已知变量', () => {
    const out = renderGroupTemplate('{{buildingName}} 共 {{quantity}} 份', {
      buildingName: '国贸三期组',
      quantity: 23,
    });
    expect(out).toBe('国贸三期组 共 23 份');
  });

  it('未识别的占位原样保留（不删、不填空）', () => {
    const out = renderGroupTemplate('{{a}}-{{unknownVar}}-{{b}}', { a: '1', b: '2' });
    expect(out).toBe('1-{{unknownVar}}-2');
  });

  it('值里的花括号不会被二次解释', () => {
    // 防止「变量值里含 {{x}}」被当成模板再跑一遍
    const out = renderGroupTemplate('{{note}}', { note: '{{buildingName}}' });
    expect(out).toBe('{{buildingName}}');
  });

  it('null / undefined 渲染成空串，不是字符串 "null"', () => {
    expect(renderGroupTemplate('[{{x}}]', { x: null })).toBe('[]');
    expect(renderGroupTemplate('[{{x}}]', { x: undefined })).toBe('[]');
  });
});

describe('WecomGroupService', () => {
  const KEYS = ['WECOM_GROUP_WEBHOOK', 'WECOM_GROUP_WEBHOOK_KEY'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    for (const k of KEYS) delete process.env[k];
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k] as string;
    }
  });

  it('都没配 ⇒ enabled=false，send 返回 skipped 且不抛错', async () => {
    const svc = new WecomGroupService();
    expect(svc.enabled).toBe(false);
    await expect(svc.sendMarkdown('任何内容')).resolves.toEqual({
      ok: false,
      skipped: true,
    });
  });

  it('只给 KEY ⇒ enabled=true（URL 由服务自拼）', () => {
    process.env.WECOM_GROUP_WEBHOOK_KEY = 'k-selftest';
    expect(new WecomGroupService().enabled).toBe(true);
  });

  it('整条 URL 优先于 KEY', () => {
    process.env.WECOM_GROUP_WEBHOOK = 'https://example.invalid/hook?key=full';
    process.env.WECOM_GROUP_WEBHOOK_KEY = 'k-selftest';
    // 只断言可用性：真实地址不可达，send 必须**返回失败而不是抛错**
    const svc = new WecomGroupService();
    expect(svc.enabled).toBe(true);
    return expect(svc.sendMarkdown('x')).resolves.toMatchObject({ ok: false });
  });
});

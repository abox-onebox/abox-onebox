import { ShareService, buildInviteCode } from '../../src/modules/team-leader/share.service';

/**
 * 分享物料的**落点**与用户可见文案（2026-12-01）
 *
 * ## 这条防的是什么
 *
 * 分享卡片的 `path` 曾指向 `pages/leader-invite/leader-invite`（团长邀请中间页）。
 * 同事点开卡片，先看到一个「团长邀请你加入」的授权页，**一盒套餐都看不到** ——
 * 而团长转发时的预期是「给你们看看今天这盒」。用户实测反馈：看到的是分享页，
 * 不是套餐页，很奇怪。
 *
 * 落点改回首页后，邀请提示由首页顶部那条「XX 邀请你一起订」承担，
 * **点「跟随」才写归属**（不点也能下单，只是不计佣）。
 *
 * ## 为什么要一条单测盯着
 *
 * `LANDING_PATH` 是个私有常量，改一行就能把落点退回邀请页，而**没有任何门禁会红**：
 * 页面都注册着、都能打开、分享也照常发得出去。只有真人点开卡片才发现不对。
 * 所以这里把「落点必须是首页」写成断言 —— 谁改回去，`npm test` 立刻拦下。
 */
function makeService(): ShareService {
  // getShareMaterial 只用到 provider 的 isMock；storage 在本方法内不参与
  return new ShareService({ isMock: false } as never, {} as never);
}

const LEADER_ID = 6;
const LEADER = { id: LEADER_ID, realName: '大路' } as never;

describe('分享物料 · 落点是首页', () => {
  const material = makeService().getShareMaterial(LEADER);

  it('分享卡片落首页，不落邀请中间页', () => {
    expect(material.path).toBe('pages/index/index');
  });

  it('参数串带团长邀请码，端上可直接拼在 path 后面', () => {
    expect(material.shareQuery).toBe(`leaderCode=${buildInviteCode(LEADER_ID)}`);
  });

  it('邀请码格式为 LDR + 4 位零填充', () => {
    expect(material.inviteCode).toBe('LDR0006');
  });

  it('小程序码 scene 与邀请码同源（扫码头 App 读 scene 即得邀请码）', () => {
    expect(material.scene).toBe(material.inviteCode);
  });
});

describe('分享物料 · 用户可见文案', () => {
  const material = makeService().getShareMaterial(LEADER);

  it('标题与说明不含餐饮词（我们卖预包装食品，不是餐饮）', () => {
    const copy = `${material.title}${material.desc}`;
    for (const word of ['出餐', '取餐', '自提']) {
      expect(copy.includes(word)).toBe(false);
    }
  });

  it('说明里的送达时刻来自时间轴，不是手写常量', () => {
    expect(material.desc).toMatch(/\d{2}:\d{2}/);
  });
});

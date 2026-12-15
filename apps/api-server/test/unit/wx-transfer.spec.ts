import { generateKeyPairSync } from 'node:crypto';

import { ConfigService } from '@nestjs/config';

import { BizException } from '../../src/common/exceptions/biz.exception';
import { PayoutService } from '../../src/modules/finance/payout.service';
import {
  buildAuthorization,
  buildSignMessage,
  signMessage,
  verifySignature,
} from '../../src/providers/wx-transfer/wx-v3-signer';
import { buildTransferBody } from '../../src/providers/wx-transfer/real-wx-transfer.provider';
import {
  AuthorizedTransferInput,
  AuthorizationNotifyResult,
  AuthorizationQueryResult,
  AuthorizeInput,
  AuthorizeResult,
  TRANSFER_SCENE_COMMISSION,
  TransferInput,
  TransferNotifyResult,
  TransferQueryResult,
  TransferResult,
  WxTransferProvider,
} from '../../src/providers/wx-transfer/wx-transfer.provider';

/**
 * 微信商家转账通道单测
 *
 * ## 为什么这套测试的重点是「签名串」而不是「业务逻辑」
 *
 * 签名只有一个可见症状：`401`。它不会告诉你「第 5 行末尾少了个换行」，
 * 也不会告诉你「query 漏了 ?a=1」。等到线上才发现时，团长提现全部失败。
 * ⇒ 把「拼接结果」逐字符断言，比断言「函数被调用了」有价值得多。
 *
 * ## 自证（必报 / 必不报）
 *
 * | 样本 | 期望 | 说明 |
 * |---|---|---|
 * | 原报文 | 验签通过 | 必不报：真实且未改动的输入 |
 * | 报文改 1 个字符 | 验签失败 | 必报：证明 `verifySignature` 不是恒 true |
 * | 少一个末尾换行 | 与标准串**不相等** | 必报：证明拼接断言不是恒 true |
 */

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

describe('微信 v3 签名串', () => {
  it('五段拼接：方法 / URL / 时间戳 / 随机串 / 报文，末尾必须多一个换行', () => {
    const msg = buildSignMessage(
      'post',
      '/v3/fund-app/mch-transfer/transfer-bills',
      '1700000000',
      'abc',
      '{"a":1}',
    );
    expect(msg).toBe('POST\n/v3/fund-app/mch-transfer/transfer-bills\n1700000000\nabc\n{"a":1}\n');
    // 负控：少掉末尾那个换行就是另一个串 —— 微信只回 401，不会说哪里错
    expect(msg).not.toBe(
      'POST\n/v3/fund-app/mch-transfer/transfer-bills\n1700000000\nabc\n{"a":1}',
    );
    expect(msg.split('\n')).toHaveLength(6);
  });

  it('GET 的报文段是空串（不是 "null"、不是 "{}"）', () => {
    const msg = buildSignMessage(
      'GET',
      '/v3/fund-app/mch-transfer/transfer-bills/out-bill-no/WD1',
      '1700000000',
      'n',
      '',
    );
    expect(msg).toBe(
      'GET\n/v3/fund-app/mch-transfer/transfer-bills/out-bill-no/WD1\n1700000000\nn\n\n',
    );
  });

  it('签名可被对应公钥验过（必不报样本：真实报文）', () => {
    const msg = buildSignMessage('POST', '/v3/x', '1700000000', 'n', '{"a":1}');
    const sig = signMessage(msg, privateKey);
    expect(sig.length).toBeGreaterThan(100);
    expect(verifySignature(msg, sig, publicKey)).toBe(true);
  });

  it('报文改一个字符 → 验签必须失败（必报样本：证明校验器不是恒 true）', () => {
    const msg = buildSignMessage('POST', '/v3/x', '1700000000', 'n', '{"a":1}');
    const sig = signMessage(msg, privateKey);
    const tampered = msg.replace('{"a":1}', '{"a":2}');
    expect(verifySignature(tampered, sig, publicKey)).toBe(false);
    // 换一把公钥也必须失败（防止「随便一把钥匙都验过」这种假实现）
    const other = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).publicKey;
    expect(verifySignature(msg, sig, other)).toBe(false);
  });

  it('Authorization 头：前缀与五个键的顺序固定', () => {
    const { authorization, timestamp, nonce } = buildAuthorization(
      { mchId: '1900000109', serialNo: 'ABC123', privateKeyPem: privateKey },
      { method: 'POST', urlPath: '/v3/x', body: '{}', timestamp: '1700000000', nonce: 'N1' },
    );
    expect(timestamp).toBe('1700000000');
    expect(nonce).toBe('N1');
    expect(authorization.startsWith('WECHATPAY2-SHA256-RSA2048 ')).toBe(true);
    // 键序错 → 401；故逐段定位而不是 toContain（toContain 抓不到顺序问题）
    const parts = authorization.replace('WECHATPAY2-SHA256-RSA2048 ', '').split(',');
    expect(parts).toHaveLength(5);
    expect(parts[0]).toMatch(/^mchid="1900000109"$/);
    expect(parts[1]).toMatch(/^nonce_str="N1"$/);
    expect(parts[2]).toMatch(/^signature="[A-Za-z0-9+/=]+"$/);
    expect(parts[3]).toBe('timestamp="1700000000"');
    expect(parts[4]).toBe('serial_no="ABC123"');
  });
});

/** 恒成功的假通道（用于门禁与幂等断言，不触网） */
class FakeChannel extends WxTransferProvider {
  readonly calls: TransferInput[] = [];
  constructor(private readonly mock: boolean) {
    super();
  }
  get isMock(): boolean {
    return this.mock;
  }
  async transfer(input: TransferInput): Promise<TransferResult> {
    this.calls.push(input);
    return { billNo: `BILL-${input.outBillNo}`, state: 'WAIT_USER_CONFIRM', packageInfo: 'PKG' };
  }
  async query(outBillNo: string): Promise<TransferQueryResult> {
    return { found: true, state: 'SUCCESS', billNo: `BILL-${outBillNo}` };
  }
  async parseNotify(): Promise<TransferNotifyResult> {
    return { outBillNo: 'WD1', state: 'SUCCESS', success: true };
  }

  // ---- 2026-12-15：免确认收款授权（新增的 5 个抽象方法）----
  async authorize(input: AuthorizeInput): Promise<AuthorizeResult> {
    return { state: 'WAIT_USER_CONFIRM', packageInfo: `PKG-${input.outAuthorizationNo}` };
  }
  async queryAuthorization(): Promise<AuthorizationQueryResult> {
    return { found: false, state: 'UNKNOWN' };
  }
  async revokeAuthorization(): Promise<void> {
    // 假通道无需动作
  }
  async transferByAuthorization(input: AuthorizedTransferInput): Promise<TransferResult> {
    this.calls.push({ ...input, openid: '' });
    return { billNo: `BILL-${input.outBillNo}`, state: 'WAIT_USER_CONFIRM' };
  }
  async parseAuthorizationNotify(): Promise<AuthorizationNotifyResult> {
    return { outAuthorizationNo: 'PA1', state: 'TAKING_EFFECT', effective: true };
  }
}

function svc(opts: { enabled: boolean; isMock?: boolean; maxFen?: number }) {
  const cfg = {
    get: (key: string) => {
      if (key === 'wechat.pay.transfer.enabled') return opts.enabled;
      if (key === 'wechat.pay.transfer.maxFen') return opts.maxFen;
      return undefined;
    },
  } as unknown as ConfigService;
  const channel = new FakeChannel(opts.isMock ?? false);
  return { service: new PayoutService(channel, cfg), channel };
}

describe('PayoutService 门禁（调用通道之前就该拦住）', () => {
  it('通道未开通 → 拒绝，且**一次都不调通道**', async () => {
    const { service, channel } = svc({ enabled: false, isMock: false });
    expect(service.isReady).toBe(false);
    await expect(
      service.submit({ outBillNo: 'WD1', openid: 'o1', amountFen: 206, remark: 'x' }),
    ).rejects.toBeInstanceOf(BizException);
    expect(channel.calls).toHaveLength(0);
  });

  it('mock 通道不受开关约束（本地开发不该被「没申请权限」挡住）', () => {
    const { service } = svc({ enabled: false, isMock: true });
    expect(service.isReady).toBe(true);
  });

  it('缺 openid → 拒绝并给出可执行建议（人工打款）', () => {
    const { service } = svc({ enabled: true });
    try {
      service.assertCanPay({ openid: '', amountFen: 206 });
      throw new Error('应当拒绝但没有');
    } catch (e) {
      expect(e).toBeInstanceOf(BizException);
      expect((e as BizException).message).toContain('人工打款');
    }
  });

  it('金额为 0 → 拒绝', () => {
    const { service } = svc({ enabled: true });
    expect(() => service.assertCanPay({ openid: 'o1', amountFen: 0 })).toThrow(BizException);
  });

  it('超过单笔上限 → 拒绝；恰好等于上限 → 放行', () => {
    const { service } = svc({ enabled: true, maxFen: 50_000 });
    expect(() => service.assertCanPay({ openid: 'o1', amountFen: 50_001 })).toThrow(BizException);
    expect(() => service.assertCanPay({ openid: 'o1', amountFen: 50_000 })).not.toThrow();
  });

  /**
   * ⛔ 默认上限必须是 **200 元（20_000 分）**，不是 500 元。
   *
   * 500 元是旧版「分销返佣」的单笔上限；新版商家转账默认「单笔 200 / 单日单用户 2000」，
   * 且「修改额度」页里单笔最高也只能设到 200。
   * 若兜底写成 500，本地闸门会放行 300 元的单子，接着被微信以额度不足拒绝 ——
   * 运营看到的现象是「系统让发、微信不让发」，最难排查的那一类。
   */
  it('未配置上限时兜底 200 元：200 元放行、200.01 元拒绝', () => {
    const { service } = svc({ enabled: true });
    expect(() => service.assertCanPay({ openid: 'o1', amountFen: 20_000 })).not.toThrow();
    expect(() => service.assertCanPay({ openid: 'o1', amountFen: 20_001 })).toThrow(BizException);
  });
});

describe('PayoutService 透传', () => {
  it('单号原样交给通道（幂等键不许被加工）', async () => {
    const { service, channel } = svc({ enabled: true });
    const r = await service.submit({
      outBillNo: 'WD2026121088933545',
      openid: 'o1',
      amountFen: 206,
      remark: 'ABox佣金提现 WD2026121088933545',
      userName: '柯昌学',
    });
    expect(channel.calls).toHaveLength(1);
    expect(channel.calls[0].outBillNo).toBe('WD2026121088933545');
    expect(channel.calls[0].amountFen).toBe(206);
    expect(r.state).toBe('WAIT_USER_CONFIRM');
    expect(r.packageInfo).toBe('PKG');
  });

  it('报备信息原样透传给通道（业务层不做加工）', async () => {
    const { service, channel } = svc({ enabled: true });
    const infos = [{ infoType: '岗位类型', infoContent: '团长' }];
    await service.submit({
      outBillNo: 'WD2',
      openid: 'o1',
      amountFen: 206,
      remark: 'x',
      reportInfos: infos,
    });
    expect(channel.calls[0].reportInfos).toEqual(infos);
  });

  it('通道抛错 → 翻成 BizException 且提示「先查单、别换单重发」', async () => {
    class Boom extends WxTransferProvider {
      get isMock(): boolean {
        return false;
      }
      async transfer(): Promise<TransferResult> {
        throw new Error('HTTP 500 SYSTEM_ERROR');
      }
      async query(): Promise<TransferQueryResult> {
        return { found: false, state: 'UNKNOWN' };
      }
      async parseNotify(): Promise<TransferNotifyResult> {
        return { outBillNo: '', state: 'UNKNOWN', success: false };
      }
      // 免确认收款授权：Boom 只用测 transfer 抛错，其余方法不被调用
      async authorize(): Promise<AuthorizeResult> {
        throw new Error('Boom.authorize');
      }
      async queryAuthorization(): Promise<AuthorizationQueryResult> {
        throw new Error('Boom.queryAuthorization');
      }
      async revokeAuthorization(): Promise<void> {
        throw new Error('Boom.revokeAuthorization');
      }
      async transferByAuthorization(): Promise<TransferResult> {
        throw new Error('Boom.transferByAuthorization');
      }
      async parseAuthorizationNotify(): Promise<AuthorizationNotifyResult> {
        throw new Error('Boom.parseAuthorizationNotify');
      }
    }
    const cfg = {
      get: (k: string) =>
        k === 'wechat.pay.transfer.enabled'
          ? true
          : k === 'wechat.pay.transfer.maxFen'
            ? 50_000
            : undefined,
    } as unknown as ConfigService;
    const s = new PayoutService(new Boom(), cfg);
    await expect(
      s.submit({ outBillNo: 'WD1', openid: 'o1', amountFen: 100, remark: 'x' }),
    ).rejects.toThrow(/不要直接换单重发/);
  });
});

/**
 * 「佣金报酬」场景（1005）的报备参数
 *
 * 官方原文：该场景下 `transfer_scene_report_infos`「需固定传两条明细」，
 * `info_type` 必须分别是「岗位类型」与「报酬说明」。
 * ⛔ 漏传的报错是笼统的 `PARAM_ERROR`，看起来像签名错 —— 线上第一次转账才炸。
 *
 * 自证：
 * | 样本 | 期望 | 说明 |
 * |---|---|---|
 * | sceneId=1005 | 两条，info_type 逐字匹配 | 必报：漏了这条参数就没了 |
 * | sceneId=1001 | 请求体无该键 | 必不报：证明断言不是恒真 |
 */
describe('佣金报酬场景（1005）报备参数', () => {
  const ctx = {
    appId: 'wx123',
    sceneId: TRANSFER_SCENE_COMMISSION,
    notifyUrl: 'https://api.example.com/pay/transfer-notify',
    reportJobType: '团长',
    reportJobDesc: '团长推广佣金',
  };
  const input: TransferInput = {
    outBillNo: 'WD2026121088933545',
    openid: 'oOpenId1234567890',
    amountFen: 206,
    remark: 'ABox佣金提现 WD2026121088933545',
  };

  it('必报：1005 场景自动带两条，info_type 逐字是「岗位类型」「报酬说明」', () => {
    const body = buildTransferBody(input, ctx) as {
      transfer_scene_report_infos?: Array<{ info_type: string; info_content: string }>;
    };
    expect(body.transfer_scene_report_infos).toHaveLength(2);
    expect(body.transfer_scene_report_infos?.map((r) => r.info_type)).toEqual([
      '岗位类型',
      '报酬说明',
    ]);
    expect(body.transfer_scene_report_infos?.[0].info_content).toBe('团长');
    expect(body.transfer_scene_report_infos?.[1].info_content).toBe('团长推广佣金');
  });

  it('必不报：非 1005 场景不带该键（多传是参数错误，不是「多点更保险」）', () => {
    const body = buildTransferBody(input, { ...ctx, sceneId: '1001' }) as Record<string, unknown>;
    expect('transfer_scene_report_infos' in body).toBe(false);
  });

  it('自定义报备覆盖默认值，超长按微信上限截断（info_type 15 / info_content 32）', () => {
    const body = buildTransferBody(
      {
        ...input,
        reportInfos: [
          // 17 字符 → 截到 15
          { infoType: '一二三四五六七八九十一二三四五六七', infoContent: '团长' },
          // 40 字符 → 截到 32
          { infoType: '报酬说明', infoContent: '一'.repeat(40) },
        ],
      },
      ctx,
    ) as { transfer_scene_report_infos: Array<{ info_type: string; info_content: string }> };
    expect(body.transfer_scene_report_infos[0].info_type).toHaveLength(15);
    expect(body.transfer_scene_report_infos[1].info_content).toHaveLength(32);
  });

  it('notify_url 为空 → 请求体里不出现空的 notify_url（微信会当成非法地址）', () => {
    const body = buildTransferBody(input, { ...ctx, notifyUrl: '' });
    expect('notify_url' in body).toBe(false);
  });
});

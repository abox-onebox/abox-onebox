import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';

import { ErrorCode } from '../../src/common/constants/error-code';
import { BizException } from '../../src/common/exceptions/biz.exception';
import { RealWxPayProvider } from '../../src/providers/wx-pay/real-wx-pay.provider';

/**
 * 微信支付 real 通道 · JSAPI 统一下单的**返回结构解析**（离线）
 *
 * ## 为什么必须钉死这个
 *
 * 2026-11-25 22:52 生产首笔真实试付失败，端上弹「支付单创建失败，请稍后重试」，
 * 而服务端日志里明明写着 `HTTP=200`、`package: "prepay_id=wx..."`、`paySign` 齐全。
 *
 * 根因在 `wechatpay-node-v3@2.2.1` 的 `transactions_jsapi`：HTTP 200 时它把整个
 * `result.data` **替换**成小程序调起支付参数，原始的 `prepay_id` 被拼进
 * `package: "prepay_id=wx..."`，**顶层不再有 `prepay_id`**。
 *
 * 旧判据 `if (res.status !== 200 || !res.data?.prepay_id)` 因此**恒为真**：
 * 微信已受理、预支付单已生成，我们仍然抛错。⇒ 从 11-12 切 real 那天起，
 * 每一笔 JSAPI 下单都在「成功之后」被自己判死。
 *
 * ⚠️ 这也解释了为什么裸 HTTP 探针（scripts/probes/verify-wxpay-*.mjs）一路显示正常：
 *    探针自己发请求、自己解析 JSON，**绕过了 SDK 这一层封装**。
 *    ⇒ 「凭据可用」与「业务链路可用」是两件事，探针不能互相顶替。
 *
 * ## 用例设计（防「恒真」与「恒假」）
 *
 * 成功样本用**真实 SDK 的成功形态**（无顶层 prepay_id），失败样本用真实错误形态；
 * 另加一条「未来 SDK 升级回顶层 prepay_id」的兼容样本，避免修好今天、改死明天。
 */

const MERCHANT_PRIVATE_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
}).privateKey;

function writeTempPrivateKey(pem: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'abox-wxpay-prepay-'));
  const p = join(dir, 'apiclient_key.pem');
  writeFileSync(p, pem);
  return p;
}

function fakeConfig(): ConfigService {
  const map: Record<string, string | boolean> = {
    'wechat.mini.appId': 'wxappid_for_test',
    'wechat.pay.mchId': '1900000109',
    'wechat.pay.apiV3Key': 'ABoxOneBoxTestApiV3Key_32bytesOK',
    'wechat.pay.serialNo': 'MERCHANTSERIAL0000000000001',
    'wechat.pay.notifyUrl': 'https://api.abox.example.com/api/v1/pay/notify',
    'wechat.pay.refundNotifyUrl': '',
    'wechat.pay.platformCertPath': '',
    'wechat.pay.autoFetchCert': false,
    'wechat.pay.privateKeyPath': writeTempPrivateKey(MERCHANT_PRIVATE_KEY),
  };
  return { get: (k: string) => map[k] } as unknown as ConfigService;
}

/** SDK 成功时 `result.data` 的真实形态（无顶层 prepay_id） */
function sdkJsapiSuccess(prepayId: string): Record<string, unknown> {
  return {
    appId: 'wxappid_for_test',
    timeStamp: '1795618373',
    nonceStr: 'qp66osnlpc',
    package: `prepay_id=${prepayId}`,
    signType: 'RSA',
    paySign: 'mOCKsignatureAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  };
}

type FakeResponse = { status: number; data?: unknown; error?: unknown; errRaw?: unknown };

function makeProvider(res: FakeResponse): RealWxPayProvider {
  const p = new RealWxPayProvider(fakeConfig());
  // 只替换 client，不碰其它初始化逻辑：本组用例要验的是「拿到响应之后怎么判」
  (p as unknown as { client: unknown }).client = {
    transactions_jsapi: async () => res,
  };
  return p;
}

const INPUT = {
  orderNo: 'AB2026112500511130',
  amountFen: 2580,
  description: 'ABox 一盒 · 周一周盒（2026-11-26）',
  openid: 'oTestOpenidForUnitTest0000000000',
};

describe('RealWxPayProvider · JSAPI 统一下单返回解析', () => {
  it('SDK 成功形态（prepay_id 藏在 package 里）⇒ 必须判成功，不能抛错', async () => {
    const p = makeProvider({ status: 200, data: sdkJsapiSuccess('wx2239399414521146450000041') });

    const r = await p.createPrepay(INPUT);

    expect(r.prepayId).toBe('wx2239399414521146450000041');
    expect(r.payParams.package).toBe('prepay_id=wx2239399414521146450000041');
    expect(r.payParams.timeStamp).toBe('1795618373');
    expect(r.payParams.nonceStr).toBe('qp66osnlpc');
    expect(r.payParams.signType).toBe('RSA');
    expect(r.payParams.paySign).toContain('mOCK');
  });

  it('兼容：若将来 SDK 把 prepay_id 也放回顶层，仍应取到同一个值', async () => {
    const data = { ...sdkJsapiSuccess('wx2239399414521146450000041') };
    const p = makeProvider({
      status: 200,
      data: { ...data, prepay_id: 'wx2239399414521146450000041' },
    });

    await expect(p.createPrepay(INPUT)).resolves.toMatchObject({
      prepayId: 'wx2239399414521146450000041',
    });
  });

  it('真失败（HTTP 400 + 错误码）⇒ 必须抛 PAY_CREATE_FAILED，不可当成功', async () => {
    const p = makeProvider({
      status: 400,
      data: { code: 'PARAM_ERROR', message: '无效的openid' },
      error: { code: 'PARAM_ERROR', message: '无效的openid' },
    });

    await expect(p.createPrepay(INPUT)).rejects.toBeInstanceOf(BizException);
    await expect(p.createPrepay(INPUT)).rejects.toMatchObject({
      code: ErrorCode.PAY_CREATE_FAILED,
    });
  });

  it('HTTP 200 但缺调起参数（无 paySign）⇒ 必须抛错，不把残缺参数丢给端上', async () => {
    const data = sdkJsapiSuccess('wx2239399414521146450000041');
    delete (data as { paySign?: string }).paySign;
    const p = makeProvider({ status: 200, data });

    await expect(p.createPrepay(INPUT)).rejects.toMatchObject({
      code: ErrorCode.PAY_CREATE_FAILED,
    });
  });

  it('package 形态异常（既无顶层 prepay_id 也不以 prepay_id= 开头）⇒ 必须抛错', async () => {
    const p = makeProvider({
      status: 200,
      data: {
        appId: 'wxappid_for_test',
        timeStamp: '1795618373',
        nonceStr: 'qp66osnlpc',
        package: 'something-else',
        signType: 'RSA',
        paySign: 'mOCKsignature',
      },
    });

    await expect(p.createPrepay(INPUT)).rejects.toMatchObject({
      code: ErrorCode.PAY_CREATE_FAILED,
    });
  });
});

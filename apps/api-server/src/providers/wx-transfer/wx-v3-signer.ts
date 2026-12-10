import { createSign, createVerify, randomBytes } from 'node:crypto';

/**
 * 微信支付 APIv3 请求签名（RSA-SHA256 · 商户 API 私钥）
 *
 * ## 为什么不用 SDK
 *
 * `wechatpay-node-v3@2.2.1` 只有 `batches_transfer`（**旧版**商家转账 `/v3/transfer/batches`），
 * 而新版「商家转账」走的是 `/v3/fund-app/mch-transfer/transfer-bills` —— 两者不是同一套接口，
 * 旧版对新开通商户已不可用（2025-01-15 起新版上线）。升级 SDK 会连带影响已跑通的支付/退款，
 * 故这里**只补签名这一层**：规范稳定（五段拼接 + RSA-SHA256），不随 SDK 版本漂移。
 *
 * ## 签名串的五个部分，缺一不可
 *
 * ```
 * HTTP方法\n
 * URL（含 query，不含域名与端口）\n
 * 时间戳（秒）\n
 * 随机串\n
 * 请求报文主体（GET 用空串）\n     ← 末尾这个换行最容易被漏，漏了恒 401
 * ```
 *
 * ⚠️ `URL` 必须是**实际发出的**那一段：带 query 就必须带 query，编码方式也要一致。
 *    拼错一个字符的现象是 `401 SIGN_ERROR`，而不是 404 —— 很容易误判成密钥有问题。
 */

export interface WxV3Creds {
  mchId: string;
  /** 商户 API 证书序列号（`WXPAY_SERIAL_NO`） */
  serialNo: string;
  /** 商户 API 私钥 PEM 内容（不是路径） */
  privateKeyPem: string;
}

/** 32 位以内、数字+大小写字母即可；微信只要求不重复 */
export function makeNonce(): string {
  return randomBytes(16).toString('hex');
}

/** 秒级时间戳（微信要求与服务器时间偏差 ≤5 分钟） */
export function nowSec(): string {
  return String(Math.floor(Date.now() / 1000));
}

/**
 * 拼签名串
 *
 * 单独导出是为了**能被单测直接断言**：签名错了整个通道全挂，
 * 但报错只有一句 `401`，不可能靠线上现象反推是哪个换行漏了。
 */
export function buildSignMessage(
  method: string,
  urlPath: string,
  timestamp: string,
  nonce: string,
  body: string,
): string {
  return `${method.toUpperCase()}\n${urlPath}\n${timestamp}\n${nonce}\n${body}\n`;
}

export function signMessage(message: string, privateKeyPem: string): string {
  return createSign('RSA-SHA256').update(message, 'utf8').sign(privateKeyPem, 'base64');
}

export function verifySignature(
  message: string,
  signatureB64: string,
  publicKeyOrCertPem: string,
): boolean {
  try {
    return createVerify('RSA-SHA256')
      .update(message, 'utf8')
      .verify(publicKeyOrCertPem, signatureB64, 'base64');
  } catch {
    // 公钥格式不对 / 签名不是 base64 —— 一律按「验不过」处理，绝不抛成 500
    return false;
  }
}

/**
 * 生成 `Authorization` 头
 *
 * 格式是**固定的键序**：`mchid / nonce_str / signature / timestamp / serial_no`。
 * 微信按位解析，顺序错了直接 401（不报「顺序错」，只说签名失败）。
 */
export function buildAuthorization(
  creds: WxV3Creds,
  args: { method: string; urlPath: string; body: string; timestamp?: string; nonce?: string },
): { authorization: string; timestamp: string; nonce: string; message: string } {
  const timestamp = args.timestamp ?? nowSec();
  const nonce = args.nonce ?? makeNonce();
  const message = buildSignMessage(args.method, args.urlPath, timestamp, nonce, args.body);
  const signature = signMessage(message, creds.privateKeyPem);

  const authorization =
    'WECHATPAY2-SHA256-RSA2048 ' +
    `mchid="${creds.mchId}",` +
    `nonce_str="${nonce}",` +
    `signature="${signature}",` +
    `timestamp="${timestamp}",` +
    `serial_no="${creds.serialNo}"`;

  return { authorization, timestamp, nonce, message };
}

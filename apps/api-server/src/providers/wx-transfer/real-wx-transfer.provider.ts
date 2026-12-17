import {
  constants,
  createDecipheriv,
  createPublicKey,
  publicEncrypt,
  X509Certificate,
} from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { buildAuthorization, verifySignature, WxV3Creds } from './wx-v3-signer';
import {
  AuthorizationNotifyResult,
  AuthorizationQueryResult,
  AuthorizeInput,
  AuthorizeResult,
  AuthorizedTransferInput,
  defaultSceneReportInfos,
  sanitizeUserDisplayName,
  TransferInput,
  TransferNotifyResult,
  TransferQueryResult,
  TransferResult,
  WxAuthState,
  WxTransferProvider,
  WxTransferState,
} from './wx-transfer.provider';

const DEFAULT_API_BASE = 'https://api.mch.weixin.qq.com';
const TRANSFER_PATH = '/v3/fund-app/mch-transfer/transfer-bills';
/** 免确认收款授权（申请 / 查询 / 解除） */
const AUTH_PATH = '/v3/fund-app/mch-transfer/user-confirm-authorization';
/** 用户授权后转账（body 无 openid，收款人由授权单决定） */
const AUTHORIZED_TRANSFER_PATH = '/v3/fund-app/mch-transfer/transfer-bills/transfer';
/** 回调时间戳容差（秒）—— 与支付回调同口径，见 `real-wx-pay.provider.ts` */
const NOTIFY_MAX_SKEW_SEC = 300;
const HTTP_TIMEOUT_MS = 10_000;

/** 微信返回的 `state` 全集；未知值归 `UNKNOWN`（**不得**归 FAIL，见 provider 抽象头注） */
const KNOWN_STATES: WxTransferState[] = [
  'WAIT_USER_CONFIRM',
  'TRANSFERING',
  'SUCCESS',
  'FAIL',
  'CANCELING',
  'CANCELLED',
];

/** 授权单状态全集（`CLOSED` = 用户超期未确认或已解除） */
const KNOWN_AUTH_STATES: WxAuthState[] = ['WAIT_USER_CONFIRM', 'TAKING_EFFECT', 'CLOSED'];

/**
 * 转账单状态解析（`WxTransferState`）
 *
 * ⚠️ 2026-12-15：**不要**把它和下面的 `toAuthState` 合并 —— 两者是两套枚举
 *    （转账单有 TRANSFERING/SUCCESS/FAIL，授权单有 TAKING_EFFECT/CLOSED）。
 *    先前把本函数改名成 `toAuthState` 后，4 处转账解析调用（295/329/384/521）
 *    找不到 `toState`，其中 384 行是**已在线上跑的收款回调**解析路径。
 */
function toState(raw: unknown): WxTransferState {
  const s = String(raw ?? '').toUpperCase();
  return (KNOWN_STATES as string[]).includes(s) ? (s as WxTransferState) : 'UNKNOWN';
}

function toAuthState(raw: unknown): WxAuthState {
  const s = String(raw ?? '').toUpperCase();
  return (KNOWN_AUTH_STATES as string[]).includes(s) ? (s as WxAuthState) : 'UNKNOWN';
}

/**
 * 微信「商家转账」真实实现（`PROVIDER_MODE=real` 且 `WXPAY_TRANSFER_ENABLED=1`）
 *
 * ## 接口
 *   · 发起 `POST /v3/fund-app/mch-transfer/transfer-bills`
 *   · 查单 `GET  /v3/fund-app/mch-transfer/transfer-bills/out-bill-no/{out_bill_no}`
 *   · 回调 验签 + AES-256-GCM 解密
 *
 * ## ⛔ 三个必配项，缺任何一个都**在调用时** fail-closed（不在启动时崩）
 *
 *   `WXPAY_TRANSFER_SCENE_ID`  转账场景 ID（商户平台 → 产品中心 → 商家转账 里申请到的那个）
 *   `WXPAY_TRANSFER_NOTIFY_URL` 回调地址；不配则由 `WXPAY_NOTIFY_URL` 派生
 *   `WXPAY_TRANSFER_MAX_FEN`   单笔上限（默认 50000 = 500 元，「分销返佣」场景的硬上限）
 *
 * ⛔ **场景 ID 绝不写死**：官方两处文档给的编号并不一致（商户版举例 `1000` 现金营销、
 *    服务商版举例 `1001`），照抄一个猜的值只会得到 `PARAM_ERROR`，且看不出是哪个字段错。
 *    必须以商户平台申请到的为准，配进来。
 *
 * ## 为什么自己写验签而不复用 `RealWxPayProvider`
 *
 * 那套 `platformCert()` / `loadPublicKey()` 是 `private`，抽公共基类要动**已跑通线上收款**的
 * 通道 —— 一个改动失误的代价是「用户付不了钱」。故此处自建一份（约 60 行），
 * 等两条通道都稳定后再收敛。刻意重复，不是疏忽。
 */
/**
 * 组装「发起转账」请求体（纯函数，便于单测锁死必填参数）
 *
 * ⛔ 抽出来的唯一原因：`transfer_scene_report_infos` 是「佣金报酬」场景的硬性要求，
 *    漏了只会得到笼统的 `PARAM_ERROR`（看起来像签名/证书错），线上第一次转账才暴露。
 *    纯函数可以直接断言「1005 场景一定带两条、非 1005 一定不带」。
 */
export function buildTransferBody(
  input: TransferInput,
  ctx: {
    appId: string;
    sceneId: string;
    notifyUrl: string;
    reportJobType: string;
    reportJobDesc: string;
  },
): Record<string, unknown> {
  const reportInfos =
    input.reportInfos ?? defaultSceneReportInfos(ctx.sceneId, ctx.reportJobType, ctx.reportJobDesc);
  return {
    appid: ctx.appId,
    out_bill_no: input.outBillNo,
    transfer_scene_id: ctx.sceneId,
    openid: input.openid,
    transfer_amount: input.amountFen,
    transfer_remark: input.remark.slice(0, 32),
    ...(ctx.notifyUrl ? { notify_url: ctx.notifyUrl } : {}),
    ...(reportInfos.length
      ? {
          transfer_scene_report_infos: reportInfos.map((r) => ({
            // 微信长度限制：info_type 1–15、info_content 1–32（按字符）
            info_type: r.infoType.slice(0, 15),
            info_content: r.infoContent.slice(0, 32),
          })),
        }
      : {}),
  };
}

/**
 * 组装「用户授权后转账」请求体（纯函数，便于单测锁死必填参数）
 *
 * ⛔ 与 `buildTransferBody` 的差别有二：
 *    ① **不带 `openid`**：微信该接口 body 里没有 openid 字段，收款人由 `authorization_id` 决定。
 *       把 openid 一起发过去会得到 `PARAM_ERROR`，而报错不会指出「多了个字段」。
 *    ② **不带 `notify_url`**：2026-12-17 线上实测该接口回
 *       `400 PARAM_ERROR：不支持传入notify_url参数`（普通转账接口才接受）。
 *       到账结果靠响应里的 `state`（SUCCESS 直接收口）或后台「查结果」查单。
 */
export function buildAuthorizedTransferBody(
  input: AuthorizedTransferInput,
  ctx: {
    appId: string;
    sceneId: string;
    reportJobType: string;
    reportJobDesc: string;
  },
): Record<string, unknown> {
  const reportInfos =
    input.reportInfos ?? defaultSceneReportInfos(ctx.sceneId, ctx.reportJobType, ctx.reportJobDesc);
  return {
    appid: ctx.appId,
    out_bill_no: input.outBillNo,
    transfer_scene_id: ctx.sceneId,
    authorization_id: input.authorizationId,
    transfer_amount: input.amountFen,
    transfer_remark: input.remark.slice(0, 32),
    ...(reportInfos.length
      ? {
          transfer_scene_report_infos: reportInfos.map((r) => ({
            info_type: r.infoType.slice(0, 15),
            info_content: r.infoContent.slice(0, 32),
          })),
        }
      : {}),
  };
}

export class RealWxTransferProvider extends WxTransferProvider {
  private readonly logger = new Logger('WxTransfer:real');

  private readonly appId: string;
  private readonly mchId: string;
  private readonly apiV3Key: string;
  private readonly serialNo: string;
  private readonly apiBase: string;
  private readonly sceneId: string;
  private readonly notifyUrl: string;
  private readonly maxFen: number;
  private readonly sendUserName: boolean;
  private readonly reportJobType: string;
  private readonly reportJobDesc: string;
  private readonly privateKeyPath: string;
  private readonly platformCertPath: string;
  private readonly publicKeyPath: string;
  private readonly publicKeyId: string;

  private readonly missing: string[] = [];

  private creds: WxV3Creds | null = null;
  private credsErr: string | null = null;
  /** 微信支付公钥 PEM（公钥模式）；没有它就只能靠平台证书验签 */
  private payPublicKey: string | null = null;
  private readonly certs = new Map<string, string>();

  constructor(private readonly config: ConfigService) {
    super();
    this.appId = this.config.get<string>('wechat.mini.appId') ?? '';
    this.mchId = this.config.get<string>('wechat.pay.mchId') ?? '';
    this.apiV3Key = this.config.get<string>('wechat.pay.apiV3Key') ?? '';
    this.serialNo = this.config.get<string>('wechat.pay.serialNo') ?? '';
    this.privateKeyPath = this.config.get<string>('wechat.pay.privateKeyPath') ?? '';
    this.platformCertPath = this.config.get<string>('wechat.pay.platformCertPath') ?? '';
    this.publicKeyPath = this.config.get<string>('wechat.pay.publicKeyPath') ?? '';
    this.publicKeyId = this.config.get<string>('wechat.pay.publicKeyId') ?? '';
    this.apiBase = this.config.get<string>('wechat.pay.apiBase') ?? DEFAULT_API_BASE;

    const t = 'wechat.pay.transfer';
    this.sceneId = this.config.get<string>(`${t}.sceneId`) ?? '';
    this.notifyUrl = this.config.get<string>(`${t}.notifyUrl`) ?? '';
    // 兜底同 config：新版默认单笔 200 元（旧版分销返佣才是 500 元）
    this.maxFen = this.config.get<number>(`${t}.maxFen`) ?? 20_000;
    this.sendUserName = this.config.get<boolean>(`${t}.sendUserName`) ?? false;
    this.reportJobType = this.config.get<string>(`${t}.reportJobType`) ?? '团长';
    this.reportJobDesc = this.config.get<string>(`${t}.reportJobDesc`) ?? '团长推广佣金';

    if (!this.appId) this.missing.push('WX_MINI_APPID');
    if (!this.mchId) this.missing.push('WXPAY_MCH_ID');
    if (!this.apiV3Key) this.missing.push('WXPAY_API_V3_KEY');
    if (!this.serialNo) this.missing.push('WXPAY_SERIAL_NO');
    if (!this.privateKeyPath) this.missing.push('WXPAY_PRIVATE_KEY_PATH');
    if (!this.sceneId) this.missing.push('WXPAY_TRANSFER_SCENE_ID');

    if (this.missing.length) {
      // 与支付通道同口径：只 WARN，服务照常起（自检要看得到「为什么没开」）
      this.logger.warn(
        `微信商家转账参数不完整（缺 ${this.missing.join(' / ')}），real 通道调用将失败`,
      );
      return;
    }

    try {
      this.creds = {
        mchId: this.mchId,
        serialNo: this.serialNo,
        privateKeyPem: this.readPem(this.privateKeyPath).toString('utf8'),
      };
      this.loadPublicKey();
      this.loadLocalCerts();
      if (!this.notifyUrl) {
        this.logger.warn(
          'WXPAY_TRANSFER_NOTIFY_URL 未配且无法由 WXPAY_NOTIFY_URL 派生：' +
            '转账结果只能靠后台轮询补齐（团长已到账、平台账未动）',
        );
      } else {
        this.logger.log(
          `微信商家转账已就绪：场景 ${this.sceneId} 单笔上限 ${this.maxFen / 100} 元 ` +
            `回调 ${this.notifyUrl}（姓名校验 ${this.sendUserName ? '开' : '关'}）`,
        );
      }
    } catch (e) {
      this.credsErr = (e as Error).message;
      this.creds = null;
      this.logger.error(`微信商家转账初始化失败：${this.credsErr}`);
    }
  }

  get isMock(): boolean {
    return false;
  }

  // ==========================================================================
  // ① 发起转账
  // ==========================================================================

  async transfer(input: TransferInput): Promise<TransferResult> {
    const creds = this.ensureCreds();
    if (!this.sceneId) {
      throw new Error('缺少 WXPAY_TRANSFER_SCENE_ID —— 不能猜一个场景编号去发真钱');
    }
    if (input.amountFen <= 0) throw new Error(`转账金额必须为正：${input.amountFen}`);
    if (input.amountFen > this.maxFen) {
      throw new Error(
        `单笔 ${input.amountFen / 100} 元超过通道上限 ${this.maxFen / 100} 元` +
          '（商户平台「转账额度」里的单笔上限；要更高须走「提高限制额度」申请，不能只在本地清配置）',
      );
    }

    // ⛔「佣金报酬」(1005) 必传两条报备：岗位类型 + 报酬说明。缺了只会得到笼统的 PARAM_ERROR。
    //    `user_recv_perception` 刻意不传：官方默认值就是「劳务报酬」，与佣金性质一致，
    //    多传一个枚举只会多一处可能填错的地方。
    const body = buildTransferBody(input, {
      appId: this.appId,
      sceneId: this.sceneId,
      notifyUrl: this.notifyUrl,
      reportJobType: this.reportJobType,
      reportJobDesc: this.reportJobDesc,
    });

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };

    if (this.sendUserName && input.userName) {
      // ⚠️ 传了姓名就必须加密 + 带 Wechatpay-Serial，否则微信按「明文敏感字段」直接拒
      body.user_name = this.encryptSensitive(input.userName);
      headers['Wechatpay-Serial'] = this.publicKeyId || this.serialNo;
    }

    const res = await this.post(TRANSFER_PATH, body, creds, headers);

    // 微信对「同单号重复发起」是幂等的：会返回同一张单的当前状态 —— 这正是我们要的
    const state = toState(res?.state);
    const billNo = res?.transfer_bill_no ? String(res.transfer_bill_no) : undefined;
    if (!billNo) {
      this.logger.warn(
        `发起转账已受理但响应缺 transfer_bill_no outBillNo=${input.outBillNo} state=${state}`,
      );
    }
    this.logger.log(
      `[real] 发起转账 outBillNo=${input.outBillNo} 金额=${input.amountFen}分 ` +
        `state=${state} billNo=${billNo ?? '-'}`,
    );

    return {
      billNo,
      state,
      packageInfo: res?.package_info ? String(res.package_info) : undefined,
      raw: res,
    };
  }

  // ==========================================================================
  // ② 查单（重试前置动作）
  // ==========================================================================

  async query(outBillNo: string): Promise<TransferQueryResult> {
    const creds = this.ensureCreds();
    const path = `${TRANSFER_PATH}/out-bill-no/${encodeURIComponent(outBillNo)}`;
    const res = await this.get(path, creds);

    if (res.status === 404) {
      this.logger.warn(`[real] 查转账单：微信侧无此单 outBillNo=${outBillNo}（可能未送达）`);
      return { found: false, state: 'UNKNOWN', raw: res.data };
    }
    const data = res.data as { state?: string; transfer_bill_no?: string; fail_reason?: string };
    const state = toState(data?.state);
    this.logger.log(
      `[real] 查转账单 outBillNo=${outBillNo} state=${state}` +
        (data?.fail_reason ? ` 失败原因=${data.fail_reason}` : ''),
    );
    return {
      found: true,
      state,
      billNo: data?.transfer_bill_no ? String(data.transfer_bill_no) : undefined,
      failReason: data?.fail_reason ? String(data.fail_reason) : undefined,
      raw: data,
    };
  }

  // ==========================================================================
  // ③ 回调验签
  // ==========================================================================

  async parseNotify(
    headers: Record<string, unknown>,
    rawBody: string,
  ): Promise<TransferNotifyResult> {
    const timestamp = this.header(headers, 'wechatpay-timestamp');
    const nonce = this.header(headers, 'wechatpay-nonce');
    const signature = this.header(headers, 'wechatpay-signature');
    const serial = this.header(headers, 'wechatpay-serial');
    if (!timestamp || !nonce || !signature || !serial) {
      throw new Error('转账回调缺少验签头（timestamp / nonce / signature / serial）');
    }

    const ts = Number(timestamp);
    if (!Number.isFinite(ts)) throw new Error(`转账回调时间戳非法：${timestamp}`);
    const skew = Math.abs(Math.floor(Date.now() / 1000) - ts);
    if (skew > NOTIFY_MAX_SKEW_SEC) {
      throw new Error(`转账回调时间戳超出容差（偏离 ${skew}s），疑似重放`);
    }

    const message = `${timestamp}\n${nonce}\n${rawBody}\n`;
    const pem = this.verifyKey(serial);
    if (!verifySignature(message, signature, pem)) {
      throw new Error('转账回调验签失败（Wechatpay-Signature 与报文不匹配）');
    }

    let body: { resource?: { ciphertext: string; associated_data?: string; nonce: string } };
    try {
      body = JSON.parse(rawBody) as typeof body;
    } catch {
      throw new Error('转账回调报文不是合法 JSON');
    }
    const r = body.resource;
    if (!r?.ciphertext || !r.nonce) {
      throw new Error('转账回调报文缺少 resource.ciphertext / resource.nonce');
    }

    const plain = this.decryptGcm(r.ciphertext, r.associated_data ?? '', r.nonce, this.apiV3Key);
    const state = toState(plain.state);

    return {
      outBillNo: String(plain.out_bill_no ?? ''),
      billNo: plain.transfer_bill_no ? String(plain.transfer_bill_no) : undefined,
      state,
      success: state === 'SUCCESS',
      failReason: plain.fail_reason ? String(plain.fail_reason) : undefined,
      raw: plain,
    };
  }

  // ==========================================================================
  // ④ 免确认收款授权（申请 / 查 / 解除 / 授权后转账 / 回调）
  // ==========================================================================

  /**
   * 申请免确认收款授权
   *
   * ⚠️ 微信要求 `authorization_notify_url` **必填**（HTTPS、公网、不带参数）。
   *    没配就 fail-closed：授权成功也收不到 `authorization_id`，等于白让用户点一次。
   */
  async authorize(input: AuthorizeInput): Promise<AuthorizeResult> {
    const creds = this.ensureCreds();
    if (!this.sceneId) {
      throw new Error('缺少 WXPAY_TRANSFER_SCENE_ID —— 授权必须与转账场景一致，不能猜');
    }
    if (!input.notifyUrl) {
      throw new Error(
        '缺少授权结果回调地址（WXPAY_TRANSFER_AUTH_NOTIFY_URL）——' +
          '不配则用户授权后拿不到 authorization_id，后续转账仍要用户逐笔确认',
      );
    }

    const res = await this.post(
      AUTH_PATH,
      {
        out_authorization_no: input.outAuthorizationNo,
        appid: this.appId,
        openid: input.openid,
        transfer_scene_id: this.sceneId,
        // 授权详情里展示的「开通账号」：用团长姓名，用户能认出是自己在哪个平台开通的
        // ⚠️ 必须清洗：微信禁表情/控制字符，普通空格也会被拒（HTTP 400 PARAM_ERROR）
        user_display_name: sanitizeUserDisplayName(input.userDisplayName),
        authorization_notify_url: input.notifyUrl,
      },
      creds,
      { Accept: 'application/json', 'Content-Type': 'application/json' },
    );

    const state = toAuthState(res?.state);
    this.logger.log(
      `[real] 申请免确认授权 outAuthNo=${input.outAuthorizationNo} state=${state} ` +
        `pkg=${res?.package_info ? '有' : '无'}`,
    );
    return {
      state,
      packageInfo: res?.package_info ? String(res.package_info) : undefined,
      raw: res,
    };
  }

  /** 查授权结果（回调丢失时的兜底） */
  async queryAuthorization(outAuthorizationNo: string): Promise<AuthorizationQueryResult> {
    const creds = this.ensureCreds();
    const path = `${AUTH_PATH}/out-authorization-no/${encodeURIComponent(outAuthorizationNo)}`;
    const res = await this.get(path, creds);
    if (res.status === 404) {
      this.logger.warn(`[real] 查授权：微信侧无此授权单 outAuthNo=${outAuthorizationNo}`);
      return { found: false, state: 'UNKNOWN', raw: res.data };
    }
    const data = res.data as { state?: string; authorization_id?: string };
    const state = toAuthState(data?.state);
    this.logger.log(`[real] 查授权 outAuthNo=${outAuthorizationNo} state=${state}`);
    return {
      found: true,
      state,
      authorizationId: data?.authorization_id ? String(data.authorization_id) : undefined,
      raw: data,
    };
  }

  /**
   * 解除授权（后台「取消自动到账」）
   *
   * ⚠️ 解除只影响**后续**转账；已经发起的转账不受影响。
   */
  async revokeAuthorization(outAuthorizationNo: string): Promise<void> {
    const creds = this.ensureCreds();
    const path = `${AUTH_PATH}/out-authorization-no/${encodeURIComponent(outAuthorizationNo)}/close`;
    await this.post(path, {}, creds, {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    });
    this.logger.log(`[real] 解除免确认授权 outAuthNo=${outAuthorizationNo}`);
  }

  /**
   * 用户授权后转账 —— 微信直接入零钱，**不需要用户再点**
   *
   * ⛔ 单号仍是提现单号；同号重发微信侧幂等。
   */
  async transferByAuthorization(input: AuthorizedTransferInput): Promise<TransferResult> {
    const creds = this.ensureCreds();
    if (!this.sceneId) {
      throw new Error('缺少 WXPAY_TRANSFER_SCENE_ID —— 不能猜一个场景编号去发真钱');
    }
    if (input.amountFen <= 0) throw new Error(`转账金额必须为正：${input.amountFen}`);
    if (input.amountFen > this.maxFen) {
      throw new Error(
        `单笔 ${input.amountFen / 100} 元超过通道上限 ${this.maxFen / 100} 元` +
          '（商户平台「转账额度」里的单笔上限）',
      );
    }

    const body = buildAuthorizedTransferBody(input, {
      appId: this.appId,
      sceneId: this.sceneId,
      reportJobType: this.reportJobType,
      reportJobDesc: this.reportJobDesc,
    });

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };

    /**
     * ⚠️ 授权模式下**不传** `user_name`：文档里这是可选字段，但传了就要加密并带
     *    `Wechatpay-Serial`；更重要的是授权单已绑定 openid，多传姓名只会多一处失败点。
     *    （若将来要电子回单，可在此按 sendUserName 打开。）
     */

    const res = await this.post(AUTHORIZED_TRANSFER_PATH, body, creds, headers);

    const state = toState(res?.state);
    const billNo = res?.transfer_bill_no ? String(res.transfer_bill_no) : undefined;
    this.logger.log(
      `[real] 授权后转账 outBillNo=${input.outBillNo} 金额=${input.amountFen}分 ` +
        `state=${state} billNo=${billNo ?? '-'}`,
    );

    return {
      billNo,
      state,
      raw: res,
    };
  }

  /** 解析并验签授权结果通知（`/pay/authorization-notify`） */
  async parseAuthorizationNotify(
    headers: Record<string, unknown>,
    rawBody: string,
  ): Promise<AuthorizationNotifyResult> {
    const plain = this.verifyAndDecrypt(headers, rawBody, '授权回调');
    const state = toAuthState(plain.state);
    const authorizationId = plain.authorization_id ? String(plain.authorization_id) : undefined;
    /**
     * ⚠️ 不能只看 `state`：部分报文里 `state` 缺失，但事件类型已明确是 CONFIRMED
     *    且带了 `authorization_id` —— 那也确实生效了。两者取「或」。
     */
    const effective = state === 'TAKING_EFFECT' || (!!authorizationId && state !== 'CLOSED');
    return {
      outAuthorizationNo: String(plain.out_authorization_no ?? ''),
      authorizationId,
      state,
      effective,
      raw: plain,
    };
  }

  /**
   * 验签 + 解密回调（转账回调与授权回调共用）
   *
   * ⚠️ 与 `parseNotify` 内部逻辑同源，但**刻意不复用**：`parseNotify` 已在生产验证过，
   *    抽公共函数要动那条路径；这里新增一份，等两条都稳定后再收敛。
   */
  private verifyAndDecrypt(
    headers: Record<string, unknown>,
    rawBody: string,
    tag: string,
  ): Record<string, unknown> {
    const timestamp = this.header(headers, 'wechatpay-timestamp');
    const nonce = this.header(headers, 'wechatpay-nonce');
    const signature = this.header(headers, 'wechatpay-signature');
    const serial = this.header(headers, 'wechatpay-serial');
    if (!timestamp || !nonce || !signature || !serial) {
      throw new Error(`${tag}缺少验签头（timestamp / nonce / signature / serial）`);
    }
    const ts = Number(timestamp);
    if (!Number.isFinite(ts)) throw new Error(`${tag}时间戳非法：${timestamp}`);
    const skew = Math.abs(Math.floor(Date.now() / 1000) - ts);
    if (skew > NOTIFY_MAX_SKEW_SEC) {
      throw new Error(`${tag}时间戳超出容差（偏离 ${skew}s），疑似重放`);
    }
    const message = `${timestamp}\n${nonce}\n${rawBody}\n`;
    const pem = this.verifyKey(serial);
    if (!verifySignature(message, signature, pem)) {
      throw new Error(`${tag}验签失败（Wechatpay-Signature 与报文不匹配）`);
    }

    let body: { resource?: { ciphertext: string; associated_data?: string; nonce: string } };
    try {
      body = JSON.parse(rawBody) as typeof body;
    } catch {
      throw new Error(`${tag}报文不是合法 JSON`);
    }
    const r = body.resource;
    if (!r?.ciphertext || !r.nonce) {
      throw new Error(`${tag}报文缺少 resource.ciphertext / resource.nonce`);
    }
    return this.decryptGcm(r.ciphertext, r.associated_data ?? '', r.nonce, this.apiV3Key);
  }

  // ==========================================================================
  // 内部
  // ==========================================================================

  private ensureCreds(): WxV3Creds {
    if (this.creds) return this.creds;
    throw new Error(
      `微信商家转账通道未就绪：` +
        (this.credsErr ??
          `缺失 ${this.missing.join(' / ')}（见 real-wx-transfer.provider.ts 头注）`),
    );
  }

  private async post(
    urlPath: string,
    body: Record<string, unknown>,
    creds: WxV3Creds,
    extraHeaders: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const raw = JSON.stringify(body);
    const { authorization } = buildAuthorization(creds, { method: 'POST', urlPath, body: raw });

    let res: Response;
    try {
      res = await fetch(`${this.apiBase}${urlPath}`, {
        method: 'POST',
        headers: { ...extraHeaders, Authorization: authorization },
        body: raw,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (e) {
      // ⛔ 网络层异常必须抛出，**不能**翻译成「失败」：钱可能已经动了
      throw new Error(`微信商家转账请求失败（网络/超时）：${(e as Error).message}`);
    }

    return this.readJson(res, urlPath);
  }

  private async get(
    urlPath: string,
    creds: WxV3Creds,
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const { authorization } = buildAuthorization(creds, {
      method: 'GET',
      urlPath,
      body: '',
    });

    let res: Response;
    try {
      res = await fetch(`${this.apiBase}${urlPath}`, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: authorization },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (e) {
      throw new Error(`微信转账查单失败（网络/超时）：${(e as Error).message}`);
    }

    if (res.status === 404) return { status: 404, data: {} };
    const data = await this.readJson(res, urlPath);
    return { status: res.status, data };
  }

  private async readJson(res: Response, urlPath: string): Promise<Record<string, unknown>> {
    const text = await res.text();
    let data: Record<string, unknown> = {};
    if (text) {
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {
        data = { raw: text.slice(0, 300) };
      }
    }
    if (res.status < 200 || res.status >= 300) {
      const code = data?.code ?? 'UNKNOWN';
      const msg = data?.message ?? '';
      /**
       * ⚠️ 错误码必须**原样带出来**：微信对每种错误给的处置完全不同
       * （`PARAM_ERROR` 改了再发、`SYSTEM_ERROR` 查单后再发、`NOT_ENOUGH` 去充值），
       * 吞成一句「发起失败」会让运营在错误的方向上反复点。
       */
      throw new Error(
        `微信商家转账未受理（POST/GET ${urlPath} HTTP ${res.status} ${String(code)}）：${String(msg)}`,
      );
    }
    return data;
  }

  /** 微信支付公钥加密敏感字段（RSAES-OAEP · SHA1，微信指定） */
  private encryptSensitive(plain: string): string {
    const pem = this.payPublicKey ?? this.firstCert();
    if (!pem) throw new Error('想传收款人姓名，但没有可用的微信支付公钥/平台证书');
    const key = createPublicKey(pem);
    return publicEncrypt(
      { key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
      Buffer.from(plain, 'utf8'),
    ).toString('base64');
  }

  /**
   * AEAD_AES_256_GCM 解密（密钥 = APIv3 密钥，16/32 字节原文，**不是** base64）
   *
   * 报文布局：`密文 || 16 字节 authTag`。故末 16 字节先切出来给 `setAuthTag`，
   * 剩下的才是密文。顺序写反的现象是 `Unsupported state or unable to authenticate data`
   * —— 看起来像「密钥错了」，其实是切错位置。
   */
  private decryptGcm(
    ciphertextB64: string,
    aad: string,
    nonce: string,
    key: string,
  ): Record<string, unknown> {
    const buf = Buffer.from(ciphertextB64, 'base64');
    if (buf.length <= 16) throw new Error('转账回调密文长度异常（不足 16 字节 authTag）');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      Buffer.from(key, 'utf8'),
      Buffer.from(nonce, 'utf8'),
    );
    decipher.setAuthTag(buf.subarray(buf.length - 16));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    const plain = Buffer.concat([
      decipher.update(buf.subarray(0, buf.length - 16)),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString('utf8')) as Record<string, unknown>;
  }

  private readPem(rawPath: string): Buffer {
    const p = isAbsolute(rawPath) ? rawPath : resolve(process.cwd(), rawPath);
    if (!existsSync(p)) {
      throw new Error(`证书/私钥文件不存在：${p}（容器内请挂到绝对路径，如 /etc/abox/certs/...）`);
    }
    return readFileSync(p);
  }

  private existingPem(rawPath: string): Buffer | null {
    if (!rawPath) return null;
    const p = isAbsolute(rawPath) ? rawPath : resolve(process.cwd(), rawPath);
    return existsSync(p) ? readFileSync(p) : null;
  }

  private loadPublicKey(): void {
    const cands: string[] = [];
    if (this.publicKeyPath) cands.push(this.publicKeyPath);
    if (this.platformCertPath) {
      const dir = dirname(
        isAbsolute(this.platformCertPath)
          ? this.platformCertPath
          : resolve(process.cwd(), this.platformCertPath),
      );
      cands.push(join(dir, 'wechatpay_pub_key.pem'), join(dir, 'pub_key.pem'));
    }
    for (const c of cands) {
      const buf = this.existingPem(c);
      if (!buf) continue;
      const m = buf
        .toString('utf8')
        .match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/);
      if (m) {
        this.payPublicKey = m[0];
        this.logger.log(`已加载微信支付公钥（转账验签走公钥模式）：${c}`);
        return;
      }
    }
  }

  private loadLocalCerts(): void {
    const buf = this.existingPem(this.platformCertPath);
    if (!buf) return;
    const blocks =
      buf.toString('utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ??
      [];
    for (const b of blocks) {
      try {
        const cert = new X509Certificate(b);
        this.certs.set(this.normSerial(cert.serialNumber), b);
      } catch {
        // 单张坏了不影响其它张 —— 但要在日志里留痕，否则「证书加载了却验不过」无从查
        this.logger.warn('平台证书解析失败，已跳过一张（转账回调可能验不过）');
      }
    }
    if (this.certs.size) {
      this.logger.log(`已加载微信平台证书 ${this.certs.size} 张（转账回调可用）`);
    }
  }

  private verifyKey(serial: string): string {
    const raw = String(serial ?? '').trim();
    if (raw.toUpperCase().startsWith('PUB_KEY_ID_')) {
      if (!this.payPublicKey) {
        throw new Error(
          `转账回调由微信支付公钥签名（serial=${raw}），但本地未加载公钥：` +
            '把商户平台下载的 .pem 放到 WXPAY_PUBLIC_KEY_PATH 或证书同目录的 wechatpay_pub_key.pem',
        );
      }
      return this.payPublicKey;
    }
    const hit = this.certs.get(this.normSerial(raw));
    if (!hit) {
      // 与支付通道同口径：拿不到就 fail-closed，绝不退化成「跳过验签」
      throw new Error(`未找到用于验签的微信平台证书（serial=${raw}）`);
    }
    return hit;
  }

  private firstCert(): string | null {
    const it = this.certs.values().next();
    return it.done ? null : it.value;
  }

  private normSerial(s: string): string {
    return String(s ?? '')
      .replace(/:/g, '')
      .toUpperCase();
  }

  private header(headers: Record<string, unknown>, name: string): string {
    const v = headers[name.toLowerCase()];
    if (Array.isArray(v)) return String(v[0] ?? '');
    return v == null ? '' : String(v);
  }
}

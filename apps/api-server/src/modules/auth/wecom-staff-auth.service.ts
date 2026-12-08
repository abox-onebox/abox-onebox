import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { ErrorCode } from '../../common/constants/error-code';
import { BizException } from '../../common/exceptions/biz.exception';
import { WecomTokenService } from '../wecom-kb/wecom-token.service';

/** `bindTicket` 的 payload —— 只装一个 UserId，有效期 10 分钟 */
interface WecomBindTicketPayload {
  /** 企微 UserId（放 sub，与 JWT 惯例一致） */
  sub: string;
  /** 固定标记：与 admin / user 两类令牌互不通用（`typ` 是全仓的隔离锚点） */
  typ: 'wecom_bind';
}

/** 企微 `auth/getuserinfo` 出参（只列用到的字段） */
interface WecomUserInfoResp {
  errcode?: number;
  errmsg?: string;
  /** 企业成员才有；外部联系人为空 */
  userid?: string;
  user_ticket?: string;
  openid?: string;
  external_userid?: string;
}

/**
 * 员工端**企微免登**的底层能力（2026-12-08）
 *
 * ## 它解决的三件事
 *
 * 原来员工要在手机浏览器输 `http://IP:8080` + 后台账号密码。现场的真问题有三层，
 * 任何一层都足以让「打不开 / 登不进」，而员工无法自己判断错在哪：
 *   ① 微信拦非域名链接；② 手机把 http 自动补成 https（8080 无证书，握手失败）；
 *   ③ 密码记不住、输错还看不出是哪种错。
 * 改为企微工作台应用后，① 入口变成应用图标；② 地址是 https 域名；③ 静默授权免密。
 *
 * ## 为什么不把 UserId 交给前端再传回来
 *
 * 免登的第二步是「这个企微成员对应哪台账号」。若让前端把 `UserId` 明文回传，
 * 改一下请求体就能登进任何人的账号 —— 那是**水平越权**，且日志里看起来完全正常。
 * ⇒ 未绑定时服务端只返回一个**签名的 `bindTicket`**（10 分钟、`typ='wecom_bind'`），
 *    绑定接口凭 ticket 取 UserId，前端始终没有机会指定自己是谁。
 *
 * ## 令牌来源
 *
 * 走 `WecomTokenService`（**唯一**的 token 缓存持有者）。若部署了专门的员工应用，
 * 配 `WECOM_STAFF_SECRET`；未配则回落到客服助手应用的 `WECOM_SECRET` ——
 * `UserId` 在同一企业内唯一，两个应用拿到的都是同一个人，故回落是安全且可用的。
 */
@Injectable()
export class WecomStaffAuthService {
  private readonly logger = new Logger(WecomStaffAuthService.name);

  /** `bindTicket` 有效期：够员工看一眼、输一次账号，又不至于长期可复用 */
  private static readonly BIND_TICKET_TTL = '10m';

  constructor(
    private readonly tokens: WecomTokenService,
    private readonly jwt: JwtService,
  ) {}

  /** 承载员工应用 secret 的环境变量名（未单独配置时与客服助手共用一套凭据） */
  private get secretEnv(): string {
    return process.env.WECOM_STAFF_SECRET?.trim() ? 'WECOM_STAFF_SECRET' : 'WECOM_SECRET';
  }

  private get corpId(): string {
    const v = process.env.WECOM_CORP_ID?.trim();
    if (!v) throw new BizException(ErrorCode.INTERNAL_ERROR, '企业微信未配置（缺 WECOM_CORP_ID）');
    return v;
  }

  private get agentId(): string {
    const v = process.env.WECOM_STAFF_AGENT_ID?.trim() || process.env.WECOM_AGENT_ID?.trim() || '';
    if (!v) throw new BizException(ErrorCode.INTERNAL_ERROR, '企业微信未配置（缺 WECOM_AGENT_ID）');
    return v;
  }

  /**
   * 生成企微网页授权地址（`snsapi_base` 静默授权，用户无感）
   *
   * ⚠️ `redirect_uri` **只取服务端配置**，绝不接受调用方传入：
   *    一旦可由前端指定，本接口就变成开放重定向 —— 攻击者可以把「授权后的 code」
   *    送到自己的域名上换走。故 `WECOM_STAFF_REDIRECT_URI` 是唯一来源。
   * ⚠️ 该地址必须与企微后台「网页授权及 JS-SDK → 可信域名」一致，否则企微直接拒绝。
   */
  buildAuthorizeUrl(state: string): string {
    const redirectUri = process.env.WECOM_STAFF_REDIRECT_URI?.trim();
    if (!redirectUri) {
      throw new BizException(
        ErrorCode.INTERNAL_ERROR,
        '企业微信未配置回调地址（缺 WECOM_STAFF_REDIRECT_URI）',
      );
    }
    const qs = [
      `appid=${encodeURIComponent(this.corpId)}`,
      `redirect_uri=${encodeURIComponent(redirectUri)}`,
      'response_type=code',
      'scope=snsapi_base',
      `agentid=${encodeURIComponent(this.agentId)}`,
      `state=${encodeURIComponent(state)}`,
    ].join('&');
    return `https://open.weixin.qq.com/connect/oauth2/authorize?${qs}#wechat_redirect`;
  }

  /**
   * 用一次性 `code` 换企微 `UserId`
   *
   * `code` 只能用一次、约 5 分钟过期；失败一律 30029，因为对端唯一有效的补救
   * 就是「回工作台重进应用」（原地重试永远不会成功 —— 见该错误码注释）。
   */
  async resolveUserId(code: string): Promise<string> {
    const token = await this.tokens.getAccessToken(this.secretEnv);
    const url =
      'https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo' +
      `?access_token=${encodeURIComponent(token)}&code=${encodeURIComponent(code)}`;

    let json: WecomUserInfoResp;
    try {
      const resp = await fetch(url);
      json = (await resp.json()) as WecomUserInfoResp;
    } catch (e) {
      this.logger.error(`企微 getuserinfo 请求异常：${(e as Error).message}`);
      throw new BizException(ErrorCode.WECOM_AUTH_FAILED);
    }

    if (json.errcode) {
      // ⚠️ 只记 errcode，**不记 code / token**：两者都是凭据，进日志等于泄漏
      this.logger.warn(`企微 getuserinfo 失败 errcode=${json.errcode} errmsg=${json.errmsg}`);
      throw new BizException(ErrorCode.WECOM_AUTH_FAILED);
    }

    const userId = json.userid?.trim();
    if (!userId) {
      /**
       * 有几种人拿不到 userid：外部联系人、未加入本企业的微信用户。
       * 对员工端而言这都等于「你不是我们的人」，但不能说破（避免成为探测接口），
       * 统一 30029 让 TA 回工作台重进 —— 真员工重进一次就正常了。
       */
      this.logger.warn('企微 getuserinfo 未返回 userid（非企业成员或外部联系人）');
      throw new BizException(ErrorCode.WECOM_AUTH_FAILED);
    }
    return userId;
  }

  /** 签发一次性绑定票据（未绑定时唯一能证明「我是谁」的凭据） */
  async issueBindTicket(wecomUserId: string): Promise<string> {
    return this.jwt.signAsync(
      { sub: wecomUserId, typ: 'wecom_bind' } satisfies WecomBindTicketPayload,
      { expiresIn: WecomStaffAuthService.BIND_TICKET_TTL },
    );
  }

  /** 校验绑定票据 → 取回 UserId；伪造 / 过期 / 类型不符一律 30029 */
  async verifyBindTicket(ticket: string): Promise<string> {
    try {
      const payload = await this.jwt.verifyAsync<WecomBindTicketPayload>(ticket);
      if (payload.typ !== 'wecom_bind' || !payload.sub) {
        throw new Error('ticket 类型不符');
      }
      return payload.sub;
    } catch {
      throw new BizException(ErrorCode.WECOM_AUTH_FAILED);
    }
  }
}

import { registerAs } from '@nestjs/config';

/**
 * 微信生态与第三方资金通道配置
 *
 * 小程序（登录）· 微信支付 V3（用户实付收款）
 * 灵活用工平台（团长佣金代发 + 代扣个税 · C11）
 *   —— 供应商 / 集散中心走人工对公转账日结，不接 API（C11）
 *
 * PROVIDER_MODE=mock 时以上全部可留空，自动走本地假实现。
 */
export interface WechatConfig {
  mini: { appId: string; appSecret: string };
  pay: {
    mchId: string;
    apiV3Key: string;
    serialNo: string;
    privateKeyPath: string;
    notifyUrl: string;
    /**
     * 微信支付**平台证书**（PEM，可含多张）路径 —— 回调验签的公钥来源。
     * 商户平台 → API 安全 → 下载平台证书；也可留空由 `#autoFetchCert` 自动拉取。
     */
    platformCertPath: string;
    /** 退款结果通知地址（可选；不配则退款结果只能靠 `find_refunds` 轮询） */
    refundNotifyUrl: string;
    /** 平台证书未在本地命中时，是否调 `/v3/certificates` 自动拉取（默认开） */
    autoFetchCert: boolean;
    /**
     * 微信支付**公钥**（PEM，`-----BEGIN PUBLIC KEY-----`）路径 —— **公钥模式**下回调验签的来源。
     * 商户平台 → 账户中心 → API安全 → 微信支付公钥 →「下载公钥」。
     * 留空则自动在同目录找 `wechatpay_pub_key.pem` / `pub_key.pem`（部署目录已 bind mount，
     * 丢进去即生效，不必改这里）。
     */
    publicKeyPath: string;
    /** 微信支付公钥 ID（`PUB_KEY_ID_…`）；仅用于启动日志与回调一致性告警，可不配 */
    publicKeyId: string;
    /** API 域名（默认主域名；出问题时才需要切 `api2.mch.weixin.qq.com`） */
    apiBase: string;
    /**
     * 团长佣金打款 · 微信「商家转账」（2026-12-10 新增）
     *
     * ⛔ `sceneId` **必须**填商户平台「产品中心 → 商家转账」里申请到的编号，
     *    不许写死一个猜的值（官方两篇文档举例就不一致，抄错只会得到 `PARAM_ERROR`）。
     */
    transfer: {
      /** `WXPAY_TRANSFER_ENABLED=1` 才允许后台发起转账（默认关：没开权限时点一次就是一次报错） */
      enabled: boolean;
      /** 转账场景 ID；「佣金报酬」是固定值 `1005`（申请后商户平台也会显示） */
      sceneId: string;
      /** 转账结果回调地址；留空则由 `WXPAY_NOTIFY_URL` 派生为 `/pay/transfer-notify` */
      notifyUrl: string;
      /**
       * 免确认收款授权结果回调；留空则派生为 `/pay/authorization-notify`
       *
       * ⚠️ 微信要求该地址**必填**（HTTPS、公网、不带参数）。不配的话用户授权成功了
       *    也收不到 `authorization_id` —— 等于白让用户点一次，下一笔仍要确认。
       */
      authNotifyUrl: string;
      /**
       * 单笔上限（分）—— 场景硬上限，**以商户平台「商家转账」页显示为准**
       * （「分销返佣」500 元/笔；「佣金报酬」额度更高，但同一用户单日另有上限）
       */
      maxFen: number;
      /** 是否传收款人姓名（≥2000 元微信强制；开了才能申请电子回单） */
      sendUserName: boolean;
      /** 「佣金报酬」报备的岗位类型（info_type=岗位类型，1–15 字符，须与审核资料一致） */
      reportJobType: string;
      /** 「佣金报酬」报备的报酬说明（info_type=报酬说明，1–32 字符） */
      reportJobDesc: string;
    };
  };
  flex: {
    name: string;
    appId: string;
    appSecret: string;
    apiBase: string;
    /** 平台服务费率（通常 6%–8%，由哪方承担见合规清单待确认项） */
    serviceFeeRate: number;
  };
  subscribe: { templates: Record<string, string> };
}

/**
 * 转账回调地址：优先读 `WXPAY_TRANSFER_NOTIFY_URL`，否则由 `WXPAY_NOTIFY_URL` 派生
 *
 * ⭐ 刻意**不新增必配项**：两个回调必然同域同前缀（都在 `api/v1/pay/` 下），
 *    让运营多记一个地址，就多一次「配了却漏了」的机会 —— 而漏配的表现是
 *    「团长钱到了、平台账没动」，只能靠对账事后发现。
 *    派生失败（原地址不是 `…/pay/notify`）则留空，由 `RealWxTransferProvider` 显式告警。
 */
function deriveTransferNotifyUrl(notifyUrl?: string): string {
  const base = (notifyUrl ?? '').trim();
  if (!base) return '';
  if (!/\/pay\/notify\/?$/.test(base)) return '';
  return base.replace(/\/pay\/notify\/?$/, '/pay/transfer-notify');
}

/**
 * 授权结果回调地址：与转账回调同源派生，理由同上（少一个要让运营记住的地址）
 *
 * 同样派生失败即留空 —— 由 provider 在申请授权时**显式报错**，
 * 而不是悄悄发一个空 notify_url 过去（微信会直接 PARAM_ERROR）。
 */
function deriveAuthNotifyUrl(notifyUrl?: string): string {
  const base = (notifyUrl ?? '').trim();
  if (!base) return '';
  if (!/\/pay\/notify\/?$/.test(base)) return '';
  return base.replace(/\/pay\/notify\/?$/, '/pay/authorization-notify');
}

export default registerAs('wechat', (): WechatConfig => ({
  mini: {
    appId: process.env.WX_MINI_APPID ?? '',
    appSecret: process.env.WX_MINI_SECRET ?? '',
  },
  pay: {
    mchId: process.env.WXPAY_MCH_ID ?? '',
    apiV3Key: process.env.WXPAY_API_V3_KEY ?? '',
    serialNo: process.env.WXPAY_SERIAL_NO ?? '',
    privateKeyPath: process.env.WXPAY_PRIVATE_KEY_PATH ?? '',
    notifyUrl: process.env.WXPAY_NOTIFY_URL ?? '',
    platformCertPath: process.env.WXPAY_PLATFORM_CERT_PATH ?? '',
    refundNotifyUrl: process.env.WXPAY_REFUND_NOTIFY_URL ?? '',
    // 显式写 `0` / `false` 才关；留空 = 开（本地证书未命中时自动拉取）
    autoFetchCert: !['0', 'false', 'FALSE'].includes(process.env.WXPAY_AUTO_FETCH_CERT ?? ''),
    publicKeyPath: process.env.WXPAY_PUBLIC_KEY_PATH ?? '',
    publicKeyId: process.env.WXPAY_PUBLIC_KEY_ID ?? '',
    apiBase: process.env.WXPAY_API_BASE ?? 'https://api.mch.weixin.qq.com',
    transfer: {
      // 显式写 `1` / `true` 才开（默认关：没申请权限时不该能点出一个出错按钮）
      enabled: ['1', 'true', 'TRUE'].includes(process.env.WXPAY_TRANSFER_ENABLED ?? ''),
      sceneId: process.env.WXPAY_TRANSFER_SCENE_ID ?? '',
      notifyUrl:
        process.env.WXPAY_TRANSFER_NOTIFY_URL ??
        deriveTransferNotifyUrl(process.env.WXPAY_NOTIFY_URL),
      authNotifyUrl:
        process.env.WXPAY_TRANSFER_AUTH_NOTIFY_URL ??
        deriveAuthNotifyUrl(process.env.WXPAY_NOTIFY_URL),
      /**
       * ⛔ 默认取 **20_000 分（200 元）**，不是 500 元：那是旧版「分销返佣」的单笔上限。
       *    新版商家转账默认额度就是「单笔 200 / 单日单用户 2000 / 单日 5 万」，
       *    而**「修改额度」页里单笔最高也只能设到 200**，想更高必须走
       *    「提高限制额度」（补场景资料 + 安全配置升到「高」）并等审核。
       *    ⇒ 提额审核通过后，把本项配成新的上限（如 2000 元填 200000），
       *      否则运营点「发起转账」会被本地闸门拦下（拦得对，但会让人以为功能坏了）。
       */
      maxFen: Number(process.env.WXPAY_TRANSFER_MAX_FEN ?? 20_000),
      sendUserName: ['1', 'true', 'TRUE'].includes(process.env.WXPAY_TRANSFER_SEND_USER_NAME ?? ''),
      // 「佣金报酬」强制两条报备；岗位名与审核资料不符会被认为「场景报备不实」，故可覆盖
      reportJobType: process.env.WXPAY_TRANSFER_REPORT_JOB_TYPE ?? '团长',
      reportJobDesc: process.env.WXPAY_TRANSFER_REPORT_JOB_DESC ?? '团长推广佣金',
    },
  },
  flex: {
    name: process.env.FLEX_PLATFORM_NAME ?? '',
    appId: process.env.FLEX_PLATFORM_APP_ID ?? '',
    appSecret: process.env.FLEX_PLATFORM_APP_SECRET ?? '',
    apiBase: process.env.FLEX_PLATFORM_API_BASE ?? '',
    serviceFeeRate: Number(process.env.FLEX_PLATFORM_SERVICE_FEE_RATE ?? 0),
  },
  subscribe: {
    templates: {
      mealPublished: process.env.WX_TPL_MEAL_PUBLISHED ?? '',
      deliveryArrived: process.env.WX_TPL_DELIVERY_ARRIVED ?? '',
      commissionSettled: process.env.WX_TPL_COMMISSION_SETTLED ?? '',
    },
  },
}));

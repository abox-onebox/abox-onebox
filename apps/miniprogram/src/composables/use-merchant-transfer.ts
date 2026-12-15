/**
 * use-merchant-transfer —— 「确认收款」唤起层（微信商家转账 · 用户确认模式）
 *
 * ## 为什么必须有这一层
 *
 * 新版商家转账（`/v3/fund-app/mch-transfer`）默认是**逐笔确认模式**：
 * 商户发起后单据状态是 `WAIT_USER_CONFIRM`，响应带一串 `package_info`，
 * 用户须在小程序里点一下收款才落账。官方原文：「单据创建后，**用户 24 小时内不领取
 * 将过期关闭**」。
 *
 * 2026-12-14 起新增「免确认收款授权」：团长先在微信授权页点「同意」（**拉的也是同一个
 * `wx.requestMerchantTransfer`**，只是 `packageInfo` 来自授权申请单），授权生效后
 * 发起转账不再返回 `package_info`，钱直接进零钱、无需再点收款。
 * 本层仍是**两条路共用的唤起层**：拿到 `packageInfo` 才调（逐笔确认单 / 授权申请单）。
 *
 * ⇒ 后台点了「发起转账」只是**把钱锁住**，真正的到账动作在团长手机上。
 *   没有这一层，现场形态是：后台显示已发起、团长零钱一分不进、平台资金一直锁着，
 *   24 小时后单据自动撤销 —— 三处看起来都「正常」。
 *
 * ## 平台探测（沿用 `use-customer-service` 的写法）
 *
 * 不在代码里直接写 `wx.xxx` —— TS 里没有它的类型，H5 / 单元测试环境下它也不存在。
 * 这里用**最小形状**描述入参，运行时从全局探测；取不到就返回 `unsupported`，
 * 由页面给降级提示（去「提现记录」看结果），**而不是抛异常炸掉页面**。
 *
 * ⚠️ 开发者工具里 `requestMerchantTransfer` 不生效，必须真机验证。
 */

/** `wx.requestMerchantTransfer` 的入参最小形状（不依赖 types 包的具体版本） */
export interface RequestMerchantTransferOptions {
  /** 商户号（由服务端下发，端上拿不到自己的商户号） */
  mchId: string;
  /** 商户 AppID（与商户号同源下发，避免端上探测出不一致的值） */
  appId: string;
  /** 微信下发的 `package_info`（**只在发起转账的响应里出现过一次**，已由服务端落库） */
  package: string;
  success?: (res: { errMsg?: string }) => void;
  fail?: (err: { errMsg?: string; errCode?: number }) => void;
  cancel?: (res: { errMsg?: string }) => void;
}

type RequestMerchantTransferFn = (options: RequestMerchantTransferOptions) => void;

export interface CollectResult {
  ok: boolean;
  reason: 'unsupported' | 'fail' | 'cancel' | null;
  /** 原始 errMsg（仅排查用，不展示给用户） */
  errMsg?: string;
}

function transferApi(): RequestMerchantTransferFn | undefined {
  const scope = globalThis as unknown as {
    wx?: { requestMerchantTransfer?: RequestMerchantTransferFn };
  };
  const fn = scope.wx?.requestMerchantTransfer;
  return typeof fn === 'function' ? fn.bind(scope.wx) : undefined;
}

/** 当前环境是否具备「确认收款」能力 */
export function canCollectTransfer(): boolean {
  return transferApi() !== undefined;
}

/**
 * 拉起微信收款页
 *
 * ⭐ **永不抛异常**：拿不到能力就回 `{ ok: false, reason: 'unsupported' }`。
 * 这条与客服唤起同一底线 —— 不能出现「点了没反应」的按钮。
 *
 * ⚠️ `success` 只代表**收款页被成功拉起并完成**，不等于平台侧已记账：
 *   真正的到账以微信回调为准（服务端 `markPaid`），所以调用方成功后仍要重拉列表。
 */
export function requestMerchantTransfer(params: {
  mchId: string | null | undefined;
  appId: string | null | undefined;
  packageInfo: string | null | undefined;
}): Promise<CollectResult> {
  const api = transferApi();
  if (!api) return Promise.resolve({ ok: false, reason: 'unsupported' });

  // 三个参数缺一个都拉不起来；缺了不报 unsupported（能力是有的），报 fail 更贴事实
  if (!params.mchId || !params.appId || !params.packageInfo) {
    return Promise.resolve({
      ok: false,
      reason: 'fail',
      errMsg: '缺少 mchId / appId / package_info',
    });
  }

  return new Promise<CollectResult>((resolve) => {
    api({
      mchId: params.mchId as string,
      appId: params.appId as string,
      package: params.packageInfo as string,
      success: () => resolve({ ok: true, reason: null }),
      fail: (err) =>
        resolve({
          ok: false,
          reason: 'fail',
          errMsg: err?.errMsg ?? 'requestMerchantTransfer fail',
        }),
      cancel: () => resolve({ ok: false, reason: 'cancel' }),
    });
  });
}

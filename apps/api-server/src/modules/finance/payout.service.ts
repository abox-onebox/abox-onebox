import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { ErrorCode } from '../../common/constants/error-code';
import { BizException } from '../../common/exceptions/biz.exception';
import { money } from '../../common/utils/money';
import {
  AuthorizationNotifyResult,
  AuthorizationQueryResult,
  AuthorizeResult,
  TransferNotifyResult,
  TransferQueryResult,
  TransferResult,
  WX_TRANSFER_PROVIDER,
  WxTransferProvider,
} from '../../providers/wx-transfer/wx-transfer.provider';

/**
 * 团长佣金出款 · 通道编排（C11 · 2026-12-10 实装，此前只有 `export {}`）
 *
 * ## 本文件只管三件事
 *
 *   1. **门禁**：通道是否开通、单笔是否超场景上限、openid 有没有 —— 任一不满足就
 *      **可读地拒绝**，绝不「先发出去看微信报什么错」；
 *   2. **调通道**：`transfer / query / parseNotify` 原样透出，不做二次翻译；
 *   3. **不写库**：状态流转全部留在 `WithdrawAdminService`
 *      （它持有 `releaseFrozen` 这个**唯一的资金收口**）。若这里也改状态，
 *      「谁改的余额」就会出现第二个答案 —— 那正是本项目三条资金不变量最怕的形态。
 *
 * ## ⛔ 为什么「未开通」必须显式拒绝，而不是静默换 mock
 *
 * 生产环境里用 mock 顶替真通道的后果：提现单变 `success`、团长收到「已到账」通知、
 * 而**钱一分没动**。这不是「功能没上线」，是**账实不符且无人报警**。
 * 2026-11-18 的 `WX_NOTIFY_PROVIDER` 就是这样静默了 6 个通知场景（见
 * `providers.module.ts` 注释），所以此处宁可让运营看到一句「转账通道未开通」，
 * 也不给一个假的绿灯。
 *
 * ## 本期代扣恒为 0（有依据，不是偷懒）
 *
 * 16 号公告的累计预扣法下，月佣金 ≤6250 元者 `累计收入×80% ≤ 5000 = 月减除费用`
 * ⇒ 应纳税所得额为 0 ⇒ 预扣税额为 0。本平台团长月佣金在 2–310 元量级，
 * 因此发起转账的金额就是申请金额，不再单列代扣。
 * ⚠️ 若将来出现月佣金 >6250 元的团长，**必须先在发起环节扣税再转账**；
 *    发全额再另行代缴，等于平台替团长垫税，而垫出去的钱没有收回路径。
 */
@Injectable()
export class PayoutService {
  private readonly logger = new Logger(PayoutService.name);

  /** 单笔上限（分）—— 转账场景的硬上限，由 `WXPAY_TRANSFER_MAX_FEN` 配置 */
  readonly maxFen: number;

  private readonly enabled: boolean;

  constructor(
    @Inject(WX_TRANSFER_PROVIDER) private readonly channel: WxTransferProvider,
    private readonly config: ConfigService,
  ) {
    // mock 通道不受开关约束：本地开发不该被「没申请权限」挡住
    this.enabled =
      config.get<boolean>('wechat.pay.transfer.enabled') === true || this.channel.isMock;
    // 与 config 同源兜底：新版商家转账默认单笔 200 元
    this.maxFen = config.get<number>('wechat.pay.transfer.maxFen') ?? 20_000;
  }

  /** 通道是否可用 */
  get isReady(): boolean {
    return this.enabled;
  }

  get isMock(): boolean {
    return this.channel.isMock;
  }

  /**
   * 门禁（**调用通道前**必须过）
   *
   * @throws BizException(`PAY_CREATE_FAILED`) 通道未开通 / 缺 openid
   * @throws BizException(`PARAM_INVALID`)     金额为 0 或超场景上限
   */
  assertCanPay(args: { openid?: string | null; amountFen: number }): void {
    if (!this.enabled) {
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        '转账通道未开通：需先在微信支付商户平台申请「商家转账」，' +
          '并配置 WXPAY_TRANSFER_ENABLED=1 与 WXPAY_TRANSFER_SCENE_ID',
        undefined,
        { field: 'channel', enabled: false },
      );
    }
    if (!args.openid) {
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        '该团长没有 openid（不是从小程序进入的用户），无法走微信零钱转账；' +
          '请改为人工打款并登记回执',
        undefined,
        { field: 'openid' },
      );
    }
    if (args.amountFen <= 0) {
      throw new BizException(ErrorCode.PARAM_INVALID, '转账金额必须大于 0', undefined, {
        field: 'amountFen',
        amountFen: args.amountFen,
      });
    }
    if (args.amountFen > this.maxFen) {
      throw new BizException(
        ErrorCode.PARAM_INVALID,
        `单笔 ¥${money(args.amountFen / 100)} 超过通道上限 ¥${money(this.maxFen / 100)}：` +
          '这是微信商户平台「商家转账 → 转账额度」里的单笔上限（默认 200 元），' +
          '不是代码限制。需在商户平台点「修改额度 → 提高限制额度」补场景资料并通过审核，' +
          '再同步调整 WXPAY_TRANSFER_MAX_FEN；在此之前请拆成多笔提现',
        undefined,
        { field: 'amountFen', amountFen: args.amountFen, maxFen: this.maxFen },
      );
    }
  }

  /**
   * 发起转账
   *
   * ⛔ `outBillNo` 必须是提现单号：微信明确「遇到错误码不许换单重试」，
   *    换号重试 = 二次出款（见 `wx-transfer.provider.ts` 头注的幂等铁则）。
   */
  async submit(args: {
    outBillNo: string;
    openid: string;
    amountFen: number;
    remark: string;
    userName?: string | null;
    /** 「佣金报酬」场景必传的两条报备（岗位类型 + 报酬说明） */
    reportInfos?: Array<{ infoType: string; infoContent: string }>;
  }): Promise<TransferResult> {
    this.assertCanPay({ openid: args.openid, amountFen: args.amountFen });

    try {
      return await this.channel.transfer({
        outBillNo: args.outBillNo,
        openid: args.openid,
        amountFen: args.amountFen,
        remark: args.remark,
        userName: args.userName ?? undefined,
        reportInfos: args.reportInfos,
      });
    } catch (e) {
      /**
       * 通道抛错 ≠ 没发出去：微信可能已受理，只是响应丢了。
       * ⇒ 这里把**原因**原样带出（含 HTTP 状态与微信错误码），由调用方先 `query()`
       *   确认，明确为 `FAIL` 才允许人工干预。
       */
      this.logger.error(
        `发起转账失败 outBillNo=${args.outBillNo} 金额=${args.amountFen}分：${(e as Error).message}`,
      );
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        `微信转账未受理：${(e as Error).message}。⚠️ 请先用「查询转账结果」确认，` +
          '不要直接换单重发（可能重复出款）',
        undefined,
        { field: 'outBillNo', outBillNo: args.outBillNo },
      );
    }
  }

  async query(outBillNo: string): Promise<TransferQueryResult> {
    return this.channel.query(outBillNo);
  }

  // ==========================================================================
  // 免确认收款授权（2026-12-14）
  //
  // 与转账**共用同一套门禁**：通道未开通、单笔超限、缺 openid 都在这里拒绝，
  // 不把「能不能发钱」的判断散到两处 —— 授权只是「免掉用户点击」，
  // 出款的资金约束一条都不减少。
  // ==========================================================================

  /** 申请免确认收款授权（用户在微信授权页点「同意」后才生效） */
  async authorize(args: {
    outAuthorizationNo: string;
    openid: string;
    userDisplayName: string;
    notifyUrl: string;
  }): Promise<AuthorizeResult> {
    if (!this.enabled) {
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        '转账通道未开通，无法申请「自动到账」授权',
        undefined,
        { field: 'channel', enabled: false },
      );
    }
    if (!args.openid) {
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        '该团长没有 openid，无法申请微信零钱自动到账授权',
        undefined,
        { field: 'openid' },
      );
    }
    try {
      return await this.channel.authorize({
        outAuthorizationNo: args.outAuthorizationNo,
        openid: args.openid,
        userDisplayName: args.userDisplayName,
        notifyUrl: args.notifyUrl,
      });
    } catch (e) {
      this.logger.error(
        `申请免确认授权失败 outAuthNo=${args.outAuthorizationNo}：${(e as Error).message}`,
      );
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        `申请「自动到账」授权未受理：${(e as Error).message}`,
        undefined,
        { field: 'outAuthorizationNo', outAuthorizationNo: args.outAuthorizationNo },
      );
    }
  }

  async queryAuthorization(outAuthorizationNo: string): Promise<AuthorizationQueryResult> {
    return this.channel.queryAuthorization(outAuthorizationNo);
  }

  async revokeAuthorization(outAuthorizationNo: string): Promise<void> {
    await this.channel.revokeAuthorization(outAuthorizationNo);
  }

  /**
   * 用户授权后转账（**用户无需再点收款**）
   *
   * ⛔ 与 `submit` 的唯一差别是「谁决定收款人」：这里由 `authorizationId` 决定，
   *    不传 openid。金额上限、单号幂等、失败不换单三条规则完全相同。
   */
  async submitByAuthorization(args: {
    outBillNo: string;
    amountFen: number;
    remark: string;
    authorizationId: string;
    reportInfos?: Array<{ infoType: string; infoContent: string }>;
  }): Promise<TransferResult> {
    if (!this.enabled) {
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        '转账通道未开通：无法发起转账',
        undefined,
        { field: 'channel', enabled: false },
      );
    }
    this.assertAmount(args.amountFen);
    if (!args.authorizationId) {
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        '缺少免确认收款授权单号，无法走自动到账通道',
        undefined,
        { field: 'authorizationId' },
      );
    }

    try {
      return await this.channel.transferByAuthorization({
        outBillNo: args.outBillNo,
        amountFen: args.amountFen,
        remark: args.remark,
        authorizationId: args.authorizationId,
        reportInfos: args.reportInfos,
      });
    } catch (e) {
      this.logger.error(
        `授权后转账失败 outBillNo=${args.outBillNo} 金额=${args.amountFen}分：${(e as Error).message}`,
      );
      throw new BizException(
        ErrorCode.PAY_CREATE_FAILED,
        `微信转账未受理：${(e as Error).message}。⚠️ 请先用「查询转账结果」确认，` +
          '不要直接换单重发（可能重复出款）',
        undefined,
        { field: 'outBillNo', outBillNo: args.outBillNo },
      );
    }
  }

  /** 金额门禁（授权模式下没有 openid 可校验，单笔上限照旧） */
  private assertAmount(amountFen: number): void {
    if (amountFen <= 0) {
      throw new BizException(ErrorCode.PARAM_INVALID, '转账金额必须大于 0', undefined, {
        field: 'amountFen',
        amountFen,
      });
    }
    if (amountFen > this.maxFen) {
      throw new BizException(
        ErrorCode.PARAM_INVALID,
        `单笔 ¥${money(amountFen / 100)} 超过通道上限 ¥${money(this.maxFen / 100)}：` +
          '这是微信商户平台「商家转账 → 转账额度」里的单笔上限（默认 200 元），' +
          '不是代码限制。需先在商户平台「修改额度 → 提高限制额度」并通过审核，' +
          '再同步调整 WXPAY_TRANSFER_MAX_FEN；在此之前请拆成多笔提现',
        undefined,
        { field: 'amountFen', amountFen, maxFen: this.maxFen },
      );
    }
  }

  async parseNotify(
    headers: Record<string, unknown>,
    rawBody: string,
  ): Promise<TransferNotifyResult> {
    return this.channel.parseNotify(headers, rawBody);
  }

  /** 解析并验签授权结果通知（`/pay/authorization-notify`） */
  async parseAuthorizationNotify(
    headers: Record<string, unknown>,
    rawBody: string,
  ): Promise<AuthorizationNotifyResult> {
    return this.channel.parseAuthorizationNotify(headers, rawBody);
  }
}

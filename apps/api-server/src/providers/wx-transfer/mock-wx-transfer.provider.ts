import { Logger } from '@nestjs/common';

import {
  AuthorizationNotifyResult,
  AuthorizationQueryResult,
  AuthorizeInput,
  AuthorizeResult,
  AuthorizedTransferInput,
  TransferInput,
  TransferNotifyResult,
  TransferQueryResult,
  TransferResult,
  WxAuthState,
  WxTransferProvider,
} from './wx-transfer.provider';

/**
 * 微信商家转账 · 本地假实现（`PROVIDER_MODE=mock`）
 *
 * ## 为什么默认「直接成功」而不是「等确认」
 *
 * mock 的用途是**把业务链路跑通**，不是模拟微信的合规流程。若也返回
 * `WAIT_USER_CONFIRM`，本地每测一笔提现都要假装点一次收款，端上「待确认」
 * 分支以外的一切（入账、通知、对账）都被这一步挡住。
 *
 * ⇒ 选择：mock 恒 `SUCCESS`，让「发起 → 到账 → 通知」一次跑完。
 *   `WAIT_USER_CONFIRM` 分支由单测直接构造 `TransferResult` 覆盖，不靠 mock 提供。
 *
 * ⚠️ **不落任何外部状态**：内存 Map 只活到进程重启。同单号重发返回同一个结果
 *    （模拟微信的幂等语义），但**不持久化** —— 重启后同单号会重新「成功」一次，
 *    这正是「mock 不能当环境用」的地方：账实一致只能靠真通道验证。
 */
export class MockWxTransferProvider extends WxTransferProvider {
  private readonly logger = new Logger('WxTransfer:mock');
  private readonly bills = new Map<string, TransferResult>();
  /** 授权单：单号 → 状态（内存，进程重启即失，见文件头注） */
  private readonly auths = new Map<string, { state: WxAuthState; authorizationId?: string }>();

  get isMock(): boolean {
    return true;
  }

  async transfer(input: TransferInput): Promise<TransferResult> {
    const hit = this.bills.get(input.outBillNo);
    if (hit) {
      this.logger.log(`[mock] 同单号重发，返回既有结果 outBillNo=${input.outBillNo}`);
      return hit;
    }
    const result: TransferResult = {
      billNo: `MOCK${input.outBillNo}`,
      state: 'SUCCESS',
      packageInfo: undefined,
    };
    this.bills.set(input.outBillNo, result);
    this.logger.log(
      `[mock] 发起转账 outBillNo=${input.outBillNo} 金额=${input.amountFen}分 ` +
        `openid=${input.openid.slice(0, 8)}… → SUCCESS（未真实出款）`,
    );
    return result;
  }

  async query(outBillNo: string): Promise<TransferQueryResult> {
    const hit = this.bills.get(outBillNo);
    if (!hit) return { found: false, state: 'UNKNOWN' };
    return { found: true, state: hit.state, billNo: hit.billNo };
  }

  async parseNotify(
    _headers: Record<string, unknown>,
    rawBody: string,
  ): Promise<TransferNotifyResult> {
    // mock 下回调不验签，只把报文按约定字段读出来（端到端测试用）
    const body = JSON.parse(rawBody || '{}') as {
      out_bill_no?: string;
      state?: string;
      transfer_bill_no?: string;
    };
    const state = body.state === 'SUCCESS' ? 'SUCCESS' : 'FAIL';
    return {
      outBillNo: String(body.out_bill_no ?? ''),
      billNo: body.transfer_bill_no ? String(body.transfer_bill_no) : undefined,
      state,
      success: state === 'SUCCESS',
      raw: body,
    };
  }

  // --------------------------------------------------------------------------
  // 免确认收款授权（mock）：**直接生效**
  //
  // 与 `transfer` 同理：mock 用来跑通业务链路，不是模拟合规流程。
  // 若也返回 `WAIT_USER_CONFIRM`，本地每笔提现都要假装点一次授权页，
  // 「授权后转账」这条分支永远跑不到 —— 而正是它决定了线上团长要不要点收款。
  // --------------------------------------------------------------------------

  async authorize(input: AuthorizeInput): Promise<AuthorizeResult> {
    const authorizationId = `MOCKAUTH${input.outAuthorizationNo}`;
    this.auths.set(input.outAuthorizationNo, { state: 'TAKING_EFFECT', authorizationId });
    this.logger.log(
      `[mock] 免确认授权 outAuthNo=${input.outAuthorizationNo} → TAKING_EFFECT（未真实调用微信）`,
    );
    return { state: 'TAKING_EFFECT', authorizationId, packageInfo: undefined };
  }

  async queryAuthorization(outAuthorizationNo: string): Promise<AuthorizationQueryResult> {
    const hit = this.auths.get(outAuthorizationNo);
    if (!hit) return { found: false, state: 'UNKNOWN' };
    return { found: true, state: hit.state, authorizationId: hit.authorizationId };
  }

  async revokeAuthorization(outAuthorizationNo: string): Promise<void> {
    const hit = this.auths.get(outAuthorizationNo);
    if (hit) this.auths.set(outAuthorizationNo, { ...hit, state: 'CLOSED' });
    this.logger.log(`[mock] 解除免确认授权 outAuthNo=${outAuthorizationNo}`);
  }

  async transferByAuthorization(input: AuthorizedTransferInput): Promise<TransferResult> {
    this.logger.log(
      `[mock] 授权后转账 outBillNo=${input.outBillNo} 金额=${input.amountFen}分 ` +
        `authorizationId=${input.authorizationId}（未真实出款）`,
    );
    return this.transfer({ ...input, openid: `mock_auth_${input.authorizationId}` });
  }

  async parseAuthorizationNotify(
    _headers: Record<string, unknown>,
    rawBody: string,
  ): Promise<AuthorizationNotifyResult> {
    const body = JSON.parse(rawBody || '{}') as {
      out_authorization_no?: string;
      authorization_id?: string;
      state?: string;
    };
    const state = (
      body.state === 'CLOSED'
        ? 'CLOSED'
        : body.state === 'TAKING_EFFECT'
          ? 'TAKING_EFFECT'
          : 'UNKNOWN'
    ) as WxAuthState;
    return {
      outAuthorizationNo: String(body.out_authorization_no ?? ''),
      authorizationId: body.authorization_id ? String(body.authorization_id) : undefined,
      state,
      effective: state === 'TAKING_EFFECT',
      raw: body,
    };
  }
}

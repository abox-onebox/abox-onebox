import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';

import { HEADER } from '@abox/shared-types';

import { CurrentUser, JwtPayload, Public } from '../../common/decorators/auth.decorator';
import { RawResponse } from '../../common/decorators/raw-response.decorator';
import { Idempotent } from '../../common/decorators/idempotent.decorator';
import { IdempotentInterceptor } from '../../common/interceptors/idempotent.interceptor';
import { MockPaidDto, PayOrderNoParamDto } from './dto/payment.dto';
import { PaymentService } from './payment.service';

/**
 * 支付接口（U7 / U8）
 *
 * ⚠️ 路径归属：按《接口规范》§3.3，U7/U8 挂在 `/orders/{orderNo}/pay*` 之下。
 *    为保持 URL 契约不变，本控制器仍以 `orders` 为前缀，只承载这两个纯支付动作；
 *    订单域的增删查改由 `modules/order` 的 OrderController 负责。
 */
@ApiTags('支付')
@Controller('orders')
export class OrdersPayController {
  constructor(private readonly paymentService: PaymentService) {}

  @Post(':orderNo/pay')
  @UseInterceptors(IdempotentInterceptor)
  @Idempotent({ scope: 'pay' })
  @ApiHeader({
    name: HEADER.IDEMPOTENCY_KEY,
    required: true,
    description: '幂等键；KV 键名 `idem:pay:<key>`（§1.4）',
  })
  @ApiOperation({ summary: 'U7 创建微信支付单（JSAPI，幂等）' })
  createPrepay(@CurrentUser() user: JwtPayload, @Param() p: PayOrderNoParamDto) {
    return this.paymentService.createPrepay(user.sub, p.orderNo);
  }

  @Get(':orderNo/pay-result')
  @ApiOperation({ summary: 'U8 支付结果（前端轮询 / 回跳）' })
  payResult(@CurrentUser() user: JwtPayload, @Param() p: PayOrderNoParamDto) {
    return this.paymentService.payResult(user.sub, p.orderNo);
  }
}

/**
 * 微信支付回调与调试探针（§七 W1）
 *
 * `/pay/notify` **免 JWT**：real 模式下由 `RealWxPayProvider#parseNotify` 校验收款签名
 * （验签 + AES-256-GCM 解密 + 5 分钟反重放；拿不到平台证书即抛错，不退化成跳过验签）。
 *
 * ⚠️ 历史包袱：此处原写着「由 `wx-signature.guard` 校验收款签名」，而那个 guard
 *    实际**只有 `export {}`、全仓 0 引用** —— 是一句**失真的注释**，会让人误以为
 *    验签已被某个守卫兜住。该空壳文件已删除，验签的真源以上面那行为准。
 */
@ApiTags('支付')
@Controller('pay')
export class PayNotifyController {
  constructor(private readonly paymentService: PaymentService) {}

  @Public()
  @Post('notify')
  /**
   * ⭐ 2026-11-25：**应答必须是 HTTP 200 + 裸 `{"code":"SUCCESS","message":"成功"}`**。
   *
   * 改造前实测返回 `HTTP 201` + `{"code":0,"message":"ok","data":{"code":"FAIL",…}}`：
   *   · `201` 不在微信认可的 `200/204` 之内；
   *   · body 又被 `ResponseInterceptor` 包了一层，微信读不到顶层 `code`。
   * 两者任一都会让微信判定「通知失败」并按退避策略**重推最多 8 次** ——
   * 业务虽幂等不至于错账，但会形成重推风暴，商户平台还会挂一条「通知失败」。
   *
   * `@HttpCode(200)` 管状态码，`@RawResponse()` 管 body 不被包装（见该装饰器头注）。
   */
  @HttpCode(200)
  @RawResponse()
  @ApiOperation({ summary: 'W1 微信支付结果通知（免 JWT；一律回 SUCCESS）' })
  notify(@Headers() headers: Record<string, unknown>, @Req() req: RawBodyRequest<Request>) {
    // real 模式必须用**原始报文**验签，故 main.ts 已开启 rawBody
    const raw = req.rawBody?.toString('utf8') ?? JSON.stringify(req.body ?? {});
    return this.paymentService.handlePayNotify(headers, raw);
  }

  @Public()
  @Post('mock/paid')
  @ApiOperation({
    summary: '调试：手动触发支付成功（仅 PROVIDER_MODE=mock；金额省略则取订单实付）',
  })
  mockPaid(@Body() dto: MockPaidDto) {
    return this.paymentService.simulatePaid(dto.orderNo, dto.amountFen);
  }
}

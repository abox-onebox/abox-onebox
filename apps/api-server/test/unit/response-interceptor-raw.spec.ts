import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { firstValueFrom, of } from 'rxjs';

import { RawResponse, RAW_RESPONSE_KEY } from '../../src/common/decorators/raw-response.decorator';
import { ResponseInterceptor } from '../../src/common/interceptors/response.interceptor';
import { PayNotifyController } from '../../src/modules/payment/payment.controller';

/**
 * `@RawResponse()` · 统一包装的**唯一逃生口**（2026-11-25）
 *
 * ## 为什么这组用例值得存在
 *
 * 微信支付 v3 回调要求应答 `HTTP 200/204` + **裸** `{"code":"SUCCESS","message":"成功"}`。
 * 改造前 `POST /pay/notify` 实测返回 `HTTP 201` +
 * `{"code":0,"message":"ok","data":{"code":"FAIL","message":"验签失败"}}` —— 微信会判
 * 通知失败并重推最多 8 次。这是**只有真实收款时才会暴露**的缺陷：
 * mock 通道不回调、单测不覆盖、端上更看不见。
 *
 * 光改拦截器还不够 —— 若哪天有人整理装饰器顺序时把 `@RawResponse()` 删了，
 * 行为会静默退化回「被包装」，而**没有任何测试会红**。所以这里同时钉住
 * 控制器上的两个元数据：`RAW_RESPONSE_KEY` 与 `HTTP_CODE_METADATA`。
 */
describe('ResponseInterceptor · @RawResponse() 逃生口', () => {
  const interceptor = new ResponseInterceptor(new Reflector());

  /** 最小可用的 ExecutionContext / CallHandler 桩（只喂拦截器真正读到的两个方法） */
  const run = async (handler: () => void, cls: new () => unknown, payload: unknown) => {
    const ctx = {
      getHandler: () => handler,
      getClass: () => cls,
      switchToHttp: () => ({ getRequest: () => ({ requestId: 'req_test' }) }),
    } as unknown as ExecutionContext;
    const next = { handle: () => of(payload) } as unknown as CallHandler;
    return firstValueFrom(interceptor.intercept(ctx, next));
  };

  class PlainController {
    plain() {
      /* 普通业务接口 */
    }
  }

  class DecoratedController {
    @RawResponse()
    raw() {
      /* 裸协议接口 */
    }
  }

  it('未标记 @RawResponse 的接口照旧被包装', async () => {
    const out = await run(PlainController.prototype.plain, PlainController, { a: 1 });
    expect(out).toEqual({
      code: 0,
      message: 'ok',
      data: { a: 1 },
      requestId: 'req_test',
      timestamp: expect.any(Number),
    });
  });

  it('标记 @RawResponse 的接口原样返回（不包装）', async () => {
    const out = await run(DecoratedController.prototype.raw, DecoratedController, {
      code: 'SUCCESS',
      message: '成功',
    });
    // 逐字相等：多出任何包装层字段都会红
    expect(out).toEqual({ code: 'SUCCESS', message: '成功' });
  });

  it('同一份 payload、同一次调用路径，差异**只来自元数据**（判据自证）', async () => {
    const payload = { code: 'SUCCESS', message: '成功' };
    const wrapped = await run(PlainController.prototype.plain, PlainController, payload);
    const raw = await run(DecoratedController.prototype.raw, DecoratedController, payload);
    expect(wrapped).not.toEqual(raw);
    expect((wrapped as { data: unknown }).data).toEqual(payload);
    expect(raw).toEqual(payload);
  });
});

describe('PayNotifyController · 微信回调应答契约', () => {
  it('notify 必须带 @RawResponse（否则body被包装，微信读不到顶层 code）', () => {
    const meta = Reflect.getMetadata(RAW_RESPONSE_KEY, PayNotifyController.prototype.notify);
    expect(meta).toBe(true);
  });

  it('notify 必须显式声明 200（Nest 的 POST 默认 201，微信只认 200/204）', () => {
    const code = Reflect.getMetadata(HTTP_CODE_METADATA, PayNotifyController.prototype.notify);
    expect(code).toBe(200);
  });
});

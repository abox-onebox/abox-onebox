import { SetMetadata } from '@nestjs/common';

/**
 * 标记「本接口的响应体**不经过** `ResponseInterceptor` 统一包装」
 *
 * ## 为什么需要（2026-11-25）
 *
 * 统一包装 `{code:0,message:'ok',data:…}` 是**我方**的对外契约，但有些调用方
 * 有自己的协议，包装层会把它们的协议「吃掉」：
 *
 * · 微信支付 v3 回调要求应答 **HTTP 200/204 + 裸 `{"code":"SUCCESS","message":"成功"}`**。
 *   实测改造前 `POST /pay/notify` 返回的是 **HTTP 201** +
 *   `{"code":0,"message":"ok","data":{"code":"FAIL","message":"验签失败"}}` ——
 *   状态码不在微信认可列表里、body 也被包了一层。微信对这种应答会判定为
 *   **通知失败并按退避策略重推最多 8 次**（业务虽幂等，但会形成重推风暴，
 *   商户平台还会挂一条「通知失败」）。
 *
 * ## 用法
 * ```ts
 * @Public()
 * @Post('notify')
 * @HttpCode(200)        // ← 状态码仍要自己给，本装饰器只管 body
 * @RawResponse()
 * notify(...) { return { code: 'SUCCESS', message: '成功' }; }
 * ```
 *
 * ⚠️ 只给**确实需要裸协议**的接口用。业务接口加了它就是**破坏对外契约**，
 *    端上会读不到 `data`（`code` 也变成了微信的 `'SUCCESS'` 字符串）。
 */
export const RAW_RESPONSE_KEY = '__abox_raw_response__';

export const RawResponse = () => SetMetadata(RAW_RESPONSE_KEY, true);

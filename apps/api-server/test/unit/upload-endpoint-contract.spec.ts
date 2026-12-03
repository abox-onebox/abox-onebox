import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { firstValueFrom, of } from 'rxjs';

import { RawResponse, RAW_RESPONSE_KEY } from '../../src/common/decorators/raw-response.decorator';
import { ResponseInterceptor } from '../../src/common/interceptors/response.interceptor';
import { UserAvatarController } from '../../src/modules/user/user-avatar.controller';
import { MediaController } from '../../src/modules/media/media.controller';

/**
 * 上传端点的**响应契约**（2026-12-03 · 头像缺陷 `d0a7bb2` 的服务端半边）
 *
 * ## 为什么需要这组用例
 *
 * 小程序 `api/user.ts` 的 `uploadAvatar` **不走**统一请求层（`uni.uploadFile` 是原生调用），
 * 它必须自己按 `{code,message,data}` 包装解包、并校验 `statusCode === 201`。
 * 也就是说：**端上把服务端的两个实现细节抄了一份**。
 *
 * 而这两个细节此前**没有任何测试钉住**：
 *   · `@HttpCode(201)` —— 改成 200（或删掉），端上 `statusCode === 201` 恒假 ⇒
 *     「上传成功但端上永远报错」原样复发，而 jest / e2e / 全部门禁**都是绿的**；
 *   · 误加 `@RawResponse()` —— 响应变成裸 `{url}`，端上读 `data.url` 恒 undefined ⇒ 同上。
 *
 * ⇒ 端上那份期望要能成立，服务端这两条就必须是**机械断言**，不能靠人记得。
 *
 * ## 自证
 *
 * 判据函数对**合成违规样本**必须报出（缺状态码 / 带 `@RawResponse`），
 * 对**真实端点**必须零违规。任一侧不符即说明这套判据本身坏了 —— 恒绿恒红同罪。
 */
describe('上传端点响应契约（/me/avatar · /admin/uploads）', () => {
  const interceptor = new ResponseInterceptor(new Reflector());

  /** 只要「有原型、有类名」——不实例化，故不依赖构造参数 */
  interface ClassLike {
    readonly name: string;
    readonly prototype: object;
  }

  /** 判据：返回违规说明数组（空 = 合规）。抽成纯函数才能对合成样本自证 */
  function contractViolations(cls: ClassLike, method: string): string[] {
    const handler = (cls.prototype as Record<string, unknown>)[method];
    if (typeof handler !== 'function') return [`${cls.name}.${method} 不存在 —— 判据前提不成立`];

    const bad: string[] = [];
    const code = Reflect.getMetadata(HTTP_CODE_METADATA, handler) as number | undefined;
    if (code !== 201) {
      bad.push(
        `HTTP 状态码应为 201，实际 ${String(code)} —— 小程序端把它当作成功判据（statusCode === 201）`,
      );
    }
    const raw = Reflect.getMetadata(RAW_RESPONSE_KEY, handler) as boolean | undefined;
    if (raw) {
      bad.push(
        '不得标记 @RawResponse() —— 端上按 {code,message,data} 包装解包，裸响应会让 data.url 恒 undefined',
      );
    }
    return bad;
  }

  /** 最小 ExecutionContext / CallHandler 桩（与 response-interceptor-raw.spec 同款） */
  const runThrough = async (
    handler: () => void,
    cls: ClassLike,
    payload: unknown,
  ): Promise<Record<string, unknown>> => {
    const ctx = {
      getHandler: () => handler,
      getClass: () => cls,
      switchToHttp: () => ({ getRequest: () => ({ requestId: 'req_test' }) }),
    } as unknown as ExecutionContext;
    const next = { handle: () => of(payload) } as unknown as CallHandler;
    return firstValueFrom(interceptor.intercept(ctx, next)) as Promise<Record<string, unknown>>;
  };

  describe('真实端点必须合规', () => {
    it('/me/avatar：@HttpCode(201) 且未标 @RawResponse', () => {
      expect(contractViolations(UserAvatarController, 'upload')).toEqual([]);
    });

    it('/admin/uploads：@HttpCode(201) 且未标 @RawResponse', () => {
      expect(contractViolations(MediaController, 'upload')).toEqual([]);
    });

    it('/me/avatar 的返回值被包装成 {code:0,data:{url}} —— 端上读的正是 data.url', async () => {
      const out = await runThrough(
        UserAvatarController.prototype.upload as unknown as () => void,
        UserAvatarController,
        { url: 'https://cdn.example.com/a.png' },
      );
      expect(out).toEqual({
        code: 0,
        message: 'ok',
        data: { url: 'https://cdn.example.com/a.png' },
        requestId: 'req_test',
        timestamp: expect.any(Number),
      });
    });
  });

  describe('判据自证（必报）', () => {
    /** 合成违规样本 1：状态码缺失（≡ 有人把 `@HttpCode(201)` 删了） */
    class NoHttpCode {
      upload(): void {
        /* 只为承载元数据 */
      }
    }

    /** 合成违规样本 2：误加 `@RawResponse()`（响应变成裸 `{url}`） */
    class RawMarked {
      @RawResponse()
      upload(): void {
        /* 只为承载元数据 */
      }
    }

    it('缺 @HttpCode(201) 必须被报出', () => {
      const bad = contractViolations(NoHttpCode, 'upload');
      expect(bad.some((b) => b.includes('201'))).toBe(true);
    });

    it('带 @RawResponse 必须被报出', () => {
      const bad = contractViolations(RawMarked, 'upload');
      expect(bad.some((b) => b.includes('@RawResponse'))).toBe(true);
    });

    it('方法不存在必须报「判据前提不成立」，不许当成合规', () => {
      expect(contractViolations(UserAvatarController, 'uploadV2').length).toBe(1);
    });
  });
});

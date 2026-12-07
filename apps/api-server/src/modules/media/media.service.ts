import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';

import { ErrorCode } from '../../common/constants/error-code';
import { BizException } from '../../common/exceptions/biz.exception';
import { detectImageKind, extOfKind, mimeOfKind } from '../../common/utils/image-magic';
import { STORAGE_PROVIDER, StorageProvider } from '../../providers/storage/storage.provider';

/** 只取 `buffer` —— **刻意不声明 `originalname` / `mimetype`**（客户端声明，见下） */
export interface UploadedImageShape {
  buffer: Buffer;
}

/**
 * 图片上传（通用能力）
 *
 * ## 为什么抽成 service 而不留在控制器里
 *
 * 2026-12-07 出现了**第二个调用方**：现场员工端要传异常照片。若把这段逻辑复制一份到
 * `/staff/uploads`，就是两份「怎么判定图片格式」的实现 ——
 * 而上一次这里出的事故正是「用客户端声明的 `mimetype` 决定落盘扩展名」
 * （PNG 改名成 `.jpg` 就能落一个名实不符的对象，见 `common/utils/image-magic.ts` 头注）。
 * 判据只留一份，两个入口都调它，改坏一处不会只坏一半。
 *
 * ## 扩展名与 Content-Type 一律由**字节**决定
 *
 * 判不出格式就拒绝，不猜。
 */
@Injectable()
export class MediaService {
  constructor(@Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider) {}

  async uploadImage(file?: UploadedImageShape): Promise<{ url: string }> {
    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new BizException(ErrorCode.PARAM_INVALID, '缺少上传文件');
    }

    const kind = detectImageKind(file.buffer);
    if (!kind) {
      throw new BizException(ErrorCode.PARAM_INVALID, '只支持 PNG / JPEG / WebP / GIF 图片');
    }
    const ext = extOfKind(kind);
    const datePart = new Date().toISOString().slice(0, 10);
    const key = `uploads/${datePart}/${randomUUID()}${ext}`;
    const res = await this.storage.upload({
      key,
      buffer: file.buffer,
      contentType: mimeOfKind(kind),
    });
    return { url: res.url };
  }
}

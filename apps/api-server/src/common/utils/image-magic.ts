/**
 * 「这张图到底是什么格式」—— **只认字节，不认文件名**
 *
 * ## 为什么必须单独成文件
 * 2026-11-29 H6 排查：`media.controller.ts` 与 `user-avatar.controller.ts` 各自写
 * `extname(file.originalname)`，并把客户端的 `mimetype` 原样传给存储层。
 * 两者都是**客户端说了算**：
 *   · 把 `a.png` 改名成 `a.jpg` 再上传 ⇒ 存储层落一个 `.jpg` 的 PNG；
 *   · `mimetype` 更是随便填（curl 一行就能改）。
 * 后果不是"打不开"这么明显 —— 微信 `<image>` 多数情况能容错渲染，
 * 于是**扩展名与真实字节长期不一致而无人发现**，直到某天要批量转码、
 * 或某个只认扩展名的下游（CDN 图片处理 / 审核）按错格式处理。
 *
 * ## 判据来源
 * 各容器格式的 magic number 是公开且稳定的（PNG 8 字节签名 / JPEG `FF D8 FF` /
 * GIF `GIF87a|GIF89a` / WebP `RIFF....WEBP`），因此可以**纯函数、零依赖**判定。
 * 判不出来的一律 `null` ⇒ 调用方拒绝，而不是猜一个扩展名兜底
 * （"猜"正是这条缺陷的起源）。
 */

/** 允许上传的图片容器（**白名单**，不收录 SVG —— 它可含脚本） */
export type ImageKind = 'png' | 'jpeg' | 'webp' | 'gif';

const MIME: Record<ImageKind, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const EXT: Record<ImageKind, string> = {
  png: '.png',
  jpeg: '.jpg',
  webp: '.webp',
  gif: '.gif',
};

/**
 * 按 magic number 识别图片格式；识别不出返回 `null`。
 *
 * ⚠️ 长度门槛按**最短签名**取（GIF 6 字节），不要写成 12 —— WebP 才需要 12 字节，
 *    先按 6 字节放行再单独判 WebP，否则一个合法的极小 GIF 会被误拒。
 */
export function detectImageKind(buf: Buffer | Uint8Array | null | undefined): ImageKind | null {
  if (!buf || buf.length < 6) return null;
  // PNG：89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG：FF D8 FF（第三个字节是段标记，JPEG 允许 D8 FF E0/E1/DB/... 故不锁第三字节取值）
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  // GIF：47 49 46 38 (37|39) 61
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'gif';
  }
  // WebP：52 49 46 46 ?? ?? ?? ?? 57 45 42 50
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

/** 该格式落盘用的标准扩展名（含前导点） */
export function extOfKind(kind: ImageKind): string {
  return EXT[kind];
}

/** 该格式的标准 Content-Type */
export function mimeOfKind(kind: ImageKind): string {
  return MIME[kind];
}

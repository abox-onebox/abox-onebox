/**
 * 图片「扩展名 / MIME」判定 —— **唯一真源是文件头魔数，不是响应头，也不是调用方的假设**
 *
 * 为什么必须有这一份：
 * 2026-11-29 线上故障 —— 微信 `getwxacodeunlimit` 返回的是 **JPEG**，而代码里写着
 * 「微信返回的是 PNG 流」，于是文件按 `.png` 存盘。静态服务按扩展名声明
 * `Content-Type: image/png`，同时带 `X-Content-Type-Options: nosniff`
 * ⇒ 客户端**不许按内容嗅探**，只能拿 PNG 解码器去解 JPEG，二维码只画出残缺一角，
 * 团长端扫码失败。用户看到的现象是「二维码只有一部分」。
 *
 * 教训：**扩展名是给服务器看的声明，格式是字节里的既成事实**，两者不一致就会坏事。
 * 所以任何「把字节写进存储并对外给 URL」的地方，都必须先问这里要结论。
 */

export type ImageMime = 'image/jpeg' | 'image/png';
export type ImageExt = 'jpg' | 'png';

export interface ImageKind {
  mime: ImageMime;
  ext: ImageExt;
  /** 结论来源：魔数 / 响应头 / 兜底。写日志与排障时用 */
  from: 'magic' | 'header' | 'fallback';
}

const JPEG: ImageKind = { mime: 'image/jpeg', ext: 'jpg', from: 'magic' };
const PNG: ImageKind = { mime: 'image/png', ext: 'png', from: 'magic' };

/** 只看字节就够：JPEG = FF D8 FF；PNG = 89 50 4E 47 0D 0A 1A 0A（8 字节签名） */
export function sniffImage(buf: Buffer): ImageKind | null {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ...JPEG };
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
    return { ...PNG };
  }
  return null;
}

/**
 * 落盘/对外声明时用这个：**魔数优先，响应头只作兜底参考**
 *
 * ⚠️ 不要写成 `contentType || 'image/png'` —— 那句「缺省 PNG」正是这次故障的成因，
 *    将来换成会读取 `contentType` 的存储驱动（COS 等）时，同一个 bug 会原样复现。
 */
export function resolveImageType(buf: Buffer, headerContentType?: string): ImageKind {
  const sniffed = sniffImage(buf);
  if (sniffed) return sniffed;

  const header = String(headerContentType ?? '').toLowerCase();
  if (header.includes('png')) return { mime: 'image/png', ext: 'png', from: 'header' };
  if (header.includes('jpeg') || header.includes('jpg')) {
    return { mime: 'image/jpeg', ext: 'jpg', from: 'header' };
  }
  // 两边都认不出来：微信侧实际只回 JPEG，故兜底取 jpeg，但调用方应据 `from` 记一条告警
  return { ...JPEG, from: 'fallback' };
}

import { resolveImageType, sniffImage } from '../../src/common/utils/image-sniff';

/**
 * 图片格式判定 —— 2026-11-29 线上故障的回归保护
 *
 * 故障：微信 `getwxacodeunlimit` 返回 JPEG，代码按 `.png` 存盘并在静态服务里
 * 声明 `image/png` + `nosniff`，客户端按 PNG 解 JPEG ⇒ 小程序码只显示残缺一角。
 *
 * 这里钉死三件事：
 *   ① 魔数优先：字节是 JPEG 就判 JPEG，哪怕调用方传了 `image/png`；
 *   ② 不写死缺省：认不出来时才看响应头，header 也没有才兜底，且必须标 `from`；
 *   ③ 长度不足/非 Buffer 不许崩，也不许误判成 PNG。
 *
 * 反向自证（已实测）：把 `sniffImage` 的 JPEG 分支删掉后，**恰好红 2 条** ——
 *   `JPEG 头 FF D8 FF ⇒ …` 与 `魔数优先：字节是 JPEG 而 header 谎称 png`，
 *   其余 6 条仍绿（它们不依赖 JPEG 分支）。
 *   ⚠️ 注意「两边都认不出 ⇒ 兜底 jpeg」不会红：兜底本身就返回 jpeg，
 *      这条只能证明兜底值，不能证明嗅探生效 —— 别拿它当"判据有效"的证据。
 */

const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

describe('sniffImage', () => {
  it('JPEG 头 FF D8 FF ⇒ image/jpeg + jpg', () => {
    expect(sniffImage(JPEG_HEAD)).toEqual({ mime: 'image/jpeg', ext: 'jpg', from: 'magic' });
  });

  it('PNG 八字节签名 ⇒ image/png + png', () => {
    expect(sniffImage(PNG_HEAD)).toEqual({ mime: 'image/png', ext: 'png', from: 'magic' });
  });

  it('不足 8 字节 / 非 Buffer ⇒ null（不猜、不崩）', () => {
    expect(sniffImage(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(sniffImage(Buffer.alloc(0))).toBeNull();
    // @ts-expect-error 故意传错类型，验证运行时兜底
    expect(sniffImage('not-a-buffer')).toBeNull();
  });

  it('JSON 错误体（微信失败时返回）⇒ null，不会被当成图片', () => {
    expect(sniffImage(Buffer.from('{"errcode":40001,"errmsg":"invalid credential"}'))).toBeNull();
  });
});

describe('resolveImageType', () => {
  it('魔数优先：字节是 JPEG 而 header 谎称 png，也必须判 jpeg', () => {
    expect(resolveImageType(JPEG_HEAD, 'image/png')).toEqual({
      mime: 'image/jpeg',
      ext: 'jpg',
      from: 'magic',
    });
  });

  it('魔数优先：字节是 PNG 而 header 是 jpeg，判 png', () => {
    expect(resolveImageType(PNG_HEAD, 'image/jpeg')).toEqual({
      mime: 'image/png',
      ext: 'png',
      from: 'magic',
    });
  });

  it('魔数认不出时才看 header（不再写死 image/png）', () => {
    const unknown = Buffer.alloc(16, 0x41);
    expect(resolveImageType(unknown, 'image/jpeg')).toEqual({
      mime: 'image/jpeg',
      ext: 'jpg',
      from: 'header',
    });
    expect(resolveImageType(unknown, 'image/png')).toEqual({
      mime: 'image/png',
      ext: 'png',
      from: 'header',
    });
  });

  it('两边都认不出 ⇒ 兜底 jpeg，且 from=fallback 可供调用方告警', () => {
    const kind = resolveImageType(Buffer.alloc(16, 0x41));
    expect(kind.mime).toBe('image/jpeg');
    expect(kind.from).toBe('fallback');
  });
});

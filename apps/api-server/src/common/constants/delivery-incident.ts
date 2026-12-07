import {
  DeliveryIncidentStatus,
  DELIVERY_INCIDENT_NOTE_MAX,
  DELIVERY_INCIDENT_PHOTOS_MAX,
  DELIVERY_INCIDENT_STATUS_LABEL,
  DELIVERY_INCIDENT_TYPE_LABEL,
  DELIVERY_INCIDENT_TYPE_ORDER,
} from '@abox/shared-types';

import { checkProofUrl } from './delivery-proof';

/**
 * 交付异常（`ab_delivery_incident`）的服务端口径（2026-12-07 · 第四批）
 *
 * ## 值域真源在 `@abox/shared-types`
 *
 * 异常类型要同时出现在三处：服务端 DTO 校验、员工端上报表单的选项、后台列表的统计。
 * 三处各写一份就会重演 `delivery-status.ts` 头注释那件事 —— 谁新增一个类型只改一处，
 * 另外两处**静默**接受旧值或把新值渲染成英文 key，**且不报错**。
 * ⇒ 枚举与中文名放 `packages/shared-types/src/enums/delivery-incident.ts`，
 *   本文件只做**服务端专属**的事：上限常量、校验、URL 归一化。
 *
 * 与 `delivery-proof.ts` 同纪律：判据抽成纯函数，写入口只调用 ——
 * 写入口在服务层，判据埋在方法里时「什么样的照片地址能进库」就没有机械检查拦得住。
 *
 * ⚠️ 刻意**不复用** `DELIVERY_PROOF_KINDS`：凭证与异常是两组不同的值域，
 *    混成一组会出现「拿 `photo` 去报一条异常」这种**编译期合法、运行期荒谬**的调用。
 */

/** 异常类型（顺序 = 现场频率降序，端上不自己排） */
export const INCIDENT_TYPES: readonly string[] = DELIVERY_INCIDENT_TYPE_ORDER;

/** 类型中文（与 shared-types 同一份对象，不复制） */
export const INCIDENT_TYPE_LABEL = DELIVERY_INCIDENT_TYPE_LABEL;

/** 处理状态（只有两态，理由见 shared-types 该枚举注释） */
export const INCIDENT_STATUSES: readonly string[] = [
  DeliveryIncidentStatus.OPEN,
  DeliveryIncidentStatus.HANDLED,
];

export const INCIDENT_STATUS_LABEL = DELIVERY_INCIDENT_STATUS_LABEL;

/**
 * 单次最多几张照片
 *
 * ⭐ 值在 `@abox/shared-types` —— 前端用它决定「拍照」按钮几张后收起，
 * 服务端用它拒绝第 4 张。两处各写一个数字的形态是「界面让我传，传了又报错」，
 * 而两边代码单独看都没错。
 * JSON 列本身没有长度约束 —— 这个常量**就是唯一的闸门**。上限 3 的理由：
 * 异常举证通常两张就够（破损的箱 + 面单），每多一张就多一个上传失败点，
 * 现场最怕「传第三张卡住，前面两行白填」。
 */
export const INCIDENT_PHOTOS_MAX = DELIVERY_INCIDENT_PHOTOS_MAX;

/** 说明上限（列宽 256，此处留余量 —— 改列先改 shared-types 的常量） */
export const INCIDENT_NOTE_MAX = DELIVERY_INCIDENT_NOTE_MAX;

/** 涉及份数上限（超出即为录入错误，不是真实场景） */
export const INCIDENT_QUANTITY_MAX = 9999;

export function isIncidentType(v: unknown): v is string {
  return typeof v === 'string' && INCIDENT_TYPES.includes(v);
}

export function isIncidentStatus(v: unknown): v is string {
  return typeof v === 'string' && INCIDENT_STATUSES.includes(v);
}

/** 类型中文（未知值原样返回 —— 老数据可能出现新值，显示空白比显示「未知」更难排查） */
export function incidentTypeText(type: string): string {
  return INCIDENT_TYPE_LABEL[type] ?? type;
}

export function incidentStatusText(status: string): string {
  return INCIDENT_STATUS_LABEL[status] ?? status;
}

export type PhotoNormalizeResult = { ok: true; photos: string[] } | { ok: false; reason: string };

/**
 * 校验并归一化异常照片列表
 *
 * 判据与凭证 url **完全一致**（复用 `checkProofUrl`：非空 / 长度 ≤ 512 /
 * 只放行站内 `/static/` 或 `http(s)`，挡 `javascript:` `data:` 与控制字符）——
 * 照片同样会渲染进 `<img src>`，两处判据漂移的后果一样是 XSS 或假图。
 *
 * ⭐ **去重**：同一张图连传两次（前端重复点击、或员工把同一张又拖进来）会让
 * JSON 里出现两份相同地址 —— 端上就多出一张一样的图，人以为拍了两张。
 */
export function normalizeIncidentPhotos(raw: unknown): PhotoNormalizeResult {
  if (raw === undefined || raw === null) return { ok: true, photos: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: '照片必须是数组' };
  if (raw.length > INCIDENT_PHOTOS_MAX) {
    return { ok: false, reason: `最多只能传 ${INCIDENT_PHOTOS_MAX} 张照片` };
  }

  const photos: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const checked = checkProofUrl(raw[i]);
    if (!checked.ok) {
      return { ok: false, reason: `第 ${i + 1} 张照片地址不合法：${checked.reason}` };
    }
    if (!photos.includes(checked.url)) photos.push(checked.url);
  }
  return { ok: true, photos };
}

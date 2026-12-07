import {
  DELIVERY_INCIDENT_NOTE_MAX,
  DELIVERY_INCIDENT_PHOTOS_MAX,
  DELIVERY_INCIDENT_STATUS_LABEL,
  DELIVERY_INCIDENT_TYPE_LABEL,
  DELIVERY_INCIDENT_TYPE_ORDER,
  DeliveryIncidentStatus,
  DeliveryIncidentType,
} from '@abox/shared-types';

import { http } from './request';

/**
 * 交付异常（`ab_delivery_incident` · 第四批 2026-12-07）
 *
 * ## 与「送达凭证」是两件事（本文件最容易被误接的一处）
 *
 * · 凭证（`api/delivery.ts` 的 `addDeliveryProof`）= **货送到了** 的举证；
 * · 异常（本文件）= **货没送全 / 送坏了** 的记录。
 *
 * 两张表刻意分开：一张异常照如果算进凭证，`summary.proofMissingCount`
 * （「今天还有几个楼群一张凭证都没有」）会**当场归零**，运营以为齐了。
 * 所以这里**不要**复用 `addDeliveryProof`，也不要往 `kind` 里塞异常类型。
 *
 * ## 类型清单来自 `@abox/shared-types`
 *
 * 不在这里另写一份数组：服务端 DTO 校验、上报表单、后台统计用的是同一份枚举。
 * 各写一份的形态是「新增了一个类型，端上不认、静默落回英文 key」。
 */

/** 一条异常（员工端与后台**同一份形状**） */
export interface DeliveryIncidentItem {
  id: number;
  deliveryRecordId: number;
  mealDate: string;
  buildingGroupId: number;
  buildingGroupName: string | null;
  type: string;
  typeText: string;
  /** 涉及份数；`null` = 不适用（**不是 0**） */
  quantity: number | null;
  note: string | null;
  photos: string[];
  status: string;
  statusText: string;
  /** 是否由当前登录的人上报（员工端区分「我报的」） */
  byMe: boolean;
  reportedBy: number;
  handledBy: number | null;
  handledAt: string | null;
  handleNote: string | null;
  createdAt: string;
}

export interface DeliveryIncidentListResult {
  date: string | null;
  list: DeliveryIncidentItem[];
  summary: {
    count: number;
    openCount: number;
    byType: Array<{ type: string; typeText: string; count: number; quantity: number }>;
  };
  note: string;
}

export interface DeliveryIncidentCreateBody {
  type: string;
  /** 涉及份数（不适用就**不要传**；传 0 会被服务端拒绝） */
  quantity?: number;
  note?: string;
  /** 照片 url（0~3 张，先走 `uploadStaffPhoto` 拿到） */
  photos?: string[];
}

export interface DeliveryIncidentHandleBody {
  status: 'open' | 'handled';
  handleNote?: string;
}

/** 上报表单的选项（顺序由 shared-types 定，端上不自己排） */
export const INCIDENT_TYPE_OPTIONS = DELIVERY_INCIDENT_TYPE_ORDER.map((v) => ({
  value: v as string,
  label: DELIVERY_INCIDENT_TYPE_LABEL[v],
}));

export const INCIDENT_STATUS_OPTIONS = [
  { value: DeliveryIncidentStatus.OPEN as string, label: DELIVERY_INCIDENT_STATUS_LABEL.open },
  {
    value: DeliveryIncidentStatus.HANDLED as string,
    label: DELIVERY_INCIDENT_STATUS_LABEL.handled,
  },
];

/** 照片张数与说明字数上限 —— 与服务端**同一常量**（shared-types），不在这里写死数字 */
export const INCIDENT_PHOTOS_MAX = DELIVERY_INCIDENT_PHOTOS_MAX;
export const INCIDENT_NOTE_MAX = DELIVERY_INCIDENT_NOTE_MAX;

export type { DeliveryIncidentType };

// ============================================================
// 员工端（`/staff/*`）
// ============================================================

/** 这张配送单已上报的异常（最新在上） */
export const fetchStaffIncidents = (deliveryId: number) =>
  http.get<DeliveryIncidentItem[]>(`/staff/deliveries/${deliveryId}/incidents`);

/**
 * 上报一条异常
 *
 * ⚠️ **不改**配送单状态与份数：少送 3 份仍然是「送到了」，只是这批货不完整。
 * 要改份数去后台「修正」（那里要求写原因）。
 */
export const reportStaffIncident = (deliveryId: number, body: DeliveryIncidentCreateBody) =>
  http.post<DeliveryIncidentItem>(`/staff/deliveries/${deliveryId}/incidents`, body);

/**
 * 上传现场照片（`POST /staff/uploads`）
 *
 * ⛔ 与后台的 `uploadDeliveryMedia`（`/admin/uploads`）**不是同一条路由**：
 * 员工令牌调不了后台那条（`@Roles` 不含 staff），而把 staff 加进去等于
 * 顺手把「能传任何图」给了每个现场账号。
 *
 * 注意：**不需要**手动设 Content-Type —— axios 遇到 FormData 自动走 multipart，
 * 且 `request.ts` 的幂等键生成器对 FormData 返回 null（上传天然可重放）。
 */
export const uploadStaffPhoto = (file: File) => {
  const form = new FormData();
  form.append('file', file);
  return http.post<{ url: string }>('/staff/uploads', form);
};

// ============================================================
// 后台（`/admin/*`）
// ============================================================

/** 异常列表（`date` 缺省 = 最近有异常的那一天） */
export const fetchIncidents = (
  q: { date?: string; status?: string; buildingGroupId?: number } = {},
) => http.get<DeliveryIncidentListResult>('/admin/incidents', q);

/** 处理 / 退回一条异常（退回 `open` 会清掉处理痕迹，历史在操作日志里） */
export const handleIncident = (id: number, body: DeliveryIncidentHandleBody) =>
  http.patch<DeliveryIncidentItem>(`/admin/incidents/${id}`, body);

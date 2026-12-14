/**
 * utils/format —— 展示层格式化
 *
 * ⚠️ 金额口径（《接口规范》§1.6）：**接口层一律整数分**，仅在展示时换算成元。
 *    端上不做任何「元 → 分」以外的运算，避免浮点误差进入业务判断。
 */
import { DishCategory } from '@abox/shared-types';
import type { AboxIconName } from '@abox/shared-utils';

/** 分 → 元（两位小数字符串，如 2580 → "25.80"） */
export function fenToYuan(fen: number): string {
  return (Math.round(fen) / 100).toFixed(2);
}

/** 分 → 带符号金额（如 2580 → "¥25.80"） */
export function fenToYuanText(fen: number): string {
  return `¥${fenToYuan(fen)}`;
}

/** 元 → 分（四舍五入到分） */
export function yuanToFen(yuan: number | string): number {
  return Math.round(Number(yuan) * 100);
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

/**
 * 套餐档位文案（档位轴 · `ab_set_meal_item.slot`：1–5）· **真源在 `@abox/shared-utils`**
 *
 * ⚠️ 此处只做**转发**（与 `apps/api-server/src/modules/meal/dto/meal.dto.ts` 同款写法）。
 *    此前这里手抄了一份映射，内容当时是对的 —— 但**改真源时它不会跟着改，
 *    而没有任何门禁会红**。端上 `package.json` 早已声明 `@abox/shared-utils` 依赖，
 *    却从未使用：**「唯一真相」在依赖层建好了、使用层没跟上**，这份手抄就是后果。
 */
export { SET_MEAL_SLOT_LABEL as SLOT_LABEL } from '@abox/shared-utils';

/**
 * 商品品类 → 图示字符
 *
 * ⚠️ **唯一来源**（M5-14 抽出）：该映射此前只写在 `pages/index/index.vue` 里。
 *    溯源页（P38）要显示同一批商品的图示，若再抄一份，就会出现
 *    「首页显示 🍛、溯源页显示 🍱」这种同一道菜两个样子的漂移 ——
 *    即本项目反复踩的「同一件事两份表述」。故收敛到此处，两页共用。
 */
const DISH_ICON: Record<string, AboxIconName> = {
  [DishCategory.MAIN]: 'meat',
  [DishCategory.HALF]: 'egg',
  [DishCategory.VEG]: 'veg',
  [DishCategory.SOUP]: 'soup',
  [DishCategory.STAPLE]: 'rice',
};

/**
 * 品类 → 图标语义名；未知 / 空值回落通用包裹图（不抛错，页面不因脏数据开天窗）
 *
 * ⚠️ 回落图标由 `'rice'`（饭碗）改为 `'package'`（包裹）：去餐化后套餐不再只是饭，
 *    快消品（泡面 / 零食 / 饮品）的商品 `category` 命中不了 `DISH_ICON`，
 *    若回落到饭碗会让「一盒薯片」显示成一碗米饭，明显违和。
 *    饭类套餐的商品 `category` 必为 main/half/veg/soup/staple，永不命中本回落分支，
 *    故改为 package 对饭类零影响。
 *
 * ⚠️ S3 起返回**语义名**而不是 emoji 字符：端上图标一律走 `ABoxIcons` 字形，
 *    页面用 `{{ I[dishIcon(...)] }}` 取字形。
 */
export function dishIcon(category: string | null | undefined): AboxIconName {
  return (category && DISH_ICON[category]) || 'package';
}

/**
 * 出餐日 → 展示文案
 *
 * ⚠️ 不用 `new Date('2026-09-16')`：该写法按 **UTC** 解析，
 *    在东八区会整体偏移一天（'2026-09-16' → 本地 9-16 08:00 尚可，
 *    但 '2026-09-16T00:00:00' 形态在部分引擎上是 9-15）。此处手动解析，杜绝时区歧义。
 */
export function formatMealDate(mealDate: string): string {
  const [y, m, d] = mealDate.split('-').map(Number);
  if (!y || !m || !d) return mealDate;
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] ?? '';
  return `${m}月${d}日 ${weekday}`;
}

/** 出餐日 → "9/16" */
export function formatMealDateShort(mealDate: string): string {
  const [, m, d] = mealDate.split('-').map(Number);
  return m && d ? `${m}/${d}` : mealDate;
}

/**
 * ISO 8601（服务端固定 +08:00）→ "MM-DD HH:mm"
 *
 * ⚠️ 同样手动解析：直接取字符串里的北京时刻，不受设备时区影响 ——
 *    端上时区若被改到西五区，`new Date(iso).getHours()` 会显示错误时间。
 */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '--';
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!m) return iso;
  return `${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
}

/** ISO → "HH:mm" */
export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '--';
  const m = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})/.exec(iso);
  return m ? `${m[1]}:${m[2]}` : '--';
}

/**
 * ISO → 截单时刻「HH:mm」，把 `00:00` 归一为 `24:00`
 *
 * ⚠️ 2026-12-14 线上实测：`cutoffAt = 2026-12-15T00:00:00+08:00`（= 今晚 24 点截单）。
 *    直接用 `formatTime` 得到 `00:00`，首页横幅就成了「**00:00 后将无法下单**」——
 *    读者只会理解成「今天零点」，而今天零点早就过去了，「后」字完全说不通。
 *    团长工作台同时显示成「本日截单 00:00」，下单页显示成「T-1 00:00」（比实际的
 *    T-1 24:00 早了一整天）。四处同一族缺陷，根因是**只取 HH:mm、跨天信息丢失**。
 *
 * 为什么不在 `formatTime` 里改：它是通用时刻格式（`refund.createdAt` 等也在用），
 *    把全局的 `00:00` 都改写成 `24:00` 会污染「某条记录发生在零点」这类正常表述。
 *    只有**截单时刻**这个语义下，「当日终点」写成 `24:00` 才无歧义。
 *
 * 为什么不在端上比较日期（判断是「今天零点」还是「明天零点」）：
 *    端上比日期要碰设备时区与旧 WebView 的解析差异（见本文件 `formatMealDate` 头注）；
 *    而截单时刻在业务上恒为「送达日前一日终点」，`24:00` 对两种读法都成立。
 */
export function formatCutoffTime(iso: string | null | undefined): string {
  const t = formatTime(iso);
  return t === '00:00' ? '24:00' : t;
}

/** 剩余秒数 → 倒计时文本（天/时/分/秒，逐级省略） */
export function formatCountdown(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s <= 0) return '已截单';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (d > 0) return `${d} 天 ${pad(h)}:${pad(m)}:${pad(ss)}`;
  return `${pad(h)}:${pad(m)}:${pad(ss)}`;
}

/** 剩余秒数 → 可读描述（用于「还剩 X」句式） */
export function formatRemainHuman(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  if (s <= 0) return '已截单';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${s % 60} 秒`;
  return `${s} 秒`;
}

/** 手机号脱敏（端上再兜一层，防止上游漏脱敏 —— §1.6） */
export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return '';
  return /^\d{11}$/.test(phone) ? `${phone.slice(0, 3)}****${phone.slice(7)}` : phone;
}

/**
 * 生成 UUID v4（用作 `Idempotency-Key` 与 `X-Request-Id`）
 *
 * ⚠️ 小程序无 `crypto.randomUUID`，此处用 `Math.random` 兜底 —— 幂等键只需
 *    「同一意图内稳定 + 跨请求唯一」，不用于安全场景，强度足够。
 */
export function uuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/** 空值兜底 */
export function displayOr(value: string | number | null | undefined, fallback = '--'): string {
  if (value === null || value === undefined || value === '') return fallback;
  return String(value);
}

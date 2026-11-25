/**
 * 商品视图里「品类」这一格的**唯一展示口径**
 *
 * 为什么需要它：`MealItemView.category` 会**原样显示**在商品弹窗角标
 * （`ab-dish-popup` 的 `dp__badge`）。而两个来源的取值口径不同：
 *   - 现做菜：`ab_item.category` 是**英文枚举**（`main` / `half` / `veg` / `soup` / `staple`）
 *   - 快消单品：该列为 NULL，历史上回落成**槽位标签**（主件 / 辅品 / 素品 / 随附）
 * 直接把前者下发，用户会在角标上看到英文 "main" —— 这是 2026-11-26 复查发现的瑕疵。
 *
 * 处理原则：
 *   ① 有品类 ⇒ 经 `DISH_CATEGORY_LABEL` 转中文；
 *   ② 品类是**未知取值** ⇒ 原样返回（宁可露出原文，也不静默吞成一个错的中文，
 *      否则以后新增档位会「默默显示成主件」而无人察觉）；
 *   ③ 无品类 ⇒ 回落调用方给的槽位标签（保持快消品旧的展示口径不变）。
 *
 * ⚠️ 槽位标签由调用方传入而不是在这里 import：
 *   `SLOT_LABEL` 属于 `modules/meal/dto`，`common/` 反向依赖 `modules/` 会造成循环依赖。
 */
import { DISH_CATEGORY_LABEL } from '@abox/shared-types';

export function displayCategory(
  category: string | null | undefined,
  slotFallback: string | null,
): string | null {
  if (category == null || String(category).trim() === '') return slotFallback;
  return (DISH_CATEGORY_LABEL as Record<string, string>)[category] ?? category;
}

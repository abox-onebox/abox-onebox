/**
 * 套餐构成 · 纯判据（**零 Vue 依赖**，可被普通 node 脚本单独跑）
 *
 * 为什么单独一个文件而不是写在 `edit.vue` 的 `<script setup>` 里：
 *   「界面该渲染哪几个档位」「这个商品属于快消还是现做菜」这两条判据一旦写错，
 *   前端会**静默**产出一份服务端不接受的 payload（饭类 10001）或服务端照单全收
 *   但改了语义的 payload（快消把随附饮品换成附品商品）。它们值得被独立验证，
 *   而不是只能靠点界面看结果。
 *
 * ⚠️ 这里的所有判据都必须与服务端**逐字同源**，注释里点明出处，别在这里"改进"它。
 */

import { SET_MEAL_SELECTABLE_SLOTS } from '@abox/shared-utils';

export type MealKind = 'meal' | 'fmcg';

/**
 * 后台「商品构成」里应当出现的档位 = `[1, 2, 3, 5]`。
 *
 * ⭐ 2026-12-04：此前本页用 `slots.filter((s) => !s.isStaple)` 推导 —— slot4「附品」
 *   不是 staple，于是它留了下来，而 slot5 被排除 ⇒ 渲染 1/2/3/4 四个下拉、
 *   payload 恒为 `[1,2,3,4]`：**缺随附、多附品**。饭类必被 `assertComposition` 打回，
 *   快消则"保存成功"却把随附档的饮品静默换成了附品档的商品。
 */
export function isSelectableSlot(value: number): boolean {
  return SET_MEAL_SELECTABLE_SLOTS.includes(value);
}

/**
 * 这个商品是不是**预包装快消单品**（`ab_item.category` 为 null / 空串）。
 *
 * ⚠️ 服务端的判据是 `isCookedDish(category) = category != null && String(category).trim() !== ''`
 *   （`apps/api-server/src/common/utils/meal-template.ts`，被 `dishFitsKind` 用作品类隔离）——
 *   它认的就是「category 是否为空」。所以这里**刻意也只判空**：
 *   多加一层「category 是否在某个枚举里」会与服务端不一致，
 *   结果是「界面不给选、服务端明明能收」。
 */
export function isFmcgItem(category: string | null | undefined): boolean {
  return category == null || String(category).trim() === '';
}

/** 该商品能否进该类型的模板：饭类只收现做菜，快消只收预包装单品（服务端 `dishFitsKind`） */
export function categoryFitsKind(kind: MealKind, category: string | null | undefined): boolean {
  return kind === 'fmcg' ? isFmcgItem(category) : !isFmcgItem(category);
}

/**
 * 套餐档位集合 · 「界面能选的」与「服务端接受的」必须恒等
 *
 * ⛔ 为什么需要这个文件（2026-12-04）：
 *   后台「套餐组合」有**四个操作全部不可用或会静默改数据**，根因是「档位集合」被各处
 *   各自推导了一遍，且都推错了 ——
 *     · `views/meal/template.vue` 硬编码 `[1,2,3,4]`
 *     · `views/meal/edit.vue` 用 `slots.filter(s => !s.isStaple)` ⇒ slot4 不是 staple，也留下
 *   两边都渲染 `1/2/3/4`、都强制全填 ⇒ payload 恒为 `[1,2,3,4]`：
 *     · 饭类：缺随附档 ⇒ `10001`（多了附品 + 缺随附），**新建/编辑/另存全失败**
 *     · 快消：服务端**根本不校验构成** ⇒ 保存"成功"，却把随附档的饮品静默换成了附品商品
 *
 *   为什么它能活这么久：服务端只对 `kind='meal'` 强制 staple，而**生产模板全是 fmcg**；
 *   e2e 又**直调 API** 造模板，绕过了 UI；`admin-web` 的 `test` 脚本是
 *   `echo "no tests" && exit 0`（零测试框架）⇒ 这条路径从没被任何自动化走过。
 *
 * 本文件的做法：**不测 UI**，而是把「服务端接受的档位集」实测出来，与前端渲染所依据的
 * 共享常量对账。两者都由 `SET_MEAL_SELECTABLE_SLOTS` 派生 ⇒ 任一侧漂移即红。
 *
 * ⚠️ 但这还不够：如果共享常量本身被改错（比如把 4 加回去），「两侧一致」仍然成立。
 *   所以另有一条**独立于共享常量**的业务断言（slot5 必收、slot4 必拒），它写死业务事实，
 *   不跟随任何常量。两条一起才完整 —— 一条守「不漂移」，一条守「没漂到错的地方」。
 *
 * ⚠️ 构造探针时注意两个前置约束（我第一次就写错了，全红）：
 *   ① 饭类**必须**带随附档 —— 所以探针草稿的基础是 `[1,2,3,5]`，不是 `[1,2,3]`，
 *      否则每个探针都因「缺主食」被拒，测不出档位差异；
 *   ② **品类隔离** —— 饭类只收 `category` 非空的现做菜、快消只收 `category` 为空的预包装，
 *      拿现做菜去造 fmcg 草稿会一律 `kind_mismatch`，与档位无关。
 */
import { SET_MEAL_COMPOSITION, SET_MEAL_SELECTABLE_SLOTS } from '@abox/shared-utils';

import { revalidateMealTemplateDraft } from '../../src/common/utils/meal-template';

/** 现做菜（`category` 非空）—— 只给饭类套餐用 */
const MEAL_DISHES = [
  { id: 1, status: 1, category: 'main' },
  { id: 2, status: 1, category: 'half' },
  { id: 3, status: 1, category: 'veg' },
  { id: 4, status: 1, category: 'soup' },
  { id: 5, status: 1, category: 'staple' },
];

/** 预包装快消单品（`category` 为 null）—— 只给 fmcg 套餐用 */
const PACKED_ITEMS = [
  { id: 11, status: 1, category: null },
  { id: 12, status: 1, category: null },
  { id: 13, status: 1, category: null },
  { id: 14, status: 1, category: null },
  { id: 15, status: 1, category: null },
];

const CTX = { dishes: [...MEAL_DISHES, ...PACKED_ITEMS], existingNames: new Set<string>() };

type Kind = 'meal' | 'fmcg';

/**
 * 造一份「完整的合法草稿 + 把档位 v 也包含进去」。
 *
 * - 饭类基础 = `[1,2,3,5]`（缺 5 会被「缺主食」拒掉，掩盖档位差异）
 * - 快消基础 = `[1,2,3]`（服务端不校验，任意组合都行）
 * - 若 v 已在基础里 ⇒ 就用基础本身；否则追加 v
 *
 * 于是「服务端是否接受档位 v」= 这份草稿是否通过。
 */
function draftWith(v: number, kind: Kind = 'meal') {
  const pool = kind === 'meal' ? MEAL_DISHES : PACKED_ITEMS;
  const base = kind === 'meal' ? [1, 2, 3, 5] : [1, 2, 3];
  const slots = base.includes(v) ? [...base] : [...base, v];
  const items = slots.map((slot) => ({ itemId: pool[slot - 1].id, slot }));
  return { name: `档位探针 ${kind}-${v}`, kind, price: 25.8, items };
}

/** 某档位在饭类套餐里是否**被服务端接受** */
function acceptedForMeal(v: number): boolean {
  return revalidateMealTemplateDraft(draftWith(v, 'meal'), CTX).ok;
}

describe('meal 档位集合 · 界面与服务端恒等', () => {
  it('共享常量就是「必选三档 ∪ 随附档」（派生，不是另写一份数字）', () => {
    expect([...SET_MEAL_SELECTABLE_SLOTS]).toEqual([
      ...SET_MEAL_COMPOSITION.requiredSlots,
      SET_MEAL_COMPOSITION.stapleSlot,
    ]);
  });

  it('⭐ 服务端接受的档位集 == SET_MEAL_SELECTABLE_SLOTS（= 后台渲染下拉框的那一份）', () => {
    const accepted = [1, 2, 3, 4, 5].filter(acceptedForMeal);
    expect(accepted).toEqual([...SET_MEAL_SELECTABLE_SLOTS]);
  });

  it('⭐ 业务事实（不跟随任何常量）：slot5 必收、slot4 必拒', () => {
    // 这两条写死数字，故意**不**引用共享常量 —— 共享常量若被改错，
    // 上一条「两侧一致」仍会绿，只能靠这条兜住。
    expect(acceptedForMeal(5)).toBe(true); // 2026-11-26 起「一饭」挂在随附档的真实商品上
    expect(acceptedForMeal(4)).toBe(false); // 附品档同日废止
  });

  it('饭类「三菜 + 附品」（缺主食且多附品）被拒，理由同时点名「附品」与「随附」', () => {
    // 这正是后台旧 payload `[1,2,3,4]` 的形状 —— 两个错叠加，运营必须一眼看懂为什么救不回来
    const r = revalidateMealTemplateDraft(
      {
        name: '旧四档',
        kind: 'meal',
        price: 25.8,
        items: [1, 2, 3, 4].map((slot) => ({ itemId: slot, slot })),
      },
      CTX,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.blocked.code).toBe('composition');
      expect(r.blocked.detail).toContain('附品');
      expect(r.blocked.detail).toContain('随附');
    }
  });

  it('饭类缺随附档（只有三菜）⇒ 拒绝，且理由点名「随附」', () => {
    const r = revalidateMealTemplateDraft(
      {
        name: '缺主食',
        kind: 'meal',
        price: 25.8,
        items: [1, 2, 3].map((slot) => ({ itemId: slot, slot })),
      },
      CTX,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.blocked.detail).toContain('随附');
    }
  });

  it('⚠️ fmcg 含 slot4 服务端**照收** —— 这正是前端必须自己排除 4 的理由', () => {
    // 服务端对 fmcg 不校验构成（只有零食、没有饮品是合法组合），所以「前端别给 4」
    // 不能指望服务端兜底：给了 4 会静默存进去，把随附档的原有商品顶掉。
    // 这条断言是给后来者的警告，不是期望行为 —— 它绿着，说明「服务端兜不了这个底」这个事实没变。
    expect(revalidateMealTemplateDraft(draftWith(4, 'fmcg'), CTX).ok).toBe(true);
    expect(revalidateMealTemplateDraft(draftWith(5, 'fmcg'), CTX).ok).toBe(true);
  });
});

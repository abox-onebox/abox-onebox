/**
 * 套餐档位 → 「网格商品 + 底部随附行」的**唯一拆分实现**
 *
 * 背景（2026-11-26 用户裁定）：菜品套餐与零食套餐必须完全同构 ——
 *   三张真实商品卡（A/B/o）+ 第四张盲盒 + 底部一行随附（饮品 = 杯 / 米饭 = 碗）。
 *   为了让「换米饭种类」是纯数据动作，米饭改为挂在**随附档位（slot 5）**的一件真实商品，
 *   与快消品套餐放饮品走**同一条链路**。旧口径「集散中心统一供米、不建商品项」
 *   与写死字符串 `'东北长粒香米饭（集散中心统一供米）'` 均已作废。
 *
 * 拆成纯函数的原因：这段逻辑是「以后能不能不改代码就切换套餐形态」的核心，
 *   放在 service 里被 8 个 Repository 挡住、无法单测；抽出来后 `staple-row.spec.ts` 可覆盖
 *   零食 / 菜品 / 无随附 / 旧四菜 / 多随附 五种形态。
 *
 * ⚠️ **判定只用 `slot === 5`，不看 `kind`**：kind 在端上只决定图标字形（杯 / 碗），
 *   不再参与版式分叉。任何按 kind 分支取随附的做法都会重新引入两套版式。
 * ⚠️ 同一档位出现多条时**取第一条**（`find` 语义）；入库侧由 `meal-template` 的
 *   `dup_item` 校验兜底，正常数据不会出现重复档位。
 */
export interface StapleCandidate {
  /** 档位号：1 主件 / 2 辅品 / 3 素品 / 4 附品 / 5 随附 */
  slot: number;
  /** 商品名 —— 直接作为底部那一行的主文案下发 */
  name: string;
  /** 供应商展示名 —— 底部那一行的「来自：X」（缺失则不显示来源行） */
  supplierName?: string | null;
}

export interface StapleSplit<T> {
  /** 进网格的商品（不含随附档位），端上再取前 3 张 + 盲盒卡 */
  items: T[];
  /** 底部那一行的主文案；无随附档位时为 `null`（端上整行不渲染） */
  rice: string | null;
  /** 底部那一行的来源；无随附档位或其供应商缺失时为 `null` */
  riceFrom: string | null;
}

/** 随附档位号（主食 / 饮品共用的那一格） */
export const STAPLE_ROW_SLOT = 5;

export function splitStapleRow<T extends StapleCandidate>(raw: readonly T[]): StapleSplit<T> {
  const list = Array.isArray(raw) ? raw : [];
  const staple = list.find((i) => i.slot === STAPLE_ROW_SLOT);
  return {
    items: list.filter((i) => i.slot !== STAPLE_ROW_SLOT),
    rice: staple ? staple.name : null,
    riceFrom: staple ? (staple.supplierName ?? null) : null,
  };
}

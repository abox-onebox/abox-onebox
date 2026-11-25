import { splitStapleRow, STAPLE_ROW_SLOT } from '../../src/common/utils/staple-row';
import { displayCategory } from '../../src/common/utils/dish-category';

/**
 * 随附行拆分 + 品类展示口径 —— 2026-11-26 复查补的两条回归保护
 *
 * 背景：这一天把「菜品套餐」改成与「零食套餐」完全同构 ——
 *   3 张真实商品卡（A/B/o）+ 第 4 张盲盒 + 底部一行随附（饮品 = 杯 / 米饭 = 碗）。
 *   米饭从写死的字符串改成挂在 slot 5 的一件真实商品。
 *
 * 这里钉死三件事：
 *   ① **同构**：零食（slot 1/2/3/5）与菜品（slot 1/2/3/5）走同一函数得到同样形状，
 *      一旦有人按 kind 分支，立刻报红；
 *   ② **兜底**：无 slot 5 时 rice=null（端上整行不渲染），不伪造主食；
 *   ③ **不露英文**：现做菜的 category 是英文枚举，展示口径必须转中文。
 *
 * 反向自证（人工做过）：把 `splitStapleRow` 的判定改成"取 slot 4"，
 *   ①②两条用例报红、其余不动。
 */

interface Row {
  slot: number;
  name: string;
  supplierName?: string | null;
}

const snack: Row[] = [
  { slot: 1, name: '旺旺仙贝', supplierName: '旺旺' },
  { slot: 2, name: '卫龙辣条', supplierName: '卫龙' },
  { slot: 3, name: '达利园蛋黄派', supplierName: '达利园' },
  { slot: 5, name: '椰树椰汁', supplierName: '椰树' },
];

const dish: Row[] = [
  { slot: 1, name: '红烧肉', supplierName: '中央厨房' },
  { slot: 2, name: '卤蛋', supplierName: '中央厨房' },
  { slot: 3, name: '清炒时蔬', supplierName: '中央厨房' },
  { slot: 5, name: '五常稻花香米饭', supplierName: '中央厨房' },
];

describe('splitStapleRow · 随附行拆分', () => {
  it('零食形态 1/2/3/5：网格 3 件 + 随附行取 slot5 商品', () => {
    const r = splitStapleRow(snack);
    expect(r.items.map((i) => i.name)).toEqual(['旺旺仙贝', '卫龙辣条', '达利园蛋黄派']);
    expect(r.rice).toBe('椰树椰汁');
    expect(r.riceFrom).toBe('椰树');
  });

  it('必不报：菜品形态与零食形态**同构** —— 同一函数、同样形状（切换不改代码的依据）', () => {
    const a = splitStapleRow(snack);
    const b = splitStapleRow(dish);
    expect(b.items.length).toBe(a.items.length);
    expect(b.items.length).toBe(3);
    expect(b.rice).toBe('五常稻花香米饭');
    expect(b.riceFrom).toBe('中央厨房');
    // 两者的字段形状逐键一致
    expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
  });

  it('无随附档位（1/2/3）：rice 与 riceFrom 均为 null，不伪造主食', () => {
    const r = splitStapleRow(snack.filter((i) => i.slot !== STAPLE_ROW_SLOT));
    expect(r.items.length).toBe(3);
    expect(r.rice).toBe(null);
    expect(r.riceFrom).toBe(null);
  });

  it('旧四菜结构（1/2/3/4）：slot4 留在网格里、rice 为 null —— 这正是必须禁止 slot4 的原因', () => {
    const legacy: Row[] = [
      { slot: 1, name: '红烧肉' },
      { slot: 2, name: '卤蛋' },
      { slot: 3, name: '时蔬' },
      { slot: 4, name: '紫菜蛋花汤' },
    ];
    const r = splitStapleRow(legacy);
    // 4 件全进网格，端上只展示前 3 件 + 盲盒 ⇒ 第 4 件会被"吞掉"（订单页仍可见）
    expect(r.items.length).toBe(4);
    expect(r.rice).toBe(null);
  });

  it('随附商品缺供应商展示名：rice 有值、riceFrom 为 null（端上只显示名字，不出现「来自：」空尾巴）', () => {
    const r = splitStapleRow([
      { slot: 1, name: 'A' },
      { slot: 5, name: '米饭', supplierName: null },
    ]);
    expect(r.rice).toBe('米饭');
    expect(r.riceFrom).toBe(null);
  });

  it('重复随附档位：取第一条（入库侧 dup_item 兜底，这里定义行为）', () => {
    const r = splitStapleRow([
      { slot: 1, name: 'A' },
      { slot: 5, name: '米饭一', supplierName: 'S1' },
      { slot: 5, name: '米饭二', supplierName: 'S2' },
    ]);
    expect(r.rice).toBe('米饭一');
    expect(r.riceFrom).toBe('S1');
    expect(r.items.length).toBe(1);
  });

  it('空数组：三项都退化为空，不抛错', () => {
    const r = splitStapleRow([] as Row[]);
    expect(r.items).toEqual([]);
    expect(r.rice).toBe(null);
    expect(r.riceFrom).toBe(null);
  });

  it('不改入参（纯函数）', () => {
    const input: Row[] = snack.map((i) => ({ ...i }));
    const before = JSON.stringify(input);
    splitStapleRow(input);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('displayCategory · 品类展示口径', () => {
  it('必不报：英文枚举一律转中文（否则商品弹窗角标会显示 "main"）', () => {
    expect(displayCategory('main', '主件')).toBe('主件');
    expect(displayCategory('half', '辅品')).toBe('辅品');
    expect(displayCategory('veg', '素品')).toBe('素品');
    expect(displayCategory('soup', '附品')).toBe('附品');
    expect(displayCategory('staple', '随附')).toBe('随附');
  });

  it('快消单品（category 为 NULL/空串）回落槽位标签，保持旧口径不变', () => {
    expect(displayCategory(null, '主件')).toBe('主件');
    expect(displayCategory(undefined, '随附')).toBe('随附');
    expect(displayCategory('   ', '素品')).toBe('素品');
  });

  it('未知品类原样返回，不静默吞成一个错的中文（防以后新增档位无人察觉）', () => {
    expect(displayCategory('dessert', '附品')).toBe('dessert');
  });

  it('无品类且无槽位标签：返回 null，端上 v-if 自然不渲染', () => {
    expect(displayCategory(null, null)).toBe(null);
  });
});

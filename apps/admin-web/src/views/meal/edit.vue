<template>
  <div class="page-container">
    <h2 class="page-container__title">新建组合 / 存为模板</h2>
    <p class="page-container__meta">
      模块：M31-02 / M31-03 · 原型 P28 · 接口：D7 存为模板 · 落库
      <code>ab_set_meal</code> + <code>ab_set_meal_item</code>
    </p>

    <el-row :gutter="20">
      <!-- ─────────────── 左：基本信息 + 选菜 ─────────────── -->
      <el-col :xs="24" :lg="16">
        <el-card shadow="never" class="card">
          <template #header><span class="card__title">基本信息</span></template>
          <el-form label-width="96px" label-position="left">
            <el-form-item label="组合名" required>
              <el-input
                v-model="form.name"
                maxlength="64"
                placeholder="如：红烧肉组合"
                show-word-limit
              />
            </el-form-item>
            <!--
              ⭐ 套餐类型：**必须由运营显式选**。
              服务端 `createTemplate` 是 `dto.kind ?? 'meal'` —— 不传就落成饭类套餐，
              于是「新建快消品套餐」在这里不但建不出来，还会被饭类构成校验打回。
              默认值与服务端一致（meal），不能让两端默认值不同。
            -->
            <el-form-item label="套餐类型" required>
              <el-radio-group v-model="form.kind" @change="onKindChange">
                <el-radio value="meal">饭类套餐（三菜 + 主食）</el-radio>
                <el-radio value="fmcg">快消套餐（零食 / 饮品）</el-radio>
              </el-radio-group>
            </el-form-item>
            <el-form-item label="售价">
              <el-input-number
                v-model="form.price"
                :min="0.01"
                :max="9999"
                :precision="2"
                :step="0.1"
                style="width: 200px"
              />
              <span class="tip"> 留空 = 服务端取系统配置售价（C1 锁定 ¥{{ UNIT_PRICE }}） </span>
            </el-form-item>
            <el-form-item label="一句话介绍">
              <el-input
                v-model="form.oneLiner"
                maxlength="128"
                placeholder="招牌红烧肉 · 本日精选"
              />
            </el-form-item>
            <el-form-item label="封面图">
              <el-input v-model="form.coverUrl" placeholder="图片 URL（可留空）" />
            </el-form-item>
          </el-form>
        </el-card>

        <el-card shadow="never" class="card">
          <template #header>
            <div class="card__header">
              <span class="card__title">本日精选 · 选品</span>
              <el-button link type="primary" @click="clearItems">清空</el-button>
            </div>
          </template>

          <el-alert type="info" :closable="false" show-icon class="card__alert">
            <p>
              <strong>{{ compositionRule }}</strong>
            </p>
            <p>{{ kindHint }}</p>
            <p>
              同一件商品不能重复出现（各档位各选一道、互不相同）。
              <strong>供应商与成本无需手填</strong>：提交时由商品反查
              <code>ab_dish.supplier_id</code>、由商品供价求和 —— 手填迟早会填出「记着 A 家的菜、
              却算着 B 家的钱」，结算时才发现对不上。
            </p>
          </el-alert>

          <!--
            档位行 = `SET_MEAL_SELECTABLE_SLOTS`（`[1,2,3,5]`），**不是** 1–5 全量。
            ⚠️ slot4「附品」已废止（2026-11-26 用户裁定：「三菜 + 盲盒 + 主食行」），
               服务端 `assertComposition` 会把它判为「多了不允许的档位」。
          -->
          <div v-for="slot in selectableSlots" :key="slot.value" class="slot">
            <div class="slot__label">
              <span class="slot__name">{{ slotRowLabel(slot) }}</span>
              <span :class="isRequiredSlot() ? 'slot__req' : 'slot__tag'">
                {{ isRequiredSlot() ? '必选' : '选填' }}
              </span>
            </div>
            <el-select
              v-model="picked[slot.value]"
              :placeholder="slotPlaceholder(slot)"
              filterable
              clearable
              style="flex: 1"
              :disabled="!dishOptions.length"
            >
              <el-option
                v-for="d in dishOptions"
                :key="d.id"
                :label="`${d.name} · ${d.supplierName ?? '—'} · ¥${fenToYuan(d.costPriceFen)}`"
                :value="d.id"
                :disabled="isDishUsed(d.id, slot.value)"
              />
            </el-select>
            <div class="slot__meta">
              <span
                v-if="picked[slot.value] && dishMap.get(picked[slot.value]!)"
                class="slot__cost"
              >
                ¥{{ fenToYuan(dishMap.get(picked[slot.value]!)?.costPriceFen ?? 0) }}
              </span>
              <span v-else class="muted">—</span>
            </div>
          </div>

          <div v-if="!dishOptions.length && !loadingDishes" class="muted empty">
            {{
              form.kind === 'fmcg'
                ? '商品库里没有预包装快消单品（品类为空的商品）—— 商品由供应商在商家端上架（D23–D32）。'
                : '商品库里没有现做菜（品类非空的商品）—— 商品由供应商在商家端上架（D23–D32）。'
            }}
          </div>
        </el-card>
      </el-col>

      <!-- ─────────────── 右：汇总 ─────────────── -->
      <el-col :xs="24" :lg="8">
        <el-card shadow="never" class="card card--sticky">
          <template #header><span class="card__title">成本预览</span></template>

          <el-descriptions :column="1" border size="small">
            <el-descriptions-item label="已选档位">
              <template v-if="form.kind === 'meal'">
                <strong :class="pickedCount === selectableSlots.length ? 'ok' : 'bad'">
                  {{ pickedCount }}/{{ selectableSlots.length }}</strong
                >
              </template>
              <template v-else>
                <strong :class="pickedCount > 0 ? 'ok' : 'bad'">{{ pickedCount }} 件</strong>
                <span class="tip">（快消套餐至少 1 件）</span>
              </template>
            </el-descriptions-item>
            <el-descriptions-item label="成本合计（供价求和）">
              <strong>¥{{ fenToYuan(costTotalFen) }}</strong>
            </el-descriptions-item>
            <el-descriptions-item label="售价">
              {{ form.price ? `¥${form.price.toFixed(2)}` : `¥${UNIT_PRICE.toFixed(2)}（缺省）` }}
            </el-descriptions-item>
            <el-descriptions-item label="参考毛利（仅减供价）">
              <span :class="grossFen >= 0 ? 'ok' : 'bad'">¥{{ fenToYuan(grossFen) }}</span>
            </el-descriptions-item>
          </el-descriptions>

          <el-alert type="warning" :closable="false" class="card__alert" show-icon>
            C9 结算等式：售价 = 供应商供价 + 场地费 + 打包人工 + 配送费 + 团长佣金 + 平台毛利。
            此处「参考毛利」<strong>只减了供价</strong> —— 场地费 / 打包 / 配送 / 佣金（8–12%）
            尚未扣除，真正的毛利请看财务结算页，不要拿这个数字定售价。
          </el-alert>

          <el-divider />

          <p class="side-note">
            <strong>另存现有组合</strong
            >：若只想在某个已有组合上改两件商品，用下面的「基于已有组合另存」， 不必重新挑一遍。
          </p>
          <el-select
            v-model="form.sourceSetMealId"
            placeholder="不基于任何组合"
            filterable
            clearable
            style="width: 100%"
            @change="onSourceChange"
          >
            <el-option
              v-for="t in templates"
              :key="t.id"
              :label="`${t.name}（${t.itemCount} 件）`"
              :value="t.id"
            />
          </el-select>

          <div class="actions">
            <el-button @click="reset">重置</el-button>
            <el-button type="primary" :loading="submitting" @click="submit">
              保存为组合模板
            </el-button>
          </div>
        </el-card>
      </el-col>
    </el-row>
  </div>
</template>

<script setup lang="ts">
/**
 * 新建套餐 / 存为模板（D7）· 原型 P28
 *
 * ## 页面与接口的对应关系
 * 提交走 D7 `POST /admin/meal/templates`，落 `ab_set_meal` + `ab_set_meal_item`。
 * 构成按**套餐类型**分叉（真源 `@abox/shared-utils` 的 `SET_MEAL_COMPOSITION`）：
 *   · `meal` 饭类：主件 / 辅品 / 素品 + 随附档主食，四档全必填（服务端缺一档即 `10001`）；
 *   · `fmcg` 快消：档位只用于排序展示，服务端**完全不校验构成**，至少 1 件即可。
 *
 * ## ⚠️ 本页「显示哪几个档位」的三段历史 —— 别再改回去
 *
 * ① 2026-11-26 之前：五档全选（含 slot4「附品」）。
 * ② 11-26 之前某批（M5-15）：把随附档改成**只读说明**，理由是「主食由集散中心统一供米、
 *    不建商品项」，档位集合写成了 `slots.filter((s) => !s.isStaple)` = `[1,2,3,4]`。
 * ③ **2026-11-26 用户裁定后**：主食改为挂在**随附档（slot5）的一件真实商品**
 *    （饭类 = 米饭、快消 = 饮品，两类套餐走完全同一条链路）——
 *    于是 ② 的写法变成 bug：随附档被排除、附品档被保留，payload 恒为 `[1,2,3,4]`，
 *    **缺 slot5、多 slot4**。饭类必被 `assertComposition` 打回（`10001`）；
 *    快消更糟 —— 服务端不校验构成，"保存成功"却把随附档的饮品静默换成了附品档的商品。
 *    故本页随附档改回可选，但档位集合是
 *    **`SET_MEAL_SELECTABLE_SLOTS` = `[1,2,3,5]`**，不是 `[1,2,3,4,5]`：
 *    slot4「附品」自 ③ 起已废止（服务端判为「多了不允许的档位」）。
 *
 * ## 两个刻意不放在前端的字段
 * `supplierId` 与 `costPrice` **不由前端提交** —— 服务端按 `itemId` 反查供应商、
 * 按商品供价求和。前端只显示预览，不参与计算口径。理由见 DTO 注释。
 *
 * ⚠️「参考毛利」不是真毛利：C9 等式里还有场地费/打包人工/配送费/团长佣金四项。
 *    本页只减了供价，所以数字偏乐观 —— UI 上写明了，避免被当成决策依据。
 */
import { computed, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';

import { createMealTemplate, fetchItemOptions, fetchMealTemplates } from '@/api/meal';
import type { ItemOption, SetMealTemplateRow } from '@/api/meal';
import { ApiError } from '@/api/request';
import { SET_MEAL_COMPOSITION, SET_MEAL_SLOT_LABEL } from '@abox/shared-utils';
import { UNIT_PRICE } from '@/constants';
import { fenToYuan } from '@/utils/format';
import { categoryFitsKind, isSelectableSlot, type MealKind } from './composition';

/** 档位项（服务端下发；`required` / `isStaple` 决定它在界面上的角色） */
interface SlotOption {
  value: number;
  label: string;
  required?: boolean;
  isStaple?: boolean;
}

const router = useRouter();

const loadingDishes = ref(false);
const submitting = ref(false);
const items = ref<ItemOption[]>([]);
const templates = ref<SetMealTemplateRow[]>([]);

/** 构成判据 —— 优先用服务端下发的那一份（口径唯一，前端不硬编码措辞） */
const compositionRule = ref<string>(SET_MEAL_COMPOSITION.rule);

const form = reactive({
  name: '',
  /**
   * 套餐类型。⭐ 默认值 **必须与服务端 `dto.kind ?? 'meal'` 一致** ——
   * 两端默认值不同的话，运营「什么都不改」建出来的东西类型会和服务端以为的不一样。
   */
  kind: 'meal' as MealKind,
  price: undefined as number | undefined,
  oneLiner: '',
  coverUrl: '',
  sourceSetMealId: undefined as number | undefined,
});

/** 类型说明 —— 与后端两条分支（饭类校验构成 / 快消跳过）一一对应 */
const kindHint = computed(() =>
  form.kind === 'fmcg'
    ? '快消套餐：档位只用于排序展示，服务端不校验构成 —— 至少选 1 件即可，随附档通常挂一件饮品。'
    : '饭类套餐：主件 / 辅品 / 素品各一道，另须在随附档挂一件主食（米饭）—— 四档缺一不可，服务端会逐档校验。',
);

/** slot → itemId（档位选项由服务端下发，端上不维护第二份映射） */
const picked = reactive<Record<number, number | undefined>>({});

/**
 * 档位表：**兜底值**与服务端同源（`@abox/shared-utils`）。
 * 加载后用 `opt.slots` 覆盖 —— 于是将来加档位时前端不必改代码。
 * ⚠️ 服务端下发的是 1–5 **全量**（含已废止的 slot4「附品」），
 *    渲染前必须按 `SET_MEAL_SELECTABLE_SLOTS` 过滤，见 `selectableSlots`。
 */
const slots = ref<SlotOption[]>(
  [1, 2, 3, 4, 5].map((v) => ({
    value: v,
    label: SET_MEAL_SLOT_LABEL[v] ?? String(v),
    required: (SET_MEAL_COMPOSITION.requiredSlots as readonly number[]).includes(v),
    isStaple: v === SET_MEAL_COMPOSITION.stapleSlot,
  })),
);

/**
 * 界面上真正渲染的档位 = `SET_MEAL_SELECTABLE_SLOTS` = `[1,2,3,5]`。
 *
 * ⚠️ 不要退回 `slots.filter((s) => !s.isStaple)`：slot4 不是 staple，它会留下来，
 *    而 slot5 会被排除 ⇒ payload 恒为 `[1,2,3,4]`（缺随附、多附品）。三段历史见文件头注释。
 */
const selectableSlots = computed(() => slots.value.filter((s) => isSelectableSlot(s.value)));

/**
 * 当前套餐类型下这些档位是否必填。
 * 饭类：四档全必填（`[1,2,3]` + 随附主食，服务端缺一档即 10001）；
 * 快消：服务端完全不校验构成 ⇒ 一档都不强制，只要求整单 ≥1 件。
 */
function isRequiredSlot(): boolean {
  return form.kind === 'meal';
}

/** 行首标签：饭类的随附档说清它就是「主食」，免得运营以为它是配菜 */
function slotRowLabel(slot: SlotOption): string {
  return slot.isStaple && form.kind === 'meal' ? `${slot.label}（主食）` : slot.label;
}

/** 各档位的占位文案 —— 随附档按类型换说法（饭类米饭 / 快消饮品） */
function slotPlaceholder(slot: SlotOption): string {
  if (slot.isStaple) return form.kind === 'fmcg' ? '选择饮品 / 随附' : '选择主食（米饭等）';
  return form.kind === 'meal' ? `选择${slot.label}（必选）` : `选择${slot.label}`;
}

const dishMap = computed(() => new Map(items.value.map((d) => [d.id, d])));
/**
 * 候选商品 —— 已上架商品（服务端只回 `status=1`）再按**套餐类型**过滤。
 *
 * ⚠️ 品类判据见 `./composition.ts`：就是「`category` 是否为空」，
 *    与服务端 `isCookedDish` / `dishFitsKind` 逐字同源。
 *    不筛的后果：下拉里出现品类不符的商品，提交才被服务端以品类隔离打回；
 *    或者（更糟）快消套餐里混进现做菜 —— 那是资质混用，不是口味问题。
 */
const dishOptions = computed(() =>
  items.value.filter((d) => categoryFitsKind(form.kind, d.category)),
);

/** 提交用的明细 —— 遍历**可选档位**（不是 1–5 全量），否则将来加档位会漏 */
const pickedEntries = computed(() =>
  selectableSlots.value
    .map((s) => ({ slot: s.value, itemId: picked[s.value] }))
    .filter((e): e is { slot: number; itemId: number } => typeof e.itemId === 'number'),
);
const pickedCount = computed(() => pickedEntries.value.length);
const costTotalFen = computed(() =>
  pickedEntries.value.reduce((sum, e) => sum + (dishMap.value.get(e.itemId)?.costPriceFen ?? 0), 0),
);
const grossFen = computed(() => {
  const priceFen = Math.round((form.price ?? UNIT_PRICE) * 100);
  return priceFen - costTotalFen.value;
});

/** 同一件商品不允许占两个档位 —— D7 服务端会拒，前端先禁掉，别让运营白填 */
function isDishUsed(itemId: number, exceptSlot: number): boolean {
  return selectableSlots.value.some((s) => s.value !== exceptSlot && picked[s.value] === itemId);
}

function clearItems(): void {
  for (const s of selectableSlots.value) picked[s.value] = undefined;
}

/** 切套餐类型：候选商品集整个换了，已选的很可能品类不符 ⇒ 清空重选 */
function onKindChange(): void {
  clearItems();
  if (form.sourceSetMealId !== undefined) {
    // 蓝本的类型与新类型冲突，回填出来的东西必然被服务端拦 ⇒ 直接取消蓝本，别留个假象
    form.sourceSetMealId = undefined;
    ElMessage.info('已切换套餐类型，另存蓝本已取消 —— 请按新类型重新选品');
  }
}

function reset(): void {
  form.name = '';
  form.kind = 'meal';
  form.price = undefined;
  form.oneLiner = '';
  form.coverUrl = '';
  form.sourceSetMealId = undefined;
  clearItems();
}

/** 基于已有套餐另存：把它的商品明细回填到各档位，便于「改两道菜再存」 */
function onSourceChange(id: number | undefined): void {
  clearItems();
  if (!id) return;
  const tpl = templates.value.find((t) => t.id === id);
  if (!tpl) return;

  // ⭐ 继承蓝本的套餐类型：蓝本是快消就切到快消再回填。
  //    不继承的话，品类过滤会把蓝本的商品全挡在候选外（回填进来的还显示着、
  //    但下拉里选不回来），而提交时又按当前类型校验 —— 必然打回。
  //    取兜底写法是**边界校验**：kind 来自接口响应，历史上可能缺失。
  const srcKind: MealKind = tpl.kind === 'fmcg' ? 'fmcg' : 'meal';
  if (srcKind !== form.kind) {
    form.kind = srcKind;
    clearItems();
  }

  const selectable = new Set(selectableSlots.value.map((s) => s.value));
  for (const item of tpl.items) {
    // 只回填**界面可选档位**内的条目。历史模板里的 slot4「附品」直接丢弃 ——
    // 服务端 `assertComposition` 已把它判为「多了不允许的档位」，留着整单必被打回。
    if (selectable.has(item.slot)) picked[item.slot] = item.itemId;
  }
  if (!form.name && tpl.name) form.name = `${tpl.name}（副本）`;
}

async function load(): Promise<void> {
  loadingDishes.value = true;
  try {
    const [opt, tpl] = await Promise.all([
      fetchItemOptions({}),
      fetchMealTemplates({ page: 1, pageSize: 100 }),
    ]);
    items.value = opt.list;
    // ⭐ 档位表与「本日精选」判据都取服务端下发的同一份（口径唯一，前端不硬编码）
    if (opt.slots?.length) slots.value = opt.slots;
    if (opt.composition?.rule) compositionRule.value = opt.composition.rule;
    templates.value = tpl.list;
  } catch (e) {
    ElMessage.error(e instanceof ApiError ? e.message : '商品 / 组合数据加载失败');
  } finally {
    loadingDishes.value = false;
  }
}

async function submit(): Promise<void> {
  if (!form.name.trim()) {
    ElMessage.warning('请填写组合名');
    return;
  }

  // 提交前自检 —— 服务端也会拦，但先说清缺哪一档，免得运营提交一次才看到提示。
  // 判据按 kind 分叉，与服务端一致：饭类四档全必填；快消只要求整单 ≥1 件。
  if (form.kind === 'meal') {
    const empty = selectableSlots.value.filter((s) => picked[s.value] === undefined);
    if (empty.length) {
      ElMessage.warning(
        `还差 ${empty.map((s) => s.label).join(' / ')} —— ${compositionRule.value}`,
      );
      return;
    }
  } else if (pickedCount.value === 0) {
    ElMessage.warning('快消套餐至少要选择 1 件商品');
    return;
  }

  submitting.value = true;
  try {
    const res = await createMealTemplate({
      name: form.name.trim(),
      // ⭐ 必须带 kind：服务端是 `const kind = dto.kind ?? 'meal'`，
      //    不传 ⇒ 快消套餐被落成饭类套餐（再被饭类构成校验打回），即「快消建不出来」。
      kind: form.kind,
      price: form.price,
      oneLiner: form.oneLiner || undefined,
      coverUrl: form.coverUrl || undefined,
      items: pickedEntries.value.map((e) => ({ itemId: e.itemId, slot: e.slot })),
    });
    ElMessage.success(`组合 #${res.id}「${res.name}」已保存`);
    await router.push('/meal/template');
  } catch (e) {
    ElMessage.error(e instanceof ApiError ? e.message : '保存失败');
  } finally {
    submitting.value = false;
  }
}

onMounted(() => {
  void load();
});
</script>

<style lang="scss" scoped>
.page-container__meta {
  margin: 0 0 $space-3;
  color: $c-text-weak;
  font-size: $fs-caption;
}

.card {
  margin-bottom: $space-4;
  border-color: $c-border;

  &--sticky {
    position: sticky;
    top: $space-3;
  }

  &__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  &__title {
    font-weight: 600;
  }

  &__alert {
    margin-bottom: $space-3;

    :deep(p) {
      margin: 0 0 4px;
      line-height: 1.7;

      &:last-child {
        margin-bottom: 0;
      }
    }
  }
}

.slot {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 0;

  &__label {
    display: flex;
    align-items: center;
    gap: 4px;
    width: 64px;
    flex: none;
  }

  &__name {
    font-weight: 600;
  }

  &__req {
    padding: 0 4px;
    border-radius: $radius-sm;
    background: rgba(201, 168, 118, 0.25);
    color: $c-text;
    font-size: $fs-caption;
  }

  /** 非必选档位的标记（快消套餐下四个档位都不是必填） */
  &__tag {
    padding: 0 4px;
    border: 1px solid $c-border;
    border-radius: $radius-sm;
    color: $c-text-weak;
    font-size: $fs-caption;
  }

  &__meta {
    width: 72px;
    flex: none;
    text-align: right;
  }

  &__cost {
    color: $c-warn-fg;
    font-weight: 600;
  }
}

.empty {
  padding: $space-3 0;
  text-align: center;
}

.tip {
  margin-left: $space-2;
  color: $c-text-weak;
  font-size: $fs-caption;
}

.side-note {
  margin: 0 0 $space-2;
  color: $c-text-weak;
  font-size: $fs-caption;
  line-height: 1.7;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: $space-2;
  margin-top: $space-4;
}

.muted {
  color: $c-text-weak;
}

.ok {
  color: $c-ok-fg;
  font-weight: 600;
}

.bad {
  color: $c-warn-fg;
  font-weight: 600;
}
</style>

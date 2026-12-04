import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SET_MEAL_COMPOSITION } from '@abox/shared-utils';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * 后台 · 套餐编排入参（《接口规范 v1.0》§6.1 D1–D7）
 *
 * 日期一律 `YYYY-MM-DD`（= 出餐日 T），语义与 U1 的 `mealDate` 完全一致 ——
 * 后台看到的「9 月 16 日」与用户端看到的「明日套餐」必须是同一天。
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_MSG = '日期需为 YYYY-MM-DD';

/** 单次矩阵查询的最大跨度（天）—— 防止「查一年」把 5 个楼群 × 365 天的网格一次吐出 */
export const MATRIX_MAX_DAYS = 31;

/** 单次批量复制的最大目标日期数 */
export const COPY_MAX_DATES = 14;

/** 「三菜 + 主食」共 4 档 + 余量，8 项已是宽松上限 */
export const TEMPLATE_MAX_ITEMS = 8;

/**
 * ⭐ **「三菜 + 主食」的机械判据** —— 真源 = `@abox/shared-utils` 的 `SET_MEAL_COMPOSITION`
 *
 * 业务口径（品牌物料与《里程碑计划》的同一句话）：**¥25.80/份 · 一饭四菜** ——
 * 品牌文案沿用「一饭四菜」的说法，但**代码口径自 2026-11-26 起是「三菜 + 主食」**：
 * 三个必选档位 = 主件 / 辅品 / 素品，各一份，不缺不重；
 * 主食（米饭）是**随附档位上的一件真实商品**（饭类必填、快消可选），
 * 与快消品套餐把饮品放同一档位走完全同一条链路。
 * `slot4`「附品」已废止 —— 服务端会把它判为「多了不允许的档位」。
 *
 * ⚠️ 为什么必须**机械强制**而不是只写文案：此前接口没有任何下界 ——
 *    一个只有 1–2 项的套餐也能建成、能上架，而用户端横幅照旧写「一饭四菜」。
 *    这正是项目里反复出现的形态：**同一条口径有两份表述，不被执行的那份必然会错**。
 *
 * ⚠️ 附注订正（2026-12-04）：种子里 1/2 号模板早已改成 `[1,2,3,5]`（三菜 + 主食），
 *    旧注释写的「7 个种子模板全部恰好是 `[1,2,3,4]`」已过期；e2e 的 `itemCount` 断言
 *    也早已不是照 4 断的。别拿旧数字当现状去改校验。
 */
export const SET_MEAL_REQUIRED_SLOTS: readonly number[] = SET_MEAL_COMPOSITION.requiredSlots;

/** 主食档位号：菜品套餐的米饭挂在这里，**允许出现**（作为商品项），与快消品套餐的饮品同一档 */
export const SET_MEAL_STAPLE_SLOT: number = SET_MEAL_COMPOSITION.stapleSlot;

/** 必须带主食的品类：饭类套餐缺主食就不成立（快消品套餐不强制，见共享常量注释） */
export const SET_MEAL_STAPLE_REQUIRED_KINDS: readonly string[] =
  SET_MEAL_COMPOSITION.stapleRequiredFor;

/** 构成判据的**单一人话表述**（错误提示与后台提示条共用，避免两处措辞漂移） */
export const SET_MEAL_COMPOSITION_RULE: string = SET_MEAL_COMPOSITION.rule;

/** D1 矩阵查询 */
export class MealMatrixQueryDto {
  @ApiPropertyOptional({ description: '起始出餐日 YYYY-MM-DD，缺省=今日', example: '2026-09-15' })
  @IsOptional()
  @Matches(DATE_RE, { message: DATE_MSG })
  startDate?: string;

  @ApiPropertyOptional({
    description: `结束出餐日 YYYY-MM-DD，缺省=起始日 + 6 天；跨度上限 ${MATRIX_MAX_DAYS} 天`,
    example: '2026-09-21',
  })
  @IsOptional()
  @Matches(DATE_RE, { message: DATE_MSG })
  endDate?: string;
}

/** D2 创建套餐分配 */
export class CreateAssignmentDto {
  @ApiProperty({ description: '出餐日 YYYY-MM-DD', example: '2026-09-16' })
  @Matches(DATE_RE, { message: DATE_MSG })
  mealDate!: string;

  @ApiProperty({ description: '楼群 ID（ab_building_group.id）', example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  buildingGroupId!: number;

  @ApiProperty({ description: '套餐模板 ID（ab_set_meal.id）', example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  setMealId!: number;

  @ApiPropertyOptional({ description: '集散中心 ID（ab_distribution_center.id）', example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  distributionCenterId?: number;
}

/** D3 编辑套餐分配（**改不了日期与楼群** —— 那是「另一条分配」，请删旧建新） */
export class UpdateAssignmentDto {
  @ApiPropertyOptional({ description: '换套餐模板', example: 2 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  setMealId?: number;

  @ApiPropertyOptional({ description: '换集散中心', example: 2 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  distributionCenterId?: number;
}

/** D4 上架 / 下架 */
export class PublishAssignmentDto {
  @ApiProperty({ description: 'publish 上架（用户端可下单）/ unpublish 下架', example: 'publish' })
  @IsIn(['publish', 'unpublish'], { message: "action 需为 'publish' 或 'unpublish'" })
  action!: 'publish' | 'unpublish';
}

/** D5 批量复制（某日出餐安排 → 若干目标日期） */
export class CopyAssignmentsDto {
  @ApiProperty({ description: '源出餐日 YYYY-MM-DD', example: '2026-09-16' })
  @Matches(DATE_RE, { message: DATE_MSG })
  fromDate!: string;

  @ApiProperty({
    description: `目标出餐日列表（1–${COPY_MAX_DATES} 个），已存在分配的日期会被跳过而非覆盖`,
    example: ['2026-09-17', '2026-09-18'],
    type: [String],
  })
  @IsArray()
  @ArrayNotEmpty({ message: 'targetDates 不能为空' })
  @ArrayMaxSize(COPY_MAX_DATES, { message: `一次最多复制到 ${COPY_MAX_DATES} 天` })
  @Matches(DATE_RE, { each: true, message: `targetDates 每项需为 YYYY-MM-DD` })
  targetDates!: string[];

  @ApiPropertyOptional({
    description: '限定复制的楼群（缺省=源日的全部楼群）',
    example: [1, 2],
    type: [Number],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  buildingGroupIds?: number[];
}

/** D6 套餐模板库查询 */
export class SetMealTemplateQueryDto {
  @ApiPropertyOptional({ description: '按套餐名模糊匹配' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  keyword?: string;

  @ApiPropertyOptional({ description: '状态：1 启用 / 0 停用' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn([0, 1])
  status?: number;

  @ApiPropertyOptional({ description: '按套餐类型筛选：meal 饭类 / fmcg 快消品' })
  @IsOptional()
  @IsIn(['meal', 'fmcg'], { message: "kind 需为 'meal' 或 'fmcg'" })
  kind?: 'meal' | 'fmcg';

  @ApiPropertyOptional({ description: '页码，默认 1' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ description: '每页条数，默认 20，上限 100' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}

/** D7 模板商品项（档位 1 主件 / 2 辅品 / 3 素品 / 4 附品〔已废止〕/ 5 随附） */
export class SetMealItemInputDto {
  @ApiProperty({ description: '商品 ID（ab_item.id）', example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  itemId!: number;

  @ApiProperty({
    description:
      '档位：1 主件 / 2 辅品 / 3 素品 / 4 附品（已废止，饭类会被拒）/ 5 随附（主食 / 饮品）',
    example: 1,
  })
  @Type(() => Number)
  @IsInt()
  @IsIn([1, 2, 3, 4, 5], { message: 'slot 需为 1–5' })
  slot!: number;
}

/**
 * D7 存为模板
 *
 * ⚠️ **入参不含 `supplierId` / `costPrice`**：供应商由商品自身反查
 *    （`ab_item.supplier_id`），成本价由商品供价求和 —— 让运营手填这两个字段，
 *    迟早会填出「套餐记着 A 家的菜、却算着 B 家的钱」，结算时才发现对不上。
 */
export class CreateSetMealTemplateDto {
  @ApiProperty({ description: '套餐名', example: '红烧肉套餐' })
  @IsString()
  @IsNotEmpty({ message: '套餐名不能为空' })
  @MaxLength(64)
  name!: string;

  @ApiPropertyOptional({
    description: '售价（元）；缺省取系统配置的售价（C1 默认 ¥25.80）',
    example: 25.8,
  })
  @IsOptional()
  @Type(() => Number)
  @Min(0.01)
  @Max(9999)
  price?: number;

  @ApiPropertyOptional({ description: '一句话介绍', example: '招牌红烧肉 · 本日精选' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  oneLiner?: string;

  @ApiPropertyOptional({ description: '详情描述' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  description?: string;

  @ApiPropertyOptional({ description: '封面图 URL' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  coverUrl?: string;

  /**
   * 套餐类型（去餐化 · 2026-10-15）
   * - `meal`：饭类套餐（默认，强制「三菜 + 主食」，主食挂随附档的真实商品）
   * - `fmcg`：快消品套餐（泡面 / 零食 / 饮品组合，不供米饭、不校验构成）
   *
   * ⚠️ 不传 = `meal`（服务端 `dto.kind ?? 'meal'`）—— 后台新建快消品套餐若不传 kind，
   *    会被当成饭类套餐校验构成而打回，故前端必须显式传。
   */
  @ApiPropertyOptional({
    description: '套餐类型：meal 饭类 / fmcg 快消品（默认 meal）',
    example: 'meal',
  })
  @IsOptional()
  @IsIn(['meal', 'fmcg'], { message: "kind 需为 'meal' 或 'fmcg'" })
  kind?: 'meal' | 'fmcg';

  @ApiPropertyOptional({
    description: `商品项（1–${TEMPLATE_MAX_ITEMS} 项）；用 sourceSetMealId 另存时可不传`,
    type: [SetMealItemInputDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(TEMPLATE_MAX_ITEMS, { message: `最多 ${TEMPLATE_MAX_ITEMS} 项` })
  @ValidateNested({ each: true })
  @Type(() => SetMealItemInputDto)
  items?: SetMealItemInputDto[];

  @ApiPropertyOptional({ description: '以此为蓝本另存（复制其商品明细），与 items 二选一' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  sourceSetMealId?: number;
}

/**
 * #A 供给侧 AI 建模板 · 生成草稿入参
 *
 * 只收「提案原文 + 模板类型」，候选菜品集由服务端实时拉取（避免前端传 itemId 被篡改）。
 * 真正的 itemId 校验发生在脚本 `gen-meal-template.mjs` 与确认时的 `revalidateMealTemplateDraft` 两道闸。
 */
export class GenerateTemplateDraftDto {
  @ApiPropertyOptional({
    description: '选品提案原文 / 业务目标（自由文本）；缺省则由 AI 基于现有菜品库即兴发挥',
    example: '本周主推红烧牛肉与宫保鸡丁，配清爽素菜与例汤',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  proposalText?: string;

  @ApiPropertyOptional({
    description: '模板类型：meal 饭类 / fmcg 快消品（默认 meal）',
    example: 'meal',
  })
  @IsOptional()
  @IsIn(['meal', 'fmcg'], { message: "kind 需为 'meal' 或 'fmcg'" })
  kind?: 'meal' | 'fmcg';
}

/**
 * D7b 编辑套餐模板（M5-15 新增）
 *
 * ## 为什么必须有
 * 此前模板库**只增不改**：建错的模板（菜选错、名字打错、想下架）无法修正，
 * 唯一出路是「再建一条新的」—— 模板库因此只涨不消，`usedCount` 也只增不减，
 * 运营面对一堆几乎同名的套餐无从选择。
 *
 * ## 字段分三类，可变性不同（服务端分别把关）
 * | 类别 | 字段 | 约束 |
 * |---|---|---|
 * | 展示 | `name` / `oneLiner` / `description` / `coverUrl` | 随时可改 |
 * | 状态 | `status` | 随时可改（下架只是从编排页选择器里消失） |
 * | **构成 / 售价** | `items` / `price` | **已被未取消的分配引用时冻结** → `30019` |
 *
 * 冻结的理由见 `MEAL_TEMPLATE_IN_USE` 的注释：那时它已经是「某天某个楼群卖的那份饭」，
 * 改构成会让供应商按**旧构成**推出来的备料量与菜单对不上。
 *
 * ⚠️ 字段语义：**不传 = 不改**；传 `null` = **清空**（仅限可空字段 `oneLiner` /
 *    `description` / `coverUrl`）。`@IsOptional()` 在 class-validator 里对 `null` 直接
 *    跳过校验，故服务端用 `did` 判断（`!== undefined`）而不是 `!== null`。
 */
export class UpdateSetMealTemplateDto {
  @ApiPropertyOptional({ description: '套餐名' })
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: '套餐名不能为空' })
  @MaxLength(64)
  name?: string;

  @ApiPropertyOptional({ description: '售价（元）· 已排期时不可改' })
  @IsOptional()
  @Type(() => Number)
  @Min(0.01)
  @Max(9999)
  price?: number;

  @ApiPropertyOptional({ description: '一句话介绍 · 传 null 清空' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  oneLiner?: string | null;

  @ApiPropertyOptional({ description: '详情描述 · 传 null 清空' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  description?: string | null;

  @ApiPropertyOptional({ description: '封面图 URL · 传 null 清空' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  coverUrl?: string | null;

  @ApiPropertyOptional({ description: '状态：1 启用 / 0 停用（下架即从编排页选择器消失）' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn([0, 1])
  status?: number;

  /**
   * 套餐类型（去餐化 · 2026-10-15）· 展示 / 行为标记，不受「已排期冻结」限制，随时可改
   */
  @ApiPropertyOptional({ description: '套餐类型：meal 饭类 / fmcg 快消品', example: 'meal' })
  @IsOptional()
  @IsIn(['meal', 'fmcg'], { message: "kind 需为 'meal' 或 'fmcg'" })
  kind?: 'meal' | 'fmcg';

  @ApiPropertyOptional({
    description:
      '商品项 —— **整组替换**（不是增量）。饭类须满足「三菜 + 主食」：' +
      SET_MEAL_COMPOSITION_RULE +
      '；已排期时不可改。',
    type: [SetMealItemInputDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(TEMPLATE_MAX_ITEMS, { message: `最多 ${TEMPLATE_MAX_ITEMS} 项` })
  @ValidateNested({ each: true })
  @Type(() => SetMealItemInputDto)
  items?: SetMealItemInputDto[];
}

/**
 * 商品选择器查询（D7 编排页的候选商品）
 *
 * 只做**只读挑选**：商品的管理属供应商模块（D23–D32）。
 */
export class ItemOptionQueryDto {
  @ApiPropertyOptional({ description: '按商品名模糊匹配' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  keyword?: string;
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import {
  INCIDENT_NOTE_MAX,
  INCIDENT_PHOTOS_MAX,
  INCIDENT_QUANTITY_MAX,
  INCIDENT_STATUSES,
  INCIDENT_TYPES,
} from '../../../common/constants/delivery-incident';

/**
 * 上报一条交付异常（员工端 `POST /staff/deliveries/:id/incidents`）
 *
 * ## ⚠️ 照片地址的形态校验**不在 DTO 装饰器里**
 *
 * 与 `DeliveryProofCreateDto` 同一理由：真正要挡的是 `javascript:` / `data:` /
 * 中间夹杂的换行，装饰器表达不清。DTO 只做「是字符串数组」这一层，
 * 形态判定交给 `normalizeIncidentPhotos()`（它有单测，且与凭证共用 `checkProofUrl`）。
 *
 * ## 为什么 `photos` 允许为空数组
 *
 * 现场可能顾不过来拍（先把货补上、先把破损的换掉）。**拦住上报的结果是
 * 这件事根本没被记下来**，比缺一张图糟得多。运营照样能看到「B 座少送 3 份」。
 *
 * ## `quantity` 是 `@Min(1)` 而不是 `@Min(0)`
 *
 * 「少送 0 份」不是一条异常。留空（`absent` 收货人不在之类）用不传表达 ——
 * **可空 ≠ 0**：0 会让「少了几份」的汇总算出一个假的精确值。
 */
export class DeliveryIncidentCreateDto {
  @ApiProperty({ description: '异常类型', enum: [...INCIDENT_TYPES] })
  @IsIn([...INCIDENT_TYPES], { message: '异常类型不合法' })
  type!: string;

  @ApiPropertyOptional({ description: '涉及份数（不适用时留空，不要填 0）' })
  @IsOptional()
  @IsInt({ message: '份数必须是整数' })
  @Min(1, { message: '份数至少为 1（不适用就留空）' })
  @Max(INCIDENT_QUANTITY_MAX, { message: `份数不能超过 ${INCIDENT_QUANTITY_MAX}` })
  quantity?: number;

  @ApiPropertyOptional({ description: '现场说明（如「一楼前台只收到 20 份」）' })
  @IsOptional()
  @IsString({ message: '说明必须是字符串' })
  @MaxLength(INCIDENT_NOTE_MAX, { message: `说明最多 ${INCIDENT_NOTE_MAX} 字` })
  note?: string;

  @ApiPropertyOptional({
    description: `现场照片地址（0~${INCIDENT_PHOTOS_MAX} 张，先调上传端点拿到 url）`,
    type: [String],
  })
  @IsOptional()
  @IsArray({ message: '照片必须是数组' })
  @ArrayMaxSize(INCIDENT_PHOTOS_MAX, { message: `最多 ${INCIDENT_PHOTOS_MAX} 张照片` })
  @IsString({ each: true, message: '照片地址必须是字符串' })
  photos?: string[];
}

/**
 * 处理一条异常（后台 `PATCH /admin/incidents/:id`）
 *
 * 允许**重复处理**：这条记录承载的是「当前结论」，不是流水。
 * 需要流水时看操作日志（该端点挂了 `@OperationLog`，before/after 都在里面）。
 */
export class DeliveryIncidentHandleDto {
  @ApiProperty({ description: '处理状态', enum: [...INCIDENT_STATUSES] })
  @IsIn([...INCIDENT_STATUSES], { message: '处理状态不合法' })
  status!: string;

  @ApiPropertyOptional({ description: '处理说明（补送 / 退款 / 无需处理…）' })
  @IsOptional()
  @IsString({ message: '处理说明必须是字符串' })
  @MaxLength(INCIDENT_NOTE_MAX, { message: `处理说明最多 ${INCIDENT_NOTE_MAX} 字` })
  handleNote?: string;
}

/** 后台异常列表查询（`GET /admin/incidents`） */
export class DeliveryIncidentListQueryDto {
  @ApiPropertyOptional({ description: '出餐日 YYYY-MM-DD（缺省 = 最近有异常的那一天）' })
  @IsOptional()
  @IsString({ message: 'date 必须是字符串' })
  date?: string;

  @ApiPropertyOptional({ description: '状态筛选', enum: [...INCIDENT_STATUSES] })
  @IsOptional()
  @IsString({ message: 'status 必须是字符串' })
  status?: string;

  @ApiPropertyOptional({ description: '楼群 id' })
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'buildingGroupId 必须是整数' })
  buildingGroupId?: number;
}

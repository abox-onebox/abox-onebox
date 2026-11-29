import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, Min } from 'class-validator';

/**
 * 用户端 · 选择 / 更换跟随团长 DTO（`PUT /me/leader`）
 *
 * ## 为什么单独一支接口，而不是塞进 `PUT /me/building`
 *
 * 两件事的**校验前提不同**：绑楼只需要楼存在且营业中；绑团长还要判
 * 「这个团长是否服务我所在的楼」「是不是我自己」。塞在一起会让 `bindBuilding`
 * 被迫知道团长口径，也就是又造一份判据。
 *
 * ## ⚠️ 语义是「设置」，不是「切换」（幂等）
 *
 * 重复提交同一位团长返回 `changed=false`，不写库、也不是错误 ——
 * 与 `PUT /me/building` 同一形态，不需要 `Idempotency-Key`。
 */
export class BindLeaderDto {
  @ApiProperty({
    description: '团长 id（取自 `GET /home/daily` 的 `leaders[].id`，即本楼在职团长）',
  })
  @Type(() => Number)
  @IsInt({ message: '团长 id 需为整数' })
  @Min(1)
  leaderId!: number;
}

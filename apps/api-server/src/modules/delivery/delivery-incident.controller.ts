import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentAdmin, Roles } from '../../common/decorators/auth.decorator';
import { OperationLog } from '../../common/decorators/operation-log.decorator';
import { AdminGuard } from '../../common/guards/admin.guard';
import {
  DeliveryIncidentHandleDto,
  DeliveryIncidentListQueryDto,
} from './dto/delivery-incident.dto';
import { DeliveryIncidentService } from './delivery-incident.service';

/**
 * 后台 · 交付异常（`/admin/incidents`）
 *
 * ## 为什么不是挂在 `/admin/deliveries` 下面
 *
 * 异常的**主键是自己的 id**，不是「某张配送单的第 N 条」：运营处理的是
 * 「这条异常处理掉了没有」，而不是「打开某张配送单再找异常」。
 * 挂在配送单下会让「跨楼群看今天所有异常」变成 N 次请求。
 *
 * ## 与员工端的权限差异
 *
 * · 员工（`/staff/deliveries/:id/incidents`）：只能**上报**与**看自己这张单的**；
 * · 运营（这里）：能**看全部**、能**标记已处理**。
 * 员工端没有 `PATCH` —— 「已处理」是运营的判断，员工说「我补送了」不等于结案。
 */
@ApiTags('后台·交付异常')
@ApiBearerAuth()
@Controller('admin/incidents')
@UseGuards(AdminGuard)
@Roles('super_admin', 'admin', 'operator')
export class DeliveryIncidentController {
  constructor(private readonly incidents: DeliveryIncidentService) {}

  @Get()
  @ApiOperation({
    summary: '交付异常列表',
    description:
      '默认落在**最近有异常的那一天**（不是今天）：今天可能一条都没有，' +
      '而昨天那批还没处理完 —— 默认落在「有东西可看」的那天比显示「今天没有异常」有用。\n\n' +
      '出参 `summary.byType` 按类型聚合（少送 / 破损 / 送错 / 收货人不在 / 其它），' +
      '`summary.openCount` 是待处理条数。\n\n' +
      '⚠️ 异常与送达凭证**分开计数**：上报异常不会让「今天还缺几个楼群凭证」变少。',
  })
  list(@Query() q: DeliveryIncidentListQueryDto) {
    return this.incidents.list(q);
  }

  @Patch(':id')
  @OperationLog({ module: 'delivery', action: '处理交付异常', targetParam: 'id' })
  @ApiOperation({
    summary: '处理 / 回退一条异常',
    description:
      '`status=handled` 记录处理人 / 时刻 / 说明；`status=open` 是**退回**（手滑纠错），' +
      '同时清掉处理痕迹 —— 留下会让「已被处理」与「其实还没处理」同写在一行上。\n\n' +
      '允许重复处理：这条记录承载的是**当前结论**（说明写错要能改），不是流水；' +
      '历史在操作日志里（本端点挂了 `@OperationLog`，before/after 都在）。\n\n' +
      '⚠️ 异常**不改**配送单状态与份数：少送 3 份仍然是「送到了」。' +
      '要改份数回配送页「修正」（那里要求写原因）。',
  })
  handle(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DeliveryIncidentHandleDto,
    @CurrentAdmin('sub') operatorId: number,
  ) {
    return this.incidents.handle(id, dto, operatorId);
  }
}

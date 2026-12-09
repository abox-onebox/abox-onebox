import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentAdmin, Roles } from '../../common/decorators/auth.decorator';
import { Idempotent } from '../../common/decorators/idempotent.decorator';
import { OperationLog } from '../../common/decorators/operation-log.decorator';
import { AdminGuard } from '../../common/guards/admin.guard';
import { IdempotentInterceptor } from '../../common/interceptors/idempotent.interceptor';
import { DeliveryIncidentService } from '../delivery/delivery-incident.service';
import { DeliveryIncidentCreateDto } from '../delivery/dto/delivery-incident.dto';
import { DeliveryCompleteDto, DeliveryListQueryDto } from '../delivery/dto/delivery.dto';
import { DeliveryService } from '../delivery/delivery.service';

/**
 * 现场员工端 · 今日交付（`/staff/deliveries`）
 *
 * ## 为什么不复用 `/admin/deliveries`
 *
 * 后台的 `DeliveryController` 是 class 级 `@Roles('super_admin','admin','operator')`。
 * 要把员工放进去只有两条路，都不可接受：
 *   ① 在 class 级加 `staff` —— 员工令牌随即能调该控制器的**全部**端点
 *      （改份数 / 录司机 / 上传凭证 / 推进任意跳），菜单藏起来也拦不住 curl；
 *   ② 逐端点加 —— 靠人记得，今后任何人在 class 级放宽一次就静默越权。
 * 独立命名空间靠**结构**保证最小权限：这个文件里有什么，员工就能做什么。
 *
 * ## 端点清单（这个文件里的每一行 = 员工能做的每一件事）
 *
 * · `GET  /staff/deliveries`            看今天有几张单、各几份 —— 唯一入口，无替代；
 * · `GET  /staff/deliveries/:id/orders` 点开一张卡看「给谁、几份、哪个工位」—— 现场按工位分发；
 * · `GET  /staff/deliveries/:id/incidents` 这张单已报的异常 —— 报完要能看见「还在」；
 * · `POST /staff/deliveries/:id/incidents` 上报一条异常（含照片）—— 现场唯一不可替代的记录动作；
 * · `POST /staff/deliveries/:id/prepared` 登记已备货（`cut_off → cooked`）—— 发车前；
 * · `POST /staff/deliveries/:id/complete` 货已到楼（逐跳推到 `arrived`）—— 到场即宣告。
 *
 * 改份数 / 录司机 / 车牌带语义判断（改数要写原因、连点会跳级），留在桌面端。
 * 以后要加能力（司机录入 / 拍照存档）都往这里加**新端点**，
 * 前端 `STAFF_NAV` 同步加菜单项即可 —— 不影响后台那条线，也不触发小程序提审。
 *
 * ## 权限闸门
 *
 * · `JwtAuthGuard`：`/staff/*` 已在 `ADMIN_SCOPE` 内 ⇒ 只收 `typ='admin'` 的令牌
 *   （漏加会表现为「登录成功但每个接口 401」，见该守卫注释）；
 * · `AdminGuard` + `@Roles('staff')`：只有 `ab_admin_user.role='staff'` 能过；
 * · 菜单侧 `STAFF_MENU_KEYS` 只含 `/staff/delivery`，后台那 50 项对他不可见。
 *
 * ⚠️ **不要把 `staff` 加进 `admin-role.ts` 的 `ADMIN_MENU_KEYS`** —— 那会让
 *    super_admin / admin 的侧栏里多出一套员工端入口，与 `/order/delivery` 重复。
 */
@ApiTags('员工端·交付')
@ApiBearerAuth()
@Controller('staff/deliveries')
@UseGuards(AdminGuard)
@Roles('staff')
export class StaffDeliveryController {
  constructor(
    private readonly delivery: DeliveryService,
    private readonly incidents: DeliveryIncidentService,
  ) {}

  @Get()
  @ApiOperation({
    summary: '今日交付列表（员工端）',
    description:
      '与后台 D61 同一个服务方法（`listByDate`），故份数差异、`hasManualInput`、`version` 口径一致 —— ' +
      '不另写一份查询，避免两套取数逻辑漂移。\n\n' +
      '出参里员工端只用得到：楼群名、状态、份数、预计送达、`version`。' +
      '后台那些统计字段（差异成因、备注）前端可选择不渲染，但**不裁剪出参** —— ' +
      '裁剪会让「员工看到的份数」与「后台看到的份数」变成两份表述。',
  })
  list(@Query() q: DeliveryListQueryDto) {
    return this.delivery.listByDate(q);
  }

  @Get(':id/orders')
  @ApiOperation({
    summary: '楼群订单明细（员工端 · 点开一张卡看「给谁、几份、在哪个工位」）',
    description:
      '入参**只收配送单 id**：日期与楼群由服务端从这张单里读出来，前端传不了 —— ' +
      '否则会出现「A 楼的单配了 B 楼的日期」，查得到、不报错、份数还差不多。\n\n' +
      '⭐ 份数口径与列表卡片的 `orderQuantity` **同源**（`aggregateOrderQuantity` 的同一 `WHERE`），' +
      '`totalQuantity` 应恒等于卡片份数。**改一处必须同时看另一处**，' +
      '不一致的形态是「卡片说 23 份、点开数一遍 21 份」，此后每个数字都会被人工重数一遍。\n\n' +
      '⛔ 不出参手机号 / 金额 / 订单备注 / 盲盒内容 —— 见 `DeliveryOrderItem` 的注释。\n\n' +
      '⚠️ 排序是工位**文本序**（空工位沉底），便于把同一工位的一次发完；' +
      '它不是真实楼层路线，`workstation` 现在是自由文本，没有楼/层/房三列。',
  })
  orders(@Param('id', ParseIntPipe) id: number) {
    return this.delivery.listOrdersOfRecord(id);
  }

  @Get(':id/buildings')
  @ApiOperation({
    summary: '楼级送达明细（员工端 · 一张卡展开成「哪几栋、各几份、送到没有」）',
    description:
      '配送单的粒度是「交付日 × 楼群」，而一个楼群可含**多栋楼**（线上「国贸三期组」= A/B/C/D）。' +
      '本端点把这张单拆成楼级行，前端据此渲染「A 座 12 份 · 已到 10:12 / B 座 8 份 · 在途」。\n\n' +
      '⛔ 只返回**今天真有订单的楼**：楼群里的空楼（无人下单 / 已停用）不列出 —— ' +
      '列一排「0 份」的按钮，员工不知道该不该点，也点不动（服务端按 0 份直接 noop）。\n\n' +
      '`arrived` 是**送达事实的唯一真源**（`ab_delivery_building_arrival`），' +
      '不是从配送单状态推的：部分送达时配送单仍是「配送中」，但已到的楼在这里是 `true`。',
  })
  buildingsOfRecord(@Param('id', ParseIntPipe) id: number) {
    return this.delivery.listBuildingsOfRecord(id);
  }

  @Post(':id/complete')
  @UseInterceptors(IdempotentInterceptor)
  @Idempotent({ scope: 'staff-delivery-complete', required: false })
  @OperationLog({ module: 'delivery', action: '员工端一键完成配送', targetParam: 'id' })
  @ApiOperation({
    summary: '货已到楼（员工端一键完成）',
    description:
      '**两种形态，由 `buildingId` 决定**：\n' +
      '· 省略 `buildingId` ⇒ **整群一次送达**（旧行为，后台「一键完成」仍是这个形态）；\n' +
      '· 传 `buildingId` ⇒ **只把这栋楼**记为到达：先把配送单推到 `en_route`（发车是整群事实 —— ' +
      '货在车上，所有楼的单都该是「配送中」），再把**该楼**的订单推到 `delivered`，' +
      '最后判断「全部有单的楼是否都到齐」：到齐才收口为 `arrived`，否则保持「配送中」并回 `recordClosed=false`。\n\n' +
      '⛔ 楼必须属于本单所在楼群（否则 30032）；该楼今天没有订单时回 `noop=true` 并说明 —— ' +
      '「这栋没人下单」是正常结果，不是错误。\n\n' +
      '⭐ 合并的是**点击**，不是**状态迁移**：每跳各写操作日志、各联动订单。\n\n' +
      '⭐ 订单仍停在「已截单」时按送达事实补记「已备货」（`source: delivery_complete`），' +
      '否则 T9 条件更新全部落空 ⇒ 一单不动且不报错。\n\n' +
      '幂等：已是「已送达」返回 `noop=true`，不改库不写日志（员工连点两下不会产生两条记录）。' +
      '操作人取自 `@CurrentAdmin` 的 `sub` —— 日志里能看出**是谁**点的，' +
      '这是出餐确认/供应商对账将来要用的追责锚点。',
  })
  complete(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DeliveryCompleteDto,
    @CurrentAdmin('sub') operatorId: number,
  ) {
    return this.delivery.completeAll(id, dto, operatorId);
  }

  // ------------------------------------------------- 已备货，可发车

  @Post(':id/prepared')
  @UseInterceptors(IdempotentInterceptor)
  @Idempotent({ scope: 'staff-delivery-prepared', required: false })
  @OperationLog({ module: 'delivery', action: '员工端登记已备货', targetParam: 'id' })
  @ApiOperation({
    summary: '已备货，可发车（发车前登记 · 员工端）',
    description:
      '同一条履约链的上一跳：把该楼群当日仍停在「已截单」的订单推成「已备货」（`cut_off → cooked`），' +
      '逐单写操作日志（`source: staff_prepared`，操作人 = 当前令牌 `sub`）。\n\n' +
      '⛔ **不写供应商日表**（`ab_supplier_item_daily` / `..._center_daily`）。那两张表里的' +
      '`actual_quantity` 是**供应商应付的计算依据**（`finance/supplier-share.service` 直接读），' +
      '员工在现场不掌握「申报几份、短送几份」，替他填一个数就是改货款。\n' +
      '⇒ 员工的确认是履约事实，供应商的确认是计费声明，两个写入口刻意分开。\n\n' +
      '⭐ **可选动作，且点了不会让「货已到楼」失效**：已到楼时后端自己会按到楼事实补记' +
      '（`delivery_complete`）。先点这个、再点「货已到楼」，后者 `cookedBackfilled = 0` —— 幂等。\n\n' +
      '出参 `preparedCount` 是本次真正推进的单数；`breakdown` 给出当日该楼群的订单状态分布，' +
      '用来区分「已经备过了」（正常）与「这天该楼群没有订单」（异常）—— 两者都是 0 单，' +
      '但一句「没什么可做的」会把它们混成一件事。',
  })
  prepared(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DeliveryCompleteDto,
    @CurrentAdmin('sub') operatorId: number,
  ) {
    return this.delivery.confirmPrepared(id, dto, operatorId);
  }

  // ------------------------------------------------- 异常上报

  @Get(':id/incidents')
  @ApiOperation({
    summary: '这张配送单已上报的异常（员工端回显）',
    description:
      '最新的在上。只收配送单 id：日期与楼群由服务端从这张单读出来。\n\n' +
      '⚠️ 不校验配送单是否存在 —— 直接拿 id 查，不存在的单自然返回空数组：' +
      '这里不需要区分「单不存在」与「单存在但没异常」，两种都表示「没有要处理的事」。\n\n' +
      '⛔ 异常**不是**送达凭证：上报异常不会让「今天还缺几个楼群凭证」变少，' +
      '两张表刻意分开（见 `DeliveryIncident` 类注释）。',
  })
  listIncidents(@Param('id', ParseIntPipe) id: number, @CurrentAdmin('sub') operatorId: number) {
    return this.incidents.listOfRecord(id, operatorId);
  }

  @Post(':id/incidents')
  @UseInterceptors(IdempotentInterceptor)
  @Idempotent({ scope: 'staff-delivery-incident', required: false })
  @OperationLog({ module: 'delivery', action: '员工端上报交付异常', targetParam: 'id' })
  @ApiOperation({
    summary: '上报一条交付异常（少送 / 破损 / 送错 / 收货人不在）',
    description:
      '写 `ab_delivery_incident`，**不改**配送单状态与份数：少送 3 份仍然是「送到了」，' +
      '只是这批货不完整。改份数是后台「修正」的职责（要写原因）。\n\n' +
      '照片可选（0~3 张）：现场可能顾不过来先补货 —— 拦住上报的结果是这件事根本没被记下来。' +
      '照片 url 先走 `POST /staff/uploads` 拿到，形态由 `normalizeIncidentPhotos()` 校验' +
      '（与凭证共用同一段判据：非空 / ≤512 / 只放站内 `/static/` 与 http(s)）。\n\n' +
      '⭐ 同一配送单**允许报多条**（先少 3 份、半小时后又发现 2 份破损）：两条都是真的，' +
      '合并会让后一条覆盖或稀释前一条。\n\n' +
      '日期与楼群从配送单读，且 `meal_date` 走 `toBizDateStr()` —— mysql2 读 DATE 列是 ' +
      '**Date 对象**，直绑跨零点会写到隔壁那天且不报错。',
  })
  reportIncident(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DeliveryIncidentCreateDto,
    @CurrentAdmin('sub') operatorId: number,
  ) {
    return this.incidents.report(id, dto, operatorId);
  }
}

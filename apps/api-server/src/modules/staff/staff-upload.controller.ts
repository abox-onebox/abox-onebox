import {
  Controller,
  HttpCode,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';

import { Roles } from '../../common/decorators/auth.decorator';
import { AdminGuard } from '../../common/guards/admin.guard';
import { MediaService, UploadedImageShape } from '../media/media.service';

/**
 * 员工端 · 图片上传（`POST /staff/uploads`）
 *
 * ## 为什么不是「给 `/admin/uploads` 的 `@Roles` 加上 staff」
 *
 * 那个端点是**通用上传**：商品图、证照、供应商门店实拍都能传。员工端只需要
 * 传「异常现场照」，把它放进同一个 `@Roles` 里，等于顺手把「能传任何图」
 * 给了每一个现场账号 —— 菜单藏起来也拦不住 curl（同 `StaffDeliveryController`
 * 头注释的同一套理由）。
 *
 * ## 判据只有一份
 *
 * 与后台共用 `MediaService.uploadImage()`：图片格式由**字节**判定
 * （不用客户端声明的 `mimetype` / 扩展名），判不出就拒绝。
 *
 * ## 上限 10MB
 *
 * 手机直出的照片常在 2~5MB；10MB 足够且不至于让现场用 4G 传一分钟。
 * ⚠️ 前端上传前还应压缩（`admin-web` 侧未做，见使用处注释）——
 *    这里只做**服务端兜底**，不是「传多大都行」的承诺。
 */
@ApiTags('员工端·媒体上传')
@ApiBearerAuth()
@Controller('staff/uploads')
@UseGuards(AdminGuard)
@Roles('staff')
export class StaffUploadController {
  constructor(private readonly media: MediaService) {}

  @Post()
  @HttpCode(201)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }))
  @ApiOperation({
    summary: '员工端 · 上传现场照片',
    description:
      '单文件，表单字段名 `file`，上限 10MB。返回 `{ url }`，用于异常上报的 `photos` 字段。\n\n' +
      '⛔ 与 `POST /admin/uploads` 是**两条独立路由、两套权限**：员工令牌调不了后台那条，' +
      '但两者共用同一段字节级图片判定。\n\n' +
      '⚠️ 只收 PNG / JPEG / WebP / GIF；判不出格式一律拒绝，不按扩展名猜。',
  })
  upload(@UploadedFile() file?: UploadedImageShape) {
    return this.media.uploadImage(file);
  }
}

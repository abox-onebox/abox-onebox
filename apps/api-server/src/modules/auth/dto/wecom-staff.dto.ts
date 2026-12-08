import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * 员工端企微免登入参（2026-12-08）
 *
 * `code` 由企微网页授权跳转带回，**一次性、约 5 分钟过期**。
 * 端上不缓存它，拿到就立刻换令牌 —— 缓存后在回调页刷新一次就会失败。
 */
export class WecomLoginDto {
  @ApiProperty({ description: '企微网页授权回调带回的 code（一次性）' })
  @IsString()
  @IsNotEmpty({ message: '缺少企微授权码' })
  @MaxLength(256)
  code!: string;
}

/**
 * 首次绑定入参（账号密码**只出现这一次**）
 *
 * `bindTicket` 是上一跳 `/auth/wecom/login` 在「未绑定」时签发的**签名票据**，
 * 里面装着服务端已核实的企微 UserId。**不接受前端直接传 UserId** ——
 * 那等于让任何拿到链接的人填别人的工号登进别人账号。
 */
export class WecomBindDto {
  @ApiProperty({ description: '/auth/wecom/login 返回的 bindTicket（10 分钟内有效）' })
  @IsString()
  @IsNotEmpty({ message: '绑定凭据已失效，请回到工作台重新打开应用' })
  @MaxLength(1024)
  bindTicket!: string;

  @ApiProperty({ description: '后台账号登录名（管理员发放）', example: 'kechangxue' })
  @IsString()
  @IsNotEmpty({ message: '账号不能为空' })
  @MaxLength(64)
  username!: string;

  @ApiProperty({ description: '账号密码', example: 'Abc12345' })
  @IsString()
  @IsNotEmpty({ message: '密码不能为空' })
  @MinLength(6, { message: '密码至少 6 位' })
  @MaxLength(128)
  password!: string;
}

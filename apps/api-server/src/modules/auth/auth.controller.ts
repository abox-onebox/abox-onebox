import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentUser, JwtPayload, Public } from '../../common/decorators/auth.decorator';
import { AuthService } from './auth.service';
import { AdminLoginDto, RefreshTokenDto } from './dto/admin-login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { LoginDto } from './dto/login.dto';
import { WecomBindDto, WecomLoginDto } from './dto/wecom-staff.dto';

/** 鉴权模块 · A1–A5，见《接口规范 v1.0》§二 */
@ApiTags('认证')
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  // ---------------------------------------------------------------- 小程序侧

  @Public()
  @Post('login')
  @ApiOperation({
    summary: 'A1 微信登录',
    description:
      'PROVIDER_MODE=mock 时可用 code=`dev:1001` 指定固定身份反复登录同一账号；real 模式传 wx.login() 的真实 code',
  })
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto);
  }

  @Get('me')
  @ApiOperation({ summary: '当前登录用户资料（含团长身份）—— 小程序端便捷别名' })
  me(@CurrentUser() user: JwtPayload) {
    return this.authService.profile(user.sub);
  }

  // ---------------------------------------------------------------- 员工端 · 企微免登

  @Public()
  @Get('wecom/authorize-url')
  @ApiOperation({
    summary: 'E0 企微网页授权地址（员工端入口的第一跳）',
    description:
      '返回 open.weixin.qq.com 的静默授权地址（snsapi_base）。redirect_uri 只取服务端配置 ' +
      'WECOM_STAFF_REDIRECT_URI —— 不接受调用方传入，避免变成开放重定向。',
  })
  wecomAuthorizeUrl(@Query('state') state?: string) {
    return this.authService.wecomAuthorizeUrl(state ?? '');
  }

  @Public()
  @Post('wecom/login')
  @ApiOperation({
    summary: 'E1 企微免登：code → 员工令牌（未绑定时返回 bindTicket）',
    description:
      '已绑定 → 与后台登录同一套令牌；未绑定 → { bound:false, bindTicket }，端上据此渲染绑定表单。',
  })
  wecomLogin(@Body() dto: WecomLoginDto) {
    return this.authService.wecomLogin(dto.code);
  }

  @Public()
  @Post('wecom/bind')
  @ApiOperation({
    summary: 'E2 企微首次绑定（账号密码只此一次）',
    description:
      'bindTicket 为 E1 签发的一次性签名票据（10 分钟），内含服务端已核实的 UserId。' +
      '不接受前端直传 UserId；账号必须是 staff 角色，且一对一唯一。',
  })
  wecomBind(@Body() dto: WecomBindDto) {
    return this.authService.wecomBind(dto);
  }

  // ---------------------------------------------------------------- 后台侧

  @Public()
  @Post('admin-login')
  @ApiOperation({
    summary: 'A2 后台登录（运营 / 供应商同一入口，按账号角色返回 menus）',
    description:
      '开发期种子账号：admin/admin123（super_admin）· finance/finance123（finance）· sanweiwu/supplier123（supplier）',
  })
  adminLogin(@Body() dto: AdminLoginDto) {
    return this.authService.adminLogin(dto);
  }

  @Post('change-password')
  @ApiOperation({
    summary: 'A6 修改口令（首次登录强制改密 / 定期改密）',
    description:
      '需原口令；成功后将 must_change_password 清零，重新登录即解锁。置于 /auth 下，不受 AdminGuard 约束，故被强制改密卡死时仍可调用。',
  })
  changePassword(@Body() dto: ChangePasswordDto, @CurrentUser() me: JwtPayload) {
    return this.authService.changeAdminPassword(me.sub, dto.oldPassword, dto.newPassword);
  }

  @Public()
  @Post('refresh')
  @ApiOperation({
    summary: 'A3 刷新令牌（一期仅服务后台账号）',
    description:
      '小程序 A1 出参虽预留 refreshToken，但端上暂未实现刷新时机，故本接口一期只接受 typ=admin 的刷新令牌。' +
      '用 access token 调本接口会被拒（否则等于永不过期）。',
  })
  refresh(@Body() dto: RefreshTokenDto) {
    return this.authService.adminRefresh(dto);
  }

  @Post('logout')
  @ApiOperation({
    summary: 'A4 登出（无状态，仅前端清态；服务端不吊销令牌）',
  })
  logout() {
    return this.authService.adminLogout();
  }

  @Get('profile')
  @ApiOperation({
    summary: 'A5 当前登录者 —— 按主体类型分流（user → 用户资料；admin → 账号 + menus）',
  })
  profile(@CurrentUser() me: JwtPayload) {
    return me.typ === 'admin'
      ? this.authService.adminProfile(me.sub)
      : this.authService.profile(me.sub);
  }
}

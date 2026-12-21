import { Body, Controller, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { AuthService } from './auth.service';
import { LoginDto, RefreshDto, TotpVerifyDto } from './dto';
import { StaffJwtGuard } from './staff-jwt.guard';

@Controller('auth/staff')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('login')
  async login(@Body() dto: LoginDto, @Req() req: { ip?: string }) {
    return this.auth.login(dto.phone, dto.password, dto.totpCode, req.ip);
  }

  @Post('refresh')
  @HttpCode(201)
  async refresh(@Body() dto: RefreshDto, @Req() req: { ip?: string }) {
    return this.auth.refresh(dto.refreshToken, req.ip);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Body() dto: RefreshDto) {
    await this.auth.logout(dto.refreshToken);
  }

  @Get('me')
  @UseGuards(StaffJwtGuard)
  me(@Req() req: { user?: { userId: string; role: string; branchIds: string[] } }) {
    return {
      id: req.user!.userId,
      role: req.user!.role,
      branchIds: req.user!.branchIds,
      type: 'staff',
    };
  }

  @Post('totp/enable')
  @UseGuards(StaffJwtGuard)
  async totpEnable(@Req() req: { user?: { userId: string } }) {
    return this.auth.enableTotp(req.user!.userId);
  }

  @Post('totp/verify')
  @UseGuards(StaffJwtGuard)
  @HttpCode(204)
  async totpVerify(@Body() dto: TotpVerifyDto, @Req() req: { user?: { userId: string } }) {
    await this.auth.verifyTotp(req.user!.userId, dto.code);
  }
}

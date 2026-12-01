import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  AcceptClassInviteDto,
  CompleteInviteSetupDto,
  ResendInviteOtpDto,
} from './dto/public-class-invite.dto';
import { PublicClassesService } from './public-classes.service';

@ApiTags('Public Classes & Invitations')
@Controller('public/classes')
export class PublicClassesController {
  constructor(private readonly publicClassesService: PublicClassesService) {}

  @Get('invitations/:code')
  @ApiOperation({ summary: 'Preview class invitation link details (no auth)' })
  getInvitationPreview(@Param('code') code: string) {
    return this.publicClassesService.getInvitationPreview(code);
  }

  @Post('invitations/:code/accept')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Accept a class invitation with name, mobile, and email; enrolls student and emails OTP verification code',
  })
  acceptInvitation(
    @Param('code') code: string,
    @Body() dto: AcceptClassInviteDto,
  ) {
    return this.publicClassesService.acceptInvitation(code, dto);
  }

  @Post('invitations/:code/resend-otp')
  @Throttle({ default: { limit: 6, ttl: 60000 } })
  @ApiOperation({ summary: 'Resend 6-digit email verification code for class invite' })
  resendOtp(@Param('code') code: string, @Body() dto: ResendInviteOtpDto) {
    return this.publicClassesService.resendOtp(code, dto.email);
  }

  @Post('invitations/:code/complete-setup')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Verify email OTP, set student password, and return session JWT for direct class access',
  })
  completeSetup(
    @Param('code') code: string,
    @Body() dto: CompleteInviteSetupDto,
    @Req() req: any,
  ) {
    const ip =
      (req.headers['x-forwarded-for'] as string | undefined)
        ?.split(',')[0]
        ?.trim() || req.ip;
    const userAgent = req.headers['user-agent'] as string | undefined;
    return this.publicClassesService.completeInviteSetup(code, dto, {
      ip,
      userAgent,
    });
  }

  @Get('catalog')
  @ApiOperation({
    summary:
      'List all published teacher-created courses with active class batches, schedules, pricing, and module counts (no auth)',
  })
  listPublicCourseCatalog() {
    return this.publicClassesService.listPublicCourseCatalog();
  }

  @Get(':classId')
  @ApiOperation({
    summary: 'Public overview of a published class and its linked course curriculum (no auth)',
  })
  getPublicClassOverview(@Param('classId', ParseUUIDPipe) classId: string) {
    return this.publicClassesService.getPublicClassOverview(classId);
  }

  @Post(':classId/request-enrollment')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Request enrollment in a published class without an invite code; creates PENDING enrollment and sends email OTP',
  })
  requestEnrollment(
    @Param('classId', ParseUUIDPipe) classId: string,
    @Body() dto: AcceptClassInviteDto,
  ) {
    return this.publicClassesService.requestPublicEnrollment(classId, dto);
  }

  @Post(':classId/resend-otp')
  @Throttle({ default: { limit: 6, ttl: 60000 } })
  @ApiOperation({ summary: 'Resend email verification OTP for direct class enrollment request' })
  resendClassEnrollmentOtp(
    @Param('classId', ParseUUIDPipe) classId: string,
    @Body() dto: ResendInviteOtpDto,
  ) {
    return this.publicClassesService.resendPublicEnrollmentOtp(classId, dto.email);
  }

  @Post(':classId/complete-setup')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Verify email OTP, set password if needed, and return session JWT for pending/active class enrollment',
  })
  completeClassEnrollmentSetup(
    @Param('classId', ParseUUIDPipe) classId: string,
    @Body() dto: CompleteInviteSetupDto,
    @Req() req: any,
  ) {
    const ip =
      (req.headers['x-forwarded-for'] as string | undefined)
        ?.split(',')[0]
        ?.trim() || req.ip;
    const userAgent = req.headers['user-agent'] as string | undefined;
    return this.publicClassesService.completePublicEnrollmentSetup(classId, dto, {
      ip,
      userAgent,
    });
  }
}

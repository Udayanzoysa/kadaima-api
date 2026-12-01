import { Body, Controller, Get, Header, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  CreateTeacherEnrollmentRequestDto,
  CreateTeacherInquiryDto,
} from './dto/teacher-inquiry.dto';
import { TeachersService } from './teachers.service';

@ApiTags('Public Teacher Pages')
@Controller('public/teachers')
export class PublicTeachersController {
  constructor(private readonly teachersService: TeachersService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List verified teachers with published landing pages' })
  list() {
    return this.teachersService.listPublicTeachers();
  }

  @Get(':slug')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Get a published teacher landing page by slug' })
  getBySlug(@Param('slug') slug: string) {
    return this.teachersService.getPublicBySlug(slug);
  }

  @Get(':slug/quizzes')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List published quizzes for a teacher slug only' })
  @ApiQuery({ name: 'guestSessionId', required: false })
  @ApiQuery({ name: 'userId', required: false })
  listQuizzes(
    @Param('slug') slug: string,
    @Query('guestSessionId') guestSessionId?: string,
    @Query('userId') userId?: string,
  ) {
    return this.teachersService.listPublicQuizzes(slug, guestSessionId, userId);
  }

  @Post(':slug/inquiries')
  @ApiOperation({
    summary: 'Submit a student inquiry / ask on a published teacher page',
  })
  createInquiry(
    @Param('slug') slug: string,
    @Body() dto: CreateTeacherInquiryDto,
  ) {
    return this.teachersService.createPublicInquiry(slug, dto);
  }

  @Post(':slug/enrollment-requests')
  @ApiOperation({
    summary: 'Submit a student enrollment request on a published teacher page',
  })
  createEnrollmentRequest(
    @Param('slug') slug: string,
    @Body() dto: CreateTeacherEnrollmentRequestDto,
  ) {
    return this.teachersService.createPublicEnrollmentRequest(slug, dto);
  }
}

import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage, memoryStorage } from 'multer';
import { extname, join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import type { Response } from 'express';
import { QuizService } from './quiz.service';
import { AiQuizReviewService } from './ai-quiz-review.service';
import { AiQuizReviewDto } from './dto/ai-quiz-review.dto';
import { CreateQuizDto } from './dto/create-quiz.dto';
import {
  BulkQuizIdsDto,
  BulkUpdateQuizStatusDto,
  UpdateQuizDto,
  UpdateQuizStatusDto,
} from './dto/update-quiz.dto';
import { HeartbeatDto } from './dto/heartbeat.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PoliciesGuard } from '../auth/guards/policies.guard';
import { CheckPolicies } from '../auth/decorators/policies.decorator';
import { Action, AuditAction, QuizStatus, Subject } from '@prisma/client';
import { Audit } from '../audit/audit-log.decorator';
import { Throttle } from '@nestjs/throttler';

const quizUploadDir = join(process.cwd(), 'uploads', 'quizzes');
if (!existsSync(quizUploadDir)) {
  mkdirSync(quizUploadDir, { recursive: true });
}

@ApiTags('Quiz Management')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('quizzes')
export class QuizController {
  constructor(
    private quizService: QuizService,
    private aiQuizReviewService: AiQuizReviewService,
  ) {}

  @Get('courses')
  @ApiOperation({ summary: 'List all courses' })
  getCourses(@Req() req: any) {
    return this.quizService.getCourses(req.user);
  }

  @Post('courses')
  @Audit('COURSES', AuditAction.CREATE)
  @ApiOperation({ summary: 'Create a new course' })
  createCourse(@Body('title') title: string, @Req() req: any) {
    return this.quizService.createCourse(title, req.user);
  }

  @Post('upload-cover')
  @ApiOperation({ summary: 'Upload a public quiz preview / hero cover image' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: quizUploadDir,
        filename: (_req, file, cb) => {
          const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
          cb(null, `${unique}${extname(file.originalname).toLowerCase()}`);
        },
      }),
      limits: { fileSize: 8 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
          return cb(new Error('Only image uploads are allowed') as any, false);
        }
        cb(null, true);
      },
    }),
  )
  uploadCover(@UploadedFile() file: Express.Multer.File) {
    if (!file) return { url: null };
    return { url: `/uploads/quizzes/${file.filename}` };
  }

  @Get('attempts/:attemptId')
  @ApiOperation({ summary: 'Get quiz attempt details (answers revealed once finalized)' })
  getAttempt(@Param('attemptId') attemptId: string) {
    return this.quizService.getAttemptForStudent(attemptId);
  }

  @Post('attempts/:attemptId/ai-review')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary:
      'Kadaima Virtual Teacher — personalized review of incorrect answers (locale: en|si|ta)',
  })
  aiReview(
    @Param('attemptId') attemptId: string,
    @Body() dto: AiQuizReviewDto,
  ) {
    return this.aiQuizReviewService.reviewByAttemptId(attemptId, dto.locale);
  }

  @Post('attempts/:attemptId/heartbeat')
  @ApiOperation({
    summary:
      'Resilient timer heartbeat — syncs secondsRemaining, pauses on blur, auto-submits after 3 tab violations',
  })
  handleHeartbeat(
    @Param('attemptId') attemptId: string,
    @Body() body: HeartbeatDto,
    @Req() req: any,
  ) {
    return this.quizService.processHeartbeat(attemptId, body, {
      studentId: req.user.id,
    });
  }

  @Get()
  @ApiOperation({ summary: 'List quizzes (paginated when page/pageSize provided)' })
  @ApiQuery({ name: 'status', required: false, enum: QuizStatus })
  @ApiQuery({ name: 'courseId', required: false, type: String })
  @ApiQuery({ name: 'moduleId', required: false, type: String })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Case-insensitive match against localized quiz title',
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number })
  listQuizzes(
    @Req() req: any,
    @Query('status') status?: QuizStatus,
    @Query('courseId') courseId?: string,
    @Query('moduleId') moduleId?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const filters = {
      courseId: courseId?.trim() || undefined,
      moduleId: moduleId?.trim() || undefined,
      search: search?.trim() || undefined,
    };
    if (page === undefined && pageSize === undefined) {
      return this.quizService.listQuizzes(status, filters, req.user);
    }
    return this.quizService.listQuizzesPaginated(
      {
        status,
        ...filters,
        page: page ? Number(page) : 1,
        pageSize: pageSize ? Number(pageSize) : 10,
      },
      req.user,
    );
  }

  @Patch('bulk/status')
  @Audit('QUIZZES', AuditAction.CHANGE_STATUS)
  @ApiOperation({ summary: 'Bulk update quiz status' })
  bulkUpdateStatus(@Body() dto: BulkUpdateQuizStatusDto, @Req() req: any) {
    return this.quizService.bulkUpdateStatus(dto.ids, dto.status, req.user);
  }

  @Post('bulk/delete')
  @UseGuards(PoliciesGuard)
  @CheckPolicies({ action: Action.DELETE, subject: Subject.QUIZZES })
  @Audit('QUIZZES', AuditAction.DELETE)
  @ApiOperation({
    summary: 'Permanently delete quizzes (requires DELETE or MANAGE on Quizzes)',
  })
  bulkDelete(@Body() dto: BulkQuizIdsDto, @Req() req: any) {
    return this.quizService.bulkDelete(dto.ids, req.user);
  }

  @Get('export')
  @ApiOperation({ summary: 'Export quizzes backup (JSON or Excel)' })
  @ApiQuery({ name: 'format', required: false, enum: ['json', 'xlsx'] })
  async exportBackup(
    @Query('format') format: string | undefined,
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    const fmt = format === 'xlsx' ? 'xlsx' : 'json';
    const file = await this.quizService.exportBackup(fmt, req.user);
    res.set({
      'Content-Type': file.contentType,
      'Content-Disposition': `attachment; filename="${file.filename}"`,
    });
    return new StreamableFile(file.buffer);
  }

  @Post('import')
  @Audit('QUIZZES', AuditAction.CREATE)
  @ApiOperation({ summary: 'Import quizzes backup (JSON or Excel)' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    },
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 40 * 1024 * 1024 },
    }),
  )
  importBackup(@UploadedFile() file: Express.Multer.File, @Req() req: any) {
    return this.quizService.importBackup(file, req.user.id);
  }

  @Post()
  @Audit('QUIZZES', AuditAction.CREATE)
  @ApiOperation({ summary: 'Create a multi-lingual quiz with questions' })
  createQuiz(@Body() dto: CreateQuizDto, @Req() req: any) {
    return this.quizService.createQuiz(dto, req.user.id);
  }

  @Get('me/in-progress')
  @ApiOperation({ summary: 'List in-progress quiz attempts for the logged-in student' })
  listMyInProgress(@Req() req: any) {
    return this.quizService.listInProgressAttempts({ studentId: req.user.id });
  }

  @Get('me/attempts')
  @ApiOperation({ summary: 'List completed quiz attempts for the logged-in student' })
  listMyCompletedAttempts(@Req() req: any) {
    return this.quizService.listCompletedAttempts({ studentId: req.user.id });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get quiz by ID with questions (teacher/admin view)' })
  getQuiz(@Param('id') id: string, @Req() req: any) {
    return this.quizService.getQuizById(id, req.user);
  }

  @Put(':id')
  @Audit('QUIZZES', AuditAction.UPDATE)
  @ApiOperation({ summary: 'Update quiz details and attached questions' })
  updateQuiz(@Param('id') id: string, @Body() dto: UpdateQuizDto, @Req() req: any) {
    return this.quizService.updateQuiz(id, dto, req.user);
  }

  @Patch(':id/status')
  @Audit('QUIZZES', AuditAction.CHANGE_STATUS)
  @ApiOperation({ summary: 'Update quiz status (Draft / Published / Archived)' })
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateQuizStatusDto,
    @Req() req: any,
  ) {
    return this.quizService.updateQuizStatus(id, dto.status, req.user);
  }

  @Delete(':id')
  @UseGuards(PoliciesGuard)
  @CheckPolicies({ action: Action.DELETE, subject: Subject.QUIZZES })
  @Audit('QUIZZES', AuditAction.DELETE)
  @ApiOperation({
    summary: 'Permanently delete a quiz (requires DELETE or MANAGE on Quizzes)',
  })
  deleteQuiz(@Param('id') id: string, @Req() req: any) {
    return this.quizService.deleteQuiz(id, req.user);
  }

  @Get(':id/my-attempt')
  @ApiOperation({ summary: 'Get the current student latest attempt for a quiz, if any' })
  getMyAttempt(@Param('id') quizId: string, @Req() req: any) {
    return this.quizService.getMyAttempt(quizId, req.user.id);
  }

  @Post(':id/attempts')
  @ApiOperation({ summary: 'Start (or resume) a student quiz attempt' })
  startAttempt(@Param('id') quizId: string, @Req() req: any) {
    return this.quizService.startAttempt(quizId, req.user.id);
  }
}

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
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { AuditAction, CourseStatus, Action, Subject } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PoliciesGuard } from '../auth/guards/policies.guard';
import { CheckPolicies } from '../auth/decorators/policies.decorator';
import { Audit } from '../audit/audit-log.decorator';
import { CourseService } from './course.service';
import {
  BulkCourseIdsDto,
  BulkModuleIdsDto,
  BulkUpdateCourseStatusDto,
  BulkUpdateModuleStatusDto,
  CreateCourseDto,
  CreateModuleDto,
  UpdateCourseDto,
  UpdateCourseStatusDto,
  UpdateModuleDto,
  UpdateModuleStatusDto,
} from './dto/course.dto';

@ApiTags('Course Management')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('courses')
export class CourseController {
  constructor(private courseService: CourseService) {}

  @Get()
  @ApiOperation({ summary: 'List courses (paginated when page/pageSize provided)' })
  @ApiQuery({ name: 'status', required: false, enum: CourseStatus })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Case-insensitive match against localized course title',
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number })
  listCourses(
    @Req() req: any,
    @Query('status') status?: CourseStatus,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const searchTerm = search?.trim() || undefined;
    if (page === undefined && pageSize === undefined) {
      return this.courseService.listCourses(status, { search: searchTerm }, req.user);
    }
    return this.courseService.listCoursesPaginated(
      {
        status,
        search: searchTerm,
        page: page ? Number(page) : 1,
        pageSize: pageSize ? Number(pageSize) : 10,
      },
      req.user,
    );
  }

  @Patch('bulk/status')
  @Audit('COURSES', AuditAction.CHANGE_STATUS)
  @ApiOperation({ summary: 'Bulk update course status' })
  bulkUpdateCourseStatus(@Body() dto: BulkUpdateCourseStatusDto, @Req() req: any) {
    return this.courseService.bulkUpdateCourseStatus(dto.ids, dto.status, req.user);
  }

  @Post('bulk/delete')
  @UseGuards(PoliciesGuard)
  @CheckPolicies({ action: Action.DELETE, subject: Subject.QUIZZES })
  @Audit('COURSES', AuditAction.DELETE)
  @ApiOperation({
    summary: 'Permanently delete courses (cascades modules/quizzes)',
  })
  bulkDeleteCourses(@Body() dto: BulkCourseIdsDto, @Req() req: any) {
    return this.courseService.bulkDeleteCourses(dto.ids, req.user);
  }

  @Get('export')
  @ApiOperation({ summary: 'Export courses + modules backup (JSON or Excel)' })
  @ApiQuery({ name: 'format', required: false, enum: ['json', 'xlsx'] })
  async exportBackup(
    @Query('format') format: string | undefined,
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    const fmt = format === 'xlsx' ? 'xlsx' : 'json';
    const file = await this.courseService.exportBackup(fmt, req.user);
    res.set({
      'Content-Type': file.contentType,
      'Content-Disposition': `attachment; filename="${file.filename}"`,
    });
    return new StreamableFile(file.buffer);
  }

  @Post('import')
  @Audit('COURSES', AuditAction.CREATE)
  @ApiOperation({ summary: 'Import courses + modules backup (JSON or Excel)' })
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
      limits: { fileSize: 20 * 1024 * 1024 },
    }),
  )
  importBackup(@UploadedFile() file: Express.Multer.File, @Req() req: any) {
    return this.courseService.importBackup(file, req.user);
  }

  @Post()
  @Audit('COURSES', AuditAction.CREATE)
  @ApiOperation({ summary: 'Create a multi-lingual course' })
  createCourse(@Body() dto: CreateCourseDto, @Req() req: any) {
    return this.courseService.createCourse(dto, req.user);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get course by ID with modules' })
  getCourse(@Param('id') id: string, @Req() req: any) {
    return this.courseService.getCourse(id, req.user);
  }

  @Put(':id')
  @Audit('COURSES', AuditAction.UPDATE)
  @ApiOperation({ summary: 'Update course details' })
  updateCourse(@Param('id') id: string, @Body() dto: UpdateCourseDto, @Req() req: any) {
    return this.courseService.updateCourse(id, dto, req.user);
  }

  @Patch(':id/status')
  @Audit('COURSES', AuditAction.CHANGE_STATUS)
  @ApiOperation({ summary: 'Update course status (Draft / Published / Archived)' })
  updateCourseStatus(
    @Param('id') id: string,
    @Body() dto: UpdateCourseStatusDto,
    @Req() req: any,
  ) {
    return this.courseService.updateCourseStatus(id, dto.status, req.user);
  }

  @Delete(':id')
  @UseGuards(PoliciesGuard)
  @CheckPolicies({ action: Action.DELETE, subject: Subject.QUIZZES })
  @Audit('COURSES', AuditAction.DELETE)
  @ApiOperation({ summary: 'Permanently delete a course (cascades modules/quizzes)' })
  deleteCourse(@Param('id') id: string, @Req() req: any) {
    return this.courseService.deleteCourse(id, req.user);
  }

  @Get(':courseId/modules')
  @ApiOperation({ summary: 'List modules for a course (paginated when page/pageSize provided)' })
  @ApiQuery({ name: 'status', required: false, enum: CourseStatus })
  @ApiQuery({
    name: 'search',
    required: false,
    type: String,
    description: 'Case-insensitive match against localized module title',
  })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number })
  listModules(
    @Param('courseId') courseId: string,
    @Req() req: any,
    @Query('status') status?: CourseStatus,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const searchTerm = search?.trim() || undefined;
    if (page === undefined && pageSize === undefined) {
      return this.courseService.listModules(
        courseId,
        status,
        { search: searchTerm },
        req.user,
      );
    }
    return this.courseService.listModulesPaginated(
      courseId,
      {
        status,
        search: searchTerm,
        page: page ? Number(page) : 1,
        pageSize: pageSize ? Number(pageSize) : 10,
      },
      req.user,
    );
  }

  @Patch(':courseId/modules/bulk/status')
  @Audit('COURSES', AuditAction.CHANGE_STATUS)
  @ApiOperation({ summary: 'Bulk update module status' })
  bulkUpdateModuleStatus(
    @Param('courseId') courseId: string,
    @Body() dto: BulkUpdateModuleStatusDto,
    @Req() req: any,
  ) {
    return this.courseService.bulkUpdateModuleStatus(
      courseId,
      dto.ids,
      dto.status,
      req.user,
    );
  }

  @Post(':courseId/modules/bulk/delete')
  @UseGuards(PoliciesGuard)
  @CheckPolicies({ action: Action.DELETE, subject: Subject.QUIZZES })
  @Audit('COURSES', AuditAction.DELETE)
  @ApiOperation({ summary: 'Permanently bulk-delete modules' })
  bulkDeleteModules(
    @Param('courseId') courseId: string,
    @Body() dto: BulkModuleIdsDto,
    @Req() req: any,
  ) {
    return this.courseService.bulkDeleteModules(courseId, dto.ids, req.user);
  }

  @Get(':courseId/modules/export')
  @ApiOperation({ summary: 'Export modules for a course (JSON or Excel)' })
  @ApiQuery({ name: 'format', required: false, enum: ['json', 'xlsx'] })
  async exportModulesBackup(
    @Param('courseId') courseId: string,
    @Query('format') format: string | undefined,
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    const fmt = format === 'xlsx' ? 'xlsx' : 'json';
    const file = await this.courseService.exportModulesBackup(courseId, fmt, req.user);
    res.set({
      'Content-Type': file.contentType,
      'Content-Disposition': `attachment; filename="${file.filename}"`,
    });
    return new StreamableFile(file.buffer);
  }

  @Post(':courseId/modules/import')
  @Audit('COURSES', AuditAction.CREATE)
  @ApiOperation({ summary: 'Import modules into a course (JSON or Excel)' })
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
      limits: { fileSize: 20 * 1024 * 1024 },
    }),
  )
  importModulesBackup(
    @Param('courseId') courseId: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: any,
  ) {
    return this.courseService.importModulesBackup(courseId, file, req.user);
  }

  @Post(':courseId/modules')
  @Audit('COURSES', AuditAction.CREATE)
  @ApiOperation({ summary: 'Create a module under a course' })
  createModule(
    @Param('courseId') courseId: string,
    @Body() dto: CreateModuleDto,
    @Req() req: any,
  ) {
    return this.courseService.createModule(courseId, dto, req.user);
  }

  @Get(':courseId/modules/:id')
  @ApiOperation({ summary: 'Get module by ID' })
  getModule(
    @Param('courseId') courseId: string,
    @Param('id') id: string,
    @Req() req: any,
  ) {
    return this.courseService.getModule(courseId, id, req.user);
  }

  @Put(':courseId/modules/:id')
  @Audit('COURSES', AuditAction.UPDATE)
  @ApiOperation({ summary: 'Update module details' })
  updateModule(
    @Param('courseId') courseId: string,
    @Param('id') id: string,
    @Body() dto: UpdateModuleDto,
    @Req() req: any,
  ) {
    return this.courseService.updateModule(courseId, id, dto, req.user);
  }

  @Patch(':courseId/modules/:id/status')
  @Audit('COURSES', AuditAction.CHANGE_STATUS)
  @ApiOperation({ summary: 'Update module status (Draft / Published / Archived)' })
  updateModuleStatus(
    @Param('courseId') courseId: string,
    @Param('id') id: string,
    @Body() dto: UpdateModuleStatusDto,
    @Req() req: any,
  ) {
    return this.courseService.updateModuleStatus(courseId, id, dto.status, req.user);
  }

  @Delete(':courseId/modules/:id')
  @UseGuards(PoliciesGuard)
  @CheckPolicies({ action: Action.DELETE, subject: Subject.QUIZZES })
  @Audit('COURSES', AuditAction.DELETE)
  @ApiOperation({ summary: 'Permanently delete a module' })
  deleteModule(
    @Param('courseId') courseId: string,
    @Param('id') id: string,
    @Req() req: any,
  ) {
    return this.courseService.deleteModule(courseId, id, req.user);
  }
}

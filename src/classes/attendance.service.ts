import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AttendanceMarkedSource,
  AttendanceStatus,
  AuditAction,
  ClassBatchStatus,
  ClassEnrollmentStatus,
  ClassLocationType,
  ClassSessionStatus,
  CourseStatus,
  LessonResourceScanStatus,
  LessonResourceType,
  LessonStatus,
  Prisma,
  Role,
} from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { isPlatformOwner } from '../common/platform-owner';
import { PrismaService } from '../prisma/prisma.service';
import {
  ClassesService,
  RequestActor,
  assertValidTimeRange,
  assertValidTimezone,
  getZonedDateInfo,
  localDateTimeToUtc,
} from './classes.service';
import {
  ClassMonthlyAttendanceQueryDto,
  CreateClassSessionDto,
  ListClassSessionsQueryDto,
  PutSessionAttendanceDto,
  StudentAttendanceQueryDto,
  UpdateClassSessionDto,
} from './dto/class-attendance.dto';
import {
  getHttpMeetingUrl,
  getJoinOpensAt,
  getScheduleDelivery,
  getSessionDelivery,
  SessionDelivery,
} from './session-delivery';

type JoinClassSessionInput = {
  sessionId?: string;
  scheduleId?: string;
  localDate?: string;
};

const joinScheduleInclude = {
  schedule: { select: { locationType: true, locationValue: true } },
} satisfies Prisma.ClassSessionInclude;

const replayResourceTypes: LessonResourceType[] = [
  LessonResourceType.VIDEO_EMBED,
  LessonResourceType.EXTERNAL_LINK,
];

type JoinableClassSession = Prisma.ClassSessionGetPayload<{
  include: typeof joinScheduleInclude;
}>;

export interface AttendanceCounts {
  present: number;
  late: number;
  absent: number;
  excused: number;
  unmarked: number;
}

export interface ComputedAttendanceMetrics extends AttendanceCounts {
  attended: number;
  eligible: number;
  totalSessions: number;
  attendancePercentage: number | null;
  formulaNote: string;
}

export const ATTENDANCE_FORMULA_NOTE =
  'Attended (Present + Late) / Eligible (Present + Late + Absent). Excused and Unmarked sessions are excluded from the denominator.';

/**
 * Consistent attendance percentage calculation across Teacher Summary, CSV Export, and Student History.
 * - PRESENT and LATE count as attended (numerator).
 * - PRESENT, LATE, and ABSENT count as eligible (denominator).
 * - EXCUSED and UNMARKED are excluded from the denominator so unmarked/excused sessions never penalize students.
 */
export function computeAttendanceMetrics(
  counts: AttendanceCounts,
): ComputedAttendanceMetrics {
  const present = Math.max(0, counts.present || 0);
  const late = Math.max(0, counts.late || 0);
  const absent = Math.max(0, counts.absent || 0);
  const excused = Math.max(0, counts.excused || 0);
  const unmarked = Math.max(0, counts.unmarked || 0);

  const attended = present + late;
  const eligible = present + late + absent;
  const totalSessions = eligible + excused + unmarked;
  const attendancePercentage =
    eligible > 0 ? Math.round((attended / eligible) * 100) : null;

  return {
    present,
    late,
    absent,
    excused,
    unmarked,
    attended,
    eligible,
    totalSessions,
    attendancePercentage,
    formulaNote: ATTENDANCE_FORMULA_NOTE,
  };
}

function toJsonOrNull(
  value?: { en?: string; si?: string; ta?: string } | null,
): Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined {
  if (value === undefined) return undefined;
  if (value === null) return Prisma.JsonNull;
  const en = value.en?.trim() || '';
  if (!en) return Prisma.JsonNull;
  return {
    en,
    si: value.si?.trim() || en,
    ta: value.ta?.trim() || en,
  } as Prisma.InputJsonValue;
}

function localSessionTime(value: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(value);
}

function resolveSessionTime(
  dto: CreateClassSessionDto | UpdateClassSessionDto,
  existing?: {
    startsAtUtc: Date;
    endsAtUtc: Date;
    localDate: string;
    timezone: string;
  },
) {
  const timezone = assertValidTimezone(dto.timezone || existing?.timezone || 'Asia/Colombo');
  const hasLocalTime = Boolean(dto.date || dto.startTime || dto.endTime);
  if (hasLocalTime) {
    if (dto.startsAtUtc || dto.endsAtUtc) {
      throw new BadRequestException(
        'Use local dates and times or UTC timestamps for a session.',
      );
    }
    const date = dto.date ?? (existing && getZonedDateInfo(existing.startsAtUtc, timezone).ymd);
    const start = dto.startTime ?? (existing && localSessionTime(existing.startsAtUtc, timezone));
    const end = dto.endTime ?? (existing && localSessionTime(existing.endsAtUtc, timezone));
    if (!date || !start || !end) {
      throw new BadRequestException('Session date, startTime, and endTime are required.');
    }
    const calendarDate = new Date(date + 'T00:00:00.000Z');
    if (
      Number.isNaN(calendarDate.getTime()) ||
      calendarDate.toISOString().slice(0, 10) !== date
    ) {
      throw new BadRequestException('Invalid session calendar date.');
    }
    assertValidTimeRange(start, end);
    const startsAtUtc = localDateTimeToUtc(date, start, timezone);
    const endsAtUtc = localDateTimeToUtc(date, end, timezone);
    if (
      localSessionTime(startsAtUtc, timezone) !== start ||
      localSessionTime(endsAtUtc, timezone) !== end ||
      startsAtUtc.getTime() >= endsAtUtc.getTime()
    ) {
      throw new BadRequestException('Invalid session times in the selected timezone.');
    }
    return { startsAtUtc, endsAtUtc, localDate: date, timezone };
  }

  const startsAtUtc = dto.startsAtUtc ? new Date(dto.startsAtUtc) : existing?.startsAtUtc;
  const endsAtUtc = dto.endsAtUtc ? new Date(dto.endsAtUtc) : existing?.endsAtUtc;
  if (!startsAtUtc || !endsAtUtc) {
    throw new BadRequestException('Both start and end times are required for a session.');
  }
  if (
    Number.isNaN(startsAtUtc.getTime()) ||
    Number.isNaN(endsAtUtc.getTime()) ||
    startsAtUtc.getTime() >= endsAtUtc.getTime()
  ) {
    throw new BadRequestException('Session start must be earlier than the end time.');
  }
  const suppliedDate = 'localDate' in dto ? dto.localDate : undefined;
  const localDate =
    suppliedDate ||
    (existing && !dto.startsAtUtc && !dto.timezone
      ? existing.localDate
      : getZonedDateInfo(startsAtUtc, timezone).ymd);
  return { startsAtUtc, endsAtUtc, localDate, timezone };
}

function getEditedDelivery(
  dto: CreateClassSessionDto | UpdateClassSessionDto,
  previous: SessionDelivery,
): SessionDelivery {
  const mode = dto.mode ?? previous.mode;
  const suppliedUrl = dto.meetingUrl?.trim() || null;
  const meetingUrl =
    dto.meetingUrl === undefined
      ? previous.meetingUrl
      : getHttpMeetingUrl(suppliedUrl);
  if (suppliedUrl && !meetingUrl) {
    throw new BadRequestException('Enter an HTTP or HTTPS meeting link.');
  }
  return {
    mode,
    meetingUrl: mode === ClassLocationType.PHYSICAL ? null : meetingUrl,
    location:
      mode === ClassLocationType.ONLINE
        ? null
        : dto.location === undefined
          ? previous.location
          : dto.location?.trim() || null,
  };
}

function getJoinMeetingUrl(
  now: Date,
  session: {
    status?: ClassSessionStatus;
    startsAtUtc: Date;
    endsAtUtc: Date;
    joinEarlyMinutes?: number;
  },
  delivery: SessionDelivery,
): string {
  if (session.status === ClassSessionStatus.CANCELLED || !delivery.meetingUrl) {
    throw new ConflictException({
      code: 'SESSION_NOT_JOINABLE',
      message: 'This session has no available online meeting.',
    });
  }
  const opensAt = getJoinOpensAt(session.startsAtUtc, session.joinEarlyMinutes);
  if (now < opensAt) {
    throw new ConflictException({
      code: 'SESSION_JOIN_EARLY',
      message: 'The online join window has not opened.',
      joinOpensAtUtc: opensAt.toISOString(),
    });
  }
  if (now >= session.endsAtUtc) {
    throw new ConflictException({
      code: 'SESSION_JOIN_CLOSED',
      message: 'The online join window has closed.',
    });
  }
  return delivery.meetingUrl;
}

function formatStudentDisplayName(u?: {
  id: string;
  email: string;
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
} | null) {
  if (!u) return 'Unknown';
  return (
    [u.firstName, u.lastName].filter(Boolean).join(' ').trim() ||
    u.name?.trim() ||
    u.email
  );
}

function escapeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

@Injectable()
export class AttendanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly classesService: ClassesService,
    private readonly auditService: AuditService,
  ) {}

  private async validateReplayResource(
    classId: string,
    resourceId?: string | null,
  ): Promise<void> {
    if (!resourceId) return;
    const resource = await this.prisma.lessonResource.findFirst({
      where: {
        id: resourceId,
        type: { in: replayResourceTypes },
        lesson: { module: { course: { classBatches: { some: { id: classId } } } } },
      },
      select: { id: true },
    });
    if (!resource) {
      throw new BadRequestException(
        'The replay must be a video or link from this class course.',
      );
    }
  }

  // Both attendance writers take the same lock before reading previous marks.
  private async lockAttendanceSession(
    tx: Prisma.TransactionClient,
    sessionId: string,
  ) {
    const [session] = await tx.$queryRaw<
      { id: string; status: ClassSessionStatus; isLocked: boolean }[]
    >`
      SELECT "id", "status"::text AS "status", "is_locked" AS "isLocked"
      FROM "class_sessions"
      WHERE "id" = ${sessionId}::uuid AND "deleted_at" IS NULL
      FOR NO KEY UPDATE
    `;
    if (!session) throw new NotFoundException('Class session not found.');
    return session;
  }

  private async resolveJoinOccurrence(
    tx: Prisma.TransactionClient,
    classId: string,
    scheduleId: string,
    localDate: string,
    batch: { startDate: Date | null; endDate: Date | null },
  ): Promise<JoinableClassSession> {
    const schedule = await tx.classSchedule.findFirst({
      where: { id: scheduleId, classId },
    });
    if (!schedule) throw new NotFoundException('Schedule occurrence not found.');

    const identity: Prisma.ClassSessionWhereInput = {
      classId,
      scheduleId,
      OR: [
        { scheduleLocalDate: localDate },
        { scheduleLocalDate: null, localDate },
      ],
    };
    // A deleted occurrence still occupies its slot and must reach the join lock.
    const findOccurrence = () =>
      tx.classSession.findFirst({
        where: identity,
        orderBy: { createdAt: 'desc' },
        include: joinScheduleInclude,
      });
    const existing = await findOccurrence();
    if (existing) return existing;

    const calendarDate = new Date(`${localDate}T00:00:00.000Z`);
    if (
      Number.isNaN(calendarDate.getTime()) ||
      calendarDate.toISOString().slice(0, 10) !== localDate ||
      calendarDate.getUTCDay() !== schedule.weekday
    ) {
      throw new NotFoundException('Schedule occurrence not found.');
    }

    const timezone = schedule.timezone;
    const startsAtUtc = localDateTimeToUtc(
      localDate,
      schedule.localStartTime,
      timezone,
    );
    const endsAtUtc = localDateTimeToUtc(
      localDate,
      schedule.localEndTime,
      timezone,
    );
    if (
      startsAtUtc >= endsAtUtc ||
      (batch.startDate && endsAtUtc < batch.startDate) ||
      (batch.endDate && startsAtUtc > batch.endDate) ||
      (schedule.effectiveFrom && endsAtUtc < schedule.effectiveFrom) ||
      (schedule.effectiveTo && startsAtUtc > schedule.effectiveTo)
    ) {
      throw new NotFoundException('Schedule occurrence not found.');
    }
    const delivery = getScheduleDelivery(schedule);
    getJoinMeetingUrl(new Date(), { startsAtUtc, endsAtUtc }, delivery);

    await tx.classSession.createMany({
      data: {
        classId,
        scheduleId,
        scheduleLocalDate: localDate,
        localDate,
        timezone,
        startsAtUtc,
        endsAtUtc,
        ...delivery,
      },
      skipDuplicates: true,
    });
    const created = await findOccurrence();
    if (!created) {
      throw new ConflictException({
        code: 'SESSION_NOT_JOINABLE',
        message: 'This schedule occurrence is no longer available.',
      });
    }
    return created;
  }

  async joinClassSession(
    classId: string,
    input: JoinClassSessionInput,
    actor: RequestActor,
  ) {
    const { sessionId, scheduleId, localDate } = input;
    if (sessionId ? scheduleId || localDate : !scheduleId || !localDate) {
      throw new BadRequestException(
        'Select a session or a recurring occurrence to join.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const enrollment = await tx.classEnrollment.findFirst({
        where: {
          classId,
          studentId: actor.id,
          status: ClassEnrollmentStatus.ACTIVE,
          classBatch: { status: ClassBatchStatus.Published },
        },
        select: {
          classBatch: { select: { startDate: true, endDate: true } },
        },
      });
      if (!enrollment) {
        throw new ForbiddenException(
          'You need an active enrollment to join this class session.',
        );
      }

      const candidate = sessionId
        ? await tx.classSession.findFirst({
            where: { id: sessionId, classId },
            include: joinScheduleInclude,
          })
        : await this.resolveJoinOccurrence(
            tx,
            classId,
            scheduleId!,
            localDate!,
            enrollment.classBatch,
          );
      if (!candidate) throw new NotFoundException('Class session not found.');

      await this.lockAttendanceSession(tx, candidate.id);
      const session = await tx.classSession.findUniqueOrThrow({
        where: { id: candidate.id },
        include: joinScheduleInclude,
      });
      const now = new Date();
      const meetingUrl = getJoinMeetingUrl(
        now,
        session,
        getSessionDelivery(session, session.schedule),
      );
      const selector = { classSessionId: session.id, studentId: actor.id };
      const where = { classSessionId_studentId: selector };
      let record = await tx.attendanceRecord.findUnique({ where });
      if (
        session.autoAttendance &&
        !session.isLocked &&
        (!record || record.status === AttendanceStatus.UNMARKED)
      ) {
        const previousStatus = record?.status ?? null;
        const status =
          now.getTime() > session.startsAtUtc.getTime() + session.lateAfterMinutes * 60_000
            ? AttendanceStatus.LATE
            : AttendanceStatus.PRESENT;
        const mark = {
          status,
          joinedAt: record?.joinedAt ?? now,
          markedAt: now,
          markedById: null,
          markedSource: AttendanceMarkedSource.AUTO_JOIN_LINK,
        };
        record = await tx.attendanceRecord.upsert({
          where,
          create: { ...selector, ...mark },
          update: mark,
        });
        await tx.attendanceChange.create({
          data: {
            ...selector,
            attendanceRecordId: record.id,
            actorId: actor.id,
            previousStatus,
            newStatus: status,
            reason: 'Auto-marked through the online session join link.',
            changedAt: now,
          },
        });
      }
      return {
        sessionId: session.id,
        meetingUrl,
        attendanceStatus: record?.status ?? AttendanceStatus.UNMARKED,
        joinedAt: record?.joinedAt?.toISOString() ?? null,
        markedSource: record?.markedSource ?? null,
      };
    });
  }

  private parseWindowDates(fromRaw?: string, toRaw?: string): {
    fromDate: Date;
    toDate: Date;
    fromYmd: string;
    toYmd: string;
  } {
    const now = new Date();
    const defaultFrom = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0),
    );
    const defaultTo = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59),
    );

    const fromDate = fromRaw
      ? /^\d{4}-\d{2}-\d{2}$/.test(fromRaw.trim())
        ? new Date(`${fromRaw.trim()}T00:00:00.000Z`)
        : new Date(fromRaw)
      : defaultFrom;

    const toDate = toRaw
      ? /^\d{4}-\d{2}-\d{2}$/.test(toRaw.trim())
        ? new Date(`${toRaw.trim()}T23:59:59.999Z`)
        : new Date(toRaw)
      : defaultTo;

    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
      throw new BadRequestException('Invalid date range parameters.');
    }
    if (fromDate.getTime() > toDate.getTime()) {
      throw new BadRequestException('Start date must not be after end date.');
    }

    const maxSpanMs = 120 * 24 * 60 * 60 * 1000;
    if (toDate.getTime() - fromDate.getTime() > maxSpanMs) {
      throw new BadRequestException(
        'Session query/generation range cannot exceed 120 days.',
      );
    }

    const fromYmd = fromDate.toISOString().slice(0, 10);
    const toYmd = toDate.toISOString().slice(0, 10);
    return { fromDate, toDate, fromYmd, toYmd };
  }

  /**
   * Materializes recurring schedule occurrences into `class_sessions` idempotently
   * using the `(classId, startsAtUtc)` unique constraint.
   */
  private async materializeScheduleSessionsInWindow(
    classId: string,
    fromDate: Date,
    toDate: Date,
  ): Promise<number> {
    const batch = await this.prisma.classBatch.findUnique({
      where: { id: classId },
      include: {
        schedules: true,
      },
    });
    if (!batch || !batch.schedules || batch.schedules.length === 0) {
      return 0;
    }

    const dayMs = 24 * 60 * 60 * 1000;
    const startCursor = new Date(
      Date.UTC(
        fromDate.getUTCFullYear(),
        fromDate.getUTCMonth(),
        fromDate.getUTCDate(),
        12,
        0,
        0,
      ),
    );
    const endCursor = new Date(
      Date.UTC(
        toDate.getUTCFullYear(),
        toDate.getUTCMonth(),
        toDate.getUTCDate(),
        12,
        0,
        0,
      ),
    );
    const sourceDateWindow = {
      gte: new Date(startCursor.getTime() - dayMs).toISOString().slice(0, 10),
      lte: new Date(endCursor.getTime() + dayMs).toISOString().slice(0, 10),
    };
    // Include soft-deleted sessions so schedule sync leaves their slots reserved.
    const existing = await this.prisma.classSession.findMany({
      where: {
        classId,
        scheduleId: { in: batch.schedules.map((schedule) => schedule.id) },
        OR: [
          { scheduleLocalDate: sourceDateWindow },
          { scheduleLocalDate: null, localDate: sourceDateWindow },
        ],
      },
      select: { scheduleId: true, scheduleLocalDate: true, localDate: true },
    });
    const existingKeys = new Set(
      existing.map(
        (session) => session.scheduleId + ':' + (session.scheduleLocalDate ?? session.localDate),
      ),
    );
    const sessions: Prisma.ClassSessionCreateManyInput[] = [];

    for (
      let cursorMs = startCursor.getTime();
      cursorMs <= endCursor.getTime();
      cursorMs += dayMs
    ) {
      const probeDate = new Date(cursorMs);
      for (const sched of batch.schedules) {
        const tz = sched.timezone || 'Asia/Colombo';
        const { ymd, weekday } = getZonedDateInfo(probeDate, tz);
        if (weekday !== sched.weekday) continue;
        if (existingKeys.has(sched.id + ':' + ymd)) continue;

        if (batch.startDate) {
          const batchStartYmd = getZonedDateInfo(batch.startDate, tz).ymd;
          if (ymd < batchStartYmd) continue;
        }
        if (batch.endDate) {
          const batchEndYmd = getZonedDateInfo(batch.endDate, tz).ymd;
          if (ymd > batchEndYmd) continue;
        }
        if (sched.effectiveFrom) {
          const effFromYmd = getZonedDateInfo(sched.effectiveFrom, tz).ymd;
          if (ymd < effFromYmd) continue;
        }
        if (sched.effectiveTo) {
          const effToYmd = getZonedDateInfo(sched.effectiveTo, tz).ymd;
          if (ymd > effToYmd) continue;
        }

        const startHhmm =
          sched.localStartTime || (sched as any).startTime || '09:00';
        const endHhmm =
          sched.localEndTime || (sched as any).endTime || '11:00';
        const startsAtUtc = localDateTimeToUtc(ymd, startHhmm, tz);
        const endsAtUtc = localDateTimeToUtc(ymd, endHhmm, tz);

        sessions.push({
          classId,
          scheduleId: sched.id,
          scheduleLocalDate: ymd,
          startsAtUtc,
          endsAtUtc,
          localDate: ymd,
          timezone: tz,
          status: ClassSessionStatus.SCHEDULED,
          ...getScheduleDelivery(sched),
        });
      }
    }

    if (sessions.length === 0) return 0;
    const result = await this.prisma.classSession.createMany({
      data: sessions,
      skipDuplicates: true,
    });
    return result.count;
  }

  async createOrGenerateSessions(
    classId: string,
    dto: CreateClassSessionDto,
    actor: RequestActor,
  ) {
    await this.classesService.requireWriteAccess(classId, actor);

    if (dto.generateFromSchedule) {
      const { fromDate, toDate, fromYmd, toYmd } = this.parseWindowDates(
        dto.from,
        dto.to,
      );
      const generatedCount = await this.materializeScheduleSessionsInWindow(
        classId,
        fromDate,
        toDate,
      );

      void this.auditService.log({
        action: AuditAction.CREATE,
        subject: 'CLASSES',
        targetId: classId,
        description: `Generated ${generatedCount} class session(s) for window ${fromYmd}..${toYmd}`,
        actor: { id: actor.id, email: actor.email, role: String(actor.role) },
      });

      const listing = await this.listClassSessions(
        classId,
        { from: fromYmd, to: toYmd, autoGenerate: false },
        actor,
      );

      return {
        mode: 'GENERATED',
        generatedCount,
        ...listing,
      };
    }

    const timing = resolveSessionTime(dto);
    const schedule = dto.scheduleId
      ? await this.prisma.classSchedule.findFirst({
          where: { id: dto.scheduleId, classId },
          select: { id: true, locationType: true, locationValue: true },
        })
      : null;
    if (dto.scheduleId && !schedule) {
      throw new NotFoundException('Schedule slot not found for this class.');
    }
    const delivery = getEditedDelivery(dto, getScheduleDelivery(schedule));
    await this.validateReplayResource(classId, dto.replayResourceId);
    const data = {
      classId,
      scheduleId: schedule?.id ?? null,
      scheduleLocalDate: schedule ? timing.localDate : null,
      ...timing,
      ...delivery,
      autoAttendance: dto.autoAttendance ?? undefined,
      joinEarlyMinutes: dto.joinEarlyMinutes ?? undefined,
      lateAfterMinutes: dto.lateAfterMinutes ?? undefined,
      replayResourceId: dto.replayResourceId,
      status: ClassSessionStatus.SCHEDULED,
      title: toJsonOrNull(dto.title),
    };
    const include = {
      schedule: { select: { locationType: true, locationValue: true } },
    } satisfies Prisma.ClassSessionInclude;
    const legacyUtcRequest =
      !dto.date &&
      !dto.startTime &&
      !dto.endTime &&
      dto.mode === undefined &&
      dto.meetingUrl === undefined &&
      dto.location === undefined &&
      dto.autoAttendance == null &&
      dto.joinEarlyMinutes == null &&
      dto.lateAfterMinutes == null &&
      dto.replayResourceId === undefined;
    let session;
    try {
      session = legacyUtcRequest
        ? await this.prisma.classSession.upsert({
            where: {
              classId_startsAtUtc: { classId, startsAtUtc: timing.startsAtUtc },
              deletedAt: null,
            },
            create: data,
            update: {
              endsAtUtc: timing.endsAtUtc,
              localDate: timing.localDate,
              timezone: timing.timezone,
              title: data.title,
            },
            include,
          })
        : await this.prisma.classSession.create({ data, include });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(
          'A session already occupies this start time or recurring occurrence. Edit the active session or ask an administrator to restore a deleted session.',
        );
      }
      throw error;
    }

    void this.auditService.log({
      action: AuditAction.CREATE,
      subject: 'CLASSES',
      targetId: session.id,
      description: `Created manual class session on ${session.localDate}`,
      actor: { id: actor.id, email: actor.email, role: String(actor.role) },
    });

    const { schedule: linkedSchedule, ...result } = session;
    return { ...result, ...getSessionDelivery(session, linkedSchedule) };
  }

  async listClassSessions(
    classId: string,
    query: ListClassSessionsQueryDto,
    actor: RequestActor,
  ) {
    if (query.deletedOnly && !isPlatformOwner(actor)) {
      throw new ForbiddenException('Only platform administrators can view deleted sessions.');
    }

    // Allow teacher read access OR active student enrollment in this class
    let isTeacherView = false;
    try {
      await this.classesService.requireTeacherReadAccess(classId, actor);
      isTeacherView = true;
    } catch (err) {
      const activeEnrollment = await this.prisma.classEnrollment.findUnique({
        where: {
          classId_studentId: {
            classId,
            studentId: actor.id,
          },
        },
        select: { status: true, classBatch: { select: { status: true } } },
      });
      if (
        !activeEnrollment ||
        activeEnrollment.status !== ClassEnrollmentStatus.ACTIVE ||
        activeEnrollment.classBatch.status === ClassBatchStatus.Draft
      ) {
        throw err;
      }
    }

    const { fromDate, toDate, fromYmd, toYmd } = this.parseWindowDates(
      query.from,
      query.to,
    );

    if (isTeacherView && !query.deletedOnly && query.autoGenerate !== false) {
      await this.materializeScheduleSessionsInWindow(
        classId,
        fromDate,
        toDate,
      );
    }

    const activeStudentCount = await this.prisma.classEnrollment.count({
      where: {
        classId,
        status: ClassEnrollmentStatus.ACTIVE,
      },
    });

    const sessions = await this.prisma.classSession.findMany({
      where: {
        classId,
        deletedAt: query.deletedOnly ? { not: null } : null,
        localDate: {
          gte: fromYmd,
          lte: toYmd,
        },
        ...(query.status ? { status: query.status } : {}),
      },
      include: {
        schedule: {
          select: {
            id: true,
            weekday: true,
            localStartTime: true,
            localEndTime: true,
            locationType: true,
            locationValue: true,
          },
        },
        attendanceRecords: {
          select: {
            status: true,
          },
        },
      },
      orderBy: [{ startsAtUtc: 'asc' }],
    });

    const formatted = sessions.map((session) => {
      const delivery = getSessionDelivery(session, session.schedule);
      let present = 0;
      let late = 0;
      let absent = 0;
      let excused = 0;
      let explicitUnmarked = 0;

      for (const rec of session.attendanceRecords) {
        if (rec.status === AttendanceStatus.PRESENT) present += 1;
        else if (rec.status === AttendanceStatus.LATE) late += 1;
        else if (rec.status === AttendanceStatus.ABSENT) absent += 1;
        else if (rec.status === AttendanceStatus.EXCUSED) excused += 1;
        else explicitUnmarked += 1;
      }

      const markedNonUnmarked = present + late + absent + excused;
      const unmarked = Math.max(
        explicitUnmarked,
        Math.max(0, activeStudentCount - markedNonUnmarked),
      );
      const metrics = computeAttendanceMetrics({
        present,
        late,
        absent,
        excused,
        unmarked,
      });

      return {
        id: session.id,
        classId: session.classId,
        scheduleId: session.scheduleId,
        schedule: isTeacherView ? session.schedule : session.schedule && {
          ...session.schedule,
          locationValue: getScheduleDelivery(session.schedule).location,
        },
        startsAtUtc: session.startsAtUtc.toISOString(),
        endsAtUtc: session.endsAtUtc.toISOString(),
        localDate: session.localDate,
        timezone: session.timezone,
        status: session.status,
        title: session.title as Record<string, string> | null,
        ...delivery,
        meetingUrl: isTeacherView ? delivery.meetingUrl : null,
        canJoinOnline: !session.deletedAt && session.status !== ClassSessionStatus.CANCELLED && Boolean(delivery.meetingUrl),
        joinOpensAtUtc: getJoinOpensAt(session.startsAtUtc, session.joinEarlyMinutes).toISOString(),
        autoAttendance: session.autoAttendance && delivery.mode !== ClassLocationType.PHYSICAL,
        joinEarlyMinutes: session.joinEarlyMinutes,
        lateAfterMinutes: session.lateAfterMinutes,
        cancellationReason: session.cancellationReason,
        isLocked: session.isLocked,
        deletedAt: session.deletedAt?.toISOString() ?? null,
        createdAt: session.createdAt.toISOString(),
        updatedAt: session.updatedAt.toISOString(),
        counts: metrics,
      };
    });

    return {
      classId,
      from: fromYmd,
      to: toYmd,
      activeStudentCount,
      sessions: formatted,
    };
  }

  async updateClassSession(
    classId: string,
    sessionId: string,
    dto: UpdateClassSessionDto,
    actor: RequestActor,
  ) {
    await this.classesService.requireWriteAccess(classId, actor);

    const session = await this.prisma.classSession.findUnique({
      where: { id: sessionId, classId, deletedAt: null },
      include: {
        schedule: { select: { locationType: true, locationValue: true } },
      },
    });
    if (!session) {
      throw new NotFoundException('Class session not found in this batch.');
    }

    if (dto.status === ClassSessionStatus.CANCELLED) {
      const reason =
        dto.cancellationReason?.trim() || session.cancellationReason?.trim();
      if (!reason) {
        throw new BadRequestException(
          'A cancellation reason is required when cancelling a class session.',
        );
      }
    }

    const changesTiming =
      dto.date || dto.startTime || dto.endTime || dto.timezone || dto.startsAtUtc || dto.endsAtUtc;
    const timing = changesTiming ? resolveSessionTime(dto, session) : undefined;
    const changesDelivery = dto.mode || dto.meetingUrl !== undefined || dto.location !== undefined;
    const delivery = changesDelivery
      ? getEditedDelivery(dto, getSessionDelivery(session, session.schedule))
      : undefined;
    await this.validateReplayResource(classId, dto.replayResourceId);

    let updated;
    try {
      updated = await this.prisma.classSession.update({
        where: { id: sessionId, classId, deletedAt: null },
        data: {
          ...(dto.status ? { status: dto.status } : {}),
          ...(dto.title !== undefined ? { title: toJsonOrNull(dto.title) } : {}),
          ...(dto.cancellationReason !== undefined
            ? { cancellationReason: dto.cancellationReason?.trim() || null }
            : {}),
          ...(dto.isLocked !== undefined ? { isLocked: dto.isLocked } : {}),
          ...timing,
          ...(timing && session.scheduleId && timing.localDate !== session.localDate
            ? { scheduleLocalDate: session.scheduleLocalDate ?? session.localDate }
            : {}),
          ...delivery,
          autoAttendance: dto.autoAttendance ?? undefined,
          joinEarlyMinutes: dto.joinEarlyMinutes ?? undefined,
          lateAfterMinutes: dto.lateAfterMinutes ?? undefined,
          replayResourceId: dto.replayResourceId,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new NotFoundException('Class session not found in this batch.');
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('A session already exists for this start time or recurring occurrence.');
      }
      throw error;
    }

    void this.auditService.log({
      action: AuditAction.UPDATE,
      subject: 'CLASSES',
      targetId: sessionId,
      description: `Updated class session ${sessionId} (${updated.status})`,
      actor: { id: actor.id, email: actor.email, role: String(actor.role) },
    });

    return { ...updated, ...getSessionDelivery(updated, session.schedule) };
  }

  deleteClassSession(classId: string, sessionId: string, actor: RequestActor) {
    return this.setClassSessionDeletedAt(classId, sessionId, new Date(), actor);
  }

  async restoreClassSession(classId: string, sessionId: string, actor: RequestActor) {
    if (!isPlatformOwner(actor)) {
      throw new ForbiddenException('Only platform administrators can restore deleted sessions.');
    }
    return this.setClassSessionDeletedAt(classId, sessionId, null, actor);
  }

  private async setClassSessionDeletedAt(
    classId: string,
    sessionId: string,
    deletedAt: Date | null,
    actor: RequestActor,
  ) {
    await this.classesService.requireWriteAccess(classId, actor);
    const requiresUnlockedSession = deletedAt !== null && !isPlatformOwner(actor);

    const { session, changed } = await this.prisma.$transaction(async (tx) => {
      const result = await tx.classSession.updateMany({
        where: {
          id: sessionId,
          classId,
          deletedAt: deletedAt ? null : { not: null },
          ...(requiresUnlockedSession ? { isLocked: false } : {}),
        },
        data: { deletedAt },
      });
      const session = await tx.classSession.findFirst({
        where: { id: sessionId, classId },
        select: { id: true, deletedAt: true, isLocked: true },
      });
      if (!session) throw new NotFoundException('Class session not found in this batch.');
      if (!result.count && requiresUnlockedSession && session.isLocked) {
        throw new ForbiddenException('Only platform administrators can delete a locked session.');
      }
      return { session, changed: result.count > 0 };
    });

    if (changed) {
      void this.auditService.log({
        action: deletedAt ? AuditAction.DELETE : AuditAction.UPDATE,
        subject: 'CLASSES',
        targetId: sessionId,
        description: deletedAt ? 'Soft-deleted class session' : 'Restored class session',
        actor: { id: actor.id, email: actor.email, role: String(actor.role) },
      });
    }
    return { id: session.id, deletedAt: session.deletedAt };
  }

  async getSessionAttendance(sessionId: string, actor: RequestActor) {
    const session = await this.prisma.classSession.findUnique({
      where: { id: sessionId, deletedAt: null },
      include: {
        classBatch: {
          select: {
            id: true,
            title: true,
            grade: true,
            subject: true,
          },
        },
        schedule: {
          select: {
            id: true,
            weekday: true,
            localStartTime: true,
            localEndTime: true,
            locationType: true,
            locationValue: true,
          },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('Class session not found.');
    }

    await this.classesService.requireTeacherReadAccess(session.classId, actor);

    const [enrollments, existingRecords, changes] = await Promise.all([
      this.prisma.classEnrollment.findMany({
        where: {
          classId: session.classId,
          status: {
            in: [
              ClassEnrollmentStatus.ACTIVE,
              ClassEnrollmentStatus.SUSPENDED,
            ],
          },
        },
        include: {
          student: {
            select: {
              id: true,
              email: true,
              name: true,
              firstName: true,
              lastName: true,
            },
          },
        },
        orderBy: [{ createdAt: 'asc' }],
      }),
      this.prisma.attendanceRecord.findMany({
        where: { classSessionId: sessionId },
        include: {
          student: {
            select: {
              id: true,
              email: true,
              name: true,
              firstName: true,
              lastName: true,
            },
          },
          markedBy: {
            select: {
              id: true,
              email: true,
              name: true,
              firstName: true,
              lastName: true,
            },
          },
        },
      }),
      this.prisma.attendanceChange.findMany({
        where: { classSessionId: sessionId },
        include: {
          student: {
            select: {
              id: true,
              email: true,
              name: true,
              firstName: true,
              lastName: true,
            },
          },
          actor: {
            select: {
              id: true,
              email: true,
              name: true,
              firstName: true,
              lastName: true,
            },
          },
        },
        orderBy: [{ changedAt: 'desc' }],
        take: 100,
      }),
    ]);

    const recordByStudentId = new Map(
      existingRecords.map((rec) => [rec.studentId, rec]),
    );

    const studentsMap = new Map<
      string,
      {
        studentId: string;
        name: string;
        email: string;
        studentCode: string | null;
        enrollmentStatus: ClassEnrollmentStatus | 'HISTORICAL';
        recordId: string | null;
        status: AttendanceStatus;
        note: string | null;
        markedAt: string | null;
        markedBy: { id: string; name: string; email: string } | null;
        joinedAt: string | null;
        markedSource: AttendanceMarkedSource | null;
      }
    >();

    for (const enrollment of enrollments) {
      const rec = recordByStudentId.get(enrollment.studentId);
      studentsMap.set(enrollment.studentId, {
        studentId: enrollment.studentId,
        name: formatStudentDisplayName(enrollment.student),
        email: enrollment.student?.email || '',
        studentCode: enrollment.studentCode || null,
        enrollmentStatus: enrollment.status,
        recordId: rec?.id || null,
        status: rec?.status || AttendanceStatus.UNMARKED,
        note: rec?.note || null,
        markedAt: rec?.markedAt ? rec.markedAt.toISOString() : null,
        joinedAt: rec?.joinedAt?.toISOString() ?? null,
        markedSource: rec?.markedSource ?? null,
        markedBy: rec?.markedBy
          ? {
              id: rec.markedBy.id,
              name: formatStudentDisplayName(rec.markedBy),
              email: rec.markedBy.email,
            }
          : null,
      });
    }

    for (const rec of existingRecords) {
      if (!studentsMap.has(rec.studentId)) {
        studentsMap.set(rec.studentId, {
          studentId: rec.studentId,
          name: formatStudentDisplayName(rec.student),
          email: rec.student?.email || '',
          studentCode: null,
          enrollmentStatus: 'HISTORICAL',
          recordId: rec.id,
          status: rec.status,
          note: rec.note || null,
          markedAt: rec.markedAt.toISOString(),
          joinedAt: rec.joinedAt?.toISOString() ?? null,
          markedSource: rec.markedSource ?? null,
          markedBy: rec.markedBy
            ? {
                id: rec.markedBy.id,
                name: formatStudentDisplayName(rec.markedBy),
                email: rec.markedBy.email,
              }
            : null,
        });
      }
    }

    const roster = Array.from(studentsMap.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    const counts: AttendanceCounts = {
      present: 0,
      late: 0,
      absent: 0,
      excused: 0,
      unmarked: 0,
    };

    for (const item of roster) {
      if (item.status === AttendanceStatus.PRESENT) counts.present += 1;
      else if (item.status === AttendanceStatus.LATE) counts.late += 1;
      else if (item.status === AttendanceStatus.ABSENT) counts.absent += 1;
      else if (item.status === AttendanceStatus.EXCUSED) counts.excused += 1;
      else counts.unmarked += 1;
    }

    return {
      session: {
        id: session.id,
        classId: session.classId,
        classBatch: session.classBatch,
        schedule: session.schedule,
        startsAtUtc: session.startsAtUtc.toISOString(),
        endsAtUtc: session.endsAtUtc.toISOString(),
        localDate: session.localDate,
        timezone: session.timezone,
        status: session.status,
        title: session.title as Record<string, string> | null,
        ...getSessionDelivery(session, session.schedule),
        autoAttendance: session.autoAttendance,
        joinEarlyMinutes: session.joinEarlyMinutes,
        lateAfterMinutes: session.lateAfterMinutes,
        replayResourceId: session.replayResourceId,
        cancellationReason: session.cancellationReason,
        isLocked: session.isLocked,
      },
      summary: computeAttendanceMetrics(counts),
      roster,
      auditLog: changes.map((ch) => ({
        id: ch.id,
        attendanceRecordId: ch.attendanceRecordId,
        studentId: ch.studentId,
        studentName: formatStudentDisplayName(ch.student),
        studentEmail: ch.student?.email || '',
        actor: ch.actor
          ? {
              id: ch.actor.id,
              name: formatStudentDisplayName(ch.actor),
              email: ch.actor.email,
            }
          : null,
        previousStatus: ch.previousStatus,
        newStatus: ch.newStatus,
        reason: ch.reason,
        changedAt: ch.changedAt.toISOString(),
      })),
    };
  }

  /**
   * Idempotently saves attendance for a session inside a single database transaction
   * and writes an `AttendanceChange` audit entry whenever a student's status changes.
   */
  async putSessionAttendance(
    sessionId: string,
    dto: PutSessionAttendanceDto,
    actor: RequestActor,
  ) {
    const session = await this.prisma.classSession.findUnique({
      where: { id: sessionId, deletedAt: null },
    });
    if (!session) {
      throw new NotFoundException('Class session not found.');
    }

    await this.classesService.requireWriteAccess(session.classId, actor);

    if (session.status === ClassSessionStatus.CANCELLED) {
      throw new BadRequestException(
        'Cannot mark attendance for a cancelled class session.',
      );
    }

    if (session.isLocked && actor.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException(
        'This class session attendance is locked. Only a Super Admin can modify locked attendance.',
      );
    }

    // Deduplicate payload by studentId (last item wins if duplicated in request)
    const dedupedByStudent = new Map<
      string,
      { studentId: string; status: AttendanceStatus; note?: string | null }
    >();
    for (const item of dto.records || []) {
      dedupedByStudent.set(item.studentId, item);
    }
    const items = Array.from(dedupedByStudent.values());

    if (items.length === 0) {
      return this.getSessionAttendance(sessionId, actor);
    }

    const studentIds = items.map((i) => i.studentId);

    const trimmedReason = dto.reason?.trim() || null;

    await this.prisma.$transaction(async (tx) => {
      const freshSession = await this.lockAttendanceSession(tx, sessionId);
      if (freshSession.status === ClassSessionStatus.CANCELLED) {
        throw new BadRequestException(
          'Cannot mark attendance for a cancelled class session.',
        );
      }
      if (freshSession.isLocked && actor.role !== Role.SUPER_ADMIN) {
        throw new ForbiddenException(
          'This class session attendance is locked. Only a Super Admin can modify locked attendance.',
        );
      }
      const [validEnrollments, existingRecords] = await Promise.all([
        tx.classEnrollment.findMany({
          where: {
            classId: session.classId,
            studentId: { in: studentIds },
            status: {
              in: [
                ClassEnrollmentStatus.ACTIVE,
                ClassEnrollmentStatus.SUSPENDED,
              ],
            },
          },
          select: { studentId: true },
        }),
        tx.attendanceRecord.findMany({
          where: {
            classSessionId: sessionId,
            studentId: { in: studentIds },
          },
        }),
      ]);
      const allowedStudentIds = new Set<string>([
        ...validEnrollments.map((e) => e.studentId),
        ...existingRecords.map((r) => r.studentId),
      ]);
      for (const sid of studentIds) {
        if (!allowedStudentIds.has(sid)) {
          throw new BadRequestException(
            `Student ${sid} does not belong to this class batch roster.`,
          );
        }
      }
      const existingByStudent = new Map(existingRecords.map((r) => [r.studentId, r]));
      const now = new Date();
      for (const item of items) {
        const prev = existingByStudent.get(item.studentId);
        // A loaded roster can still contain a blank row after a student joins.
        if (
          prev?.markedSource === AttendanceMarkedSource.AUTO_JOIN_LINK &&
          item.status === AttendanceStatus.UNMARKED &&
          !item.note?.trim() &&
          !trimmedReason
        ) {
          continue;
        }
        const note =
          item.note !== undefined
            ? item.note?.trim() || null
            : prev?.note || null;

        const upserted = await tx.attendanceRecord.upsert({
          where: {
            classSessionId_studentId: {
              classSessionId: sessionId,
              studentId: item.studentId,
            },
          },
          create: {
            classSessionId: sessionId,
            studentId: item.studentId,
            status: item.status,
            note,
            markedById: actor.id,
            markedAt: now,
          },
          update: {
            status: item.status,
            note,
            // Bulk save includes unchanged rows, so keep their auto source.
            ...(prev?.markedSource !== AttendanceMarkedSource.AUTO_JOIN_LINK ||
            prev.status !== item.status
              ? {
                  markedSource: AttendanceMarkedSource.MANUAL,
                  markedById: actor.id,
                  markedAt: now,
                }
              : {}),
          },
        });

        const statusChanged = prev
          ? prev.status !== item.status
          : item.status !== AttendanceStatus.UNMARKED;

        if (statusChanged) {
          await tx.attendanceChange.create({
            data: {
              attendanceRecordId: upserted.id,
              classSessionId: sessionId,
              studentId: item.studentId,
              actorId: actor.id,
              previousStatus: prev?.status ?? null,
              newStatus: item.status,
              reason: trimmedReason,
              changedAt: now,
            },
          });
        }
      }

      if (
        dto.markSessionCompleted !== false &&
        freshSession.status === ClassSessionStatus.SCHEDULED
      ) {
        await tx.classSession.update({
          where: { id: sessionId },
          data: { status: ClassSessionStatus.COMPLETED },
        });
      }
    });

    void this.auditService.log({
      action: AuditAction.UPDATE,
      subject: 'CLASSES',
      targetId: sessionId,
      description: `Marked attendance for ${items.length} student(s) in session ${sessionId}`,
      actor: { id: actor.id, email: actor.email, role: String(actor.role) },
    });

    return this.getSessionAttendance(sessionId, actor);
  }

  async getClassAttendanceSummary(
    classId: string,
    query: ClassMonthlyAttendanceQueryDto,
    actor: RequestActor,
  ) {
    const batch = await this.classesService.requireTeacherReadAccess(
      classId,
      actor,
    );

    let localDateFilter: Prisma.StringFilter | undefined;
    if (query.month) {
      localDateFilter = { startsWith: query.month };
    } else if (query.from || query.to) {
      const { fromYmd, toYmd } = this.parseWindowDates(query.from, query.to);
      localDateFilter = { gte: fromYmd, lte: toYmd };
    }

    const [sessions, enrollments] = await Promise.all([
      this.prisma.classSession.findMany({
        where: {
          classId,
          deletedAt: null,
          ...(localDateFilter ? { localDate: localDateFilter } : {}),
        },
        include: {
          attendanceRecords: true,
          schedule: { select: { locationType: true, locationValue: true } },
        },
        orderBy: [{ startsAtUtc: 'asc' }],
      }),
      this.prisma.classEnrollment.findMany({
        where: {
          classId,
          status: {
            in: [
              ClassEnrollmentStatus.ACTIVE,
              ClassEnrollmentStatus.SUSPENDED,
            ],
          },
        },
        include: {
          student: {
            select: {
              id: true,
              email: true,
              name: true,
              firstName: true,
              lastName: true,
            },
          },
        },
        orderBy: [{ createdAt: 'asc' }],
      }),
    ]);

    const nonCancelledSessions = sessions.filter(
      (s) => s.status !== ClassSessionStatus.CANCELLED,
    );

    const students = enrollments
      .map((enrollment) => {
        const counts: AttendanceCounts = {
          present: 0,
          late: 0,
          absent: 0,
          excused: 0,
          unmarked: 0,
        };

        const sessionStatuses: Record<string, AttendanceStatus> = {};

        for (const sess of sessions) {
          const rec = sess.attendanceRecords.find(
            (r) => r.studentId === enrollment.studentId,
          );
          const status = rec?.status ?? AttendanceStatus.UNMARKED;
          sessionStatuses[sess.id] = status;

          if (sess.status === ClassSessionStatus.CANCELLED) {
            continue;
          }

          if (status === AttendanceStatus.PRESENT) counts.present += 1;
          else if (status === AttendanceStatus.LATE) counts.late += 1;
          else if (status === AttendanceStatus.ABSENT) counts.absent += 1;
          else if (status === AttendanceStatus.EXCUSED) counts.excused += 1;
          else counts.unmarked += 1;
        }

        const metrics = computeAttendanceMetrics(counts);

        return {
          studentId: enrollment.studentId,
          name: formatStudentDisplayName(enrollment.student),
          email: enrollment.student?.email || '',
          studentCode: enrollment.studentCode || null,
          enrollmentStatus: enrollment.status,
          ...metrics,
          sessionStatuses,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const studentsWithEligible = students.filter(
      (s) => s.attendancePercentage !== null,
    );
    const averageAttendancePercentage =
      studentsWithEligible.length > 0
        ? Math.round(
            studentsWithEligible.reduce(
              (acc, s) => acc + (s.attendancePercentage ?? 0),
              0,
            ) / studentsWithEligible.length,
          )
        : null;

    return {
      classId,
      classTitle: batch.title as Record<string, string>,
      month: query.month || null,
      formulaNote: ATTENDANCE_FORMULA_NOTE,
      totals: {
        totalSessions: sessions.length,
        activeSessions: nonCancelledSessions.length,
        completedSessions: sessions.filter(
          (s) => s.status === ClassSessionStatus.COMPLETED,
        ).length,
        cancelledSessions: sessions.filter(
          (s) => s.status === ClassSessionStatus.CANCELLED,
        ).length,
        studentCount: students.length,
        averageAttendancePercentage,
      },
      sessions: sessions.map((s) => ({
        id: s.id,
        localDate: s.localDate,
        startsAtUtc: s.startsAtUtc.toISOString(),
        endsAtUtc: s.endsAtUtc.toISOString(),
        status: s.status,
        title: s.title as Record<string, string> | null,
        ...getSessionDelivery(s, s.schedule),
      })),
      students,
    };
  }

  async exportClassAttendanceCsv(
    classId: string,
    query: ClassMonthlyAttendanceQueryDto,
    actor: RequestActor,
  ): Promise<{ fileName: string; csv: string }> {
    const summary = await this.getClassAttendanceSummary(classId, query, actor);
    const sessionColumns = summary.sessions.filter(
      (s) => s.status !== ClassSessionStatus.CANCELLED,
    );

    const headers = [
      'Student Name',
      'Email',
      'Student Code',
      'Present',
      'Late',
      'Absent',
      'Excused',
      'Unmarked',
      'Attended (Present+Late)',
      'Eligible (Present+Late+Absent)',
      'Attendance %',
      ...sessionColumns.map((s) => `${s.localDate}`),
    ];

    const rows = summary.students.map((st) => [
      st.name,
      st.email,
      st.studentCode || '',
      st.present,
      st.late,
      st.absent,
      st.excused,
      st.unmarked,
      st.attended,
      st.eligible,
      st.attendancePercentage !== null ? `${st.attendancePercentage}%` : 'N/A',
      ...sessionColumns.map(
        (sess) => st.sessionStatuses[sess.id] || AttendanceStatus.UNMARKED,
      ),
    ]);

    const lines = [
      headers.map(escapeCsvCell).join(','),
      ...rows.map((r) => r.map(escapeCsvCell).join(',')),
    ];

    const periodSuffix = query.month || 'all';
    const safeCode = classId.slice(0, 8).replace(/[^a-zA-Z0-9_-]/g, '-');
    return {
      fileName: `attendance-${safeCode}-${periodSuffix}.csv`,
      csv: lines.join('\r\n'),
    };
  }

  async getStudentAttendance(
    actor: RequestActor,
    query: StudentAttendanceQueryDto,
  ) {
    if (query.classId) {
      const enrollment = await this.prisma.classEnrollment.findUnique({
        where: {
          classId_studentId: {
            classId: query.classId,
            studentId: actor.id,
          },
        },
      });
      if (!enrollment || enrollment.status !== ClassEnrollmentStatus.ACTIVE) {
        throw new ForbiddenException(
          'You do not have an active enrollment in this class batch.',
        );
      }
    }

    const enrollments = await this.prisma.classEnrollment.findMany({
      where: {
        studentId: actor.id,
        status: ClassEnrollmentStatus.ACTIVE,
        ...(query.classId ? { classId: query.classId } : {}),
      },
      include: {
        classBatch: {
          include: {
            course: {
              select: {
                id: true,
                title: true,
              },
            },
            primaryTeacher: {
              select: {
                id: true,
                email: true,
                name: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
      orderBy: [{ joinedAt: 'desc' }, { createdAt: 'desc' }],
    });

    const classIds = enrollments.map((e) => e.classId);
    const sessions =
      classIds.length > 0
        ? await this.prisma.classSession.findMany({
            where: {
              classId: { in: classIds },
              deletedAt: null,
            },
            include: {
              attendanceRecords: {
                where: { studentId: actor.id },
              },
              replayResource: {
                select: {
                  id: true,
                  type: true,
                  scanStatus: true,
                  lesson: {
                    select: {
                      id: true,
                      status: true,
                      publishAt: true,
                      module: { select: { courseId: true, status: true } },
                    },
                  },
                },
              },
            },
            orderBy: [{ startsAtUtc: 'desc' }],
          })
        : [];

    const sessionsByClass = new Map<string, typeof sessions>();
    for (const s of sessions) {
      const list = sessionsByClass.get(s.classId) || [];
      list.push(s);
      sessionsByClass.set(s.classId, list);
    }

    const now = new Date();
    const classes = enrollments.map((enrollment) => {
      const classSessions = sessionsByClass.get(enrollment.classId) || [];
      const counts: AttendanceCounts = {
        present: 0,
        late: 0,
        absent: 0,
        excused: 0,
        unmarked: 0,
      };

      const history = classSessions.map((sess) => {
        const rec = sess.attendanceRecords[0] || null;
        const status = rec?.status ?? AttendanceStatus.UNMARKED;
        const resource = sess.replayResource;
        const lesson = resource?.lesson;
        const replayAvailable =
          enrollment.status === ClassEnrollmentStatus.ACTIVE &&
          enrollment.classBatch.status === ClassBatchStatus.Published &&
          sess.status !== ClassSessionStatus.CANCELLED &&
          Boolean(
            resource &&
              lesson &&
              replayResourceTypes.includes(resource.type) &&
              resource.scanStatus === LessonResourceScanStatus.CLEAN &&
              lesson.module.courseId === enrollment.classBatch.course.id &&
              lesson.module.status === CourseStatus.Published &&
              ((lesson.status === LessonStatus.Published &&
                (!lesson.publishAt || lesson.publishAt <= now)) ||
                (lesson.status === LessonStatus.Scheduled &&
                  lesson.publishAt &&
                  lesson.publishAt <= now)),
          );

        if (sess.status !== ClassSessionStatus.CANCELLED) {
          if (status === AttendanceStatus.PRESENT) counts.present += 1;
          else if (status === AttendanceStatus.LATE) counts.late += 1;
          else if (status === AttendanceStatus.ABSENT) counts.absent += 1;
          else if (status === AttendanceStatus.EXCUSED) counts.excused += 1;
          else counts.unmarked += 1;
        }

        return {
          sessionId: sess.id,
          localDate: sess.localDate,
          startsAtUtc: sess.startsAtUtc.toISOString(),
          endsAtUtc: sess.endsAtUtc.toISOString(),
          timezone: sess.timezone,
          sessionStatus: sess.status,
          title: sess.title as Record<string, string> | null,
          cancellationReason: sess.cancellationReason,
          attendanceStatus: status,
          note: rec?.note || null,
          markedAt: rec?.markedAt ? rec.markedAt.toISOString() : null,
          joinedAt:
            rec?.markedSource === AttendanceMarkedSource.AUTO_JOIN_LINK
              ? rec.joinedAt?.toISOString() ?? null
              : null,
          markedSource: rec?.markedSource ?? null,
          replayLessonId: replayAvailable ? lesson?.id ?? null : null,
          replayResourceId: replayAvailable ? resource?.id ?? null : null,
        };
      });

      const summary = computeAttendanceMetrics(counts);

      return {
        classId: enrollment.classId,
        classTitle: enrollment.classBatch.title as Record<string, string>,
        courseTitle: enrollment.classBatch.course.title as Record<
          string,
          string
        >,
        grade: enrollment.classBatch.grade,
        subject: enrollment.classBatch.subject,
        teacherName: formatStudentDisplayName(
          enrollment.classBatch.primaryTeacher,
        ),
        summary,
        sessions: history,
      };
    });

    // Aggregate across all enrolled classes
    const overallCounts: AttendanceCounts = {
      present: 0,
      late: 0,
      absent: 0,
      excused: 0,
      unmarked: 0,
    };
    for (const c of classes) {
      overallCounts.present += c.summary.present;
      overallCounts.late += c.summary.late;
      overallCounts.absent += c.summary.absent;
      overallCounts.excused += c.summary.excused;
      overallCounts.unmarked += c.summary.unmarked;
    }

    return {
      studentId: actor.id,
      formulaNote: ATTENDANCE_FORMULA_NOTE,
      overall: computeAttendanceMetrics(overallCounts),
      classes,
    };
  }
}

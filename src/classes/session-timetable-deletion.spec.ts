import { ClassLocationType, ClassSessionStatus, Role } from '@prisma/client';
import type { AuditService } from '../audit/audit.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ClassesService } from './classes.service';

describe('Deleted class sessions in the student timetable', () => {
  it('suppresses saved, moved, and legacy weekly occurrences without hiding other dates', async () => {
    const schedule = {
      id: 'saturday-schedule',
      weekday: 6,
      localStartTime: '09:00',
      localEndTime: '11:00',
      timezone: 'Asia/Colombo',
      locationType: ClassLocationType.ONLINE,
      locationValue: 'https://meet.google.com/classroom',
      effectiveFrom: new Date('2026-10-01T00:00:00Z'),
      effectiveTo: null,
    };
    const batch = {
      id: 'class',
      title: { en: 'Python workshop' },
      academicYear: 2026,
      grade: null,
      subject: null,
      startDate: null,
      endDate: null,
      course: { id: 'course', title: { en: 'Python' } },
      primaryTeacher: { id: 'teacher', email: 'teacher@example.com' },
      schedules: [schedule],
    };
    const deletedSession = {
      classId: batch.id,
      status: ClassSessionStatus.SCHEDULED,
      deletedAt: new Date('2026-10-28T00:00:00Z'),
    };
    const findSessions = jest.fn().mockResolvedValue([
      {
        ...deletedSession,
        id: 'moved-deleted-session',
        scheduleId: schedule.id,
        scheduleLocalDate: '2026-10-31',
        localDate: '2026-11-01',
        startsAtUtc: new Date('2026-11-01T03:30:00Z'),
      },
      {
        ...deletedSession,
        id: 'legacy-deleted-session',
        scheduleId: schedule.id,
        scheduleLocalDate: null,
        localDate: '2026-11-07',
        startsAtUtc: new Date('2026-11-07T03:30:00Z'),
      },
      {
        ...deletedSession,
        id: 'manual-deleted-session',
        scheduleId: null,
        scheduleLocalDate: null,
        localDate: '2026-11-14',
        startsAtUtc: new Date('2026-11-14T03:30:00Z'),
        endsAtUtc: new Date('2026-11-14T04:00:00Z'),
      },
    ]);
    const prisma = {
      classEnrollment: {
        findMany: jest.fn().mockResolvedValue([{ classBatch: batch }]),
      },
      classSession: { findMany: findSessions },
    } as unknown as PrismaService;
    const service = new ClassesService(prisma, {} as AuditService);

    const result = await service.getStudentTimetable(
      { id: 'student', role: Role.USER },
      {
        classId: batch.id,
        from: '2026-10-30T00:00:00Z',
        to: '2026-11-22T23:59:59Z',
      },
    );

    expect(findSessions.mock.calls[0][0].select.deletedAt).toBe(true);
    expect(findSessions.mock.calls[0][0].where).not.toHaveProperty('deletedAt');
    expect(findSessions.mock.calls[0][0].where.OR).toContainEqual({
      deletedAt: { not: null },
      scheduleId: null,
      localDate: { gte: '2026-10-29', lte: '2026-11-23' },
    });
    expect(result.occurrences).toMatchObject([
      {
        occurrenceKey: `${schedule.id}:2026-11-21`,
        sessionId: null,
        localDate: '2026-11-21',
      },
    ]);
  });
});

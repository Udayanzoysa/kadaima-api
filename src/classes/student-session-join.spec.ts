import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  AttendanceMarkedSource,
  AttendanceStatus,
  ClassLocationType,
  ClassSessionStatus,
} from '@prisma/client';
import { AttendanceService } from './attendance.service';
import type { RequestActor } from './classes.service';

describe('Student live session join', () => {
  const student = { id: 'student-id' } as RequestActor;
  const classId = 'class-id';
  const sessionId = 'session-id';
  const scheduleId = 'schedule-id';
  const meetingUrl = 'https://meet.google.com/example';
  const startsAtUtc = new Date('2026-12-10T03:30:00Z');
  const endsAtUtc = new Date('2026-12-10T04:30:00Z');
  const session = {
    id: sessionId,
    classId,
    mode: ClassLocationType.ONLINE,
    status: ClassSessionStatus.SCHEDULED,
    meetingUrl,
    location: null,
    startsAtUtc,
    endsAtUtc,
    joinEarlyMinutes: 15,
    lateAfterMinutes: 15,
    autoAttendance: true,
    isLocked: false,
    schedule: null,
  };

  function fixture(overrides = {}) {
    const row = { ...session, ...overrides };
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([row]),
      classEnrollment: {
        findFirst: jest.fn().mockResolvedValue({
          classBatch: { startDate: null, endDate: null },
        }),
      },
      classSchedule: { findFirst: jest.fn().mockResolvedValue(null) },
      classSession: {
        findFirst: jest.fn().mockResolvedValue(row),
        findUniqueOrThrow: jest.fn().mockResolvedValue(row),
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      attendanceRecord: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn().mockImplementation(async ({ create }) => ({
          id: 'attendance-id',
          ...create,
        })),
      },
      attendanceChange: { create: jest.fn().mockResolvedValue(undefined) },
    };
    const service = new AttendanceService(
      { $transaction: async (callback) => callback(tx) } as never,
      {} as never,
      {} as never,
    );
    return { tx, service };
  }

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(startsAtUtc);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ['2026-12-10T03:15:00Z', AttendanceStatus.PRESENT],
    ['2026-12-10T03:45:00Z', AttendanceStatus.PRESENT],
    ['2026-12-10T03:45:00.001Z', AttendanceStatus.LATE],
  ])('audits a join at %s as %s', async (now, expected) => {
    jest.setSystemTime(new Date(now));
    const { service, tx } = fixture();
    const result = await service.joinClassSession(classId, { sessionId }, student);
    expect(result).toMatchObject({
      meetingUrl,
      attendanceStatus: expected,
      markedSource: AttendanceMarkedSource.AUTO_JOIN_LINK,
      joinedAt: new Date(now).toISOString(),
    });
    expect(tx.attendanceChange.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorId: student.id,
        newStatus: expected,
        reason: expect.stringMatching(/online session join link/),
      }),
    });
  });

  it.each([
    ['2026-12-10T03:14:59.999Z', 'SESSION_JOIN_EARLY'],
    ['2026-12-10T04:30:00Z', 'SESSION_JOIN_CLOSED'],
  ])('refuses a join at %s without setting marks', async (now, code) => {
    jest.setSystemTime(new Date(now));
    const { service, tx } = fixture();
    await expect(
      service.joinClassSession(classId, { sessionId }, student),
    ).rejects.toMatchObject({ response: expect.objectContaining({ code }) });
    expect(tx.attendanceRecord.upsert).not.toHaveBeenCalled();
  });

  it('rejects inactive students before fetching a session', async () => {
    const { service, tx } = fixture();
    tx.classEnrollment.findFirst.mockResolvedValueOnce(null);
    await expect(
      service.joinClassSession(classId, { sessionId }, student),
    ).rejects.toThrow(ForbiddenException);
    expect(tx.classSession.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    [AttendanceStatus.EXCUSED, AttendanceMarkedSource.MANUAL, null],
    [AttendanceStatus.PRESENT, AttendanceMarkedSource.AUTO_JOIN_LINK, startsAtUtc],
  ])('keeps an existing %s mark on join and records no second change', async (status, source, joinedAt) => {
    const { service, tx } = fixture({ status: ClassSessionStatus.COMPLETED });
    tx.attendanceRecord.findUnique.mockResolvedValueOnce({ status, markedSource: source, joinedAt });
    await expect(
      service.joinClassSession(classId, { sessionId }, student),
    ).resolves.toMatchObject({ meetingUrl, attendanceStatus: status, markedSource: source });
    expect(tx.attendanceRecord.upsert).not.toHaveBeenCalled();
    expect(tx.attendanceChange.create).not.toHaveBeenCalled();
  });

  it('opens a meeting without marking a locked session', async () => {
    const { service, tx } = fixture({ isLocked: true });
    await expect(
      service.joinClassSession(classId, { sessionId }, student),
    ).resolves.toMatchObject({ meetingUrl, attendanceStatus: AttendanceStatus.UNMARKED });
    expect(tx.attendanceRecord.upsert).not.toHaveBeenCalled();
  });

  it('does not take over a different session when a recurring start collides', async () => {
    const { service, tx } = fixture();
    tx.classSchedule.findFirst.mockResolvedValueOnce({
      id: scheduleId,
      weekday: 4,
      timezone: 'Asia/Colombo',
      localStartTime: '09:00',
      localEndTime: '10:00',
      locationType: ClassLocationType.ONLINE,
      locationValue: meetingUrl,
    });
    tx.classSession.findFirst.mockResolvedValue(null);
    tx.classSession.createMany.mockResolvedValueOnce({ count: 0 });
    await expect(service.joinClassSession(
      classId,
      { scheduleId, localDate: '2026-12-10' },
      student,
    )).rejects.toThrow(ConflictException);
    expect(tx.classSession.createMany).toHaveBeenCalledWith({
      skipDuplicates: true,
      data: expect.objectContaining({ scheduleId, startsAtUtc, endsAtUtc }),
    });
    expect(tx.attendanceRecord.upsert).not.toHaveBeenCalled();
  });

  it('refuses a deleted recurring session without rematerializing or marking attendance', async () => {
    const { service, tx } = fixture({ deletedAt: startsAtUtc });
    tx.classSchedule.findFirst.mockResolvedValueOnce({ id: scheduleId });
    tx.$queryRaw.mockResolvedValueOnce([]);

    await expect(service.joinClassSession(
      classId,
      { scheduleId, localDate: '2026-12-10' },
      student,
    )).rejects.toThrow(NotFoundException);

    expect(tx.$queryRaw.mock.calls[0][0].join(' ')).toContain('"deleted_at" IS NULL');
    expect(tx.classSession.createMany).not.toHaveBeenCalled();
    expect(tx.attendanceRecord.upsert).not.toHaveBeenCalled();
  });
});

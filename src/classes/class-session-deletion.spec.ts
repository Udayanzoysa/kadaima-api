import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuditAction, Role } from '@prisma/client';
import { AttendanceService } from './attendance.service';
import type { RequestActor } from './classes.service';

describe('Class session deletion', () => {
  const classId = 'class-id';
  const sessionId = 'session-id';
  const teacher = { id: 'teacher-id', role: Role.USER } as RequestActor;
  const admin = { id: 'admin-id', role: Role.SUPER_ADMIN } as RequestActor;
  const deletedAt = new Date('2026-12-03T12:00:00Z');

  function fixture() {
    const tx = {
      classSession: {
        updateMany: jest.fn(),
        findFirst: jest.fn(),
      },
    };
    const prisma = { $transaction: jest.fn(async (callback) => callback(tx)) };
    const access = { requireWriteAccess: jest.fn() };
    const audit = { log: jest.fn() };
    const service = new AttendanceService(prisma as never, access as never, audit as never);

    return { service, tx, prisma, access, audit };
  }

  it('lets an authorized teacher hide a session without changing its attendance or identity', async () => {
    const { service, tx, access, audit } = fixture();
    tx.classSession.updateMany.mockResolvedValueOnce({ count: 1 });
    tx.classSession.findFirst.mockResolvedValueOnce({ id: sessionId, deletedAt });

    await expect(service.deleteClassSession(classId, sessionId, teacher)).resolves.toEqual({
      id: sessionId,
      deletedAt,
    });
    expect(access.requireWriteAccess).toHaveBeenCalledWith(classId, teacher);
    expect(tx.classSession.updateMany).toHaveBeenCalledWith({
      where: { id: sessionId, classId, deletedAt: null, isLocked: false },
      data: { deletedAt: expect.any(Date) },
    });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({
      targetId: sessionId,
      action: AuditAction.DELETE,
    }));
  });

  it('rejects a teacher’s restore and deleted-list requests before accessing class data', async () => {
    const { service, prisma, access } = fixture();

    await expect(service.restoreClassSession(classId, sessionId, teacher)).rejects.toThrow(ForbiddenException);
    await expect(service.listClassSessions(classId, { deletedOnly: true }, teacher)).rejects.toThrow(ForbiddenException);
    expect(access.requireWriteAccess).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('keeps a locked session in place when a teacher requests deletion', async () => {
    const { service, tx, audit } = fixture();
    tx.classSession.updateMany.mockResolvedValueOnce({ count: 0 });
    tx.classSession.findFirst.mockResolvedValueOnce({ id: sessionId, deletedAt: null, isLocked: true });

    await expect(service.deleteClassSession(classId, sessionId, teacher)).rejects.toThrow(ForbiddenException);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('restores the same session when requested by a platform admin and safely handles a retry', async () => {
    const { service, tx, audit } = fixture();
    tx.classSession.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    tx.classSession.findFirst.mockResolvedValue({ id: sessionId, deletedAt: null });

    await expect(service.restoreClassSession(classId, sessionId, admin)).resolves.toEqual({ id: sessionId, deletedAt: null });
    await expect(service.restoreClassSession(classId, sessionId, admin)).resolves.toEqual({ id: sessionId, deletedAt: null });
    expect(tx.classSession.updateMany).toHaveBeenCalledWith({
      where: { id: sessionId, classId, deletedAt: { not: null } },
      data: { deletedAt: null },
    });
    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ targetId: sessionId, action: AuditAction.UPDATE }));
  });

  it('returns a not-found response for a session outside the specified class', async () => {
    const { service, tx, audit } = fixture();
    tx.classSession.updateMany.mockResolvedValueOnce({ count: 0 });
    tx.classSession.findFirst.mockResolvedValueOnce(null);

    await expect(service.restoreClassSession(classId, sessionId, admin)).rejects.toThrow(NotFoundException);
    expect(audit.log).not.toHaveBeenCalled();
  });
});

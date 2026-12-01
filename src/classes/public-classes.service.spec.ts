import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ClassBatchStatus, ClassEnrollmentStatus, Role } from '@prisma/client';
import { hashInviteCode } from './classes.service';
import { PublicClassesService } from './public-classes.service';

describe('PublicClassesService', () => {
  const sampleInviteCode = 'KDM-AB23-CD45';
  const futureDate = new Date(Date.now() + 24 * 60 * 60 * 1000);

  function buildMocks() {
    const sampleBatch = {
      id: 'class-1',
      workspaceId: 'ws-1',
      courseId: 'course-1',
      primaryTeacherId: 'teacher-1',
      academicYear: 2026,
      capacity: 50,
      status: ClassBatchStatus.Published,
      title: { en: '2026 Science Batch', si: '', ta: '' },
      description: { en: 'Weekly interactive class', si: '', ta: '' },
      grade: 'O/L',
      subject: 'Science',
      course: { id: 'course-1', title: { en: 'O/L Science', si: '', ta: '' } },
      primaryTeacher: {
        id: 'teacher-1',
        email: 'teacher@kadaima.com',
        name: 'Kanishka Senathilake',
        firstName: 'Kanishka',
        lastName: 'Senathilake',
        teacherProfile: {
          slug: 'kanishka-senathilake',
          displayName: 'Kanishka Senathilake',
          isPublic: true,
        },
      },
      teachers: [],
    };

    const sampleInvitation = {
      id: 'inv-1',
      classId: 'class-1',
      tokenHash: hashInviteCode(sampleInviteCode),
      codeHint: 'KDM-AB23-••••',
      label: 'April Intake',
      requiresApproval: false,
      expiresAt: futureDate,
      maxUses: 100,
      usedCount: 0,
      revokedAt: null,
      classBatch: sampleBatch,
    };

    const prismaMock: any = {
      classInvitation: {
        findUnique: jest.fn().mockResolvedValue(sampleInvitation),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      classBatch: {
        findFirst: jest.fn(),
      },
      user: {
        findFirst: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
      classEnrollment: {
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
      },
    };
    prismaMock.$transaction = jest.fn(async (cb: (tx: any) => Promise<any>) => cb(prismaMock));

    const authServiceMock: any = {
      getDefaultWorkspaceId: jest.fn().mockResolvedValue('ws-1'),
      issueEmailOtpToken: jest.fn().mockResolvedValue({ code: '654321', expiresMinutes: 10 }),
      verifyInviteOtpAndIssueSession: jest.fn().mockResolvedValue({
        accessToken: 'jwt-token-123',
        user: {
          id: 'student-1',
          email: 'kasun@example.com',
          name: 'Kasun Perera',
          role: Role.USER,
          team: 'Student',
        },
      }),
    };

    const mailServiceMock: any = {
      getFrontendUrl: jest.fn().mockReturnValue('https://kadaima.com'),
      sendClassInviteOtp: jest.fn().mockResolvedValue({ delivered: true }),
      sendTeacherStudentJoined: jest.fn().mockResolvedValue({ delivered: true }),
    };

    const auditMock: any = {
      log: jest.fn().mockResolvedValue(undefined),
    };

    const service = new PublicClassesService(
      prismaMock,
      authServiceMock,
      mailServiceMock,
      auditMock,
    );

    return { service, prismaMock, authServiceMock, mailServiceMock, sampleInvitation, sampleBatch };
  }

  it('rejects unknown invitation code on preview', async () => {
    const { service, prismaMock } = buildMocks();
    prismaMock.classInvitation.findUnique.mockResolvedValueOnce(null);

    await expect(service.getInvitationPreview('INVALID-CODE')).rejects.toThrow(NotFoundException);
  });

  it('enrolls a new student on invite accept, sends OTP email, and notifies teacher', async () => {
    const { service, prismaMock, authServiceMock, mailServiceMock } = buildMocks();

    prismaMock.user.findFirst.mockResolvedValueOnce(null);
    prismaMock.user.create.mockResolvedValueOnce({
      id: 'student-new',
      email: 'kasun@example.com',
      name: 'Kasun Perera',
      phoneNumber: '94771234567',
      passwordHash: null,
      role: Role.USER,
      status: 'Active',
    });
    prismaMock.classEnrollment.findUnique.mockResolvedValueOnce(null);
    prismaMock.classEnrollment.create.mockResolvedValueOnce({
      id: 'enroll-new',
      classId: 'class-1',
      studentId: 'student-new',
      status: ClassEnrollmentStatus.ACTIVE,
    });

    const result = await service.acceptInvitation(sampleInviteCode, {
      name: 'Kasun Perera',
      mobileNumber: '0771234567',
      email: 'kasun@example.com',
    });

    expect(result.enrollmentStatus).toBe(ClassEnrollmentStatus.ACTIVE);
    expect(result.requiresPasswordSetup).toBe(true);
    expect(result.emailDelivered).toBe(true);

    expect(authServiceMock.issueEmailOtpToken).toHaveBeenCalledWith(
      'student-new',
      'kasun@example.com',
    );
    expect(mailServiceMock.sendClassInviteOtp).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'kasun@example.com',
        code: '654321',
        classTitle: '2026 Science Batch',
      }),
    );
    expect(mailServiceMock.sendTeacherStudentJoined).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'teacher@kadaima.com',
        studentName: 'Kasun Perera',
        studentEmail: 'kasun@example.com',
        studentPhone: '94771234567',
      }),
    );
  });

  it('blocks teacher from enrolling as student in their own class invite', async () => {
    const { service } = buildMocks();

    await expect(
      service.acceptInvitation(sampleInviteCode, {
        name: 'Kanishka',
        mobileNumber: '0771234567',
        email: 'teacher@kadaima.com',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('completes OTP verification and returns session JWT with classId', async () => {
    const { service, prismaMock } = buildMocks();
    prismaMock.classEnrollment.findUnique.mockResolvedValueOnce({
      status: ClassEnrollmentStatus.ACTIVE,
    });

    const res = await service.completeInviteSetup(sampleInviteCode, {
      email: 'kasun@example.com',
      otp: '654321',
      newPassword: 'Password123!',
    });

    expect(res.accessToken).toBe('jwt-token-123');
    expect(res.classId).toBe('class-1');
    expect(res.enrollmentStatus).toBe(ClassEnrollmentStatus.ACTIVE);
  });

  it('requests direct public class enrollment as PENDING without an invite code', async () => {
    const { service, prismaMock, authServiceMock, mailServiceMock } = buildMocks();
    prismaMock.classBatch.findFirst.mockResolvedValueOnce({
      id: 'class-1',
      workspaceId: 'ws-1',
      courseId: 'course-1',
      primaryTeacherId: 'teacher-1',
      academicYear: 2026,
      capacity: 50,
      status: ClassBatchStatus.Published,
      title: { en: 'Workshop - Python Programming', si: '', ta: '' },
      course: { id: 'course-1', title: { en: 'Workshop - Python Programming', si: '', ta: '' } },
      primaryTeacher: {
        id: 'teacher-1',
        email: 'teacher@kadaima.com',
        name: 'Nimal Silva',
        teacherProfile: { slug: 'nimal', displayName: 'Nimal Silva', isPublic: true },
      },
      teachers: [],
    });
    prismaMock.user.findFirst.mockResolvedValueOnce(null);
    prismaMock.user.create.mockResolvedValueOnce({
      id: 'student-new',
      email: 'newlearner@example.com',
      name: 'Nethmi Fernando',
      phoneNumber: '94772223344',
      passwordHash: null,
      role: Role.USER,
    });
    prismaMock.classEnrollment.findUnique.mockResolvedValueOnce(null);
    prismaMock.classEnrollment.create.mockResolvedValueOnce({
      id: 'enroll-pending-1',
      classId: 'class-1',
      studentId: 'student-new',
      status: ClassEnrollmentStatus.PENDING,
    });

    const res = await service.requestPublicEnrollment('class-1', {
      name: 'Nethmi Fernando',
      mobileNumber: '0772223344',
      email: 'newlearner@example.com',
    });

    expect(res.enrollmentStatus).toBe(ClassEnrollmentStatus.PENDING);
    expect(res.requiresPasswordSetup).toBe(true);
    expect(prismaMock.classInvitation.updateMany).not.toHaveBeenCalled();
    expect(authServiceMock.issueEmailOtpToken).toHaveBeenCalledWith(
      'student-new',
      'newlearner@example.com',
      'enroll-pending-1',
    );
    expect(mailServiceMock.sendClassInviteOtp).toHaveBeenCalled();
    expect(mailServiceMock.sendTeacherStudentJoined).toHaveBeenCalledWith(
      expect.objectContaining({
        enrollmentStatus: ClassEnrollmentStatus.PENDING,
      }),
    );
  });

  it('requires existing accounts to sign in before requesting public enrollment', async () => {
    const { service, prismaMock, authServiceMock, sampleBatch } = buildMocks();
    prismaMock.classBatch.findFirst.mockResolvedValue(sampleBatch);
    prismaMock.user.findFirst.mockResolvedValueOnce({ id: 'existing-user' }).mockResolvedValueOnce(null);

    await expect(service.requestPublicEnrollment(sampleBatch.id, {
      name: 'Existing Student',
      mobileNumber: '0771234567',
      email: 'student@example.com',
    })).rejects.toThrow(ConflictException);
    expect(prismaMock.classEnrollment.create).not.toHaveBeenCalled();
    expect(authServiceMock.issueEmailOtpToken).not.toHaveBeenCalled();
  });

  it('requires an eligible enrollment before accepting a public setup code', async () => {
    const { service, prismaMock, authServiceMock, sampleBatch } = buildMocks();
    prismaMock.classBatch.findFirst.mockResolvedValue(sampleBatch);
    prismaMock.classEnrollment.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'pending-enrollment',
      status: ClassEnrollmentStatus.PENDING,
    });
    const setup = { email: 'student@example.com', otp: '654321', newPassword: 'Password123!' };

    await expect(service.completePublicEnrollmentSetup(sampleBatch.id, setup)).rejects.toThrow(BadRequestException);
    expect(authServiceMock.verifyInviteOtpAndIssueSession).not.toHaveBeenCalled();
    await expect(service.completePublicEnrollmentSetup(sampleBatch.id, setup)).resolves.toMatchObject({
      classId: sampleBatch.id,
      enrollmentStatus: ClassEnrollmentStatus.PENDING,
    });
    expect(authServiceMock.verifyInviteOtpAndIssueSession).toHaveBeenCalledWith({
      email: setup.email,
      code: setup.otp,
      newPassword: setup.newPassword,
      publicEnrollmentId: 'pending-enrollment',
      meta: undefined,
    });
  });
});

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AuditAction,
  ClassBatchStatus,
  ClassEnrollmentStatus,
  CourseStatus,
  LessonStatus,
  QuizStatus,
  Role,
} from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { AuthRequestMeta, AuthService, publicEnrollmentSetupAccount } from '../auth/auth.service';
import { validateAndCleanSriLankanNumber } from '../common/phone-validator';
import { MailService } from '../notification/mail/mail.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  getPublishedTeacherProfile,
  publicTeacherOwnerVisibilitySelect,
  publicTeacherProfileVisibilitySelect,
} from '../teachers/public-teacher-visibility';
import { hashInviteCode } from './classes.service';
import {
  formatPublicCourseCardItem,
  queryPublishedTeacherCourses,
} from './public-course-catalog.util';
import {
  AcceptClassInviteDto,
  CompleteInviteSetupDto,
} from './dto/public-class-invite.dto';

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function formatTime12h(hhmm: string): string {
  const [hRaw, mRaw = '00'] = hhmm.split(':');
  const h = Number(hRaw);
  if (!Number.isFinite(h)) return hhmm;
  const period = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 || 12;
  return `${hour12}:${mRaw} ${period}`;
}

function pickLocalizedText(value: unknown, fallback = ''): string {
  if (!value) return fallback;
  if (typeof value === 'string') return value.trim() || fallback;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const candidate = obj.en || obj.si || obj.ta;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return fallback;
}

function normalizeInvitePhone(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    throw new BadRequestException('Mobile number is required.');
  }
  try {
    return validateAndCleanSriLankanNumber(trimmed);
  } catch (err) {
    // Allow international numbers with explicit + country code (non-SL)
    const digits = trimmed.replace(/[^\d+]/g, '');
    if (digits.startsWith('+') && !digits.startsWith('+94') && /^\+\d{9,15}$/.test(digits)) {
      return digits.slice(1);
    }
    throw err;
  }
}

@Injectable()
export class PublicClassesService {
  private readonly logger = new Logger(PublicClassesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
    private readonly mailService: MailService,
    private readonly auditService: AuditService,
  ) {}

  async listPublicCourseCatalog() {
    const courses = await queryPublishedTeacherCourses(this.prisma);
    return courses.map((course) => formatPublicCourseCardItem(course));
  }

  async getPublicClassOverview(classId: string) {
    const batch = await this.prisma.classBatch.findFirst({
      where: {
        id: classId,
        status: ClassBatchStatus.Published,
      },
      include: {
        course: {
          select: {
            id: true,
            title: true,
            description: true,
            status: true,
            modules: {
              where: { status: CourseStatus.Published },
              orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
              select: {
                id: true,
                title: true,
                description: true,
                lessons: {
                  where: { status: LessonStatus.Published },
                  orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
                  select: {
                    id: true,
                    title: true,
                    estimatedMinutes: true,
                  },
                },
                _count: {
                  select: {
                    quizzes: { where: { status: QuizStatus.Published } },
                  },
                },
              },
            },
            _count: {
              select: {
                quizzes: { where: { status: QuizStatus.Published } },
              },
            },
          },
        },
        primaryTeacher: {
          select: {
            id: true,
            name: true,
            firstName: true,
            lastName: true,
            ...publicTeacherOwnerVisibilitySelect,
            teacherProfile: {
              select: {
                slug: true,
                displayName: true,
                title: true,
                sideBannerUrl: true,
                ...publicTeacherProfileVisibilitySelect,
              },
            },
          },
        },
        schedules: {
          orderBy: [{ weekday: 'asc' }, { localStartTime: 'asc' }],
          select: {
            id: true,
            weekday: true,
            localStartTime: true,
            localEndTime: true,
            timezone: true,
            locationType: true,
          },
        },
        feePlans: {
          where: { isActive: true },
          select: {
            id: true,
            name: true,
            amountMinor: true,
            currency: true,
            frequency: true,
          },
        },
        _count: {
          select: {
            enrollments: { where: { status: ClassEnrollmentStatus.ACTIVE } },
          },
        },
      },
    });

    if (!batch) {
      throw new NotFoundException('Class not found or not published.');
    }

    const teacherProfile = getPublishedTeacherProfile(batch.primaryTeacher);
    const teacherDisplayName =
      teacherProfile?.displayName ||
      batch.primaryTeacher.name ||
      [batch.primaryTeacher.firstName, batch.primaryTeacher.lastName]
        .filter(Boolean)
        .join(' ') ||
      'Kadaima Teacher';

    return {
      id: batch.id,
      title: batch.title,
      description: batch.description,
      grade: batch.grade,
      subject: batch.subject,
      academicYear: batch.academicYear,
      startDate: batch.startDate,
      endDate: batch.endDate,
      capacity: batch.capacity,
      studentsCount: batch._count.enrollments,
      teacher: {
        id: batch.primaryTeacher.id,
        name: teacherDisplayName,
        title: teacherProfile?.title ?? null,
        avatarUrl: teacherProfile?.sideBannerUrl ?? null,
        slug: teacherProfile?.slug ?? null,
      },
      schedules: batch.schedules.map((s) => ({
        id: s.id,
        weekday: s.weekday,
        weekdayLabel: WEEKDAY_LABELS[s.weekday] ?? `Day ${s.weekday}`,
        localStartTime: s.localStartTime,
        localEndTime: s.localEndTime,
        timeRange: `${formatTime12h(s.localStartTime)} - ${formatTime12h(s.localEndTime)}`,
        timezone: s.timezone,
        locationType: s.locationType,
      })),
      feePlans: batch.feePlans,
      course: batch.course
        ? {
            id: batch.course.id,
            title: batch.course.title,
            description: batch.course.description,
            publishedQuizzesCount: batch.course._count.quizzes,
            modules: batch.course.modules.map((m) => ({
              id: m.id,
              title: m.title,
              description: m.description,
              quizzesCount: m._count.quizzes,
              lessons: m.lessons,
            })),
          }
        : null,
    };
  }

  async getInvitationPreview(code: string) {
    const invitation = await this.loadValidInvitation(code);
    const batch = invitation.classBatch;
    const teacherProfile = getPublishedTeacherProfile(batch.primaryTeacher);
    const teacherName =
      teacherProfile?.displayName ||
      batch.primaryTeacher.name ||
      [batch.primaryTeacher.firstName, batch.primaryTeacher.lastName]
        .filter(Boolean)
        .join(' ') ||
      'Kadaima Teacher';

    return {
      codeHint: invitation.codeHint,
      label: invitation.label,
      requiresApproval: invitation.requiresApproval,
      expiresAt: invitation.expiresAt,
      classId: batch.id,
      classTitle: batch.title,
      classDescription: batch.description,
      grade: batch.grade,
      subject: batch.subject,
      courseTitle: batch.course?.title ?? null,
      teacherName,
      teacherSlug: teacherProfile?.slug ?? null,
    };
  }

  async acceptInvitation(code: string, dto: AcceptClassInviteDto) {
    const invitation = await this.loadValidInvitation(code);
    const batch = invitation.classBatch;
    const frontendBase = this.mailService.getFrontendUrl().replace(/\/$/, '');

    return this.enrollWithEmailOtp({
      batch,
      dto,
      targetStatus: invitation.requiresApproval
        ? ClassEnrollmentStatus.PENDING
        : ClassEnrollmentStatus.ACTIVE,
      invitation,
      buildVerifyUrl: (email) =>
        `${frontendBase}/join/${encodeURIComponent(code.trim())}?step=verify&email=${encodeURIComponent(email)}`,
      auditDescription: (email) =>
        `Student ${email} accepted class invite (${invitation.codeHint}) for class ${batch.id}`,
    });
  }

  async requestPublicEnrollment(classId: string, dto: AcceptClassInviteDto) {
    const batch = await this.loadPublishedClassForEnrollment(classId);
    const frontendBase = this.mailService.getFrontendUrl().replace(/\/$/, '');

    return this.enrollWithEmailOtp({
      batch,
      dto,
      targetStatus: ClassEnrollmentStatus.PENDING,
      invitation: null,
      buildVerifyUrl: (email) =>
        `${frontendBase}/classes/${encodeURIComponent(batch.id)}?enrollStep=verify&email=${encodeURIComponent(email)}`,
      auditDescription: (email) =>
        `Student ${email} requested enrollment in class ${batch.id} (pending teacher approval)`,
    });
  }

  private async enrollWithEmailOtp(params: {
    batch: Awaited<ReturnType<PublicClassesService['loadPublishedClassForEnrollment']>>;
    dto: AcceptClassInviteDto;
    targetStatus: ClassEnrollmentStatus;
    invitation: {
      id: string;
      codeHint: string;
      maxUses: number | null;
    } | null;
    buildVerifyUrl: (email: string) => string;
    auditDescription: (email: string) => string;
  }) {
    const { batch, dto, targetStatus, invitation } = params;
    const cleanName = dto.name.trim();
    const cleanEmail = dto.email.trim().toLowerCase();
    const cleanPhone = normalizeInvitePhone(dto.mobileNumber);

    if (
      batch.primaryTeacher.email.toLowerCase() === cleanEmail ||
      batch.teachers.some((t) => t.teacher.email.toLowerCase() === cleanEmail)
    ) {
      throw new BadRequestException(
        'Teachers assigned to this class cannot enroll as students.',
      );
    }

    const defaultWorkspaceId =
      batch.workspaceId || (await this.authService.getDefaultWorkspaceId());

    const outcome = await this.prisma.$transaction(async (tx) => {
      const existingUser = await tx.user.findFirst({
        where: { email: { equals: cleanEmail, mode: 'insensitive' } },
      });

      let user: NonNullable<typeof existingUser>;

      if (existingUser) {
        if (!invitation) {
          const setupInProgress = await tx.user.findFirst({
            where: {
              id: existingUser.id,
              ...publicEnrollmentSetupAccount,
              classEnrollments: {
                some: {
                  classId: batch.id,
                  invitationId: null,
                  status: { in: [ClassEnrollmentStatus.PENDING, ClassEnrollmentStatus.ACTIVE] },
                },
              },
            },
            select: { id: true },
          });
          if (!setupInProgress) {
            throw new ConflictException('Please sign in with your existing account to enroll in this class.');
          }
        }
        if (existingUser.status === 'Inactive') {
          throw new ForbiddenException(
            'Your account is deactivated. Please contact support.',
          );
        }
        if (
          batch.primaryTeacherId === existingUser.id ||
          batch.teachers.some((t) => t.teacherId === existingUser.id)
        ) {
          throw new BadRequestException(
            'Teachers assigned to this class cannot enroll as students.',
          );
        }

        // Update name/phone only when user hasn't finalized a password yet, or fill blank phone
        const shouldUpdateIdentity =
          !existingUser.passwordHash || !existingUser.phoneNumber;
        if (shouldUpdateIdentity) {
          user = await tx.user.update({
            where: { id: existingUser.id },
            data: {
              ...(!existingUser.passwordHash
                ? {
                    name: cleanName,
                    firstName: cleanName.split(' ')[0],
                    lastName: cleanName.split(' ').slice(1).join(' ') || null,
                    phoneNumber: cleanPhone,
                  }
                : {
                    phoneNumber: existingUser.phoneNumber || cleanPhone,
                  }),
            },
          });
        } else {
          user = existingUser;
        }
      } else {
        user = await tx.user.create({
          data: {
            email: cleanEmail,
            passwordHash: null,
            name: cleanName,
            firstName: cleanName.split(' ')[0],
            lastName: cleanName.split(' ').slice(1).join(' ') || null,
            phoneNumber: cleanPhone,
            team: 'Student',
            role: Role.USER,
            workspaceId: defaultWorkspaceId,
            status: 'Active',
            canViewOthers: false,
            canManagePermissions: false,
          },
        });
      }

      const existing = await tx.classEnrollment.findUnique({
        where: {
          classId_studentId: {
            classId: batch.id,
            studentId: user.id,
          },
        },
      });

      if (existing?.status === ClassEnrollmentStatus.SUSPENDED) {
        throw new ForbiddenException(
          'Your enrollment in this class is suspended. Please contact your teacher.',
        );
      }

      let enrollment = existing;
      let isNewEnrollment = false;

      if (
        !existing ||
        (existing.status !== ClassEnrollmentStatus.ACTIVE &&
          existing.status !== ClassEnrollmentStatus.PENDING)
      ) {
        if (
          targetStatus === ClassEnrollmentStatus.ACTIVE &&
          batch.capacity !== null
        ) {
          const activeCount = await tx.classEnrollment.count({
            where: {
              classId: batch.id,
              status: ClassEnrollmentStatus.ACTIVE,
            },
          });
          if (activeCount >= batch.capacity) {
            throw new ConflictException(
              'This class has reached its maximum seat capacity.',
            );
          }
        }

        if (invitation) {
          const usageUpdate = await tx.classInvitation.updateMany({
            where: {
              id: invitation.id,
              revokedAt: null,
              ...(invitation.maxUses !== null
                ? { usedCount: { lt: invitation.maxUses } }
                : {}),
            },
            data: {
              usedCount: { increment: 1 },
            },
          });

          if (usageUpdate.count === 0) {
            throw new ConflictException(
              'This invitation link is no longer available.',
            );
          }
        }

        const now = new Date();
        const studentCode =
          existing?.studentCode ||
          `STU-${batch.academicYear}-${user.id.slice(0, 6).toUpperCase()}`;

        enrollment = existing
          ? await tx.classEnrollment.update({
              where: { id: existing.id },
              data: {
                status: targetStatus,
                invitationId: invitation?.id ?? existing.invitationId,
                studentCode,
                joinedAt: now,
                endedAt: null,
                approvedAt:
                  targetStatus === ClassEnrollmentStatus.ACTIVE ? now : null,
                approvedById: null,
              },
            })
          : await tx.classEnrollment.create({
              data: {
                classId: batch.id,
                studentId: user.id,
                status: targetStatus,
                invitationId: invitation?.id ?? null,
                studentCode,
                joinedAt: now,
                approvedAt:
                  targetStatus === ClassEnrollmentStatus.ACTIVE ? now : null,
              },
            });
        isNewEnrollment = true;
      }

      return { user, enrollment: enrollment!, isNewEnrollment };
    });

    const classTitle = pickLocalizedText(batch.title, 'Class');
    const courseTitle = pickLocalizedText(batch.course?.title);
    const teacherName =
      batch.primaryTeacher.teacherProfile?.displayName ||
      batch.primaryTeacher.name ||
      'Your Teacher';

    const { code: otpCode, expiresMinutes } = invitation
      ? await this.authService.issueEmailOtpToken(outcome.user.id, outcome.user.email)
      : await this.authService.issueEmailOtpToken(outcome.user.id, outcome.user.email, outcome.enrollment.id);

    const verifyUrl = params.buildVerifyUrl(outcome.user.email);

    let emailDelivered = false;
    try {
      const sent = await this.mailService.sendClassInviteOtp({
        to: outcome.user.email,
        studentName: outcome.user.name,
        classTitle,
        courseTitle: courseTitle || null,
        teacherName,
        code: otpCode,
        expiresMinutes,
        verifyUrl,
      });
      emailDelivered = sent.delivered;
    } catch (err) {
      this.logger.warn(
        `Failed to send invite OTP email to ${outcome.user.email}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (outcome.isNewEnrollment && batch.primaryTeacher.email) {
      void this.mailService
        .sendTeacherStudentJoined({
          to: batch.primaryTeacher.email,
          teacherName,
          classId: batch.id,
          classTitle,
          studentName: outcome.user.name || cleanName,
          studentEmail: outcome.user.email,
          studentPhone: outcome.user.phoneNumber || cleanPhone,
          enrollmentStatus: outcome.enrollment.status,
        })
        .catch((err) =>
          this.logger.warn(
            `Failed to notify teacher ${batch.primaryTeacher.email}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    }

    void this.auditService.log({
      action: AuditAction.CREATE,
      subject: 'CLASSES',
      targetId: outcome.enrollment.id,
      description: params.auditDescription(outcome.user.email),
      actor: {
        id: outcome.user.id,
        email: outcome.user.email,
        role: String(outcome.user.role),
      },
    });

    return {
      classId: batch.id,
      classTitle: batch.title,
      enrollmentStatus: outcome.enrollment.status,
      email: outcome.user.email,
      requiresPasswordSetup: !outcome.user.passwordHash,
      hasExistingPassword: Boolean(outcome.user.passwordHash),
      emailDelivered,
      message: emailDelivered
        ? `Verification code sent to ${outcome.user.email}. Enter it below to finish.`
        : `Request recorded. Please check ${outcome.user.email} for your verification code.`,
    };
  }

  async resendOtp(code: string, email: string) {
    const invitation = await this.loadValidInvitation(code);
    const batch = invitation.classBatch;
    const normalizedEmail = email.trim().toLowerCase();

    const user = await this.prisma.user.findFirst({
      where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
    });
    if (!user || user.status === 'Inactive') {
      throw new BadRequestException(
        'No active invitation enrollment found for that email.',
      );
    }

    const enrollment = await this.prisma.classEnrollment.findUnique({
      where: {
        classId_studentId: {
          classId: batch.id,
          studentId: user.id,
        },
      },
    });
    if (!enrollment) {
      throw new BadRequestException(
        'Accept the invitation with your details first before requesting a code.',
      );
    }

    const { code: otpCode, expiresMinutes } =
      await this.authService.issueEmailOtpToken(user.id, user.email);

    const classTitle = pickLocalizedText(batch.title, 'Class');
    const courseTitle = pickLocalizedText(batch.course?.title);
    const teacherName =
      batch.primaryTeacher.teacherProfile?.displayName ||
      batch.primaryTeacher.name ||
      'Your Teacher';

    const frontendBase = this.mailService.getFrontendUrl().replace(/\/$/, '');
    const verifyUrl = `${frontendBase}/join/${encodeURIComponent(code.trim())}?step=verify&email=${encodeURIComponent(user.email)}`;

    const sent = await this.mailService.sendClassInviteOtp({
      to: user.email,
      studentName: user.name,
      classTitle,
      courseTitle: courseTitle || null,
      teacherName,
      code: otpCode,
      expiresMinutes,
      verifyUrl,
    });

    return {
      emailDelivered: sent.delivered,
      message: sent.delivered
        ? `A new verification code was sent to ${user.email}.`
        : 'Verification code regenerated (check server SMTP configuration).',
    };
  }

  async completeInviteSetup(
    code: string,
    dto: CompleteInviteSetupDto,
    meta?: AuthRequestMeta,
  ) {
    const tokenHash = hashInviteCode(code);
    const invitation = await this.prisma.classInvitation.findUnique({
      where: { tokenHash },
      include: {
        classBatch: { select: { id: true, status: true, title: true } },
      },
    });
    if (!invitation || invitation.revokedAt) {
      throw new NotFoundException('Invalid or revoked class invitation link.');
    }

    const authResult = await this.authService.verifyInviteOtpAndIssueSession({
      email: dto.email,
      code: dto.otp,
      newPassword: dto.newPassword,
      meta,
    });

    const enrollment = await this.prisma.classEnrollment.findUnique({
      where: {
        classId_studentId: {
          classId: invitation.classId,
          studentId: authResult.user.id,
        },
      },
      select: { status: true },
    });

    return {
      ...authResult,
      classId: invitation.classId,
      classTitle: invitation.classBatch.title,
      enrollmentStatus: enrollment?.status ?? ClassEnrollmentStatus.ACTIVE,
    };
  }

  async resendPublicEnrollmentOtp(classId: string, email: string) {
    const batch = await this.loadPublishedClassForEnrollment(classId);
    const enrollment = await this.findPublicEnrollmentForSetup(batch.id, email);
    const user = enrollment.student;

    const { code: otpCode, expiresMinutes } =
      await this.authService.issueEmailOtpToken(user.id, user.email, enrollment.id);

    const classTitle = pickLocalizedText(batch.title, 'Class');
    const courseTitle = pickLocalizedText(batch.course?.title);
    const teacherName =
      batch.primaryTeacher.teacherProfile?.displayName ||
      batch.primaryTeacher.name ||
      'Your Teacher';

    const frontendBase = this.mailService.getFrontendUrl().replace(/\/$/, '');
    const verifyUrl = `${frontendBase}/classes/${encodeURIComponent(batch.id)}?enrollStep=verify&email=${encodeURIComponent(user.email)}`;

    const sent = await this.mailService.sendClassInviteOtp({
      to: user.email,
      studentName: user.name,
      classTitle,
      courseTitle: courseTitle || null,
      teacherName,
      code: otpCode,
      expiresMinutes,
      verifyUrl,
    });

    return {
      emailDelivered: sent.delivered,
      message: sent.delivered
        ? `A new verification code was sent to ${user.email}.`
        : 'Verification code regenerated (check server SMTP configuration).',
    };
  }

  async completePublicEnrollmentSetup(
    classId: string,
    dto: CompleteInviteSetupDto,
    meta?: AuthRequestMeta,
  ) {
    const batch = await this.prisma.classBatch.findFirst({
      where: { id: classId, status: ClassBatchStatus.Published },
      select: { id: true, status: true, title: true },
    });
    if (!batch) {
      throw new NotFoundException('Published class not found.');
    }

    const enrollment = await this.findPublicEnrollmentForSetup(batch.id, dto.email);
    const authResult = await this.authService.verifyInviteOtpAndIssueSession({
      email: dto.email,
      code: dto.otp,
      newPassword: dto.newPassword,
      publicEnrollmentId: enrollment.id,
      meta,
    });

    return {
      ...authResult,
      classId: batch.id,
      classTitle: batch.title,
      enrollmentStatus: enrollment.status,
    };
  }

  private async findPublicEnrollmentForSetup(classId: string, email: string) {
    const enrollment = await this.prisma.classEnrollment.findFirst({
      where: {
        classId,
        invitationId: null,
        status: { in: [ClassEnrollmentStatus.PENDING, ClassEnrollmentStatus.ACTIVE] },
        student: {
          ...publicEnrollmentSetupAccount,
          email: { equals: email.trim().toLowerCase(), mode: 'insensitive' },
        },
      },
      select: { id: true, status: true, student: { select: { id: true, email: true, name: true } } },
    });
    if (!enrollment) {
      throw new BadRequestException('No enrollment setup found. If you already have a Kadaima account, please sign in.');
    }
    return enrollment;
  }

  private async loadPublishedClassForEnrollment(classId: string) {
    const batch = await this.prisma.classBatch.findFirst({
      where: { id: classId, status: ClassBatchStatus.Published },
      include: {
        course: { select: { id: true, title: true } },
        primaryTeacher: {
          select: {
            id: true,
            email: true,
            name: true,
            firstName: true,
            lastName: true,
            teacherProfile: {
              select: { slug: true, displayName: true, isPublic: true },
            },
          },
        },
        teachers: {
          include: {
            teacher: { select: { id: true, email: true } },
          },
        },
      },
    });
    if (!batch) {
      throw new NotFoundException('Class not found or not open for enrollment.');
    }
    return batch;
  }

  private async loadValidInvitation(code: string) {
    const tokenHash = hashInviteCode(code);
    const invitation = await this.prisma.classInvitation.findUnique({
      where: { tokenHash },
      include: {
        classBatch: {
          include: {
            course: { select: { id: true, title: true } },
            primaryTeacher: {
              select: {
                id: true,
                ...publicTeacherOwnerVisibilitySelect,
                name: true,
                firstName: true,
                lastName: true,
                teacherProfile: {
                  select: { slug: true, displayName: true, ...publicTeacherProfileVisibilitySelect },
                },
              },
            },
            teachers: {
              include: {
                teacher: { select: { id: true, email: true } },
              },
            },
          },
        },
      },
    });

    if (!invitation) {
      throw new NotFoundException('Invalid class invitation link.');
    }
    if (invitation.revokedAt) {
      throw new BadRequestException('This invitation link has been revoked.');
    }
    if (invitation.expiresAt.getTime() <= Date.now()) {
      throw new BadRequestException('This invitation link has expired.');
    }
    if (
      invitation.maxUses !== null &&
      invitation.usedCount >= invitation.maxUses
    ) {
      throw new BadRequestException(
        'This invitation link has reached its maximum usage limit.',
      );
    }
    if (invitation.classBatch.status !== ClassBatchStatus.Published) {
      throw new BadRequestException(
        'This class is not currently open for enrollment.',
      );
    }

    return invitation;
  }
}

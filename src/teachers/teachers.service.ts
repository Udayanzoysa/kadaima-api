import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ClassBatchStatus,
  CourseStatus,
  Prisma,
  QuizStatus,
  TeacherInquiryStatus,
  TeacherQuizVisibility,
  TeacherReviewStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { QuizService } from '../quiz/quiz.service';
import {
  CreateTeacherEnrollmentRequestDto,
  CreateTeacherInquiryDto,
  UpdateTeacherInquiryDto,
} from './dto/teacher-inquiry.dto';
import {
  TEACHER_PAGE_SECTION_IDS,
  TeacherPageLayoutDto,
  UpdateTeacherProfileDto,
  UpsertTeacherBannerDto,
  UpsertTeacherClassDto,
  UpsertTeacherPosterDto,
} from './dto/teacher-profile.dto';
import { assertValidSlug, slugFromName } from './slug.util';
import { isDemoTeacherEmail, publicTeacherProfileWhere } from './public-teacher-visibility';

const DEFAULT_PAGE_LAYOUT: TeacherPageLayoutDto = {
  sections: TEACHER_PAGE_SECTION_IDS.map((id) => ({ id, visible: true })),
};

const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function formatWeekdayLabel(weekday: number): string {
  return WEEKDAY_LABELS[weekday] ?? `Day ${weekday}`;
}

function formatTime24to12(hhmm: string): string {
  const [hRaw, mRaw = '00'] = hhmm.split(':');
  const h = Number(hRaw);
  if (!Number.isFinite(h)) return hhmm;
  const period = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 || 12;
  return `${hour12}:${mRaw} ${period}`;
}

function localizedText(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const candidate = obj.en || obj.si || obj.ta;
    return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : null;
  }
  return null;
}

@Injectable()
export class TeachersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly quizService: QuizService,
  ) {}

  async ensureProfileForUser(userId: string) {
    const existing = await this.prisma.teacherProfile.findUnique({
      where: { userId },
    });
    if (existing) return existing;

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    const displayName =
      user.name?.trim() ||
      [user.firstName, user.lastName].filter(Boolean).join(' ').trim() ||
      user.email.split('@')[0];

    let slug = slugFromName(displayName, user.email);
    slug = await this.uniqueSlug(slug);

    return this.prisma.teacherProfile.create({
      data: {
        userId,
        slug,
        displayName,
        title: `${displayName}'s classes`,
        description: 'Welcome to my learning page. Explore my quizzes below.',
        isPublic: false,
        reviewStatus: 'Pending',
        quizVisibility: TeacherQuizVisibility.ALL,
      },
    });
  }

  async getMyProfile(userId: string) {
    await this.ensureProfileForUser(userId);
    const { user, ...profile } = await this.prisma.teacherProfile.findUniqueOrThrow({
      where: { userId },
      include: {
        banners: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
        classes: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
        posters: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
        selectedQuizzes: { select: { quizId: true } },
        user: { select: { email: true } },
      },
    });

    const myQuizzes = await this.prisma.quiz.findMany({
      where: { createdById: userId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        title: true,
        status: true,
        coverImageUrl: true,
      },
    });

    const myCourses = await this.prisma.course.findMany({
      where: { createdById: userId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        title: true,
        status: true,
        _count: {
          select: {
            modules: true,
            quizzes: true,
            classBatches: true,
          },
        },
      },
    });

    const myClasses = await this.prisma.classBatch.findMany({
      where: {
        OR: [
          { primaryTeacherId: userId },
          { teachers: { some: { teacherId: userId } } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        title: true,
        status: true,
        grade: true,
        subject: true,
      },
    });

    return {
      ...profile,
      isPublic: profile.isPublic && !isDemoTeacherEmail(user.email),
      selectedQuizIds: profile.selectedQuizzes.map((r) => r.quizId),
      myQuizzes,
      myCourses,
      myClasses,
    };
  }

  async updateMyProfile(userId: string, dto: UpdateTeacherProfileDto) {
    const profile = await this.ensureProfileForUser(userId);

    if (dto.isPublic === true) {
      if (profile.reviewStatus !== TeacherReviewStatus.Active) {
        throw new BadRequestException(
          'You can publish your landing page once an administrator verifies your teacher account.',
        );
      }
      const user = await this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { email: true },
      });
      if (isDemoTeacherEmail(user.email)) {
        throw new BadRequestException('Demo teacher accounts cannot publish a public landing page.');
      }
    }

    let slug = profile.slug;
    if (dto.slug !== undefined) {
      try {
        slug = assertValidSlug(dto.slug);
      } catch (e) {
        throw new BadRequestException(e instanceof Error ? e.message : 'Invalid slug');
      }
      if (slug !== profile.slug) {
        const taken = await this.prisma.teacherProfile.findUnique({ where: { slug } });
        if (taken) throw new ConflictException('This slug is already taken.');
      }
    }

    const quizVisibility =
      dto.quizVisibility !== undefined ? dto.quizVisibility : profile.quizVisibility;

    if (dto.selectedQuizIds !== undefined) {
      const uniqueIds = [...new Set(dto.selectedQuizIds)];
      if (uniqueIds.length) {
        const owned = await this.prisma.quiz.findMany({
          where: { id: { in: uniqueIds }, createdById: userId },
          select: { id: true },
        });
        if (owned.length !== uniqueIds.length) {
          throw new BadRequestException(
            'You can only feature quizzes that you created.',
          );
        }
      }

      await this.prisma.$transaction([
        this.prisma.teacherProfileQuiz.deleteMany({ where: { profileId: profile.id } }),
        ...(uniqueIds.length
          ? [
              this.prisma.teacherProfileQuiz.createMany({
                data: uniqueIds.map((quizId) => ({
                  profileId: profile.id,
                  quizId,
                })),
              }),
            ]
          : []),
      ]);
    }

    if (
      quizVisibility === TeacherQuizVisibility.SELECTED &&
      dto.selectedQuizIds !== undefined &&
      dto.selectedQuizIds.length === 0
    ) {
      // Allowed: SELECTED with empty list shows no quizzes until they pick some.
    }

    let pageLayoutValue: Prisma.InputJsonValue | typeof Prisma.DbNull | undefined =
      undefined;
    if (dto.pageLayout !== undefined) {
      pageLayoutValue =
        dto.pageLayout === null
          ? Prisma.DbNull
          : (this.normalizePageLayout(dto.pageLayout) as unknown as Prisma.InputJsonValue);
    }

    await this.prisma.teacherProfile.update({
      where: { id: profile.id },
      data: {
        slug,
        displayName: dto.displayName?.trim() || profile.displayName,
        title: dto.title !== undefined ? dto.title?.trim() || null : undefined,
        description:
          dto.description !== undefined ? dto.description?.trim() || null : undefined,
        aboutText:
          dto.aboutText !== undefined ? dto.aboutText?.trim() || null : undefined,
        contactText:
          dto.contactText !== undefined ? dto.contactText?.trim() || null : undefined,
        contactPhone:
          dto.contactPhone !== undefined ? dto.contactPhone?.trim() || null : undefined,
        contactWhatsappUrl:
          dto.contactWhatsappUrl !== undefined
            ? dto.contactWhatsappUrl?.trim() || null
            : undefined,
        contactAddress:
          dto.contactAddress !== undefined
            ? dto.contactAddress?.trim() || null
            : undefined,
        sideBannerUrl:
          dto.sideBannerUrl !== undefined ? dto.sideBannerUrl || null : undefined,
        isPublic: dto.isPublic !== undefined ? dto.isPublic : undefined,
        quizVisibility,
        ...(pageLayoutValue !== undefined ? { pageLayout: pageLayoutValue } : {}),
      },
    });

    return this.getMyProfile(userId);
  }

  async listPublicTeachers() {
    const profiles = await this.prisma.teacherProfile.findMany({
      where: publicTeacherProfileWhere,
      orderBy: [{ displayName: 'asc' }, { slug: 'asc' }],
      select: {
        id: true,
        slug: true,
        displayName: true,
        title: true,
        sideBannerUrl: true,
        isPublic: true,
        reviewStatus: true,
        user: {
          select: {
            classBatchesOwned: {
              where: { status: ClassBatchStatus.Published, subject: { not: null } },
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: { subject: true },
            },
          },
        },
      },
    });

    return profiles.map(({ user, ...profile }) => ({
      ...profile,
      subject: user.classBatchesOwned[0]?.subject?.trim() || null,
    }));
  }

  async getPublicBySlug(slug: string) {
    const normalized = slug.trim().toLowerCase();
    const profile = await this.prisma.teacherProfile.findFirst({
      where: {
        slug: normalized,
        ...publicTeacherProfileWhere,
      },
      include: {
        banners: {
          where: { isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        },
        classes: {
          where: { isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        },
        posters: {
          where: { isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        },
        selectedQuizzes: { select: { quizId: true } },
        user: {
          select: { id: true, name: true, firstName: true, lastName: true },
        },
      },
    });
    if (!profile) {
      throw new NotFoundException('Teacher page not found or not published.');
    }

    const { user, selectedQuizzes, ...rest } = profile;

    // Fetch published classroom batches for this teacher if any exist
    const classroomBatches = await this.prisma.classBatch.findMany({
      where: {
        OR: [
          { primaryTeacherId: user.id },
          { teachers: { some: { teacherId: user.id } } },
        ],
        status: 'Published' as any,
      },
      include: {
        course: { select: { id: true, title: true } },
        schedules: {
          select: {
            id: true,
            weekday: true,
            localStartTime: true,
            localEndTime: true,
            timezone: true,
            locationType: true,
          },
          orderBy: [{ weekday: 'asc' }, { localStartTime: 'asc' }],
        },
        feePlans: {
          where: { isActive: true },
          select: { amountMinor: true, currency: true, frequency: true },
        },
        _count: {
          select: { enrollments: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Fetch published courses created by this teacher
    const teacherCourses = await this.prisma.course.findMany({
      where: {
        createdById: user.id,
        status: CourseStatus.Published,
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        title: true,
        description: true,
        modules: {
          where: { status: CourseStatus.Published },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          select: {
            id: true,
            title: true,
          },
        },
        _count: {
          select: {
            modules: { where: { status: CourseStatus.Published } },
            quizzes: { where: { status: QuizStatus.Published } },
            classBatches: { where: { status: 'Published' as any } },
          },
        },
      },
    });

    // Fetch upcoming sessions (without exposing private video/meeting URLs)
    const upcomingSessions = await this.prisma.classSession.findMany({
      where: {
        classBatch: {
          OR: [
            { primaryTeacherId: user.id },
            { teachers: { some: { teacherId: user.id } } },
          ],
          status: 'Published' as any,
        },
        startsAtUtc: { gte: new Date() },
        deletedAt: null,
        status: { not: 'CANCELLED' as any },
      },
      select: {
        id: true,
        startsAtUtc: true,
        endsAtUtc: true,
        localDate: true,
        timezone: true,
        status: true,
        title: true,
        classBatch: {
          select: {
            id: true,
            grade: true,
            subject: true,
            title: true,
          },
        },
      },
      orderBy: [{ startsAtUtc: 'asc' }],
      take: 8,
    });

    const selectedQuizIds = selectedQuizzes.map((q) => q.quizId);
    const publishedQuizzesCount =
      profile.quizVisibility === TeacherQuizVisibility.SELECTED
        ? selectedQuizIds.length > 0
          ? await this.prisma.quiz.count({
              where: {
                createdById: user.id,
                status: QuizStatus.Published,
                id: { in: selectedQuizIds },
              },
            })
          : 0
        : await this.prisma.quiz.count({
            where: { createdById: user.id, status: QuizStatus.Published },
          });

    const activeEnrollmentsCount = await this.prisma.classEnrollment.count({
      where: {
        classBatch: {
          OR: [
            { primaryTeacherId: user.id },
            { teachers: { some: { teacherId: user.id } } },
          ],
        },
        status: 'ACTIVE' as any,
      },
    });

    const classByCourseId = new Map<string, string>();
    for (const b of classroomBatches) {
      if (b.courseId && !classByCourseId.has(b.courseId)) {
        classByCourseId.set(b.courseId, b.id);
      }
    }

    const formattedClassroomClasses = classroomBatches.map((b) => {
      const formattedSchedules = (b as any).schedules.map((s) => {
        const weekdayLabel = formatWeekdayLabel(s.weekday);
        const timeRange = `${formatTime24to12(s.localStartTime)} - ${formatTime24to12(s.localEndTime)}`;
        return {
          id: s.id,
          weekday: s.weekday,
          weekdayLabel,
          localStartTime: s.localStartTime,
          localEndTime: s.localEndTime,
          timeRange,
          timezone: s.timezone,
          locationType: s.locationType,
        };
      });
      const scheduleSummary = formattedSchedules
        .map((s) => `${s.weekdayLabel} • ${s.timeRange}`)
        .join(', ');
      const plan = b.feePlans[0];
      const freqLabel = plan?.frequency === 'ONE_TIME' ? 'one-time' : 'monthly';
      const fee = plan
        ? `${plan.currency} ${(plan.amountMinor / 100).toLocaleString()} / ${freqLabel}`
        : null;
      return {
        id: b.id,
        title: localizedText(b.title) || localizedText((b as any).course?.title) || 'Class Batch',
        description: localizedText(b.description),
        subject: b.subject || null,
        grade: b.grade || null,
        courseId: b.courseId,
        courseTitle: (b as any).course?.title || null,
        scheduleTime: scheduleSummary || null,
        schedules: formattedSchedules,
        location: 'Live Class',
        classDate: b.grade || null,
        feeLabel: fee,
        isLive: true,
        isClassroomBatch: true,
      };
    });

    const formattedCourses = teacherCourses.map((c) => ({
      id: c.id,
      title: c.title,
      description: c.description,
      modules: c.modules,
      modulesCount: c._count.modules,
      quizzesCount: c._count.quizzes,
      classesCount: c._count.classBatches,
      linkedClassId: classByCourseId.get(c.id) ?? null,
    }));

    const primarySubject =
      classroomBatches.find((b) => b.subject?.trim())?.subject?.trim() || null;
    const totalClassesCount = profile.classes.length + formattedClassroomClasses.length;

    return {
      ...rest,
      subject: primarySubject,
      publicUrlPath: `/t/${profile.slug}`,
      teacherUserId: user.id,
      stats: {
        studentsCount: activeEnrollmentsCount,
        classesCount: totalClassesCount,
        coursesCount: formattedCourses.length,
        quizzesCount: publishedQuizzesCount,
      },
      courses: formattedCourses,
      classroomClasses: formattedClassroomClasses,
      upcomingSessions,
    };
  }

  async listPublicQuizzes(
    slug: string,
    guestSessionId?: string,
    userId?: string,
  ) {
    await this.getPublicBySlug(slug);
    return this.quizService.listPublishedQuizzes(guestSessionId, userId, slug);
  }

  async addBanner(userId: string, dto: UpsertTeacherBannerDto) {
    const profile = await this.ensureProfileForUser(userId);
    return this.prisma.teacherBanner.create({
      data: {
        profileId: profile.id,
        imageUrl: dto.imageUrl,
        linkUrl: dto.linkUrl ?? null,
        title: dto.title ?? null,
        subtitle: dto.subtitle ?? null,
        ctaLabel: dto.ctaLabel ?? null,
        sortOrder: dto.sortOrder ?? 0,
        isActive: dto.isActive ?? true,
      },
    });
  }

  async updateBanner(userId: string, bannerId: string, dto: UpsertTeacherBannerDto) {
    const banner = await this.requireOwnedBanner(userId, bannerId);
    return this.prisma.teacherBanner.update({
      where: { id: banner.id },
      data: {
        imageUrl: dto.imageUrl,
        linkUrl: dto.linkUrl ?? null,
        title: dto.title ?? null,
        subtitle: dto.subtitle ?? null,
        ctaLabel: dto.ctaLabel ?? null,
        sortOrder: dto.sortOrder ?? banner.sortOrder,
        isActive: dto.isActive ?? banner.isActive,
      },
    });
  }

  async deleteBanner(userId: string, bannerId: string) {
    await this.requireOwnedBanner(userId, bannerId);
    await this.prisma.teacherBanner.delete({ where: { id: bannerId } });
    return { deleted: true };
  }

  async reorderBanners(userId: string, ids: string[]) {
    const profile = await this.ensureProfileForUser(userId);
    const uniqueIds = [...new Set(ids)];
    const owned = await this.prisma.teacherBanner.findMany({
      where: { profileId: profile.id },
      select: { id: true },
    });
    const ownedIds = new Set(owned.map((b) => b.id));
    if (
      uniqueIds.length !== owned.length ||
      uniqueIds.some((id) => !ownedIds.has(id))
    ) {
      throw new BadRequestException(
        'Reorder list must include every banner for this page exactly once.',
      );
    }
    await this.prisma.$transaction(
      uniqueIds.map((id, index) =>
        this.prisma.teacherBanner.update({
          where: { id },
          data: { sortOrder: index },
        }),
      ),
    );
    return this.getMyProfile(userId);
  }

  async addClass(userId: string, dto: UpsertTeacherClassDto) {
    const profile = await this.ensureProfileForUser(userId);
    return this.prisma.teacherClass.create({
      data: {
        profileId: profile.id,
        title: dto.title.trim(),
        description: dto.description ?? null,
        scheduleTime: dto.scheduleTime?.trim() || null,
        location: dto.location?.trim() || null,
        classDate: dto.classDate?.trim() || null,
        feeLabel: dto.feeLabel?.trim() || null,
        whatsappGroupUrl: dto.whatsappGroupUrl?.trim() || null,
        sortOrder: dto.sortOrder ?? 0,
        isActive: dto.isActive ?? true,
      },
    });
  }

  async updateClass(userId: string, classId: string, dto: UpsertTeacherClassDto) {
    const row = await this.requireOwnedClass(userId, classId);
    return this.prisma.teacherClass.update({
      where: { id: row.id },
      data: {
        title: dto.title.trim(),
        description: dto.description ?? null,
        scheduleTime: dto.scheduleTime?.trim() || null,
        location: dto.location?.trim() || null,
        classDate: dto.classDate?.trim() || null,
        feeLabel: dto.feeLabel?.trim() || null,
        whatsappGroupUrl:
          dto.whatsappGroupUrl !== undefined
            ? dto.whatsappGroupUrl?.trim() || null
            : row.whatsappGroupUrl,
        sortOrder: dto.sortOrder ?? row.sortOrder,
        isActive: dto.isActive ?? row.isActive,
      },
    });
  }

  async deleteClass(userId: string, classId: string) {
    await this.requireOwnedClass(userId, classId);
    await this.prisma.teacherClass.delete({ where: { id: classId } });
    return { deleted: true };
  }

  async addPoster(userId: string, dto: UpsertTeacherPosterDto) {
    const profile = await this.ensureProfileForUser(userId);
    const count = await this.prisma.teacherPoster.count({
      where: { profileId: profile.id },
    });
    return this.prisma.teacherPoster.create({
      data: {
        profileId: profile.id,
        imageUrl: dto.imageUrl,
        linkUrl: dto.linkUrl ?? null,
        title: dto.title?.trim() || null,
        placement: dto.placement,
        sortOrder: dto.sortOrder ?? count,
        isActive: dto.isActive ?? true,
      },
    });
  }

  async updatePoster(userId: string, posterId: string, dto: UpsertTeacherPosterDto) {
    const poster = await this.requireOwnedPoster(userId, posterId);
    return this.prisma.teacherPoster.update({
      where: { id: poster.id },
      data: {
        imageUrl: dto.imageUrl,
        linkUrl: dto.linkUrl ?? null,
        title: dto.title?.trim() || null,
        placement: dto.placement,
        sortOrder: dto.sortOrder ?? poster.sortOrder,
        isActive: dto.isActive ?? poster.isActive,
      },
    });
  }

  async deletePoster(userId: string, posterId: string) {
    await this.requireOwnedPoster(userId, posterId);
    await this.prisma.teacherPoster.delete({ where: { id: posterId } });
    return { deleted: true };
  }

  async reorderPosters(userId: string, ids: string[]) {
    const profile = await this.ensureProfileForUser(userId);
    const uniqueIds = [...new Set(ids)];
    const owned = await this.prisma.teacherPoster.findMany({
      where: { profileId: profile.id },
      select: { id: true },
    });
    const ownedIds = new Set(owned.map((p) => p.id));
    if (
      uniqueIds.length !== owned.length ||
      uniqueIds.some((id) => !ownedIds.has(id))
    ) {
      throw new BadRequestException(
        'Reorder list must include every poster for this page exactly once.',
      );
    }
    await this.prisma.$transaction(
      uniqueIds.map((id, index) =>
        this.prisma.teacherPoster.update({
          where: { id },
          data: { sortOrder: index },
        }),
      ),
    );
    return this.getMyProfile(userId);
  }

  async reorderClasses(userId: string, ids: string[]) {
    const profile = await this.ensureProfileForUser(userId);
    const uniqueIds = [...new Set(ids)];
    const owned = await this.prisma.teacherClass.findMany({
      where: { profileId: profile.id },
      select: { id: true },
    });
    const ownedIds = new Set(owned.map((c) => c.id));
    if (
      uniqueIds.length !== owned.length ||
      uniqueIds.some((id) => !ownedIds.has(id))
    ) {
      throw new BadRequestException(
        'Reorder list must include every class for this page exactly once.',
      );
    }
    await this.prisma.$transaction(
      uniqueIds.map((id, index) =>
        this.prisma.teacherClass.update({
          where: { id },
          data: { sortOrder: index },
        }),
      ),
    );
    return this.getMyProfile(userId);
  }

  private normalizePageLayout(layout: TeacherPageLayoutDto): TeacherPageLayoutDto {
    if (!layout?.sections?.length) {
      throw new BadRequestException('pageLayout.sections is required');
    }

    const seen = new Set<string>();
    const sections = layout.sections.map((s) => {
      if (!TEACHER_PAGE_SECTION_IDS.includes(s.id as (typeof TEACHER_PAGE_SECTION_IDS)[number])) {
        throw new BadRequestException(`Invalid section id: ${s.id}`);
      }
      if (seen.has(s.id)) {
        throw new BadRequestException(`Duplicate section id: ${s.id}`);
      }
      seen.add(s.id);
      return { id: s.id, visible: Boolean(s.visible) };
    });

    for (const id of TEACHER_PAGE_SECTION_IDS) {
      if (!seen.has(id)) {
        sections.push({ id, visible: true });
      }
    }

    return { sections };
  }

  /** Expose default layout for clients that want an empty starting state. */
  getDefaultPageLayout() {
    return DEFAULT_PAGE_LAYOUT;
  }

  private async requireOwnedBanner(userId: string, bannerId: string) {
    const profile = await this.ensureProfileForUser(userId);
    const banner = await this.prisma.teacherBanner.findFirst({
      where: { id: bannerId, profileId: profile.id },
    });
    if (!banner) throw new NotFoundException('Banner not found');
    return banner;
  }

  private async requireOwnedClass(userId: string, classId: string) {
    const profile = await this.ensureProfileForUser(userId);
    const row = await this.prisma.teacherClass.findFirst({
      where: { id: classId, profileId: profile.id },
    });
    if (!row) throw new NotFoundException('Class not found');
    return row;
  }

  private async requireOwnedPoster(userId: string, posterId: string) {
    const profile = await this.ensureProfileForUser(userId);
    const row = await this.prisma.teacherPoster.findFirst({
      where: { id: posterId, profileId: profile.id },
    });
    if (!row) throw new NotFoundException('Poster not found');
    return row;
  }

  async createPublicInquiry(slug: string, dto: CreateTeacherInquiryDto) {
    const normalized = slug.trim().toLowerCase();
    const profile = await this.prisma.teacherProfile.findFirst({
      where: { slug: normalized, ...publicTeacherProfileWhere },
      select: { id: true },
    });
    if (!profile) throw new NotFoundException('Teacher page not found');

    const recent = await this.prisma.teacherContactInquiry.findFirst({
      where: {
        profileId: profile.id,
        mobileNumber: dto.mobileNumber.trim(),
        createdAt: { gte: new Date(Date.now() - 2 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (recent) {
      throw new BadRequestException(
        'Please wait a moment before sending another inquiry.',
      );
    }

    const inquiry = await this.prisma.teacherContactInquiry.create({
      data: {
        profileId: profile.id,
        studentName: dto.studentName.trim(),
        mobileNumber: dto.mobileNumber.trim(),
        email: dto.email?.trim() || null,
        message: dto.message.trim(),
        guestSessionId: dto.guestSessionId?.trim() || null,
        userId: dto.userId?.trim() || null,
        status: TeacherInquiryStatus.NEW,
      },
    });

    return {
      id: inquiry.id,
      message: 'Inquiry sent. The teacher will get back to you soon.',
    };
  }

  async createPublicEnrollmentRequest(
    slug: string,
    dto: CreateTeacherEnrollmentRequestDto,
  ) {
    const normalized = slug.trim().toLowerCase();
    const profile = await this.prisma.teacherProfile.findFirst({
      where: { slug: normalized, ...publicTeacherProfileWhere },
      include: {
        user: { select: { id: true, email: true } },
      },
    });
    if (!profile) throw new NotFoundException('Teacher page not found');

    // Anti-spam 2-minute cooldown per mobile
    const recent = await this.prisma.teacherContactInquiry.findFirst({
      where: {
        profileId: profile.id,
        mobileNumber: dto.mobileNumber.trim(),
        createdAt: { gte: new Date(Date.now() - 2 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (recent) {
      throw new BadRequestException(
        'Please wait a moment before sending another request.',
      );
    }

    const className = dto.className || dto.classId;
    let enrollmentStatus: string = 'PENDING';

    if (dto.userId) {
      const isBatch = await this.prisma.classBatch.findUnique({
        where: { id: dto.classId },
        select: { id: true },
      });
      if (isBatch) {
        const existingEnrollment = await this.prisma.classEnrollment.findUnique({
          where: {
            classId_studentId: {
              classId: dto.classId,
              studentId: dto.userId,
            },
          },
        });
        if (existingEnrollment) {
          if (existingEnrollment.status === 'ACTIVE') {
            return {
              status: 'ACTIVE',
              message: 'You are already actively enrolled in this class.',
            };
          }
          if (existingEnrollment.status === 'PENDING') {
            return {
              status: 'PENDING',
              message: 'Your enrollment request is already pending teacher review.',
            };
          }
        } else {
          await this.prisma.classEnrollment.create({
            data: {
              classId: dto.classId,
              studentId: dto.userId,
              status: 'PENDING' as any,
              note: dto.note || `Landing page request from ${dto.studentName}`,
            },
          });
        }
      }
    }

    const inquiry = await this.prisma.teacherContactInquiry.create({
      data: {
        profileId: profile.id,
        studentName: dto.studentName.trim(),
        mobileNumber: dto.mobileNumber.trim(),
        email: dto.email?.trim() || null,
        message: `[Enrollment Request] Class: ${className}. ${dto.note?.trim() || ''}`.trim(),
        guestSessionId: dto.guestSessionId?.trim() || null,
        userId: dto.userId?.trim() || null,
        status: TeacherInquiryStatus.NEW,
      },
    });

    return {
      id: inquiry.id,
      status: enrollmentStatus,
      message: 'Enrollment request submitted! The teacher will review and contact you shortly.',
    };
  }

  async listMyInquiries(userId: string) {
    const profile = await this.ensureProfileForUser(userId);
    return this.prisma.teacherContactInquiry.findMany({
      where: { profileId: profile.id },
      orderBy: { createdAt: 'desc' },
    });
  }

  async updateMyInquiry(
    userId: string,
    inquiryId: string,
    dto: UpdateTeacherInquiryDto,
  ) {
    const profile = await this.ensureProfileForUser(userId);
    const existing = await this.prisma.teacherContactInquiry.findFirst({
      where: { id: inquiryId, profileId: profile.id },
    });
    if (!existing) throw new NotFoundException('Inquiry not found');

    return this.prisma.teacherContactInquiry.update({
      where: { id: inquiryId },
      data: {
        status: dto.status !== undefined ? dto.status : undefined,
      },
    });
  }

  private async uniqueSlug(base: string) {
    let candidate = base;
    let i = 0;
    while (true) {
      try {
        candidate = assertValidSlug(candidate);
      } catch {
        candidate = `teacher-${Date.now().toString(36)}`;
      }
      const exists = await this.prisma.teacherProfile.findUnique({
        where: { slug: candidate },
      });
      if (!exists) return candidate;
      i += 1;
      candidate = `${base}-${i}`;
    }
  }
}

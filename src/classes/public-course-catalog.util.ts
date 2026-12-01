import {
  ClassBatchStatus,
  ClassEnrollmentStatus,
  ClassLocationType,
  CourseStatus,
  LessonStatus,
  PrismaClient,
  QuizStatus,
  Role,
} from '@prisma/client';
import { courseKindFromEnTitle } from '../settings/homepage-config.types';
import {
  getPublishedTeacherProfile,
  publicTeacherOwnerVisibilitySelect,
  publicTeacherProfileVisibilitySelect,
} from '../teachers/public-teacher-visibility';

const FULL_WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

function to12Hour(hhmm: string): string {
  const [hRaw, mRaw = '00'] = hhmm.split(':');
  const h = Number(hRaw);
  if (!Number.isFinite(h)) return hhmm;
  const period = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 || 12;
  return `${hour12}:${mRaw} ${period}`;
}

export type PublicLearningType = 'LIVE' | 'HYBRID' | 'RECORDED';

function deriveLearningType(
  schedules: Array<{ locationType: ClassLocationType }>,
): PublicLearningType {
  if (!schedules || schedules.length === 0) return 'RECORDED';
  const types = new Set(schedules.map((s) => s.locationType));
  if (
    types.has(ClassLocationType.HYBRID) ||
    (types.has(ClassLocationType.ONLINE) && types.has(ClassLocationType.PHYSICAL))
  ) {
    return 'HYBRID';
  }
  return 'LIVE';
}

export async function queryPublishedTeacherCourses(prisma: PrismaClient) {
  const courses = await prisma.course.findMany({
    where: {
      status: CourseStatus.Published,
      createdById: { not: null },
      createdBy: {
        role: { notIn: [Role.SUPER_ADMIN, Role.CUSTOMER_ADMIN] },
        OR: [
          { team: 'Teacher' },
          { teacherProfile: { isNot: null } },
          { customRole: { name: 'Teacher' } },
        ],
      },
    },
    orderBy: [{ createdAt: 'desc' }, { sortOrder: 'asc' }],
    select: {
      id: true,
      title: true,
      description: true,
      sortOrder: true,
      createdAt: true,
      updatedAt: true,
      createdBy: {
        select: {
          id: true,
          name: true,
          ...publicTeacherOwnerVisibilitySelect,
          teacherProfile: {
            select: {
              slug: true,
              displayName: true,
              sideBannerUrl: true,
              ...publicTeacherProfileVisibilitySelect,
            },
          },
        },
      },
      modules: {
        where: { status: CourseStatus.Published },
        select: {
          id: true,
          _count: {
            select: {
              lessons: { where: { status: LessonStatus.Published } },
            },
          },
        },
      },
      _count: {
        select: {
          quizzes: { where: { status: QuizStatus.Published } },
        },
      },
      classBatches: {
        where: { status: ClassBatchStatus.Published },
        orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }],
        select: {
          id: true,
          title: true,
          grade: true,
          subject: true,
          languages: true,
          capacity: true,
          startDate: true,
          endDate: true,
          createdAt: true,
          primaryTeacher: {
            select: {
              id: true,
              name: true,
              ...publicTeacherOwnerVisibilitySelect,
              teacherProfile: {
                select: {
                  slug: true,
                  displayName: true,
                  sideBannerUrl: true,
                  ...publicTeacherProfileVisibilitySelect,
                },
              },
            },
          },
          schedules: {
            select: {
              weekday: true,
              localStartTime: true,
              localEndTime: true,
              locationType: true,
            },
            orderBy: [{ weekday: 'asc' }, { localStartTime: 'asc' }],
          },
          feePlans: {
            where: { isActive: true },
            select: { amountMinor: true, currency: true, frequency: true },
            orderBy: { version: 'desc' },
            take: 1,
          },
          _count: {
            select: {
              enrollments: { where: { status: ClassEnrollmentStatus.ACTIVE } },
            },
          },
        },
      },
    },
  });

  return courses.map((c) => {
    const modulesCount = c.modules.length;
    const lessonsCount = c.modules.reduce(
      (sum, m) => sum + (m._count?.lessons ?? 0),
      0,
    );
    const studentsCount = c.classBatches.reduce(
      (sum, b) => sum + (b._count?.enrollments ?? 0),
      0,
    );

    const creatorProfile = getPublishedTeacherProfile(c.createdBy);
    const creatorName = creatorProfile?.displayName || c.createdBy?.name || null;
    const creatorSlug = creatorProfile?.slug ?? null;
    const creatorAvatarUrl = creatorProfile?.sideBannerUrl ?? null;

    const classBatches = c.classBatches.map((b) => {
      const plan = b.feePlans[0] ?? null;
      const freqLabel = plan?.frequency === 'ONE_TIME' ? 'One-Time' : 'Monthly';
      const feeLabel = plan
        ? `${plan.currency} ${(plan.amountMinor / 100).toLocaleString()} (${freqLabel})`
        : null;
      const scheduleSummary = b.schedules
        .map(
          (s) =>
            `${FULL_WEEKDAYS[s.weekday] ?? `Day ${s.weekday}`} · ${to12Hour(s.localStartTime)} – ${to12Hour(s.localEndTime)}`,
        )
        .join(', ');
      const learningType = deriveLearningType(b.schedules);
      const tProfile = getPublishedTeacherProfile(b.primaryTeacher);
      const tName = tProfile?.displayName || b.primaryTeacher?.name || creatorName;
      const tSlug = tProfile?.slug ?? null;
      const tAvatar = tProfile?.sideBannerUrl ?? null;

      return {
        id: b.id,
        title: b.title,
        grade: b.grade,
        subject: b.subject,
        languages: b.languages,
        capacity: b.capacity,
        startDate: b.startDate,
        endDate: b.endDate,
        createdAt: b.createdAt,
        studentsCount: b._count?.enrollments ?? 0,
        learningType,
        feePlan: plan
          ? {
              amountMinor: plan.amountMinor,
              currency: plan.currency,
              frequency: plan.frequency,
            }
          : null,
        feeLabel,
        scheduleSummary: scheduleSummary || null,
        teacherName: tName,
        teacherSlug: tSlug,
        teacherAvatarUrl: tAvatar,
      };
    });

    return {
      id: c.id,
      title: c.title,
      description: c.description,
      sortOrder: c.sortOrder,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      kind: courseKindFromEnTitle(c.title),
      modulesCount,
      lessonsCount,
      publishedQuizCount: c._count.quizzes,
      studentsCount,
      teacherName: creatorName,
      teacherSlug: creatorSlug,
      teacherAvatarUrl: creatorAvatarUrl,
      classBatches,
    };
  });
}

export function formatPublicCourseCardItem(
  course: Awaited<ReturnType<typeof queryPublishedTeacherCourses>>[number],
  preferredClassId?: string | null,
) {
  const targetClass =
    (preferredClassId
      ? course.classBatches.find((b) => b.id === preferredClassId)
      : undefined) ??
    course.classBatches[0] ??
    null;

  return {
    id: course.id,
    title: course.title,
    description: course.description,
    createdAt: course.createdAt,
    updatedAt: course.updatedAt,
    kind: course.kind,
    category: targetClass?.subject || course.kind,
    studentsCount: targetClass ? targetClass.studentsCount : course.studentsCount,
    totalCourseStudentsCount: course.studentsCount,
    modulesCount: course.modulesCount,
    lessonsCount: course.lessonsCount,
    publishedQuizCount: course.publishedQuizCount,
    teacherName: targetClass?.teacherName ?? course.teacherName,
    teacherSlug: targetClass ? targetClass.teacherSlug : course.teacherSlug,
    teacherAvatarUrl: targetClass ? targetClass.teacherAvatarUrl : course.teacherAvatarUrl,
    learningType: targetClass?.learningType ?? ('RECORDED' as PublicLearningType),
    languages: targetClass?.languages ?? ['en'],
    enrollmentDate:
      targetClass?.startDate ?? targetClass?.createdAt ?? course.createdAt,
    targetClass,
  };
}

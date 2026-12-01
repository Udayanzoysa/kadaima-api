import { TeacherReviewStatus, type Prisma } from '@prisma/client';

export const DEMO_TEACHER_EMAILS = [
  'teacher@gmail.com',
  'kavindi@gmail.com',
  'ruwan@gmail.com',
] as const;

export function isDemoTeacherEmail(email: string): boolean {
  return DEMO_TEACHER_EMAILS.some(
    (demoEmail) => demoEmail === email.toLowerCase(),
  );
}

const activeAccountStatus = 'Active';

export const publicTeacherProfileWhere = {
  isPublic: true,
  reviewStatus: TeacherReviewStatus.Active,
  user: {
    status: activeAccountStatus,
    NOT: { email: { in: [...DEMO_TEACHER_EMAILS], mode: 'insensitive' } },
  },
} satisfies Prisma.TeacherProfileWhereInput;

export const publicTeacherOwnerVisibilitySelect = {
  email: true,
  status: true,
} satisfies Prisma.UserSelect;

export const publicTeacherProfileVisibilitySelect = {
  isPublic: true,
  reviewStatus: true,
} satisfies Prisma.TeacherProfileSelect;

export function getPublishedTeacherProfile<
  T extends { isPublic: boolean; reviewStatus: TeacherReviewStatus },
>(
  teacher:
    | { email: string; status: string; teacherProfile: T | null }
    | null
    | undefined,
): T | null {
  if (
    !teacher ||
    teacher.status !== activeAccountStatus ||
    isDemoTeacherEmail(teacher.email)
  ) {
    return null;
  }

  const profile = teacher.teacherProfile;
  return profile?.isPublic &&
    profile.reviewStatus === TeacherReviewStatus.Active
    ? profile
    : null;
}

export const publicQuizAuthorSelect = {
  id: true,
  name: true,
  ...publicTeacherOwnerVisibilitySelect,
  teacherProfile: {
    select: {
      slug: true,
      displayName: true,
      ...publicTeacherProfileVisibilitySelect,
    },
  },
} satisfies Prisma.UserSelect;

export function formatPublicQuizAuthor(
  author: Prisma.UserGetPayload<{
    select: typeof publicQuizAuthorSelect;
  }> | null,
) {
  if (!author) return null;
  const profile = getPublishedTeacherProfile(author);
  return {
    id: author.id,
    name: author.name,
    teacherProfile: profile
      ? { slug: profile.slug, displayName: profile.displayName }
      : null,
  };
}

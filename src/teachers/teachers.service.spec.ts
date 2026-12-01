import { BadRequestException, NotFoundException } from '@nestjs/common';
import { TeacherReviewStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { QuizService } from '../quiz/quiz.service';
import {
  formatPublicQuizAuthor,
  publicTeacherProfileWhere,
} from './public-teacher-visibility';
import { TeachersService } from './teachers.service';

const publicProfile = {
  id: 'teacher-profile',
  slug: 'real-teacher',
  displayName: 'Real Teacher',
  title: 'Science Teacher',
  sideBannerUrl: null,
  isPublic: true,
  reviewStatus: TeacherReviewStatus.Active,
};

function createService() {
  const prisma = {
    teacherProfile: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    user: { findUniqueOrThrow: jest.fn() },
  };
  const quiz = { listPublishedQuizzes: jest.fn() };
  const service = new TeachersService(
    prisma as unknown as PrismaService,
    quiz as unknown as QuizService,
  );
  return { prisma, quiz, service };
}

describe('Public teacher visibility', () => {
  it('lists only opted-in verified non-demo teachers and returns no owner record', async () => {
    const { prisma, service } = createService();
    prisma.teacherProfile.findMany.mockResolvedValue([
      {
        ...publicProfile,
        user: { classBatchesOwned: [{ subject: 'Science' }] },
      },
    ]);

    await expect(service.listPublicTeachers()).resolves.toEqual([
      { ...publicProfile, subject: 'Science' },
    ]);
    expect(prisma.teacherProfile.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          isPublic: true,
          reviewStatus: TeacherReviewStatus.Active,
          user: {
            status: 'Active',
            NOT: {
              email: {
                in: [
                  'teacher@gmail.com',
                  'kavindi@gmail.com',
                  'ruwan@gmail.com',
                ],
                mode: 'insensitive',
              },
            },
          },
        },
      }),
    );
  });

  it('uses the directory policy for private landings and teacher quiz listings', async () => {
    const { prisma, quiz, service } = createService();
    prisma.teacherProfile.findFirst.mockResolvedValue(null);

    await expect(service.getPublicBySlug(' Private-Teacher ')).rejects.toThrow(
      NotFoundException,
    );
    expect(prisma.teacherProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { slug: 'private-teacher', ...publicTeacherProfileWhere },
      }),
    );
    await expect(service.listPublicQuizzes('private-teacher')).rejects.toThrow(
      NotFoundException,
    );
    expect(quiz.listPublishedQuizzes).not.toHaveBeenCalled();
  });

  it.each([
    { reviewStatus: TeacherReviewStatus.Pending, email: 'teacher@example.com' },
    { reviewStatus: TeacherReviewStatus.Active, email: 'Kavindi@Gmail.com' },
  ])(
    'rejects publication for an ineligible account',
    async ({ reviewStatus, email }) => {
      const { prisma, service } = createService();
      prisma.teacherProfile.findUnique.mockResolvedValue({
        ...publicProfile,
        reviewStatus,
      });
      prisma.user.findUniqueOrThrow.mockResolvedValue({ email });

      await expect(
        service.updateMyProfile('teacher-user', { isPublic: true }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.teacherProfile.update).not.toHaveBeenCalled();
    },
  );

  it('only exposes a quiz author profile when the teacher qualifies', () => {
    const author = {
      id: 'teacher-user',
      name: 'Teacher Name',
      status: 'Active',
      email: 'teacher@example.com',
      teacherProfile: publicProfile,
    };

    expect(formatPublicQuizAuthor(author)).toEqual({
      id: author.id,
      name: author.name,
      teacherProfile: {
        slug: publicProfile.slug,
        displayName: publicProfile.displayName,
      },
    });
    expect(
      formatPublicQuizAuthor({ ...author, email: 'Teacher@Gmail.Com' }),
    ).toMatchObject({ teacherProfile: null });
    expect(
      formatPublicQuizAuthor({ ...author, status: 'Inactive' }),
    ).toMatchObject({ teacherProfile: null });
    expect(
      formatPublicQuizAuthor({
        ...author,
        teacherProfile: { ...publicProfile, isPublic: false },
      }),
    ).toMatchObject({ teacherProfile: null });
    expect(
      formatPublicQuizAuthor({
        ...author,
        teacherProfile: { ...publicProfile, reviewStatus: 'Rejected' },
      }),
    ).toMatchObject({ teacherProfile: null });
  });
});

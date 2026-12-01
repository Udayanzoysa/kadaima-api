import { ForbiddenException } from '@nestjs/common';
import { CourseStatus, QuestionStatus, QuizStatus, Role } from '@prisma/client';
import { CourseService } from './course.service';
import { QuestionService } from '../question/question.service';
import { QuizService } from '../quiz/quiz.service';

describe('Teacher vs Admin Isolation (Courses, Modules & Questions)', () => {
  const teacherA = {
    id: '11111111-1111-4111-8111-111111111111',
    email: 'teacherA@kadaima.lk',
    role: Role.USER,
    team: 'Teacher',
  };

  const teacherB = {
    id: '22222222-2222-4222-8222-222222222222',
    email: 'teacherB@kadaima.lk',
    role: Role.USER,
    team: 'Teacher',
  };

  const adminUser = {
    id: '99999999-9999-4999-8999-999999999999',
    email: 'admin@kadaima.lk',
    role: Role.SUPER_ADMIN,
    team: 'Admin',
  };

  describe('CourseService & Module scoping', () => {
    let courseService: CourseService;
    let prismaMock: any;

    const courseA = {
      id: 'c1111111-1111-4111-8111-111111111111',
      title: { en: 'Course A', si: '', ta: '' },
      status: CourseStatus.Published,
      createdById: teacherA.id,
      modules: [],
    };

    const moduleA = {
      id: 'm1111111-1111-4111-8111-111111111111',
      courseId: courseA.id,
      title: { en: 'Module A', si: '', ta: '' },
      status: CourseStatus.Published,
      sortOrder: 0,
      createdById: teacherA.id,
    };

    beforeEach(() => {
      prismaMock = {
        course: {
          findMany: jest.fn().mockResolvedValue([courseA]),
          count: jest.fn().mockResolvedValue(1),
          findUnique: jest.fn().mockResolvedValue(courseA),
          create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'new-c', ...data })),
          update: jest.fn().mockResolvedValue(courseA),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          delete: jest.fn().mockResolvedValue(courseA),
        },
        module: {
          findMany: jest.fn().mockResolvedValue([moduleA]),
          count: jest.fn().mockResolvedValue(1),
          findFirst: jest.fn().mockResolvedValue(moduleA),
          create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'new-m', ...data })),
          update: jest.fn().mockResolvedValue(moduleA),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
          delete: jest.fn().mockResolvedValue(moduleA),
        },
        $queryRaw: jest.fn().mockResolvedValue([]),
      };
      courseService = new CourseService(prismaMock);
    });

    it('filters listCourses by createdById for teachers and leaves unfiltered for SUPER_ADMIN', async () => {
      await courseService.listCourses(undefined, undefined, teacherA);
      expect(prismaMock.course.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { createdById: teacherA.id } }),
      );

      await courseService.listCourses(undefined, undefined, adminUser);
      expect(prismaMock.course.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: {} }),
      );
    });

    it('sets createdById when teacher creates a course and module', async () => {
      await courseService.createCourse(
        { title: { en: 'My Course', si: '', ta: '' } },
        teacherA,
      );
      expect(prismaMock.course.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ createdById: teacherA.id }),
        }),
      );

      await courseService.createModule(
        courseA.id,
        { title: { en: 'My Module', si: '', ta: '' } },
        teacherA,
      );
      expect(prismaMock.module.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            courseId: courseA.id,
            createdById: teacherA.id,
          }),
        }),
      );
    });

    it('blocks Teacher B from reading, updating, deleting, or adding modules to Teacher A course', async () => {
      await expect(courseService.getCourse(courseA.id, teacherB)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        courseService.updateCourse(courseA.id, { status: CourseStatus.Archived }, teacherB),
      ).rejects.toThrow(ForbiddenException);
      await expect(courseService.deleteCourse(courseA.id, teacherB)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        courseService.listModules(courseA.id, undefined, undefined, teacherB),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        courseService.createModule(
          courseA.id,
          { title: { en: 'Hijack', si: '', ta: '' } },
          teacherB,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('allows SUPER_ADMIN to read, update, and list modules across all courses', async () => {
      await expect(courseService.getCourse(courseA.id, adminUser)).resolves.toBeDefined();
      await expect(
        courseService.listModules(courseA.id, undefined, undefined, adminUser),
      ).resolves.toHaveLength(1);
    });
  });

  describe('QuestionService scoping', () => {
    let questionService: QuestionService;
    let prismaMock: any;

    const questionA = {
      id: 'q1111111-1111-4111-8111-111111111111',
      createdById: teacherA.id,
      status: QuestionStatus.Published,
      choices: [],
    };

    beforeEach(() => {
      prismaMock = {
        question: {
          findMany: jest.fn().mockResolvedValue([questionA]),
          count: jest.fn().mockResolvedValue(1),
          findUnique: jest.fn().mockResolvedValue(questionA),
          update: jest.fn().mockResolvedValue(questionA),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          delete: jest.fn().mockResolvedValue(questionA),
        },
        studentResponse: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        $transaction: jest.fn().mockImplementation((fn: any) => fn(prismaMock)),
        $queryRaw: jest.fn().mockResolvedValue([]),
        $executeRaw: jest.fn().mockResolvedValue(0),
      };
      questionService = new QuestionService(prismaMock);
    });

    it('filters list and paginated list by createdById for teachers, but returns all for SUPER_ADMIN', async () => {
      await questionService.list(undefined, undefined, teacherA);
      expect(prismaMock.question.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { createdById: teacherA.id } }),
      );

      await questionService.list(undefined, undefined, adminUser);
      expect(prismaMock.question.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: {} }),
      );
    });

    it('blocks Teacher B from viewing, editing, changing status, or deleting Teacher A question', async () => {
      await expect(questionService.getById(questionA.id, teacherB)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        questionService.update(questionA.id, { points: 5 }, teacherB),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        questionService.updateStatus(questionA.id, QuestionStatus.Archived, teacherB),
      ).rejects.toThrow(ForbiddenException);
      await expect(questionService.delete(questionA.id, teacherB)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows SUPER_ADMIN to view and manage any teacher question', async () => {
      await expect(questionService.getById(questionA.id, adminUser)).resolves.toBeDefined();
      await expect(
        questionService.updateStatus(questionA.id, QuestionStatus.Published, adminUser),
      ).resolves.toBeDefined();
    });
  });

  describe('QuizService scoping', () => {
    let quizService: QuizService;
    let prismaMock: any;

    const quizA = {
      id: 'z1111111-1111-4111-8111-111111111111',
      createdById: teacherA.id,
      courseId: 'c1111111-1111-4111-8111-111111111111',
      status: QuizStatus.Published,
      priceLkr: null,
      quizQuestions: [],
      sections: [],
      _count: { quizQuestions: 0, attempts: 0 },
    };

    beforeEach(() => {
      prismaMock = {
        quiz: {
          findMany: jest.fn().mockResolvedValue([quizA]),
          count: jest.fn().mockResolvedValue(1),
          findUnique: jest.fn().mockResolvedValue(quizA),
          update: jest.fn().mockResolvedValue(quizA),
          updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          delete: jest.fn().mockResolvedValue(quizA),
        },
        $queryRaw: jest.fn().mockResolvedValue([]),
      };
      quizService = new QuizService(prismaMock);
    });

    it('filters listQuizzes by createdById for teachers, and allows SUPER_ADMIN to see all', async () => {
      await quizService.listQuizzes(undefined, undefined, teacherA);
      expect(prismaMock.quiz.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { createdById: teacherA.id } }),
      );

      await quizService.listQuizzes(undefined, undefined, adminUser);
      expect(prismaMock.quiz.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: {} }),
      );
    });

    it('blocks Teacher B from reading, updating, changing status, or deleting Teacher A quiz', async () => {
      await expect(quizService.getQuizById(quizA.id, teacherB)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        quizService.updateQuiz(quizA.id, { status: QuizStatus.Archived }, teacherB),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        quizService.updateQuizStatus(quizA.id, QuizStatus.Archived, teacherB),
      ).rejects.toThrow(ForbiddenException);
      await expect(quizService.deleteQuiz(quizA.id, teacherB)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows SUPER_ADMIN to view and manage any teacher quiz', async () => {
      await expect(quizService.getQuizById(quizA.id, adminUser)).resolves.toBeDefined();
      await expect(
        quizService.updateQuizStatus(quizA.id, QuizStatus.Published, adminUser),
      ).resolves.toBeDefined();
    });
  });
});

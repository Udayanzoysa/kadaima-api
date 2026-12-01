import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ClassBatchStatus,
  ClassEnrollmentStatus,
  CourseStatus,
  Prisma,
  QuizStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  UpdateNotificationSettingsDto,
  UpdateSmsSettingsDto,
  UpdateSmtpSettingsDto,
} from './dto/notification-settings.dto';
import { NotificationConfigService } from './notification-config.service';
import { UpdateBillingSettingsDto } from './dto/billing-settings.dto';
import { UpdateAiSettingsDto } from './dto/ai-settings.dto';
import { UpdateSeoSettingsDto } from './dto/seo-settings.dto';
import { UpdateHomepageSettingsDto } from './dto/homepage-settings.dto';
import {
  DEFAULT_SMTP_CONFIG,
  mergeBilling,
  SmsConfig,
  SmtpConfig,
} from './notification-config.types';
import { mergeSeo } from './seo-config.types';
import {
  courseKindFromEnTitle,
  HomepageCategoryConfig,
  HomepageConfig,
  mergeHomepage,
  seedRankForKind,
} from './homepage-config.types';

const SETTINGS_ID = 'default';

export interface AiChatConfig {
  enabled: boolean;
  provider: 'gemini';
  model: string;
  apiKey: string;
  fallbacks: string;
}

@Injectable()
export class SettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationConfig: NotificationConfigService,
    private readonly config: ConfigService,
  ) {}

  async getBillingSettings() {
    const row = await this.ensureRow();
    const billing = mergeBilling(row.billing);
    return {
      monthlyStudentFeeLkr: billing.monthlyStudentFeeLkr,
      paymentMode: billing.paymentMode,
      platformPct: billing.platformPct,
      teacherPoolPct: billing.teacherPoolPct,
      updatedAt: row.updatedAt,
    };
  }

  async updateBillingSettings(dto: UpdateBillingSettingsDto, updatedBy?: string) {
    const row = await this.ensureRow();
    const current = mergeBilling(row.billing);
    const billing = mergeBilling({
      monthlyStudentFeeLkr: dto.monthlyStudentFeeLkr,
      paymentMode: dto.paymentMode,
      platformPct: dto.platformPct ?? current.platformPct,
      teacherPoolPct: dto.teacherPoolPct ?? current.teacherPoolPct,
    });
    await this.prisma.systemSetting.update({
      where: { id: SETTINGS_ID },
      data: {
        billing: billing as unknown as Prisma.InputJsonValue,
        updatedBy: updatedBy ?? null,
      },
    });
    return this.getBillingSettings();
  }

  async getNotificationSettings() {
    const row = await this.ensureRow();
    const smtp = this.notificationConfig.mergeSmtp(row.smtp);
    const sms = this.notificationConfig.mergeSms(row.sms);

    return {
      smtp: {
        host: smtp.host,
        port: smtp.port,
        encryption: smtp.encryption,
        user: smtp.user,
        from: smtp.from,
        hasPassword: Boolean(smtp.pass),
      },
      sms: {
        provider: sms.provider,
        hutchApiUrl: sms.hutchApiUrl,
        hutchUsername: sms.hutchUsername,
        hasHutchApiKey: Boolean(sms.hutchApiKey),
        notifyUserId: sms.notifyUserId,
        hasNotifyApiKey: Boolean(sms.notifyApiKey),
        notifySenderId: sms.notifySenderId,
        notifyApiUrl: sms.notifyApiUrl,
      },
      updatedAt: row.updatedAt,
    };
  }

  /** Resolved AI config for runtime use (includes secret key). */
  async getAiChatConfig(): Promise<AiChatConfig> {
    const row = await this.ensureRow();
    return this.mergeAi(row.ai);
  }

  async getAiSettings() {
    const cfg = await this.getAiChatConfig();
    return {
      enabled: cfg.enabled,
      provider: cfg.provider,
      model: cfg.model,
      fallbacks: cfg.fallbacks,
      hasApiKey: Boolean(cfg.apiKey),
      /** Hint only — Flash Live is voice; text chat uses Flash (non-Live). */
      note:
        'Kadaima Expert + WhatsApp use Gemini text models (generateContent). ' +
        'Gemini 3 Flash Live is a separate voice Live API and is not used for this chatbot.',
      recommendedModel: 'gemini-3-flash-preview',
    };
  }

  async updateAiSettings(dto: UpdateAiSettingsDto, updatedBy?: string) {
    const current = await this.getAiChatConfig();
    const next: AiChatConfig = {
      enabled: dto.enabled ?? current.enabled,
      provider: dto.provider ?? current.provider,
      model: (dto.model ?? current.model).trim() || 'gemini-3-flash-preview',
      apiKey:
        dto.apiKey !== undefined && dto.apiKey.trim().length > 0
          ? dto.apiKey.trim()
          : current.apiKey,
      fallbacks:
        dto.fallbacks !== undefined
          ? dto.fallbacks.trim()
          : current.fallbacks,
    };

    await this.prisma.systemSetting.update({
      where: { id: SETTINGS_ID },
      data: {
        ai: next as unknown as Prisma.InputJsonValue,
        updatedBy: updatedBy ?? null,
      },
    });

    return this.getAiSettings();
  }

  private mergeAi(raw: unknown): AiChatConfig {
    const obj = (raw && typeof raw === 'object' ? raw : {}) as Partial<AiChatConfig>;
    const envKey = this.config.get<string>('AI_API_KEY') || process.env.AI_API_KEY || '';
    const envModel =
      this.config.get<string>('AI_MODEL') ||
      process.env.AI_MODEL ||
      'gemini-3-flash-preview';
    const envFallbacks =
      this.config.get<string>('AI_MODEL_FALLBACKS') ||
      process.env.AI_MODEL_FALLBACKS ||
      'gemini-2.0-flash,gemini-2.0-flash-lite,gemini-2.5-flash';

    return {
      enabled: obj.enabled !== false,
      provider: 'gemini',
      model: (obj.model || envModel).trim() || 'gemini-3-flash-preview',
      apiKey: (obj.apiKey || envKey).trim(),
      fallbacks: (obj.fallbacks || envFallbacks).trim(),
    };
  }

  async getSeoSettings() {
    const row = await this.ensureRow();
    const seo = mergeSeo(row.seo);
    return {
      ...seo,
      updatedAt: row.updatedAt,
    };
  }

  /** Public, non-secret SEO fields for the website (meta + Analytics ID). */
  async getPublicSeoSettings() {
    const seo = await this.getSeoSettings();
    return {
      siteName: seo.siteName,
      metaTitle: seo.metaTitle,
      metaDescription: seo.metaDescription,
      googleAnalyticsId: seo.googleAnalyticsId || null,
      ogImageUrl: seo.ogImageUrl || null,
      keywords: seo.keywords || null,
    };
  }

  async updateSeoSettings(dto: UpdateSeoSettingsDto, updatedBy?: string) {
    const current = mergeSeo((await this.ensureRow()).seo);
    const next = mergeSeo({
      siteName: dto.siteName !== undefined ? dto.siteName : current.siteName,
      metaTitle: dto.metaTitle !== undefined ? dto.metaTitle : current.metaTitle,
      metaDescription:
        dto.metaDescription !== undefined ? dto.metaDescription : current.metaDescription,
      googleAnalyticsId:
        dto.googleAnalyticsId !== undefined
          ? dto.googleAnalyticsId
          : current.googleAnalyticsId,
      ogImageUrl: dto.ogImageUrl !== undefined ? dto.ogImageUrl : current.ogImageUrl,
      keywords: dto.keywords !== undefined ? dto.keywords : current.keywords,
    });

    await this.prisma.systemSetting.update({
      where: { id: SETTINGS_ID },
      data: {
        seo: next as unknown as Prisma.InputJsonValue,
        updatedBy: updatedBy ?? null,
      },
    });

    return this.getSeoSettings();
  }

  async getHomepageSettings() {
    const row = await this.ensureRow();
    let config = mergeHomepage(row.homepage);
    if (!row.homepage) {
      config = await this.buildSeededHomepageConfig(config);
      await this.prisma.systemSetting.update({
        where: { id: SETTINGS_ID },
        data: { homepage: config as unknown as Prisma.InputJsonValue },
      });
    }
    const [availableCourses, publishableCourses] = await Promise.all([
      this.listCoursesWithPublishedQuizzes(),
      this.listPublishableHomepageCourses(),
    ]);
    return {
      ...config,
      availableCourses,
      publishableCourses,
      updatedAt: row.updatedAt,
    };
  }

  async updateHomepageSettings(dto: UpdateHomepageSettingsDto, updatedBy?: string) {
    const current = mergeHomepage((await this.ensureRow()).homepage);
    const next = mergeHomepage({
      hero: dto.hero !== undefined ? { ...current.hero, ...dto.hero } : current.hero,
      middleBanner:
        dto.middleBanner !== undefined
          ? { ...current.middleBanner, ...dto.middleBanner }
          : current.middleBanner,
      maxFeaturedCourses:
        dto.maxFeaturedCourses !== undefined
          ? dto.maxFeaturedCourses
          : current.maxFeaturedCourses,
      featuredCourses:
        dto.featuredCourses !== undefined ? dto.featuredCourses : current.featuredCourses,
      showQuizQuickLinks:
        dto.showQuizQuickLinks !== undefined
          ? dto.showQuizQuickLinks
          : current.showQuizQuickLinks,
      maxCategories:
        dto.maxCategories !== undefined ? dto.maxCategories : current.maxCategories,
      categories: dto.categories !== undefined ? dto.categories : current.categories,
      promoSection:
        dto.promoSection !== undefined
          ? { ...current.promoSection, ...dto.promoSection }
          : current.promoSection,
    });

    await this.prisma.systemSetting.update({
      where: { id: SETTINGS_ID },
      data: {
        homepage: next as unknown as Prisma.InputJsonValue,
        updatedBy: updatedBy ?? null,
      },
    });

    return this.getHomepageSettings();
  }

  /**
   * Resolved public home payload: hero + middle banner + featured courses + SEO quiz quick-links + promo.
   */
  async getPublicHomepage(guestSessionId?: string, userId?: string) {
    const row = await this.ensureRow();
    let config = mergeHomepage(row.homepage);
    if (!row.homepage) {
      config = await this.buildSeededHomepageConfig(config);
      await this.prisma.systemSetting.update({
        where: { id: SETTINGS_ID },
        data: { homepage: config as unknown as Prisma.InputJsonValue },
      });
    }

    const [allQuizzes, seoQuickLinks, publishableCourses] = await Promise.all([
      this.loadPublishedQuizCards(guestSessionId, userId),
      this.listCoursesWithPublishedQuizzes(),
      this.listPublishableHomepageCourses(),
    ]);

    const featuredCourses = this.resolveHomepageFeaturedCourses(config, publishableCourses);

    const byCourse = new Map<string, typeof allQuizzes>();
    for (const quiz of allQuizzes) {
      const list = byCourse.get(quiz.course.id) ?? [];
      list.push(quiz);
      byCourse.set(quiz.course.id, list);
    }

    const configured = config.categories
      .filter((c) => c.visible)
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const useConfigured = configured.length > 0;
    let sectionDefs: HomepageCategoryConfig[] = useConfigured
      ? configured
      : [...byCourse.keys()].map((courseId, i) => ({
          courseId,
          visible: true,
          sortOrder: i,
          maxQuizzes: 48,
          quizIds: [],
        }));

    if (useConfigured) {
      sectionDefs = sectionDefs.slice(0, config.maxCategories);
    } else {
      // Legacy empty-config fallback: scholarship-first keyword rank
      sectionDefs = sectionDefs
        .map((s) => {
          const sample = byCourse.get(s.courseId)?.[0];
          const kind = courseKindFromEnTitle(sample?.course?.title);
          const legacyRank =
            kind === 'scholarship'
              ? 0
              : kind === 'ol'
                ? 1
                : kind === 'al'
                  ? 2
                  : kind === 'driving'
                    ? 3
                    : 4;
          return { ...s, sortOrder: legacyRank };
        })
        .sort((a, b) => a.sortOrder - b.sortOrder);
    }

    const sections = sectionDefs
      .map((def) => {
        const courseQuizzes = byCourse.get(def.courseId) ?? [];
        if (!courseQuizzes.length) return null;
        const course = courseQuizzes[0].course;
        let quizzes = courseQuizzes;
        if (def.quizIds.length > 0) {
          const byId = new Map(courseQuizzes.map((q) => [q.id, q]));
          quizzes = def.quizIds
            .map((id) => byId.get(id))
            .filter((q): q is (typeof courseQuizzes)[number] => Boolean(q));
        }
        quizzes = quizzes.slice(0, def.maxQuizzes);
        return {
          courseId: def.courseId,
          course,
          maxQuizzes: def.maxQuizzes,
          quizzes,
        };
      })
      .filter((s): s is NonNullable<typeof s> => Boolean(s));

    return {
      hero: config.hero,
      middleBanner: config.middleBanner,
      maxFeaturedCourses: config.maxFeaturedCourses,
      featuredCourses,
      showQuizQuickLinks: config.showQuizQuickLinks,
      seoQuickLinks,
      maxCategories: config.maxCategories,
      promoSection: config.promoSection,
      sections,
    };
  }

  private resolveHomepageFeaturedCourses(
    config: HomepageConfig,
    publishableCourses: Awaited<ReturnType<SettingsService['listPublishableHomepageCourses']>>,
  ) {
    const byId = new Map(publishableCourses.map((c) => [c.id, c]));
    const configured = config.featuredCourses
      .filter((item) => item.visible && byId.has(item.courseId))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const limit = config.maxFeaturedCourses || 6;

    if (configured.length > 0) {
      return configured.slice(0, limit).map((cfg) => {
        const course = byId.get(cfg.courseId)!;
        const targetClass =
          (cfg.classId ? course.classBatches.find((b) => b.id === cfg.classId) : undefined) ??
          course.classBatches[0] ??
          null;
        return {
          id: course.id,
          title: course.title,
          description: course.description,
          studentsCount: course.studentsCount,
          modulesCount: course.modulesCount,
          publishedQuizCount: course.publishedQuizCount,
          enrollmentDate: targetClass?.startDate ?? targetClass?.createdAt ?? course.createdAt,
          targetClass,
        };
      });
    }

    // Default when admin hasn't curated featured courses yet: latest published courses (preferring courses with published classes)
    const sorted = [...publishableCourses].sort((a, b) => {
      const aHasClass = a.classBatches.length > 0 ? 1 : 0;
      const bHasClass = b.classBatches.length > 0 ? 1 : 0;
      if (aHasClass !== bHasClass) return bHasClass - aHasClass;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    return sorted.slice(0, limit).map((course) => {
      const targetClass = course.classBatches[0] ?? null;
      return {
        id: course.id,
        title: course.title,
        description: course.description,
        studentsCount: course.studentsCount,
        modulesCount: course.modulesCount,
        publishedQuizCount: course.publishedQuizCount,
        enrollmentDate: targetClass?.startDate ?? targetClass?.createdAt ?? course.createdAt,
        targetClass,
      };
    });
  }

  private async listPublishableHomepageCourses() {
    const courses = await this.prisma.course.findMany({
      where: { status: CourseStatus.Published },
      orderBy: [{ createdAt: 'desc' }, { sortOrder: 'asc' }],
      select: {
        id: true,
        title: true,
        description: true,
        sortOrder: true,
        createdAt: true,
        createdBy: {
          select: {
            id: true,
            name: true,
            teacherProfile: { select: { slug: true, displayName: true } },
          },
        },
        _count: {
          select: {
            modules: { where: { status: CourseStatus.Published } },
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
            startDate: true,
            createdAt: true,
            primaryTeacher: {
              select: {
                id: true,
                name: true,
                teacherProfile: { select: { slug: true, displayName: true } },
              },
            },
            schedules: {
              select: {
                weekday: true,
                localStartTime: true,
                localEndTime: true,
              },
              orderBy: [{ weekday: 'asc' }, { localStartTime: 'asc' }],
            },
            feePlans: {
              where: { isActive: true },
              select: { amountMinor: true, currency: true, frequency: true },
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

    const weekdayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return courses.map((c) => {
      const studentsCount = c.classBatches.reduce(
        (sum, b) => sum + (b._count?.enrollments ?? 0),
        0,
      );
      const classBatches = c.classBatches.map((b) => {
        const plan = b.feePlans[0];
        const feeLabel = plan
          ? `${plan.currency} ${(plan.amountMinor / 100).toLocaleString()} / ${plan.frequency.toLowerCase()}`
          : null;
        const scheduleSummary = b.schedules
          .map((s) => `${weekdayNames[s.weekday] ?? `Day ${s.weekday}`} ${s.localStartTime}-${s.localEndTime}`)
          .join(', ');
        return {
          id: b.id,
          title: b.title,
          grade: b.grade,
          subject: b.subject,
          startDate: b.startDate,
          createdAt: b.createdAt,
          studentsCount: b._count?.enrollments ?? 0,
          feeLabel,
          scheduleSummary: scheduleSummary || null,
          teacherName:
            b.primaryTeacher?.teacherProfile?.displayName ||
            b.primaryTeacher?.name ||
            null,
          teacherSlug: b.primaryTeacher?.teacherProfile?.slug ?? null,
        };
      });

      return {
        id: c.id,
        title: c.title,
        description: c.description,
        sortOrder: c.sortOrder,
        createdAt: c.createdAt,
        kind: courseKindFromEnTitle(c.title),
        modulesCount: c._count.modules,
        publishedQuizCount: c._count.quizzes,
        studentsCount,
        teacherName:
          c.createdBy?.teacherProfile?.displayName || c.createdBy?.name || null,
        classBatches,
      };
    });
  }

  private async buildSeededHomepageConfig(
    base: HomepageConfig,
  ): Promise<HomepageConfig> {
    const courses = await this.listCoursesWithPublishedQuizzes();
    const ranked = [...courses].sort((a, b) => {
      const ra = seedRankForKind(courseKindFromEnTitle(a.title));
      const rb = seedRankForKind(courseKindFromEnTitle(b.title));
      if (ra !== rb) return ra - rb;
      return a.sortOrder - b.sortOrder;
    });

    const categories: HomepageCategoryConfig[] = ranked.map((c, i) => {
      const kind = courseKindFromEnTitle(c.title);
      return {
        courseId: c.id,
        // Scholarship exam season over — hide on home by default
        visible: kind !== 'scholarship',
        sortOrder: i,
        maxQuizzes: 6,
        quizIds: [],
      };
    });

    return {
      ...base,
      maxCategories: base.maxCategories || 3,
      categories,
    };
  }

  private async listCoursesWithPublishedQuizzes() {
    const courses = await this.prisma.course.findMany({
      where: { quizzes: { some: { status: QuizStatus.Published } } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        title: true,
        sortOrder: true,
        quizzes: {
          where: { status: QuizStatus.Published },
          select: { id: true, title: true },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    return courses.map((c) => ({
      id: c.id,
      title: c.title,
      sortOrder: c.sortOrder,
      publishedQuizCount: c.quizzes.length,
      quizzes: c.quizzes,
      kind: courseKindFromEnTitle(c.title),
    }));
  }

  private async loadPublishedQuizCards(guestSessionId?: string, userId?: string) {
    const quizzes = await this.prisma.quiz.findMany({
      where: { status: QuizStatus.Published },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        language: true,
        languages: true,
        title: true,
        description: true,
        seoTitle: true,
        seoDescription: true,
        coverImageUrl: true,
        durationMinutes: true,
        passingScorePercentage: true,
        maxAttempts: true,
        shuffleQuestions: true,
        requiresUnlock: true,
        priceLkr: true,
        course: {
          select: {
            id: true,
            title: true,
            seoTitle: true,
            seoDescription: true,
            sortOrder: true,
          },
        },
        module: { select: { id: true, title: true } },
        createdBy: {
          select: {
            id: true,
            name: true,
            teacherProfile: { select: { slug: true, displayName: true } },
          },
        },
        _count: { select: { quizQuestions: true, attempts: true } },
      },
    });

    const unlockedIds = new Set<string>();
    const quizIds = quizzes.map((q) => q.id);
    if (userId && quizIds.length) {
      const unlocks = await this.prisma.quizUnlock.findMany({
        where: { userId, quizId: { in: quizIds } },
        select: { quizId: true },
      });
      unlocks.forEach((u) => unlockedIds.add(u.quizId));
    }
    if (guestSessionId && quizIds.length) {
      const unlocks = await this.prisma.quizUnlock.findMany({
        where: { guestSessionId, quizId: { in: quizIds } },
        select: { quizId: true },
      });
      unlocks.forEach((u) => unlockedIds.add(u.quizId));
    }

    // Lightweight unlock: subscription not resolved here; client refresh still personalizes
    return quizzes.map((quiz) => {
      const priceLkr = quiz.priceLkr != null ? Number(quiz.priceLkr) : null;
      return {
        ...quiz,
        priceLkr,
        unlocked: quiz.requiresUnlock ? unlockedIds.has(quiz.id) : true,
        _count: {
          questions: quiz._count.quizQuestions,
          attempts: quiz._count.attempts,
        },
      };
    });
  }

  async updateNotificationSettings(
    dto: UpdateNotificationSettingsDto,
    updatedBy?: string,
  ) {
    const row = await this.ensureRow();
    const currentSmtp = this.notificationConfig.mergeSmtp(row.smtp);
    const currentSms = this.notificationConfig.mergeSms(row.sms);

    const nextSmtp = dto.smtp
      ? this.applySmtpUpdate(currentSmtp, dto.smtp)
      : currentSmtp;
    const nextSms = dto.sms
      ? this.applySmsUpdate(currentSms, dto.sms)
      : currentSms;

    await this.prisma.systemSetting.update({
      where: { id: SETTINGS_ID },
      data: {
        smtp: nextSmtp as unknown as Prisma.InputJsonValue,
        sms: nextSms as unknown as Prisma.InputJsonValue,
        updatedBy: updatedBy ?? null,
      },
    });

    return this.getNotificationSettings();
  }

  private async ensureRow() {
    const existing = await this.prisma.systemSetting.findUnique({
      where: { id: SETTINGS_ID },
    });
    if (existing) return existing;

    return this.prisma.systemSetting.create({
      data: {
        id: SETTINGS_ID,
        smtp: this.notificationConfig.mergeSmtp(null) as unknown as Prisma.InputJsonValue,
        sms: this.notificationConfig.mergeSms(null) as unknown as Prisma.InputJsonValue,
      },
    });
  }

  private applySmtpUpdate(current: SmtpConfig, dto: UpdateSmtpSettingsDto): SmtpConfig {
    return {
      host: dto.host.trim() || DEFAULT_SMTP_CONFIG.host,
      port: dto.port,
      encryption: dto.encryption,
      user: dto.user?.trim() ?? current.user,
      pass: dto.pass && dto.pass.length > 0 ? dto.pass : current.pass,
      from: dto.from?.trim() ?? current.from,
    };
  }

  private applySmsUpdate(current: SmsConfig, dto: UpdateSmsSettingsDto): SmsConfig {
    return {
      provider: dto.provider,
      hutchApiUrl: dto.hutchApiUrl?.trim() || current.hutchApiUrl,
      hutchUsername: dto.hutchUsername?.trim() ?? current.hutchUsername,
      hutchApiKey:
        dto.hutchApiKey && dto.hutchApiKey.length > 0
          ? dto.hutchApiKey
          : current.hutchApiKey,
      notifyUserId: dto.notifyUserId?.trim() ?? current.notifyUserId,
      notifyApiKey:
        dto.notifyApiKey && dto.notifyApiKey.length > 0
          ? dto.notifyApiKey
          : current.notifyApiKey,
      notifySenderId: dto.notifySenderId?.trim() || current.notifySenderId,
      notifyApiUrl: dto.notifyApiUrl?.trim() || current.notifyApiUrl,
    };
  }
}

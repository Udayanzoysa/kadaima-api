import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { Role } from '@prisma/client';
import { createHash } from 'crypto';
import type { AuditService } from '../audit/audit.service';
import { PLATFORM_OWNER_EMAIL } from '../common/platform-owner';
import { PASSWORD_CHANGED_EVENT } from '../notification/events/password-changed.event';
import { PASSWORD_RESET_EVENT } from '../notification/events/password-reset.event';
import type { MailService } from '../notification/mail/mail.service';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';
import { ForgotPasswordChannelDto } from './dto/forgot-password.dto';

const actor = {
  id: 'actor',
  email: 'admin@example.com',
  role: Role.SUPER_ADMIN,
  status: 'Active',
};
const target = {
  id: 'target',
  email: 'learner@example.com',
  role: Role.USER,
  status: 'Active',
  firstName: 'Learner',
};
const owner = {
  ...target,
  id: 'owner',
  email: PLATFORM_OWNER_EMAIL,
  role: Role.SUPER_ADMIN,
};

function setup(environment = 'test') {
  const user = {
    findUnique: jest.fn(({ where }) =>
      [actor, owner, target].find((account) => account.id === where.id),
    ),
    findFirst: jest.fn().mockResolvedValue(target),
    update: jest.fn().mockResolvedValue({}),
  };
  const passwordResetToken = {
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    create: jest.fn().mockResolvedValue({ id: 'reset-id' }),
    findFirst: jest.fn(),
  };
  const tx = { user, passwordResetToken, $queryRaw: jest.fn() };
  const prisma = {
    ...tx,
    $transaction: jest.fn().mockImplementation((callback) => callback(tx)),
  };
  const mail = {
    getFrontendUrl: jest.fn().mockReturnValue('https://kadaima.example'),
    sendPasswordResetLink: jest.fn().mockResolvedValue(true),
  };
  const events = new EventEmitter2();
  const emit = jest.spyOn(events, 'emit');
  const auth = new AuthService(
    prisma as unknown as PrismaService,
    new JwtService(),
    events,
    new ConfigService({ RESET_TOKEN_TTL: 600, NODE_ENV: environment }),
    {} as AuditService,
    mail as unknown as MailService,
  );

  return { auth, user, passwordResetToken, mail, emit };
}

function recoveryParams(resetUrl: string) {
  const url = new URL(resetUrl);
  const params = new URLSearchParams(url.hash.slice(1));
  return { url, token: params.get('code')!, email: params.get('email')! };
}

describe('Administrator password recovery', () => {
  it('issues a short-lived manual link and stores a digest isolated from invite codes', async () => {
    const { auth, passwordResetToken, mail, user } = setup();
    const result = await auth.issueAdminPasswordReset(
      owner.id,
      target.id,
      'manual',
    );
    if (result.delivery !== 'manual')
      throw new Error('Missing manual reset link');

    const { url, token, email } = recoveryParams(result.resetUrl);
    expect(url.pathname).toBe('/reset-password');
    expect(url.search).toBe('');
    expect(email).toBe(target.email);
    expect(token).toMatch(/^owner\.[A-Za-z0-9_-]{43}$/);
    expect(new Date(result.expiresAt).getTime() - Date.now()).toBeGreaterThan(
      590_000,
    );
    const digest = createHash('sha256').update(token).digest('hex');
    expect(passwordResetToken.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: target.id,
          token: `admin-reset:${digest}`,
        }),
      }),
    );
    expect(mail.sendPasswordResetLink).not.toHaveBeenCalled();
    expect(user.update).not.toHaveBeenCalled();
  });

  it('emails a protected HTTPS link to the stored address and omits it from the response', async () => {
    const { auth, mail } = setup('production');

    await expect(
      auth.issueAdminPasswordReset(owner.id, target.id, 'email'),
    ).resolves.toEqual({ delivery: 'email' });
    expect(mail.sendPasswordResetLink).toHaveBeenCalledWith({
      to: target.email,
      userName: target.firstName,
      resetUrl: expect.stringContaining('https://kadaima.com/reset-password#channel=EMAIL'),
      expiresMinutes: 10,
      protectedSmtp: true,
    });
  });

  it('invalidates the newly issued link and reports unavailable SMTP', async () => {
    const { auth, mail, passwordResetToken } = setup();
    mail.sendPasswordResetLink.mockRejectedValue(
      new Error('Sensitive SMTP diagnostics'),
    );

    await expect(
      auth.issueAdminPasswordReset(owner.id, target.id, 'email'),
    ).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('manual reset link'),
    });
    expect(passwordResetToken.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'reset-id', isUsed: false },
      data: { isUsed: true },
    });
  });

  it.each([
    [{ role: Role.CUSTOMER_ADMIN }, {}, 403],
    [{ status: 'Inactive' }, {}, 403],
    [{}, { status: 'Inactive' }, 400],
    [{}, { status: 'Suspended' }, 400],
  ])(
    'rejects accounts outside the reset scope (%#)',
    async (actorPatch, targetPatch, status) => {
      const { auth, user, passwordResetToken } = setup();
      user.findUnique
        .mockResolvedValueOnce({ ...owner, ...actorPatch })
        .mockResolvedValueOnce({ ...target, ...targetPatch });

      await expect(
        auth.issueAdminPasswordReset(owner.id, target.id, 'manual'),
      ).rejects.toMatchObject({ status });
      expect(passwordResetToken.create).not.toHaveBeenCalled();
    },
  );

  it('allows the locked owner to issue a link to another active Super Admin', async () => {
    const { auth, user } = setup();
    user.findUnique
      .mockResolvedValueOnce(owner)
      .mockResolvedValueOnce({ ...target, role: Role.SUPER_ADMIN });
    const result = await auth.issueAdminPasswordReset(
      owner.id,
      target.id,
      'manual',
    );
    if (result.delivery !== 'manual')
      throw new Error('Missing manual reset link');

    expect(recoveryParams(result.resetUrl).token).toMatch(/^owner\./);
  });

  it.each([actor, owner])(
    'emails the root account when requested by $id',
    async (requester) => {
      const { auth, user, mail, passwordResetToken } = setup();
      user.findUnique
        .mockResolvedValueOnce(requester)
        .mockResolvedValueOnce(owner);

      await expect(
        auth.issueAdminPasswordReset(requester.id, owner.id, 'email'),
      ).resolves.toEqual({ delivery: 'email' });

      const { to, resetUrl, protectedSmtp } = mail.sendPasswordResetLink.mock.calls[0][0];
      expect(protectedSmtp).toBe(true);
      const { token, email } = recoveryParams(resetUrl);
      expect(to).toBe(owner.email);
      expect(email).toBe(owner.email);
      expect(token).toMatch(/^root\.[A-Za-z0-9_-]{43}$/);
      expect(user.update).not.toHaveBeenCalled();

      user.findFirst.mockResolvedValue(owner);
      passwordResetToken.findFirst.mockResolvedValue({
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(
        auth.validateResetToken({
          channel: ForgotPasswordChannelDto.EMAIL,
          token,
          email,
        }),
      ).resolves.toMatchObject({ valid: true });
      expect(user.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { email: owner.email },
        }),
      );
      expect(passwordResetToken.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: owner.id,
            channel: 'EMAIL',
          }),
        }),
      );
    },
  );

  it.each([actor, owner])(
    'rejects copying a root link requested by $id',
    async (requester) => {
      const { auth, user, mail, passwordResetToken } = setup();
      user.findUnique
        .mockResolvedValueOnce(requester)
        .mockResolvedValueOnce(owner);

      await expect(
        auth.issueAdminPasswordReset(requester.id, owner.id, 'manual'),
      ).rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining('email only'),
      });
      expect(passwordResetToken.updateMany).not.toHaveBeenCalled();
      expect(passwordResetToken.create).not.toHaveBeenCalled();
      expect(mail.sendPasswordResetLink).not.toHaveBeenCalled();
    },
  );

  describe.each(['email', 'manual'] as const)('%s delivery permissions', (delivery) => {
    it.each([Role.USER, Role.CUSTOMER_ADMIN, Role.SUPER_ADMIN])(
      'requires the root owner for an active %s target',
      async (role) => {
        const { auth, user, mail, passwordResetToken } = setup();
        user.findUnique.mockResolvedValueOnce(actor).mockResolvedValueOnce({ ...target, role });
        await expect(auth.issueAdminPasswordReset(actor.id, target.id, delivery))
          .rejects.toMatchObject({ status: 403 });
        expect(passwordResetToken.create).not.toHaveBeenCalled();
        expect(mail.sendPasswordResetLink).not.toHaveBeenCalled();
      },
    );
  });

  it('replaces the emailed link when the root owner issues a manual link', async () => {
    const { auth, mail, passwordResetToken } = setup();
    await auth.issueAdminPasswordReset(owner.id, target.id, 'email');
    const emailedLink = mail.sendPasswordResetLink.mock.calls[0][0].resetUrl;
    const result = await auth.issueAdminPasswordReset(owner.id, target.id, 'manual');
    if (result.delivery !== 'manual') throw new Error('Missing manual reset link');
    expect(result.resetUrl).not.toBe(emailedLink);
    expect(passwordResetToken.updateMany).toHaveBeenLastCalledWith({
      where: { userId: target.id, channel: 'EMAIL', isUsed: false, token: { startsWith: 'admin-reset:' } },
      data: { isUsed: true },
    });
    expect(mail.sendPasswordResetLink).toHaveBeenCalledTimes(1);
  });

  it('keeps the regular self-service recovery path for other admins', async () => {
    const { auth, passwordResetToken } = setup();
    await expect(
      auth.issueAdminPasswordReset(actor.id, actor.id, 'email'),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('sign-in password reset'),
    });
    expect(passwordResetToken.create).not.toHaveBeenCalled();
  });

  it('does not offer a manual fallback if root email fails', async () => {
    const { auth, user, mail, passwordResetToken } = setup();
    user.findUnique.mockResolvedValueOnce(actor).mockResolvedValueOnce(owner);
    mail.sendPasswordResetLink.mockResolvedValue(false);

    await expect(
      auth.issueAdminPasswordReset(actor.id, owner.id, 'email'),
    ).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('email configuration'),
    });
    expect(passwordResetToken.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'reset-id', isUsed: false },
      data: { isUsed: true },
    });
  });

  it.each([
    ['root', target],
    ['admin', owner],
    ['owner', owner],
    ['root', { ...owner, status: 'Inactive' }],
  ])(
    'rejects the %s reset scope for an ineligible account',
    async (scope, account) => {
      const { auth, user, passwordResetToken } = setup();
      user.findFirst.mockResolvedValue(account);

      await expect(
        auth.validateResetToken({
          channel: ForgotPasswordChannelDto.EMAIL,
          token: `${scope}.${'x'.repeat(43)}`,
          email: account.email,
        }),
      ).rejects.toMatchObject({ status: 400 });
      expect(passwordResetToken.findFirst).not.toHaveBeenCalled();
    },
  );

  it('claims the reset link before writing the password and rejects a concurrent replay', async () => {
    const { auth, user, passwordResetToken, emit } = setup();
    const result = await auth.issueAdminPasswordReset(
      owner.id,
      target.id,
      'manual',
    );
    if (result.delivery !== 'manual')
      throw new Error('Missing manual reset link');
    const { token, email } = recoveryParams(result.resetUrl);
    const record = { id: 'reset-id', expiresAt: new Date(result.expiresAt) };
    const form = {
      channel: ForgotPasswordChannelDto.EMAIL,
      token,
      email,
      newPassword: 'a sufficiently long test password',
    };
    passwordResetToken.findFirst.mockResolvedValue(record);
    const claim = {
      where: {
        id: record.id,
        isUsed: false,
        expiresAt: { gt: expect.any(Date) },
      },
      data: { isUsed: true },
    };

    await auth.resetPassword(form);
    expect(user.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { email: target.email } }));
    expect(passwordResetToken.updateMany).toHaveBeenCalledWith(claim);
    expect(user.update).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      PASSWORD_CHANGED_EVENT,
      expect.anything(),
    );

    passwordResetToken.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(auth.resetPassword(form)).rejects.toMatchObject({
      status: 400,
    });
    expect(passwordResetToken.updateMany).toHaveBeenLastCalledWith(claim);
    expect(user.update).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('rejects redemption if the account was deactivated after the link was issued', async () => {
    const { auth, user, passwordResetToken } = setup();
    const result = await auth.issueAdminPasswordReset(
      owner.id,
      target.id,
      'manual',
    );
    if (result.delivery !== 'manual')
      throw new Error('Missing manual reset link');
    const { token, email } = recoveryParams(result.resetUrl);
    user.findFirst.mockResolvedValue({ ...target, status: 'Inactive' });

    await expect(
      auth.validateResetToken({
        channel: ForgotPasswordChannelDto.EMAIL,
        token,
        email,
      }),
    ).rejects.toMatchObject({ status: 400 });
    expect(passwordResetToken.findFirst).not.toHaveBeenCalled();
  });

  it('keeps ordinary email recovery on the existing one-time code path', async () => {
    const { auth, passwordResetToken, emit } = setup();

    await auth.forgotPassword({
      channel: ForgotPasswordChannelDto.EMAIL,
      email: target.email,
    });

    expect(emit).toHaveBeenCalledWith(PASSWORD_RESET_EVENT, expect.anything());
    expect(passwordResetToken.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          token: expect.stringMatching(/^[a-f0-9]{64}$/),
        }),
      }),
    );
    expect(passwordResetToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          token: { not: { startsWith: 'admin-reset:' } },
        }),
      }),
    );
  });
});

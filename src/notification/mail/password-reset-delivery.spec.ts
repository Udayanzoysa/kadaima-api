import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import type { PrismaService } from '../../prisma/prisma.service';
import type { NotificationConfigService } from '../../settings/notification-config.service';
import { MailService } from './mail.service';

describe('Administrator reset email', () => {
  it('does not fall back to administrator-editable SMTP for root recovery', async () => {
    const settings = { getRuntimeSmtp: jest.fn() };
    const mail = new MailService(
      new ConfigService({ ROOT_RESET_SMTP_FILE: '' }),
      settings as unknown as NotificationConfigService,
      {} as PrismaService,
    );
    await expect(mail.sendPasswordResetLink({
      to: 'root@example.com',
      resetUrl: 'https://kadaima.example/reset-password#code=private',
      expiresMinutes: 10,
      protectedSmtp: true,
    })).resolves.toBe(false);
    expect(settings.getRuntimeSmtp).not.toHaveBeenCalled();
  });

  it('uses the protected SMTP file and requires STARTTLS for root delivery', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'kadaima-root-mail-'));
    const path = join(folder, 'smtp.json');
    const transport = jest.spyOn(nodemailer, 'createTransport');
    const sendMail = jest.fn().mockResolvedValue({ accepted: ['root@example.com'] });
    transport.mockReturnValue({ sendMail } as never);
    const settings = { getRuntimeSmtp: jest.fn() };
    const mail = new MailService(
      new ConfigService({ ROOT_RESET_SMTP_FILE: path }),
      settings as unknown as NotificationConfigService,
      {} as PrismaService,
    );
    try {
      await writeFile(path, JSON.stringify({
        host: 'smtp.example.test', port: 587, user: 'fixture', pass: 'fixture',
        from: 'test@example.com', encryption: 'STARTTLS',
      }));
      await expect(mail.sendPasswordResetLink({
        to: 'root@example.com',
        resetUrl: 'https://kadaima.example/reset-password#code=private',
        expiresMinutes: 10,
        protectedSmtp: true,
      })).resolves.toBe(true);
      expect(transport).toHaveBeenCalledWith(expect.objectContaining({
        host: 'smtp.example.test', requireTLS: true, secure: false,
      }));
      expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: 'root@example.com' }));
      expect(settings.getRuntimeSmtp).not.toHaveBeenCalled();
    } finally {
      transport.mockRestore();
      await rm(path);
      await rmdir(folder);
    }
  });

  it('does not log the link when SMTP is unavailable', async () => {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => {});
    const settings = {
      getRuntimeSmtp: jest.fn().mockResolvedValue({ host: '' }),
    };
    const mail = new MailService(
      new ConfigService(),
      settings as unknown as NotificationConfigService,
      {} as PrismaService,
    );

    try {
      await expect(
        mail.sendPasswordResetLink({
          to: 'learner@example.com',
          resetUrl: 'https://kadaima.example/reset-password#code=private',
          expiresMinutes: 10,
        }),
      ).resolves.toBe(false);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

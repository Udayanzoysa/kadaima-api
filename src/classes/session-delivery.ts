import { ClassLocationType } from '@prisma/client';

export const DEFAULT_JOIN_EARLY_MINUTES = 15;
export const DEFAULT_LATE_AFTER_MINUTES = 15;

export function getJoinOpensAt(
  startsAtUtc: Date,
  joinEarlyMinutes = DEFAULT_JOIN_EARLY_MINUTES,
): Date {
  return new Date(startsAtUtc.getTime() - joinEarlyMinutes * 60_000);
}

export interface SessionDelivery {
  mode: ClassLocationType;
  meetingUrl: string | null;
  location: string | null;
}

export interface ScheduleDelivery {
  locationType: ClassLocationType;
  locationValue: string | null;
}

export function getHttpMeetingUrl(value?: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.hostname && !url.username && !url.password ? trimmed : null;
  } catch {
    return null;
  }
}

export function getScheduleDelivery(
  schedule?: ScheduleDelivery | null,
): SessionDelivery {
  const mode = schedule?.locationType ?? ClassLocationType.ONLINE;
  const value = schedule?.locationValue?.trim() || null;
  const meetingUrl =
    mode === ClassLocationType.PHYSICAL ? null : getHttpMeetingUrl(value);
  return {
    mode,
    meetingUrl,
    location: mode === ClassLocationType.ONLINE || meetingUrl ? null : value,
  };
}

export function getSessionDelivery(
  session: {
    mode: ClassLocationType | null;
    meetingUrl: string | null;
    location: string | null;
  },
  schedule?: ScheduleDelivery | null,
): SessionDelivery {
  if (!session.mode) return getScheduleDelivery(schedule);
  return {
    mode: session.mode,
    meetingUrl:
      session.mode === ClassLocationType.PHYSICAL
        ? null
        : getHttpMeetingUrl(session.meetingUrl),
    location:
      session.mode === ClassLocationType.ONLINE ? null : session.location,
  };
}

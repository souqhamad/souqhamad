import { retentionDays } from './policies';

// Elapsed days, independent of the host's time zone and daylight saving.
export const retentionMs = retentionDays * 86_400_000;

export function retentionCutoff(asOf: Date) {
  return new Date(asOf.getTime() - retentionMs);
}

export function retentionDeadline(start: Date) {
  return new Date(start.getTime() + retentionMs);
}

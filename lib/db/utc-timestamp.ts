import { Prisma } from '@prisma/client';

// Prisma stores DateTime as UTC timestamp(3) but binds raw Date parameters as
// timestamptz. Make the conversion explicit, independent of the session zone.
export function utcTimestamp(date: Date) {
  return Prisma.sql`(${date}::timestamptz AT TIME ZONE 'UTC')`;
}

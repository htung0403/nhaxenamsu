/**
 * Zero-dependency date formatting & arithmetic utilities replacing the 21.55 MB `date-fns` package.
 * All helpers support standard YYYY-MM-DD, dd/MM/yyyy, HH:mm, and calendar arithmetic cleanly.
 */

const pad2 = (n: number): string => String(n).padStart(2, '0');

export function formatDate(date: Date, pattern: string): string {
  const yyyy = String(date.getFullYear());
  const MM = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const HH = pad2(date.getHours());
  const mm = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());

  return pattern
    .replace(/yyyy/g, yyyy)
    .replace(/MM/g, MM)
    .replace(/dd/g, dd)
    .replace(/HH/g, HH)
    .replace(/mm/g, mm)
    .replace(/ss/g, ss);
}

export function addDaysDate(date: Date, days: number): Date {
  const result = new Date(date.getTime());
  result.setDate(result.getDate() + days);
  return result;
}

export function addDaysYmd(ymd: string, days: number): string {
  const date = new Date(ymd);
  date.setDate(date.getDate() + days);
  return formatDate(date, 'yyyy-MM-dd');
}

export function subMonthsDate(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getDate();
  result.setDate(1);
  result.setMonth(result.getMonth() - months);
  const maxDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(day, maxDay));
  return result;
}

export function startOfWeekDate(date: Date, options?: { weekStartsOn?: 0 | 1 | 2 | 3 | 4 | 5 | 6 }): Date {
  const weekStartsOn = options?.weekStartsOn ?? 0;
  const result = new Date(date.getTime());
  const day = result.getDay();
  const diff = (day < weekStartsOn ? 7 : 0) + day - weekStartsOn;
  result.setDate(result.getDate() - diff);
  result.setHours(0, 0, 0, 0);
  return result;
}

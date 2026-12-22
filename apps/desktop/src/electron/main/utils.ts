/**
 * Returns today's date as a YYYY-MM-DD string in the local timezone.
 * Used as the Firestore document key and SQLite daily_metrics primary key.
 */
export function getTodayDateString(): string {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm   = String(now.getMonth() + 1).padStart(2, '0');
  const dd   = String(now.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

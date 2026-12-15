export function backoffMs(
  attemptsMade: number,
  baseDelayMs = 1000,
  maxAttempts = 4,
): number | null {
  if (!Number.isInteger(attemptsMade) || attemptsMade < 1) {
    throw new RangeError(`attemptsMade must be a positive integer, got ${attemptsMade}`);
  }
  if (attemptsMade >= maxAttempts) {
    return null;
  }
  return baseDelayMs * 2 ** attemptsMade;
}

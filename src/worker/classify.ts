import { DestinationBlockedError } from '../utils/ssrfGuard.js';

export type DeliveryOutcome =
  | { kind: 'success'; responseCode: number; errorMessage: null }
  | { kind: 'retryable'; responseCode: number | null; errorMessage: string }
  | { kind: 'permanent'; responseCode: number | null; errorMessage: string }
  | { kind: 'interrupted'; responseCode: null; errorMessage: string };

export interface ErrorClassifyContext {
  shutdownAborted: boolean;
  timeoutAborted: boolean;
  maxErrorChars?: number;
}

export function truncateError(message: string, maxChars = 500): string {
  if (message.length <= maxChars) return message;
  return `${message.slice(0, Math.max(0, maxChars - 3))}...`;
}

function findInCauseChain(err: unknown, predicate: (e: unknown) => boolean): unknown {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
    if (predicate(current)) return current;
    if (typeof current === 'object' && 'cause' in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return null;
}

function formatErrorMessage(err: unknown, maxChars: number): string {
  if (err instanceof Error) {
    const parts = [err.message];
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error) {
      const code = (cause as NodeJS.ErrnoException).code;
      parts.push(code ? `${code}: ${cause.message}` : cause.message);
    }
    return truncateError(parts.filter(Boolean).join(' | '), maxChars);
  }
  return truncateError(String(err), maxChars);
}

export function classifyHttpStatus(status: number, maxErrorChars = 500): DeliveryOutcome {
  if (status >= 200 && status < 300) {
    return { kind: 'success', responseCode: status, errorMessage: null };
  }

  if (status === 429 || (status >= 500 && status < 600)) {
    return {
      kind: 'retryable',
      responseCode: status,
      errorMessage: truncateError(`HTTP ${status}`, maxErrorChars),
    };
  }

  if (status >= 300 && status < 400) {
    return {
      kind: 'permanent',
      responseCode: status,
      errorMessage: truncateError(`redirect not followed: HTTP ${status}`, maxErrorChars),
    };
  }

  return {
    kind: 'permanent',
    responseCode: status,
    errorMessage: truncateError(`HTTP ${status}`, maxErrorChars),
  };
}

export function classifyDeliveryError(
  err: unknown,
  context: ErrorClassifyContext,
): DeliveryOutcome {
  const maxChars = context.maxErrorChars ?? 500;

  const blocked = findInCauseChain(
    err,
    (e) =>
      e instanceof DestinationBlockedError ||
      (typeof e === 'object' &&
        e !== null &&
        'code' in e &&
        (e as { code?: unknown }).code === 'DESTINATION_BLOCKED'),
  );
  if (blocked) {
    return {
      kind: 'permanent',
      responseCode: null,
      errorMessage: 'destination_blocked',
    };
  }

  if (context.shutdownAborted) {
    return {
      kind: 'interrupted',
      responseCode: null,
      errorMessage: 'aborted: graceful shutdown',
    };
  }

  const isTimeout =
    context.timeoutAborted ||
    Boolean(
      findInCauseChain(err, (e) => e instanceof Error && e.name === 'TimeoutError'),
    );
  if (isTimeout) {
    return {
      kind: 'retryable',
      responseCode: null,
      errorMessage: 'request timeout',
    };
  }

  return {
    kind: 'retryable',
    responseCode: null,
    errorMessage: formatErrorMessage(err, maxChars),
  };
}

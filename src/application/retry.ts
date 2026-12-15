export class RetryAbortedError extends Error {
  override name = 'RetryAbortedError'

  constructor(readonly lastError: unknown) {
    super('stopped while retrying')
  }
}

export interface RetryPolicy {
  attempts: number
  delaySeconds: number
  sleep: (seconds: number) => Promise<void>
  isAborted: () => boolean
  isRetryable: (error: unknown) => boolean
  onRetry: (attempt: number, error: unknown) => Promise<void> | void
}

export const NO_RETRY: RetryPolicy = {
  attempts: 1,
  delaySeconds: 0,
  sleep: async () => {},
  isAborted: () => false,
  isRetryable: () => false,
  onRetry: () => {},
}

export const withRetries = async <T>(work: () => Promise<T>, policy: RetryPolicy): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work()
    } catch (error) {
      if (attempt >= policy.attempts || !policy.isRetryable(error)) {
        throw error
      }
      if (policy.isAborted()) {
        throw new RetryAbortedError(error)
      }
      await policy.onRetry(attempt, error)
      await policy.sleep(policy.delaySeconds)
      if (policy.isAborted()) {
        throw new RetryAbortedError(error)
      }
    }
  }
}

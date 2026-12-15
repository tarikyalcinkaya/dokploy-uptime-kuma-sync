export interface RetryPolicy {
  attempts: number
  delaySeconds: number
  sleep: (seconds: number) => Promise<void>
  isAborted: () => boolean
  onRetry: (attempt: number, error: unknown) => void
}

export const NO_RETRY: RetryPolicy = {
  attempts: 1,
  delaySeconds: 0,
  sleep: async () => {},
  isAborted: () => false,
  onRetry: () => {},
}

export const withRetries = async <T>(work: () => Promise<T>, policy: RetryPolicy): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work()
    } catch (error) {
      if (attempt >= policy.attempts || policy.isAborted()) {
        throw error
      }
      policy.onRetry(attempt, error)
      await policy.sleep(policy.delaySeconds)
      if (policy.isAborted()) {
        throw error
      }
    }
  }
}

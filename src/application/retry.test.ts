import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Heartbeat, IHeartbeatSink } from '../domain/ports.js'
import type { ILogger } from './logger.js'
import type { ReconcileReportDto } from './reconcile-report.js'
import { NO_RETRY, RetryAbortedError, type RetryPolicy, withRetries } from './retry.js'
import { runMonitoredCycle } from './run-monitored-cycle.js'

const report: ReconcileReportDto = {
  domainCount: 1,
  managedCount: 1,
  create: [],
  update: [],
  revive: [],
  suspend: [],
  retire: [],
  expire: [],
  stopped: [],
  groups: { create: [], update: [], retire: [] },
}

const logger: ILogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

class RecordingSink implements IHeartbeatSink {
  readonly isConfigured = true
  readonly sent: Heartbeat[] = []

  async send(heartbeat: Heartbeat): Promise<void> {
    this.sent.push(heartbeat)
  }
}

const failingTimes = (failures: number) => {
  let calls = 0
  const work = async () => {
    calls += 1
    if (calls <= failures) {
      throw new Error(`getaddrinfo ENOTFOUND dokploy-postgres (${calls})`)
    }
    return report
  }
  return { work, calls: () => calls }
}

const policy = (overrides: Partial<RetryPolicy> = {}) => {
  const slept: number[] = []
  const retried: number[] = []
  const value: RetryPolicy = {
    attempts: 10,
    delaySeconds: 30,
    sleep: async (seconds) => {
      slept.push(seconds)
    },
    isAborted: () => false,
    isRetryable: () => true,
    onRetry: (attempt) => {
      retried.push(attempt)
    },
    ...overrides,
  }
  return { policy: value, slept, retried }
}

describe('withRetries', () => {
  it('returns the first success without sleeping', async () => {
    const { work, calls } = failingTimes(0)
    const { policy: p, slept } = policy()
    assert.equal(await withRetries(work, p), report)
    assert.equal(calls(), 1)
    assert.deepEqual(slept, [])
  })

  it('retries with the configured delay until an attempt succeeds', async () => {
    const { work, calls } = failingTimes(2)
    const { policy: p, slept, retried } = policy()
    assert.equal(await withRetries(work, p), report)
    assert.equal(calls(), 3)
    assert.deepEqual(slept, [30, 30])
    assert.deepEqual(retried, [1, 2])
  })

  it('gives up after the last attempt with that attempt’s error', async () => {
    const { work, calls } = failingTimes(99)
    const { policy: p, slept } = policy({ attempts: 3 })
    await assert.rejects(withRetries(work, p), /ENOTFOUND dokploy-postgres \(3\)/)
    assert.equal(calls(), 3)
    assert.deepEqual(slept, [30, 30])
  })

  it('tries once without a retry policy', async () => {
    const { work, calls } = failingTimes(1)
    await assert.rejects(withRetries(work, NO_RETRY), /\(1\)/)
    assert.equal(calls(), 1)
  })

  it('stops retrying once shutdown is requested during the wait', async () => {
    let aborted = false
    const { work, calls } = failingTimes(99)
    const { policy: p } = policy({
      sleep: async () => {
        aborted = true
      },
      isAborted: () => aborted,
    })
    await assert.rejects(
      withRetries(work, p),
      (error) => error instanceof RetryAbortedError && /\(1\)/.test(String(error.lastError)),
    )
    assert.equal(calls(), 1)
  })

  it('does not wait when shutdown was requested before the retry', async () => {
    const { work } = failingTimes(99)
    const { policy: p, slept } = policy({ isAborted: () => true })
    await assert.rejects(withRetries(work, p), RetryAbortedError)
    assert.deepEqual(slept, [])
  })

  it('rethrows an error the policy does not retry at once', async () => {
    const { work, calls } = failingTimes(99)
    const { policy: p, slept } = policy({ isRetryable: () => false })
    await assert.rejects(withRetries(work, p), /\(1\)/)
    assert.equal(calls(), 1)
    assert.deepEqual(slept, [])
  })

  it('rethrows the last error when the stop comes with the final attempt', async () => {
    const { work } = failingTimes(99)
    const { policy: p } = policy({ attempts: 1, isAborted: () => true })
    await assert.rejects(withRetries(work, p), /\(1\)/)
  })
})

describe('withRetries inside runMonitoredCycle', () => {
  it('reports a single up when a startup attempt recovers', async () => {
    const heartbeat = new RecordingSink()
    const { work } = failingTimes(2)
    const { policy: p } = policy()
    await runMonitoredCycle(false, { heartbeat, logger }, () => withRetries(work, p))
    assert.deepEqual(
      heartbeat.sent.map(({ status }) => status),
      ['up'],
    )
  })

  it('reports a single down once every attempt has failed', async () => {
    const heartbeat = new RecordingSink()
    const { work } = failingTimes(99)
    const { policy: p } = policy({ attempts: 3 })
    await assert.rejects(
      runMonitoredCycle(false, { heartbeat, logger }, () => withRetries(work, p)),
      /\(3\)/,
    )
    assert.deepEqual(
      heartbeat.sent.map(({ status, message }) => [status, message]),
      [['down', 'getaddrinfo ENOTFOUND dokploy-postgres (3)']],
    )
  })

  it('sends no heartbeat when the retry was stopped by shutdown', async () => {
    const heartbeat = new RecordingSink()
    const { work } = failingTimes(99)
    const { policy: p } = policy({ isAborted: () => true })
    await assert.rejects(
      runMonitoredCycle(false, { heartbeat, logger }, () => withRetries(work, p)),
      RetryAbortedError,
    )
    assert.deepEqual(heartbeat.sent, [])
  })
})

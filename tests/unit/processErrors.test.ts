// Uncaught exception / unhandled rejection logging (maintenance US-001 AC2).
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi, type Mock } from 'vitest'
import type { Logger } from '../../src/main/logger'
import {
  describeError,
  ERROR_MESSAGE_MAX,
  logProcessErrors,
  type ProcessEvents
} from '../../src/main/processErrors'

type WarnFn = (warning: string, type: string) => void
type FakeProcess = EventEmitter & ProcessEvents & { emitWarning: Mock<WarnFn> }

function fakeProcess(): FakeProcess {
  const emitter = new EventEmitter() as FakeProcess
  emitter.emitWarning = vi.fn<WarnFn>()
  return emitter
}

type LogFn = Logger['error']

function fakeLogger(): Logger & { error: Mock<LogFn> } {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn<LogFn>() }
}

describe('describeError', () => {
  it('keeps only name and a capped message', () => {
    const error = Object.assign(new RangeError('x'.repeat(ERROR_MESSAGE_MAX + 10)), {
      secret: 's'
    })
    const described = describeError(error)
    expect(Object.keys(described)).toEqual(['name', 'message'])
    expect(described.name).toBe('RangeError')
    expect(described.message).toHaveLength(ERROR_MESSAGE_MAX)
  })

  it('handles non-errors', () => {
    expect(describeError('plain')).toEqual({ name: 'string', message: 'plain' })
    expect(describeError(undefined)).toEqual({ name: 'undefined', message: 'undefined' })
    const unprintable = {
      toString() {
        throw new Error('no')
      }
    }
    expect(describeError(unprintable)).toEqual({ name: 'object', message: '[unprintable]' })
  })
})

describe('logProcessErrors', () => {
  it('observes uncaught exceptions via the monitor event (no uncaughtException handler added)', () => {
    const proc = fakeProcess()
    const logger = fakeLogger()
    logProcessErrors(proc, logger)
    expect(proc.listenerCount('uncaughtException')).toBe(0)
    proc.emit('uncaughtExceptionMonitor', new TypeError('boom'), 'uncaughtException')
    expect(logger.error).toHaveBeenCalledWith('uncaught exception', {
      name: 'TypeError',
      message: 'boom',
      origin: 'uncaughtException'
    })
  })

  it('logs unhandled rejections and re-emits the default warning when it is the only listener', () => {
    const proc = fakeProcess()
    const logger = fakeLogger()
    logProcessErrors(proc, logger)
    const reason = new Error('rejected')
    proc.emit('unhandledRejection', reason)
    expect(logger.error).toHaveBeenCalledWith('unhandled promise rejection', {
      name: 'Error',
      message: 'rejected'
    })
    expect(proc.emitWarning).toHaveBeenCalledWith(reason.stack, 'UnhandledPromiseRejectionWarning')
  })

  it('leaves the warning to others when another rejection handler exists', () => {
    const proc = fakeProcess()
    const logger = fakeLogger()
    proc.on('unhandledRejection', () => {})
    logProcessErrors(proc, logger)
    proc.emit('unhandledRejection', 'nope')
    expect(logger.error).toHaveBeenCalledWith('unhandled promise rejection', {
      name: 'string',
      message: 'nope'
    })
    expect(proc.emitWarning).not.toHaveBeenCalled()
  })

  it('a throwing logger never adds a second failure', () => {
    const proc = fakeProcess()
    const logger = fakeLogger()
    logger.error.mockImplementation(() => {
      throw new Error('log failed')
    })
    logProcessErrors(proc, logger)
    expect(() =>
      proc.emit('uncaughtExceptionMonitor', new Error('a'), 'uncaughtException')
    ).not.toThrow()
    expect(() => proc.emit('unhandledRejection', new Error('b'))).not.toThrow()
  })
})

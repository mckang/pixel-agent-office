import { describe, expect, it, vi, type Mock } from 'vitest'
import { createLogger, type LogSink } from '../../src/main/logger'

function fakeSink(): { [K in keyof LogSink]: Mock<(...args: unknown[]) => void> } {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

describe('createLogger', () => {
  it('drops messages below the configured level', () => {
    const sink = fakeSink()
    const logger = createLogger({ level: 'warn', sink })
    logger.debug('d')
    logger.info('i')
    logger.warn('w')
    logger.error('e', { code: 'X' })
    expect(sink.debug).not.toHaveBeenCalled()
    expect(sink.info).not.toHaveBeenCalled()
    expect(sink.warn).toHaveBeenCalledWith('[pixel-office]', 'w')
    expect(sink.error).toHaveBeenCalledWith('[pixel-office]', 'e', { code: 'X' })
  })

  it('defaults to info and prefixes the scope', () => {
    const sink = fakeSink()
    const logger = createLogger({ scope: 'server', sink })
    logger.debug('d')
    logger.info('hello')
    expect(sink.debug).not.toHaveBeenCalled()
    expect(sink.info).toHaveBeenCalledWith('[pixel-office:server]', 'hello')
  })
})

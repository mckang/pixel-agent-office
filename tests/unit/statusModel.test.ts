import { describe, expect, it } from 'vitest'
import { describeStatus } from '../../src/renderer/ui/statusModel'

describe('describeStatus', () => {
  it('shows a starting line before any status', () => {
    expect(describeStatus(undefined)).toBe('starting event server…')
  })

  it('shows both endpoints when listening', () => {
    expect(
      describeStatus({
        state: 'listening',
        tcp: { state: 'listening', host: '127.0.0.1', port: 47821 },
        socket: { state: 'listening', path: '/u/pixel.sock' }
      })
    ).toBe('listening on 127.0.0.1:47821 · socket /u/pixel.sock')
  })

  it('shows only TCP when no socket is configured', () => {
    expect(
      describeStatus({
        state: 'listening',
        tcp: { state: 'listening', host: '127.0.0.1', port: 1 }
      })
    ).toBe('listening on 127.0.0.1:1')
  })

  it('shows per-endpoint errors', () => {
    expect(
      describeStatus({
        state: 'error',
        tcp: { state: 'error', code: 'EADDRINUSE', port: 47821, message: 'port 47821 in use' },
        socket: { state: 'listening', path: '/u/pixel.sock' }
      })
    ).toBe('port 47821 in use · socket /u/pixel.sock')
    expect(
      describeStatus({
        state: 'error',
        tcp: { state: 'listening', host: '127.0.0.1', port: 5 },
        socket: {
          state: 'error',
          code: 'SOCKET_IN_USE',
          path: '/u/pixel.sock',
          message: 'socket /u/pixel.sock in use by another process'
        }
      })
    ).toBe('listening on 127.0.0.1:5 · socket /u/pixel.sock in use by another process')
  })

  it('appends the renderer crash-loop error (maintenance US-001 AC3)', () => {
    expect(
      describeStatus({
        state: 'error',
        tcp: { state: 'listening', host: '127.0.0.1', port: 5 },
        socket: { state: 'listening', path: '/u/pixel.sock' },
        renderer: { state: 'error', message: 'display crashed' }
      })
    ).toBe('listening on 127.0.0.1:5 · socket /u/pixel.sock · display crashed')
  })
})

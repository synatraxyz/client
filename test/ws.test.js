import { jest } from '@jest/globals'
import { SynatraWsClient } from 'synatra-client/api/ws'

const wide = { channels: ['staking', 'prices', 'transfers', 'positions'] }
const a = '1'.repeat(32)
const b = '2'.repeat(44)
const wallet = user => ({ channels: ['staking', 'positions', 'transfers'], user })
const tick = ms => jest.advanceTimersByTime(ms)
const sockets = []
let feed, messages, states, errors

function createSocket(url) {
  const ws = {
    url,
    sent: [],
    send(text) { this.sent.push(JSON.parse(text)) },
    close: jest.fn(),
    open() { this.onopen() },
    emit(msg) { this.onmessage({ data: JSON.stringify(msg) }) },
    command() { return this.sent.at(-1) },
    ack() {
      const { id, user, subscribe, unsubscribe } = this.command()
      this.emit({ type: subscribe ? 'subscribed' : 'unsubscribed', channels: subscribe || unsubscribe, id, user })
    },
    complete() {
      const { subscribe, user, id } = this.command()
      const snapshots = user ? ['staking', 'positions'] : ['staking', 'prices']
      for (const channel of subscribe || []) {
        if (snapshots.includes(channel)) this.emit({ type: 'snapshot', channel, id, user, data: {} })
      }
      this.ack()
    },
  }
  sockets.push(ws)
  return ws
}

beforeEach(() => {
  jest.useFakeTimers({ now: 1_000_000 })
  messages = []
  states = []
  errors = []
  feed = new SynatraWsClient({
    baseUrl: 'https://example.test/api/',
    createSocket,
    onMessage: msg => messages.push(msg),
    onStatus: state => states.push(state),
    onError: err => errors.push(err),
  })
})

afterEach(() => {
  feed.close()
  expect(jest.getTimerCount()).toBe(0)
  sockets.length = 0
  jest.restoreAllMocks()
  jest.useRealTimers()
})

function open(...groups) {
  feed.connect(groups.length ? groups : [wide])
  const ws = sockets.at(-1)
  ws.open()
  return ws
}

test('is inert until connected, validates before mutation, groups duplicates and closes on []', () => {
  expect(feed.status).toBe('closed')
  expect(sockets).toHaveLength(0)
  expect(() => new SynatraWsClient({ onMessage() {}, baseUrl: 'https://example.test/?q=1' })).toThrow()
  const ws = open(wide, { channels: ['prices'] })
  expect(ws.url).toBe('wss://example.test/api/ws')
  expect(ws.sent).toEqual([{ subscribe: wide.channels, snapshot: true, id: 1 }])
  expect(feed.isHealthy()).toBe(false)
  ws.complete()
  expect(feed.isHealthy()).toBe(true)
  feed.connect([{ channels: [...wide.channels].reverse() }])
  for (const group of [{ channels: [] }, wallet('bad'), { channels: ['prices'], user: a }, { channels: ['unknown'] }]) {
    expect(() => feed.connect([group])).toThrow()
  }
  expect(() => feed.connect(Array.from('123456789AB', x => wallet(x.repeat(32))))).toThrow(/32/)
  expect(ws.sent).toHaveLength(1)
  expect(sockets).toHaveLength(1)
  feed.connect([])
  expect(ws.close).toHaveBeenCalledTimes(1)
  expect(states).toEqual(['connecting', 'syncing', 'live', 'closed'])
})

test('buffers correlated snapshots, accepts empty data, preserves raw amounts and delivers an update once', () => {
  const ws = open(wide, wallet(a))
  ws.emit({ type: 'snapshot', id: 0, channel: 'staking', data: {} })
  ws.emit({ type: 'subscribed', id: 0, channels: wide.channels })
  ws.onmessage({ data: '{"type":"snapshot","channel":"staking","id":1,"data":{"pools":[{"raw":18446744073709551615}]}}' })
  ws.emit({ type: 'snapshot', id: 1, channel: 'prices', data: {} })
  expect(messages).toEqual([])
  ws.ack()
  expect(messages[0].data.pools[0].raw).toBe('18446744073709551615')
  expect(feed.isHealthy()).toBe(false)
  ws.complete()
  expect(feed.isHealthy()).toBe(true)
  ws.emit({ type: 'update', channel: 'staking', action: 'new-action', data: { pools: [] } })
  ws.emit({ type: 'update', channel: 'future', data: {} })
  ws.emit({ type: 'future' })
  expect(messages.map(m => m.type)).toEqual([
    'snapshot', 'snapshot', 'subscribed', 'snapshot', 'snapshot', 'subscribed', 'update',
  ])
})

test('wallet changes discard stale replies and unsubscribe before adding a replacement on the same connection', () => {
  const ws = open(wide, wallet(a))
  ws.complete()
  feed.connect([wide, wallet(b)])
  ws.complete()
  expect(messages.some(m => m.user === a)).toBe(false)
  expect(ws.command()).toMatchObject({ unsubscribe: wallet(a).channels, user: a })
  ws.ack()
  expect(ws.command()).toMatchObject({ subscribe: wallet(b).channels, user: b })
  ws.complete()
  expect(feed.isHealthy()).toBe(true)
  feed.connect([wide])
  ws.ack()
  expect(sockets).toHaveLength(1)
  expect(ws.sent).toHaveLength(5)
  expect(feed.status).toBe('live')
})

test('switching back before acknowledgement still requires fresh wallet state', () => {
  const ws = open(wallet(a))
  feed.connect([wallet(b)])
  feed.connect([wallet(a)])
  ws.complete()
  expect(messages).toEqual([])
  expect(ws.command()).toMatchObject({ id: 2, user: a, subscribe: wallet(a).channels })
  ws.complete()
  expect(feed.status).toBe('live')
})

test('paces snapshot reads per connection and coalesces repeated lag notices', () => {
  const ws = open()
  ws.complete()
  for (let i = 0; i < 4; i++) {
    ws.emit({ type: 'lagged', dropped: 1 })
    ws.complete()
  }
  expect(ws.sent).toHaveLength(5)
  for (let i = 0; i < 100; i++) ws.emit({ type: 'lagged', dropped: 1 })
  expect(feed.isHealthy()).toBe(false)
  tick(11999)
  expect(ws.sent).toHaveLength(5)
  tick(1)
  expect(ws.sent).toHaveLength(6)
  ws.complete()
  expect(feed.isHealthy()).toBe(true)
  expect(sockets).toHaveLength(1)
})

test('silence, timeouts and late events leave only one retry and replay the latest scope', () => {
  const ws = open()
  ws.complete()
  tick(30000)
  ws.emit({ type: 'heartbeat', at: Date.now() })
  tick(59999)
  expect(feed.isHealthy()).toBe(true)
  tick(1)
  expect(feed.status).toBe('retrying')
  feed.connect([wallet(b)])
  ws.onclose({ code: 1006 })
  tick(1000)
  expect(sockets).toHaveLength(2)
  sockets[1].open()
  expect(sockets[1].command()).toMatchObject({ user: b })
  sockets[1].complete()
  const n = messages.length
  ws.emit({ type: 'update', channel: 'staking', data: {} })
  expect(messages).toHaveLength(n)
  feed.close()
  tick(120000)
  expect(sockets).toHaveLength(2)
})

test('deadline covers open and acknowledgement independently, with capped backoff and stable reset', () => {
  jest.spyOn(Math, 'random').mockReturnValue(1)
  feed.connect([wide])
  tick(15000)
  expect(feed.status).toBe('retrying')
  tick(1000)
  sockets[1].open()
  tick(15000)
  expect(feed.status).toBe('retrying')
  for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) {
    const n = sockets.length
    tick(delay - 1)
    expect(sockets).toHaveLength(n)
    tick(1)
    expect(sockets).toHaveLength(n + 1)
    sockets.at(-1).onclose({ code: 1006 })
  }
  tick(30000)
  const ws = sockets.at(-1)
  ws.open()
  ws.complete()
  tick(15000)
  ws.onclose({ code: 1006 })
  tick(1000)
  expect(sockets.at(-1)).not.toBe(ws)
})

test.each(['rate_limited', 'snapshot_failed'])('%s keeps the socket and retries with a new command ID', code => {
  const ws = open()
  ws.emit({ type: 'error', code, id: 1, message: 'try later' })
  tick(11999)
  expect(ws.sent).toHaveLength(1)
  tick(1)
  expect(ws.command().id).toBe(2)
  ws.complete()
  expect(feed.isHealthy()).toBe(true)
  expect(sockets).toHaveLength(1)
})

test.each(['invalid_user', 'unknown_channel', 'user_not_allowed'])('%s pauses until explicitly restarted', code => {
  const ws = open()
  ws.emit({ type: 'error', id: 1, code, message: 'invalid' })
  tick(120000)
  expect(feed.status).toBe('paused')
  expect(errors[0]).toBeInstanceOf(Error)
  expect(sockets).toHaveLength(1)
  feed.connect([wide])
  expect(sockets).toHaveLength(2)
})

test('rejects an incomplete snapshot set or malformed data and discards buffered data', () => {
  const ws = open()
  ws.ack()
  expect(messages).toHaveLength(0)
  tick(1000)
  sockets[1].open()
  sockets[1].emit({ type: 'snapshot', id: 2, channel: 'prices', data: { prices: false } })
  expect(feed.status).toBe('retrying')
  expect(messages).toHaveLength(0)
})

test('an aborted callback can stop the feed before any more data is delivered', () => {
  feed.close()
  feed = new SynatraWsClient({ createSocket, onMessage(msg) { messages.push(msg); feed.close() } })
  open().complete()
  expect(messages.map(m => m.type)).toEqual(['snapshot'])
  expect(feed.status).toBe('closed')
})

test('policy close pauses and malformed frames use transient backoff', () => {
  const ws = open()
  ws.onclose({ code: 1008 })
  tick(120000)
  expect(sockets).toHaveLength(1)
  expect(feed.status).toBe('paused')
  const other = open()
  other.onmessage({ data: '{' })
  expect(feed.status).toBe('retrying')
  expect(errors).toHaveLength(2)
})

test('a rejected old wallet cannot pause its replacement', () => {
  const ws = open(wallet(a))
  feed.connect([wallet(b)])
  ws.emit({ type: 'error', code: 'invalid_user', message: 'invalid', id: 1 })
  expect(ws.command()).toMatchObject({ subscribe: wallet(b).channels, user: b, id: 2 })
  ws.complete()
  expect(feed.isHealthy()).toBe(true)
  expect(errors).toEqual([])
})

test('replacing a group leaves retained transfer updates flowing during the change', () => {
  const ws = open({ channels: ['positions', 'transfers'] })
  ws.complete()
  feed.connect([{ channels: ['transfers', 'staking'] }])
  expect(ws.command().unsubscribe).toEqual(['positions'])
  ws.ack()
  ws.emit({ type: 'update', channel: 'transfers', action: 'transfer', data: { transfers: [] } })
  expect(messages.at(-1).type).toBe('update')
  ws.complete()
  expect(feed.isHealthy()).toBe(true)
})

test('an error followed by the idle close starts exactly one reconnect', () => {
  const ws = open()
  ws.emit({ type: 'error', code: 'snapshot_failed', message: 'unavailable', id: 1 })
  ws.onerror(new Error('idle'))
  ws.onclose({ code: 4408 })
  tick(1000)
  expect(sockets).toHaveLength(2)
  sockets[1].open()
  sockets[1].complete()
  tick(13000)
  expect(sockets[1].sent).toHaveLength(1)
  expect(feed.isHealthy()).toBe(true)
})

test('delivers lifetime activity timestamps on position snapshots and updates, including older payloads', () => {
  const ws = open(wallet(a))
  const snapshotPos = {
    address: a,
    firstSeenAt: 1700000000,
    lastSeenAt: 1770000000,
    totalValueUsd: 250,
    totalProfitUsd: 12,
    pools: [
      { poolId: 0, tokenBalance: 1, valueUsd: 200, profitUsd: 10, firstSeenAt: 1710000000, lastSeenAt: 1760000000 },
      { poolId: 1, tokenBalance: 50, valueUsd: 50, profitUsd: 2, firstSeenAt: 1700000000, lastSeenAt: 1770000000 },
    ],
  }
  const legacyPos = {
    address: b,
    totalValueUsd: 50,
    totalProfitUsd: 0,
    pools: [{ poolId: 0, tokenBalance: 0.25, valueUsd: 50, profitUsd: 0 }],
  }
  ws.emit({ type: 'snapshot', channel: 'positions', id: 1, user: a, data: { positions: [snapshotPos] } })
  ws.emit({ type: 'snapshot', channel: 'staking', id: 1, user: a, data: {} })
  ws.ack()
  ws.emit({ type: 'update', channel: 'positions', action: 'repair', data: { positions: [legacyPos] } })
  expect(messages[0].data.positions[0]).toEqual(snapshotPos)
  expect(messages.at(-1).data.positions[0]).toEqual(legacyPos)
})

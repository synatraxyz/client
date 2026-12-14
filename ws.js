import { SynatraApiClient } from './api.js'
import { parseExactJson } from './src/parse-json.js'

const CHANNELS = ['staking', 'prices', 'transfers', 'positions']
const SILENCE = 60_000
const DEADLINE = 15_000
const REFILL = 6_000
const BURST = 10
const same = (a, b) => a.length === b.length && a.every(c => b.includes(c))

// One group per scope. The server counts distinct (channel, user) pairs.
function subscriptions(groups) {
  if (!Array.isArray(groups)) throw new TypeError('Expected a list of subscriptions')
  const result = new Map()
  let size = 0
  for (const { channels, user } of groups) {
    if (user !== undefined && (typeof user !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(user))) {
      throw new TypeError('Expected a base58 wallet address')
    }
    if (!Array.isArray(channels) || !channels.length) throw new TypeError('Expected channels')
    if (!result.has(user)) result.set(user, [])
    const group = result.get(user)
    for (const channel of channels) {
      if (!CHANNELS.includes(channel) || (user && channel === 'prices')) {
        throw new TypeError('Invalid channel for this subscription')
      }
      if (group.includes(channel)) continue
      if (++size > 32) throw new RangeError('At most 32 subscriptions per socket')
      group.push(channel)
    }
  }
  return result
}

function hasData(message) {
  const { data } = message
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  return ['claims', 'pools', 'positions', 'prices', 'transactions', 'transfers']
    .every(key => data[key] === undefined || Array.isArray(data[key]))
}

/** Explicitly connected, one socket per instance. The caller owns REST reconciliation. */
export class SynatraWsClient {
  #url
  #create
  #message
  #status
  #error
  #state = 'closed'
  #socket
  #wanted = new Map()
  #held = new Map()
  #pending
  #id = 0
  #budget = 0
  #failures = 0
  #last = 0
  #timer
  #silent
  #stable

  constructor({ baseUrl, createSocket, onMessage, onStatus, onError }) {
    const url = new URL(new SynatraApiClient({ baseUrl }).baseUrl + '/ws')
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    this.#url = url.href
    for (const fn of [createSocket, onStatus, onError]) {
      if (fn !== undefined && typeof fn !== 'function') throw new TypeError('Expected a function')
    }
    if (typeof onMessage !== 'function') throw new TypeError('An onMessage callback is required')
    this.#message = onMessage
    this.#status = onStatus
    this.#error = onError
    this.#create = createSocket
  }

  get status() { return this.#state }

  isHealthy() {
    return this.#state === 'live' && Date.now() - this.#last < SILENCE
  }

  // Replace the desired set atomically. Repeated renders keep healthy scopes and retry deadlines.
  connect(groups) {
    const next = subscriptions(groups)
    if (!next.size) return this.close()
    if (!this.#create && typeof globalThis.WebSocket !== 'function') {
      throw new Error('Provide createSocket in runtimes without a global WebSocket')
    }
    for (const [user, channels] of next) {
      const current = this.#wanted.get(user)
      if (current && same(current, channels)) next.set(user, current)
    }
    this.#wanted = next
    if (this.#state === 'closed' || this.#state === 'paused') this.#open()
    else if (!this.isHealthy() && this.#state === 'live') this.#retry('Connection silent')
    else this.#pump()
  }

  resync() {
    // Replace the group identities. An acknowledgement already in flight cannot
    // make an invalidated snapshot current, even after switching A -> B -> A.
    for (const [user, channels] of this.#wanted) this.#wanted.set(user, channels.slice())
    this.#pump()
  }

  close() {
    this.#wanted.clear()
    this.#reset()
    this.#failures = 0
    this.#set('closed')
  }

  #set(state) {
    if (this.#state === state) return
    this.#state = state
    this.#status?.(state)
  }

  #reset() {
    const ws = this.#socket
    this.#socket = undefined
    this.#pending = undefined
    this.#held.clear()
    clearTimeout(this.#timer)
    clearTimeout(this.#silent)
    clearTimeout(this.#stable)
    this.#timer = undefined
    ws?.close()
  }

  #retry(reason) {
    this.#reset()
    const cap = Math.min(30_000, 1000 * 2 ** Math.min(this.#failures++, 5))
    this.#timer = setTimeout(() => this.#open(), Math.ceil(cap * (0.5 + Math.random() / 2)))
    this.#set('retrying')
    this.#error?.(new Error(reason))
  }

  #pause(reason) {
    this.#reset()
    this.#set('paused')
    this.#error?.(new Error(reason))
  }

  #open() {
    let ws
    try {
      ws = this.#create ? this.#create(this.#url) : new WebSocket(this.#url)
    } catch (error) {
      return this.#retry(error.message)
    }
    this.#socket = ws
    this.#timer = setTimeout(() => this.#retry('Connection timed out'), DEADLINE)
    ws.onopen = () => {
      if (ws !== this.#socket) return
      clearTimeout(this.#timer)
      this.#timer = undefined
      this.#budget = 0
      this.#touch()
      this.#pump()
    }
    ws.onmessage = ({ data }) => {
      if (ws !== this.#socket) return
      if (typeof data !== 'string' || data.length > 2_097_152) return this.#retry('Invalid feed frame')
      let msg
      try { msg = parseExactJson(data) } catch { return this.#retry('Invalid feed JSON') }
      if (typeof msg?.type !== 'string') return this.#retry('Invalid feed message')
      this.#touch()
      this.#receive(msg)
    }
    // Node's ws requires an error listener. The subsequent close determines retry policy.
    ws.onerror = () => {}
    ws.onclose = ({ code }) => {
      if (ws !== this.#socket) return
      if (code === 1008) this.#pause(`Subscription refused (${code})`)
      else this.#retry(`Connection closed (${code})`)
    }
    this.#set('connecting')
  }

  #touch() {
    this.#last = Date.now()
    clearTimeout(this.#silent)
    this.#silent = setTimeout(() => this.#retry('Connection silent'), SILENCE)
  }

  // Serialize changes. Drop old scopes first to avoid exceeding the subscription cap.
  #pump() {
    if (!this.#socket || this.#timer !== undefined || this.#pending) return
    for (const [user, channels] of this.#held) {
      const wanted = this.#wanted.get(user)
      // Keep retained channels active. Transfer history has no snapshot to fill a gap.
      const removed = channels.filter(c => !wanted?.includes(c))
      if (removed.length) return this.#send('unsubscribe', user, removed)
    }
    for (const [user, channels] of this.#wanted) {
      if (channels !== this.#held.get(user)) return this.#send('subscribe', user, channels)
    }
    if (this.#state !== 'live') {
      this.#stable = setTimeout(() => { this.#failures = 0 }, DEADLINE)
      this.#set('live')
    }
  }

  #send(verb, user, channels) {
    clearTimeout(this.#stable)
    const snapshot = verb === 'subscribe'
    const expected = new Set(snapshot ? channels.filter(c =>
      c === 'staking' || c === 'prices' || (c === 'positions' && user !== undefined)
    ) : [])
    // Each distinct snapshot costs a token. Burst ten, then one per six seconds.
    const now = Date.now()
    const next = Math.max(now, this.#budget) + expected.size * REFILL
    const delay = next - now - BURST * REFILL
    if (delay > 0) return this.#wait(delay)
    this.#budget = next
    const id = ++this.#id
    this.#pending = { verb, id, user, channels, expected, frames: [] }
    this.#timer = setTimeout(() => this.#retry('Subscription timed out'), DEADLINE)
    try {
      this.#socket.send(JSON.stringify({ [verb]: channels, user, id, ...(snapshot && { snapshot }) }))
    } catch {
      return this.#retry('Could not send subscription')
    }
    this.#set('syncing')
  }

  #wait(delay) {
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      this.#pump()
    }, delay)
    this.#set('syncing')
  }

  #receive(msg) {
    if (msg.type === 'lagged') {
      this.resync()
      this.#message(msg)
      return
    }
    if (msg.type === 'heartbeat') return this.#message(msg)
    if (msg.type === 'update') {
      // Updates are shared across scopes. The consumer must check row ownership.
      for (const [user, channels] of this.#held) {
        if (channels.includes(msg.channel) && this.#wanted.get(user)?.includes(msg.channel)) {
          if (!hasData(msg)) return this.#retry('Invalid update')
          this.#message(msg)
          break
        }
      }
      return
    }
    const p = this.#pending
    if (!p || (msg.id !== p.id && !(msg.type === 'error' && msg.id == null))) return
    if (msg.type === 'error') {
      clearTimeout(this.#timer)
      this.#timer = undefined
      this.#pending = undefined
      const wanted = this.#wanted.get(p.user)
      if (p.verb === 'subscribe' && (!wanted || !same(wanted, p.channels))) {
        // A rejected command changes no server state. Continue with the new scope.
        return this.#pump()
      }
      if (msg.code === 'rate_limited' || msg.code === 'snapshot_failed') {
        this.#wait(Math.max(1, p.expected.size) * REFILL)
      } else {
        this.#pause(msg.code)
      }
      this.#message(msg)
      return
    }
    if (msg.user !== p.user) return
    if (msg.type === 'snapshot') {
      if (!p.expected.delete(msg.channel)) return
      if (!hasData(msg)) return this.#retry('Invalid snapshot')
      p.frames.push(msg)
      return
    }
    const ack = p.verb === 'subscribe' ? 'subscribed' : 'unsubscribed'
    if (msg.type !== ack) return
    if (!Array.isArray(msg.channels) || !same(p.channels, msg.channels) || p.expected.size) {
      return this.#retry('Incomplete subscription acknowledgement')
    }
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#pending = undefined
    if (p.verb === 'unsubscribe') {
      const remaining = this.#held.get(p.user).filter(c => !p.channels.includes(c))
      if (remaining.length) this.#held.set(p.user, remaining)
      else this.#held.delete(p.user)
    } else {
      this.#held.set(p.user, p.channels)
    }
    const socket = this.#socket
    try {
      for (const frame of p.frames) {
        if (socket !== this.#socket || this.#wanted.get(p.user) !== p.channels) break
        this.#message(frame)
      }
      if (socket === this.#socket && (p.verb === 'unsubscribe' || this.#wanted.get(p.user) === p.channels)) {
        this.#message(msg)
      }
    } finally {
      if (socket === this.#socket) this.#pump()
    }
  }
}

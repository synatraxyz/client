#!/usr/bin/env node
/**
 * Thin zero-key MCP stdio server for `synatra-client`.
 *
 * Read-only by default. Pass `--enable-build` (or `SYNATRA_MCP_ENABLE_BUILD=1`) to expose
 * unsigned public transaction build + simulate tools (add `--idl-target latest` or
 * `SYNATRA_IDL_TARGET=latest` to also expose latest-IDL public builders). Never holds keys,
 * never signs, never broadcasts, and never exposes admin instructions.
 */
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import { PublicKey } from '@solana/web3.js'
import { SYNATRA_API_URL } from '../SynatraClient.js'
import { McpToolError, createSynatraMcpRuntime, sanitizeErrorMessage } from './tools.js'

const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'synatra-client-mcp', version: '0.1.0' }
const DEFAULT_MAX_LINE_BYTES = 256 * 1024
const DEFAULT_MAX_IN_FLIGHT = 16
const MAX_CACHE_TTL_MS = 3_600_000
const MAX_RATE_LIMIT_PER_MIN = 100_000
const MAX_API_TIMEOUT_MS = 300_000
const OVERSIZED_LINE = Symbol('OVERSIZED_LINE')

const VALUE_FLAGS = new Set([
  'rpc-url',
  'api-url',
  'program-address',
  'idl-target',
  'cache-ttl-ms',
  'rate-limit-per-min',
  'api-timeout-ms',
])

function isValidHttpUrl(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${label}: expected non-empty http(s) URL`)
  }
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`Invalid ${label}: expected valid http(s) URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid ${label}: unsupported protocol "${parsed.protocol}"`)
  }
  return parsed
}

function isNonMainnetRpcUrl(rpcUrl) {
  try {
    const host = new URL(rpcUrl).hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return true
    }
    return /(^|[.-])(devnet|testnet)([.-]|$)/i.test(host)
  } catch {
    return false
  }
}

function parseStrictBooleanString(raw, label) {
  if (raw === '1' || raw === 'true') return true
  if (raw === '0' || raw === 'false') return false
  throw new Error(`Invalid ${label}: expected "1", "true", "0", or "false"`)
}

function parseStrictIntSetting(raw, label, min, max) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${label}: expected integer in [${min}, ${max}]`)
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error(`Invalid ${label}: expected integer in [${min}, ${max}]`)
  }
  return num
}

function isValidJsonRpcId(id) {
  return id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))
}

export function parseConfigFromEnvAndArgs(argv = process.argv.slice(2), env = process.env) {
  if (!Array.isArray(argv)) {
    throw new TypeError('argv must be an array of CLI arguments')
  }
  const kv = {}
  let cliEnableBuild = null

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (typeof arg !== 'string' || !arg.startsWith('--')) {
      throw new Error(`Unexpected CLI argument "${String(arg)}"`)
    }
    const eqIdx = arg.indexOf('=')
    const flagName = eqIdx === -1 ? arg.slice(2) : arg.slice(2, eqIdx)
    const inlineValue = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1)

    if (flagName === 'enable-build') {
      cliEnableBuild =
        inlineValue === undefined
          ? true
          : parseStrictBooleanString(inlineValue, '--enable-build')
      continue
    }

    if (!VALUE_FLAGS.has(flagName)) {
      throw new Error(`Unknown CLI flag "--${flagName}"`)
    }

    if (inlineValue !== undefined) {
      kv[flagName] = inlineValue
      continue
    }

    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for CLI flag "--${flagName}"`)
    }
    const nextVal = argv[i + 1]
    if (typeof nextVal !== 'string' || nextVal.startsWith('--')) {
      throw new Error(`Missing value for CLI flag "--${flagName}"`)
    }
    kv[flagName] = nextVal
    i++
  }

  let envEnableBuild = false
  if (env.SYNATRA_MCP_ENABLE_BUILD !== undefined && env.SYNATRA_MCP_ENABLE_BUILD !== '') {
    envEnableBuild = parseStrictBooleanString(
      String(env.SYNATRA_MCP_ENABLE_BUILD),
      'SYNATRA_MCP_ENABLE_BUILD'
    )
  }
  const enableBuild = cliEnableBuild !== null ? cliEnableBuild : envEnableBuild

  const rpcUrl = Object.hasOwn(kv, 'rpc-url')
    ? kv['rpc-url']
    : env.SYNATRA_RPC_URL !== undefined && env.SYNATRA_RPC_URL !== ''
      ? String(env.SYNATRA_RPC_URL)
      : 'https://api.devnet.solana.com'
  isValidHttpUrl(rpcUrl, 'rpcUrl')

  let apiUrl
  if (Object.hasOwn(kv, 'api-url')) {
    if (kv['api-url'] === '') {
      apiUrl = ''
    } else {
      isValidHttpUrl(kv['api-url'], 'apiUrl')
      apiUrl = kv['api-url']
    }
  } else if (Object.hasOwn(env, 'SYNATRA_API_URL') && env.SYNATRA_API_URL !== undefined) {
    const rawEnvApi = String(env.SYNATRA_API_URL)
    if (rawEnvApi === '') {
      apiUrl = ''
    } else {
      isValidHttpUrl(rawEnvApi, 'SYNATRA_API_URL')
      apiUrl = rawEnvApi
    }
  } else {
    apiUrl = isNonMainnetRpcUrl(rpcUrl) ? '' : SYNATRA_API_URL
  }

  let programAddress
  if (Object.hasOwn(kv, 'program-address')) {
    if (kv['program-address'] === '') {
      throw new Error('Invalid programAddress: expected base58 Solana public key')
    }
    programAddress = kv['program-address']
  } else if (env.SYNATRA_PROGRAM_ADDRESS !== undefined && env.SYNATRA_PROGRAM_ADDRESS !== '') {
    programAddress = String(env.SYNATRA_PROGRAM_ADDRESS)
  }
  if (programAddress !== undefined) {
    try {
      const pk = new PublicKey(programAddress)
      if (pk.toBase58() !== programAddress) {
        throw new Error('non-canonical base58')
      }
    } catch {
      throw new Error('Invalid programAddress: expected base58 Solana public key')
    }
  }

  const idlTarget = Object.hasOwn(kv, 'idl-target')
    ? kv['idl-target']
    : env.SYNATRA_IDL_TARGET !== undefined && env.SYNATRA_IDL_TARGET !== ''
      ? String(env.SYNATRA_IDL_TARGET)
      : 'deployed'
  if (idlTarget !== 'deployed' && idlTarget !== 'latest') {
    throw new Error(`Invalid idlTarget "${idlTarget}": expected "deployed" or "latest"`)
  }

  const cacheTtlMs = Object.hasOwn(kv, 'cache-ttl-ms')
    ? parseStrictIntSetting(kv['cache-ttl-ms'], '--cache-ttl-ms', 0, MAX_CACHE_TTL_MS)
    : env.SYNATRA_MCP_CACHE_TTL_MS !== undefined && env.SYNATRA_MCP_CACHE_TTL_MS !== ''
      ? parseStrictIntSetting(
          String(env.SYNATRA_MCP_CACHE_TTL_MS),
          'SYNATRA_MCP_CACHE_TTL_MS',
          0,
          MAX_CACHE_TTL_MS
        )
      : 5000

  const maxRequestsPerMinute = Object.hasOwn(kv, 'rate-limit-per-min')
    ? parseStrictIntSetting(
        kv['rate-limit-per-min'],
        '--rate-limit-per-min',
        1,
        MAX_RATE_LIMIT_PER_MIN
      )
    : env.SYNATRA_MCP_RATE_LIMIT_PER_MIN !== undefined &&
        env.SYNATRA_MCP_RATE_LIMIT_PER_MIN !== ''
      ? parseStrictIntSetting(
          String(env.SYNATRA_MCP_RATE_LIMIT_PER_MIN),
          'SYNATRA_MCP_RATE_LIMIT_PER_MIN',
          1,
          MAX_RATE_LIMIT_PER_MIN
        )
      : 120

  const apiTimeoutMs = Object.hasOwn(kv, 'api-timeout-ms')
    ? parseStrictIntSetting(kv['api-timeout-ms'], '--api-timeout-ms', 1, MAX_API_TIMEOUT_MS)
    : env.SYNATRA_MCP_API_TIMEOUT_MS !== undefined && env.SYNATRA_MCP_API_TIMEOUT_MS !== ''
      ? parseStrictIntSetting(
          String(env.SYNATRA_MCP_API_TIMEOUT_MS),
          'SYNATRA_MCP_API_TIMEOUT_MS',
          1,
          MAX_API_TIMEOUT_MS
        )
      : 10_000

  return {
    rpcUrl,
    apiUrl,
    programAddress,
    idlTarget,
    enableBuild,
    cacheTtlMs,
    maxRequestsPerMinute,
    apiTimeoutMs,
  }
}

export function createJsonRpcHandler(runtime) {
  return async function handleMessage(msg) {
    if (
      !msg ||
      typeof msg !== 'object' ||
      Array.isArray(msg) ||
      msg.jsonrpc !== '2.0' ||
      typeof msg.method !== 'string' ||
      msg.method.length === 0
    ) {
      const hasValidId =
        msg &&
        typeof msg === 'object' &&
        !Array.isArray(msg) &&
        Object.hasOwn(msg, 'id') &&
        isValidJsonRpcId(msg.id)
      return {
        jsonrpc: '2.0',
        id: hasValidId ? msg.id : null,
        error: { code: -32600, message: 'Invalid Request' },
      }
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined
    if (hasId && !isValidJsonRpcId(msg.id)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: id must be a string, number, or null' },
      }
    }

    const { id, method, params } = msg
    const isNotification = !hasId

    try {
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return null
      }
      if (method === 'ping') {
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} }
      }
      if (method === 'initialize') {
        if (isNotification) return null
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        }
      }
      if (method === 'tools/list') {
        if (isNotification) return null
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: runtime.listTools() },
        }
      }
      if (method === 'tools/call') {
        if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.name !== 'string') {
          if (isNotification) return null
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Missing params.name' },
          }
        }
        const toolName = params.name
        const toolArgs = params.arguments ?? {}
        try {
          const data = await runtime.callTool(toolName, toolArgs)
          if (isNotification) return null
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              structuredContent: data,
              isError: false,
            },
          }
        } catch (err) {
          if (isNotification) return null
          const payload =
            err instanceof McpToolError
              ? err.toPayload()
              : {
                  code: 'INTERNAL_ERROR',
                  message: sanitizeErrorMessage(err?.message || err),
                  retryable: false,
                }
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
              isError: true,
            },
          }
        }
      }

      if (isNotification) return null
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      }
    } catch (err) {
      if (isNotification) return null
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: sanitizeErrorMessage(err?.message || err) },
      }
    }
  }
}

export function startStdioServer(
  runtime,
  {
    input = process.stdin,
    output = process.stdout,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    maxInFlight = DEFAULT_MAX_IN_FLIGHT,
  } = {}
) {
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1) {
    throw new RangeError('Invalid maxLineBytes: expected positive safe integer')
  }
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1) {
    throw new RangeError('Invalid maxInFlight: expected positive safe integer')
  }

  const handle = createJsonRpcHandler(runtime)
  const decoder = new StringDecoder('utf8')
  let currentLine = ''
  let currentLineBytes = 0
  let discardingOversized = false
  let inFlight = 0
  const pendingLines = []
  let pendingHead = 0
  let waitingForDrain = false
  let inputEnded = false
  let closed = false

  function close() {
    if (closed) return
    closed = true
    input.off?.('data', onData)
    input.off?.('end', onEnd)
    input.off?.('error', onInputError)
    output.off?.('drain', onDrain)
    output.off?.('error', onOutputError)
    output.off?.('close', onOutputClose)
    pendingLines.length = 0
    pendingHead = 0
    currentLine = ''
    currentLineBytes = 0
    if (typeof input.pause === 'function') {
      try {
        input.pause()
      } catch {
        // Ignore pause errors during shutdown
      }
    }
  }

  function updateInputPause() {
    if (
      closed ||
      inputEnded ||
      typeof input.pause !== 'function' ||
      typeof input.resume !== 'function'
    ) {
      return
    }
    const queued = pendingLines.length - pendingHead
    if (waitingForDrain || inFlight >= maxInFlight || queued >= maxInFlight) {
      input.pause()
    } else {
      input.resume()
    }
  }

  function onDrain() {
    waitingForDrain = false
    pumpQueue()
    updateInputPause()
  }

  function writeJsonLine(payload) {
    if (closed) return
    let serialized
    try {
      serialized = JSON.stringify(payload) + '\n'
    } catch {
      serialized =
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: 'Internal error: failed to serialize response' },
        }) + '\n'
    }
    let ok = true
    try {
      ok = output.write(serialized)
    } catch {
      close()
      return
    }
    if (ok === false && !waitingForDrain && !closed) {
      waitingForDrain = true
      output.once('drain', onDrain)
      updateInputPause()
    }
  }

  function dispatchItem(item) {
    if (item === OVERSIZED_LINE) {
      writeJsonLine({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: `Invalid Request: line exceeds maximum size of ${maxLineBytes} bytes`,
        },
      })
      return
    }

    const trimmed = item.trim()
    if (!trimmed) return

    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      writeJsonLine({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
      return
    }

    inFlight++
    Promise.resolve()
      .then(() => handle(parsed))
      .then((response) => {
        if (!closed && response !== null) {
          writeJsonLine(response)
        }
      })
      .catch((err) => {
        if (closed) return
        const isNotif =
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          !Object.hasOwn(parsed, 'id') ||
          parsed.id === undefined
        if (!isNotif) {
          writeJsonLine({
            jsonrpc: '2.0',
            id: isValidJsonRpcId(parsed.id) ? parsed.id : null,
            error: { code: -32603, message: sanitizeErrorMessage(err?.message || err) },
          })
        }
      })
      .finally(() => {
        inFlight--
        pumpQueue()
      })
  }

  function pumpQueue() {
    while (
      !closed &&
      !waitingForDrain &&
      inFlight < maxInFlight &&
      pendingHead < pendingLines.length
    ) {
      const item = pendingLines[pendingHead++]
      if (pendingHead > 64 && pendingHead * 2 >= pendingLines.length) {
        pendingLines.splice(0, pendingHead)
        pendingHead = 0
      }
      dispatchItem(item)
    }
    updateInputPause()
  }

  function appendSegment(segment, isLineEnd) {
    if (discardingOversized) {
      if (isLineEnd) {
        discardingOversized = false
        currentLine = ''
        currentLineBytes = 0
        pendingLines.push(OVERSIZED_LINE)
      }
      return
    }

    const cleanSeg = isLineEnd && segment.endsWith('\r') ? segment.slice(0, -1) : segment
    const segBytes = Buffer.byteLength(cleanSeg, 'utf8')
    if (currentLineBytes + segBytes > maxLineBytes) {
      currentLine = ''
      currentLineBytes = 0
      if (isLineEnd) {
        pendingLines.push(OVERSIZED_LINE)
      } else {
        discardingOversized = true
      }
      return
    }

    if (cleanSeg.length > 0) {
      currentLine += cleanSeg
      currentLineBytes += segBytes
    }
    if (isLineEnd) {
      const completed = currentLine
      currentLine = ''
      currentLineBytes = 0
      if (completed.trim().length > 0) {
        pendingLines.push(completed)
      }
    }
  }

  function feedText(text, isEof = false) {
    let start = 0
    while (start < text.length) {
      const nlIdx = text.indexOf('\n', start)
      if (nlIdx === -1) {
        appendSegment(text.slice(start), isEof)
        return
      }
      appendSegment(text.slice(start, nlIdx), true)
      start = nlIdx + 1
    }
    if (isEof && (discardingOversized || currentLineBytes > 0)) {
      appendSegment('', true)
    }
  }

  function onData(chunk) {
    if (closed) return
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    feedText(text, false)
    pumpQueue()
  }

  function onEnd() {
    if (closed) return
    inputEnded = true
    const trailing = decoder.end()
    feedText(trailing, true)
    pumpQueue()
  }

  function onInputError() {
    close()
  }

  function onOutputError() {
    close()
  }

  function onOutputClose() {
    close()
  }

  output.on('error', onOutputError)
  output.on('close', onOutputClose)
  input.on('error', onInputError)
  input.on('data', onData)
  input.on('end', onEnd)

  return { close }
}

function isExecutedDirectly(metaUrl) {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl))
  } catch {
    return false
  }
}

if (isExecutedDirectly(import.meta.url)) {
  try {
    const config = parseConfigFromEnvAndArgs()
    const runtime = createSynatraMcpRuntime(config)
    process.stderr.write(
      `[synatra-client-mcp] ready (idlTarget=${config.idlTarget}, mode=${
        config.enableBuild ? 'read+unsigned-build' : 'read-only'
      })\n`
    )
    startStdioServer(runtime)
  } catch (err) {
    process.stderr.write(`[synatra-client-mcp] startup error: ${sanitizeErrorMessage(err?.message || err)}\n`)
    process.exit(1)
  }
}

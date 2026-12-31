import { PublicKey, TransactionInstruction } from '@solana/web3.js'

const U64_MAX = (1n << 64n) - 1n
const I64_MIN = -(1n << 63n)
const I64_MAX = (1n << 63n) - 1n
const BASE58_PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

export function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  )
}

function toCamelCase(name) {
  return name.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase())
}

function lowerFirst(name) {
  return name.length === 0 ? name : name[0].toLowerCase() + name.slice(1)
}

function toBytesOutput(bytes) {
  if (typeof globalThis.Buffer === 'function' && typeof globalThis.Buffer.from === 'function') {
    return globalThis.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  return bytes
}

function coercePublicKey(value, label) {
  if (value === null || value === undefined || value === '') {
    throw new Error(`Missing ${label}`)
  }
  if (value instanceof PublicKey) {
    return value
  }
  if (typeof value === 'string') {
    if (value.length < 32 || value.length > 44 || !BASE58_PUBKEY_RE.test(value)) {
      throw new Error(`Invalid ${label}: expected Base58 public key string (32-44 chars)`)
    }
    const pk = new PublicKey(value)
    if (pk.toBase58() !== value) {
      throw new Error(`Invalid ${label}: non-canonical Base58 public key`)
    }
    return pk
  }
  if (
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array) &&
    typeof value.toBytes === 'function'
  ) {
    const bytes = value.toBytes()
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) {
      throw new TypeError(`Invalid ${label}: PublicKey.toBytes() must return 32-byte Uint8Array`)
    }
    const pk = new PublicKey(bytes)
    if (typeof value.toBase58 === 'function' && pk.toBase58() !== value.toBase58()) {
      throw new Error(`Invalid ${label}: PublicKey.toBase58() does not match toBytes()`)
    }
    return pk
  }
  throw new TypeError(`Invalid ${label}: expected PublicKey or Base58 string`)
}

function toUnsignedBigInt(value, max, label) {
  let n
  if (typeof value === 'bigint') {
    n = value
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`${label} must be a safe integer`)
    }
    n = BigInt(value)
  } else if (typeof value === 'string' && /^\d+$/.test(value)) {
    n = BigInt(value)
  } else if (
    value !== null &&
    typeof value === 'object' &&
    typeof value.toString === 'function' &&
    value.toString !== Object.prototype.toString
  ) {
    const str = value.toString(10)
    if (typeof str !== 'string' || !/^\d+$/.test(str)) {
      throw new RangeError(`${label} must be a non-negative integer`)
    }
    n = BigInt(str)
  } else {
    throw new TypeError(`${label} must be a non-negative integer`)
  }
  if (n < 0n || n > max) {
    throw new RangeError(`${label} out of range [0, ${max}]`)
  }
  return n
}

function toSignedI64BigInt(value, label) {
  let n
  if (typeof value === 'bigint') {
    n = value
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`${label} must be a safe integer`)
    }
    n = BigInt(value)
  } else if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    n = BigInt(value)
  } else if (
    value !== null &&
    typeof value === 'object' &&
    typeof value.toString === 'function' &&
    value.toString !== Object.prototype.toString
  ) {
    const str = value.toString(10)
    if (typeof str !== 'string' || !/^-?\d+$/.test(str)) {
      throw new RangeError(`${label} must be a signed 64-bit integer`)
    }
    n = BigInt(str)
  } else {
    throw new TypeError(`${label} must be a signed 64-bit integer`)
  }
  if (n < I64_MIN || n > I64_MAX) {
    throw new RangeError(`${label} out of i64 range`)
  }
  return n
}

function toUnsignedSafeInt(value, max, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${label} must be an integer in [0, ${max}]`)
  }
  return value
}

function validateDiscriminator(raw, label) {
  if (!Array.isArray(raw) || raw.length !== 8) {
    throw new Error(`Invalid IDL discriminator for ${label}: expected 8-byte array`)
  }
  const disc = new Uint8Array(8)
  for (let i = 0; i < 8; i++) {
    disc[i] = toUnsignedSafeInt(raw[i], 0xff, `${label}.discriminator[${i}]`)
  }
  return disc
}

function buildTypeMap(idl) {
  const map = new Map()
  for (const entry of idl.types ?? []) {
    if (entry?.name && entry?.type) {
      map.set(entry.name, entry.type)
    }
  }
  return map
}

function resolveDefinedName(typeSpec) {
  if (typeof typeSpec.defined === 'string') return typeSpec.defined
  if (typeSpec.defined && typeof typeSpec.defined.name === 'string') return typeSpec.defined.name
  throw new Error(`Malformed defined IDL type: ${JSON.stringify(typeSpec)}`)
}

function fixedTypeSize(typeSpec, typeMap) {
  if (typeof typeSpec === 'string') {
    switch (typeSpec) {
      case 'bool':
      case 'u8':
        return 1
      case 'u16':
        return 2
      case 'u32':
        return 4
      case 'u64':
      case 'i64':
        return 8
      case 'pubkey':
      case 'publicKey':
        return 32
      default:
        throw new Error(`Unsupported fixed-size IDL primitive: ${typeSpec}`)
    }
  }
  if (typeSpec && typeof typeSpec === 'object') {
    if (Array.isArray(typeSpec.array)) {
      const [elemType, len] = typeSpec.array
      return fixedTypeSize(elemType, typeMap) * toUnsignedSafeInt(len, 0xffff, 'array length')
    }
    if ('defined' in typeSpec) {
      const name = resolveDefinedName(typeSpec)
      const def = typeMap.get(name)
      if (!def) throw new Error(`Unknown IDL defined type: ${name}`)
      if (def.kind === 'struct') {
        let total = 0
        for (const field of def.fields ?? []) {
          total += fixedTypeSize(field.type, typeMap)
        }
        return total
      }
      if (def.kind === 'enum') {
        for (const variant of def.variants ?? []) {
          if (variant.fields && variant.fields.length > 0) {
            throw new Error(`Variable-size enum ${name} has no fixed account size`)
          }
        }
        return 1
      }
      throw new Error(`Unsupported IDL type kind "${def.kind}" for ${name}`)
    }
  }
  throw new Error(`Type has no fixed Borsh size: ${JSON.stringify(typeSpec)}`)
}

function encodedTypeSize(typeSpec, value, typeMap, label) {
  if (typeof typeSpec === 'string') {
    return fixedTypeSize(typeSpec, typeMap)
  }
  if (typeSpec && typeof typeSpec === 'object') {
    if ('option' in typeSpec) {
      if (value === null || value === undefined) return 1
      return 1 + encodedTypeSize(typeSpec.option, value, typeMap, label)
    }
    if (Array.isArray(typeSpec.array)) {
      const [elemType, len] = typeSpec.array
      const expectedLen = toUnsignedSafeInt(len, 0xffff, `${label} length`)
      if (!Array.isArray(value) || value.length !== expectedLen) {
        throw new TypeError(`${label} must be an array of length ${expectedLen}`)
      }
      let total = 0
      for (let i = 0; i < expectedLen; i++) {
        total += encodedTypeSize(elemType, value[i], typeMap, `${label}[${i}]`)
      }
      return total
    }
    if ('defined' in typeSpec) {
      const name = resolveDefinedName(typeSpec)
      const def = typeMap.get(name)
      if (!def) throw new Error(`Unknown IDL defined type: ${name}`)
      if (def.kind === 'struct') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new TypeError(`${label} must be an object for struct ${name}`)
        }
        let total = 0
        for (const field of def.fields ?? []) {
          const camel = toCamelCase(field.name)
          const fieldVal = Object.hasOwn(value, camel)
            ? value[camel]
            : Object.hasOwn(value, field.name)
              ? value[field.name]
              : undefined
          if (fieldVal === undefined) {
            throw new TypeError(`Missing required field "${camel}" in ${label}`)
          }
          total += encodedTypeSize(field.type, fieldVal, typeMap, `${label}.${camel}`)
        }
        return total
      }
      if (def.kind === 'enum') {
        resolveUnitEnumIndex(def, name, value, label)
        return 1
      }
      throw new Error(`Unsupported IDL type kind "${def.kind}" for ${name}`)
    }
  }
  throw new Error(`Unsupported IDL type for ${label}: ${JSON.stringify(typeSpec)}`)
}

function resolveUnitEnumIndex(def, typeName, value, label) {
  const variants = def.variants ?? []
  let variantName = null
  if (typeof value === 'string') {
    variantName = value
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value)
    if (keys.length === 1) {
      variantName = keys[0]
    }
  }
  if (variantName !== null) {
    const idx = variants.findIndex(
      (v) => v.name === variantName || lowerFirst(v.name) === variantName
    )
    if (idx >= 0) {
      const variant = variants[idx]
      if (variant.fields && variant.fields.length > 0) {
        throw new Error(`Non-unit enum variant ${typeName}.${variant.name} is not supported`)
      }
      return idx
    }
  }
  throw new Error(`Invalid ${typeName} variant for ${label}`)
}

function encodeValue(typeSpec, value, view, bytes, offset, typeMap, label) {
  if (typeof typeSpec === 'string') {
    switch (typeSpec) {
      case 'bool': {
        if (typeof value !== 'boolean') {
          throw new TypeError(`${label} must be a boolean`)
        }
        bytes[offset] = value ? 1 : 0
        return offset + 1
      }
      case 'u8': {
        bytes[offset] = toUnsignedSafeInt(value, 0xff, label)
        return offset + 1
      }
      case 'u16': {
        view.setUint16(offset, toUnsignedSafeInt(value, 0xffff, label), true)
        return offset + 2
      }
      case 'u32': {
        view.setUint32(offset, toUnsignedSafeInt(value, 0xffffffff, label), true)
        return offset + 4
      }
      case 'u64': {
        view.setBigUint64(offset, toUnsignedBigInt(value, U64_MAX, label), true)
        return offset + 8
      }
      case 'i64': {
        view.setBigInt64(offset, toSignedI64BigInt(value, label), true)
        return offset + 8
      }
      case 'pubkey':
      case 'publicKey': {
        const pk = coercePublicKey(value, label)
        bytes.set(pk.toBytes(), offset)
        return offset + 32
      }
      default:
        throw new Error(`Unsupported IDL primitive "${typeSpec}" for ${label}`)
    }
  }
  if (typeSpec && typeof typeSpec === 'object') {
    if ('option' in typeSpec) {
      if (value === null || value === undefined) {
        bytes[offset] = 0
        return offset + 1
      }
      bytes[offset] = 1
      return encodeValue(typeSpec.option, value, view, bytes, offset + 1, typeMap, label)
    }
    if (Array.isArray(typeSpec.array)) {
      const [elemType, len] = typeSpec.array
      const expectedLen = toUnsignedSafeInt(len, 0xffff, `${label} length`)
      if (!Array.isArray(value) || value.length !== expectedLen) {
        throw new TypeError(`${label} must be an array of length ${expectedLen}`)
      }
      let cursor = offset
      for (let i = 0; i < expectedLen; i++) {
        cursor = encodeValue(elemType, value[i], view, bytes, cursor, typeMap, `${label}[${i}]`)
      }
      return cursor
    }
    if ('defined' in typeSpec) {
      const name = resolveDefinedName(typeSpec)
      const def = typeMap.get(name)
      if (!def) throw new Error(`Unknown IDL defined type: ${name}`)
      if (def.kind === 'struct') {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new TypeError(`${label} must be an object for struct ${name}`)
        }
        let cursor = offset
        for (const field of def.fields ?? []) {
          const camel = toCamelCase(field.name)
          const fieldVal = Object.hasOwn(value, camel)
            ? value[camel]
            : Object.hasOwn(value, field.name)
              ? value[field.name]
              : undefined
          if (fieldVal === undefined) {
            throw new TypeError(`Missing required field "${camel}" in ${label}`)
          }
          cursor = encodeValue(field.type, fieldVal, view, bytes, cursor, typeMap, `${label}.${camel}`)
        }
        return cursor
      }
      if (def.kind === 'enum') {
        bytes[offset] = resolveUnitEnumIndex(def, name, value, label)
        return offset + 1
      }
      throw new Error(`Unsupported IDL type kind "${def.kind}" for ${name}`)
    }
  }
  throw new Error(`Unsupported IDL type for ${label}: ${JSON.stringify(typeSpec)}`)
}

function decodeValue(typeSpec, view, bytes, state, typeMap, label) {
  const requireBytes = (count) => {
    if (state.offset + count > bytes.byteLength) {
      throw new RangeError(
        `Truncated Borsh data reading ${label}: need ${count} bytes at offset ${state.offset}, total ${bytes.byteLength}`
      )
    }
  }

  if (typeof typeSpec === 'string') {
    switch (typeSpec) {
      case 'bool': {
        requireBytes(1)
        const b = bytes[state.offset++]
        if (b !== 0 && b !== 1) {
          throw new RangeError(`Invalid boolean byte ${b} for ${label}; expected 0 or 1`)
        }
        return b === 1
      }
      case 'u8': {
        requireBytes(1)
        return bytes[state.offset++]
      }
      case 'u16': {
        requireBytes(2)
        const val = view.getUint16(state.offset, true)
        state.offset += 2
        return val
      }
      case 'u32': {
        requireBytes(4)
        const val = view.getUint32(state.offset, true)
        state.offset += 4
        return val
      }
      case 'u64': {
        requireBytes(8)
        const val = view.getBigUint64(state.offset, true)
        state.offset += 8
        return val
      }
      case 'i64': {
        requireBytes(8)
        const val = view.getBigInt64(state.offset, true)
        state.offset += 8
        return val
      }
      case 'pubkey':
      case 'publicKey': {
        requireBytes(32)
        const slice = bytes.subarray(state.offset, state.offset + 32)
        state.offset += 32
        return new PublicKey(slice)
      }
      default:
        throw new Error(`Unsupported IDL primitive "${typeSpec}" for ${label}`)
    }
  }
  if (typeSpec && typeof typeSpec === 'object') {
    if ('option' in typeSpec) {
      requireBytes(1)
      const tag = bytes[state.offset++]
      if (tag === 0) return null
      if (tag === 1) return decodeValue(typeSpec.option, view, bytes, state, typeMap, label)
      throw new RangeError(`Invalid option tag ${tag} for ${label}; expected 0 or 1`)
    }
    if (Array.isArray(typeSpec.array)) {
      const [elemType, len] = typeSpec.array
      const expectedLen = toUnsignedSafeInt(len, 0xffff, `${label} length`)
      const out = new Array(expectedLen)
      for (let i = 0; i < expectedLen; i++) {
        out[i] = decodeValue(elemType, view, bytes, state, typeMap, `${label}[${i}]`)
      }
      return out
    }
    if ('defined' in typeSpec) {
      const name = resolveDefinedName(typeSpec)
      const def = typeMap.get(name)
      if (!def) throw new Error(`Unknown IDL defined type: ${name}`)
      if (def.kind === 'struct') {
        const obj = {}
        for (const field of def.fields ?? []) {
          const camel = toCamelCase(field.name)
          obj[camel] = decodeValue(field.type, view, bytes, state, typeMap, `${label}.${camel}`)
        }
        return obj
      }
      if (def.kind === 'enum') {
        requireBytes(1)
        const tag = bytes[state.offset++]
        const variants = def.variants ?? []
        if (tag >= variants.length) {
          throw new RangeError(`Invalid ${name} enum discriminant ${tag} for ${label}`)
        }
        const variant = variants[tag]
        if (variant.fields && variant.fields.length > 0) {
          throw new Error(`Non-unit enum variant ${name}.${variant.name} is not supported`)
        }
        return { [lowerFirst(variant.name)]: {} }
      }
      throw new Error(`Unsupported IDL type kind "${def.kind}" for ${name}`)
    }
  }
  throw new Error(`Unsupported IDL type for ${label}: ${JSON.stringify(typeSpec)}`)
}

function tryDeriveConstPda(pdaSpec, programPublicKey) {
  if (!pdaSpec || !Array.isArray(pdaSpec.seeds) || pdaSpec.seeds.length === 0) {
    return null
  }
  const seeds = []
  for (const seed of pdaSpec.seeds) {
    if (seed?.kind !== 'const' || !Array.isArray(seed.value)) {
      return null
    }
    seeds.push(Uint8Array.from(seed.value))
  }
  let pdaProgram = programPublicKey
  if (pdaSpec.program) {
    if (pdaSpec.program.kind !== 'const' || !Array.isArray(pdaSpec.program.value)) {
      return null
    }
    pdaProgram = new PublicKey(Uint8Array.from(pdaSpec.program.value))
  }
  return PublicKey.findProgramAddressSync(seeds, pdaProgram)[0]
}

/**
 * Pure Uint8Array/DataView Anchor-IDL Borsh coder for accounts and instructions.
 * Zero `@coral-xyz/anchor` and zero npm `buffer` dependency.
 */
export function createIdlCoder(idl) {
  if (!idl || typeof idl !== 'object') {
    throw new TypeError('IDL must be an object')
  }
  const typeMap = buildTypeMap(idl)

  const accountSpecs = new Map()
  for (const acc of idl.accounts ?? []) {
    if (!acc?.name) continue
    const discriminator = validateDiscriminator(acc.discriminator, `account ${acc.name}`)
    const typeSpec = { defined: { name: acc.name } }
    const byteSize = 8 + fixedTypeSize(typeSpec, typeMap)
    const spec = { name: acc.name, camelName: lowerFirst(acc.name), discriminator, typeSpec, byteSize }
    accountSpecs.set(acc.name, spec)
    accountSpecs.set(spec.camelName, spec)
  }

  const resolveAccountSpec = (name) => {
    const spec = accountSpecs.get(name)
    if (!spec) {
      throw new Error(`Unknown IDL account "${name}"`)
    }
    return spec
  }

  const accounts = {
    size(accountName) {
      return resolveAccountSpec(accountName).byteSize
    },

    decode(accountName, data) {
      if (!(data instanceof Uint8Array)) {
        throw new TypeError('Expected Uint8Array account data')
      }
      const spec = resolveAccountSpec(accountName)
      if (data.byteLength < 8) {
        throw new Error(`Invalid account discriminator for ${spec.name}: data too short`)
      }
      for (let i = 0; i < 8; i++) {
        if (data[i] !== spec.discriminator[i]) {
          throw new Error(`Invalid account discriminator for ${spec.name}`)
        }
      }
      if (data.byteLength < spec.byteSize) {
        throw new RangeError(
          `${spec.name} account requires at least ${spec.byteSize} bytes, got ${data.byteLength}`
        )
      }
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
      const state = { offset: 8 }
      return decodeValue(spec.typeSpec, view, data, state, typeMap, spec.name)
    },

    async encode(accountName, value) {
      const spec = resolveAccountSpec(accountName)
      const out = new Uint8Array(spec.byteSize)
      out.set(spec.discriminator, 0)
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
      const end = encodeValue(spec.typeSpec, value, view, out, 8, typeMap, spec.name)
      if (end !== spec.byteSize) {
        throw new Error(`Internal codec error encoding ${spec.name}: expected ${spec.byteSize} bytes, wrote ${end}`)
      }
      return toBytesOutput(out)
    },
  }

  const instructionSpecs = new Map()
  for (const ix of idl.instructions ?? []) {
    if (!ix?.name) continue
    const discriminator = validateDiscriminator(ix.discriminator, `instruction ${ix.name}`)
    const spec = {
      name: ix.name,
      camelName: toCamelCase(ix.name),
      discriminator,
      args: ix.args ?? [],
      accounts: ix.accounts ?? [],
    }
    instructionSpecs.set(ix.name, spec)
    instructionSpecs.set(spec.camelName, spec)
  }

  const instruction = {
    encode(ixName, args) {
      const spec = instructionSpecs.get(ixName)
      if (!spec) {
        throw new Error(`Unknown IDL instruction "${ixName}"`)
      }
      let argValues
      if (Array.isArray(args)) {
        argValues = args
      } else {
        if (!isPlainObject(args)) {
          throw new TypeError(
            `Instruction "${spec.name}" arguments must be an array or plain object`
          )
        }
        const allowedKeys = new Set()
        for (const arg of spec.args) {
          allowedKeys.add(toCamelCase(arg.name))
          allowedKeys.add(arg.name)
        }
        for (const key of Object.keys(args)) {
          if (!allowedKeys.has(key)) {
            throw new Error(`Unknown argument "${key}" for instruction "${spec.name}"`)
          }
        }
        argValues = spec.args.map((arg) => {
          const camel = toCamelCase(arg.name)
          const hasCamel = Object.hasOwn(args, camel)
          const hasSnake = Object.hasOwn(args, arg.name)
          if (!hasCamel && !hasSnake) {
            throw new TypeError(
              `Missing required argument "${camel}" for instruction "${spec.name}"`
            )
          }
          const value = hasCamel ? args[camel] : args[arg.name]
          if (value === undefined) {
            throw new TypeError(
              `Argument "${camel}" for instruction "${spec.name}" cannot be undefined; pass null for Option::None`
            )
          }
          return value
        })
      }
      if (argValues.length !== spec.args.length) {
        throw new Error(
          `Instruction "${spec.name}" expects ${spec.args.length} argument(s), got ${argValues.length}`
        )
      }
      let totalSize = 8
      for (let i = 0; i < spec.args.length; i++) {
        const arg = spec.args[i]
        totalSize += encodedTypeSize(arg.type, argValues[i], typeMap, `${spec.name}.${arg.name}`)
      }
      const out = new Uint8Array(totalSize)
      out.set(spec.discriminator, 0)
      const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
      let offset = 8
      for (let i = 0; i < spec.args.length; i++) {
        const arg = spec.args[i]
        offset = encodeValue(
          arg.type,
          argValues[i],
          view,
          out,
          offset,
          typeMap,
          `${spec.name}.${arg.name}`
        )
      }
      return toBytesOutput(out)
    },
  }

  return { accounts, instruction, _instructionSpecs: instructionSpecs }
}

/**
 * Lightweight Anchor-compatible IDL Program interface backed by pure Uint8Array/DataView Borsh codecs.
 */
export function createIdlProgram(idl, programPublicKey, provider) {
  const programId = coercePublicKey(programPublicKey, 'programId')
  const coder = createIdlCoder(idl)

  const methods = {}
  for (const ix of idl.instructions ?? []) {
    if (!ix?.name) continue
    const camelName = toCamelCase(ix.name)
    methods[camelName] = (...args) => {
      const buildInstruction = async (accountMap = {}, { strict = false } = {}) => {
        if (!accountMap || typeof accountMap !== 'object' || Array.isArray(accountMap)) {
          throw new TypeError(`accounts for "${camelName}" must be an object`)
        }
        const ixAccounts = ix.accounts ?? []
        if (strict) {
          const allowedAccountKeys = new Set()
          for (const acc of ixAccounts) {
            allowedAccountKeys.add(toCamelCase(acc.name))
            allowedAccountKeys.add(acc.name)
          }
          for (const key of Object.keys(accountMap)) {
            if (!allowedAccountKeys.has(key)) {
              throw new Error(`Unknown account \`${key}\` for instruction "${camelName}"`)
            }
          }
        }
        const data = coder.instruction.encode(ix.name, args)
        const keys = ixAccounts.map((acc) => {
          const accCamel = toCamelCase(acc.name)
          const hasCamel = Object.hasOwn(accountMap, accCamel)
          const hasSnake = Object.hasOwn(accountMap, acc.name)
          const raw = hasCamel
            ? accountMap[accCamel]
            : hasSnake
              ? accountMap[acc.name]
              : undefined
          const isSigner = Boolean(acc.signer)
          const isWritable = Boolean(acc.writable)

          if (raw === undefined || raw === null) {
            if (strict) {
              if (raw === null && acc.optional) {
                return { pubkey: programId, isSigner: false, isWritable: false }
              }
              if (raw === undefined) {
                throw new Error(`Account \`${accCamel}\` not provided`)
              }
              throw new Error(`Account \`${accCamel}\` cannot be null`)
            }
            if (acc.address) {
              return { pubkey: new PublicKey(acc.address), isSigner, isWritable }
            }
            if (acc.optional) {
              return { pubkey: programId, isSigner: false, isWritable: false }
            }
            const derived = tryDeriveConstPda(acc.pda, programId)
            if (derived) {
              return { pubkey: derived, isSigner, isWritable }
            }
            throw new Error(`Account \`${accCamel}\` not provided`)
          }

          return {
            pubkey: coercePublicKey(raw, accCamel),
            isSigner,
            isWritable,
          }
        })
        return new TransactionInstruction({ programId, keys, data })
      }

      return {
        accounts(accountMap) {
          return {
            instruction: () => buildInstruction(accountMap),
          }
        },
        accountsStrict(accountMap) {
          return {
            instruction: () => buildInstruction(accountMap, { strict: true }),
          }
        },
        instruction: () => buildInstruction({}),
      }
    }
  }

  const account = {}
  for (const acc of idl.accounts ?? []) {
    if (!acc?.name) continue
    const camelName = lowerFirst(acc.name)
    account[camelName] = {
      async fetch(address) {
        const key = coercePublicKey(address, `${camelName}Address`)
        const connection = provider?.connection
        if (!connection || typeof connection.getAccountInfo !== 'function') {
          throw new Error('Provider connection is not available')
        }
        const info = await connection.getAccountInfo(key)
        if (!info || !info.data) {
          throw new Error(`Account does not exist or has no data ${key.toBase58()}`)
        }
        if (!info.owner || !info.owner.equals(programId)) {
          throw new Error(`Invalid ${acc.name} account owner`)
        }
        return coder.accounts.decode(acc.name, info.data)
      },
    }
  }

  return {
    programId,
    idl,
    provider,
    coder: {
      accounts: coder.accounts,
      instruction: coder.instruction,
    },
    methods,
    account,
  }
}

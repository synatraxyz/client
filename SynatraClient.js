import { PUBLIC_IDLS } from './src/idls-public.js'
import {
  JUPITER_V6_ALLOWED_PROGRAMS,
  POOL_LIFECYCLES,
  RATE_SCALE,
  SOLANA_TOKEN_ADDRESS,
  SYNATRA_API_URL,
  SYNATRA_PROGRAM_ADDRESS,
  SynatraCore,
  decodePoolLifecycleByte,
  getAta,
  getClaimRecordPda,
  getClaimRecordV2Pda,
  getGlobalPda,
  getPda,
  getPoolPda,
  previewStake,
  previewUnstake,
  toExactU64,
} from './src/core.js'

export { resolveIdl } from './src/resolve-idl.js'
export {
  JUPITER_V6_ALLOWED_PROGRAMS,
  POOL_LIFECYCLES,
  RATE_SCALE,
  SOLANA_TOKEN_ADDRESS,
  SYNATRA_API_URL,
  SYNATRA_PROGRAM_ADDRESS,
  decodePoolLifecycleByte,
  getAta,
  getClaimRecordPda,
  getClaimRecordV2Pda,
  getGlobalPda,
  getPda,
  getPoolPda,
  previewStake,
  previewUnstake,
  toExactU64,
}

/**
 * Public customer-facing Synatra staking client (reduced public IDL, zero admin mutators).
 */
export class SynatraClient extends SynatraCore {
  /**
   * @param {string} rpcUrl
   * @param {import('@solana/web3.js').Keypair|null} [userKeypair=null]
   * @param {string} [synatraApiUrl=SYNATRA_API_URL]
   * @param {number} [priorityFeeMicroLamports=0]
   * @param {boolean} [enableLogging=false]
   * @param {Object|string} [options={}]
   */
  constructor(
    rpcUrl,
    userKeypair = null,
    synatraApiUrl = SYNATRA_API_URL,
    priorityFeeMicroLamports = 0,
    enableLogging = false,
    options = {}
  ) {
    const normalized = typeof options === 'string' ? { programAddress: options } : options || {}
    super(rpcUrl, userKeypair, synatraApiUrl, priorityFeeMicroLamports, enableLogging, {
      ...normalized,
      surface: 'public',
      idlMap: PUBLIC_IDLS,
    })
  }
}

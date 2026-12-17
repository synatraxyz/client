import { PUBLIC_IDLS } from './idls-public.js'
import { ADMIN_IDLS } from './idls-admin.js'
import { SYNATRA_PROGRAM_ADDRESS, asPublicKey } from './core.js'

const IDL_MATRIX = {
  deployed: {
    public: PUBLIC_IDLS.deployed,
    admin: ADMIN_IDLS.deployed,
  },
  latest: {
    public: PUBLIC_IDLS.latest,
    admin: ADMIN_IDLS.latest,
  },
}

/**
 * Resolve a cluster-agnostic IDL artifact for a target release and client surface.
 * @param {Object} [opts]
 * @param {'deployed'|'latest'} [opts.target='deployed']
 * @param {'public'|'admin'} [opts.surface='public']
 * @param {string|import('@solana/web3.js').PublicKey} [opts.programAddress=SYNATRA_PROGRAM_ADDRESS]
 * @returns {Object}
 */
export function resolveIdl({
  target = 'deployed',
  surface = 'public',
  programAddress = SYNATRA_PROGRAM_ADDRESS,
} = {}) {
  const group = Object.hasOwn(IDL_MATRIX, target) ? IDL_MATRIX[target] : null
  if (!group) {
    throw new Error(`Invalid IDL target "${target}". Expected "deployed" or "latest".`)
  }
  const base = Object.hasOwn(group, surface) ? group[surface] : null
  if (!base) {
    throw new Error(`Invalid IDL surface "${surface}". Expected "public" or "admin".`)
  }
  const address = asPublicKey(programAddress, 'programAddress').toBase58()
  return { ...structuredClone(base), address }
}

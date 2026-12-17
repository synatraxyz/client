import deployedFullIdl from '../idl/deployed.json' with { type: 'json' }
import latestFullIdl from '../idl/latest.json' with { type: 'json' }

export const ADMIN_IDLS = {
  deployed: deployedFullIdl,
  latest: latestFullIdl,
}

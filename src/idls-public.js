import deployedPublicIdl from '../idl/deployed-public.json' with { type: 'json' }
import latestPublicIdl from '../idl/latest-public.json' with { type: 'json' }

export const PUBLIC_IDLS = {
  deployed: deployedPublicIdl,
  latest: latestPublicIdl,
}

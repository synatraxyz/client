// The five offset-based /transactions routes cap the page size at one million.
const MAX_LIMIT = 1_000_000

function count(value, label) {
  const n = typeof value === 'string' ? Number(value) : value
  if (!Number.isSafeInteger(n) || n < 0 || Object.is(n, -0) || (typeof value === 'string' && String(n) !== value)) {
    throw new RangeError(`Invalid ${label}`)
  }
  return n
}

function transactionKey(row) {
  if (typeof row?.signature !== 'string' || !row.signature.trim()) {
    throw new TypeError('Invalid transaction signature')
  }
  return `${row.signature}:${count(row.index, 'transaction index')}`
}

/** Read only as far as the caller requests. A full page without a total needs a further probe. */
export async function* transactionPages(fetchPage, { limit, maxPages, offset = 0, signal }) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new RangeError(`limit must be an integer from 1 to ${MAX_LIMIT}`)
  }
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new RangeError('Invalid maxPages')
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('Invalid offset')

  const boundaries = new Set()
  let totalCount
  for (let page = 0; ; page++) {
    signal?.throwIfAborted()
    if (page === maxPages) throw new RangeError('Transaction pagination exceeded maxPages')
    const rows = await fetchPage({ limit, offset }, {
      signal,
      onResponse({ headers }) {
        const header = headers?.get('x-total-count')
        if (header == null) return
        const total = count(header, 'X-Total-Count')
        if (totalCount !== undefined && total !== totalCount) {
          throw new Error('Transaction count changed during paging')
        }
        totalCount = total
      },
    })
    signal?.throwIfAborted()
    if (!Array.isArray(rows) || rows.length > limit) throw new Error('Invalid transaction page')
    if (totalCount !== undefined) {
      // Only a caller-supplied starting offset can already be past the end.
      const remaining = totalCount - offset
      if ((page > 0 && remaining < 0) || rows.length !== Math.min(limit, Math.max(0, remaining))) {
        throw new Error('Incomplete transaction page')
      }
    }
    if (!rows.length) return
    // Catch repeated pages and overlapping offsets without retaining the entire history.
    let previous
    for (const row of rows) {
      const key = transactionKey(row)
      if (key === previous || boundaries.has(key)) throw new Error('Repeated transaction page')
      if (previous === undefined) boundaries.add(key)
      previous = key
    }
    boundaries.add(previous)
    const next = count(offset + rows.length, 'next transaction offset')
    const done = next === totalCount || rows.length < limit
    yield totalCount === undefined ? { rows, offset } : { rows, offset, totalCount }
    if (done) return
    offset = next
  }
}

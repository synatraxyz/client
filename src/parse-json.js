const MAX_SAFE = String(Number.MAX_SAFE_INTEGER)
const digit = c => c >= '0' && c <= '9'

/**
 * Keep out-of-range integer literals as decimal strings before JSON.parse can round them.
 * The same scan works on engines without a reviver's context.source.
 * @param {string} text
 * @returns {unknown}
 */
export function parseExactJson(text) {
  if (typeof text !== 'string') throw new TypeError('Expected JSON text')
  if (!/\d{16}/.test(text)) return JSON.parse(text)

  const parts = []
  let copied = 0
  for (let i = 0; i < text.length;) {
    const start = i
    const c = text[i++]
    if (c === '"') {
      while (i < text.length) {
        const next = text[i++]
        if (next === '"') break
        if (next === '\\') i++
      }
      continue
    }
    if (c !== '-' && !digit(c)) continue
    const digits = c === '-' ? i : start
    while (i < text.length && digit(text[i])) i++
    // Keep fractions and scientific notation entirely in the native number path.
    if (text[i] === '.' || text[i] === 'e' || text[i] === 'E') {
      while (i < text.length && /[\d.eE+-]/.test(text[i])) i++
      continue
    }
    const length = i - digits
    if (length < MAX_SAFE.length || (length === MAX_SAFE.length && text.slice(digits, i) <= MAX_SAFE)) continue
    // Quoting a leading zero or an unquoted object key would repair invalid JSON.
    if (text[digits] === '0') continue
    let next = i
    while (next < text.length && /[ \n\r\t]/.test(text[next])) next++
    if (text[next] === ':') continue
    parts.push(text.slice(copied, start), '"', text.slice(start, i), '"')
    copied = i
  }
  if (!parts.length) return JSON.parse(text)
  parts.push(text.slice(copied))
  return JSON.parse(parts.join(''))
}

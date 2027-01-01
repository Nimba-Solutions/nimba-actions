export const sensitiveIdentifier = value => /(?:gh[pousr]_|github_pat_|^AKIA|(?:AKIA|ASIA)[a-z0-9]{16}|00D\w{12}|5Aep\w+)/i.test(value)

// PR tables may include identifiers, never arbitrary source text.
export function identifierChange(file, before, after) {
  if (!/^[A-Za-z]\w{0,79}\.cls$/.test(file)) return
  for (const match of before.matchAll(/\b[A-Za-z]\w{0,79}\b/g)) {
    const offset = match.index
    const suffix = before.slice(offset + match[0].length)
    if (!after.startsWith(before.slice(0, offset)) || !after.endsWith(suffix)) continue
    const next = after.slice(offset, after.length - suffix.length)
    if (!/^[A-Za-z]\w{0,79}$/.test(next) || next === match[0]) continue
    if ([file, match[0], next].some(sensitiveIdentifier)) return
    return { file, from: match[0], to: next }
  }
}

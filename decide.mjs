// Pure decision logic over `orca account list --json`: no I/O, so tests feed it synthetic results.

// Orca lists the parked system login under this id, but `orca account select` takes `system`.
const SYSTEM_INACTIVE_ID = 'claude-system-default'
const WINDOWS = ['session', 'weekly']

// Highest share used across the 5-hour and weekly windows, or null without a usable reading.
// A window past its reset counts as empty: a parked account's reading can be hours old.
export function peakPercent(limits, now) {
  if (!limits || limits.status !== 'ok') return null
  let peak = null
  for (const name of WINDOWS) {
    const window = limits[name]
    if (!window || typeof window.usedPercent !== 'number') continue
    const used = typeof window.resetsAt === 'number' && window.resetsAt <= now ? 0 : window.usedPercent
    peak = Math.max(peak ?? 0, used)
  }
  return peak
}

// The extra usage an account can spend past its limits, or null: many plans have none, or have it off.
export function extraOf(limits) {
  const extra = limits?.status === 'ok' ? limits.extraUsage : null
  if (!extra || extra.enabled !== true || typeof extra.spent !== 'number') return null
  return {
    spent: extra.spent,
    limit: typeof extra.spendLimit === 'number' ? extra.spendLimit : null,
    currency: extra.currencyCode || null,
  }
}

export function activeAccountId(claude) {
  return claude?.activeAccountIdsByRuntime?.host ?? claude?.activeAccountId ?? 'system'
}

function labelOf(claude, id, systemLabel) {
  if (id === 'system') return systemLabel || 'System default'
  const accounts = claude?.accounts ?? []
  const account = accounts.find((a) => a.id === id)
  if (!account) return id
  if (account.displayName) return account.displayName
  const org = account.organizationName
  // Two seats in one organization would read the same: name them by email instead, its local part
  // when that alone tells them apart.
  if (org && !accounts.some((a) => a.id !== id && a.organizationName === org)) return org
  const email = account.email
  if (!email) return org || id
  const local = email.split('@')[0]
  const localShared = accounts.some((a) => a.id !== id && a.email && a.email.split('@')[0] === local)
  return localShared ? email : local
}

// The "Switch only between" setting as lower-case entries: emails, or `system` for the System default.
export function parsePool(text) {
  return String(text ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
}

// An empty pool means every account. Entries that match no account are ignored.
export function inPool(claude, id, pool) {
  if (!pool?.length) return true
  if (id === 'system') {
    const email = claude?.systemDefaultEmail?.toLowerCase()
    return pool.includes('system') || (!!email && pool.includes(email))
  }
  const email = claude?.accounts?.find((a) => a.id === id)?.email?.toLowerCase()
  return !!email && pool.includes(email)
}

function isWsl(claude, id) {
  return claude?.accounts?.find((a) => a.id === id)?.managedAuthRuntime === 'wsl'
}

// action: 'stay' (under the threshold), 'switch' (to `to`), 'exhausted' (no other account in the
// pool has room), 'wait' (Orca has no reading of the active account yet) or 'unmanaged' (the active
// account is outside the pool: the user picked it, so the plugin never switches away from it).
// `pool` is parsePool's output; empty means every account.
export function decide(result, { threshold, now, systemLabel, pool = [] }) {
  const claude = result?.claude
  const limits = result?.rateLimits
  const activeId = activeAccountId(claude)
  const reading = limits?.claude
  // Right after a switch Orca can still hold the previous account's reading: only trust one it
  // took with the active account's credentials, or the plugin would bounce straight back.
  const expected = activeId === 'system' ? 'system' : `profile:${activeId}`
  const trusted = reading?.usageMetadata?.authProvenance === expected
  const activeUsed = trusted ? peakPercent(reading, now) : null

  const others = (limits?.inactiveClaudeAccounts ?? [])
    .map((entry) => (entry.accountId === SYSTEM_INACTIVE_ID ? { ...entry, accountId: 'system' } : entry))
    .filter((entry) => entry.accountId !== activeId && !isWsl(claude, entry.accountId))
    .map((entry) => ({
      id: entry.accountId,
      label: labelOf(claude, entry.accountId, systemLabel),
      used: peakPercent(entry.rateLimits, now),
      extra: extraOf(entry.rateLimits),
      inPool: inPool(claude, entry.accountId, pool),
    }))

  const active = {
    id: activeId,
    label: labelOf(claude, activeId, systemLabel),
    used: activeUsed,
    extra: trusted ? extraOf(reading) : null,
    inPool: inPool(claude, activeId, pool),
  }
  const base = { threshold, active, others, pooled: pool.length > 0 }
  if (!active.inPool) return { ...base, action: 'unmanaged' }
  if (activeUsed === null) return { ...base, action: 'wait' }
  if (activeUsed < threshold) return { ...base, action: 'stay' }
  const to = others
    .filter((o) => o.inPool && o.used !== null && o.used < threshold)
    .sort((a, b) => a.used - b.used)[0]
  return to ? { ...base, action: 'switch', to } : { ...base, action: 'exhausted' }
}

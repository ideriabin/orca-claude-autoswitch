import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { decide, parsePool } from './decide.mjs'
import * as worker from './main.mjs'
import { resolveOrcaBin } from './main.mjs'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000

// Synthetic `orca account list --json` result: the system login and one managed account.
// `activeExtra`/`otherExtra` are Orca's `extraUsage`; left out, the account has none (Orca sends null).
const extra = (spent, spendLimit = 750, enabled = true) => ({ unit: 'currency', currencyCode: 'EUR', enabled, spent, spendLimit })

function listResult({ active = 'system', activeUsed = 50, activeWeekly = 10, otherUsed = 20, otherStatus = 'ok', sessionResetsAt = NOW + HOUR, provenance, activeExtra = null, otherExtra = null } = {}) {
  const otherId = active === 'system' ? 'acct-b' : 'claude-system-default'
  return {
    claude: {
      accounts: [{ id: 'acct-b', organizationName: 'Org B', email: 'someone@example.com' }],
      activeAccountId: active === 'system' ? null : active,
      activeAccountIdsByRuntime: { host: active === 'system' ? null : active, wsl: {} },
    },
    rateLimits: {
      claude: {
        status: 'ok',
        session: { usedPercent: activeUsed, resetsAt: sessionResetsAt },
        weekly: { usedPercent: activeWeekly, resetsAt: NOW + 48 * HOUR },
        usageMetadata: { authProvenance: provenance ?? (active === 'system' ? 'system' : `profile:${active}`) },
        extraUsage: activeExtra,
      },
      inactiveClaudeAccounts: [
        {
          accountId: otherId,
          rateLimits: {
            status: otherStatus,
            session: { usedPercent: otherUsed, resetsAt: NOW + 2 * HOUR },
            weekly: { usedPercent: 5, resetsAt: NOW + 72 * HOUR },
            extraUsage: otherExtra,
          },
        },
      ],
    },
  }
}

const opts = { threshold: 90, now: NOW }

test('stays while the active account is under the threshold', () => {
  assert.equal(decide(listResult({ activeUsed: 89 }), opts).action, 'stay')
})

test('switches to the other account when the 5-hour window crosses the threshold', () => {
  const d = decide(listResult({ activeUsed: 91 }), opts)
  assert.equal(d.action, 'switch')
  assert.deepEqual(d.to, { id: 'acct-b', label: 'Org B', used: 20, extra: null, inPool: true })
})

test('the weekly window counts too', () => {
  assert.equal(decide(listResult({ activeUsed: 10, activeWeekly: 95 }), opts).action, 'switch')
})

test('the parked system login is selected as `system`', () => {
  const d = decide(listResult({ active: 'acct-b', activeUsed: 95 }), opts)
  assert.equal(d.active.label, 'Org B')
  assert.equal(d.to.id, 'system')
  assert.equal(d.to.label, 'System default')
  assert.equal(decide(listResult({ active: 'acct-b', activeUsed: 95 }), { ...opts, systemLabel: 'Org A' }).to.label, 'Org A')
})

test('a window past its reset counts as empty', () => {
  assert.equal(decide(listResult({ activeUsed: 99, sessionResetsAt: NOW - 1 }), opts).action, 'stay')
})

test('waits when the reading belongs to another account (just after a switch)', () => {
  assert.equal(decide(listResult({ activeUsed: 99, provenance: 'profile:acct-b' }), opts).action, 'wait')
})

test('never switches to an account without a reading, nor to one over the threshold', () => {
  assert.equal(decide(listResult({ activeUsed: 95, otherStatus: 'error' }), opts).action, 'exhausted')
  assert.equal(decide(listResult({ activeUsed: 95, otherUsed: 92 }), opts).action, 'exhausted')
})

test('extra usage is read only when the account has it on', () => {
  assert.deepEqual(decide(listResult({ activeExtra: extra(228) }), opts).active.extra, { spent: 228, limit: 750, currency: 'EUR' })
  assert.equal(decide(listResult({ activeExtra: null }), opts).active.extra, null)
  assert.equal(decide(listResult({ activeExtra: extra(0, 750, false) }), opts).active.extra, null)
  assert.equal(decide(listResult({ activeExtra: extra(228, null) }), opts).active.extra.limit, null)
  assert.deepEqual(decide(listResult({ otherExtra: extra(10, 2500) }), opts).others[0].extra, { spent: 10, limit: 2500, currency: 'EUR' })
})

// Four accounts, like a real setup: the system login (sys@home.example) and three managed ones.
// `used` maps each id ('system', 'a', 'b', 'c') to its peak share; the active one is `active`.
function poolResult({ active = 'a', used = {} } = {}) {
  const pct = (id) => used[id] ?? 20
  const ids = ['system', 'a', 'b', 'c']
  return {
    claude: {
      accounts: [
        { id: 'a', organizationName: 'Work A', email: 'me@work.example' },
        { id: 'b', organizationName: 'Work B', email: 'me-cl@work.example' },
        { id: 'c', organizationName: 'Side', email: 'me@side.example' },
      ],
      activeAccountId: active === 'system' ? null : active,
      activeAccountIdsByRuntime: { host: active === 'system' ? null : active, wsl: {} },
      systemDefaultEmail: 'Sys@Home.example',
    },
    rateLimits: {
      claude: {
        status: 'ok',
        session: { usedPercent: pct(active), resetsAt: NOW + HOUR },
        weekly: { usedPercent: 0, resetsAt: NOW + 48 * HOUR },
        usageMetadata: { authProvenance: active === 'system' ? 'system' : `profile:${active}` },
      },
      inactiveClaudeAccounts: ids
        .filter((id) => id !== active)
        .map((id) => ({
          accountId: id === 'system' ? 'claude-system-default' : id,
          rateLimits: { status: 'ok', session: { usedPercent: pct(id), resetsAt: NOW + HOUR }, weekly: { usedPercent: 0, resetsAt: NOW + 48 * HOUR } },
        })),
    },
  }
}

const pooled = (text) => ({ ...opts, pool: parsePool(text) })

test('an empty pool keeps the old behaviour: the lowest of all accounts', () => {
  const result = poolResult({ used: { a: 95, b: 60, c: 10, system: 30 } })
  assert.deepEqual(parsePool(''), [])
  assert.deepEqual(parsePool(' , '), [])
  assert.equal(decide(result, opts).to.id, 'c')
  assert.equal(decide(result, pooled('')).to.id, 'c')
  assert.ok(decide(result, pooled('')).others.every((o) => o.inPool))
})

test('a pool only switches to accounts in it', () => {
  const d = decide(poolResult({ used: { a: 95, b: 60, c: 10, system: 5 } }), pooled('me@work.example,me-cl@work.example'))
  assert.equal(d.action, 'switch')
  assert.equal(d.to.id, 'b')
  assert.deepEqual(Object.fromEntries(d.others.map((o) => [o.id, o.inPool])), { system: false, b: true, c: false })
})

test('every pool account full is exhausted, even with room outside the pool', () => {
  const d = decide(poolResult({ used: { a: 95, b: 92, c: 10 } }), pooled('me@work.example, me-cl@work.example'))
  assert.equal(d.action, 'exhausted')
  assert.equal(d.pooled, true)
})

test('an active account outside the pool is never switched away from', () => {
  const d = decide(poolResult({ active: 'c', used: { c: 99, a: 10, b: 10 } }), pooled('me@work.example,me-cl@work.example'))
  assert.equal(d.action, 'unmanaged')
  assert.equal(d.active.inPool, false)
  assert.equal(d.to, undefined)
})

test('`system` and the System default email both name the system login', () => {
  const toSystem = { used: { a: 95, system: 10, b: 5, c: 5 } }
  assert.equal(decide(poolResult(toSystem), pooled('me@work.example, system')).to.id, 'system')
  assert.equal(decide(poolResult(toSystem), pooled('me@work.example, sys@home.example')).to.id, 'system')
  assert.equal(decide(poolResult({ active: 'system', used: { system: 95 } }), pooled('SYSTEM, me@side.example')).to.id, 'c')
})

test('entries are matched ignoring case and spaces, and unknown ones are ignored', () => {
  assert.deepEqual(parsePool('  Me@Work.Example ,,ME-CL@work.example  , nobody@x.example'), ['me@work.example', 'me-cl@work.example', 'nobody@x.example'])
  const d = decide(poolResult({ used: { a: 95, b: 30, c: 10 } }), pooled('  ME@WORK.example , Me-Cl@Work.Example, nobody@x.example'))
  assert.equal(d.action, 'switch')
  assert.equal(d.to.id, 'b')
})

// `list` is a result, or a function giving the result of each successive check.
async function mount(list, { now = () => NOW, settings = {} } = {}) {
  const selected = []
  worker.io.listAccounts = async () => (typeof list === 'function' ? list() : list)
  worker.io.selectAccount = async (id) => {
    selected.push(id)
  }
  worker.io.now = now
  const host = mockHost({ capabilities: ['notifications:show', 'settings:own'], settings: { threshold: 90, ...settings } })
  const w = await mountWorker(worker, { host, commands: ['check'] })
  return { w, host, selected }
}

test('the worker switches once, notifies, and does not bounce while the reading catches up', async () => {
  const { w, host, selected } = await mount(listResult({ activeUsed: 95 }))
  await w.command('check')
  await w.command('check')
  assert.deepEqual(selected, ['acct-b'])
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.ok(host.callsOf('statusBar.update').some((fields) => fields.text === 'Org B 20%'))
  assert.deepEqual(w.refusals, [])
  await w.deactivate()
})

test('the worker leaves the account alone under the threshold', async () => {
  const { w, host, selected } = await mount(listResult({ activeUsed: 40 }))
  const reply = await w.command('check')
  assert.deepEqual(selected, [])
  assert.equal(host.callsOf('notifications.show').length, 0)
  assert.match(String(reply), /40% \(switches at 90%\)/)
  await w.deactivate()
})

test('the worker warns once when every account is near its limit', async () => {
  const { w, host, selected } = await mount(listResult({ activeUsed: 95, otherUsed: 96 }))
  await w.command('check')
  await w.command('check')
  assert.deepEqual(selected, [])
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.match(host.callsOf('notifications.show')[0].body, /no extra usage, so Claude stops at the limit/)
  await w.deactivate()
})

test('with extra usage, the warning says how much is spent', async () => {
  const { w, host } = await mount(listResult({ activeUsed: 95, otherUsed: 96, activeExtra: extra(228) }))
  await w.command('check')
  assert.match(host.callsOf('notifications.show')[0].body, /spends extra usage: €228 of €750 spent so far this month/)
  await w.deactivate()
})

test('a rise in extra usage is told once per episode, on any account', async () => {
  let clock = NOW
  const spent = [100, 100, 105, 110, 110, 120]
  let i = 0
  const { w, host } = await mount(() => listResult({ otherExtra: extra(spent[i++], 2500) }), { now: () => clock })
  const told = () => host.callsOf('notifications.show').map((n) => n.title)
  await w.command('check') // baseline
  await w.command('check') // no change
  assert.deepEqual(told(), [])
  clock += 60_000
  await w.command('check') // 100 → 105
  assert.deepEqual(told(), ['Org B is spending extra usage'])
  assert.match(host.callsOf('notifications.show')[0].body, /€105 of €2,500 spent this month/)
  clock += 60_000
  await w.command('check') // still rising: same episode
  clock += 31 * 60_000
  await w.command('check') // quiet for 31 minutes
  clock += 60_000
  await w.command('check') // rising again: a new episode
  assert.equal(told().length, 2)
  await w.deactivate()
})

test('accounts without extra usage never get a spending notice', async () => {
  const { w, host } = await mount(listResult({ activeUsed: 40, otherExtra: extra(5, 750, false) }))
  await w.command('check')
  await w.command('check')
  assert.equal(host.callsOf('notifications.show').length, 0)
  await w.deactivate()
})

test('the worker leaves an account outside the pool alone and says why', async () => {
  const { w, host, selected } = await mount(poolResult({ active: 'c', used: { c: 99 } }), { settings: { accounts: 'me@work.example, me-cl@work.example' } })
  const reply = await w.command('check')
  assert.deepEqual(selected, [])
  assert.equal(host.callsOf('notifications.show').length, 0)
  assert.match(String(reply), /Side is not in "Switch only between"/)
  const tip = host.callsOf('statusBar.update').at(-1).tooltip
  assert.match(tip, /Side: 99% \(active, not in pool\)/)
  assert.match(tip, /System default: 20% \(not in pool\)/)
  assert.match(tip, /Work B: 20%$/m)
  await w.deactivate()
})

test('the worker switches within the pool and warns about the pool only', async () => {
  const settings = { accounts: 'me@work.example, me-cl@work.example' }
  const first = await mount(poolResult({ used: { a: 95, b: 40, c: 5 } }), { settings })
  await first.w.command('check')
  assert.deepEqual(first.selected, ['b'])
  await first.w.deactivate()
  const full = await mount(poolResult({ used: { a: 95, b: 96, c: 5 } }), { settings })
  await full.w.command('check')
  assert.deepEqual(full.selected, [])
  assert.match(full.host.callsOf('notifications.show')[0].body, /no other account in your pool is under 90%/)
  await full.w.deactivate()
})

test('accounts sharing an organization are named by email', () => {
  const result = poolResult({ used: { a: 95, b: 30, c: 10 } })
  result.claude.accounts[1].organizationName = 'Work A'
  result.claude.accounts.push({ id: 'd', organizationName: 'Work A', email: 'me@other.example' })
  const d = decide(result, opts)
  const labels = Object.fromEntries([d.active, ...d.others].map((a) => [a.id, a.label]))
  assert.equal(labels.a, 'me@work.example') // local part `me` is shared with d
  assert.equal(labels.b, 'me-cl')
  assert.equal(labels.c, 'Side') // its organization is unique
})

test('finds the Orca CLI: env first, then the app bundle above a helper, then fixed spots, then PATH', () => {
  const APP_BIN = '/Apps/Orca Beta.app/Contents/Resources/bin/orca'
  const helper = '/Apps/Orca Beta.app/Contents/Frameworks/Orca Helper (Plugin).app/Contents/MacOS/Orca Helper (Plugin)'
  const on = (...paths) => (path) => paths.includes(path)
  const base = { env: {}, execPath: helper, home: '/Users/me' }
  assert.equal(resolveOrcaBin({ ...base, env: { ORCA_CLI_COMMAND: '/x/orca' }, exists: on('/x/orca', APP_BIN) }), '/x/orca')
  // A set but missing ORCA_CLI_COMMAND falls through.
  assert.equal(resolveOrcaBin({ ...base, env: { ORCA_CLI_COMMAND: '/gone/orca' }, exists: on(APP_BIN) }), APP_BIN)
  // From a helper app nested in Frameworks, the outer bundle is found too, before /Applications.
  assert.equal(resolveOrcaBin({ ...base, exists: on(APP_BIN, '/Applications/Orca.app/Contents/Resources/bin/orca') }), APP_BIN)
  assert.equal(resolveOrcaBin({ ...base, exists: on('/Applications/Orca.app/Contents/Resources/bin/orca') }), '/Applications/Orca.app/Contents/Resources/bin/orca')
  assert.equal(resolveOrcaBin({ ...base, execPath: '/Apps/Orca Beta.app/Contents/MacOS/Orca', exists: on(APP_BIN) }), APP_BIN)
  assert.equal(resolveOrcaBin({ ...base, exists: on('/Users/me/.local/bin/orca') }), '/Users/me/.local/bin/orca')
  assert.equal(resolveOrcaBin({ ...base, exists: on() }), 'orca')
})

// Only the decisions that do something are logged, not the CLI path written on activation.
const decisionLogs = (w) => w.logs.filter((line) => !line.startsWith('using the Orca CLI'))

test('a switch is logged with both accounts and their shares', async () => {
  const { w } = await mount(listResult({ activeUsed: 95 }))
  await w.command('check')
  await w.command('check') // in the cooldown: nothing more
  assert.deepEqual(decisionLogs(w), ['switched System default (95%) -> Org B (20%)'])
  await w.deactivate()
})

test('a full pool is logged once per episode', async () => {
  const settings = { accounts: 'me@work.example, me-cl@work.example' }
  const steps = [
    { a: 95, b: 96 },
    { a: 96, b: 97 },
    { a: 40 }, // back under the threshold: the episode ends
    { a: 95, b: 96 },
  ]
  let i = 0
  const { w } = await mount(() => poolResult({ used: steps[i++] }), { settings })
  for (const _ of steps) await w.command('check')
  assert.deepEqual(decisionLogs(w), ['all pool accounts over threshold (90%)', 'all pool accounts over threshold (90%)'])
  await w.deactivate()
})

test('without a pool, every account full is logged once', async () => {
  const { w } = await mount(listResult({ activeUsed: 95, otherUsed: 96 }))
  await w.command('check')
  await w.command('check')
  assert.deepEqual(decisionLogs(w), ['all accounts over threshold (90%)'])
  await w.deactivate()
})

test('an active account outside the pool is logged once, and again for another one', async () => {
  const settings = { accounts: 'me@work.example, me-cl@work.example' }
  const actives = ['c', 'c', 'system', 'a', 'c']
  let i = 0
  const { w, selected } = await mount(() => poolResult({ active: actives[i++], used: { c: 99, system: 99 } }), { settings })
  for (const _ of actives) await w.command('check')
  assert.deepEqual(selected, [])
  assert.deepEqual(decisionLogs(w), [
    'active account Side is not in pool, leaving it',
    'active account System default is not in pool, leaving it',
    'active account Side is not in pool, leaving it',
  ])
  await w.deactivate()
})

test('staying under the threshold logs nothing', async () => {
  const { w } = await mount(listResult({ activeUsed: 40 }))
  await w.command('check')
  assert.deepEqual(decisionLogs(w), [])
  await w.deactivate()
})

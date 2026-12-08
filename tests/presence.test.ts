import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, ProcessSpawnChunk, ProcessSpawnResult, SessionMessage, TurnUsage } from 'claude-code'

const LAUNCH_MS = 1_733_000_000_789
const PAINTING = /^https:\/\/raw\.githubusercontent\.com\/koh11235813\/claude-discord-mod\/main\/assets\/monet\/[a-z0-9-]+\.jpg$/

const usage = (input: number, output: number, read: number, write: number): TurnUsage => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
  model: 'claude-opus-5-5',
})

type Setup = {
  usages?: TurnUsage[]
  model?: string
  helperOutput?: ProcessSpawnChunk[]
  helperEnd?: ProcessSpawnResult
}

// Each test hook stands for the engine; what the mod writes, spawns and
// toasts is recorded so a case can check what reached the engine.
const engine = (on: On, setup: Setup = {}) => {
  const {
    usages = [],
    model = 'claude-opus-5-5',
    helperOutput = [],
    helperEnd = { code: null, signal: 'SIGTERM' },
  } = setup
  const writes: { path: string; text: string }[] = []
  const spawned: (readonly string[])[] = []
  const toasts: string[] = []

  const clock = mock.clock(on, { now: LAUNCH_MS })
  on('turn.step', async function* (_, e) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [],
      stopReason: 'end_turn',
      usage: usages[e.index] ?? null,
    }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  on('session.model', () => ({ value: model }))
  on('session.info', () => ({ value: { transcriptPath: '', state: { status: 'busy' } } }))
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 200_000, percent: 41.6 }, rateLimits: [] },
  }))
  on('session.id', () => ({ value: 's1' }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/data' } }))
  on('fs.write', (_, e) => {
    writes.push({ path: e.path, text: e.text })
    return { value: undefined }
  })
  on('process.spawn', async function* (_, e) {
    spawned.push(e.argv)
    yield* helperOutput
    return { value: helperEnd }
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))

  return { writes, spawned, toasts, clock }
}

const steps = async ($: Engine, agentIds: (string | undefined)[]) => {
  for (const [index, agentId] of agentIds.entries()) {
    const stream = $.turn.step({ turnId: 't1', index, model: 'claude-opus-5-5', messageCount: 1, agentId })
    for await (const _ of stream);
  }
}

// A `-p` run or an SDK host has no surface at start, as the engine reports it.
const start = ($: Engine, isInteractive: boolean) =>
  $.session.start({ cwd: '/', surface: isInteractive ? 'terminal' : null, isInteractive })

const activityOf = (writes: { text: string }[]) => JSON.parse(writes[0]?.text ?? '{}').activity

// The test's $ has no state noun, so the total is read as it is stored.
const storedTokens = (on: On) => {
  const stored: unknown[] = []
  on('state.set', ($, e, next) => {
    if (e.plugin === 'discord-presence' && e.key === 'tokens') stored.push(e.value)
    return next(e)
  })
  return stored
}

test('every step adds all four usage counts to the total, a subagent step too', async ($, on) => {
  engine(on, { usages: [usage(10, 20, 300, 4000), usage(1, 2, 30, 400)] })
  const stored = storedTokens(on)

  await steps($, [undefined, 'agent-1'])

  expect(stored).toEqual([4330, 4763])
})

test("a compaction's summarizer request adds to the total", async ($, on) => {
  engine(on)
  const stored = storedTokens(on)
  const summary: SessionMessage = { role: 'user', text: 'summary', toolUses: [] }
  on('session.compact', () => ({ messages: [summary], usage: usage(5, 6, 7, 8) }))

  await $.session.compact({ trigger: 'auto', messages: [summary] })

  expect(stored).toEqual([26])
})

test(
  'session start writes the presence file and spawns the helper on it',
  { options: { clientId: '123' } },
  async ($, on) => {
    const { writes, spawned, toasts, clock } = engine(on, { usages: [usage(12_000_000, 345_678, 0, 0)] })

    await steps($, [undefined])
    await start($, true)
    // The helper is spawned by work session.start leaves running.
    await clock.settle()

    expect(writes.map(w => w.path)).toEqual(['/data/presence-s1.json'])
    expect(activityOf(writes)).toEqual({
      details: 'Opus 5.5 · 考え中',
      state: '12.3M tokens · ctx 42%',
      timestamps: { start: Math.floor(LAUNCH_MS / 1000) },
      assets: {
        large_image: expect.stringMatching(PAINTING),
        large_text: expect.stringMatching(/^Claude Monet, .+, \d{4}( - \d{4})?$/),
      },
    })
    // The kit types no import.meta.url, and the plugin root's folder name differs
    // between a clone and an install, so only the part under the root is matched.
    expect(spawned).toEqual([
      ['python3', expect.stringMatching(/^\/.+\/helper\/discord-presence\.py$/), '123', '/data/presence-s1.json'],
    ])
    // The engine ending the helper with a signal is no failure to report.
    expect(toasts).toEqual([])
  },
)

test('each session draws its painting at random', { options: { clientId: '123' } }, async ($, on) => {
  const { writes, clock } = engine(on)

  for (let i = 0; i < 30; i++) await start($, true)
  await clock.settle()

  const images = writes.map(w => JSON.parse(w.text).activity.assets.large_image)
  expect(images).toHaveLength(30)
  for (const image of images) expect(image).toMatch(PAINTING)
  // Thirty draws from nine paintings all landing on one has odds of about 1 in 10^27.
  expect(new Set(images).size).toBeGreaterThan(1)
})

test("a session's painting stays the same as its numbers change", { options: { clientId: '123' } }, async ($, on) => {
  const { writes, clock } = engine(on, { usages: [usage(1000, 0, 0, 0)] })

  await start($, true)
  await clock.settle()
  for (let i = 0; i < 5; i++) {
    await steps($, [undefined])
    await clock.advance(5000)
  }

  const activities = writes.map(w => JSON.parse(w.text).activity)
  expect(activities.map(a => a.state)).toEqual(['0', '1.0k', '2.0k', '3.0k', '4.0k', '5.0k'].map(n => `${n} tokens · ctx 42%`))
  // A fresh draw at each refresh would match on all five only once in 9^5 runs.
  expect(new Set(activities.map(a => a.assets.large_image)).size).toBe(1)
})

for (const [id, shown] of [
  ['claude-opus-5-5', 'Opus 5.5'],
  ['claude-fable-5-2', 'Fable 5.2'],
  ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
  ['claude-opus-4-20250514', 'Opus 4'],
  ['claude-opus-5-5[1m]', 'Opus 5.5'],
  ['us.anthropic.claude-opus-5-5-v1:0', 'Opus 5.5'],
  ['arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc', 'Claude'],
] as const) {
  test(`model ${id} is shown as ${shown}`, { options: { clientId: '123' } }, async ($, on) => {
    const { writes, clock } = engine(on, { model: id })

    await start($, true)
    await clock.settle()

    expect(activityOf(writes)?.details).toBe(`${shown} · 考え中`)
  })
}

for (const [total, shown] of [
  [500, '500'],
  [950_000, '950.0k'],
  [999_950, '1.0M'],
  [2_500_000_000, '2.5B'],
] as const) {
  test(`${total} tokens are shown as ${shown}`, { options: { clientId: '123' } }, async ($, on) => {
    const { writes, clock } = engine(on, { usages: [usage(total, 0, 0, 0)] })

    await steps($, [undefined])
    await start($, true)
    await clock.settle()

    expect(activityOf(writes)?.state).toBe(`${shown} tokens · ctx 42%`)
  })
}

test('a refused handshake and a helper that exits on its own are shown', { options: { clientId: '123' } }, async ($, on) => {
  const { toasts, clock } = engine(on, {
    helperOutput: [{ stream: 'stdout', text: 'discord-presence: handshake refused: code 4000: Invalid Client ID\n' }],
    helperEnd: { code: 1, signal: null },
  })

  await start($, true)
  await clock.settle()

  expect(toasts).toEqual([
    'discord-presence: handshake refused: code 4000: Invalid Client ID',
    expect.stringContaining('exit 1'),
  ])
})

test('a Discord that is not running is shown', { options: { clientId: '123' } }, async ($, on) => {
  const { toasts, clock } = engine(on, {
    helperOutput: [{ stream: 'stdout', text: 'discord-presence: no Discord IPC socket found\n' }],
  })

  await start($, true)
  await clock.settle()

  expect(toasts).toEqual([expect.stringContaining('Discord が見つかりません')])
})

test('another session holding the presence is no failure to show', { options: { clientId: '123' } }, async ($, on) => {
  const { toasts, clock } = engine(on, {
    helperOutput: [{ stream: 'stdout', text: 'discord-presence: waiting: another session holds the presence\n' }],
  })

  await start($, true)
  await clock.settle()

  expect(toasts).toEqual([])
})

test('without a clientId it writes nothing, spawns nothing and asks for one', async ($, on) => {
  const { writes, spawned, toasts, clock } = engine(on)

  await start($, true)
  await clock.settle()

  expect(writes).toEqual([])
  expect(spawned).toEqual([])
  expect(toasts).toEqual([expect.stringContaining('clientId')])
})

test('a non-interactive session writes nothing and spawns nothing', { options: { clientId: '123' } }, async ($, on) => {
  const { writes, spawned, clock } = engine(on)

  await start($, false)
  await clock.settle()

  expect(writes).toEqual([])
  expect(spawned).toEqual([])
})

test('an SDK-hosted session starts once a surface attaches, and only once', { options: { clientId: '123' } }, async ($, on) => {
  const { writes, spawned, clock } = engine(on)

  await start($, false)
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:second' })
  await clock.settle()

  expect(writes.length).toBeGreaterThan(0)
  expect(spawned).toHaveLength(1)
})

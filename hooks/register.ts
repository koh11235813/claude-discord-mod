import { atom, read, update } from 'claude-code'
import type { EngineInterface, ModelUsage, Register, SessionState } from 'claude-code'

// Kept in $.state so a reload of the module does not zero them.
const tokens = atom({ plugin: 'discord-presence', key: 'tokens' } as const, 0)
const launchedAt = atom({ plugin: 'discord-presence', key: 'launchedAt' } as const, 0)

const STATUS: Record<SessionState['status'], string> = {
  busy: '考え中',
  waiting: '入力待ち',
  idle: '待機中',
}

const REFRESH_MS = 5000
const HELPER = 'helper/discord-presence.py'

// Claude Monet stands in for Claude: Anthropic's trademark guidelines allow its
// logos only with prior approval, and these paintings are in the public domain.
// Each is assets/monet/<file>.jpg, titled and dated as WikiArt gives it.
const PAINTINGS = [
  ['the-japanese-bridge-the-bridge-in-monet-s-garden-1896', "The Japanese Bridge (The Bridge in Monet's Garden), 1895 - 1896"],
  ['the-japanese-bridge-the-water-lily-pond-1899', 'The Japanese Bridge (The Water-Lily Pond), 1897 - 1899'],
  ['water-lilies-4', 'Water Lilies, 1904'],
  ['water-lilies-7', 'Water Lilies, 1904'],
  ['water-lilies-6', 'Water Lilies, 1904'],
  ['impression-sunrise', 'Impression, sunrise, 1872'],
  ['the-road-to-the-farm-of-saint-simeon-in-winter', 'The Road to the Farm of Saint-Simeon in Winter, 1867'],
  ['portrait-of-jean-monet-wearing-a-hat-with-a-pompom', 'Portrait of Jean Monet Wearing a Hat with a Pompom, 1869'],
  ['the-promenade-woman-with-a-parasol', 'The Promenade, Woman with a Parasol, 1875'],
] as const
const ASSETS = 'https://raw.githubusercontent.com/koh11235813/claude-discord-mod/main/assets/monet'

// Drawn once per session: a new painting at each refresh would spend a send
// of Discord's rate limit and make the picture flicker.
const drawPainting = () => {
  const [file, title] = PAINTINGS[crypto.getRandomValues(new Uint32Array(1))[0]! % PAINTINGS.length]!
  return { large_image: `${ASSETS}/${file}.jpg`, large_text: `Claude Monet, ${title}` }
}

const sum = (u: ModelUsage) =>
  u.input_tokens + u.output_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens

const compact = (n: number) => {
  for (const [unit, size] of [['B', 1e9], ['M', 1e6], ['k', 1e3]] as const) {
    const shown = (n / size).toFixed(1)
    // Compared after rounding, or 999,950 would read 1000.0k instead of 1.0M.
    if (Number(shown) >= 1) return `${shown}${unit}`
  }
  return String(n)
}

// claude-opus-5-5 → Opus 5.5. An 8-digit part (claude-opus-4-20250514) is a
// release date, not a version number. The profile is public, so an id with no
// claude-* in it (a Bedrock ARN can hold an AWS account id) shows as "Claude".
const displayModel = (id: string) => {
  const at = id.lastIndexOf('claude-')
  const [, family, ...rest] = at < 0 ? [] : id.slice(at).split('-')
  const [major, minor] = rest
    .map(part => /^\d+/.exec(part)?.[0])
    .filter((n): n is string => n !== undefined && n.length <= 2)
  if (!family || !major) return 'Claude'
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ''}`
}

// $.state may start over at a /clear; a 0 there would be sent as a 1970 start.
const launchTime = async ($: EngineInterface) => {
  const at = await read($, launchedAt)
  if (at !== 0) return at
  const now = await $.clock.now()
  await update($, launchedAt, () => now)
  return now
}

// Returns the state file the presence is written to, or undefined when none is.
const begin = async ($: EngineInterface, clientId: string): Promise<string | undefined> => {
  await launchTime($)
  if (!clientId) {
    $.ui.toast(
      'discord-presence: /config で Discord Application ID (clientId) を設定してください（反映されなければ再起動）',
    )
    return
  }

  const env = await $.process.hookEnv()
  // No undefined check: hookEnv rejects when it cannot make the data folder.
  const folder = env.CLAUDE_PLUGIN_DATA!
  const file = `${folder}/presence-${await $.session.id()}.json`
  const painting = drawPainting()
  let written = ''
  const refresh = async () => {
    const [model, info, usage, total, since] = await Promise.all([
      $.session.model(),
      $.session.info(),
      $.session.usage(),
      read($, tokens),
      launchTime($),
    ])
    const activity = {
      details: `${displayModel(model)} · ${STATUS[info.state?.status ?? 'idle']}`,
      state: `${compact(total)} tokens · ctx ${Math.round(usage.context.percent ?? 0)}%`,
      // Seconds, not the Gateway table's milliseconds: the RPC SET_ACTIVITY
      // example and Discord's SDK guides all send seconds on this path.
      timestamps: { start: Math.floor(since / 1000) },
      assets: painting,
    }
    const text = JSON.stringify({ activity })
    if (text === written) return
    await $.fs.write(file, text)
    written = text
  }

  await refresh().catch(err => $.ui.toast(`discord-presence: 状態ファイルを書けません: ${String(err)}`))
  $.clock.every(REFRESH_MS, () => {
    refresh().catch(err => $.ui.log(`refresh failed: ${String(err)}`, { to: 'debug' }))
  })

  // The loop is the helper's life: the engine kills it when the module unloads.
  void (async () => {
    const helper = $.process.spawn({
      argv: ['python3', `${$.plugin.root}/${HELPER}`, clientId, folder],
    })
    for await (const { text } of helper) {
      $.ui.log(text.trimEnd(), { to: 'debug' })
      // The helper keeps retrying both of these and prints each once per outage.
      if (text.includes('handshake refused')) $.ui.toast(text.trim())
      if (text.includes('no Discord IPC socket found')) {
        $.ui.toast('discord-presence: Discord が見つかりません（起動すれば自動で繋がります）')
      }
    }
    const { code, signal } = await helper.result
    $.ui.log(`helper exited: code=${code} signal=${signal}`, { to: 'debug' })
    // A signal is the engine ending it with the session or a reload.
    if (code !== null) $.ui.toast(`discord-presence: helper が終了しました (exit ${code})`)
  })().catch(err => $.ui.toast(`discord-presence: helper を起動できません: ${String(err)}`))
  return file
}

export const register: Register = (on, options) => {
  const clientId = typeof options.clientId === 'string' ? options.clientId.trim() : ''
  let stateFile: string | undefined

  // Every model request is one step in exactly one loop (main or a subagent),
  // so summing here counts subagents once and updates mid-turn.
  on('turn.step', async function* ($, e, next) {
    const step = yield* next(e)
    const u = step.usage
    if (u) await update($, tokens, n => n + sum(u))
    return step
  })

  // A compaction's summarizer request is no turn step.
  on('session.compact', async ($, e, next) => {
    const compacted = await next(e)
    const u = compacted.skip === undefined ? compacted.usage : undefined
    if (u) await update($, tokens, n => n + sum(u))
    return compacted
  })

  let begun = false

  // A `claude -p` run would steal the presence from the interactive session, and
  // draws nowhere. The desktop app's SDK-hosted session is no more interactive
  // than it, but a surface attaches after start, so that is the second way in.
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (e.isInteractive || e.surface !== null) {
      begun = true
      stateFile = await begin($, clientId)
    }
    return started
  })

  on('session.attach', async ($, e, next) => {
    const attached = await next(e)
    if (!begun) {
      begun = true
      stateFile = await begin($, clientId)
    }
    return attached
  })

  // After a /clear or a /resume the process, the helper and the timer go on with this file.
  on('session.end', async ($, e, next) => {
    if (stateFile && e.reason !== 'clear' && e.reason !== 'resume') {
      await $.fs.remove(stateFile).catch(() => {})
    }
    return next(e)
  })
}

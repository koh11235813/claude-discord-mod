// Sum of input, output, cache-read and cache-write tokens since launch.
export type PresenceTokens = number

declare module 'claude-code' {
  interface PluginState {
    'discord-presence': { tokens: PresenceTokens; launchedAt: number }
  }
}

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import Schema from '@deepseek-ai/schemastery'

const Provider = z.object({
  base_url: z.string().url(),
  wire_api: z.literal('responses'),
  experimental_bearer_token: z.string().min(1).optional(),
  env_key: z.string().min(1).optional(),
})

/** Read only the explicitly bound provider. Never include TOML parser diagnostics (which may contain secrets). */
export async function readCodexCredential(
  filename: string,
  providerId: string,
  expectedBaseURL: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  let config: Record<string, unknown>
  try {
    config = parse(await readFile(filename, 'utf8'))
  } catch {
    throw new Error('Cannot read Codex model configuration; check its path and TOML syntax')
  }
  if (config.model_provider !== providerId)
    throw new Error(
      'Codex model provider changed; review the DSH provider configuration before restarting',
    )
  const providers = z.record(z.string(), z.unknown()).safeParse(config.model_providers)
  const provider = Provider.safeParse(providers.success ? providers.data[providerId] : undefined)
  if (!provider.success)
    throw new Error(
      'Codex provider must configure a Responses endpoint and a personal token or environment key',
    )
  const endpoint = new URL(provider.data.base_url),
    expected = new URL(expectedBaseURL)
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.href.replace(/\/$/, '') !== expected.href.replace(/\/$/, '')
  ) {
    throw new Error('Codex endpoint differs from the DSH route; refusing to copy its credential')
  }
  const token = provider.data.env_key
    ? env[provider.data.env_key]
    : provider.data.experimental_bearer_token
  if (!token?.trim())
    throw new Error('Codex provider credential is missing; refresh its model-channel login first')
  return token
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    codexModelCredentialReady: boolean
  }
}
export const name = 'dsh-codex-credentials'
export const inject = ['credentials']
export const Config = Schema.object({
  configPath: Schema.string().default(
    join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'),
  ),
  provider: Schema.string().default('genius'),
  baseURL: Schema.string().required(),
  credential: Schema.string().default('DSH_CODEX_GENIUS_API_KEY'),
})

/** Sync on boot through DSH's private, locked credential store; profile files contain references only. */
export async function apply(
  ctx: Context,
  config: { configPath: string; provider: string; baseURL: string; credential: string },
): Promise<void> {
  const token = await readCodexCredential(config.configPath, config.provider, config.baseURL)
  const ref = credentialRef(config.credential)
  const current = await ctx.credentials.resolve(ref)
  if (current?.value !== token) await ctx.credentials.set(ref, token)
  ctx.reflect.provide('codexModelCredentialReady', true)
}

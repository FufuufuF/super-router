import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime, {
  LlmAdapter,
  type StreamChunk,
  type GenerateOptions,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { DshInbox } from '../packages/superagent/src/dsh/inbox.ts'
import { resolveRouter } from '../packages/superagent/src/dsh/router.ts'
import type { Message } from '../packages/superagent/src/core/types.ts'
import * as Superagent from '../apps/dsh-plugin/src/index.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

class Model extends LlmAdapter {
  requests: GenerateOptions[] = []
  async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model }
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Feedback received' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Feedback received' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

test('DSH inbox wakes a real Router driver and deduplicates persisted feedback after adapter restart', async (t) => {
  const ctx = new Context(),
    model = new Model()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['fixture'], model)
  const agent = await ctx.agentLoop.create(SessionId('router'), {
    provider: 'fixture',
    model: 'fixture',
  })
  // Exercise the published Agent loop; persistence and resolution use its session events.
  let flushes = 0
  ctx.reflect.provide('sessionController', { resolveAgent: async () => ({ agent }) })
  ctx.reflect.provide('sessionPersistence', {
    flush: async () => {
      flushes++
    },
    open: async () => ({
      read: async (offset: number, limit: number) => ({
        events: agent.session.snapshotEvents().slice(offset, offset + limit),
      }),
      [Symbol.asyncDispose]: async () => {},
    }),
  })
  const inbox = new DshInbox(ctx)
  const router = { id: agent.id, workspace: '/tmp' }
  const message: Message = {
    id: 'feedback-1',
    workerId: 'worker-1',
    generation: 1,
    direction: 'from_worker',
    content: 'A tested fix is ready',
    kind: 'result',
    status: 'recorded',
    createdAt: Date.now(),
  }
  await inbox.send(router, message)
  await agent.whenIdle()
  assert.equal(model.requests.length, 1)
  assert.ok(JSON.stringify(model.requests[0]).includes(message.content))
  assert.ok(agent.session.snapshotEvents().some((event) => event.type === 'agent/inbox/spliced'))
  await new DshInbox(ctx).send(router, message)
  await agent.whenIdle()
  assert.equal(model.requests.length, 1)
  assert.equal(flushes, 4)
})

test('the published DSH registries scope plugin tools to its Router and remove them on unload', async (t) => {
  const ctx = new Context(),
    model = new Model(),
    stateDir = mkdtempSync(join(tmpdir(), 'dsh-plugin-'))
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(stateDir, { recursive: true, force: true })
  })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['fixture'], model)
  const router = await ctx.agentLoop.create(SessionId('plugin-router'), {
    provider: 'fixture',
    model: 'fixture',
  })
  const unrelated = await ctx.agentLoop.create(SessionId('unrelated'), {
    provider: 'fixture',
    model: 'fixture',
  })
  ctx.reflect.provide('sessionController', { resolveAgent: async () => ({ agent: router }) })
  ctx.reflect.provide('sessionPersistence', { flush: async () => {} })
  const plugin = await ctx.plugin(Superagent, {
    stateDir,
    workspace: '/tmp',
    routerSessionId: router.id,
  })
  assert.ok(ctx.tools.get('superagent_assign', router))
  assert.equal(ctx.tools.get('superagent_assign', unrelated), undefined)
  assert.equal(
    ctx.tools.schemas(router).filter((tool) => tool.name.startsWith('superagent_')).length,
    7,
  )
  await plugin.dispose()
  assert.equal(ctx.tools.get('superagent_assign', router), undefined)
})

test('Router startup joins a declarative session being restored or created without resuming it twice', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['fixture'], new Model())
  let attempts = 0,
    failureCode = ''
  ctx.reflect.provide('sessionController', {
    resolveAgent: async () => {
      attempts++
      return { error: Object.assign(new Error(failureCode), { code: failureCode }) }
    },
  })
  for (const code of ['session/writer-held', 'session/not-found']) {
    attempts = 0
    failureCode = code
    const id = SessionId(`startup-${code}`)
    const pending = resolveRouter(ctx, id, 1000, new AbortController().signal)
    const router = await ctx.agentLoop.create(id, { provider: 'fixture', model: 'fixture' })
    assert.equal(await pending, router)
    assert.equal(attempts, 1)
  }
})

test('Router startup bounds missing-session waits and supports unloading', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(AgentRegistry)
  ctx.reflect.provide('sessionController', {
    resolveAgent: async () => ({
      error: Object.assign(new Error('missing'), { code: 'session/not-found' }),
    }),
  })
  await assert.rejects(
    resolveRouter(ctx, SessionId('missing'), 20, new AbortController().signal),
    /did not become ready/,
  )
  const cancellation = new AbortController()
  const pending = resolveRouter(ctx, SessionId('cancelled'), 1000, cancellation.signal)
  cancellation.abort(new Error('unloaded'))
  await assert.rejects(pending, /unloaded/)
})

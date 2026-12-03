import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, mkdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LlmRuntime, { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as Superagent from '../apps/dsh-plugin/src/index.ts'
import { PluginConfig, RouterManager } from '../packages/superagent/src/dsh/routers.ts'
import { Engine } from '../packages/superagent/src/core/engine.ts'
import { Store } from '../packages/superagent/src/core/store.ts'

class NoModel extends LlmAdapter {
  async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model }
  }
  async *stream(): AsyncIterable<StreamChunk> {
    throw new Error('Commands must not call a model')
  }
}
function temporary(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-commands-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
async function host(model: LlmAdapter = new NoModel()) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(CommandRuntime)
  ctx.llm.registerAdapter(['fixture'], model)
  const persisted = new Map<string, string>()
  let flush = async () => {}
  ctx.reflect.provide('sessionPersistence', {
    flush: () => flush(),
    open: async (id: SessionId) => ({
      read: async (offset: number, limit: number) => ({
        events: ctx.agents
          .get(id)!
          .session.snapshotEvents()
          .slice(offset, offset + limit),
      }),
      [Symbol.asyncDispose]: async () => {},
    }),
    create: async () => ({ append: async () => {}, close: async () => {}, flush: async () => {} }),
  })
  ctx.reflect.provide('sessionController', {
    resolveAgent: async (id: SessionId) => {
      const agent = ctx.agents.get(id)
      if (agent) return { agent }
      const cwd = persisted.get(id)
      if (cwd) return { agent: await create(id, cwd) }
      return {
        error: Object.assign(new Error('Session has been deleted'), { code: 'session/deleted' }),
      }
    },
  })
  const create = (id: string, cwd?: string) =>
    ctx.agentLoop.create(
      SessionId(id),
      { provider: 'fixture', model: 'fixture' },
      cwd ? { cwd } : undefined,
    )
  const command = async (agent: Agent, line = '/superagent enable') => {
    const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal)
    assert.ok(execution, 'command is discoverable and registered')
    return execution.result
  }
  return {
    ctx,
    create,
    command,
    persisted,
    setFlush: (callback: () => Promise<void>) => {
      flush = callback
    },
  }
}
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const directory = (text: string | undefined) => {
  const value = text
    ?.split('\n')
    .find((line) => line.startsWith('状态目录：'))
    ?.slice('状态目录：'.length)
  assert.ok(value)
  return value
}

test('real DSH command opts in only the receiving sessions, is idempotent and restores isolated Routers', async (t) => {
  const stateDir = temporary(t),
    h = await host()
  t.after(() => h.ctx.fiber.dispose())
  const first = await h.create('first', '/tmp'),
    second = await h.create('second', '/tmp')
  const ordinary = await h.create('ordinary', '/tmp')
  const plugin = await h.ctx.plugin(Superagent, { stateDir })
  assert.ok(h.ctx.commands.list(first).some((command) => command.name === 'superagent'))
  assert.match((await h.command(first, '/superagent')).text!, /尚未启用/)
  const results = await Promise.all([h.command(first), h.command(first), h.command(second)])
  for (const result of results) assert.equal(result.kind, 'success', result.text)
  const firstDir = directory(results[0]!.text),
    secondDir = directory(results[2]!.text)
  assert.equal(directory(results[1]!.text), firstDir)
  assert.notEqual(firstDir, secondDir)
  assert.equal(json(join(stateDir, 'routers/registry.json')).routers.length, 2)
  assert.equal(statSync(join(stateDir, 'routers/registry.json')).mode & 0o777, 0o600)
  assert.notEqual(
    json(join(firstDir, 'control.json')).endpoint,
    json(join(secondDir, 'control.json')).endpoint,
  )
  assert.equal(
    h.ctx.tools.schemas(first).filter((tool) => tool.name.startsWith('superagent_')).length,
    7,
  )
  assert.equal(h.ctx.tools.get('superagent_assign', ordinary), undefined)
  assert.ok(
    (await h.ctx.systemPrompt.assemble({ scope: first })).sections.some(
      (section) => section.name === 'dsh-superagent-router',
    ),
  )
  assert.ok(
    !(await h.ctx.systemPrompt.assemble({ scope: ordinary })).sections.some(
      (section) => section.name === 'dsh-superagent-router',
    ),
  )
  await plugin.dispose()
  assert.equal(h.ctx.commands.find(first, 'superagent'), undefined)
  assert.equal(h.ctx.tools.get('superagent_assign', first), undefined)
  assert.ok(
    !(await h.ctx.systemPrompt.assemble({ scope: first })).sections.some(
      (section) => section.name === 'dsh-superagent-router',
    ),
  )

  // Seed saved Worker data with its launch cancelled, without starting any native process.
  const store = new Store(join(firstDir, 'state.sqlite'))
  const registration = json(join(stateDir, 'routers/registry.json')).routers.find(
    (b: { sessionId: string }) => b.sessionId === first.id,
  )
  const engine = new Engine(store, { id: registration.routerId, workspace: '/tmp' })
  const worker = engine.create({
    key: 'persisted',
    name: 'Saved worker',
    purpose: 'Restore isolation',
    config: { cwd: '/tmp' },
  })
  for (const effect of store.list('effect')) store.put('effect', { ...effect, status: 'cancelled' })
  store.close()
  await h.ctx.fiber.dispose()

  // A fresh host resolves saved sessions rather than relying on already-live Agents.
  const restored = await host()
  t.after(() => restored.ctx.fiber.dispose())
  restored.persisted.set(first.id, '/tmp')
  restored.persisted.set(second.id, '/tmp')
  await restored.ctx.plugin(Superagent, { stateDir })
  const resumed = restored.ctx.agents.get(first.id)!,
    other = restored.ctx.agents.get(second.id)!
  assert.ok(resumed)
  assert.ok(other)
  assert.equal(directory((await restored.command(resumed)).text), firstDir)
  assert.match((await restored.command(resumed, '/superagent status')).text!, /Worker 数量：1/)
  assert.match((await restored.command(other, '/superagent status')).text!, /Worker 数量：0/)
  const control = json(join(firstDir, 'control.json'))
  const response = await fetch(`${control.endpoint}/control`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${control.token}` },
    body: JSON.stringify({ action: 'status' }),
  })
  const result = (await response.json()) as { workers: { id: string }[] }
  assert.equal(result.workers[0]?.id, worker.id)
  assert.ok(restored.ctx.tools.get('superagent_assign', resumed))
})

test('failed binding writes roll back tools and runtime locks, and invalid commands do not bind', async (t) => {
  const stateDir = temporary(t),
    h = await host()
  t.after(() => h.ctx.fiber.dispose())
  const agent = await h.create('retry', '/tmp'),
    noDirectory = await h.create('no-directory')
  await h.ctx.plugin(Superagent, { stateDir })
  assert.equal((await h.command(agent, '/superagent enable somebody-else')).kind, 'error')
  assert.equal((await h.command(noDirectory)).kind, 'error')
  const registry = join(stateDir, 'routers/registry.json')
  mkdirSync(registry) // Force an atomic publish failure after runtime startup.
  assert.equal((await h.command(agent)).kind, 'error')
  assert.equal(h.ctx.tools.get('superagent_assign', agent), undefined)
  assert.match((await h.command(agent, '/superagent status')).text!, /尚未启用/)
  rmSync(registry, { recursive: true })
  const retry = await h.command(agent)
  assert.equal(retry.kind, 'success', retry.text)
  assert.ok(h.ctx.tools.get('superagent_assign', agent))
})

test('an unavailable saved Router does not block healthy Routers or current-session recovery', async (t) => {
  const stateDir = temporary(t),
    h = await host()
  t.after(() => h.ctx.fiber.dispose())
  const agent = await h.create('healthy', '/tmp'),
    unavailable = await h.create('unavailable', '/tmp')
  const initial = await h.ctx.plugin(Superagent, { stateDir })
  await h.command(agent)
  await h.command(unavailable)
  await initial.dispose()
  await h.ctx.fiber.dispose()
  const restored = await host()
  t.after(() => restored.ctx.fiber.dispose())
  restored.persisted.set(agent.id, '/tmp')
  await restored.ctx.plugin(Superagent, { stateDir })
  assert.ok(restored.ctx.tools.get('superagent_assign', restored.ctx.agents.get(agent.id)!))
  const recovered = await restored.create(unavailable.id, '/tmp')
  assert.equal((await restored.command(recovered, '/superagent status')).kind, 'error')
  assert.equal((await restored.command(recovered)).kind, 'success')
  assert.ok(restored.ctx.tools.get('superagent_assign', recovered))
})

test('unloading during enable prevents late registration and releases the registry lease', async (t) => {
  const stateDir = temporary(t),
    h = await host()
  t.after(() => h.ctx.fiber.dispose())
  const agent = await h.create('closing', '/tmp')
  const manager = new RouterManager(h.ctx, PluginConfig.parse({ stateDir }), (error) => {
    throw error
  })
  t.after(() => manager.stop())
  await manager.initialize()
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  h.setFlush(async () => {
    entered.resolve()
    await release.promise
  })
  const enabling = manager.enable(agent)
  await entered.promise
  const stopped = manager.stop()
  release.resolve()
  await assert.rejects(enabling, /unloading/)
  await stopped
  assert.equal(h.ctx.tools.get('superagent_assign', agent), undefined)
  h.setFlush(async () => {})
  await h.ctx.plugin(Superagent, { stateDir })
  assert.equal((await h.command(agent)).kind, 'success')
})

test('legacy Router retains its database while commands add independent Router sessions', async (t) => {
  const stateDir = temporary(t),
    h = await host()
  t.after(() => h.ctx.fiber.dispose())
  const legacy = await h.create('legacy', '/tmp'),
    extra = await h.create('extra', '/tmp')
  await h.ctx.plugin(Superagent, { stateDir, workspace: '/tmp', routerSessionId: legacy.id })
  assert.equal(directory((await h.command(legacy)).text), stateDir)
  const added = await h.command(extra)
  assert.equal(added.kind, 'success', added.text)
  assert.notEqual(directory(added.text), stateDir)
  assert.deepEqual(
    json(join(stateDir, 'routers/registry.json')).routers.map(
      (binding: { sessionId: string }) => binding.sessionId,
    ),
    [legacy.id, extra.id],
  )
})

test('bind moves scoped tools while preserving Router, task database, endpoint and workers across restart', async (t) => {
  const stateDir = temporary(t),
    h = await host()
  t.after(() => h.ctx.fiber.dispose())
  const old = await h.create('old', '/tmp'),
    target = await h.create('new', '/tmp')
  const wrong = await h.create('wrong-directory', '/elsewhere')
  const plugin = await h.ctx.plugin(Superagent, { stateDir })
  await h.command(old)
  const binding = json(join(stateDir, 'routers/registry.json')).routers[0]
  assert.match(binding.routerId, /^router_[\da-f-]+$/)
  const endpoint = json(join(binding.stateDir, 'control.json')).endpoint
  const create = h.ctx.tools.get('task_create_tree', old)!
  const execute = (tool: typeof create, input: unknown) =>
    tool.execute(input, { signal: new AbortController().signal } as never)
  const result = (await execute(create, {
    root: {
      title: 'Project',
      children: [{ title: 'Child', documents_ref: [{ key: 'spec', path: 'docs/spec.md' }] }],
    },
  })) as { ok: boolean; value: string }
  assert.equal(result.ok, true)
  assert.equal((await h.command(wrong, `/superagent bind ${binding.routerId}`)).kind, 'error')
  const swapped = await h.command(target, `/superagent bind ${binding.routerId}`)
  assert.equal(swapped.kind, 'success', swapped.text)
  assert.equal(h.ctx.tools.get('task_get_tree', old), undefined)
  assert.equal(h.ctx.tools.get('superagent_assign', old), undefined)
  assert.match((await h.command(old, '/superagent status')).text!, /尚未启用/)
  const stale = (await execute(create, { root: { title: 'Stale' } })) as {
    ok: boolean
    error: string
  }
  assert.equal(stale.ok, false)
  assert.match(stale.error, /no longer owns/)
  const tree = (await execute(h.ctx.tools.get('task_get_tree', target)!, {})) as { value: string }
  assert.match(tree.value, /Project/)
  assert.match(tree.value, /Child/)
  assert.equal(json(join(binding.stateDir, 'control.json')).endpoint, endpoint)
  assert.equal(json(join(stateDir, 'routers/registry.json')).routers[0].routerId, binding.routerId)
  assert.equal(json(join(stateDir, 'routers/registry.json')).routers[0].sessionId, target.id)
  const prompt = await h.ctx.systemPrompt.assemble({ scope: target })
  assert.match(JSON.stringify(prompt), /task_get_tree/)
  assert.match(JSON.stringify(prompt), /task-execute\/SKILL.md/)
  await plugin.dispose()
  await h.ctx.plugin(Superagent, { stateDir })
  const reopened = (await execute(h.ctx.tools.get('task_get_tree', target)!, {})) as {
    value: string
  }
  assert.equal(reopened.value, tree.value)
  // The original session may explicitly enable a separate Router afterwards.
  assert.equal((await h.command(old)).kind, 'success')
  assert.equal(json(join(stateDir, 'routers/registry.json')).routers.length, 2)
  assert.equal((await h.command(old, `/superagent bind ${binding.routerId}`)).kind, 'error')
})

test('bind waits for active Router tools and rejects a switch while the old session is running', async (t) => {
  const stateDir = temporary(t),
    h = await host()
  t.after(() => h.ctx.fiber.dispose())
  const old = await h.create('serial-old', '/tmp'),
    target = await h.create('serial-new', '/tmp')
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>()
  const { z } = await import('zod')
  const manager = new RouterManager(
    h.ctx,
    PluginConfig.parse({ stateDir }),
    () => {},
    () => ({
      tools: [
        {
          name: 'extension_wait',
          description: 'Delayed test mutation',
          schema: z.object({}),
          readOnly: false,
          run: async () => {
            entered.resolve()
            await release.promise
            return 'done'
          },
        },
      ],
      close: () => {},
    }),
  )
  t.after(() => manager.stop())
  await manager.initialize()
  const { runtime } = await manager.enable(old)
  const running = h.ctx.tools
    .get('extension_wait', old)!
    .execute({}, { signal: new AbortController().signal } as never)
  await entered.promise
  const binding = manager.status(old.id)!
  const switchSession = manager.bind(target, binding.routerId)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(manager.status(old.id)!.sessionId, old.id)
  release.resolve()
  await running
  await switchSession
  assert.equal(manager.status(target.id)!.routerId, binding.routerId)
  assert.equal(runtime.config.routerSessionId, target.id)
  const descriptor = Object.getOwnPropertyDescriptor(target, 'status')
  Object.defineProperty(target, 'status', { configurable: true, value: 'running' })
  await assert.rejects(manager.bind(old, binding.routerId), /活动回合/)
  if (descriptor) Object.defineProperty(target, 'status', descriptor)
  else Reflect.deleteProperty(target, 'status')
})

test('failed binding publication leaves old tools usable and allows a later retry', async (t) => {
  const stateDir = temporary(t),
    h = await host()
  t.after(() => h.ctx.fiber.dispose())
  const old = await h.create('publish-old', '/tmp'),
    target = await h.create('publish-new', '/tmp')
  const manager = new RouterManager(h.ctx, PluginConfig.parse({ stateDir }), () => {})
  t.after(() => manager.stop())
  await manager.initialize()
  await manager.enable(old)
  const binding = manager.status(old.id)!,
    path = join(stateDir, 'routers/registry.json')
  const saved = readFileSync(path)
  rmSync(path)
  mkdirSync(path)
  await assert.rejects(manager.bind(target, binding.routerId))
  assert.ok(h.ctx.tools.get('superagent_assign', old))
  assert.equal(h.ctx.tools.get('superagent_assign', target), undefined)
  rmSync(path, { recursive: true })
  const { writeFileSync } = await import('node:fs')
  writeFileSync(path, saved)
  await manager.bind(target, binding.routerId)
  assert.equal(manager.status(target.id)!.routerId, binding.routerId)
})

test('feedback for an assignment started before bind reaches only the new Router session', async (t) => {
  class Receiver extends NoModel {
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'Received' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Received' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const stateDir = temporary(t),
    h = await host(new Receiver())
  t.after(() => h.ctx.fiber.dispose())
  const old = await h.create('feedback-old', '/tmp'),
    target = await h.create('feedback-new', '/tmp')
  const errors: unknown[] = []
  const manager = new RouterManager(h.ctx, PluginConfig.parse({ stateDir }), (error) =>
    errors.push(error),
  )
  t.after(() => manager.stop())
  await manager.initialize()
  const { runtime } = await manager.enable(old)
  const engine = runtime.engine,
    store = engine.store
  const worker = engine.create({
    key: 'ongoing',
    name: 'Ongoing',
    purpose: 'Continue through bind',
    config: { cwd: '/tmp' },
  })
  const assignment = engine.assign({
    key: 'work',
    workerId: worker.id,
    brief: 'Work',
    rationale: 'Test',
    expected: 'Result',
  })
  for (const effect of store.list('effect')) store.put('effect', { ...effect, status: 'cancelled' })
  await manager.bind(target, engine.router.id)
  assert.equal(engine.worker(worker.id).assignmentId, assignment.id)
  const message = engine.feedback(store.require('credential', `${worker.id}:1`), {
    key: 'finished',
    assignmentId: assignment.id,
    kind: 'result',
    content: 'Completed after the session changed',
  })
  runtime.dispatcher.kick()
  await runtime.dispatcher.settle()
  await target.whenIdle()
  assert.doesNotMatch(
    JSON.stringify(old.session.snapshotEvents()),
    /Completed after the session changed/,
  )
  assert.match(
    JSON.stringify(target.session.snapshotEvents()),
    /Completed after the session changed/,
  )
  assert.equal(
    store.list('effect').find((effect) => effect.targetId === message.id)!.status,
    'done',
  )
  assert.equal(store.require('assignment', assignment.id).status, 'completed')
  assert.deepEqual(errors, [])
})

test('Task initialization failure disables only its Router and can be retried after repair', async (t) => {
  const stateDir = temporary(t),
    h = await host()
  t.after(() => h.ctx.fiber.dispose())
  const broken = await h.create('broken-task-store', '/tmp'),
    healthy = await h.create('healthy-task-store', '/tmp')
  const plugin = await h.ctx.plugin(Superagent, { stateDir })
  await h.command(broken)
  await h.command(healthy)
  const registration = json(join(stateDir, 'routers/registry.json')).routers.find(
    (b: { sessionId: string }) => b.sessionId === broken.id,
  )
  await plugin.dispose()
  const { writeFileSync } = await import('node:fs')
  const path = join(registration.stateDir, 'tasks.sqlite')
  writeFileSync(path, 'not a database')
  await h.ctx.plugin(Superagent, { stateDir })
  assert.equal((await h.command(broken, '/superagent status')).kind, 'error')
  assert.equal(h.ctx.tools.get('superagent_assign', broken), undefined)
  assert.equal(h.ctx.tools.get('task_get_tree', broken), undefined)
  assert.ok(h.ctx.tools.get('task_get_tree', healthy))
  rmSync(path)
  assert.equal((await h.command(broken)).kind, 'success')
  assert.ok(h.ctx.tools.get('task_get_tree', broken))
})

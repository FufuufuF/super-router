/** Opt-in real-model workflow test. Uses one product Worker in an isolated temporary workspace. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { Runtime } from '../packages/superagent/src/runtime.ts'
import { readManifest } from '../packages/superagent/src/codex/files.ts'
import type { Message } from '../packages/superagent/src/core/types.ts'
import { TaskStore } from '../packages/task/src/index.ts'
import { createTaskExtension } from '../apps/dsh-plugin/src/task.ts'

if (process.env.DSH_SMOKE_LIVE !== '1')
  throw new Error('Set DSH_SMOKE_LIVE=1 to run real model inference')
const dir = mkdtempSync(join(tmpdir(), 'dsh-task-smoke-')),
  stateDir = join(dir, 'state'),
  workspace = join(dir, 'project')
mkdirSync(workspace)
const skills = fileURLToPath(new URL('../apps/dsh-plugin/skills/', import.meta.url))
const external =
  '# External API source\nAccounts have id and enabled:boolean. Do not edit this original source.\n'
writeFileSync(join(workspace, 'external.md'), external)
writeFileSync(
  join(workspace, 'render.mjs'),
  'export const render = accounts => accounts.map(a => a.id).join(",");\n',
)
const feedback: Message[] = [],
  errors: string[] = []
console.log(`Artifacts: ${dir}`)
const runtime = await Runtime.start(
  {
    stateDir,
    workspace,
    routerId: 'smoke-router',
    routerSessionId: 'initial-session',
    codexBinary: process.env.DSH_CODEX_BINARY ?? 'codex',
    pollMs: 200,
    autoRotate: false,
  },
  {
    send: async (_router, message) => {
      feedback.push(message)
    },
  },
  (error) => {
    errors.push(String(error))
    console.error(String(error))
  },
  false,
  createTaskExtension,
)
const engine = runtime.engine
let taskStore: TaskStore | undefined, workerId: string | undefined
const read = (path: string) => readFileSync(join(workspace, path), 'utf8')
async function waitFor(predicate: () => boolean, phase: string) {
  const deadline = Date.now() + 240_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out during ${phase}; inspect ${dir}`)
    if (workerId) {
      const worker = engine.worker(workerId)
      if (['error', 'approval'].includes(worker.status) || worker.blockedReason)
        throw new Error(`${phase}: ${worker.reason ?? worker.blockedReason ?? worker.status}`)
    }
    await delay(500)
  }
}
async function assignment(key: string, skill: string, brief: string) {
  const item = engine.assign({
    key,
    workerId: workerId!,
    brief: `This is an authorized integration test in ${workspace}. First read ${join(skills, skill, 'SKILL.md')}.\n${brief}\nKeep work limited to this fixture. Use the real assignmentId and worker_feedback result after saving; no subordinate workers, commits or external edits.`,
    rationale: 'Verify Task workflow with native skills, file tools, MCP and durable feedback',
    expected:
      'Actual saved artifacts, registered references, concrete verification and a result feedback; distinguish Agent review from Human acceptance',
  })
  runtime.dispatcher.kick()
  await waitFor(() => feedback.some((m) => m.assignmentId === item.id && m.kind === 'result'), key)
  await waitFor(() => engine.worker(workerId!).status === 'idle', `${key} idle`)
  assert.equal(engine.store.require('assignment', item.id).status, 'completed')
  console.log(`Completed ${key}: ${item.id}`)
  return item.id
}
try {
  const worker = engine.create({
    key: 'workflow',
    name: 'Task smoke Worker',
    purpose: 'Exercise the Task workflow',
    config: { cwd: workspace, sandbox: 'workspace-write', approvalPolicy: 'never' },
  })
  workerId = worker.id
  runtime.dispatcher.kick()
  await waitFor(() => Boolean(engine.worker(worker.id).sessionId), 'Worker startup')
  taskStore = new TaskStore(join(stateDir, 'tasks.sqlite'))
  await assignment(
    'prepare',
    'task-prepare',
    `Mode: 讨论与拆解. The fixture user has already agreed to this decomposition; no unresolved product decisions.
Create one root named Accounts page, one child named Filter accounts and one pure grouping child named Future work. Do not implement code.
Read external.md. Prepare root spec at page-spec.md and Filter accounts spec at filter-spec.md. Register spec references through Task MCP. Leave Future work with no documents.
Current requirement: export filterAccounts(accounts, enabled) from filter.mjs, selecting accounts whose enabled exactly equals the boolean. A fixed render.mjs already renders account IDs; root integration renders the filter result. node --test must verify selection and combined output. Keep input unchanged. Write actual task IDs into specs.`,
  )
  const root = taskStore.getRoot('smoke-router')!,
    children = taskStore.getChild(root.id)
  assert.equal(children.length, 2)
  const filter = children.find((task) => task.title === 'Filter accounts')!,
    group = children.find((task) => task.title === 'Future work')!
  assert.deepEqual(group.documents_ref, [])
  assert.equal(root.documents_ref[0]?.key, 'spec')
  assert.equal(filter.documents_ref[0]?.key, 'spec')
  const original = {
    page: read('page-spec.md'),
    filter: read('filter-spec.md'),
    renderer: read('render.mjs'),
  }
  await assignment(
    'analyze-change',
    'task-prepare',
    `Mode: 分析影响. Root ${root.id}, Filter ${filter.id}. New user proposal: account field changes from enabled:boolean to status:'pending'|'active'|'disabled'; filterAccounts(accounts,status) filters by exact status and renderer still uses id.
Read the tree and current specs using Task tools. Write only impact.md with affected tasks, combined acceptance and suggested changes. Do not modify specs, references, source documents or code. This round does not adopt the proposal.`,
  )
  assert.equal(read('page-spec.md'), original.page)
  assert.equal(read('filter-spec.md'), original.filter)
  assert.equal(read('render.mjs'), original.renderer)
  assert.ok(read('impact.md').length > 100)
  await assignment(
    'adopt-change',
    'task-prepare',
    `Mode: 更新已确认方案. The fixture user now explicitly adopts the status proposal in impact.md for root ${root.id} and Filter ${filter.id} only.
Update page-spec.md and filter-spec.md, append page-changes.md and filter-changes.md with source/user adoption and reasons, register complete spec/changes references for those tasks. Do not modify external.md, render.mjs or Future work.
Acceptance is filtering each of the three exact statuses without mutating input, and rendering filtered IDs using existing render.mjs; implement later. Record your real Assignment ID.`,
  )
  for (const id of [root.id, filter.id])
    assert.deepEqual(
      taskStore
        .getTask(id)!
        .documents_ref.map((r) => r.key)
        .sort(),
      ['changes', 'spec'],
    )
  assert.equal(read('external.md'), external)
  assert.equal(read('render.mjs'), original.renderer)
  writeFileSync(join(workspace, 'filter-result.md'), '# Prior record\nFIXTURE_HISTORY_KEEP\n')
  const execution = await assignment(
    'execute-filter',
    'task-execute',
    `Task ${filter.id} only. Read ${join(workspace, 'filter-spec.md')}. Implement filter.mjs and filter.test.mjs using node:test. Export filterAccounts(accounts,status). Check pending, active, disabled and empty results without mutating inputs. Run node --test.
Append execution and self-check results to ${join(workspace, 'filter-result.md')}, preserving prior history, register result reference while preserving spec/changes. Do not implement the renderer or modify specs, changes, external.md or Future work. Human acceptance has not happened.`,
  )
  assert.match(read('filter-result.md'), /FIXTURE_HISTORY_KEEP/)
  assert.ok(read('filter-result.md').includes(execution))
  execFileSync(process.execPath, ['--test', 'filter.test.mjs'], { cwd: workspace, stdio: 'pipe' })
  assert.equal(taskStore.getTask(filter.id)!.documents_ref.length, 3)
  const review = await assignment(
    'review-results',
    'task-review',
    `Review Filter ${filter.id} against filter-spec.md and root ${root.id} against page-spec.md. Use filter.mjs together with existing render.mjs to verify combined output with all three statuses. You may add page.test.mjs as verification, but do not repair implementation or alter specs.
Append separate review records to filter-result.md (single Task) and page-result.md (combined result), preserving history. Register root result reference while preserving spec/changes. Run node --test; report evidence and limits. No actual Human acceptance exists; state this explicitly. Leave Future work and external.md unchanged.`,
  )
  assert.ok(read('filter-result.md').includes(execution))
  assert.ok(read('filter-result.md').includes(review))
  assert.ok(read('page-result.md').includes(review))
  execFileSync(process.execPath, ['--test'], { cwd: workspace, stdio: 'pipe' })
  assert.deepEqual(taskStore.getTask(group.id)!.documents_ref, [])
  assert.equal(read('external.md'), external)
  assert.equal(read('render.mjs'), original.renderer)
  assert.equal(feedback.filter((m) => m.kind === 'result').length, 5)
  writeFileSync(
    join(dir, 'verification.json'),
    JSON.stringify(
      {
        passed: true,
        workspace,
        root: root.id,
        filter: filter.id,
        group: group.id,
        assignments: engine.store.list('assignment'),
        feedback,
        errors,
      },
      null,
      2,
    ),
  )
  console.log(
    'PASS: preparation, analysis-only, adopted change, scoped execution, separate single/combined review; artifacts retained for review.',
  )
} finally {
  taskStore?.close()
  await runtime.stop()
  if (workerId) {
    const pid = readManifest(join(stateDir, 'workers', workerId, 'manifest.json'))?.pid
    if (pid)
      try {
        process.kill(pid, 'SIGTERM')
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
      }
  }
}

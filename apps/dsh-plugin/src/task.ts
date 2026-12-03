import { readFileSync, accessSync, constants } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { TaskStore, TreeService, type NewTask } from '@dsh-superagent/task'
import type { ExtensionFactory, ExtensionTool } from '@dsh-superagent/superagent'

const refs = z.array(
  z.object({ key: z.enum(['spec', 'changes', 'result']), path: z.string() }).strict(),
)
const content = { title: z.string(), goal: z.string().optional(), documents_ref: refs.optional() }
const node: z.ZodType<NewTask> = z.lazy(() =>
  z.object({ ...content, children: z.array(node).optional() }).strict(),
)
const id = z.object({ taskId: z.string() }).strict()

/** Plugin owns composition. Neither Task nor Superagent imports the other. */
export const createTaskExtension: ExtensionFactory = (context) => {
  const skills = fileURLToPath(new URL('../skills/', import.meta.url))
  const skillFiles = [
    'superagent-router/SKILL.md',
    'superagent-router/references/task-assignment.md',
    'task-prepare/SKILL.md',
    'task-prepare/references/documents.md',
    'task-execute/SKILL.md',
    'task-execute/references/execution-record.md',
    'task-review/SKILL.md',
    'task-review/references/review-record.md',
    ...['task-prepare', 'task-execute', 'task-review'].map(
      (name) => `${name}/references/sources.md`,
    ),
  ]
  for (const file of skillFiles) accessSync(join(skills, file), constants.R_OK)
  const store = new TaskStore(join(context.stateDir, 'tasks.sqlite'))
  try {
    const service = new TreeService(store)
    const tools: ExtensionTool[] = []
    function add<S extends z.ZodObject>(
      name: string,
      description: string,
      schema: S,
      readOnly: boolean,
      run: (args: z.infer<S>) => string,
    ) {
      tools.push({
        name,
        description:
          description +
          (readOnly
            ? ''
            : ' No durable idempotency receipt: if the result is uncertain, read the tree/node before retrying; report ambiguity to the Router.'),
        schema,
        readOnly,
        run: (input) => run(schema.parse(input)),
      })
    }
    add('task_get_tree', 'Read the current Router task tree.', z.object({}).strict(), true, () =>
      service.getTree({ routerId: context.routerId }),
    )
    add(
      'task_get',
      'Read task details, saved Markdown references, absolute paths and suggested paths (not created or registered).',
      id,
      true,
      (args) => service.getTask({ ...args, workspace: context.workspace }),
    )
    add('task_get_ancestors', 'Read ancestors from root to parent.', id, true, (args) =>
      service.getAncestors(args),
    )
    add('task_get_children', 'Read direct children.', id, true, (args) => service.getChildren(args))
    add(
      'task_create_tree',
      'Create the Router tree with optional nested children.',
      z.object({ root: node }).strict(),
      false,
      (args) => service.createTree({ ...args, routerId: context.routerId }),
    )
    add(
      'task_add',
      'Add tasks and optional nested children.',
      z.object({ parentId: z.string(), tasks: z.array(node) }).strict(),
      false,
      (args) => service.addTasks(args),
    )
    add(
      'task_update',
      'Update content; documents_ref replaces all references, [] clears them, omission preserves them. Files are kept.',
      z.object({ taskId: z.string(), patch: z.object(content).partial().strict() }).strict(),
      false,
      (args) => service.updateTask(args),
    )
    add(
      'task_move',
      'Move a subtree within its current tree.',
      z.object({ taskId: z.string(), newParentId: z.string() }).strict(),
      false,
      (args) => service.moveTask(args),
    )
    add(
      'task_remove',
      'Soft-delete a subtree, retaining its records and files.',
      id,
      false,
      (args) => service.removeTask(args),
    )
    return {
      tools,
      routerInstructions: [
        readFileSync(join(skills, 'superagent-router/SKILL.md'), 'utf8'),
        `Router 工作目录：${JSON.stringify(context.workspace)}。用 task_get_tree 查任务树，派工前用 task_get 取得文档绝对路径。`,
        `派工模板：${JSON.stringify(join(skills, 'superagent-router/references/task-assignment.md'))}，组织派工前读取。`,
        ...[
          ['task-prepare', '讨论与拆解、分析影响、更新已确认方案；prompt 必须指定模式'],
          ['task-execute', '按当前说明开发、自检并维护执行记录'],
          ['task-review', '审查单任务或组合结果，区分 Agent review 与 Human 验收'],
        ].map(
          ([name, purpose]) =>
            `${name}：${purpose}。绝对路径：${JSON.stringify(join(skills, name!, 'SKILL.md'))}`,
        ),
        '用 superagent_assign 派工，在正文写明 skill 绝对路径、Task ID、代码工作目录、说明和记录绝对路径、范围及预期结果。',
      ].join('\n\n'),
      workerInstructions:
        'If the assignment specifies a skill path, first read that SKILL.md using native file tools, then the specified task documents. Use the explicit absolute document paths even when your code cwd differs. Maintain only the requested records; save files, register changed references, then report the actual results separately. If any step fails, preserve completed work and report pending items. Reuse the assignment ID to find and complete an existing record before appending; retry uncertain feedback with the same key and content without repeating the work. Report unreadable skill paths; do not change permissions to bypass them.',
      close: () => store.close(),
    }
  } catch (error) {
    store.close()
    throw error
  }
}

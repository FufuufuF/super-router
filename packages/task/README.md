# Task tree

Standalone Task tree logic. The DSH plugin, MCP tools, Superagent dispatch, and runtime Router/session mapping are not connected to this package.

```ts
import { TaskStore, Tree, TreeService } from '@dsh-superagent/task'

const store = new TaskStore('/absolute/path/to/tasks.sqlite')
try {
  const service = new TreeService(store)
  console.log(service.createTree({
    routerId: 'stable-router-id',
    root: {
      title: 'User management',
      goal: 'Manage user accounts',
      children: [{ title: 'User list' }, { title: 'Disable account' }],
    },
  }))
  console.log(service.getTree({ routerId: 'stable-router-id' }))
  const tree = new Tree(store)
  const root = store.getRoot('stable-router-id')!
  console.log(tree.getChild(root.id))
} finally {
  store.close()
}
```

## API and boundaries

`Tree` exposes the seven atomic operations: `createRoot(routerId, input)`, `createChild(parentId, input)`, `deleteTask(taskId)`, `updateTask(taskId, patch)`, `getTask(taskId)`, `getAncestors(taskId)`, and `getChild(taskId)`. Creation inputs include the caller's ID, title, and optional goal. Reads return structured nodes; a missing or deleted node throws `TaskTreeError` with code `TASK_NOT_FOUND`. Deletion returns all removed nodes in preorder, including the specified node.

`TreeService` generates UUIDs and returns Markdown strings with stable IDs. Its methods take a single input object:

| Method | Input |
| --- | --- |
| `getTree` | `{ routerId }` |
| `createTree` | `{ routerId, root: { title, goal?, children? } }` |
| `addTasks` | `{ parentId, tasks: [{ title, goal?, children? }] }` |
| `updateTask` | `{ taskId, patch: { title?, goal? } }` |
| `moveTask` | `{ taskId, newParentId }` |
| `removeTask` | `{ taskId }` |

Create receipts display the created subtree in input order, mapping even identically titled siblings to generated IDs. Add receipts include the existing parent and newly created nodes. Move receipts identify the old and new parents and display the moved subtree under its new parent. Delete receipts enumerate the actual removed nodes. `getTree` returns an explicit empty-tree message when the Router has no active root.

Content patches reject unknown fields, including `parentId` at the service boundary. Atomic `Tree.updateTask` also accepts `parentId`, preserving node identity, content and descendant references. It rejects cycles, moves across trees, reparenting a root, and turning a non-root into a root. Ancestors are returned from root to immediate parent; their content is never inherited or copied automatically.

## Initial implementation choices

The design leaves several details open. This standalone implementation uses these defaults:

- Node content is a required, nonblank `title` and a `goal` string (empty by default). It has no execution status, document version, or review fields.
- `routerId` is supplied by the caller as a stable identity. No workspace path or runtime session ID is inferred. An active root is the Router's binding; a partial unique index enforces one active root per Router.
- Siblings use database insertion order. Moving an existing node retains its original creation order among its new siblings. There is no explicit reorder API.
- Removal soft-deletes the subtree that exists during the transaction. Ordinary reads exclude those nodes. IDs, content, ownership, parent references, and deletion timestamps remain stored. Removing the root releases its active binding, allowing a new tree with new IDs. No restore, root replacement, physical purge, or cascading deletion of other component history is implemented.
- Tree views and receipts use fenced Markdown text, showing titles, goals, hierarchy and IDs. Fences adapt to embedded backticks in content.
- The caller chooses the database path and closes the store. `task_nodes` and `__task_migrations` are isolated from Superagent tables, so storage supports either a separate file or a shared file without deciding plugin integration policy.

## Transactions and extension

`TaskRepository` is the business data-access interface; `TaskStore` implements it with Database, better-sqlite3, and Drizzle. Business logic imports no concrete storage or runtime code. Repository mutation methods are storage primitives; callers use `Tree` to enforce structural rules.

Every mutation operation includes validation, writes, and receipt generation in one synchronous `BEGIN IMMEDIATE` transaction. A failure rolls back the whole call, including previously created nested nodes. Atomic operations are safe independently; when composed, nested transactions use the driver's savepoints on the same connection. Multi-query reads also use a consistent transaction. Do not pass asynchronous callbacks to `atomic`.

Separate service calls commit separately. To keep children while removing their parent, move them explicitly first. Previously moved children remain at their new locations if a later operation fails. SQLite serializes writers, but request idempotency keys, optimistic conflict detection, and retry policies remain future work.

Generate migrations with `pnpm --filter @dsh-superagent/task db:generate`; the workspace `pnpm check` validates migrations, build, types, formatting, and behavior tests.

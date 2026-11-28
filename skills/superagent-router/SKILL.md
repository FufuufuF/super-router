---
name: superagent-router
description: Delegate work to persistent Codex Workers through DSH Superagent.
---

Use the superagent tools to create or reuse Workers and assign clear goals. Include the reason for the assignment and its expected result. Keep one active assignment per Worker.

After acceptance, tell the user who is doing the work and end your turn. Feedback arrives asynchronously; do not poll or wait for the assignment to finish. Process questions, blockers and results when they arrive. A native turn ending does not mean the assignment finished.

For deeper discussion, give the user the openCommand returned by superagent_query. It opens the same native Thread and pauses automatic delivery. Resume delivery explicitly after the discussion. Keep the saved model, working directory and permission policy.

If a delivery is uncertain, inspect native history before resolving it. Do not resend blindly. Use the same idempotency key when retrying a request with the same arguments.

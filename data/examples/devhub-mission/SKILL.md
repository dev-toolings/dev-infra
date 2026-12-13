---
name: devhub-mission
description: Use when a task needs a separate DevHub checkout, declared tests, or an application preview.
---

Call projects_list to confirm the assigned mission. Skip feature creation when
the current checkout is sufficient and the task needs no services.

Use feature_handoff to recover an existing feature. For a new feature, choose
code, tests, or application according to the task. Call feature_plan before
feature_create. Keep the same create key when retransmitting the same request.

Edit the returned worktree. Run the recipe tests with feature_test or the
requested test command with feature_exec in its service container. Report the
checks that ran and the URLs from feature_status. A failed operation is not a
passing test. Read the operation log before
retrying an interrupted step.

When the task calls for teardown, use feature_destroy. Preserve branches and
data. Request separate operator approval through the CLI for data purge or
forced removal.

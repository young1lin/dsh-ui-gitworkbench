---
extends: [feature, bug-fix]
when: Add a feature or fix a bug in Git Workbench.
---

# Git Workbench

## Feature

- **Before** "Trace the affected subsystem." Start at the [business-logic index](../skills/business-logic/index.md) and read the affected domain overview.
- **In** "Verify on the matching surface." Use [gitworkbench-release-checks](../skills/gitworkbench-release-checks/SKILL.md) to select checks for the task diff. Use [gitworkbench-ui-probe](../skills/gitworkbench-ui-probe/SKILL.md) to exercise changed drawer behavior.

## Bug fix

- **Before** "Reproduce it yourself on the matching surface via the driver skill" Read the affected domain from the [business-logic index](../skills/business-logic/index.md). For a drawer bug, use [gitworkbench-ui-probe](../skills/gitworkbench-ui-probe/SKILL.md) to reproduce it.
- **In** "Verify on the same surface." Use [gitworkbench-release-checks](../skills/gitworkbench-release-checks/SKILL.md) to select checks for the task diff, then rerun the original reproduction with the changed build.

If a local probe script is unavailable, drive the same path in the browser using the probe skill's session and fixture rules.

For a local change, stop after verification and report the result. Continue with commits or a pull request when the task includes them.

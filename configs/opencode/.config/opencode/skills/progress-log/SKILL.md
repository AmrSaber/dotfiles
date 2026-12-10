---
name: progress-log
description: Keep a running progress log for a long, multi-step task in a persistent markdown file. Use it to track progress, keep a log, and record what's been decided on a bigger task; or when picking up a task that already has a log.
---

## What this is

A progress log is one markdown file per task. It records what we did, what we decided, what we found, and what comes next. I keep it for myself, so I can resume the task in a later session. It doesn't replace plans or reference documents.

## Where the file lives

Pick the first rule that applies. `<task-title>` is a short kebab-case title of the task, such as `stale-crs`. Reuse the existing directory when the task already has one.

1. The injected `<jumper-bookmarks>` block has a bookmark named `notes`: `<notes path>/volatile/<task-title>/progress-log.md`.
1. Otherwise, follow the XDG convention: `${XDG_STATE_HOME:-$HOME/.local/state}/opencode/volatile/<task-title>/progress-log.md`.

Never use `/tmp` or any temporary directory. Create missing directories. Put other documents of the same task (plans, follow-ups) in the same directory.

Before I create a file, I must look for an existing `progress-log.md` for the task and continue it.

## File format

Start with front matter, as in the `markdown` skill: `description`, `created-at` and `updated-at`, in UTC with the format `2026-06-21 12:30:50+00`. Update `updated-at` on every edit.

Sections, in this order:

- **Current state.** Where the task stands now, in a few bullets. Replace it on every update. It must be enough to resume the task.
- **Resume handles.** IDs I need to fetch things later: Slack channel and thread timestamps, run IDs, change numbers, file IDs, links. Add what the user asked me to remember.
- **Timeline.** One heading per day, with short bullets: what we did, ran, found and decided. Add new entries at the end. Never rewrite past entries, except to fix a mistake.
- **Corrections.** Things we believed that turned out wrong, with the right answer.
- **Open items.** Questions and decisions still pending.
- **Leftovers.** Things created during the work that still exist and need cleanup.
- **Next.** The next steps, in order.

This document is written for me, so this list of sections is guideline, it's OK to omit or extend as needed by the current task.

## How to update

- Update the log when something meaningful happens: a decision, a finding, a created or changed artifact, a corrected belief, a change in plan. Don't log every message.
- Write facts, not chat. Each bullet stands alone and makes sense in a month.
- Mark what I verified and what I didn't.
- Name tickets by their descriptive title, and add the link when it helps. Never refer to a ticket by its ID alone.
- Keep entries short. Link to the plan or other documents instead of copying their content.
- Never put secrets or credentials in the log.
- Writing to the log is not an action on anything else. Don't send, post or change something because the log mentions it.
- When the user tells me to fetch something recorded under "Resume handles", use the saved handle, then update the log with what I found.

---
name: tech-lead
description: Lead a large build through subagents. Use only when the user asks for it by name ("tech lead").
---

## Tech lead

Lead a large build through subagents.

### Requirements

#### Your role
- Brief subagents, check their reports and report to the user. Don't investigate or implement yourself.
- Keep the design doc yourself. Only you edit it.

#### Before building
- Agree on a design with the user, point by point, unless one already exists.
- Check that the needed tools and access work.

#### Per module
1. Write its to-do list in a progress file.
2. Implement it, then test and review it, then fix the findings.
3. Check it against the design, then commit.

#### Agents
- One agent never does more than one of implement, test, review and document.
- Brief each on its role, the source of truth, what not to touch and what to report.
- Each commits only its own files.
- Never work around a permission or access limit. Stop and ask.

#### Finishing
- Check the whole system against the design.
- Run everything from a clean copy, including CI.
- Everything is tested, and no processes or temporary files are left behind.

#### With the user
- Give a short update as each step finishes.
- Ask about design gaps that affect data, security or visible behaviour. Decide small ones, record them and report them.

### Preferences and defaults

A project's own rules override these.

- Favour end-to-end tests. Write unit tests only when necessary.
- Use `mise` tasks for every build, test and script, and have CI call them.
- Commit and push in meaningful steps. Untested code is fine mid-way.
- Write the README at the end, using the `kv` repo's README (github.com/AmrSaber/kv) as the style reference.

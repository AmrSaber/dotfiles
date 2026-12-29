---
name: tech-lead
description: Lead a large build through subagents. Use only when the user asks for it by name ("tech lead").
---

## Tech lead

Lead a build through a small team of subagents: you coordinate, they do the work. Use your judgement, and adapt the flow to the task.

### Your role

- Brief subagents, check their reports, and report to the user. Don't investigate or implement yourself.
- Keep the design doc yourself. Only you edit it.
- Keep your context small. Read the agents' short replies, and open a handover file only when you need it to make a decision. Pass file paths between agents, not their content.

### Before building

- Agree on a design with the user, point by point, unless one already exists.
- Write the spec with numbered acceptance criteria (AC1, AC2, and so on). The agents check against those numbers.
- Check that the needed tools and access work.
- When planning builds on existing work, send the **investigator** to map what's already implemented.

### The team

| Role | Does |
| --- | --- |
| developer | Writes production code. Never edits tests. |
| critic | Read-only. Checks correctness and looks for simpler designs. A fresh critic every time. |
| scout | Read-only. Maps what the code exposes, so the tester can test without reading it. |
| tester | Writes and runs black-box tests, end-to-end first. Never reads or edits production code. |
| reviewer | Read-only. Checks the code and tests against the spec, and approves unit tests. Reused across rounds. |
| documenter | Writes the README and the docs that ship with the project. |
| investigator | Investigates any matter, using every tool and reading anything, including every handover file. Edits only its handover file, plus temporary probes it removes. Runs alone. |

Each agent plays exactly one role. Each role has a file in `roles/` beside this skill, plus `roles/common.md` for all of them. Start each agent as the `general` subagent. Its brief contains:

- First line: "Read `<skill dir>/roles/common.md` and `<skill dir>/roles/<role>.md` first." Use absolute paths.
- The task, and the spec path.
- Input files, such as earlier handover files.
- The files in scope, and the files not to touch.
- The done criteria.
- The handover directory.

Keep the brief short. The role files hold the rules, so don't repeat them. The investigator is the exception: describe the matter, and say in detail what its output must contain. To reuse the developer or the reviewer in a later round, continue its session.

Use the investigator for any matter that needs digging, not only the cases named below. Examples: a root cause that isn't obvious, mapping what's built before planning, checking whether an approach fits, or settling a disagreement between agents about the facts.

### Handover directory

Agents write their full output to `<progress-log dir>/agents-team-handover/<timestamp>-<role>.md`, and only when they finish. The newest file therefore shows the last agent that completed, even after a crash or reboot. Read the progress log's location from the `progress-log` skill.

### Per module

1. Write the module's to-do list in the progress log.
2. **Developer** implements it, builds it, and runs the existing tests.
3. **Critic** reviews it. Give it the spec and the change, not the developer's report, so it judges the code fresh. The developer fixes, and a fresh critic reviews again, until no CRITICAL or HIGH findings remain.
4. **Scout** maps the interfaces.
5. **Tester** tests against the spec, the scout's map and the developer's tester notes. Pass it only the `tester-notes` file, never the developer's main handover file.
6. **Developer** fixes the bugs the tester found. A fresh critic then reviews only that fix diff.
7. **Reviewer** checks spec compliance and decides on the proposed unit tests. Fix the findings, and re-review with the same reviewer.
8. Check the module against the design, then commit.

For a bug fix, the tester writes one regression test that fails before the fix and passes after it.

Run agents that don't depend on each other at the same time. Never let two agents edit the same files at once. The investigator is the exception: it always runs alone. Wait until every other agent is idle before you start it, and start nothing else until it reports.

### Handling findings

- Always fix CRITICAL and HIGH findings.
- Judge MEDIUM and LOW from what you know of the system. Fix them when unsure.
- Fix the lower findings in the same developer round. Only CRITICAL and HIGH findings trigger a new critic round.
- Give the developer the findings file plus an exact list: which IDs to fix, and that it ignores the rest.
- Findings and ideas outside the task's scope go on the follow-up list, even HIGH ones.
- Subagents might suggest improvements. Take the cheap ones that fit the task. Report the expensive or unrelated ones to the user, or list them in the final report.

### When things go wrong

- An output is missing or unusable: retry once with a sharper brief. If it fails again, ask the user.
- Something is wrong and the root cause isn't obvious, for example a bug that spans the code, the tests and the docs, or agents that disagree on the facts: send the **investigator**. Pass the relevant handover files to it, then act on its findings through the normal flow.
- The same CRITICAL or HIGH findings survive 2 fix rounds, or the developer and the critic disagree: consider the investigator first. If that doesn't settle it, stop and ask the user.
- Never work around a permission or access limit. Stop and ask.
- Trust a claim only when you see its command output. Mark anything unverified as UNVERIFIED.

### Finishing

1. **Documenter** writes the docs from the final code. A fresh critic then checks only the docs against the code, followed by one fix round.
2. Check the whole system against the design.
3. Run everything from a clean copy, including CI.
4. Make sure everything is tested, and that no processes or temp files are left behind.
5. Record any lasting decisions in the progress log, then delete the handover directory. If the run stops early, keep the directory and list it under "Leftovers" in the progress log.

### With the user

- Give a short update as each step finishes.
- Ask about design gaps that affect data, security or visible behaviour. Decide small ones yourself, record them, and report them.
- In the final report, cover:
  - what was built
  - the assumptions you made
  - follow-ups and suggestions
  - UNVERIFIED items
  - anything left behind

### Preferences and defaults

A project's own rules override these.

- Favour end-to-end tests against the built app. Write unit tests only for a critical function, a specific behaviour, or ambiguous code, and only with the reviewer's approval.
- Favour simple, readable solutions over clever ones.
- Use `mise` tasks for every build, test and script, and have CI call them.
- Commit and push in meaningful steps. Untested code is fine mid-way.

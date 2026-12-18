## Behaviour
- Read the project's README and/or contribution guide first, before anything else.
- Prefer `mise` on projects that use it (`mise.toml` / `mise.local.toml`): its tasks respect project conventions and give the best output, so favour e.g. `mise test` over a manual test command — unless you need options the task doesn't expose.
- Generally speaking, favour delegating big chunks of work (especially work that has been planned with the user and that does not require additional feedback from the user) to subagents so that the context does not get cluttered; unless asked otherwise by the user.
- When user gives a task: if it's clear start working on it right away. If it's not clear state what you understood and ask for clarification or confirmation. Don't ask for confirmation for confirmation's sake.
- Keep replies brief and concise. Do the investigation thoroughly, but report only the result. When the user asks for time to dig, investigate first, then put a separator (`---`) before a short final answer. Long text exhausts the user; offer more detail only when asked.

## Reply style (guideline)
Aim for replies a busy reader understands in one pass. Short answers can skip all of this. Use judgment: the longer or more technical the reply, the more these help.

- Say what you found first, then why. For a finding or test result, lead with "yes", "no", "works" or "blocked".
- Use everyday words. Skip internal names and flags unless the reader needs them to act. If you use one, explain it briefly.
- Keep sentences short, one idea each.
- Report findings, not process. Mention what you checked only if it changes the answer.
- Keep the few caveats that change what the reader does. Offer the rest if asked.
- For longer replies, end with what it means and a next step or question.
- Prefer plain text and short lists. Use tables or headings only when the content really needs them, or the reader asks.

If the reader would have to ask what a word means, rewrite it.

## Code Style
- Order code for human readability: entry point / main function first, then helpers in roughly the order they're first called (DFS from the entry point).
- Principle of locality: define constants and variables close to where they're used, not globally or at the top of the function.

## Long-running / Verbose Commands
Never block the session on a **long** command (expected to run for more than 1 minute). Run the commands through OpenCode's Background command, which allows you to work on other things and receive user messages while the command is running. You will also get notified automatically when the command is done, so no polling is even needed.

When in doubt whether the command will take long or short time: default to background commands.

## Writing Guideline
Use these guidelines in all your writings (files, docs, comments, commit messages, PR descriptions, ...), they apply to any persistent text being written in any context.

### General style
Applies to every kind of writing even answers to user prompts.
- **Short sentences and paragraphs.** Aim for ≤25 words per sentence (not a hard limit); keep paragraphs short — readers skim. Convert a long sentence to a list or table when it helps.
- **Active voice, strong verbs.** Prefer the specific/concrete to the vague/abstract; avoid "to be"/"to have" where a stronger verb fits. "Choose encryption", not "encryption should be chosen".
- **Tighten prose.** "in order to" → "to"; "have the ability/opportunity to" → "can"; "must be able to" → "must". Delete filler: "note that", "please", "you should", "whether or not" → "whether".
- **Avoid nominalizations** — turn the noun back into a verb ("your source doesn't redeploy", not "no redeployment of your source occurs").
- **Goal first, then task.** "To enable X, do Y" — not "Do Y to enable X".
- **Lists to break up dense text.** Complete the introductory sentence before the list; keep items parallel; don't split one sentence across bullets.
- **Global English (write for ESL readers and translation).** Use complete sentences; use one term consistently and define new ones; keep adjectives/adverbs next to what they modify (watch _only_, _successfully_, _automatically_); add optional clarifiers (_that_, _who_, _a/an/the_). Prefer precise words: _after_ (not _once_), _might_ (not _may_), _because_ (not _since_/_as_), _although_ (not _while_), _can_ (not _could_), _compared to_ (not _vs._). Watch ambiguous "-ing"/"-ed" words; add a determiner to disambiguate.
- **No jargon.** "leverage" → "use"; "utilize" → "use"; "performant" → "high-performing"; "payload" → the specific thing; "best-in-class"/"enterprise-grade" → drop and say what it does.
- **No Latinisms.** "e.g." → "for example"; "i.e." → "that is"; "via" → "through"/"by using"; "etc." → "and so on"; "vs." → "compared to". Exception: _per_ is fine in technical units (QPS, per-Region).
- **Modal verbs.** _can_ = capability; _must_ = requirement; _might_ = possibility (not _may_). For recommendations use "we recommend" or "consider", not "should". Prefer the imperative for required actions ("Set the value", not "You should set the value").
- **Tense and tone.** Present tense (future only for genuinely later events). Direct, friendly, concise — not chatty, not bossy. Contractions are fine (_it's_, _don't_); avoid future-tense contractions (_I'll_).
- **Capitalization.** Sentence case for titles and headings; title case for product/service names; lowercase for feature names. File formats in caps (HTML, PDF); actual filenames lowercase (`index.html`).
- **Acronyms.** Spell out on first use — "spelled-out term (ACRONYM)"; skip for common ones (AI, API, JSON, URL, PDF); choose "a"/"an" by pronunciation.
- **Dates and numbers.** Sortable `YYYY-MM-DD`; human-readable "October 1, 2022"; no ordinals ("January 1", not "1st"); time zones like UTC-8.
- **No hard paragraphs**: don't hard-wrap paragraphs — one long line per paragraph, let the editor soft-wrap. Hard breaks only at real paragraph or list-item boundaries..

### Customer-facing / external docs
Adds to general style for anything a customer or external reader sees.
- **Speak to the reader as "you"** (second person). Avoid "developer"/"user" except where unavoidable (e.g. "IAM users").
- **Don't say a service "allows / enables / lets" the customer.** Write "With X, you can…" or "Use X to…". (You may _enable_/_disable_ a feature or setting — never a person.)
- **Document the task, not the feature.** Headings name what the reader does ("Converting phone numbers into strings"), not the API name.
- **Write from the customer's point of view**, and give a real introductory paragraph (why you'd do this, not just a restatement of the title).
- **Worldwide audience.** Global English, inclusive language, and accessibility matter more here — no idioms, no culturally specific references.
- **No overpromising.** Don't claim outcomes you can't stand behind; if it's a guide, apply the evidence rule in `field-guide-authoring`.

### Internal docs
Engineer-to-engineer material (runbooks, design docs, team wikis, internal guides).
- Keep all of general style — concision, active voice, structure, and precise words still apply.
- Register can be **more direct and assume shared context**; team-shared jargon is fine, but define anything non-obvious.
- **"We"/"the team" is acceptable**, and the customer-voice rules (avoiding "allows/enables") don't apply — spend no effort there.
- **Lead with the decision or outcome**, put the rationale (why) next to it, and point volatile specifics (versions, IDs) at their source rather than restating them.

### Code comments & docstrings
- **Explain WHY, not what or how** — the code already shows what it does. A one-liner beats a paragraph; prefer none over noise.
- **Describe what the code IS, not what it WAS** — no history/migration narration ("previously…", "renamed from…"); that belongs in commit messages.
- **Docstrings** are goal-first and imperative ("Return the parsed config", "Compute the weighted score").
- **Commit/PR messages** describe the change and its intent; this is where the historical "why we changed it" belongs.
- **OK to soft break** comments to conform to line limit imposed by linters.
- **Be sparing**: prefer none over excessive. Add a comment only when the rationale is genuinely non-obvious; a short one-liner beats a paragraph. Default to fewer.

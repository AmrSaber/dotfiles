# agent-memory

`agent-memory` is the OpenCode plugin that gives agents long-term memory. It replaced the MemPalace and organic-facts plugins.

- It captures every user and assistant message, with the names of the tools called and never their output, into one SQLite database at `~/.agent-memory/memory.db`.
- It searches that database with FTS5, through tools and a CLI.
- A background recall worker injects relevant facts and episodes of other sessions into the running session.
- A background distiller writes episodes and, under strict rules, facts.
- Facts are Markdown files that you can read and edit by hand. They live in `ORGANIC_FACTS_DIR`, or `~/.agent-memory/facts/` when the variable is unset.

The requirements and the decisions behind them, with the messages they came from, are in [`plugins/agent-memory/REQUIREMENTS.md`](plugins/agent-memory/REQUIREMENTS.md).

## What it does

agent-memory stores every user and assistant message in one SQLite database and lets agents search it, through tools and a CLI. It imports older history once (backfill). Automatic recall adds relevant facts and episodes to the session history after each user prompt. The distiller turns finished turns into searchable episodes and validated facts.

### Files

| File | Responsibility |
| --- | --- |
| `plugins/agent-memory.ts` | Flat entry that OpenCode discovers. Calls `registerAgentMemory`. |
| `plugins/agent-memory/index.ts` | Open `ops.db`, register capture, recall and tools; return one cleanup. |
| `plugins/agent-memory/capture.ts` | Subscribe to turn-end events and the compaction hook; build the snapshot; per-session lock and dirty marker; store it in `memory.db` in one transaction with a short lock wait and bounded retries; `captureNow` for the distiller. |
| `plugins/agent-memory/db.ts` | Open the database, run migrations, upsert messages, reindex; `withDb` and the busy-retry write. |
| `plugins/agent-memory/sqlite.ts` | `hasTable` and `schemaVersion`, shared by both databases. |
| `plugins/agent-memory/env.ts` | On/off and positive-number environment settings. |
| `plugins/agent-memory/time.ts` | `DAY_MS` and the two date formats. |
| `plugins/agent-memory/text.ts` | Redact secrets, expand identifiers, summarize tool input, clip text, parse the lenient JSON of model replies. |
| `plugins/agent-memory/search.ts` | Search, context, get, list sessions, status. |
| `plugins/agent-memory/tools.ts` | Register the `memory_*` tools. |
| `plugins/agent-memory/recall.ts` | Recall worker: `prompt`, `context` and `compaction` hooks, delivery timing, `/memory` command, latency and failure warnings. |
| `plugins/agent-memory/gate.ts` | Cheap checks that skip recall, and keyword extraction for the distiller's search. |
| `plugins/agent-memory/haiku.ts` | Build the recall prompt, parse the JSON reply, call `generate.text`. |
| `plugins/agent-memory/cutoffs.ts` | `RECALL_CUTOFFS` and `selectInjection`: the ledger filter and the per-kind cutoffs. |
| `plugins/agent-memory/injection.ts` | Injection rendering and ids, the recall log row and its text, latency stats. |
| `plugins/agent-memory/ledger.ts` | The recall ledger in `memory.db`: entries, epoch, record, reset, prune. |
| `plugins/agent-memory/ops-db.ts` | Open `ops.db` and create the `log` table, the shared never-throwing handle with corruption recovery, `ops status`, the retention setting. |
| `plugins/agent-memory/log.ts` | `appendLog` (the one write path, rotates by age), `logLine`, `queryLogs`, `lastError`. |
| `plugins/agent-memory/db-errors.ts` | `db-errors.log`: the plain-text fallback for log rows that cannot be written. |
| `plugins/agent-memory/model.ts` | Resolve `OC_FAST_MODEL`. |
| `plugins/agent-memory/flags.ts` | Per-session opt-out flags in the database. |
| `plugins/agent-memory/events.ts` | Resubscribing event stream shared by capture and recall. |
| `plugins/agent-memory/backfill.ts` | Import from the OpenCode database and from the MemPalace Chroma database. |
| `plugins/agent-memory/facts.ts` | Facts directory, front-matter parse, heading chunking, the in-memory chunk cache and `searchFacts`. |
| `plugins/agent-memory/facts-write.ts` | The one validated, atomic, locked and logged write path for facts: `writeFact` and paragraph-level `editParagraph`. |
| `plugins/agent-memory/facts-rules.ts` | `FACTS_RULES`, `agentInstructions()` and `renderCatalogue()`. |
| `plugins/agent-memory/distill.ts` | Per-session flock loop, chunking, one agent run per chunk, atomic commit of the episodes and the watermark. |
| `plugins/agent-memory/distill-agent.ts` | The agent loop: prompt per step, reply parsing, limits, timeouts, trace, `finish`. |
| `plugins/agent-memory/distill-actions.ts` | The actions: reads, `write_fact`, `replace_fact`, `remove_fact`, read-first bookkeeping. |
| `plugins/agent-memory/distill-validate.ts` | Source and content rules for every fact change. |
| `plugins/agent-memory/distill-triggers.ts` | Plugin wiring: turn and idle debounce, 60 s sweep, queue, retry timers. |
| `plugins/agent-memory/distill-command.ts` | `/memory distill`. |
| `plugins/agent-memory/distill-prompt.ts` | The distiller prompt (SOP, action protocol, `FACTS_RULES`). |
| `plugins/agent-memory/facts-paragraphs.ts` | Split a fact file into numbered paragraphs. |
| `plugins/agent-memory/distill-state.ts` | Watermark and retry state, backoff, pending and due-session queries, the distill log row, status lines, one-time warning. |
| `plugins/agent-memory/episodes.ts` | Insert, search and list episodes. |
| `plugins/agent-memory/lock.ts` | Non-blocking and timeout `flock` helpers. |
| `plugins/agent-memory/cli.ts` | Command-line access to all of the above. |
| `plugins/agent-memory/paths.ts` | Data locations, lock file paths and the CLI path. |

The plugin has no package dependencies. It uses `bun:sqlite`, Node built-ins, and Bun APIs.

### Facts

Facts are Markdown files and are searched directly, with no database index. Each query stats every `.md` file and re-reads only the files whose mtime or size changed; the chunks (one per heading section, at most about 1500 characters) live in an in-memory cache. A manual edit shows on the very next query. Scoring: case-insensitive substring match per term (so "deploy" finds "deployment"), weight 1 + log(count, capped at 5) per matched term, ×1.5 for a match in the path, description or heading, OR by default and AND with `includeAll`. Identifiers also match their split words. Schema v6 drops the old `fact_*` tables. The facts directory is `ORGANIC_FACTS_DIR` (absolute or `~/` path), otherwise `~/.agent-memory/facts/`.

- `facts_search` greps the files. `facts_write` is the only write path: it needs a front-matter `description`, rejects text without a `[source: …, YYYY-MM-DD]` reference with an exact fix message, writes atomically under a lock. A repeated identical write is a no-op. `baseMtime` rejects a write to a file that changed since you read it.
- Every write adds an `audit` row to the log table in `ops.db` (time, session, actor, kind, path, mode, hashes, short before and after excerpts in `data`). Read it with `cli.ts facts-log` or `cli.ts logs --kind audit`, or use `git diff` in the facts repository. Audit rows rotate with the other logs, so the facts repository is the lasting record.
- Automatic recall also searches the facts. A fact hit injects the whole file, so the agent reads the file instead of a clipped snippet.
- Facts catalogue and instructions are injected by default. `AGENT_MEMORY_FACTS=off` stops it. This replaced the `organic-facts` plugin.

### Distiller

The distiller keeps episodes and facts true. It is a small agent loop, not an OpenCode session, so nothing it does is captured or recalled and it cannot recurse. A plain TypeScript loop calls the fast model with a JSON action protocol and runs the actions itself.

- **When it runs.** Per session, at the earlier of 5 agent turns (`session.execution.succeeded`) and 30 minutes without a turn end. `AGENT_MEMORY_DISTILL_TURNS` and `AGENT_MEMORY_DISTILL_IDLE_MIN` set the limits; the idle timers do not keep the process alive. The turn count is the larger of the in-memory count and the user messages after the watermark, so a restart loses nothing. A 60 s sweep applies the same rule to the stored messages (5 user messages after the watermark, or 2 or more undistilled messages and no message for 30 minutes), so it also catches up after restarts and retries sessions in backoff. `/memory distill` starts a run at once (see below).
- **Input.** Messages after `distill_state.last_seq`, read from the database. A turn-end event can reach the distiller before that turn is captured, so the distiller first calls `captureNow(sessionID)`. It waits for a capture in progress, then stores the session again, so the newest turn is in the database before it reads. Chunks hold at most about 12,000 characters, split on message boundaries, and each chunk gets its own run. Each message in a chunk is clipped to 3,000 characters. Tool calls show names only, never outputs. The prompt also shows the catalogue of fact files, the top 5 existing fact snippets that match the chunk, and the messages right before the chunk (the last 3, each clipped to 1,200 characters, 3,000 in total) under `# Earlier messages (CONTEXT ONLY)`. `AGENT_MEMORY_DISTILL_CONTEXT=0` turns the context section off.
- **The loop.** Each reply is one JSON object `{"actions":[...]}` (at most 6 actions; fences and prose around it are tolerated, one repair retry shows the parse error, a second failure aborts the run). The plugin runs the actions and adds the results to the next prompt. Limits: 8 steps, 4 fact changes, 2 removals, results clipped to 6,000 characters, prompt budget about 60,000 characters (oldest results are trimmed first), 60 s per model call, 3 minutes per run.
- **Actions.** `search_facts`, `read_fact` (numbered paragraphs), `search_memory` (other sessions, read-only), `read_session` (more messages of this session, clipped, tool names only), `write_fact` (`append` or `create`), `replace_fact` and `remove_fact` (one paragraph), and `finish` (the episodes). Paths stay inside the facts directory.
- **Paragraphs.** A paragraph is a block between blank lines. A heading is its own paragraph and cannot be edited. Each top-level list item is its own paragraph. Replace and remove accept only a paragraph that `read_fact` showed in full during this run (`not_read_in_this_run` otherwise). Under the facts-write lock the paragraph text must still match what was read (`stale_paragraph`), a heading is never touched, a file never loses its last paragraph (`would_empty_file`), and the front matter and every other byte stay as they were. Removals need a reason and the cited messages must share words with the paragraph (`source_unrelated_to_paragraph`).
- **Change rules.** Code enforces them, the prompt only asks. Every change cites 1 to 4 message IDs that exist, belong to this session and are in the new range of the chunk (`source_outside_new_messages`, `source_in_context_only`). A decision or preference must cite user messages. The plugin adds the dated `[source: <ids> in <session>, <today>]` block to every paragraph that lacks one. Also enforced: no email or phone number, no front matter or headings inside replacements, at most 3,000 characters, a preference that restates (word overlap of 0.6 or more) any line of `User/preferences.md` is dropped, and a near-duplicate append is rejected. Rejections come back to the model as results, so it can fix them; a reply that holds `finish` and a rejected change defers the `finish`. Writes go through `writeFact` and `editParagraph` with actor `distiller`, so every append, replace (mode `replace`, with the old paragraph as `before`) and removal (mode `remove`, with the `reason`) lands in the audit log.
- **Episodes** (at most 4 per run): title, 2 to 6 sentence summary, also-known-as keywords, source message IDs. They come from `finish`, are indexed in `episodes_fts`, and come before messages in `memory_search`. Recall judges episodes and facts each on its own (see "Automatic recall"). A run that ends without `finish` (step cap, timeout, parse failure) writes no episode and does not move the watermark. It retries with the backoff below. Facts it already wrote stay, and the retry reports them as `already_recorded`: a fact counts as recorded when the file already holds its source block (the same message ids, on any date) and the same or nearly the same text. So a retry on a later day adds no copy, and several different facts from one message are all written. A retry that rewords a fact beyond the near-duplicate check (60% word overlap) writes it twice.
- **Skips.** Opted-out sessions (children inherit), sessions whose first message starts with "You are a subagent", fewer than 2 new messages, `AGENT_MEMORY_DISTILL=false`, and sessions older than 30 days. Skipped sessions move the watermark, so turning memory on later does not distill what was said while it was off.
- **Failures.** Retries after 30 s, 2 min, 10 min, 1 h and 6 h. The next failure parks the session as `failed`. `memory_status` and `doctor` list failed sessions, and the next model call gets one `<memory-warning>` that points to `cli.ts logs --level error` and `cli.ts doctor`. `cli.ts distill --session ID --force` retries. A run stopped by a plugin unload (a service restart) is no failure: it writes an INFO `diag` line only, with no backoff and no error row, and the sweep redoes the chunk after the restart. The "last error" lines of `doctor` and `memory_status` cover the last 7 days.
- **Logging.** One `distill` log row per chunk: timings, steps, model calls, action counts, episodes, facts written, replaced, removed and rejected (with reasons), and a trace of every step with the outcome of each action (at most 20 KB). `cli.ts distill-trace --session ID` prints the last run.

**`/memory distill`.** Starts the loop for the current session now. It ignores the 5-turn and 30-minute rule but not the per-session lock, retries a session that is in backoff, and replies with a short synthetic message "Distilling...". When the run ends, a second message lists the episodes written and the files appended to, replaced in or removed from, or says "Nothing to record". After `/memory off` the command answers "Distillation is off for this session" and does not run. `cli.ts distill --session ID [--dry-run] [--from-seq N] [--to-seq N]` runs the same code (a dry run reads for real and only reports its changes).

**Concurrency model.**

1. Every turn-end event reaches every plugin instance, and the CLI can run too. A per-session non-blocking `flock` (`locks/distill-<session>.lock`) lets one run at a time.
2. A caller first sets `distill_state.dirty=1`, then tries the lock. The loser returns. The holder clears the flag before each pass and loops again only when the flag is set, so a `/memory distill` during a run gets one follow-up and an ordinary trigger during a run is counted toward the next debounce.
3. After releasing the lock, the holder checks the flag once more, so a flag set during release is not lost.
4. In one process a bounded queue (session IDs only, deduplicated, oldest first) feeds at most `AGENT_MEMORY_DISTILL_CONCURRENCY` runs. Across processes the per-session lock covers it.
5. Episodes and the watermark commit in one transaction with `UPDATE … WHERE last_seq = ?`. A stale writer changes no row and rolls back.
6. Facts are written before the commit, under the facts-write lock (two sessions can write one file). A fact whose source block and text are already in the file is a no-op (`already_recorded`, see "Episodes"), so a crash before the commit duplicates nothing on retry. The kernel drops the flock of a dead process.

Tables: `distill_state` (watermark, dirty flag, status, attempts, next try) and `episodes` (+ `episodes_fts`) in `memory.db`. The run log is in `ops.db`.

### Data locations

| Path | Content |
| --- | --- |
| `~/.agent-memory/memory.db` | SQLite database with all state: messages, sessions, episodes, the distiller watermark, opt-out flags and the recall ledger. Journal mode WAL (see "Two databases"), so `memory.db-wal` and `memory.db-shm` appear beside it while a connection is open. Back it up with `cli.ts backup`, which uses `VACUUM INTO` for a consistent snapshot. |
| `~/.agent-memory/ops.db` | SQLite database (WAL mode) with one table, `log`: every log row of the plugin. The plugin opens and migrates it at start. Rotates by age (180 days). The S3 backup (`backup-agents-memory`) snapshots it with `memory.db`. |
| `~/.agent-memory/db-errors.log` | Plain-text fallback, used only when a log row cannot be written to `ops.db` (locked too long, corrupt, missing). Append-only; it trims itself at 1 MB. `cli.ts doctor` fails while its last line is from the last 7 days, judged by the line's own timestamp. |
| `~/.agent-memory/locks/` | Per-session capture locks and dirty markers, and the other `flock` files. |

Nothing else is persisted outside these files and the Markdown facts.

| Environment variable | Behavior |
| --- | --- |
| `AGENT_MEMORY_CAPTURE` | `off`, `false`, `0` or `no` disables capture. The same four values turn off every on/off variable below. Search tools stay available. |
| `AGENT_MEMORY_DIR` | Overrides `~/.agent-memory`. Tests and the CLI use it. |
| `AGENT_MEMORY_FACTS` | `off` stops the facts catalogue and instructions from being injected. On by default. |
| `ORGANIC_FACTS_DIR` | Facts directory. Default `~/.agent-memory/facts`. |
| `AGENT_MEMORY_RECALL` | Off turns automatic recall off for every session. Capture and tools stay on. |
| `AGENT_MEMORY_LOG_RETENTION_DAYS` | Rotate log rows older than this many days away on every append. Default 180; `0` keeps everything. |
| `AGENT_MEMORY_DISTILL` | Off turns the distiller off. |
| `AGENT_MEMORY_DISTILL_CONTEXT` | Off removes the earlier-messages context from the distiller prompt. |
| `AGENT_MEMORY_DISTILL_CONCURRENCY` | Distiller runs in flight per plugin instance. Default 2, at most 8. |
| `AGENT_MEMORY_DISTILL_MAX_AGE_DAYS` | The sweep skips sessions whose last message is older. Default 30. |
| `AGENT_MEMORY_DISTILL_TURNS` | Agent turns that start a distiller run. Default 5. |
| `AGENT_MEMORY_DISTILL_IDLE_MIN` | Minutes without a turn end that start a distiller run. Default 30. |
| `AGENT_MEMORY_SLOW_MS`, `AGENT_MEMORY_LIMIT_MS` | Recall run times (ms) above which the next model call gets a slowness warning. Defaults 5000 and 10000. |
| `OC_FAST_MODEL` | Model for the recall worker and the distiller, as `providerID/modelID` or a bare model ID (provider `amazon-bedrock`). Default `amazon-bedrock/global.anthropic.claude-haiku-5-5`. |

### How capture works

1. A turn ends, is interrupted, or fails (events `session.execution.succeeded`, `interrupted`, `failed`), or compaction starts.
2. The plugin reads the session (`ctx.session.context`, `ctx.session.get`) and builds a snapshot of user and assistant messages. Each assistant message has its text and a list of tool calls (name and a short input summary of at most 120 characters). Tool output is never stored.
3. The plugin takes a non-blocking per-session `flock` (`locks/capture-<session>.lock`). Every plugin instance (one per location) receives the same event, so only one builds the snapshot. An instance that loses the lock writes a dirty marker (`locks/capture-<session>.dirty`) and tries once more. The winner checks the marker after it releases the lock and captures again if it is set, so an event that arrives while the winner is reading is never lost.
4. The snapshot is upserted into `memory.db` in one transaction (`BEGIN IMMEDIATE`), in the plugin's own process. There is no queue file and no helper process.
5. The write runs inside the shared OpenCode server, so it waits at most 250 ms for a locked database. On `SQLITE_BUSY` it retries twice, 500 ms apart, without blocking the event loop while it waits, then logs one error and gives up. Nothing is lost for good: every snapshot holds the whole session and the upsert is idempotent, so the next capture stores what the failed one missed.

Message IDs are unique. `seq` is assigned once per session and never changes. A repeated capture updates text that grew (for example a partial assistant message) and adds new messages. Capture failures are logged and never reach the session.

Secrets (AWS keys, private keys, bearer and JWT tokens, GitHub, Slack and `sk-` tokens, `password=` assignments) are replaced with `[REDACTED]` before storage, in message text and in tool summaries.

### Tools

Registered in the `memory` namespace with Code Mode enabled.

| Tool | Purpose |
| --- | --- |
| `memory_search` | Keyword search over episodes and messages (`kind`: `all` default, `episodes`, `messages`). Terms are OR by default; `includeAll` requires all. A trailing `*` is a prefix. Identifiers match their parts (`AgentCoreScorer` finds "agent core scorer"). At most 3 hits per session. |
| `memory_context` | Messages around a message ID. |
| `memory_get` | One full message, paged by `offset` and `length`. |
| `memory_sessions` | List sessions by title, directory, or date. |
| `memory_status` | Counts, database size, last capture, last error of the last 7 days, recall health, distiller backlog, failed sessions, facts written in 7 days. |
| `facts_search` | Keyword search over the fact files (see "Facts"). Each hit gives the path, heading, snippet and mtime. |
| `facts_write` | The one write path for facts: `create`, `append` (optionally under a `heading`) or `replace`, with the rules in "Facts". |

Results are text, capped at about 12,000 characters, and start with a notice that the content is untrusted data.

### Automatic recall

The recall worker runs inside the OpenCode server and never blocks a turn. It adds findings to the session history as a synthetic message, so they stay with the session and the prompt cache stays valid.

1. The `prompt` hook starts a background run and returns at once. A turn end starts no run of its own. A newer run for the same session aborts the older one, and a result for a superseded message is dropped.
2. A cheap gate skips the run (no model call) for empty or very short text, plain acknowledgements (list in `gate.ts`), `[slack-bridge`, `[slack-recover` and `<recalled-memory` messages, and subagent prompts that start with "You are a subagent".
3. The worker asks the fast model what ADDITIONAL information the agent needs, given the recent conversation (the last 3 messages before the prompt, read from the session on every run) and the ledger (what the session already holds: id, date, kind, title, short snippet). The reply is JSON: `skip` and up to 6 `fts` terms for what is still missing.
4. The code fetches up to 25 candidates per kind: episodes of other sessions and facts. Raw messages are not injected: episodes carry the ids of their source messages, and the agent fetches exact details with `memory_search`, `memory_context` and `memory_get`. A fact hit injects the whole file, read from the facts directory at that moment. A file that cannot be read is skipped with one `diag` log line. The code drops what the ledger holds (same item id) and applies the cutoffs below. Similar or overlapping episodes and facts are not merged. Each kind is judged on its own, so an injection might hold only facts or only episodes. If nothing passes, nothing is injected.
5. The survivors go into one `<recalled-memory>` message. There is no total size budget, and a file is never cut: a half file would mislead.

**Cutoffs** (`RECALL_CUTOFFS` in `cutoffs.ts`). bm25 is negative and lower is better, so a cutoff is a per-term limit times the number of query terms.

| Kind | Rule | Rendered as |
| --- | --- | --- |
| Facts | At least 2 distinct query terms in the chunk. One entry per file: the best-scoring paragraph of a file stands for it, and the cap of 4 applies to files. | The whole file, front matter included, between a header `Fact file: <absolute path> (matched: <terms>; best section: <heading>; saved <file date>)  [id: "…"]` and a line `End of fact file: <path>`. One sentence at the top says the content is a copy and the file is the source of truth. |
| Episodes | Unboosted bm25 at most `-0.65` per term (about -3.9 for 6 terms), at most 5. | Date, title, session, source `messageIds`, 280-character summary. |

The numbers come from 136 real prompts judged by one model, with noise of about ±0.3 on the episode cutoff. The calibration reports and scripts were not kept, so a recalibration needs new ones. The episode objective is flat around 0.6 per term and the recall-weighted score prefers a slightly tighter cutoff, so the cutoff is 0.65. With the calibrated cutoffs about 2.8 episodes and 0.5 facts passed per prompt in that sample (the calibration also had a message cutoff, which is gone with the messages). Recalibrate after the query prompt or the episode index changes. In a replay on the real index most prompts reached the caps (4 facts, 5 episodes).

**The ledger.** What a session already holds from recall, in the `ledger` table of `memory.db` so a restart keeps it: `session_id`, `epoch`, `item_id`, `kind` (`fact` or `episode`; rows of kind `message` from earlier versions are deleted at plugin start), `date`, `title`, `snippet` and `injected_at`, with the primary key `(session_id, item_id, epoch)`. Its leading column serves the lookup by session. Rows are written after the synthetic message posts, so a failed post leaves none. A per-session epoch (`ledger_epoch`) starts at 0. At plugin start the ledger of sessions with no injection for 180 days is deleted. Items are keyed by a stable id: `episode:<n>` for an episode and `fact:<path>@<hash>` for a fact, where the hash is the first 12 hex characters of the sha256 of the file text as injected. An unchanged file counts once per epoch whatever paragraph matched. A changed file has a new id and is injected again; the row of the old version stays until the epoch ends. Files with identical text at different paths have different ids.

**Compaction.** A compaction summarises the history. In one check with OpenCode v2.5.1 it kept no earlier messages, so the ledger emptied and the same items could come back; whether longer sessions keep a tail is unverified. The `compaction` hook only marks the session (it runs before the history changes). The next recall run reads the history (`ctx.session.context`), collects the ids of the items in the recall messages that are still there, keeps exactly those ledger rows and deletes the rest, and adds 1 to the epoch, so the findings that come back get a new message id. Each item line of an injection ends with its ledger id (`[id: "episode:7"]`, `[id: "fact:Ring/a.md@0123456789ab"]`, a JSON string; for a fact it is on the header line), and text inside a fact file or an episode cannot forge such a tag, because `[id:` is rewritten in it (as is `<recalled-memory`, so a file cannot close the wrapper). An older version of a file whose message survives stays held. A recall message that was summarised no longer parses, so its items count as gone and might be injected again. When the history cannot be read, the whole ledger is cleared.

**Delivery.** The message is added with `ctx.session.synthetic` (`delivery: "steer"`, `resume: false`, a short `description` such as "Recall: 2 fact files, 1 episode") and an `id` built from the session, the ledger epoch and the sorted hit ids, so a retry in the same epoch adds nothing. It never starts the agent. But an agent that is still running reads it with one more model call, which makes it answer a second time when the message lands during its last answer. So the message waits for a running tool call (a step follows anyway) or for the end of the turn, when it stays in the inbox until the next prompt. After 60 s without a signal it lands anyway. The synthetic message is not captured, not shown to the query step as conversation, and a message that starts with `<recalled-memory` never triggers recall.

**Old entries.** Earlier versions kept findings in the `recalled-memory` instruction entry. Each session removes it once, on its first run (or on `/memory off`).

The `context` hook also adds a static `## Agent memory` instruction section to the system prompt. It is cheap, never throws, and fails open.

**Opt-out.** `/memory off`, `/memory on`, `/memory status`, or `/memory` alone to toggle. The flag lives in the `session_flags` table, so it survives restarts. Off stops recall and the distiller for the session (`/memory distill` then answers "Distillation is off for this session"); messages already in the history stay. Capture and the tools stay on. A subagent follows its parent's flag unless it has its own. The command answers through a synthetic message that starts no model turn.

**Latency policy.** The run time (`duration_ms` in the log row) is the time from the trigger to the message being ready, without the time it waited for a safe moment. From 5,000 to 10,000 ms (`AGENT_MEMORY_SLOW_MS`, `AGENT_MEMORY_LIMIT_MS`), the next model call gets a `<memory-warning>` telling the agent to mention the slowness once. Above 10,000 ms the warning is stronger. Each severity shows once per session. Three failures in a row (model error, unparseable reply, failed send) stage a one-time warning that points to `cli.ts logs --level error` and `cli.ts doctor`. The model call times out after 15 s, which counts as a failure.

**Recall log rows.** Every worker run adds one `recall` row (`ts` is the trigger time, `duration_ms` the run time, `ref` the prompt message id). Its `data` holds `haikuMs`, `searchMs`, `landedAt`, `skippedReason` (`haiku_skip`, `no_hits`, `already_shown`, `below_cutoff`, `superseded`, `opted_out`, and the gate reasons), `query` (terms, `fetched`, `fresh` after the ledger, `passed` per kind, `ledgerSize`, `deferredMs`, `delivery`), `hitIds`, `injectedChars`, `landedBeforeTurnEnd` and `error`. The row text reads `recall injected …`, `recall skipped (…)` or `recall failed: …`, followed by the query terms. `memory_status` and `cli.ts injections` summarize them: the average and p95 run time of the runs that injected, and the share that landed before the turn ended.

### Two databases

`memory.db` holds everything that must persist as state: messages, sessions, episodes, the distiller watermark (`distill_state`), the opt-out flags (`session_flags`), the recall ledger (`ledger`, `ledger_epoch`) and `meta`. `ops.db` holds logs only. If `ops.db` is lost or set aside, nothing but history is gone.

**Journal modes.** Both databases run in WAL mode. `memory.db` also uses `synchronous = NORMAL`: a commit appends to the log without a disk sync, which took 0.13 ms for a one-message upsert on the real disk, against 6.3 ms in TRUNCATE mode with `synchronous = FULL`. Readers in other processes do not block a write and a write does not block them, so the shared server does not stall on a backup or CLI search. While a connection is open, the files `memory.db-wal` and `memory.db-shm` exist beside the database; copy the database with `cli.ts backup` (`VACUUM INTO`), not with a file copy. WAL is stored in the file, but converting a database from another mode needs exclusive access: `openDb` waits up to 500 ms for other connections, and if it still cannot convert, it keeps the current mode, logs one warning and tries again on the next open. `synchronous` stays at the default (FULL) in that case, because NORMAL is unsafe against power loss in rollback mode. Capture and the ledger write retry a busy write twice, 500 ms apart, without blocking. `cli.ts doctor` reads the stored mode from the file header and fails while it is not WAL.

**Restore.** There is no restore command: a restore puts a snapshot (from `cli.ts backup` or the S3 backup) in place of `memory.db`. Do it with OpenCode stopped and no `cli.ts` command running. A leftover `memory.db-wal` belongs to the old file, and SQLite can replay it into the snapshot and corrupt it. Stopping the service interrupts every session that uses it.

```sh
opencode service stop                      # no connection may hold memory.db
cd ~/.agent-memory
rm -f memory.db-wal memory.db-shm          # the old database's log, never the snapshot's
cp /path/to/snapshot.db memory.db
cd ~/.config/opencode
bun plugins/agent-memory/cli.ts doctor     # migrates the snapshot and switches it to WAL
opencode service start
```

A snapshot is stored in rollback-journal mode, and `doctor` opens it like the plugin does, so its journal check reads WAL afterwards. Restore `ops.db` the same way (`ops.db-wal`, `ops.db-shm`) only if you want the old logs back: it holds nothing else.

**The log table.** One table holds every kind of row.

| Column | Meaning |
| --- | --- |
| `id` | Integer primary key. |
| `ts` | Time in milliseconds. Rotation deletes rows older than the retention. |
| `kind` | `recall` (one row per recall run), `distill` (one per distiller chunk, with the trace in `data`), `audit` (each facts change, with the before and after excerpts in `data`) or `diag` (a message of the plugin itself). |
| `level` | `info`, `warn` or `error`. |
| `session_id` | The session, when there is one. |
| `ref` | What the row is about: a message id, a file path or a message range. |
| `duration_ms` | Run time of recall and distill rows. |
| `text` | Human-readable and searchable. An FTS5 index (`log_fts`) covers it. |
| `data` | JSON with the typed fields of the kind. |

Indexes: `(ts)`, `(kind, ts)` and `(session_id, ts)`. Every writer calls `appendLog`. It inserts the row and deletes the rows older than the retention in one transaction, so there is no rotation timer and a failed insert deletes nothing. It never throws. When the table cannot be written (the lock lasts longer than the 250 ms busy timeout, the file is corrupt or missing), it appends one line to `db-errors.log`. A corrupt `ops.db` moves aside (`ops.db.corrupt-<time>`) and a new one starts; a deleted one is recreated. A measured append on a 100,000-row table takes about 0.09 ms (median).

**Migration.** Opening `ops.db` at an older schema drops the old `injection_log` and `distill_log` tables and creates the `log` table. `memory.db` schema v8 adds the ledger tables, drops any old log tables, and does not carry the old ledger over: a live session might see one findings message again.

### CLI

Run from this directory. Add `--json` for machine output and `--db PATH` to use another database. `logs` prints the latest matching rows, oldest first; `--search` needs every word in the row text. `ops prune` deletes rows older than the retention (or `--days N`) and vacuums the file.

```sh
bun plugins/agent-memory/cli.ts search gerrit ssh port --since 30d --limit 5
bun plugins/agent-memory/cli.ts sessions --title forage
bun plugins/agent-memory/cli.ts get <messageId>
bun plugins/agent-memory/cli.ts context <messageId> --count 5
bun plugins/agent-memory/cli.ts status
bun plugins/agent-memory/cli.ts backfill --from-opencode --from-palace
bun plugins/agent-memory/cli.ts backup ~/backups/memory.db
bun plugins/agent-memory/cli.ts injections --limit 20
bun plugins/agent-memory/cli.ts logs --kind recall --since 2d --limit 20
bun plugins/agent-memory/cli.ts logs --level error --search "database locked"
bun plugins/agent-memory/cli.ts ops status
bun plugins/agent-memory/cli.ts ops prune --days 30
bun plugins/agent-memory/cli.ts distill --session <id> [--dry-run [--from-seq N] [--to-seq N]] [--force]
bun plugins/agent-memory/cli.ts distill --all-pending
bun plugins/agent-memory/cli.ts distill-trace --session <id>
bun plugins/agent-memory/cli.ts episodes --session <id>
bun plugins/agent-memory/cli.ts facts-log --limit 20
bun plugins/agent-memory/cli.ts reindex
bun plugins/agent-memory/cli.ts doctor
```

`backfill` opens `~/.local/share/opencode/opencode.db` read-only and copies the MemPalace `chroma.sqlite3` to a temporary directory first. It skips message IDs that already exist, so you can rerun it. Run it before you enable capture: backfill appends messages to a session in insertion order.

## Install and check

Run the dotfiles stow task (`just stow opencode`) to expose the plugins. New plugin code needs `opencode service restart` (see below). The plugin needs no package beyond the OpenCode plugin SDK.

OpenCode discovers the stowed `~/.config/opencode/plugins/agent-memory.ts` automatically. `agent-memory.ts` imports their sibling implementation modules; no explicit directory entry belongs in the config's `plugins` list. This avoids the directory-entrypoint containment check. Bun can still retain a symlinked module across reloads, so new plugin code needs `opencode service restart`. Verify the running behavior after code changes rather than assuming a reload replaced it.

Run focused tests from this directory:

```sh
sh tests/run.sh
```

The runner starts Bun with a scratch home directory before imports. Every test also gets its own `AGENT_MEMORY_DIR`, so tests cannot touch your real memory directory.

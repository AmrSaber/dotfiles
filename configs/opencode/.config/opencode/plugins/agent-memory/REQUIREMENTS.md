# agent-memory requirements

This file lists what the agent-memory plugin must do and why, so you can check a change against the decisions behind it. Each requirement names the message or session where it was decided. The [README](../../README.md) describes how the code works; this file describes what it must keep doing. Both describe the code as of 2026-12-31.

Most of the design happened from 2026-12-14 to 2026-12-16. A review on 2026-12-31 rebuilt these requirements from the past sessions, checked the code against them, and fixed the gaps listed in [Decisions of 2026-12-31](#decisions-of-2026-12-31).

## How to read this

Each requirement has a status:

- **Firm:** Amr stated it as a decision or instruction.
- **Accepted:** the build agent proposed it and Amr agreed, explicitly ("do it", "LGTM", "agreed") or in a blanket answer ("I accept all the risks and your suggestions", "All good otherwise", "The trade-offs are all acceptable").
- **Agent:** the build agent decided it and wrote it in the README or a facts note. On 2026-12-31 Amr approved all of these choices, so they bind like accepted ones (see below).
- **Discussed:** raised but never decided. These are under [Open questions](#open-questions).

IDs that start with `msg_` are messages and IDs that start with `ses_` are sessions. They are stored in `memory.db`: run `bun plugins/agent-memory/cli.ts get <messageId>` or `context <messageId>` to read one. Message IDs without a session are in session `S` = `ses_d8c24e7ccffeOLe3LqX3rRFxPZ`, which holds nearly every design decision. Times are UTC.

### Key sessions

| Session | Date | Role |
| --- | --- | --- |
| `S` = `ses_d8c24e7ccffeOLe3LqX3rRFxPZ` | 2026-12-14 to 2026-12-16 | All design decisions. Its 17 child sessions hold the build briefs, the most precise written specs. |
| `ses_e5462e638ffeshi8A7oHwGbjSU` | 2026-11-05 | Origin: Amr's needs and the scale wish. |
| `ses_dd3889f50ffeZniQqsOWlQorna` | 2026-11-30 to 2026-12-04 | Schema and tool ideas of an earlier Go design. |
| `ses_e116330c2ffeohcieHruAiH3ts` | 2026-11-18 | Rules of the organic-facts plugin, which agent-memory took over. |
| `ses_d337fbb39ffeQ9Ze95jqNjl8As` | 2026-12-31 | The review: Amr's approval of the build agent's choices and the fix rules. |

## Decisions of 2026-12-31

- **D1.** Every choice the build agent made with Amr is approved, including the slowness warnings at 5 s and 10 s, and recall injecting facts and episodes only (no past messages). Treat them as decisions, not findings. Only docs that still describe older behaviour are findings. Firm. `msg_slack_1798740058_687209` in `ses_d337fbb39ffeQ9Ze95jqNjl8As`.
- **D2.** Before fixing a finding, check whether the behaviour is there for a reason. Don't optimize for scale we don't have: sessions stay small (measured on 2026-12-31: 1,226 sessions and 56,620 messages; median 12 messages per session, p99 611, largest 1,284). Firm. `msg_slack_1798742695_333129` in `ses_d337fbb39ffeQ9Ze95jqNjl8As`.
- **D3.** Keep these requirements with the plugin. Firm. `msg_slack_1798743118_139759` in `ses_d337fbb39ffeQ9Ze95jqNjl8As`.

Following D2, the review skipped the scale findings (capture re-reads the whole session, the 60 s sweep scans all messages, the facts catalogue re-reads the files) and fixed only these:

| Fix | Before | Now | Requirement |
| --- | --- | --- | --- |
| Recall history | Cached after the first prompt, so later queries saw no agent replies | Read from the session on every prompt | R44 |
| Fact heading | The distiller could copy the `(heading, not editable)` label into a heading | The label is stripped | R76 |
| Aborted distill run | A plugin unload counted as a failure, with backoff and an error row | Not a failure; the sweep redoes the chunk | R78 |
| "Last error" | Shown at any age | Only errors of the last 7 days | R82, R110 |
| Retry dedupe | Matched the source block with its date and the model's id order | Ignores the date, sorts the ids, and also needs the same or nearly the same text | R80 |
| Leftovers | Latency buckets at 1 s and 2 s, a constant `trigger` field | Removed | R63, R64 |
| Docs | Instructions, `/memory` reply and README described older behaviour | Updated | R97, R98 |

## Requirements

### General and architecture

- **R1.** Give agents long-term memory that is injected automatically: relevant past knowledge reaches the running agent without it having to search. Firm. `msg_273db1836001fA51y3WqFZffmo`.
- **R2.** One OpenCode plugin in Bun and TypeScript. No Go binary, no MCP server, no sidecar or daemon outside the OpenCode process. Firm. `msg_273f3a966001Qj534DsIhilvoV` ("I prefer something that does not live outside opencode process"), `msg_274556166001RA0ogD5TR2FEyG`, `msg_2745ef6a9001RBWNk0b0SZYARZ` ("Bun is fine").
- **R3.** No package dependencies beyond the OpenCode plugin SDK: `bun:sqlite`, Node built-ins and Bun APIs. Accepted. `msg_2748a38710010anLonIsEwOPa7`, then "All good otherwise" in `msg_274994b56001HXzEhnueBFuo1Z`.
- **R4.** Name `agent-memory`: the flat entry `plugins/agent-memory.ts` plus the directory `plugins/agent-memory/`, in the dotfiles repo. Firm/Accepted. `msg_27488b115001jNK8sfpouxYOoQ`, `msg_2748a38710010anLonIsEwOPa7`.
- **R5.** All data lives in `~/.agent-memory/`. `AGENT_MEMORY_DIR` overrides it for tests and the CLI. Firm. `msg_27488b115001jNK8sfpouxYOoQ`.
- **R6.** The plugin replaces MemPalace and organic-facts and loses none of their features. Every MemPalace reference is removed from the configs, and the backup is replaced. Firm. `msg_27462f8d9001RlNK3VysEzpieX`, `msg_274994b56001HXzEhnueBFuo1Z`, `msg_2756f7fb70018Nt2XJcZyz3esX`. The features to keep are listed in `msg_274631c6a001JhkT862eRT6x1M`:
  - capture on turn end, interrupt, failure and before compaction;
  - a resubscribing event stream with backoff;
  - capture failures never reach the session;
  - facts stay Markdown in `ORGANIC_FACTS_DIR`, and the catalogue and instructions stay;
  - hidden entries, non-Markdown files and symlinked directories stay ignored;
  - an alert path that tells the agent when memory is broken (the old `<mempalace-alert>`, now `<memory-warning>`).
- **R7.** Model calls go through the OpenCode API (`generate.text`), with no credentials of their own. The default model is `global.anthropic.claude-haiku-5-5` on Amazon Bedrock; `OC_FAST_MODEL` overrides it, as `providerID/modelID` or a bare ID that means `amazon-bedrock`. Firm. `msg_2744619d5001mJzVAVN3imN7NK`, `msg_2746ac1b1001kUvjieJxhXtMT8`; ID format Accepted (brief `msg_274eb1f240024v7hquNZoeGbHi`).
- **R8.** Prefer simplicity, but never at the cost of speed or usability. A short start-up delay once a day is fine; a delay on every request is not. Firm. `msg_2744619d5001mJzVAVN3imN7NK`.
- **R9.** No feature flags for new behaviour: replace in place and iterate. Firm. `msg_27b3fa10a001rAJXbeUTjxZU5v`.
- **R10.** Code and tests stay lean: no dead code, single-use helpers merged into the caller, duplicated logic extracted once, and tests that test little or repeat others removed, except tests of critical behaviour. Firm. `msg_27e7ae0f7001D525icM2OcCOTW`. The list of critical behaviour is in brief `msg_27e8c5f38002RsiySf7MR27PEZ` (Accepted).
- **R11.** Old `memory.db` schemas still migrate on open, because an old backup might be restored. Agent. Brief `msg_27e8c5f38002RsiySf7MR27PEZ`.

### Capture

- **R12.** Capture every user and assistant message of every session, as-is, so any detail can be found later. Firm. `msg_274556166001RA0ogD5TR2FEyG`.
- **R13.** Never store tool output. Store the list of tool calls per assistant message: the name and a short input summary of at most 120 characters. Firm (`msg_2745ef6a9001RBWNk0b0SZYARZ`: "skip tool outputs, but store the list"); the length is Agent.
- **R14.** Capture runs when a turn succeeds, is interrupted or fails (`session.execution.succeeded|interrupted|failed`), and before compaction (the compaction hook). Accepted. `msg_274631c6a001JhkT862eRT6x1M`, brief `msg_2749a875f0012jqGrb7SCnWpvy`.
- **R15.** Capture never blocks a turn, and its failures never reach the session. Firm. `msg_2744619d5001mJzVAVN3imN7NK` ("100% agree … nothing is blocked").
- **R16.** Capture inserts the snapshot straight into `memory.db` in one transaction, in the plugin's own process. No spool files, no detached worker, no worker lock. Firm. `msg_27e407aec001dM1gTnwd0gXt9Q`.
- **R17.** A per-session non-blocking `flock` lets exactly one plugin instance capture a given event burst. Firm. `msg_274d720c4001RgsJ4jqGrCWvPJ` ("flock with -n … only one would win and the rest exit cleanly"), kept in `msg_27e407aec001dM1gTnwd0gXt9Q`.
- **R18.** No event is lost to the lock: an instance that loses the lock leaves a dirty marker (`locks/capture-<session>.dirty`), and the winner captures again if the marker is set after it releases the lock. Accepted. Brief `msg_27e4116fc002kM74vy8YAoNSzc` item 3; Amr "all acceptable" in `msg_27e70a94e001iYqJlBcVdR4emK` item 7.
- **R19.** The write runs inside the shared server, so it must not stall it: a 250 ms lock wait, at most two retries 500 ms apart without blocking the event loop, then one error log line. The next full-session snapshot heals a lost write (idempotent upsert). Accepted. Brief `msg_27e4116fc002kM74vy8YAoNSzc` item 2.
- **R20.** Upsert by message ID: `seq` is assigned once per session and never changes, text that grew is updated, the session title and directory are upserted, and `created_at` is set once. Accepted. `msg_22cb73a0b0014p0aPWZRjoozaI` in `ses_dd3889f50ffeZniQqsOWlQorna`, brief `msg_2749a875f0012jqGrb7SCnWpvy`.
- **R21.** Redact secrets on insert, in message text and tool summaries: AWS keys, private keys, bearer and JWT tokens, GitHub, Slack and `sk-` tokens, and `password=` assignments become `[REDACTED]`. Accepted. `msg_2748a38710010anLonIsEwOPa7`, "All good otherwise" in `msg_274994b56001HXzEhnueBFuo1Z`; pattern list in brief `msg_2749a875f0012jqGrb7SCnWpvy`.
- **R22.** The distiller can force a fresh capture before it reads (`captureNow`), which waits for a capture in progress. Agent. Brief `msg_27e4116fc002kM74vy8YAoNSzc` item 4.
- **R23.** Capture is independent of the distiller and of `/memory off`: it runs after every turn whatever the distiller timers say. Firm. `msg_2798e980a001t44CWD0EFRdkk5` Q1, `msg_27e313450001X7KauwYXMjdYtv`.
- **R24.** `AGENT_MEMORY_CAPTURE=off` (also `false`, `0`, `no`) turns capture off everywhere; the search tools stay available. Agent. Brief `msg_2749a875f0012jqGrb7SCnWpvy`.
- **R25.** Recall's synthetic messages and the distiller's work are never captured, so recall cannot find its own output and nothing recurses. Accepted. Brief `msg_27b3ba4250026WIbG82iHvAx9v` item 6, `msg_27b3aa61d001VIdVH3rpu13t5V`.

### Backfill of old history

- **R26.** All past history is imported: OpenCode's own database (`~/.local/share/opencode/opencode.db`, opened read-only, current and legacy tables) and the MemPalace Chroma database (read from a copy), deduplicated by message ID and safe to rerun. Firm/Accepted. `msg_2746ac1b1001kUvjieJxhXtMT8`, `msg_274089005001MjTg7PnfyZKxbv`, `msg_2748a38710010anLonIsEwOPa7` item 4; checked in `msg_27a172782001FlsprKM64lOb92` and `msg_27a18ae8e0017ghDfqVe45toi0`.
- **R27.** Episodes are built only for new sessions. Old sessions get no episodes; their raw messages stay searchable. Firm. `msg_27a18ae390017ZGyHYGu2IrZ1p`.

### Storage

- **R28.** `memory.db` holds all persistent state: sessions, messages, episodes, the distiller watermark and retry state, the opt-out flags, the recall ledger and `meta`. Firm. `msg_27e5095df001it41Z5Q5UpFpHI` ("everything we need to persist stays in our main database").
- **R29.** `ops.db` holds logs only. If it is lost or set aside, only history is gone. Firm. `msg_27992cfea001ekRnZcHqj2aoEA`, `msg_27e5095df001it41Z5Q5UpFpHI`, `msg_27e70a94e001iYqJlBcVdR4emK` item 1.
- **R30.** Nothing else is persisted outside these two files and the Markdown facts, except the `flock` files and capture dirty markers in `locks/` and the `db-errors.log` fallback. Firm. `msg_27e407aec001dM1gTnwd0gXt9Q`, `msg_27e70a94e001iYqJlBcVdR4emK`.
- **R31.** `memory.db` runs in WAL mode with `synchronous = NORMAL`. The rule was TRUNCATE unless WAL shows gains; WAL showed about 50 times faster small commits and no stalls. A database in another mode converts on its first open. If another connection holds it, the open keeps the current mode, logs once and retries on a later open. `doctor` fails while the stored mode is not WAL. Firm. `msg_27e9a75a50010wZTVxqz3zGv13`, `msg_27e9c863c001G8Hf9xGp3dtNHc`; conversion details in brief `msg_27e9cb4580023W6m2GEIScHSKf`.
- **R32.** `ops.db` runs in WAL mode. Firm. `msg_27e70a94e001iYqJlBcVdR4emK` item 5.
- **R33.** `foreign_keys=ON`, and messages cascade-delete with their session. Accepted. `msg_22ca28ddd001LDu14awBCRrmsN` in `ses_dd3889f50ffeZniQqsOWlQorna`.

### Search and tools

- **R34.** Full-text search with SQLite FTS5 only: no vectors, no embeddings. Stable message and episode IDs keep the option to add vectors later. Firm. `msg_2747e2854001rKnS3tBOfeeRFR`, `msg_27488b115001jNK8sfpouxYOoQ` ("we can assess later after some experimentation").
- **R35.** The tokenizer handles prose and code: porter stemming, `_` kept in tokens, and identifiers expanded (`AgentCoreScorer` becomes "agent core scorer", `kg_add` becomes "kg add") for both indexing and queries. Firm/Accepted. `msg_22cc5e48d001GqUIBJnE9cm5Nc` in `ses_dd3889f50ffeZniQqsOWlQorna`.
- **R36.** Search is a keyword bag: each term quoted as a phrase, OR by default and AND with `includeAll`, a trailing `*` as a prefix, bm25 ranking, filters by session, role, date and directory, at most 3 hits per session by default, the current session excludable, and snippets of about 300 characters with IDs for follow-up. Firm/Accepted. `msg_22ca28ddd001LDu14awBCRrmsN` in `ses_dd3889f50ffeZniQqsOWlQorna`.
- **R37.** Agent tools in the `memory` namespace, with Code Mode on: `memory_search` (episodes first, then messages; `kind` filter), `memory_context` (messages around an ID), `memory_get` (a full message, paged), `memory_sessions`, `memory_status`, `facts_search` and `facts_write`. Accepted. `msg_274631c6a001JhkT862eRT6x1M`, `msg_22ca28ddd001LDu14awBCRrmsN`.
- **R38.** Tool results are capped at about 12,000 characters and start with a notice that the content is untrusted data, not instructions. Accepted. Brief `msg_2749a875f0012jqGrb7SCnWpvy`, `msg_273f793d8001SIy0zDXUwggPDZ`.
- **R39.** `memory_status` reports counts, size, last capture, the last error of the last 7 days, recall health, the distiller backlog, failed sessions and facts written in 7 days, so an agent can detect broken memory. Accepted. `msg_274631c6a001JhkT862eRT6x1M`; the 7-day window is D2's fix.

### Recall (automatic injection)

- **R40.** Recall runs in the background and never blocks a turn. A result may land late (mid-turn or after the turn) as long as the agent picks it up at some point. Firm. `msg_2745ef6a9001RBWNk0b0SZYARZ`.
- **R41.** Recall starts only when a user prompt is sent. There is no turn-end run. Firm. `msg_27e1f657b001Ghdoik0SNtk7qd`, `msg_27e202a85001NBrLcPW2KCeFWf`.
- **R42.** Findings join the session history durably as a synthetic message (`delivery: steer`, `resume: false`, a short label such as "Recall: 2 fact files, 1 episode"), not a slot that is rewritten each time. The findings stay with the session, and the prompt cache stays valid. Firm. `msg_27b0e273300150nV3OEDc2cGR8`; mechanism Accepted in `msg_27b0e6ba8001SvYXj6z46Webtd`.
- **R43.** Recall must not change the system prompt when that can be avoided, because each change breaks the prompt cache. Firm. `msg_27b189aa4001z7u7jElsGakU0w`.
- **R44.** The query step asks: given the current conversation and what the session already holds, what additional information is needed? The model sees the last 3 messages before the prompt, read from the session on every prompt so it includes the agent's replies, and the ledger (id, date, kind, title, short snippet). It returns `skip` or up to 6 search terms. Firm (`msg_27b0e273300150nV3OEDc2cGR8`); the term count is Agent; the read on every prompt is D2's fix.
- **R45.** Fetch a larger candidate pool (25 per kind), drop what the ledger already holds, then apply the cutoffs per kind. Firm (`msg_27b0e273300150nV3OEDc2cGR8`); 25 is Accepted (brief `msg_27b3ba4250026WIbG82iHvAx9v`).
- **R46.** Recall injects facts and episodes only. Raw messages are not injected: episodes carry the IDs of their source messages, and the agent fetches exact details with the `memory_*` tools, which still search messages, as does the distiller's `search_memory`. Firm. `msg_27ea18cf00017o7Nc3MIJihUiW` ("let's remove messages, episodes are representative enough"), `msg_27ea855c3001GA6nTB7VPfhCoG`, D1.
- **R47.** Each kind is judged on its own, so an injection might hold only facts or only episodes. If nothing passes, nothing is injected. Firm. `msg_27b16deb3001RGeQG8ctYFFOgj`.
- **R48.** Fact cutoff: at least 2 distinct query terms in the matching section. At most 4 files per injection; paragraph hits of one file collapse into one file entry before the cap. Accepted. Amr first chose "always inject new facts" (`msg_27b16deb3001RGeQG8ctYFFOgj`); the data showed 12% precision (`msg_27b2142cd001s5rJVUCfJ47TgX`), and the 2-term floor went into the agreed cutoffs (`msg_27b3aa61d001VIdVH3rpu13t5V`). The cap of 4 is from `msg_27ebc102a001nsAVmhXZm8vs8r`.
- **R49.** Episode cutoff: unboosted bm25 at most −0.65 per query term, at most 5 per injection. The cutoffs live in one constants object (`RECALL_CUTOFFS`). Firm/Accepted. `msg_27b16deb3001RGeQG8ctYFFOgj`, `msg_27e8372b5001QoxPapX7nfxIvz`, brief `msg_27ea28f3a002o3y8l8150dcsDH`.
- **R50.** No total size budget per injection or per session. Firm. `msg_27b16deb3001RGeQG8ctYFFOgj`, `msg_27ebc102a001nsAVmhXZm8vs8r` ("Do not worry about the context overhead").
- **R51.** A fact hit injects the whole file, front matter included, read at that moment and never cut. A header says what it is and why it came (absolute path, matched terms, best section, file date), and one neutral sentence says that the content is a copy and the file is the source of truth. An unreadable file is skipped with one `diag` log line. Firm. `msg_27eb9e267001mF7ZrRzLn4cvYM`; wording in brief `msg_27ebc5fe7002hsQfu8WXjJbBor`.
- **R52.** Episodes render with date, title, session, source message IDs and a 280-character summary. Agent.
- **R53.** Nothing from the current session is injected. Firm. `msg_27e8372b5001QoxPapX7nfxIvz`. Forks are open (Q6).
- **R54.** The ledger records what a session already holds from recall. It lives in `memory.db` (`ledger`, `ledger_epoch`), so a restart keeps it. A finding in the ledger is never sent again in the same epoch. Rows are written only after the synthetic message posts. Ledger rows of sessions with no injection for 180 days are deleted at plugin start. Firm (`msg_27b08bb3a001Gcysnx5XSpSTXk`, `msg_27e5095df001it41Z5Q5UpFpHI`); details Accepted (brief `msg_27e719cfb002ZzhBg97rD7uZg1`).
- **R55.** Ledger identity: `episode:<n>` for an episode, and `fact:<path>@<hash>` for a fact, where the hash is the first 12 hex characters of the sha256 of the text as injected. A changed file gets a new ID and is injected again; an unchanged file once per epoch; identical files at different paths have different IDs. Similar or overlapping items are not merged. Firm. `msg_27ea855c3001GA6nTB7VPfhCoG` ("similar episodes or facts are acceptable"), `msg_27ebc102a001nsAVmhXZm8vs8r`; format in brief `msg_27ebc5fe7002hsQfu8WXjJbBor`.
- **R56.** Compaction: the hook only marks the session. The next recall run reads the history, keeps exactly the ledger rows whose recall message survives, deletes the rest and adds 1 to the epoch. If the history cannot be read, the whole ledger is cleared; the rebuild never throws. Firm. `msg_27b08bb3a001Gcysnx5XSpSTXk`, `msg_27ea18cf00017o7Nc3MIJihUiW`, brief `msg_27ea28f3a002o3y8l8150dcsDH` item 3.
- **R57.** Each item line carries a machine-readable `[id: "…"]` marker so the rebuild can parse it. Text inside a fact file or an episode cannot forge such a marker or close the `<recalled-memory>` wrapper (`[id:` and `<recalled-memory` are rewritten in it). Accepted. Briefs `msg_27ea28f3a002o3y8l8150dcsDH`, `msg_27eba6142002KlLBkfxxTtmWOA`.
- **R58.** The synthetic message ID is built from the session, the ledger epoch and the sorted hit IDs, so a retry in the same epoch adds nothing. Accepted. `msg_27b0e6ba8001SvYXj6z46Webtd`, brief `msg_27b3ba4250026WIbG82iHvAx9v`.
- **R59.** A message that lands while the agent writes its final answer must not make it answer twice. A finished result waits for a tool call or the end of the turn; at the end of the turn it waits in the inbox for the next prompt. After 60 s without a signal it lands anyway. Agent, found in testing. `msg_27b549f4c001s0lqa6leTX7fE4`.
- **R60.** A newer run for the same session aborts the older one, and a result for a superseded message is dropped. Accepted. `msg_274fc665b0019UicwsFfEBrGiW` ("LGTM").
- **R61.** A cheap gate skips the model call for empty or very short text, plain acknowledgements, Slack-bridge system messages (`[slack-bridge`, `[slack-recover`), messages that start with `<recalled-memory`, and subagent prompts ("You are a subagent"). Accepted (`msg_274fc665b0019UicwsFfEBrGiW`); the list is Agent.
- **R62.** The recall model call times out after 15 s, and a timeout counts as a failure. Agent. Brief `msg_274eb1f240024v7hquNZoeGbHi`.
- **R63.** Latency policy: when the time from trigger to message ready is 5,000 to 10,000 ms, the next model call gets a `<memory-warning>` that tells the agent to mention the slowness once; above 10,000 ms it gets a stronger one. Each severity shows once per session (`AGENT_MEMORY_SLOW_MS`, `AGENT_MEMORY_LIMIT_MS`). Three failures in a row stage a one-time warning that points to `cli.ts logs --level error` and `cli.ts doctor`. Firm since D1. Amr first set 1 s and 2 s (`msg_2744619d5001mJzVAVN3imN7NK`); the build agent moved them to 5 s and 10 s because a Haiku call can't meet 1 s and the worker no longer blocks (`msg_27547177b001uPHzjPekMuap3Y`).
- **R64.** Every recall run writes one `recall` log row: trigger time, run time, prompt message ID, model and search times, skip reason, query terms, fetched, fresh and passed counts per kind, ledger size, hit IDs, injected size, whether it landed before the turn ended, and the error. `memory_status` and `cli.ts injections` show the average and p95 run time and the share that landed before the turn ended. Accepted. Proposed in `msg_2745ef6e2001fEx7ANynqdvczI`, accepted by `msg_27462f8d9001RlNK3VysEzpieX`; the field list is Agent.
- **R65.** The `context` hook adds a static `## Agent memory` instruction section. It is cheap, never throws, and fails open. Accepted. Brief `msg_274eb1f240024v7hquNZoeGbHi` item 3.
- **R66.** Each session removes the `recalled-memory` instruction entry of the older plugin version once. Agent. Brief `msg_27b3ba4250026WIbG82iHvAx9v` item 1.
- **R67.** `AGENT_MEMORY_RECALL=off` turns recall off for every session; capture and tools stay on. Agent. Brief `msg_274eb1f240024v7hquNZoeGbHi`.

### Distiller and episodes

- **R68.** The distiller is a small, controlled agent loop, not an OpenCode session: nothing it does is captured or recalled, so it cannot recurse. It calls the fast model with a JSON action protocol. Firm. `msg_27b3aa61d001VIdVH3rpu13t5V`, `msg_27b3fa10a001rAJXbeUTjxZU5v`.
- **R69.** It uses Haiku (small, fast, cheap); slightly lower quality is acceptable. Firm. `msg_27b3fa10a001rAJXbeUTjxZU5v`.
- **R70.** A session runs at the earlier of 5 agent turns (`session.execution.succeeded`) and 30 minutes without a turn end. `AGENT_MEMORY_DISTILL_TURNS` and `AGENT_MEMORY_DISTILL_IDLE_MIN` override them. The idle timer restarts at each turn end, and any run resets the turn count. Firm (`msg_27b3aa61d001VIdVH3rpu13t5V`); timer semantics Accepted (`msg_27e2756b3001lqMAHVCg9docXH`, `msg_27e276ee70016rg2kdDO5efiFL`, `msg_27e313450001X7KauwYXMjdYtv`).
- **R71.** A restart loses nothing: the turn count is rebuilt from the user messages after the watermark, and a 60-second sweep applies the same rule to stored messages (5 user messages after the watermark, or 2 or more undistilled messages and 30 minutes without a message). It also retries sessions in backoff. Accepted. Brief `msg_27b40b83e002Z3ZZapDnfOSiJg` item 1, `msg_27a1aa906001WPF7GKHZvV3sSP`.
- **R72.** `/memory distill` starts a run for the current session at once. It ignores the debounce but not the per-session lock, and replies "Distilling..." and later a short result (episodes; files appended to, replaced in or removed from; or "Nothing to record"), both as synthetic messages that start no turn. After `/memory off` it answers "Distillation is off for this session". Firm (`msg_27b3fa10a001rAJXbeUTjxZU5v`); details Accepted (brief `msg_27b40b83e002Z3ZZapDnfOSiJg` item 2).
- **R73.** Input: the messages after the session watermark, in chunks of about 12,000 characters split on message boundaries, one run per chunk. Each message is clipped to 3,000 characters, and tool calls show names only. Agent/Accepted. Briefs `msg_27560d8be001kqJ5LWvnNdJxey`, `msg_27b40b83e002Z3ZZapDnfOSiJg`.
- **R74.** Context: the last 3 messages before the chunk (each clipped to 1,200 characters, 3,000 in total) under `# Earlier messages (CONTEXT ONLY)`. Nothing may be recorded from, or cite, context-only messages. `AGENT_MEMORY_DISTILL_CONTEXT=0` turns the section off. Firm (`msg_27a1d9996001aJypVrx7n2KbRv`, proposal `msg_27a1be7500017HuzGmqgHdsZpo`); sizes and switch in brief `msg_27a1e064e002xf6NbzhLZ9cE4Z`.
- **R75.** The loop can search and read facts, search other sessions (read-only), read more of its own session, and look further back when it needs to. Firm. `msg_27b3aa61d001VIdVH3rpu13t5V`.
- **R76.** Actions: `search_facts`, `read_fact` (numbered paragraphs), `search_memory`, `read_session`, `write_fact` (append or create), `replace_fact`, `remove_fact`, and `finish` (carries the episodes). Paths stay inside the facts directory; there is no raw file access. A `(… not editable)` label that the model copies from `read_fact` into a heading is stripped. Accepted. `msg_27b40b856001H7BEwYNg3keFgL`, brief `msg_27b40b83e002Z3ZZapDnfOSiJg` item 3; the label strip is D2's fix.
- **R77.** Limits: 8 steps, at most 6 actions per reply, 4 fact changes and 2 removals per run, results clipped to 6,000 characters, a prompt budget of about 60,000 characters with the oldest results trimmed first, 60 s per model call, and 3 minutes per run. One repair retry on unparseable JSON, then the run aborts. Accepted. Brief `msg_27b40b83e002Z3ZZapDnfOSiJg`.
- **R78.** A run that ends without `finish` writes no episode and does not move the watermark; it retries with backoff. A run that a plugin unload stops (a service restart) is not a failure: it writes an INFO `diag` line only, with no backoff and no error row, and the sweep redoes the chunk. Accepted (`msg_27b40b856001H7BEwYNg3keFgL`); the unload rule is D2's fix.
- **R79.** Episodes: at most 4 per run, each with a title, a 2 to 6 sentence summary, "also known as" keywords and source message IDs. They are indexed in `episodes_fts` and come before messages in `memory_search`. Accepted. `msg_2747e64cd001V0xbSsxxxRhVyP`, `msg_27488b115001jNK8sfpouxYOoQ`, brief `msg_27560d8be001kqJ5LWvnNdJxey`.
- **R80.** Concurrency is handled. Firm (`msg_2756a5d2b0011nzqbH8VQqp1si`); design Accepted (`msg_2756ace4f001AEK4DQye3hKKVy`, brief `msg_2756ace2f001q7MzmhgMeCFkUh`):
  - a per-session non-blocking `flock`; a caller sets `distill_state.dirty=1` before it tries the lock, and the holder loops again while the flag is set, so no trigger is lost;
  - the holder checks the flag once more after it releases the lock;
  - in one process, a bounded, deduplicated queue of session IDs, oldest backlog first, runs at most `AGENT_MEMORY_DISTILL_CONCURRENCY` sessions at once (default 2, at most 8);
  - episodes and the watermark commit in one transaction with a compare-and-set (`UPDATE … WHERE last_seq = ?`), so a stale writer changes nothing;
  - facts are written before that commit, under the facts-write lock. A retry is a no-op (`already_recorded`) when the file already holds the fact's source block (the same message IDs, in sorted order, on any date) and the same or nearly the same text. So a crash before the commit duplicates nothing on a later retry, and several different facts from one message are all written. The date-free match and the text check are D2's fix.
- **R81.** Skips: opted-out sessions (children inherit), subagent sessions (the first message starts with "You are a subagent"), fewer than 2 new messages, `AGENT_MEMORY_DISTILL=off`, and sessions whose last message is older than 30 days (`AGENT_MEMORY_DISTILL_MAX_AGE_DAYS`). Skipped sessions move the watermark, so turning memory on later does not distill what was said while it was off. Agent (brief `msg_27560d8be001kqJ5LWvnNdJxey`); the opt-out skip is Firm (R98).
- **R82.** Failures retry after 30 s, 2 min, 10 min, 1 h and 6 h; the next failure parks the session as `failed`. `memory_status` and `doctor` list failed sessions, and the next model call gets one `<memory-warning>`. Their "last error" lines show only errors of the last 7 days. `cli.ts distill --session ID --force` retries. Agent/Accepted (brief `msg_27560d8be001kqJ5LWvnNdJxey`); the 7-day window is D2's fix.
- **R83.** Right after a restart a location can list no models, so the plugin waits for the model list once before it fails with "Model not found". Agent, found live on 2026-12-15.
- **R84.** One `distill` log row per chunk with timings, steps, model calls, action counts, episodes, facts written, replaced, removed and rejected with reasons, and a trace of every step (at most 20 KB). `cli.ts distill-trace --session ID` prints the last run. Accepted. Brief `msg_27b40b83e002Z3ZZapDnfOSiJg` item 5.

### Facts

- **R85.** Facts stay a collection of Markdown files that Amr can read, search and edit by hand. Firm. `msg_2744619d5001mJzVAVN3imN7NK`.
- **R86.** The facts directory is `ORGANIC_FACTS_DIR` (an absolute or `~/` path), otherwise `~/.agent-memory/facts/`. Firm. `msg_274a3aaf9001IE8knyEabwTcG5`.
- **R87.** No index for facts: search the files directly. Each query stats the `.md` files and re-reads only changed ones (an in-memory cache by path, mtime and size), so a manual edit shows on the very next query. Substring matching, OR by default and AND with `includeAll`, extra weight for a match in the path, description or heading. Firm (`msg_27952db40001r10wQWzePTfM0P`); details Accepted (`msg_2795428c7001dCZ45Ly660wjZ5`, brief `msg_2795428ad002a37gwLa2mYL5lw`).
- **R88.** The distiller writes facts automatically; the running agent does not need to write them by hand. Firm. `msg_2744619d5001mJzVAVN3imN7NK`, `msg_2746ac1b1001kUvjieJxhXtMT8` ("Ideally the agent won't need to update the facts manually now").
- **R89.** Tools for manual reading and writing remain: `facts_search` and `facts_write`. Firm. `msg_2744619d5001mJzVAVN3imN7NK`.
- **R90.** Every automatic fact carries a reference, and the facts agent reuses the organic-facts rules. Firm. `msg_2746ac1b1001kUvjieJxhXtMT8`. In the code, `FACTS_RULES` is the rules text of the distiller prompt, and the agent instructions (R97) are a shorter, separate text with the same source, description and decision rules. Two texts on purpose; see Q13.
- **R91.** `facts_write` is the one write path, and the code enforces its rules:
  - new and replaced files need a front-matter `description` that does not start with "Use when", "Use this to" or "Read when";
  - text without a `[source: …, YYYY-MM-DD]` block is rejected with an exact fix message;
  - paths stay inside the facts directory, end in `.md`, are not hidden and hold no `..`;
  - the write is atomic (a temp file, then a rename) and runs under a lock;
  - `baseMtime` rejects a write to a file that changed since it was read;
  - an identical repeated write is a no-op.

  Accepted. `msg_2747b72eb0017M1so9xXoUS1RA` ("rejected by the write tool, not just by the prompt"), brief `msg_27560d8be001kqJ5LWvnNdJxey` item 2.
- **R92.** Facts include Amr's decisions (short dated entries in the relevant topic file, with the rationale and rejected alternatives when he stated them) and preferences (`User/preferences.md`, extended in place, never a contradiction appended). Only Amr's own message, or his explicit confirmation of a concrete proposal, counts as a source; the code checks that the cited message exists, belongs to the session and is a user message. Firm (`msg_2756a5d2b0011nzqbH8VQqp1si`); strictness Accepted (`msg_2756ace4f001AEK4DQye3hKKVy`).
- **R93.** The code enforces the distiller's change rules. Accepted. `msg_279520a290019U9HFhtSHLK1LR`, brief `msg_2795428ad002a37gwLa2mYL5lw` part B, `msg_27b40b83e002Z3ZZapDnfOSiJg`:
  - every change cites 1 to 4 message IDs that exist, belong to this session and lie in the new range (`source_outside_new_messages`, `source_in_context_only`); decisions and preferences cite user messages;
  - the plugin adds the dated `[source: <ids> in <session>, <today>]` block when a paragraph lacks one;
  - no email address or phone number, no front matter or headings inside replacements, and at most 3,000 characters;
  - a preference that restates a line of `User/preferences.md` (word overlap of 0.6 or more) is dropped, and a near-duplicate append is rejected;
  - rejections go back to the model as results, so it can fix them.
- **R94.** The distiller can correct facts, not only append. It replaces or removes one paragraph that it read in full in the same run. Under the facts-write lock the paragraph must still match (`stale_paragraph`); headings, front matter and every other byte stay; a file never loses its last paragraph; and a removal needs a reason and cited messages that share words with the paragraph. Firm (`msg_27b3aa61d001VIdVH3rpu13t5V`); rules Accepted (`msg_27b40b856001H7BEwYNg3keFgL`).
- **R95.** Every fact write, replace and removal is audited as an `audit` log row with the actor, path, mode, hashes and before and after text. The facts directory is a git repository, and its history is the lasting record. Accepted. `msg_27446ac690011JlU0pEWiAB54j`, `msg_27462f8d9001RlNK3VysEzpieX`, `msg_27e70a94e001iYqJlBcVdR4emK` item 1.
- **R96.** The facts catalogue (the `<organic-facts>` block: the facts directory and one line per file with its path and description, a hint for files without front matter, and a placeholder when there are no facts) and the agent instructions are injected by default through the `context` hook; `AGENT_MEMORY_FACTS=off` stops it. The catalogue is sorted, so it changes only when a file or description changes (prompt cache). Firm. `msg_slack_1795004615_237779`, `msg_slack_1795006558_708809` and `msg_slack_1795011366_819469` in `ses_e116330c2ffeohcieHruAiH3ts`; parity with R6.
- **R97.** The agent instructions say that memory is automatic: facts are written in the background every few turns or when the session goes idle, and relevant facts and episodes of past sessions are recalled. They say to write by hand only when asked or for a finding that must be kept now, how to read facts, the source and description rules, and that the user can stop post-processing with `/memory off`. Firm (`msg_2746ac1b1001kUvjieJxhXtMT8`); text Accepted (brief `msg_27560d8be001kqJ5LWvnNdJxey` item 6).

### Opt-out

- **R98.** An OpenCode command toggles post-processing per session: `/memory off`, `/memory on`, `/memory status`, and `/memory` alone toggles. Off stops recall and the distiller; capture, indexing and the tools stay on. The reply says so: "Memory recall is off for this session, and so is distillation." Firm. `msg_2746ac1b1001kUvjieJxhXtMT8`, confirmed in `msg_2798e980a001t44CWD0EFRdkk5` Q1.
- **R99.** The flag survives restarts (`session_flags` in `memory.db`). Subagent sessions follow their parent's flag unless they have their own. The command answers with a synthetic message that starts no model turn. Accepted. `msg_2747b72eb0017M1so9xXoUS1RA`, brief `msg_274eb1f240024v7hquNZoeGbHi` item 4.

### Logging

- **R100.** All logs go into one `log` table in `ops.db`, with a `kind` column (`recall`, `distill`, `audit`, `diag`), `level`, `session_id`, `ref`, `duration_ms`, a searchable `text` column (FTS5) and JSON `data`, and the indexes `(ts)`, `(kind, ts)` and `(session_id, ts)`. Slightly slow log queries are fine. Firm. `msg_27e444f040016gnS9jotc1kNzq`, `msg_27e5095df001it41Z5Q5UpFpHI`; schema Accepted (`msg_27e50b74f001dsagnHtGjx8ASX`, `msg_27e78cea2001ZA9GZerqdzMUqN`).
- **R101.** One append function serves every writer. In the same transaction it deletes rows older than 180 days (`AGENT_MEMORY_LOG_RETENTION_DAYS`; `0` keeps everything), so rotation needs no timer. It never throws. Firm. `msg_27e444f040016gnS9jotc1kNzq`.
- **R102.** When a log row cannot be written (locked, corrupt, missing), one line goes to `~/.agent-memory/db-errors.log`. The file trims itself, and `doctor` fails while its last line is from the last 7 days, judged by the line's own timestamp. A corrupt `ops.db` moves aside and a new one starts. Firm (`msg_27e70a94e001iYqJlBcVdR4emK` item 2); details Agent.
- **R103.** The old log files (`agent-memory.log`, `facts-writes.log`) and old log tables are retired; their data was migrated where that was simple. Firm. `msg_27e70a94e001iYqJlBcVdR4emK` item 4.
- **R104.** `ops.db` opens and migrates at plugin start, so `doctor` is right after a restart. Firm. `msg_27ea18cf00017o7Nc3MIJihUiW`.

### Backup and restore

- **R105.** Back up with `VACUUM INTO` (a consistent snapshot while in use), never a file copy. Accepted. `msg_2748a38710010anLonIsEwOPa7` item 1.
- **R106.** A cron script outside this repo runs every 8 hours and uploads snapshots of `memory.db` and `ops.db`, one file per database and day, to S3. Firm. `msg_274994b56001HXzEhnueBFuo1Z` ("replace the backup with the new memory"), `msg_27e70a94e001iYqJlBcVdR4emK` item 6.
- **R107.** There is no restore command. A restore stops OpenCode, deletes the old `memory.db-wal` and `memory.db-shm`, copies the snapshot to `memory.db`, runs `doctor` (which migrates the snapshot and switches it to WAL) and starts OpenCode again; the README "Restore" paragraph has the commands. A restore from S3 was tested on 2026-12-15, and the procedure passed every `doctor` check in a scratch directory on 2026-12-31. Agent; the procedure is D2's docs fix.
- **R108.** Keep `~/.mempalace` on disk and one final MemPalace backup in S3. Accepted.

### CLI and diagnostics

- **R109.** A CLI, `bun plugins/agent-memory/cli.ts`, gives terminal access to everything: `search`, `sessions`, `get`, `context`, `status`, `backfill`, `backup`, `injections`, `logs` (kind, level, session, since, search, limit), `ops status`, `ops prune`, `distill` (session, dry run, seq range, force, all pending), `distill-trace`, `episodes`, `facts-log`, `reindex` and `doctor`, with `--json` and `--db`. Accepted. `msg_22cc2f78a001oC2OvtkkMQaQd1` in `ses_dd3889f50ffeZniQqsOWlQorna`, later briefs.
- **R110.** `doctor` checks database integrity, the schema, the journal mode, the distiller, recall and recent errors, and is the first place to look. Stale errors must not linger: its "last error" lines cover the last 7 days. Firm/Accepted. `msg_27ea18cf00017o7Nc3MIJihUiW` ("stale doctor error -> clean it up manually so we don't see it again"); the 7-day window is D2's fix.

### Tests

- **R111.** Tests run with a scratch home and their own `AGENT_MEMORY_DIR`, so they never touch the real memory or facts. Accepted. `msg_2748a38710010anLonIsEwOPa7`.

## Reversed or superseded decisions

| Topic | Earlier | Final state | Where it changed |
| --- | --- | --- | --- |
| Language and shape | Go binary with a CLI and an MCP server | One Bun plugin that registers its tools | `msg_274556166001RA0ogD5TR2FEyG`, `msg_2745ef6a9001RBWNk0b0SZYARZ` |
| Database access | The plugin calls the CLI to insert (`msg_22cc2f78a001oC2OvtkkMQaQd1`) | The plugin writes the database directly | Same as above |
| Vectors | Embeddings plus FTS5 (`msg_2741705e5001rovfmtOZ7JfUDk`) | FTS5 only | `msg_27488b115001jNK8sfpouxYOoQ` |
| Opt-out | "Injection is always on, no need for opt-outs" (`msg_273f3a966001Qj534DsIhilvoV`) | `/memory` per-session toggle | `msg_2746ac1b1001kUvjieJxhXtMT8` |
| Tool output | Store tool results, not indexed (`msg_274556166001RA0ogD5TR2FEyG`) | Never store output; store the tool list | `msg_2745ef6a9001RBWNk0b0SZYARZ` |
| Capture durability | A spool and a detached worker that survives OpenCode closing (`msg_2744619d5001mJzVAVN3imN7NK`) | Direct insert; the next snapshot heals a lost write | `msg_27e407aec001dM1gTnwd0gXt9Q` |
| Recall latency | At most 1 s, a warning from 1 to 2 s, a 2 s hard limit (`msg_2744619d5001mJzVAVN3imN7NK`) | Non-blocking worker; warnings at 5 s and 10 s; a 15 s model timeout | `msg_27547177b001uPHzjPekMuap3Y`, D1 |
| Recall delivery | An instruction entry `recalled-memory`, replaced per update | A durable synthetic message in the history | `msg_27b0e273300150nV3OEDc2cGR8` |
| Recall reuse | Pass the last block and let the model keep parts (`msg_274f6e1c4001d37WmrfReX55E0`) | A ledger of everything injected, plus a "what is still missing" query | `msg_27b0e273300150nV3OEDc2cGR8` |
| Recall cheap path | A no-LLM FTS search in the `context` hook | Removed | `msg_27b549f4c001s0lqa6leTX7fE4` |
| Turn-end recall | A prefetch run 0.3 s after the turn ends | Removed; prompt only | `msg_27e202a85001NBrLcPW2KCeFWf` |
| Recall kinds | Messages, episodes and facts | Facts and episodes only | `msg_27ea18cf00017o7Nc3MIJihUiW`, D1 |
| Recall history | Cached after the first prompt | Read from the session on every prompt | D2 fix |
| Fact cutoff | "Always inject new facts" (`msg_27b16deb3001RGeQG8ctYFFOgj`) | At least 2 distinct matched terms | `msg_27b2142cd001s5rJVUCfJ47TgX`, `msg_27b3aa61d001VIdVH3rpu13t5V` |
| Fact rendering | A paragraph snippet, then a `path › heading` pointer (`msg_27b08bb3a001Gcysnx5XSpSTXk`) | The whole file with a header | `msg_27eb9e267001mF7ZrRzLn4cvYM` |
| Fact cap | 4, then 3 (for size) | 4 | `msg_27ebc102a001nsAVmhXZm8vs8r` |
| Fact ledger ID | `fact:<path>#<ord>`, then path and heading, then `fact:<path>` | `fact:<path>@<hash>` | `msg_27ebc102a001nsAVmhXZm8vs8r` |
| Episode cutoff | −0.6 per term | −0.65 per term | `msg_27e8372b5001QoxPapX7nfxIvz`, brief `msg_27ea28f3a002o3y8l8150dcsDH` |
| Recall text dedupe | Merge hits with similar text | None; similar items are fine | `msg_27ea855c3001GA6nTB7VPfhCoG` |
| Ledger storage | Derived from log rows | A `ledger` table in `memory.db` | `msg_27e5095df001it41Z5Q5UpFpHI` |
| Compaction | Wipe the session's ledger | Rebuild from the surviving recall messages | `msg_27ea18cf00017o7Nc3MIJihUiW` |
| Distiller shape | One Haiku call after every turn end (`msg_2745ef6a9001RBWNk0b0SZYARZ`) | An agent loop at the earlier of 5 turns or 30 minutes idle | `msg_27b3aa61d001VIdVH3rpu13t5V`, `msg_27b3fa10a001rAJXbeUTjxZU5v` |
| Facts per run | 3, then 2 (append only) | Up to 4 changes (write, replace, remove), 2 removals | Brief `msg_27b40b83e002Z3ZZapDnfOSiJg` |
| Aborted distill run | Counted as a failure | No failure; the sweep redoes the chunk | D2 fix |
| Retry dedupe | The whole source block with its date | Sorted IDs without the date, plus a text match | D2 fix |
| Facts index | FTS tables with a 2 s sync throttle | No index; an mtime-keyed in-memory cache | `msg_27952db40001r10wQWzePTfM0P` |
| Logs | Two log files and two log tables, a 90-day prune timer, `ops.db` not backed up | One `log` table in `ops.db`, rotation on append, 180 days, `ops.db` backed up | `msg_27992cfea001ekRnZcHqj2aoEA`, `msg_27e444f040016gnS9jotc1kNzq`, `msg_27e70a94e001iYqJlBcVdR4emK` |
| Facts audit retention | Keep forever (`msg_279917d1f001CcOQ1tS1l1e4ZP`) | Rotates with other logs; git history is the lasting record | `msg_27e70a94e001iYqJlBcVdR4emK` item 1 |
| `memory.db` journal | WAL, then TRUNCATE | WAL with `synchronous=NORMAL` | `msg_27e9c863c001G8Hf9xGp3dtNHc` |
| Recall latency stats | Buckets at 1 s and 2 s, and a constant `trigger` field | Average and p95 only; no `trigger` | D2 fix |
| "Last error" | Any age | The last 7 days | D2 fix |
| Facts injection | Off by default during the parallel run | On by default | Cutover on 2026-12-15 |
| Design document | A separate design note | This file, the README and the facts note | Deleted on 2026-12-16 |

## Non-goals and accepted limits

- **N1.** No vectors or embeddings for now; revisit only with evidence from real use. `msg_27488b115001jNK8sfpouxYOoQ`.
- **N2.** Tool output is never stored, so details that only lived in tool output are gone. `msg_2745ef6a9001RBWNk0b0SZYARZ`.
- **N3.** Code Mode's `execute` hides the inner tool names, so stored tool lists often say only `execute`. `msg_2748a38710010anLonIsEwOPa7` item 3.
- **N4.** No episodes for old sessions. `msg_27a18ae390017ZGyHYGu2IrZ1p`.
- **N5.** No total injection budget. `msg_27b16deb3001RGeQG8ctYFFOgj`, `msg_27ebc102a001nsAVmhXZm8vs8r`. Measured whole-file injections: mean about 18K characters, p95 and max about 42K (`msg_27ec2d576001kWd9DADLM1Nw9Y`).
- **N6.** Similar or overlapping episodes and facts in one recall are acceptable. `msg_27ea855c3001GA6nTB7VPfhCoG`.
- **N7.** Redaction of one-time codes and similar is out of scope; Amr handles leaks himself. `msg_27ea855c3001GA6nTB7VPfhCoG` ("don't worry about redaction").
- **N8.** The facts audit trail rotates and is lost with `ops.db`. `msg_27e70a94e001iYqJlBcVdR4emK` item 1.
- **N9.** Only the next snapshot heals a lost capture write, so the last turn of a session is at risk if no later event fires. `msg_27e3e8765001TQla8DQMbKDGqo`, `msg_27e407aec001dM1gTnwd0gXt9Q`.
- **N10.** The distiller runs only while the OpenCode service runs; the sweep catches up at the next start. `msg_27a1aa906001WPF7GKHZvV3sSP`.
- **N11.** Facts can be wrong. The mitigations are required sources, the audit log and `git diff` review, not a review queue. `msg_27462f8d9001RlNK3VysEzpieX` ("I accept all the risks").
- **N12.** Near-duplicate detection on fact writes is lexical only, so a retry that rewords a fact beyond 60% word overlap writes it twice. `msg_27e9d8641001mgVOQXNcGWaoT0`.
- **N13.** In one check with OpenCode v2.5.1 a compaction kept no earlier messages, so the ledger emptied and the same items could come back; whether longer sessions keep a tail is unverified. A prompt during a running compaction might read the old history, and a restart between a compaction and the next recall loses the rebuild mark. `msg_27eb35669001ulbaCU29V6Q3oZ`.
- **N14.** Retry timers live in memory. A restart drops them, and the periodic sweep picks the sessions up later.
- **N15.** Facts search holds at hundreds of files; at a few thousand (or past about 5 MB) it would need a real index. `msg_2795428c7001dCZ45Ly660wjZ5`.
- **N16.** Without vectors, a paraphrase can miss: "the thing that kept locking up" won't find "palace halted". The query model's synonyms and the episode keywords are the mitigation. `msg_2747e64cd001V0xbSsxxxRhVyP`.
- **N17.** `seq` follows insertion order, so backfilled sessions can have `seq` out of time order. Run the backfill before live capture. `msg_274a7686a001nDWpxMQ6NRbwXW`.
- **N18.** No optimization for scale that real use doesn't show (D2). Capture re-reads and re-processes the whole session at each turn end, the sweep scans all messages every minute, and the facts catalogue reads the fact files on each model call. At the sizes measured on 2026-12-31 each of these costs milliseconds.
- **N19.** The recall cutoffs came from a calibration on 136 real prompts with one judge model. Its reports and scripts were not kept, so a recalibration after the query prompt or the episode index changes needs new ones.

## Open questions

Settled since the first rebuild of these requirements:

- **Q1. Recall kinds.** One message said "only episodes and messages" while another said "remove messages". Settled: facts and episodes (R46, D1).
- **Q2. Latency thresholds.** Settled: 5 s and 10 s (R63, D1).
- **Q4. Scale.** Amr once wanted a few GB searched in a few seconds and said "10gb is real", then "Ignore the 10gb case for the backfill". Settled by D2: no work for scale that real use doesn't show (N18).
- **Q7. Instructions text.** The instructions said that past messages are recalled. Fixed (R97).
- **Q8. Calibration files.** The docs pointed to calibration and design files that no longer exist. Settled: the docs now say they were not kept (N19).
- **Q10. Opt-out wording.** The README said that off stops recall only. Fixed: off stops recall and the distiller (R98).
- **Q11. Recall redaction.** Injected fact text is redacted like search results, so the copy can differ from the file. An agent choice, approved by D1.
- **Q12. Hold-until-tool-call delivery.** An agent choice from testing (R59), approved by D1.

Still open:

- **Q3. Click to see recall content.** Amr asked to click a "Recall" item in the TUI and see its content (`msg_27e1b687e001KBr4g2qeKhxgEY`). Options were given (a verbosity keybind, a TUI plugin); nothing was decided or built.
- **Q5. Session deletion.** The Go design wanted cascade delete "so we can easily delete whole sessions" (`msg_22ca28ddd001LDu14awBCRrmsN` in `ses_dd3889f50ffeZniQqsOWlQorna`). The schema cascades, but no CLI command or tool deletes a session.
- **Q6. Forks.** Nothing from the current session is injected (R53). Whether episodes of a fork, distilled from copied history, can be recalled into the parent, or the other way, was not checked.
- **Q9. Work log in the memory database.** Amr suggested replicating an external work-log tool inside the memory database, with the distiller adding milestones and updating progress logs (`msg_27ef48a3f001dXnj6RcEbZTpOf`, `msg_27ef6fb76001tlcIBTfJr2vpkr`). The session ended before a decision. Not a requirement of the current code.
- **Q13. One rules text (settled 2026-12-31).** R90 asks for one shared rules text. The code keeps two on purpose: `FACTS_RULES` for the distiller and a shorter instructions text for the running agent. Merging them would tell the running agent to record every investigation, against R88 and R97.

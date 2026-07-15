# TRACaPlot loop engineering log

Cadence: ~5 hours per loop (same rhythm as TRACaBot agent control).

## Loop 1 — Foundation & DKG Connection

**Goal:** Get `@TRACaPlot_bot` running and successfully publishing Conversation Artefacts to a DKG v10 Context Graph.

### Plan (scoped)

1. Analyze TRACaBot reuse surface (polling, store, DKG adapter, silent behaviour)
2. Scaffold independent `/root/tracaplot` project (do not destabilize production TRACaBot)
3. Implement minimal Conversation Artefact schema + heuristic extractor
4. Wire DKG client to `tracaplot` Context Graph with SWM publish
5. Silent Telegram polling + command surface only (`/start /help /status /recent /ask`)
6. Unit tests + live demo publish/query verification
7. Start bot process

### Completed

- [x] Project scaffold (`package.json`, config, store, artefacts, dkg-client, telegram, bin)
- [x] Silent-by-default group behaviour (`TRACAPLOT_SILENT_BY_DEFAULT=true`)
- [x] Minimal artefact kinds: `qa`, `announcement`, `decision`, `timeline`, `note`
- [x] DKG adapter 10.0.5 connected; context graph `tracaplot` created
- [x] Live publish of 3 seed artefacts to Shared Working Memory
- [x] SPARQL query returns published artefacts; text search finds grounded hits
- [x] Unit tests: 10/10 passing
- [x] Bot token validated for `@TRACaPlot_bot` (id `8953427029`)

### Verified publish sample

| Kind | Event ID | Graph |
|------|----------|-------|
| qa | `865b4889-ee39-477a-9d65-ff8bb3ada197` | `did:dkg:context-graph:tracaplot/_shared_memory` |
| announcement | `01c2faf8-4ca3-4297-8694-9492f8cea524` | same |
| decision | `7543a99f-a323-4f27-a8b2-5bc033367749` | same |

### Deploy state (end of Loop 1)

- Service: `tracaplot.service` (systemd, enabled, active)
- Working dir: `/root/tracaplot`
- Logs: `/root/tracaplot/tracaplot.log`
- Context graph: `tracaplot` (SWM populated, queryable)

### Remaining / next loop focus (Loop 2)

- Improve artefact extraction quality (reply-thread clustering, less false positives, optional LLM assist)
- Stronger DKG-backed `/ask` answers with provenance snippets
- Richer inline keyboards for recent memory browsing
- End-to-end observe → extract → publish → query test in a private test group
- created-at sorting reliability when compact `dcterms:created` is stored

### Explicit non-goals for Loop 1

- Trust scoring
- Admin settings UI
- Recaps
- Mini App / memory viewer
- Community “teach the bot” flow

## Loop 2 — Core Memory & Querying

**Goal:** Make bot useful for grounded Q&A from its own DKG memory.

### Completed

- [x] Reply-thread Q&A clustering with substantive-answer threshold; question-only messages are not published
- [x] Fewer extraction false positives and no doubled announcement/decision title prefixes
- [x] DKG-backed `/ask` ranking with answer, evidence excerpt, provenance, date, and artefact ID
- [x] Recent-memory kind filters and pagination keyboards
- [x] Reliable `dcterms:created` writes, recent sorting, and deduped paging
- [x] E2E silent observe → extract → publish → explicit ask test
- [x] All SWM text and evidence fields redacted, with publication-boundary defense in depth
- [x] Bot API-realistic two-level reply clustering using stored parent metadata
- [x] Compact and full `dcterms:created` recovery with strict live descending-date gate
- [x] Friendly display taxonomy, emoji menus, memory cards, and DKG value copy
- [x] 20/20 tests and stricter `gate-bot.sh` passing
- [x] Deployed `tracaplot.service` active on 2026-07-14

### Review State

- Silent-by-default group behaviour remains covered by E2E test
- DKG adapter 10.0.5 runtime smoke passed against Context Graph `tracaplot`
- FEEDBACK blockers fixed and deployed; ready for independent deploy review

## Loop 3 — Trust, Settings & Admin Controls

**Goal:** Give community admins safe controls without weakening silent-by-default behaviour.

### Implemented

- [x] SQLite-backed per-chat observation, recap, and topic-filter settings
- [x] Telegram admin or `TRACAPLOT_ADMINS` authorization for `/settings` and callbacks
- [x] Emoji settings keyboard with observation and recap controls
- [x] Local trust points for successfully published contributions and helpful Q&A replies
- [x] Default-off daily/weekly recaps grounded in chat-scoped DKG artefacts
- [x] Per-interval recap claim prevents duplicate or retry-spam posts
- [x] Tests cover admin gate, persistence, recap cooldown, topic filtering, trust, and silent observation
- [x] Group status trust remains community-local; private status may aggregate explicitly
- [x] Recaps query after last successful boundary and remain retryable after empty/query/send failure

## Loop 4 — UX Polish & Memory Viewer

**Goal:** Make DKG community memory visible and let users submit reviewed knowledge without weakening privacy or silent group behavior.

### Implemented

- [x] Responsive read-only memory viewer with kind filters, provenance, created dates, and bounded pagination
- [x] Loopback-only Node server keeps DKG token off browser and exposes allowlisted artefact fields
- [x] `GET`-only API, no-store responses, restrictive browser security headers, and no write route
- [x] DM `/teach question | answer` stores a local `working_memory` draft with `user_teach` provenance
- [x] Only numeric `TRACAPLOT_ADMINS` may publish reviewed teaching with trailing `--publish`
- [x] Existing draft can be promoted without duplicate local event; repeat publish remains idempotent
- [x] Private drafts excluded from `/recent` and `/ask` local fallback paths
- [x] Group `/teach` remains explicit and only directs user to private chat
- [x] Telegram menu, help, cards, and provenance copy polished
- [x] Callback navigation edits one menu message in place and close removes it
- [x] Public command picker reduced to `/start` and `/ask`, with scoped private/admin actions
- [x] Telegram name and profile descriptions configured automatically on startup
- [x] Tests cover draft privacy, authorization, promotion, viewer field allowlist, pagination, and read-only HTTP behavior

### Deploy State

- 33/33 tests and strict `gate-bot.sh` passed
- DKG adapter 10.0.5 live query returned three recent artefacts
- Final deploy `20260714T234258Z` restarted `tracaplot.service`; active with zero restarts
- Viewer live smoke passed with default `127.0.0.1:4187`: HTML/API 200, three DKG records, CSP, `no-store`, and POST 405
- Default viewer port moved to free loopback port 4187 because an unrelated local Docker/nginx service owns 4173

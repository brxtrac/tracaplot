# TRACaPlot Conversation Artefact ontology (Loop 1)

Namespace: `https://tracaplot.org/ontology#` (prefix `tracaplot:`)

## Class

- `tracaplot:ConversationArtefact` — structured community memory unit
- `tracaplot:EvidenceItem` — supporting evidence snippet
- Also typed as `http://dkg.io/ontology#KnowledgeAsset` for DKG lifecycle compatibility

## Core predicates

| Predicate | Meaning |
|-----------|---------|
| `tracaplot:eventId` | Stable artefact id |
| `tracaplot:eventType` | Always `conversation_artefact` |
| `tracaplot:artefactKind` | `qa` \| `announcement` \| `decision` \| `timeline` \| `note` |
| `tracaplot:title` | Short display title |
| `tracaplot:summary` | Canonical summary text |
| `tracaplot:question` | Optional Q side for Q&A |
| `tracaplot:answer` | Optional A side for Q&A |
| `tracaplot:topic` | Topic tags (multi) |
| `tracaplot:confidence` | 0–100 extractor confidence |
| `tracaplot:lifecycleStage` | `working_memory` / `shared_memory` |
| `tracaplot:publicationStatus` | Mirror of lifecycle for operators |
| `tracaplot:provenance` | `telegram_observation` \| `test_seed` \| `user_teach` |
| `tracaplot:sourceExcerpt` | Redacted source excerpt |
| `tracaplot:textFingerprint` | Dedup fingerprint |
| `tracaplot:communityToken` | HMAC community id |
| `tracaplot:actorIdentity` | HMAC telegram user id |
| `tracaplot:hasEvidence` | Link to evidence items |

## Lifecycle

1. Local observe (SQLite WM)
2. Heuristic extract → `conversation_artefact` event
3. Publish to DKG Working Memory + promote/share to **Shared Working Memory**
4. Queryable via SPARQL (`queryRecentArtefacts`, `queryByText`)
5. Later loops: admin review, teach-the-bot, optional Verified Memory

## Privacy

Raw Telegram user IDs, usernames, and chat IDs are **not** written as plain shared triples. HMAC-SHA256 tokens (`hmac:v1:…`) are used with `TRACAPLOT_DKG_PSEUDONYM_KEY`.

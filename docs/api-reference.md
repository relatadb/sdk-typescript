# API reference

This page lists every client the package exports and its main methods. The full signatures and
doc comments ship in the package's type declarations (`dist/*.d.ts`), so your editor shows them
on hover. A generated TypeDoc site is not published yet.

The [SDK overview](https://relatadb.dev/docs/sdks/overview) compares what the Python,
TypeScript and Go SDKs cover.

## `createClient` and `RelataClient`

```typescript
import { createClient } from "@zysec-ai/relata-sdk";

const relata = createClient("http://localhost:9090", {
  bearerToken: process.env.RELATA_API_KEY, // API key, sent as Authorization: Bearer
  defaultPurpose: "analytics",             // default purpose for queries
  timeoutMs: 30_000,                       // per request; 0 = no timeout
  tenant: undefined,                       // 3.0: omit, or "default"
  actingAs: undefined,                     // X-Acting-As
  delegatedBy: undefined,                  // X-Delegated-By
  headers: {},                             // extra headers on every request
  maxRetries: 0,                           // see errors-and-retries.md
  retryBackoffMs: 500,
  pauseRetryBudgetMs: 30_000,              // maintenance-pause resends per call
  maxResponseBytes: 64 * 1024 * 1024,
  adminBaseUrl: undefined,                 // admin listener, for BackupClient
  logger: undefined,                       // silent by default; e.g. new ConsoleLogger("app")
  fetch: undefined,                        // transport override
});
```

`new RelataClient({ baseUrl, ...options })` and `new RelataClient(url)` are equivalent forms.
`close()` zeroizes the key; later calls throw.

| Area | Methods |
|---|---|
| Query | `query`, `queryWithParams`, `select` (builder), `graphql`, `namespace`, `similarImage` |
| Search | `search`, `multiSearch` |
| Writes | `ingest`, `ingestIter`, `ingestDocument`, `ingestDocumentStatus`, `commit`, `appendEvent`, `submitAlert` |
| Schema | `listTypes`, `typeDetail`, `typeLifecycle`, `querySchema`, `registerType`, `deregisterType`, `schemaAlter`, `listEdgeTypes`, `registerEdgeType`, `listTypeDetectConfigs`, `setTypeDetectConfig`, `createSchemaBranch`, `deleteSchemaBranch`, `ontologyMigrate`, `enrichmentRules` |
| Links and graph | `createLink`, `createLinks`, `listLinks`, `deleteLink`, `graphTraverse`, `graphShortestPath`, `graphDijkstra`, `graphPageRank`, `graphCommunity`, `graphSCC`, `graphCycles`, `graphTriangleCount`, `graphNodeSimilarity`, `graphLinkPredict` |
| Rules | `listRules`, `createRule`, `disableRule`, `snoozeRule`, `suppressRule`, `addRuleException`, `getRuleTuning` |
| Identity | `resolveIdentity`, `detectIdentities`, `identityCluster`, `sameIdentity`, `fuseIdentities`, `splitIdentities`, `eraseSubject` |
| Domain operators | `convoyDetect`, `dnsTunnelDetect`, `geofence` |
| Memory verbs | `remember`, `recall`, `forget` (raw routes; prefer [`Memory`](agent-memory.md)) |
| Sessions and export | `sessionDiff`, `sessionCommit`, `sessionDiscard`, `exportData` |
| Node | `health`, `ready`, `status`, `stats`, `version`, `auditCount` |

## Typed clients

Build them with `XClient.fromClient(relata)` to reuse the parent's URL, key, headers, timeout and
retry settings, or construct them with `new XClient({ baseUrl, bearerToken, ... })`.

| Class | Surface |
|---|---|
| `IngestClient` | `bulk` (NDJSON or the synchronous bulk door), `bulkCsv`, `ingestAuto`, `ingestCdr`, `otlpTraces`, `otlpLogs`, `otlpMetrics`, `importStix` |
| `ObjectClient` | `upsert` (queued, or conditional with `expectedVersion` / `ifAbsent`), `typedUpsert`, `batchUpsert`, `get`, `list`, `delete`, `deleteWhere`, `commit`, `changes`, `changePages`, `followChanges` |
| `IngestControlClient` | `checkpoint`, `listContracts`, `getContract`, `putContract`, `contractQuality`, `listQuarantine`, `deleteQuarantine` |
| `FreshnessClient` | `status`, `barrier` (plus the `freshnessHeaders` helper) |
| `SearchClient` | `query` (the typed door behind `namespace().query()`) |
| `VectorClient` | `hybridSearch`, `similarTo`, `knnSearch`, `embed`, `embedBatch` |
| `RagClient` | `query` (`/v1/rag/query`) |
| `StreamingClient` | `queryRows`, `queryArrowRaw`, `watch`, `alerts`, `graphChanges`, `recallStream`, `a2aTaskStream` |
| `Memory` | Agent memory (constructed directly; see [Agent memory](agent-memory.md)) |
| `FilesClient` | `put`, `get`, `head`, `list`, `delete`, `createFolder`, `upload`, `startUpload`, `uploadChunk`, `uploadStatus`, `completeUpload`, `abortUpload`, `mediaContent` |
| `MediaWorkClient` | `list`, `get`, `claim`, `heartbeat`, `complete`, `fail`, `requeue` |
| `TokenClient` | `listSelf`, `selfAudit`, `rotateSelf`, `revokeSelf` |
| `AuditClient` | `count`, `log` |
| `GovernanceClient` | Rules, retention policies, legal holds, WORM policies, alerts |
| `IdentityClient` | `label`, `recordUncertainty`, lookup tables, `eraseSubject` |
| `ResolutionClient` | Rulesets, `run`, `evaluate`, candidates and decisions, `unmerge`, `lookup` |
| `InvestigationClient` | `alertEvidence`, `alertTimeline`, `pivot`, saved searches |
| `EvidenceClient` | `list`, `get`, `replay` |
| `AssertionsClient` | Record, decide, relate and assess assertions; policies |
| `ExtractionClient` | Extraction submissions and decisions, `entitiesExist` |
| `OntologyDefinitionsClient` | Ontology definitions: drafts, validate, publish, migrations, OSSIE import/export |
| `McpClient` | Typed MCP tool wrappers and `callTool` |
| `A2AClient` | A2A tasks, checkpoints and agent card |
| `SystemClient` | Jobs, notification rules, system config and specs |
| `AppPrimitivesClient` | Sequences and the durable job queue |
| `ObservabilityClient` | `observeStream` |
| `BackupClient` | `create`, `list`, `restore`, `restoreStatus`, `waitForRestore`, `compact` (admin listener) |
| `TenantAdminClient` | The caller's own tenant record (`me`) |
| `FeedBrokerClient` | A separately deployed feed broker, at its own URL (`new FeedBrokerClient(...)`) |
| `ClientPool` | Client-side round-robin over several endpoints for `query`, `search`, `health`, `stats`, `version` |
| `CorefResolver` | Session-scoped pronoun resolution over `Memory` |

The package also exports RAG helpers (`runRagAnswer`, `smartRagQuery`, `mmrSelect`,
`synthesize`, ...), identifier validators (`validateEmail`, `validateIban`, ...) and the
`ConsoleLogger` / `NoOpLogger` loggers.

## Subpath exports

| Import | Contents |
|---|---|
| `@zysec-ai/relata-sdk` | Everything above |
| `@zysec-ai/relata-sdk/builder` | The JSON query IR builder (`query`, `pathsBetween`, `graph`, ...) |
| `@zysec-ai/relata-sdk/adapters/langchain`, `/adapters/llamaindex`, `/adapters/langgraph` | [Adapters](adapters.md) |

## Response types

| Type | Fields |
|---|---|
| `QueryResult<T>` | `rows`, `rowCount`, `columns`, `queryId`, `elapsedMs`, `processingTimeMs`, `nextCursor`, `truncated`, `partial`, `provenance`, `graphVersion`, `embedding` |
| `SearchResponse` | `hits`, `total`, `estimatedTotalHits`, `facets`, `facetStats`, `processingTimeMs` |
| `SearchHit` | `id`, `objectType`, `fields`, `score`, `highlights`, `highlightSpans`, `snippet`, `definition` |
| `HealthResponse` | `status`, `profile`, `nodeId` |
| `ReadyReport` | `isReady`, `status`, `reason`, `detail` |
| `StatusResponse` | `profile`, `role`, `queryQuota` |
| `VersionInfo` | `version`, `commit`, `profile`, `schemaVersion`, `features` |
| `IngestDocumentResponse` | `taskId`, `rowsQueued`, `rowsRejected`, `errors`, `queueDepth`, `extensions` |
| `IngestDocumentTaskStatus` | `taskId`, `status`, `rowsTotal`, `rowsWritten`, `rowsDropped`, `dropReasons`, `outcomeUncertain`, `code`, `derivedError`, `retryable`, `writeToken`, `extensions` |
| `EmbeddingFlag` | `mode`, `semantic`, `model`, `reason` |

Most typed-client methods resolve with the server's JSON as a plain object, keeping its
snake_case keys. Errors are listed in [Errors and retries](errors-and-retries.md).

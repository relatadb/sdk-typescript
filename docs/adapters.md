# Agent-framework adapters

The adapters map the memory or checkpoint interface of an agent framework onto Relata, so
governance (purpose, ACL, audit) stays on. Each is a **separate entry point**, not re-exported
from the package root, so importing the core SDK never pulls in a framework.

| Framework | Import | Shape | Built from |
|---|---|---|---|
| LangChain.js | `RelataMemory` from `@zysec-ai/relata-sdk/adapters/langchain` | `BaseMemory`-shaped (duck-typed) | `memory` or `baseUrl` + `purpose` |
| LlamaIndex.TS | `RelataMemory` from `@zysec-ai/relata-sdk/adapters/llamaindex` | `BaseMemoryBlock`-shaped (duck-typed) | `memory` or `baseUrl` + `purpose` |
| LangGraph.js | `RelataCheckpointer` from `@zysec-ai/relata-sdk/adapters/langgraph` | `BaseCheckpointSaver` subclass | `client` or `endpoint` + `token` |

The LangChain.js and LlamaIndex.TS adapters do not import their framework, so they load whether
or not it is installed. There are no TypeScript adapters for CrewAI, AutoGen, AG2, Pydantic-AI
or smolagents; those exist only in the Python SDK.

## Memory-backed adapters

Both memory adapters accept a ready `Memory` as `memory`, or `baseUrl`, `purpose` and an
optional `bearerToken`, from which they build one. Passing your own `Memory` lets you set its
timeout and logger:

```typescript
import { Memory } from "@zysec-ai/relata-sdk";
import { RelataMemory } from "@zysec-ai/relata-sdk/adapters/langchain";

const memory = new Memory("http://localhost:9090", {
  purpose: "agent",
  bearerToken: process.env.RELATA_API_KEY,
  timeoutMs: 30_000,
});
const lcMemory = new RelataMemory({ memory, sessionId: "chat-42", memoryKey: "history", topK: 5 });
// lcMemory.loadMemoryVariables(...), lcMemory.saveContext(...), lcMemory.clear()
```

The LlamaIndex.TS block takes the same `memory` / `baseUrl` options plus `topK`, `id`
(default `"relata-memory"`), `priority` (default `0`) and `isLongTerm` (default `true`), and
exposes `put`, `get`, `getAll` and `reset`. Its `get` returns Relata recall rows
(`{ id, content, confidence, score, ... }`); map them to your framework's message shape.

Both use the semantic-memory model (store, then recall by relevance), the same as
[Agent memory](agent-memory.md).

## LangGraph.js checkpointer

LangGraph checks `instanceof BaseCheckpointSaver`, so this adapter is a real subclass and needs
the optional peer dependencies:

```bash
npm install @langchain/langgraph-checkpoint @langchain/core
```

```typescript
import { createClient } from "@zysec-ai/relata-sdk";
import { RelataCheckpointer } from "@zysec-ai/relata-sdk/adapters/langgraph";

const relata = createClient("http://localhost:9090", { bearerToken: process.env.RELATA_API_KEY });
const checkpointer = new RelataCheckpointer({ client: relata }); // inherits key and timeout
// or: new RelataCheckpointer({ endpoint: "http://localhost:9090", token: process.env.RELATA_API_KEY })
const app = workflow.compile({ checkpointer });
```

`token` is an API key from `relata token create`. Built from `endpoint`, the checkpointer has no
timeout unless you pass `timeoutMs`. It implements `getTuple`, `list`, `put` and `putWrites`,
storing checkpoints through the A2A checkpoint routes. `deleteThread` always throws: the server
has no checkpoint delete route, and checkpoints are evicted oldest-first instead.

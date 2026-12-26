# agent-ops-kit

Zero-dependency Node.js 24 core primitives extracted from a production event-driven multi-agent office automation system (**Feishu Event Connector** + **Incremental Reimbursement Verification & Lease Lock**).

## Architecture

```mermaid
flowchart LR
    Feishu["Feishu Multi-App Events\n(Primary + Secondary Bot)"] --> Claims["SQLite Atomic Group Claims\n(group-claims.mjs)"]
    Claims --> Connector["Feishu Action & Policy Gateway\n(serve.mjs / policy.mjs / cards.mjs)"]
    Connector -->|"Green / Yellow / Red Tier\n+ Approval Digest"| Human["Human-in-the-Loop\nInteractive Card"]
    Human -->|"Approved Batch / Re-check"| Lock["Renewable Lease Lock\n(lease-lock.mjs)"]
    Lock --> Verify["Incremental Verification Index\n(reimburse-verify/index.mjs)"]
    Verify -->|"Untouched localKey"| Reuse["Inherit Prior Sign-Off"]
    Verify -->|"Mutated Item / Connected Component"| Reverify["Targeted Re-Review Queue"]
```

## Packages

### 1. `@agent-ops-kit/feishu-connector` (`packages/feishu-connector/`)

A self-contained, zero-dependency Feishu event & action gateway designed for safe AI agent integration:

- **Strict Policy & Identity Verification (`policy.mjs`, `commands.mjs`)**: Validates app/tenant/chat/sender/generation bindings; blocks forwarded/quoted/edited messages (`updated` flag and `update_time !== create_time`) from triggering control commands such as `/clear`.
- **Tiered Risk Gate & Human-in-the-Loop (`actions.json`, `serve.mjs`)**: Separates read/reply (`green`), reversible reactions with undo receipts (`yellow`), and high-risk financial/external/irreversible operations (`red`, requiring a single-use approval digest before outbound execution).
- **Idempotent Progress Cards (`cards.mjs`)**: Uses recursive canonical key-sorted SHA-256 digests (`cardDigest`) while preserving array order, preventing read-back verification from stalling in `unknown` state when upstream JSON key ordering changes.
- **Credential Isolation (`credentials.mjs`)**: Strips sensitive environment variables from child processes and feeds secrets strictly via `stdin` without shell invocation.
- **Graceful Shutdown & Drain (`serve.mjs`)**: Stops intake cleanly, drains in-flight handlers without interrupting active writes, and tracks `unknown` receipts across restarts in SQLite.
- **Cross-Process Multi-App Deduplication (`group-claims.mjs`)**: WAL-mode SQLite atomic `INSERT OR IGNORE` ownership ledger on `(chat, message_id)` that prevents late secondary bot events from duplicating delivery already handled by the primary session queue.

### 2. `reimburse-verify` (`packages/reimburse-verify/`)

Incremental verification and concurrency protection primitives for multi-source reimbursement pipelines:

- **Page-Number-Agnostic Local Fingerprints (`index.mjs`)**: Computes deterministic `localKey` digests over policy, evidence file digests, split attribution, and connected-component hashes while ignoring layout page shifts—so adding an unrelated expense category does not force re-signing untouched items.
- **Connected-Component Shared-Invoice Invalidation (`index.mjs`)**: Builds an undirected evidence-to-bill graph across shared invoices/itineraries; adjusting any single leg automatically emits linked review items for every coupled leg in the same component.
- **Incremental Multi-Dimension Totals Reconciliation (`index.mjs`)**: Incrementally updates and cross-checks category, month, page, and grand totals against prior indexes.
- **Renewable Exclusive Lease Lock (`lease-lock.mjs`)**: Atomic `wx` filesystem lease lock with background renewal and an explicit `assertHeld()` fencing check to block stale workers from overwriting newer reviews or delivery receipts after lease expiry.

## Quick Start

Requires **Node.js >= 24** (uses built-in `node:sqlite`, `node:crypto`, and `node:test`; zero external npm packages required).

```bash
npm test
```

Inspect connector CLI metadata directly:

```bash
node packages/feishu-connector/cli.mjs list --json
node packages/feishu-connector/cli.mjs describe card.open --json
```

## License

MIT

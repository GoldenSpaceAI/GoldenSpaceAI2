# Smart Memory 2.0

Account memory uses the existing Postgres `user_memory` row. Startup adds nullable `smart_state` and `smart_due` columns and a partial due-date index. Legacy facts remain available and are copied into the structured state on the first write. Existing per-chat notes remain readable and removable. New automated extraction uses the account queue. Chat history and rolling summaries retain their existing lifecycle.

## Release and activation

Account memory and explicit saves work locally without a provider call. Incognito and guest chats have no account memory. Automatic classification is off by default. Before enabling it, review DeepSeek's applicable API terms and data handling, publish the updated privacy notice, and verify the eligibility and permission of each approved user, including guardian permission where required. An account ID in the approval list means the operator has completed those checks. Each approved user must separately opt in from Settings.

- `DEEPSEEK_API_KEY` uses the existing server-side client.
- `SMART_MEMORY_EXTERNAL_ENABLED=true` enables the paid worker for eligible accounts.
- `SMART_MEMORY_APPROVED_ACCOUNTS` takes comma-separated verified GoldenoAI user UUIDs.
- `SMART_MEMORY_PRICING_YEAR` and `SMART_MEMORY_CHINA_HOLIDAYS` identify the reviewed billing year and comma-separated ISO dates for DeepSeek's Chinese public-holiday schedule. Refresh the calendar before rollover. Requests spanning a price change use the lower of the two rates.
- `SMART_MEMORY_BATCH_SIZE` defaults to 6 and accepts 5–10. A partial batch can flush after five minutes.
- `SMART_MEMORY_CONTEXT_BYTES` defaults to 2000 and is bounded at 512–4000.

The existing wallet has one writer backed by a Postgres snapshot. Keep paid extraction on that single wallet-writer instance. Scaling the wallet across replicas requires an atomic shared-wallet writer. The queue itself uses per-account SQL row locks and durable dispatch state. It retries a confirmed HTTP 429 and does not resend a request after an ambiguous response or a worker crash following dispatch. Unreconciled provider usage is left uncharged. An unused hold is released. Ordinary chat continues during extraction errors.

The worker reserves one Media credit before each bounded request. It reconciles only reported usage and retains exact fractional costs in integer nano-USD. Whole credits flow through the existing Media wallet and appear under My Plan. The settings deletion action removes extracted facts, queued excerpts, and conversation notes while retaining original chats and billing history.

Run `npm run test:memory` using the repository's existing PGlite development dependency. Tests mock every provider call.

## Account memory summary

The authenticated /memory page replaces the old settings list. It reads legacy facts from the same account row, keeps them available during migration, and writes the document into the existing smart_state field. An additive summary_due column and partial index let the worker find pending work. There is no separate assistant chat, account, or credit wallet.

The document, versions, batch checkpoint, controls, and outstanding job state synchronize across devices. A direct edit checks the active version. Background jobs discard changes if the document or consent changed, and intermediate jobs contain only bounded excerpts or explicit requests. Deleting the summary clears saved notes and prevents replay of historical messages while keeping the original conversations.

AI processing still requires the existing verified account approval, current pricing calendar, available Media credit, and a separate consent on the memory page. Earlier history is an additional opt-in. The existing worker drains prior queued jobs. New eligible chat turns go to the summary worker. No request is sent for routine eligibility checks and there is no provider fallback.

- MEMORY_SUMMARY_INTERVAL_HOURS defaults to 12.
- MEMORY_SUMMARY_REQUEST_THRESHOLD defaults to 400 qualifying account chat replies.
- The worker uses DeepSeek Flash with thinking disabled and strict token bounds. A confirmed rate-limit response is retried up to twice. An unconfirmed dispatch is never automatically repeated.
- The Settings menu links to /memory. Direct edits and export remain usable when the AI provider is unavailable.

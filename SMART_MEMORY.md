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

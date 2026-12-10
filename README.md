# 🛡️ TailSentinel

**Autonomous Solana long-tail risk-watch agent** — it screens newly-trending Solana pools every day and writes a grounded risk briefing. It does **not** trade, and it never recommends buying anything.

Built for the **Long Tail Hackathon** (Superteam Earn × CoinGecko), 1–15 Dec 2026 · Track: **AI Agents** · $25,000 USDC prize pool.

## What it does

Every run, the agent:

1. Fetches the top trending + newly-created pools on Solana.
2. For each candidate token (up to 10): pulls price, FDV, liquidity and 24h change, token info, and holder concentration — and cross-checks the mint/freeze authority **on-chain** by parsing the SPL mint account via Solana JSON-RPC.
3. Scores each token 0–100 with a **deterministic, documented rubric** (no LLM, no invented numbers) and assigns a verdict: **WATCH / CAUTION / AVOID**.
4. Publishes a machine-readable briefing (`data/briefing-latest.json`), a human briefing (`data/briefing-YYYY-MM-DD.md`), and a static dashboard (`site/`) that updates automatically.

## Live dashboard

👉 **https://kshsbbsn.github.io/tailsentinel/**

![Dashboard overview](site/screenshots/dashboard-overview.png)

![Token detail view](site/screenshots/token-detail.png)

## Demo video

🎬 **94-second demo** (narration + live dashboard): [docs/tailsentinel-demo.mp4](docs/tailsentinel-demo.mp4) — also on YouTube (link added at submission time).

## How to run

Requires Node.js 18+ (tested on Node 24). No build step, no paid dependencies, no API key required.

```bash
git clone https://github.com/kshsbbsn/tailsentinel.git
cd tailsentinel
cp .env.example .env   # optional — everything works with no keys at all
node agent/run.mjs     # runs the agent, writes data/briefing-latest.json + site/data/
# view the dashboard:
npx --yes serve site -l 4173   # or just open site/index.html in a browser
```

A GitHub Actions workflow (`.github/workflows/agent.yml`) re-runs the agent daily at 00:30 UTC and commits the fresh briefing.

## Scoring rubric (deterministic, no LLM)

| Signal | Points | Source |
|---|---|---|
| Liquidity depth (top-pool reserve) | 25 | CoinGecko onchain |
| FDV / liquidity ratio | 20 | CoinGecko onchain |
| Top-10 holder share | 20 | Solana RPC `getTokenLargestAccounts` + `getTokenSupply` |
| Mint / freeze authority (revoked = safer) | 20 | Solana RPC `getAccountInfo` (mint-account parse) |
| Pool age | 10 | CoinGecko onchain |
| 24h price volatility | 5 | CoinGecko onchain |

**Verdict:** ≥ 70 WATCH · 45–69 CAUTION · < 45 AVOID.
If a data point is unavailable, that component is scored neutrally and flagged as `missingData` — never invented.

## How CoinGecko API is used

CoinGecko's onchain data is the core of the agent — every market number in the briefing traces to one of these endpoints (all on the Solana network):

- `GET /networks/solana/trending_pools` — candidate discovery (top trending pools)
- `GET /networks/solana/new_pools` — candidate discovery (newly-created pools)
- `GET /networks/solana/tokens/{address}` — price, FDV, market cap, liquidity, 24h volume
- `GET /networks/solana/tokens/{address}/info` — token description, links, CoinGecko coin id

**A note on keys (verified 2026-12-10):** CoinGecko's Onchain endpoints return `401` without an API key, and the `/top_holders` endpoint is key-gated on both CoinGecko and GeckoTerminal. So the agent's no-key default is the **free GeckoTerminal public API** (CoinGecko's own onchain data service, same response shapes, no key, no signup) — and holder concentration is read **on-chain** via Solana RPC instead. If `COINGECKO_API_KEY` is set (e.g. the free Analyst key issued to hackathon participants), the agent switches to the CoinGecko Onchain API (`pro-api.coingecko.com`) automatically. Either way the product works end-to-end with zero cost.

## How Solana is used

- **CoinGecko Onchain, Solana network** — all market data above is Solana-network data (pools, tokens, prices, liquidity).
- **Solana JSON-RPC** (default `https://solana-rpc.publicnode.com`, free, no key; fallback `https://api.mainnet-beta.solana.com`) — three reads per token:
  - `getAccountInfo` on the mint address, parsing the 82-byte SPL mint account to verify whether mint authority and freeze authority are live or revoked;
  - `getTokenLargestAccounts` + `getTokenSupply` to compute the top-10 holder share from on-chain state.
- The dashboard links every token to its GeckoTerminal Solana pool page.

## Attribution

Data provided by [CoinGecko](https://www.coingecko.com/). On-chain reads via Solana JSON-RPC.

## Files

- `agent/run.mjs` — the agent (zero dependencies, plain Node `fetch`)
- `data/briefing-latest.json` — latest machine-readable briefing (raw API responses in `data/raw/`, git-ignored)
- `data/briefing-YYYY-MM-DD.md` — human-readable briefing
- `site/` — static dashboard (no build step)
- `.github/workflows/agent.yml` — daily re-run

## Disclaimer

Not financial advice. TailSentinel screens risk signals on newly-trending long-tail tokens; scores are a deterministic heuristic, not investment advice. Do your own research.

## License

MIT

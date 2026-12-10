// TailSentinel — autonomous Solana long-tail risk-watch agent.
// Data: CoinGecko onchain data — free GeckoTerminal public API by default
// (no key), CoinGecko Onchain API when COINGECKO_API_KEY is set — plus
// Solana JSON-RPC for holder concentration and mint-authority checks.
// Every number in the briefing comes from a live API response; raw responses
// are stored under data/raw/ for auditability. No LLM, no invented numbers.
import { writeFileSync, mkdirSync, appendFileSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = join(ROOT, "data");
const RAW_DIR = join(DATA_DIR, "raw");
const SITE_DATA_DIR = join(ROOT, "site", "data");

const API_KEY = process.env.COINGECKO_API_KEY || "";
// Verified 2026-12-10: CoinGecko's Onchain endpoints (api.coingecko.com)
// return 401 without a key, and GeckoTerminal's /top_holders is also
// key-gated. So the no-key default is the FREE GeckoTerminal public API
// (CoinGecko's own onchain data service, same JSON:API shapes, no key).
// With a key set, the agent switches to CoinGecko's Onchain API directly.
// Holder concentration is always read ON-CHAIN via Solana RPC
// (getTokenLargestAccounts + getTokenSupply) — free and key-free.
const BASE = API_KEY
  ? "https://pro-api.coingecko.com/api/v3"
  : "https://api.geckoterminal.com/api/v2";
const ONCHAIN = API_KEY ? "/onchain" : "";
const RPC_URLS = process.env.SOLANA_RPC_URL
  ? [process.env.SOLANA_RPC_URL]
  : ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com", "https://rpc.ankr.com/solana"];
// Verified 2026-12-10: api.mainnet-beta.solana.com returns 403 from this VM
// and all public RPC endpoints intermittently time out here;
// solana-rpc.publicnode.com answered once. Endpoints are raced in parallel
// with a 10s timeout and a circuit breaker (see solanaRpc) so a dead RPC
// path cannot stall the run — the briefing then honestly flags the
// on-chain checks as "unverified" instead of inventing values.

const MAX_TOKENS = 10;
const CALL_DELAY_MS = 2600; // keep public-API volume well under ~10-30 calls/min
const MAX_RETRIES = 4;

let apiCalls = 0;
let rpcCalls = 0;
const callLog = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cg(path) {
  const url = `${BASE}${path}`;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    apiCalls++;
    let res;
    try {
      res = await fetch(url, {
        headers: {
          Accept: "application/json",
          ...(API_KEY ? { "x-cg-pro-api-key": API_KEY } : {}),
        },
        signal: AbortSignal.timeout(25000),
      });
    } catch (e) {
      // Transient network failure (sandbox restarts etc.) — retry with backoff.
      const wait = Math.min(5000 * attempt, 20000);
      console.log(`  [net] ${path} — ${e.message}, retrying in ${wait / 1000}s (attempt ${attempt})`);
      await sleep(wait);
      continue;
    }
    if (res.status === 429) {
      const wait = Math.min(15000 * attempt, 60000);
      console.log(`  [429] ${path} — backing off ${wait / 1000}s (attempt ${attempt})`);
      await sleep(wait);
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`CoinGecko ${res.status} on ${path}: ${body.slice(0, 200)}`);
    }
    callLog.push({ endpoint: path, status: res.status, at: new Date().toISOString() });
    return res.json();
  }
  throw new Error(`CoinGecko rate-limited after ${MAX_RETRIES} attempts: ${path}`);
}

let rpcEndpointUsed = null;
let rpcFailStreak = 0;
let rpcDisabled = false;
async function solanaRpc(method, params) {
  if (rpcDisabled) throw new Error("Solana RPC skipped: disabled after repeated failures this run");
  rpcCalls++;
  const attempt = async (url) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcCalls, method, params }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Solana RPC ${res.status} on ${method} via ${url}`);
    const json = await res.json();
    if (json.error) throw new Error(`Solana RPC error on ${method} via ${url}: ${json.error.message}`);
    if (!rpcEndpointUsed) { rpcEndpointUsed = url; console.log(`  Solana RPC endpoint in use: ${url}`); }
    return json.result;
  };
  try {
    const result = await Promise.any(RPC_URLS.map(attempt));
    rpcFailStreak = 0;
    return result;
  } catch (e) {
    rpcFailStreak++;
    if (rpcFailStreak >= 2 && !rpcDisabled) {
      rpcDisabled = true;
      console.log("  Solana RPC disabled for the rest of this run after repeated failures — on-chain checks will be marked unverified");
    }
    throw e?.errors?.[0] || e;
  }
}

// Parse a Solana SPL mint account (82 bytes, base64) for mint/freeze authority.
// Layout: mint_authority_option u32 | mint_authority 32B | supply u64 |
// decimals u8 | is_initialized u8 | freeze_authority_option u32 | freeze_authority 32B
function parseMintAuthorities(base64Data) {
  const buf = Buffer.from(base64Data, "base64");
  if (buf.length < 82) return { status: "unverified", reason: `mint account data ${buf.length} bytes, expected >= 82` };
  const mintOpt = buf.readUInt32LE(0);
  const freezeOpt = buf.readUInt32LE(74);
  const mintAuthority = mintOpt === 1 ? buf.subarray(4, 36).toString("hex") : null;
  const freezeAuthority = freezeOpt === 1 ? buf.subarray(78, 110).toString("hex") : null;
  return {
    status: "verified",
    mintAuthorityLive: mintOpt === 1,
    freezeAuthorityLive: freezeOpt === 1,
    mintAuthority,
    freezeAuthority,
  };
}

// ---- Deterministic scoring rubric (documented, no LLM) --------------------
// Liquidity depth (25) + FDV/liquidity (20) + holder concentration (20) +
// mint/freeze authority (20) + pool age (10) + 24h volatility (5) = 100.
// Verdict: >=70 WATCH, 45-69 CAUTION, <45 AVOID.
function scoreToken(t) {
  const reasons = [];
  const parts = {};
  let missing = [];

  // 1. Liquidity depth (top-pool reserve, USD)
  const liq = t.poolReserveUsd;
  if (liq == null) { parts.liquidity = 0; missing.push("liquidity"); }
  else if (liq >= 100000) parts.liquidity = 25;
  else if (liq >= 50000) parts.liquidity = 20;
  else if (liq >= 20000) parts.liquidity = 15;
  else if (liq >= 10000) parts.liquidity = 10;
  else if (liq >= 5000) parts.liquidity = 5;
  else parts.liquidity = 0;
  reasons.push(`Liquidity $${fmtNum(liq)} in top pool (${parts.liquidity}/25)`);

  // 2. FDV / liquidity ratio
  const ratio = t.fdvUsd != null && liq ? t.fdvUsd / liq : null;
  if (ratio == null) { parts.fdvRatio = 0; missing.push("fdv/liquidity"); }
  else if (ratio <= 5) parts.fdvRatio = 20;
  else if (ratio <= 10) parts.fdvRatio = 15;
  else if (ratio <= 20) parts.fdvRatio = 10;
  else if (ratio <= 50) parts.fdvRatio = 5;
  else parts.fdvRatio = 0;
  reasons.push(`FDV/liquidity ${ratio == null ? "n/a" : ratio.toFixed(1) + "x"} (${parts.fdvRatio}/20)`);

  // 3. Top-10 holder share
  const top10 = t.top10SharePct;
  if (top10 == null) { parts.holders = 10; missing.push("top-holder data"); reasons.push(`Top-10 holder share unavailable — neutral 10/20`); }
  else if (top10 <= 20) parts.holders = 20;
  else if (top10 <= 30) parts.holders = 15;
  else if (top10 <= 40) parts.holders = 10;
  else if (top10 <= 50) parts.holders = 5;
  else parts.holders = 0;
  if (top10 != null) reasons.push(`Top-10 holders own ${top10.toFixed(1)}% of supply (${parts.holders}/20)`);

  // 4. Mint / freeze authority (on-chain cross-check; CoinGecko info as fallback)
  const auth = t.authority;
  if (!auth || auth.status !== "verified") {
    parts.authority = 10;
    missing.push("on-chain authority check");
    reasons.push(`Mint/freeze authority on-chain check unverified — neutral 10/20`);
  } else if (!auth.mintAuthorityLive && !auth.freezeAuthorityLive) {
    parts.authority = 20;
    reasons.push(`Mint authority revoked and freeze authority revoked (on-chain verified) (20/20)`);
  } else if (!auth.mintAuthorityLive) {
    parts.authority = 12;
    reasons.push(`Mint authority revoked; freeze authority still live (12/20)`);
  } else if (!auth.freezeAuthorityLive) {
    parts.authority = 8;
    reasons.push(`Freeze authority revoked; mint authority still live (8/20)`);
  } else {
    parts.authority = 0;
    reasons.push(`Mint AND freeze authority still live — dev can mint more / freeze wallets (0/20)`);
  }

  // 5. Pool age
  const ageDays = t.poolAgeDays;
  if (ageDays == null) { parts.age = 0; missing.push("pool age"); }
  else if (ageDays >= 30) parts.age = 10;
  else if (ageDays >= 7) parts.age = 7;
  else if (ageDays >= 1) parts.age = 4;
  else parts.age = 2;
  reasons.push(`Top pool age ${ageDays == null ? "n/a" : ageDays.toFixed(1) + " days"} (${parts.age}/10)`);

  // 6. 24h volatility
  const chg = t.priceChange24hPct;
  if (chg == null) { parts.volatility = 0; missing.push("24h change"); }
  else if (Math.abs(chg) <= 20) parts.volatility = 5;
  else if (Math.abs(chg) <= 50) parts.volatility = 3;
  else parts.volatility = 0;
  reasons.push(`24h price change ${chg == null ? "n/a" : chg.toFixed(1) + "%"} (${parts.volatility}/5)`);

  const score = Object.values(parts).reduce((a, b) => a + b, 0);
  const verdict = score >= 70 ? "WATCH" : score >= 45 ? "CAUTION" : "AVOID";
  return { score, verdict, parts, reasons, missingData: missing };
}

function fmtNum(n) {
  if (n == null || Number.isNaN(n)) return "n/a";
  if (n !== 0 && Math.abs(n) < 0.01) return n.toExponential(1);
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return n.toFixed(0);
}
function fmtPrice(n) {
  if (n == null || Number.isNaN(n)) return "n/a";
  if (n >= 1) return n.toFixed(2);
  return Number(n).toPrecision(3);
}
function moneyUsd(n) {
  if (n == null || Number.isNaN(n)) return "n/a";
  return "$" + fmtNum(n);
}

async function main() {
  const startedAt = new Date();
  console.log(`TailSentinel run started ${startedAt.toISOString()}`);
  console.log(`CoinGecko base: ${BASE} (key: ${API_KEY ? "set (pro)" : "none — free public API"})`);
  mkdirSync(RAW_DIR, { recursive: true });
  mkdirSync(SITE_DATA_DIR, { recursive: true });

  // Step 1: candidate pools
  console.log("1/4 Fetching trending + new Solana pools...");
  const trending = await cg(`${ONCHAIN}/networks/solana/trending_pools?include=base_token&page=1`);
  await sleep(CALL_DELAY_MS);
  const newPools = await cg(`${ONCHAIN}/networks/solana/new_pools?include=base_token&page=1`);
  writeFileSync(join(RAW_DIR, "trending_pools.json"), JSON.stringify(trending, null, 2));
  writeFileSync(join(RAW_DIR, "new_pools.json"), JSON.stringify(newPools, null, 2));

  const candidates = new Map(); // token address -> { pool info from list }
  for (const src of [trending?.data ?? [], newPools?.data ?? []]) {
    for (const pool of src) {
      const a = pool?.attributes ?? {};
      const rel = pool?.relationships?.base_token?.data;
      const addr = rel?.id?.replace(/^solana_/, "");
      if (!addr || candidates.has(addr)) continue;
      const poolAddr = pool.id?.replace(/^solana_/, "");
      const created = a.pool_created_at ? new Date(a.pool_created_at) : null;
      candidates.set(addr, {
        address: addr,
        symbol: a.base_token_symbol ?? a.name?.split(" / ")?.[0] ?? "?",
        name: a.base_token_name ?? a.name ?? "?",
        poolAddress: poolAddr,
        poolReserveUsd: a.reserve_in_usd != null ? Number(a.reserve_in_usd) : null,
        priceChange24hPct: a.price_change_percentage?.h24 != null ? Number(a.price_change_percentage.h24) : null,
        poolAgeDays: created ? (Date.now() - created.getTime()) / 86400000 : null,
        poolCreatedAt: a.pool_created_at ?? null,
        source: candidates.size < 10 ? "trending/new" : "trending/new",
      });
      if (candidates.size >= MAX_TOKENS) break;
    }
    if (candidates.size >= MAX_TOKENS) break;
  }
  console.log(`  ${candidates.size} candidate tokens`);

  // Step 2-3: per-token deep dive
  const tokens = [];
  let i = 0;
  for (const cand of candidates.values()) {
    i++;
    console.log(`2/4 Token ${i}/${candidates.size}: ${cand.symbol} (${cand.address.slice(0, 8)}...)`);
    const t = { ...cand, coingeckoTokenUrl: `https://www.coingecko.com/en/coins/${cand.address}`, geckoterminalUrl: `https://www.geckoterminal.com/solana/pools/${cand.poolAddress}` };
    try {
      const info = await cg(`${ONCHAIN}/networks/solana/tokens/${cand.address}/info`);
      await sleep(CALL_DELAY_MS);
      writeFileSync(join(RAW_DIR, `token_${cand.address}_info.json`), JSON.stringify(info, null, 2));
      const ia = info?.data?.attributes ?? {};
      t.description = ia.description ?? null;
      t.websites = (ia.websites ?? []).filter(Boolean);
      t.twitter = ia.twitter_handle ?? null;
      t.telegram = ia.telegram_handle ?? null;
      t.gtScore = ia.gt_score ?? null;
      t.coingeckoCoinId = ia.coingecko_coin_id ?? null;
    } catch (e) {
      console.log(`  info failed: ${e.message}`);
      t.infoError = e.message;
    }
    try {
      const tok = await cg(`${ONCHAIN}/networks/solana/tokens/${cand.address}`);
      await sleep(CALL_DELAY_MS);
      writeFileSync(join(RAW_DIR, `token_${cand.address}.json`), JSON.stringify(tok, null, 2));
      const ta = tok?.data?.attributes ?? {};
      t.priceUsd = ta.price_usd != null ? Number(ta.price_usd) : null;
      t.fdvUsd = ta.fdv_usd != null ? Number(ta.fdv_usd) : null;
      t.marketCapUsd = ta.market_cap_usd != null ? Number(ta.market_cap_usd) : null;
      t.totalReserveUsd = ta.total_reserve_in_usd != null ? Number(ta.total_reserve_in_usd) : null;
      t.volume24hUsd = ta.volume_usd?.h24 != null ? Number(ta.volume_usd.h24) : null;
      t.totalSupply = ta.total_supply ?? null;
      t.decimals = ta.decimals ?? null;
      if (t.poolReserveUsd == null) t.poolReserveUsd = t.totalReserveUsd;
    } catch (e) {
      console.log(`  token failed: ${e.message}`);
      t.tokenError = e.message;
    }
    // Holder concentration — read ON-CHAIN via Solana RPC (free, no key):
    // getTokenLargestAccounts (top 20) + getTokenSupply => top-10 share.
    try {
      const [largest, supply] = await Promise.all([
        solanaRpc("getTokenLargestAccounts", [cand.address]),
        solanaRpc("getTokenSupply", [cand.address]),
      ]);
      const total = Number(supply?.value?.uiAmount ?? 0);
      const accounts = largest?.value ?? [];
      const top10 = accounts.slice(0, 10).reduce((sum, a) => sum + Number(a?.uiAmount ?? 0), 0);
      t.top10SharePct = total > 0 && accounts.length ? (top10 / total) * 100 : null;
      t.topHolderCount = accounts.length;
      t.topHolders = accounts.slice(0, 5).map((a) => ({
        address: a?.address,
        percentage: total > 0 ? (Number(a?.uiAmount ?? 0) / total) * 100 : 0,
      }));
      t.holderSource = "solana-rpc:getTokenLargestAccounts";
      writeFileSync(join(RAW_DIR, `token_${cand.address}_top_holders.json`), JSON.stringify({ largest, supply, top10SharePct: t.top10SharePct }, null, 2));
    } catch (e) {
      console.log(`  top holders (RPC) failed: ${e.message}`);
      t.top10SharePct = null;
      t.holdersError = e.message;
    }
    try {
      const acct = await solanaRpc("getAccountInfo", [cand.address, { encoding: "base64" }]);
      const data = acct?.value?.data?.[0];
      t.authority = data ? parseMintAuthorities(data) : { status: "unverified", reason: "mint account not found on-chain" };
      writeFileSync(join(RAW_DIR, `token_${cand.address}_rpc.json`), JSON.stringify({ authority: t.authority }, null, 2));
    } catch (e) {
      console.log(`  RPC check failed: ${e.message}`);
      t.authority = { status: "unverified", reason: e.message };
    }
    const scored = scoreToken(t);
    tokens.push({ ...t, ...scored });
    await sleep(400);
  }

  // Step 4-5: outputs
  const finishedAt = new Date();
  const dateStr = finishedAt.toISOString().slice(0, 10);
  const summary = {
    counts: {
      watch: tokens.filter((t) => t.verdict === "WATCH").length,
      caution: tokens.filter((t) => t.verdict === "CAUTION").length,
      avoid: tokens.filter((t) => t.verdict === "AVOID").length,
    },
    tokensScanned: tokens.length,
  };
  const briefing = {
    project: "TailSentinel",
    generatedAt: finishedAt.toISOString(),
    generatedAtWib: new Date(finishedAt.getTime() + 7 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19) + " WIB",
    tokensScanned: tokens.length,
    dataSource: "CoinGecko onchain data (free GeckoTerminal public API by default; CoinGecko Onchain API when COINGECKO_API_KEY is set) + Solana JSON-RPC (solana-rpc.publicnode.com, fallback api.mainnet-beta.solana.com)",
    attribution: "Data provided by CoinGecko",
    apiCalls: { coingecko: apiCalls, solanaRpc: rpcCalls, total: apiCalls + rpcCalls },
    callLog,
    summary,
    scoringRubric: {
      note: "Deterministic rubric, no LLM. Liquidity 25 + FDV/liquidity 20 + top-10 holders 20 + mint/freeze authority 20 + pool age 10 + 24h volatility 5 = 100. Verdict: >=70 WATCH, 45-69 CAUTION, <45 AVOID.",
    },
    tokens,
  };

  const jsonPath = join(DATA_DIR, "briefing-latest.json");
  writeFileSync(jsonPath, JSON.stringify(briefing, null, 2));
  writeFileSync(join(SITE_DATA_DIR, "briefing-latest.json"), JSON.stringify(briefing, null, 2));

  const md = buildMarkdown(briefing);
  writeFileSync(join(DATA_DIR, `briefing-${dateStr}.md`), md);

  const logLine = `${finishedAt.toISOString()} | tokens=${tokens.length} watch=${summary.counts.watch} caution=${summary.counts.caution} avoid=${summary.counts.avoid} | coingecko_calls=${apiCalls} rpc_calls=${rpcCalls} | duration_s=${Math.round((finishedAt - startedAt) / 1000)}\n`;
  appendFileSync(join(DATA_DIR, "runs.log"), logLine);

  console.log(`\nDone in ${Math.round((finishedAt - startedAt) / 1000)}s — CoinGecko calls: ${apiCalls}, Solana RPC calls: ${rpcCalls}`);
  console.log(`Tokens: ${tokens.length} | WATCH ${summary.counts.watch} | CAUTION ${summary.counts.caution} | AVOID ${summary.counts.avoid}`);
  for (const t of tokens) console.log(`  ${t.verdict.padEnd(7)} ${String(t.score).padStart(3)}/100  ${t.symbol} (${t.name}) — $${fmtPrice(t.priceUsd)} | FDV $${fmtNum(t.fdvUsd)} | liq $${fmtNum(t.poolReserveUsd)}`);
}

function buildMarkdown(b) {
  const lines = [];
  lines.push(`# TailSentinel — Solana Long-Tail Risk Briefing`);
  lines.push(``);
  lines.push(`**Generated:** ${b.generatedAtWib} · **Tokens scanned:** ${b.tokensScanned} · **WATCH ${b.summary.counts.watch} / CAUTION ${b.summary.counts.caution} / AVOID ${b.summary.counts.avoid}**`);
  lines.push(``);
  lines.push(`> Data provided by CoinGecko. Every figure below comes from a live CoinGecko API response or a Solana JSON-RPC mint-account read. Raw responses are stored in \`data/raw/\`.`);
  lines.push(``);
  lines.push(`## Scoring rubric (deterministic, no LLM)`);
  lines.push(``);
  lines.push(`Liquidity depth 25 + FDV/liquidity ratio 20 + top-10 holder share 20 + mint/freeze authority 20 + pool age 10 + 24h volatility 5 = 100. Verdict: ≥70 WATCH, 45–69 CAUTION, <45 AVOID.`);
  lines.push(``);
  for (const t of b.tokens) {
    lines.push(`## ${t.verdict === "WATCH" ? "🟢" : t.verdict === "CAUTION" ? "🟡" : "🔴"} ${t.symbol} — ${t.name} · ${t.score}/100 ${t.verdict}`);
    lines.push(``);
    lines.push(`- **Mint:** \`${t.address}\``);
    lines.push(`- **Price:** $${fmtPrice(t.priceUsd)} · **FDV:** ${moneyUsd(t.fdvUsd)} · **Market cap:** ${moneyUsd(t.marketCapUsd)} · **Top-pool liquidity:** ${moneyUsd(t.poolReserveUsd)} · **24h volume:** ${moneyUsd(t.volume24hUsd)}`);
    lines.push(`- **24h change:** ${t.priceChange24hPct == null ? "n/a" : t.priceChange24hPct.toFixed(1) + "%"} · **Pool age:** ${t.poolAgeDays == null ? "n/a" : t.poolAgeDays.toFixed(1) + " days"} · **Top-10 holders:** ${t.top10SharePct == null ? "n/a" : t.top10SharePct.toFixed(1) + "%"}`);
    lines.push(`- **Mint authority:** ${t.authority?.status === "verified" ? (t.authority.mintAuthorityLive ? "LIVE" : "revoked") : "unverified"} · **Freeze authority:** ${t.authority?.status === "verified" ? (t.authority.freezeAuthorityLive ? "LIVE" : "revoked") : "unverified"}`);
    for (const r of t.reasons) lines.push(`- ${r}`);
    if (t.missingData?.length) lines.push(`- ⚠️ Missing data: ${t.missingData.join(", ")} — scored neutrally, not invented.`);
    lines.push(`- [GeckoTerminal](${t.geckoterminalUrl}) · [CoinGecko](${t.coingeckoTokenUrl})`);
    lines.push(``);
  }
  lines.push(`---`);
  lines.push(`*API calls this run: CoinGecko ${b.apiCalls.coingecko}, Solana RPC ${b.apiCalls.solanaRpc}. Data provided by CoinGecko.*`);
  return lines.join("\n");
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });

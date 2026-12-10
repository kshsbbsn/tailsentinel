let briefing = null;
let filter = "ALL";

function fmt(n) {
  if (n == null || Number.isNaN(n)) return "n/a";
  if (n !== 0 && Math.abs(n) < 0.01) return n.toExponential(1);
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return Number(n).toFixed(0);
}
function fmtPrice(n) {
  if (n == null || Number.isNaN(n)) return "n/a";
  if (n >= 1) return n.toFixed(2);
  return Number(n).toPrecision(3);
}
function money(n) { return n == null ? "n/a" : "$" + fmt(n); }
function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

function cardHTML(t) {
  const cls = t.verdict.toLowerCase();
  const auth = t.authority?.status === "verified"
    ? `${t.authority.mintAuthorityLive ? "Mint LIVE" : "Mint revoked"} · ${t.authority.freezeAuthorityLive ? "Freeze LIVE" : "Freeze revoked"}`
    : "Authority: unverified";
  return `<article class="card" data-addr="${esc(t.address)}" tabindex="0">
    <h3>${esc(t.symbol)}</h3>
    <p class="name">${esc(t.name)}</p>
    <div class="score-row"><span class="score">${t.score}<small>/100</small></span>
      <span class="bar"><i class="${cls}" style="width:${t.score}%"></i></span>
      <span class="verdict ${t.verdict}">${t.verdict}</span></div>
    <div class="kv">
      <span>Price</span><b>$${t.priceUsd == null ? "n/a" : fmtPrice(t.priceUsd)}</b>
      <span>FDV</span><b>${money(t.fdvUsd)}</b>
      <span>Top-pool liquidity</span><b>${money(t.poolReserveUsd)}</b>
      <span>24h change</span><b>${t.priceChange24hPct == null ? "n/a" : t.priceChange24hPct.toFixed(1) + "%"}</b>
      <span>Top-10 holders</span><b>${t.top10SharePct == null ? "n/a" : t.top10SharePct.toFixed(1) + "%"}</b>
      <span>Pool age</span><b>${t.poolAgeDays == null ? "n/a" : t.poolAgeDays.toFixed(1) + " d"}</b>
    </div>
    <p class="mint">${esc(auth)}</p>
    <ul class="reasons">${t.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
    <div class="links"><a href="${esc(t.geckoterminalUrl)}" target="_blank" rel="noopener">GeckoTerminal ↗</a><a href="${esc(t.coingeckoTokenUrl)}" target="_blank" rel="noopener">CoinGecko ↗</a></div>
    <p class="mint">Mint: ${esc(t.address)}</p>
  </article>`;
}

function render() {
  const tokens = briefing.tokens.filter((t) => filter === "ALL" || t.verdict === filter);
  document.getElementById("count").textContent = `${tokens.length} of ${briefing.tokens.length} tokens`;
  document.getElementById("grid").innerHTML = tokens.map(cardHTML).join("") || "<p>No tokens match this filter.</p>";
  document.querySelectorAll(".card").forEach((el) => {
    const open = () => showDetail(el.dataset.addr);
    el.addEventListener("click", open);
    el.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
  });
}

function showDetail(addr) {
  const t = briefing.tokens.find((x) => x.address === addr);
  if (!t) return;
  const d = document.getElementById("detail");
  d.hidden = false;
  d.innerHTML = `<h2>${esc(t.symbol)} — ${esc(t.name)} · ${t.score}/100 ${t.verdict}</h2>
    <p><b>Price:</b> $${t.priceUsd == null ? "n/a" : fmtPrice(t.priceUsd)} · <b>FDV:</b> ${money(t.fdvUsd)} · <b>Market cap:</b> ${money(t.marketCapUsd)} · <b>24h volume:</b> ${money(t.volume24hUsd)} · <b>Total supply:</b> ${t.totalSupply ?? "n/a"}</p>
    <p><b>Score breakdown:</b> liquidity ${t.parts.liquidity}/25 · FDV/liquidity ${t.parts.fdvRatio}/20 · holders ${t.parts.holders}/20 · authority ${t.parts.authority}/20 · pool age ${t.parts.age}/10 · volatility ${t.parts.volatility}/5</p>
    <p><b>Authority (on-chain):</b> ${t.authority?.status === "verified" ? `mint ${t.authority.mintAuthorityLive ? "LIVE" : "revoked"}, freeze ${t.authority.freezeAuthorityLive ? "LIVE" : "revoked"}` : "unverified — " + esc(t.authority?.reason || "")}</p>
    ${t.topHolders?.length ? `<p><b>Top holders:</b> ${t.topHolders.map((h) => esc(h.address?.slice(0, 10)) + "… " + h.percentage.toFixed(1) + "%").join(" · ")}</p>` : ""}
    ${t.missingData?.length ? `<p>⚠️ Missing data: ${esc(t.missingData.join(", "))} — scored neutrally, not invented.</p>` : ""}
    ${t.description ? `<p>${esc(t.description.slice(0, 400))}</p>` : ""}
    <p><a href="${esc(t.geckoterminalUrl)}" target="_blank" rel="noopener">GeckoTerminal ↗</a> · <a href="${esc(t.coingeckoTokenUrl)}" target="_blank" rel="noopener">CoinGecko ↗</a></p>`;
  d.scrollIntoView({ behavior: "smooth", block: "start" });
}

fetch("data/briefing-latest.json")
  .then((r) => r.json())
  .then((b) => {
    briefing = b;
    document.getElementById("meta").innerHTML =
      `Briefing generated<br><b>${esc(b.generatedAtWib || b.generatedAt)}</b><br>${b.tokensScanned} tokens · CoinGecko calls ${b.apiCalls.coingecko} · RPC calls ${b.apiCalls.solanaRpc}`;
    document.getElementById("summary").innerHTML =
      `<div class="stat"><b>${b.tokensScanned}</b><span>tokens scanned</span></div>` +
      `<div class="stat"><b class="watch">🟢 ${b.summary.counts.watch}</b><span>WATCH</span></div>` +
      `<div class="stat"><b style="color:var(--yellow)">🟡 ${b.summary.counts.caution}</b><span>CAUTION</span></div>` +
      `<div class="stat"><b style="color:var(--red)">🔴 ${b.summary.counts.avoid}</b><span>AVOID</span></div>`;
    render();
    // Deep-link a token detail view: ?token=<mint address> (used for screenshots)
    const want = new URLSearchParams(location.search).get("token");
    if (want) showDetail(want);
  })
  .catch((e) => { document.getElementById("grid").innerHTML = "<p>Could not load briefing data: " + esc(e.message) + "</p>"; });

document.querySelectorAll(".filters button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".filters button").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    filter = btn.dataset.f;
    if (briefing) render();
  });
});

import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

// Server-side wallet route, https://github.com/VicomteBdV/BidBack/actions/runs/52531123047.
// Only public constants go into the page. No account access, signing, RPC proxy or persistence.
export const reference = {
  number: "0x" + (78145960).toString(16),
  hash: "0x7d9d085517d6316aa00727ed26270d9f9bc7e0d5476d689a54abeb0948061630"
};

export async function compareBlock(request, block) {
  function check(condition) { if (!condition) throw new Error(); }
  async function checkChain() {
    check(await request({ method: "eth_chainId" }) === "0x14a34");
  }
  await checkChain();
  const result = await request({ method: "eth_getBlockByNumber", params: [block.number, false] });
  check(result?.number === block.number && result.hash === block.hash);
  await checkChain();
}

// Runs in Chromium. Treat announcement metadata as untrusted display labels.
export function rehearsal(win, block, compare) {
  const find = (selector) => win.document.querySelector(selector);
  const list = find("select"), detect = find("#detect"), change = find("#switch"), button = find("#compare");
  const network = find("#network"), status = find("#status");
  const target = "0x14a34";
  const names = { 1: "Ethereum Mainnet", 8453: "Base Mainnet", 84532: "Base Sepolia", 11155111: "Ethereum Sepolia", 31337: "Local network" };
  const providers = new Map(), watching = new Set(), pending = new Set();
  let active, observed;
  const selected = () => [...providers].find(([, label]) => label === list.value)?.[0];
  function controls() {
    const provider = selected();
    list.disabled = !!active;
    detect.disabled = button.disabled = !!active || !provider;
    change.disabled = detect.disabled || observed?.provider !== provider || observed.chain === target || pending.has(provider);
  }
  function reset(message) {
    active?.stop();
    active = observed = undefined;
    network.textContent = "Not checked";
    status.textContent = message;
    controls();
  }
  function watch(provider) {
    if (!provider.on || watching.has(provider)) return;
    provider.on("chainChanged", () => {
      if (selected() === provider && !active?.switching) reset("Unconfirmed. Network changed. Check network again.");
    });
    provider.on("disconnect", () => {
      if (selected() === provider) reset("Unconfirmed. Wallet disconnected. Reopen the extension and check network again.");
    });
    watching.add(provider);
  }
  function discover({ detail }) {
    const { provider, info } = detail || {};
    if (typeof provider?.request !== "function" || !info || typeof info.name !== "string" ||
        !info.name.trim() || providers.has(provider) || providers.size >= 16) return;
    const label = (providers.size + 1) + ". " + info.name.trim().slice(0, 60);
    providers.set(provider, label);
    list.add(new win.Option(label, label));
  }
  win.addEventListener("eip6963:announceProvider", discover);
  win.dispatchEvent(new win.Event("eip6963:requestProvider"));
  list.onchange = () => reset(list.value ? "Check the selected wallet’s network." : "Choose an extension. If missing, unlock it and reload.");
  list.onchange();

  function recovery(code) {
    switch (code) {
      case 4001: return "Wallet request rejected. Check network again when ready.";
      case -32002: return "A request is pending. Resolve it in the wallet, then reload.";
      case 4902: return "Base Sepolia is not configured. Enable it manually in your wallet, then check network.";
      case 4100: return "Wallet access unauthorized. Check the extension’s site permissions.";
      case 4200: case -32601: return "Unsupported wallet method. Select Base Sepolia manually and check network.";
      default: return "Wallet RPC failed or returned unexpected data. Check network and wallet RPC access.";
    }
  }

  async function run(action) {
    const provider = selected();
    if (active || !provider || action.disabled) return;
    reset(action === change ? "Review the network switch in your wallet. Do not sign." :
      action === button ? "Comparing block 78145960…" : "Reading wallet network…");
    const op = {};
    const cancelled = new Promise((_, reject) => { op.stop = reject; });
    active = op;
    controls();
    function current() {
      if (active !== op || provider !== selected()) throw new Error();
    }
    const wallet = async (args) => {
      current();
      const value = await provider.request(args);
      current();
      if (args.method === "eth_chainId") {
        observed = undefined;
        network.textContent = "Unknown";
        if (typeof value !== "string" || !/^0x[1-9a-fA-F][0-9a-fA-F]{0,63}$/.test(value)) throw new Error();
        const id = BigInt(value).toString();
        observed = { provider, chain: value.toLowerCase() };
        network.textContent = (names[id] || "Unknown network") + " · " + id + " (" + observed.chain + ")";
        return observed.chain;
      }
      return value;
    };
    const browser = async ({ method, params = [] }) => {
      current();
      const response = await win.fetch("https://sepolia.base.org", {
        method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      const body = await response.json();
      if (!response.ok || body?.id !== 1 || body.jsonrpc !== "2.0" || body.error) throw new Error();
      return body.result;
    };
    async function readNetwork() {
      if (action === change) {
        // A timeout cannot cancel an extension prompt. Keep this provider locked until settlement.
        pending.add(provider);
        op.switching = true;
        try {
          const result = await wallet({ method: "wallet_switchEthereumChain", params: [{ chainId: target }] });
          if (result !== null) throw new Error();
        } finally {
          op.switching = false;
          pending.delete(provider);
        }
      }
      await wallet({ method: "eth_chainId" });
    }
    let timer;
    let walletError = "Wallet RPC timed out. Check pending requests in the extension.";
    let browserError = action === button ? "Browser RPC timed out. Check browser access to sepolia.base.org." : "";
    try {
      watch(provider);
      const walletCheck = action === button ? compare(wallet, block) : readNetwork();
      const reads = [walletCheck.then(() => { walletError = ""; }, (error) => {
        if (active === op && error?.code === -32002) pending.add(provider);
        walletError = recovery(error?.code);
      })];
      if (action === button) reads.push(compare(browser, block).then(() => { browserError = ""; }, () => {
        browserError = "Browser RPC failed or disagreed. Check browser access to sepolia.base.org.";
      }));
      await Promise.race([Promise.all(reads), cancelled, new Promise((resolve) => { timer = win.setTimeout(resolve, 15000); })]);
      current();
      if (observed && observed.chain !== target) walletError = "Wallet is on another network. Switch to Base Sepolia and check again.";
      if (pending.has(provider)) walletError = "Wallet request pending or timed out. Resolve it in the extension, then reload.";
      if (walletError || browserError) status.textContent = "Unconfirmed. " + [walletError, browserError].filter(Boolean).join(" ");
      else status.textContent = action === button
        ? list.value + " · Browser and wallet match the stored server block at check time. " + new Date().toISOString()
        : "Base Sepolia detected. Compare block to check RPC agreement.";
    } catch {
      if (active === op) reset("Unconfirmed. Check your wallet selection and network, then retry.");
    } finally {
      win.clearTimeout(timer);
      if (active === op) active = undefined;
      controls();
    }
  }
  for (const action of [detect, change, button]) action.onclick = () => run(action);
}

export const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BidBack · Base Sepolia wallet check</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f3f6f7;color:#15304a;font:1rem/1.5 system-ui}
main{max-width:39rem;margin:5vh auto;padding:clamp(1rem,5vw,2rem)}
h1{font-size:clamp(1.6rem,6vw,2.1rem);margin:.35rem 0;line-height:1.2;letter-spacing:-.03em}
header{color:#006863;font-weight:700;letter-spacing:.1em;font-size:.8rem}
section{padding:1.2rem;background:white;border-radius:1rem;border:1px solid #d5e0e6}
select,button,output{display:block;font:inherit;width:100%;padding:.75rem;border-radius:.5rem}
select,button{border:1px solid #78909c;background:white;color:inherit}select{margin:.4rem 0 1rem}
div{display:flex;flex-wrap:wrap;gap:.6rem}button{flex:auto;width:auto;font-weight:600;cursor:pointer}
button:disabled{background:#eef1f3;border-color:transparent;color:#60707d;cursor:default}
#compare{width:100%;margin-top:.75rem}#compare:enabled{background:#154f67;color:white}
:focus-visible{outline:3px solid #0a827b;outline-offset:3px}button:enabled:hover{box-shadow:0 0 0 2px #0a827b}
output{margin-top:1rem;background:#edf6fa}output,strong{overflow-wrap:anywhere}strong{display:block}
footer{font-size:.9rem;color:#486075;margin-top:1rem}
</style>
<main><header>BIDBACK · TESTNET</header>
<h1>Base Sepolia wallet check</h1>
<p>Verify the extension before selecting it. Only <b>Switch to Base Sepolia</b> can request a network change. Do not connect accounts or sign.</p>
<section aria-label="Wallet diagnostics">
<label>Detected extensions<select><option value="">Select a wallet</option></select></label>
<div><button id="detect" disabled>Check network</button><button id="switch" disabled>Switch to Base Sepolia</button></div>
<p>Last observed network<strong id="network" aria-live="polite"></strong></p>
<button id="compare" disabled>Compare block</button><output id="status" role="status"></output>
</section>
<footer>Compare the browser and wallet with the server record for block 78145960. This check cannot verify BidBack actions, the current head or the economic model.</footer></main>
<script>(${rehearsal})(window, ${JSON.stringify(reference)}, ${compareBlock});</script></html>`;

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/" || req.headers.host !== "127.0.0.1:" + server.address().port) {
      return res.writeHead(404).end();
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src https://sepolia.base.org; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    }).end(page);
  });
  server.listen(0, "127.0.0.1", () => console.log("Open http://127.0.0.1:" + server.address().port + "/ · Ctrl+C to stop"));
}

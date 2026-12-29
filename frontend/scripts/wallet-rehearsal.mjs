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
  const doc = win.document;
  const list = doc.querySelector("select");
  const button = doc.querySelector("button");
  const status = doc.querySelector("output");
  const providers = new Map();
  let running = false;
  function reset() {
    button.disabled = !list.value || running;
    status.textContent = list.value ? "Ready for a read-only check." : "Choose a detected extension. Unlock or reload if missing.";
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
  list.onchange = reset;
  reset();
  button.onclick = async () => {
    const label = list.value;
    const selected = [...providers].find(([, name]) => name === label)?.[0];
    if (!selected || running) return;
    running = list.disabled = button.disabled = true;
    status.textContent = "Reading Base Sepolia block 78145960…";
    let timer;
    let active = true;
    const invalidate = () => { active = false; };
    try {
      selected.on?.("chainChanged", invalidate);
      selected.on?.("disconnect", invalidate);
      const wallet = (args) => {
        if (!active) throw new Error();
        return selected.request(args);
      };
      const browser = async ({ method, params = [] }) => {
        if (!active) throw new Error();
        const response = await win.fetch("https://sepolia.base.org", {
          method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
        });
        const body = await response.json();
        if (!response.ok || body?.id !== 1 || body.jsonrpc !== "2.0" || body.error) throw new Error();
        return body.result;
      };
      await Promise.race([
        Promise.all([compare(browser, block), compare(wallet, block)]),
        new Promise((_, reject) => { timer = win.setTimeout(reject, 15000); })
      ]);
      if (!active || list.value !== label) throw new Error();
      status.textContent = label + " · Browser and wallet match the stored server block at check time. " + new Date().toISOString();
    } catch {
      status.textContent = "Unconfirmed. Check Base Sepolia, RPC access and pending requests, then retry. Do not sign.";
    } finally {
      active = false;
      win.clearTimeout(timer);
      running = list.disabled = button.disabled = false;
      selected.removeListener?.("chainChanged", invalidate);
      selected.removeListener?.("disconnect", invalidate);
    }
  };
}

export const page = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BidBack · Read-only RPC check</title>
<style>body{font:1rem/1.5 system-ui;max-width:38rem;margin:6vh auto;padding:1rem;color:#15304a}
select,button,output{display:block;font:inherit;width:100%;margin:1rem 0;padding:.75rem;box-sizing:border-box}
button:enabled{background:#154f67;color:white}output{overflow-wrap:anywhere;background:#edf6fa}</style>
<h1>Base Sepolia · RPC check</h1>
<p>Compare the browser and one extension with the server record for block 78145960.
No account connection or signature is needed. Verify the extension yourself before selecting it.</p>
<label>Detected extensions<select><option value="">Select a wallet</option></select></label>
<button disabled>Compare block</button><output role="status"></output>
<p>This diagnostic cannot verify BidBack actions, the current head or the economic model.</p>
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

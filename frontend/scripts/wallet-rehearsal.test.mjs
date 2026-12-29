import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { page, reference } from "./wallet-rehearsal.mjs";

function setup() {
  const { window } = new JSDOM(page, { runScripts: "dangerously" });
  const doc = window.document;
  const list = doc.querySelector("select");
  const button = doc.querySelector("button");
  const status = () => doc.querySelector("output").textContent;
  const requests = [];
  const answer = ({ method }) => method === "eth_chainId" ? "0x14a34" : reference;
  window.fetch = async (url, options) => {
    assert.equal(url, "https://sepolia.base.org");
    const args = JSON.parse(options.body);
    requests.push(args.method);
    return { ok: true, json: () => ({ id: 1, jsonrpc: "2.0", result: answer(args) }) };
  };
  function announce(name, provider) {
    window.dispatchEvent(new window.CustomEvent("eip6963:announceProvider", { detail: { info: { name }, provider } }));
  }
  function select(index) {
    list.selectedIndex = index;
    list.dispatchEvent(new window.Event("change"));
  }
  function wallet() {
    const calls = [];
    return { calls, request(args) { calls.push(args); return answer(args); } };
  }
  return { window, list, status, button, requests, wallet, announce, select };
}

for (const order of [[1], [1, 2], [2, 1]]) {
  test("reads only selected providers in order " + order, async () => {
    const t = setup();
    const wallets = order.map(() => t.wallet());
    for (const w of wallets) {
      t.announce("<img>", w);
      t.announce("duplicate", w);
    }
    assert.equal(t.list.length, order.length + 1);
    assert.equal(t.list.querySelector("img"), null);
    assert.ok(t.button.disabled);
    assert.deepEqual(t.requests, []);
    const expected = [{ method: "eth_chainId" },
      { method: "eth_getBlockByNumber", params: [reference.number, false] }, { method: "eth_chainId" }];
    for (const index of order) {
      t.select(index);
      assert.doesNotMatch(t.status(), /match the stored/);
      await t.button.onclick();
      assert.match(t.status(), /match the stored/);
      for (const [i, w] of wallets.entries()) {
        assert.deepEqual(JSON.parse(JSON.stringify(w.calls)), i + 1 === index ? expected : []);
        w.calls.length = 0;
      }
    }
    assert.deepEqual(t.requests, order.flatMap(() => expected.map(e => e.method)));
    t.window.close();
  });
}

test("mismatch, rejected RPC, stale network and timeout stay unconfirmed; retry recovers", async () => {
  const t = setup();
  const wallet = t.wallet();
  const { request } = wallet;
  t.announce("A", wallet);
  t.select(1);
  const retry = async () => {
    await t.button.onclick();
    assert.match(t.status(), /^Unconfirmed/);
    assert.equal(t.button.disabled, false);
  };
  wallet.request = () => "0x1";
  await retry();
  wallet.request = () => { throw new Error("private provider details"); };
  await retry();
  assert.doesNotMatch(t.status(), /private/);
  wallet.request = ({ method }) => method === "eth_chainId" ? "0x14a34" : { ...reference, hash: "0x01" };
  await retry();
  wallet.request = request;
  const fetch = t.window.fetch;
  t.window.fetch = async () => ({ ok: false, json: () => ({}) });
  await retry();
  t.window.fetch = fetch;
  let changed;
  wallet.on = (event, fn) => { if (event === "chainChanged") changed = fn; };
  const pending = t.button.onclick();
  assert.ok(t.list.disabled && t.button.disabled);
  changed();
  await pending;
  assert.match(t.status(), /^Unconfirmed/);
  wallet.request = () => new Promise(() => {});
  const timeout = t.window.setTimeout;
  t.window.setTimeout = fn => timeout(fn, 0);
  await retry();
  t.window.setTimeout = timeout;
  wallet.request = request;
  await t.button.onclick();
  assert.match(t.status(), /match the stored/);
  t.window.close();
});

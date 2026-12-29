import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { page, reference } from "./wallet-rehearsal.mjs";

function setup() {
  const { window } = new JSDOM(page, { runScripts: "dangerously" });
  const doc = window.document;
  const list = doc.querySelector("select");
  const button = doc.querySelector("#compare");
  const detect = doc.querySelector("#detect");
  const change = doc.querySelector("#switch");
  const network = () => doc.querySelector("#network").textContent;
  const status = () => doc.querySelector("#status").textContent;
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
  return { window, list, status, button, detect, change, network, requests, wallet, announce, select };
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
  assert.match(t.network(), /Ethereum.*\b1\b.*0x1/i);
  assert.equal(t.change.disabled, false);
  wallet.request = () => { throw new Error("private provider details"); };
  await retry();
  assert.doesNotMatch(t.status(), /private/);
  assert.match(t.status(), /wallet/i);
  wallet.request = ({ method }) => method === "eth_chainId" ? "0x14a34" : { ...reference, hash: "0x01" };
  await retry();
  wallet.request = request;
  const fetch = t.window.fetch;
  t.window.fetch = async () => ({ ok: false, json: () => ({}) });
  await retry();
  assert.match(t.status(), /browser/i);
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

function testProfile() {
  const t = setup();
  const wallet = t.wallet();
  const other = t.wallet();
  t.announce("Alpha", other);
  t.announce("Bravo", wallet);
  t.select(2);
  return { ...t, selected: wallet, other };
}

const chainRead = { method: "eth_chainId" };
const switchRequest = { method: "wallet_switchEthereumChain", params: [{ chainId: "0x14a34" }] };

test("network check only reads the selected provider and never opens a switch on its own", async () => {
  const t = testProfile();
  const calls = [];
  let chain = "0x1";
  let notify;
  t.selected.on = (event, cb) => { if (event === "chainChanged") notify = cb; };
  t.selected.request = (args) => {
    calls.push(JSON.parse(JSON.stringify(args)));
    if (args.method === "eth_chainId") return chain;
    chain = "0x14a34";
    notify?.(chain);
    return null;
  };
  assert.ok(t.change.disabled);
  t.change.click();
  assert.deepEqual(calls, []);
  await t.detect.onclick();
  assert.deepEqual(calls, [chainRead]);
  assert.match(t.network(), /Ethereum.*\b1\b.*0x1/i);
  assert.equal(t.change.disabled, false);
  await t.change.onclick();
  assert.deepEqual(calls, [chainRead, switchRequest, chainRead]);
  assert.match(t.network(), /Base Sepolia.*84532.*0x14a34/);
  assert.doesNotMatch(t.status(), /match the stored/);
  assert.ok(t.change.disabled);
  assert.deepEqual(t.other.calls, []);
  assert.deepEqual(t.requests, []);
  t.select(1);
  assert.doesNotMatch(t.network(), /84532/);
  assert.ok(t.change.disabled);
  t.window.close();
});

test("unknown valid chains retain their ID, malformed responses grant no switch", async () => {
  const t = testProfile();
  t.selected.request = () => "0x539";
  await t.detect.onclick();
  assert.match(t.network(), /1337.*0x539/);
  for (const value of ["0x", 84532, "1", null, "0x1<script>", "0x" + "f".repeat(90)]) {
    t.selected.request = () => value;
    await t.detect.onclick();
    assert.ok(t.change.disabled);
    assert.doesNotMatch(t.network() + t.status(), /<script>|1337/);
  }
  t.window.close();
});

for (const [code, hint] of [
  [4001, /reject|cancel|declin/i], [-32002, /pending/i], [4902, /unknown|not.*(available|recogn|configured|added|known|found)|unavailable/i],
  [4100, /access|permission|authori/i], [4200, /support/i]
]) {
  test("switch error " + code + " gives safe guidance without adding a network or connecting", async () => {
    const t = testProfile();
    const calls = [];
    t.selected.request = (args) => {
      calls.push(JSON.parse(JSON.stringify(args)));
      if (args.method === "eth_chainId") return "0x1";
      throw Object.assign(new Error("private provider details"), { code });
    };
    await t.detect.onclick();
    await t.change.onclick();
    assert.deepEqual(calls, [chainRead, switchRequest]);
    assert.match(t.status(), hint);
    assert.doesNotMatch(t.status(), /private|match the stored/);
    assert.deepEqual(t.other.calls, []);
    assert.deepEqual(t.requests, []);
    t.window.close();
  });
}

test("a resolved switch with no actual change cannot confirm Base Sepolia", async () => {
  const t = testProfile();
  t.selected.request = ({ method }) => method === "eth_chainId" ? "0x1" : null;
  await t.detect.onclick();
  await t.change.onclick();
  assert.match(t.network(), /Ethereum.*0x1/i);
  assert.doesNotMatch(t.status(), /match the stored/);
  t.window.close();
});

test("an unanswered switch cannot prompt twice or attach late results to another provider", async () => {
  const t = testProfile();
  let resolveSwitch;
  let prompts = 0;
  t.selected.request = ({ method }) => {
    if (method === "eth_chainId") return "0x1";
    prompts++;
    return new Promise(resolve => { resolveSwitch = resolve; });
  };
  await t.detect.onclick();
  const timeout = t.window.setTimeout;
  t.window.setTimeout = fn => timeout(fn, 0);
  const pending = t.change.onclick();
  assert.ok(t.change.disabled);
  t.change.click();
  await pending;
  t.window.setTimeout = timeout;
  await t.detect.onclick();
  t.change.click();
  assert.equal(prompts, 1);
  t.select(1);
  await t.detect.onclick();
  const current = [t.network(), t.status()];
  resolveSwitch(null);
  await new Promise(resolve => timeout(resolve, 0));
  assert.deepEqual([t.network(), t.status()], current);
  assert.match(t.network(), /84532/);
  assert.equal(prompts, 1);
  t.window.close();
});

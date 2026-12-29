import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useAccount, useConnect, useConfig, useDisconnect, type Connector } from "wagmi";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WalletButton } from "./WalletButton";

vi.mock("wagmi", () => ({ useAccount: vi.fn(), useConnect: vi.fn(), useConfig: vi.fn(), useDisconnect: vi.fn() }));
vi.mock("wagmi/actions", () => ({ getAccount: () => useAccount() }));

function wallet(id: string, name: string, provider: unknown = { request: vi.fn().mockResolvedValue("0x1") }) {
  return { id, uid: id, name, type: "injected", getProvider: vi.fn(async () => provider) } as unknown as Connector;
}

const connect = vi.fn();
function setAccount(connected?: Connector, wagmiChainId = 1, address = "0x1111111111111111111111111111111111111111") {
  vi.mocked(useAccount).mockReturnValue({ connector: connected, isConnected: Boolean(connected),
    address: connected ? address : undefined,
    chainId: connected ? wagmiChainId : undefined } as ReturnType<typeof useAccount>);
}

function setup(connectors: Connector[], { connected, error, pending = false, wagmiChainId = 1, presentation = "default" }: {
  connected?: Connector; error?: unknown; pending?: boolean; wagmiChainId?: number; presentation?: "default" | "masthead";
} = {}) {
  setAccount(connected, wagmiChainId);
  vi.mocked(useConnect).mockReturnValue({ connectors, connect, isPending: pending, error, reset: vi.fn() } as unknown as ReturnType<typeof useConnect>);
  vi.mocked(useConfig).mockReturnValue({} as ReturnType<typeof useConfig>);
  vi.mocked(useDisconnect).mockReturnValue({ disconnect: vi.fn() } as unknown as ReturnType<typeof useDisconnect>);
  return render(<><p>Read-only auctions</p><WalletButton presentation={presentation} /></>);
}

beforeEach(() => vi.clearAllMocks());

describe("wallet choice and connector-aware network switching", () => {
  it("collapses only ordinary masthead help and keeps a visible unavailable reason and unique descriptions", async () => {
    const view = setup([], { presentation: "masthead" });
    const summary = await screen.findByText("Wallet unavailable");
    const help = summary.closest("details")!;
    expect(help).not.toHaveAttribute("open");
    expect(summary).toBeVisible();
    expect(screen.getByRole("button", { name: "Connect wallet" })).toBeDisabled();
    expect(screen.getByText(/No compatible browser wallet was detected/)).not.toBeVisible();
    fireEvent.click(summary);
    await waitFor(() => expect(help).toHaveAttribute("open"));
    expect(screen.getByText(/No compatible browser wallet was detected/)).toBeVisible();
    expect(screen.getByText(/Wallet connection is optional/)).toBeVisible();

    view.rerender(<><WalletButton presentation="masthead" /><WalletButton /></>);
    await waitFor(() => expect(screen.getAllByText(/No compatible browser wallet was detected/)).toHaveLength(2));
    const buttons = screen.getAllByRole("button", { name: "Connect wallet" });
    const ids = buttons.map((button) => button.getAttribute("aria-describedby"));
    expect(new Set(ids).size).toBe(2);
    ids.forEach((id) => expect(document.getElementById(id!)).toHaveTextContent("No compatible browser wallet"));
  });

  it.each(["default", "masthead"] as const)("keeps pending feedback expanded with no providers in %s presentation", async (presentation) => {
    setup([], { pending: true, presentation });
    const pending = await screen.findByText("Waiting for the wallet connection request.");
    expect(pending).toBeVisible();
    expect(pending.closest("details")).toBeNull();
    expect(pending).toHaveAttribute("role", "status");
    expect(screen.getByRole("button", { name: "Connecting..." })).toHaveAttribute("aria-describedby", expect.stringContaining(pending.id));
    expect(screen.getByRole("button", { name: "Connecting..." })).toBeDisabled();
  });

  it.each(["default", "masthead"] as const)("keeps sanitized rejection expanded during rediscovery/provider loss in %s presentation", async (presentation) => {
    setup([], { error: { cause: { code: 4001 }, message: "SECRET" }, presentation });
    const rejection = await screen.findByText("Wallet connection was rejected. Try again when you are ready.");
    expect(rejection).toBeVisible();
    expect(rejection.closest("details")).toBeNull();
    expect(rejection).toHaveAttribute("role", "status");
    expect(screen.getByRole("button", { name: "Connect wallet" })).toHaveAttribute("aria-describedby", expect.stringContaining(rejection.id));
    expect(screen.queryByText(/SECRET/)).not.toBeInTheDocument();
  });

  it.each([
    ["wrong chain", async (): Promise<string> => "0x1", /Wrong network/],
    ["unverifiable chain", async (): Promise<string> => { throw new Error("RPC unavailable"); }, /Unable to verify the connected wallet network/]
  ] as const)("keeps %s warnings outside help in the masthead", async (_label, request, message) => {
    setup([wallet("b", "Wallet B", { request: vi.fn(request) })], {
      connected: wallet("connected", "Wallet B", { request: vi.fn(request) }), presentation: "masthead", wagmiChainId: 31337
    });
    const warning = await screen.findByText(message);
    expect(warning).toBeVisible();
    expect(warning.closest("details")).toBeNull();
    expect(screen.queryByText("Wallet connected on Anvil 31337.")).not.toBeInTheDocument();
  });

  it("uses unique accessible descriptions when header and participation controls coexist", async () => {
    const view = setup([]);
    view.rerender(<><WalletButton /><WalletButton /></>);
    await waitFor(() => expect(screen.getAllByText(/No compatible browser wallet was detected/)).toHaveLength(2));
    const buttons = screen.getAllByRole("button", { name: "Connect wallet" });
    const ids = buttons.map((button) => button.getAttribute("aria-describedby"));
    expect(new Set(ids).size).toBe(2);
    ids.forEach((id) => expect(document.getElementById(id!)).toHaveTextContent("No compatible browser wallet"));
  });
  it.each([{ connectors: [] }, { connectors: [wallet("injected", "Injected")] }])("remains read-only with no available provider", async ({ connectors }) => {
    // A configured injected connector alone is not proof that an extension exists.
    for (const connector of connectors) vi.mocked(connector.getProvider).mockResolvedValue(undefined);
    setup(connectors);
    expect(await screen.findByText(/No compatible browser wallet was detected/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect wallet" })).toBeDisabled();
    expect(screen.getByText("Read-only auctions")).toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
  });

  it("connects a single actual connector directly", async () => {
    const b = wallet("b", "Wallet B");
    setup([b]);
    fireEvent.click(await screen.findByRole("button", { name: "Connect Wallet B" }));
    expect(connect).toHaveBeenCalledExactlyOnceWith({ connector: b });
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("requires explicit selection and connects B rather than A or the legacy alias", async () => {
    const a = wallet("a", "Wallet A");
    const b = wallet("b", "Wallet B");
    setup([wallet("injected", "Injected"), a, b]);
    const selector = await screen.findByRole("combobox", { name: "Choose your wallet" });
    expect(selector).toHaveValue("");
    expect(screen.getByRole("button", { name: "Connect wallet" })).toBeDisabled();
    expect(connect).not.toHaveBeenCalled();
    expect(screen.queryByRole("option", { name: "Browser wallet" })).not.toBeInTheDocument();
    fireEvent.change(selector, { target: { value: "b" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Wallet B" }));
    expect(connect).toHaveBeenCalledExactlyOnceWith({ connector: b });
  });

  it("keeps the compact masthead choice accessible and connects only the explicitly selected provider", async () => {
    const a = wallet("a", "Wallet A");
    const b = wallet("b", "Wallet B");
    setup([wallet("injected", "Injected"), a, b], { presentation: "masthead" });
    const selector = await screen.findByRole("combobox", { name: "Choose your wallet" });
    const button = screen.getByRole("button", { name: "Connect wallet" });

    expect(screen.getByText("Choose your wallet")).toHaveClass("sr-only");
    expect(selector).toHaveValue("");
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByRole("option", { name: "Browser wallet" })).not.toBeInTheDocument();
    expect(button).toHaveTextContent(/^Connect$/);
    expect(button).toBeDisabled();
    expect(connect).not.toHaveBeenCalled();

    fireEvent.change(selector, { target: { value: "b" } });
    const selectedAction = screen.getByRole("button", { name: "Connect Wallet B" });
    expect(selector).toHaveValue("b");
    expect(selectedAction).toHaveTextContent(/^Connect$/);
    expect(selectedAction).toBeEnabled();
    fireEvent.click(selectedAction);
    expect(connect).toHaveBeenCalledExactlyOnceWith({ connector: b });

    const help = screen.getByText("Wallet help").closest("details")!;
    expect(help).not.toHaveAttribute("open");
    fireEvent.click(screen.getByText("Wallet help"));
    await waitFor(() => expect(help).toHaveAttribute("open"));
    expect(screen.getByText(/Wallet connection is optional/)).toBeVisible();
  });

  it("switches only through connected B even when global A exists", async () => {
    const providerA = { request: vi.fn() };
    const providerB = { request: vi.fn(async ({ method }: { method: string }) =>
      method === "eth_chainId" ? "0x1" : null) };
    Object.defineProperty(window, "ethereum", { configurable: true, value: providerA });
    const a = wallet("a", "Wallet A", providerA);
    const b = wallet("b", "Wallet B", providerB);
    setup([a, b], { connected: b });
    expect(screen.getByText("Wallet B")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Switch to Anvil Local" }));
    await waitFor(() => expect(providerB.request).toHaveBeenCalledWith({
      method: "wallet_switchEthereumChain", params: [{ chainId: "0x7a69" }]
    }));
    expect(providerA.request).not.toHaveBeenCalled();
  });

  it.each([
    [4001, /Network switch was rejected/],
    [-32002, /A wallet request is already pending/],
    [123, /Unable to switch wallet network/]
  ])("shows bounded feedback for network error %s", async (code, message) => {
    const b = wallet("b", "Wallet B", { request: vi.fn(async ({ method }: { method: string }) => {
      if (method === "eth_chainId") return "0x1";
      throw { code, message: "SECRET" };
    }) });
    setup([b], { connected: b });
    fireEvent.click(await screen.findByRole("button", { name: "Switch to Anvil Local" }));
    expect(await screen.findByText(message as RegExp)).toBeInTheDocument();
    expect(screen.queryByText(/SECRET/)).not.toBeInTheDocument();
  });

  it.each([
    [4001, /Wallet connection was rejected/],
    [-32002, /A wallet request is already pending/],
    [123, /Unable to connect this wallet/]
  ])("shows bounded feedback for connection error %s", async (code, message) => {
    setup([wallet("b", "Wallet B")], { error: { cause: { code }, message: "SECRET" } });
    expect(await screen.findByText(message as RegExp)).toBeInTheDocument();
    expect(screen.queryByText(/SECRET/)).not.toBeInTheDocument();
  });

  it("disables connection while a request is pending", async () => {
    setup([wallet("b", "Wallet B")], { pending: true });
    await screen.findByText("Waiting for the wallet connection request.");
    expect(screen.getByRole("button", { name: "Connecting..." })).toBeDisabled();
  });

  it("keeps a network request visibly pending until the wallet responds", async () => {
    let finish!: () => void;
    const request = vi.fn(({ method }: { method: string }) => method === "eth_chainId"
      ? Promise.resolve("0x1")
      : new Promise<void>((resolve) => { finish = resolve; }));
    const b = wallet("b", "Wallet B", { request });
    setup([b], { connected: b });
    await screen.findByRole("button", { name: "Switch to Anvil Local" });
    request.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Switch to Anvil Local" }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Switching..." })).toBeDisabled();
    finish();
    expect(await screen.findByText(/Switch request sent/)).toBeInTheDocument();
  });

  it.each([
    ["account change", 4001],
    ["connector change", 0],
    ["same-account reconnect", 4902],
    ["same-account reconnect", 0]
  ] as const)("isolates pending switches across %s (late code %s)", async (transition, code) => {
    let finish!: () => void;
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === "eth_chainId") return "0x1";
      if (method === "wallet_switchEthereumChain") {
        await new Promise<void>((resolve) => { finish = resolve; });
        if (code) throw { code };
      }
    });
    const a = wallet("a", "Wallet A", { request });
    const b = wallet("b", "Wallet B", { request });
    const view = setup([a, b], { connected: a });
    const switchButton = { name: "Switch to Anvil Local" };
    fireEvent.click(await screen.findByRole("button", switchButton));
    await waitFor(() => expect(finish).toBeDefined());
    const rerender = () => view.rerender(<><p>Read-only auctions</p><WalletButton /></>);
    if (transition === "same-account reconnect") {
      setAccount();
      rerender();
      await screen.findByRole("combobox");
    }
    setAccount(transition === "connector change" ? b : a, 1,
      transition === "account change" ? "0x2222222222222222222222222222222222222222" : undefined);
    rerender();
    expect(await screen.findByRole("button", switchButton)).toBeEnabled();

    const oldFinish = finish;
    request.mockClear();
    fireEvent.click(screen.getByRole("button", switchButton));
    await waitFor(() => expect(finish).not.toBe(oldFinish));
    await act(async () => { oldFinish(); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Switching..." })).toBeDisabled();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await act(async () => { finish(); });
    expect(screen.getByRole("button", switchButton)).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent(code === 4001 ? /Network switch was rejected/ : /Switch request sent/);
  });

  it("shows the selected provider's Ethereum chain as wrong even when wagmi still says Anvil", async () => {
    const b = wallet("b", "Wallet B", { request: vi.fn(async () => "0x1") });
    setup([b], { connected: b, wagmiChainId: 31337 });
    expect(await screen.findByRole("button", { name: "Switch to Anvil Local" })).toBeInTheDocument();
    expect(screen.getByText(/Wrong network/)).toBeInTheDocument();
    expect(screen.queryByText("Wallet connected on Anvil 31337.")).not.toBeInTheDocument();
  });

  it("shows target only after the selected provider reports Anvil", async () => {
    const b = wallet("b", "Wallet B", { request: vi.fn(async () => "0x7a69") });
    setup([b], { connected: b, wagmiChainId: 1 });
    expect(await screen.findByText("Wallet connected on Anvil 31337.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Switch to Anvil Local" })).not.toBeInTheDocument();
  });

  it("keeps an unreadable selected-provider chain unverified despite wagmi's target value", async () => {
    const b = wallet("b", "Wallet B", { request: vi.fn(async () => { throw new Error("RPC unavailable"); }) });
    setup([b], { connected: b, wagmiChainId: 31337 });
    expect(await screen.findByText(/Unable to verify the connected wallet network/)).toBeInTheDocument();
    expect(screen.queryByText("Wallet connected on Anvil 31337.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Switch to Anvil Local" })).not.toBeInTheDocument();
  });

  it("resynchronizes on the selected provider's chainChanged event", async () => {
    let chain = "0x1";
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const provider = {
      request: vi.fn(async () => chain),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => listeners.set(event, listener)),
      removeListener: vi.fn((event: string) => listeners.delete(event))
    };
    const b = wallet("b", "Wallet B", provider);
    setup([b], { connected: b, wagmiChainId: 31337 });
    expect(await screen.findByRole("button", { name: "Switch to Anvil Local" })).toBeInTheDocument();
    chain = "0x7a69";
    await act(async () => { listeners.get("chainChanged")?.("0x7a69"); });
    expect(await screen.findByText("Wallet connected on Anvil 31337.")).toBeInTheDocument();
  });

  it("adds Anvil through the connected provider when switch reports 4902", async () => {
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === "eth_chainId") return "0x1";
      if (method === "wallet_switchEthereumChain") throw { code: 4902 };
      return null;
    });
    const b = wallet("b", "Wallet B", { request });
    setup([b], { connected: b, wagmiChainId: 31337 });
    fireEvent.click(await screen.findByRole("button", { name: "Switch to Anvil Local" }));
    await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: "wallet_addEthereumChain",
      params: [expect.objectContaining({ chainId: "0x7a69" })]
    })));
  });
});

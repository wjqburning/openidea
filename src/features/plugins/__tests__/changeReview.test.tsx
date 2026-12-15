import { OverlayHost } from "@/workbench/OverlayHost";
import { FilterSearch, reviewFilter } from "../views/reviewToolbar";
import type { MenuItem } from "@/ui";
import { ReviewHeaderSlot } from "../views/viewWindows";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import type { ReviewReply, FileDiff } from "@/bindings";
import * as actions from "@/platform/actions";
import { installFocusScopeTracking } from "@/ui/focusScope";
import { registerEditorKind } from "@/workbench/contributions";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { usePluginCatalogs } from "../pluginText";
import { bumpView } from "../views/viewStore";
import { reviewActions } from "../views/reviewActions";
import { focusedViewItem } from "../views/PluginView";
import { ChangeReview } from "../views/ChangeReview";

beforeEach(() => {
  vi.spyOn(actions, "executeAction").mockResolvedValue(true);
  return registerEditorKind({
    kind: "diff",
    title: () => "Diff",
    component: ({ input }) => <pre>{JSON.stringify(input.data)}</pre>,
  });
});
afterEach(() => {
  setPluginsBackend(null);
  usePluginCatalogs.setState({ catalogs: {} });
  vi.restoreAllMocks();
});

function pending() {
  let resolve!: (reply: ReviewReply) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<ReviewReply>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function diff(pair: string): FileDiff {
  return {
    left: "base\n",
    right: pair === "1/2" ? "ours\n" : "theirs\n",
    leftLabel: "Stage 1",
    rightLabel: pair === "1/2" ? "Stage 2" : "Stage 3",
    title: "config.toml",
  };
}

function setup() {
  const renderReplies: (ReviewReply | Promise<ReviewReply>)[] = [];
  const pendingReads: ReturnType<typeof pending>[] = [];
  const pairs = new Map<string, string>();
  const closed: string[] = [];
  let next = 0;
  setPluginsBackend({
    ...createMemoryPluginsBackend([]),
    async review(_, _view, id, request): Promise<ReviewReply> {
      const pair = pairs.get(id) ?? "1/2";
      switch (request.kind) {
        case "open":
          return { kind: "mounted", value: String(++next) };
        case "render":
          if (renderReplies.length) return renderReplies.shift()!;
          return {
            kind: "model",
            value: {
              directory: true,
              status: "Ready",
              toolbar: [
                { id: "switch", label: "Switch pair", icon: null, enabled: true },
                { id: "sync", label: "Sync", icon: "refresh", enabled: false },
              ],
              rows: [
                {
                  item: {
                    key: "config",
                    label: "config.toml",
                    icon: null,
                    detail: null,
                    parent: null,
                    expandable: false,
                    expanded: false,
                  },
                  file: { name: "config.toml", status: "conflicted", comparisonKey: pair },
                },
              ],
            },
          };
        case "preview": {
          const read = pending();
          pendingReads.push(read);
          return read.promise;
        }
        case "activate":
          return { kind: "opened", value: { diff: diff(request.value.comparisonKey), name: null } };
        case "tree":
          if (request.value.kind === "button") pairs.set(id, pair === "1/2" ? "1/3" : "1/2");
          break;
        case "close":
          closed.push(id);
          break;
      }
      return { kind: "done" };
    },
  });
  return { renderReplies, pendingReads, closed };
}

async function mount() {
  const { container, unmount } = render(<ChangeReview pluginId="test" view="changes" />);
  const pane = within(container);
  const row = await pane.findByText("config.toml");
  const select = () => {
    fireEvent.mouseDown(row, { button: 0 });
    fireEvent.click(row);
  };
  return {
    container,
    unmount,
    select,
    switchPair: () => fireEvent.click(pane.getByText("Switch pair")),
    activate: () => fireEvent.keyDown(row, { key: "Enter" }),
  };
}

it("lets the user retry an unexpected render reply without reopening the review", async () => {
  const { renderReplies, closed } = setup();
  renderReplies.push({ kind: "done" });
  const { container } = render(<ChangeReview pluginId="test" view="changes" />);
  const pane = within(container);
  const error = "The plugin returned an unexpected response.";
  expect(await pane.findByText(error)).toBeVisible();
  expect(pane.queryByText("Loading")).toBeNull();
  fireEvent.click(pane.getByRole("button", { name: "Retry" }));
  expect(await pane.findByText("config.toml")).toBeVisible();
  expect(pane.queryByText(error)).toBeNull();
  expect(closed).toEqual([]);

  renderReplies.push({ kind: "fallback" });
  act(() => bumpView("test", "changes"));
  expect(await pane.findByRole("alert")).toHaveTextContent(error);
  expect(pane.getByText("config.toml")).toBeVisible();
});

it("ignores an unexpected reply from a superseded render", async () => {
  const { renderReplies } = setup();
  const previous = pending();
  renderReplies.push(previous.promise);
  const { container } = render(<ChangeReview pluginId="test" view="changes" />);
  await waitFor(() => expect(renderReplies).toHaveLength(0));
  act(() => bumpView("test", "changes"));
  await act(async () => previous.resolve({ kind: "done" }));
  const pane = within(container);
  expect(await pane.findByText("config.toml")).toBeVisible();
  expect(pane.queryByRole("alert")).toBeNull();
});

it.each(["success", "error"])("drops a late preview %s after switching pairs on the same row", async (outcome) => {
  const { pendingReads: reads } = setup();
  const pane = await mount();
  pane.select();
  await waitFor(() => expect(reads).toHaveLength(1));
  pane.switchPair();
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => reads[1]!.resolve({ kind: "diff", value: diff("1/3") }));
  expect(pane.container.textContent).toContain("Stage 3");
  const current = pane.container.textContent;
  await act(async () => {
    if (outcome === "error") reads[0]!.reject(new Error("obsolete"));
    else reads[0]!.resolve({ kind: "diff", value: diff("1/2") });
  });
  expect(pane.container.textContent).toBe(current);
  pane.activate();
  await waitFor(() =>
    expect(actions.executeAction).toHaveBeenCalledWith(
      "vcs.openDiff",
      expect.objectContaining({
        path: "plugin-diff:/review/1/1%2F3/config.toml",
        left: { type: "text", text: "base\n", label: "Stage 1" },
        right: { type: "text", text: "theirs\n", label: "Stage 3" },
      }),
    ),
  );
});

it("isolates two mounts of the same project through reversed replies and close during a read", async () => {
  const { pendingReads: reads, closed } = setup();
  const a = await mount();
  const b = await mount();
  a.select();
  await waitFor(() => expect(reads).toHaveLength(1));
  b.switchPair();
  await waitFor(() => expect(b.container.querySelector('[aria-busy="false"]')).toBeTruthy());
  b.select();
  await waitFor(() => expect(reads).toHaveLength(2));
  await act(async () => reads[1]!.resolve({ kind: "diff", value: diff("1/3") }));
  await act(async () => reads[0]!.resolve({ kind: "diff", value: diff("1/2") }));
  expect(a.container.textContent).toContain("Stage 2");
  expect(b.container.textContent).toContain("Stage 3");
  a.activate();
  b.activate();
  await waitFor(() => expect(actions.executeAction).toHaveBeenCalledTimes(2));
  for (const path of ["1/1%2F2", "2/1%2F3"]) {
    expect(actions.executeAction).toHaveBeenCalledWith(
      "vcs.openDiff",
      expect.objectContaining({ path: `plugin-diff:/review/${path}/config.toml` }),
    );
  }
  a.switchPair();
  await waitFor(() => expect(reads).toHaveLength(3));
  a.unmount();
  expect(closed).toEqual(["1"]);
  await act(async () => reads[2]!.reject(new Error("closed")));
  expect(b.container.textContent).toContain("Stage 3");
  b.activate();
  await waitFor(() => expect(actions.executeAction).toHaveBeenCalledTimes(3));
});

it("offers the selected row to shortcuts and the clicked row to context menus", async () => {
  setup();
  const itemMenu = vi.fn((key: string) => [{ kind: "action" as const, action: "test.inspect", args: key }]);
  const { container } = render(<ChangeReview pluginId="test" view="changes" itemMenu={itemMenu} />);
  const row = await within(container).findByText("config.toml");
  expect(focusedViewItem("test", "test.inspect", row)).toBeNull();
  fireEvent.mouseDown(row, { button: 0 });
  fireEvent.click(row);
  expect(focusedViewItem("test", "test.inspect", row)).toBe("config");
  expect(focusedViewItem("other", "test.inspect", row)).toBeNull();
  expect(focusedViewItem("test", "test.missing", row)).toBeNull();
  itemMenu.mockClear();
  expect(fireEvent.contextMenu(row)).toBe(false);
  expect(itemMenu).toHaveBeenCalledWith("config");
});

it("translates review controls and status without translating filenames", async () => {
  setup();
  usePluginCatalogs.setState({
    catalogs: { test: { "Switch pair": "切换", Sync: "同步", Ready: "就绪", "config.toml": "配置" } },
  });
  const { container } = await mount();
  const pane = within(container);
  expect(pane.getByText("切换")).toBeVisible();
  expect(pane.getByRole("button", { name: "同步" })).toBeDisabled();
  expect(pane.getByText("就绪")).toBeVisible();
  expect(pane.getByText("config.toml")).toBeVisible();
});

it("routes review actions to the focused pane and releases them on unmount", async ({ onTestFinished }) => {
  setup();
  vi.mocked(actions.executeAction).mockRestore();
  onTestFinished(actions.registerActions(reviewActions));
  onTestFinished(installFocusScopeTracking());
  const first = await mount();
  const second = await mount();
  const preview = (pane: typeof first) => within(pane.container).getByRole("button", { name: "Preview Diff" });
  const id = "plugins.review.togglePreview";
  expect(await actions.executeAction(id)).toBe(false);
  preview(first).focus();
  await act(async () => {
    expect(await actions.executeAction(id)).toBe(true);
  });
  expect(preview(first)).toHaveAttribute("aria-pressed", "false");
  expect(preview(second)).toHaveAttribute("aria-pressed", "true");
  preview(second).focus();
  expect(actions.getAction(id)?.toggled?.()).toBe(true);
  second.unmount();
  expect(await actions.executeAction(id)).toBe(false);
});

it("previews files inline and opens a separate diff only on activation", async () => {
  const { pendingReads } = setup();
  const pane = await mount();
  pane.select();
  await waitFor(() => expect(pendingReads).toHaveLength(1));
  await act(async () => pendingReads[0]!.resolve({ kind: "diff", value: diff("1/2") }));
  expect(pane.container.textContent).toContain("Stage 2");
  expect(actions.executeAction).not.toHaveBeenCalled();
  fireEvent.doubleClick(within(pane.container).getByText("config.toml"));
  await waitFor(() => expect(actions.executeAction).toHaveBeenCalledTimes(1));
  expect(actions.executeAction).toHaveBeenCalledWith(
    "vcs.openDiff",
    expect.objectContaining({ path: "plugin-diff:/review/1/1%2F2/config.toml" }),
  );
});

it("opens a single editor Diff on click until inline preview is enabled", async ({ onTestFinished }) => {
  vi.mocked(actions.executeAction).mockRestore();
  onTestFinished(actions.registerActions(reviewActions));
  const dispatch = actions.executeAction;
  const execute = vi
    .spyOn(actions, "executeAction")
    .mockImplementation((id, arg) => (id === "vcs.openDiff" ? Promise.resolve(true) : dispatch(id, arg)));
  const { pendingReads } = setup();
  const { container } = render(<ChangeReview pluginId="test" view="changes" reviewInEditor />);
  const pane = within(container);
  const row = await pane.findByText("config.toml");
  fireEvent.mouseDown(row, { button: 2 });
  expect(execute).not.toHaveBeenCalled();
  fireEvent.mouseDown(row, { button: 0 });
  fireEvent.click(row, { detail: 1 });
  await waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  fireEvent.click(row, { detail: 2 });
  fireEvent.doubleClick(row);
  expect(execute).toHaveBeenCalledWith(
    "vcs.openDiff",
    expect.objectContaining({ path: "plugin-diff:/review/1/1%2F2/config.toml", preview: true }),
  );
  expect(pendingReads).toHaveLength(0);
  fireEvent.click(row, { detail: 1 });
  await waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  fireEvent.click(pane.getByRole("button", { name: "Preview Diff" }));
  await waitFor(() => expect(pendingReads).toHaveLength(1));
  fireEvent.click(row, { detail: 1 });
  await act(async () => pendingReads[0]!.resolve({ kind: "diff", value: diff("1/2") }));
  expect(container.textContent).toContain("Stage 2");
  expect(execute).toHaveBeenCalledTimes(3);
  expect(execute).toHaveBeenLastCalledWith("plugins.review.togglePreview", "1");
});

it("requests each opt-in page once when the review tree is visible and reaches the end", async () => {
  const pages: string[] = [];
  const load = pending();
  setPluginsBackend({
    ...createMemoryPluginsBackend([]),
    async review(_, _view, _id, request): Promise<ReviewReply> {
      if (request.kind === "open") return { kind: "mounted", value: "one" };
      if (request.kind === "render") {
        const more = { id: "openidea.loadMore", label: "More", icon: null, enabled: true };
        return {
          kind: "model",
          value: { directory: true, status: null, toolbar: pages.length ? [] : [more], rows: [] },
        };
      }
      if (request.kind === "tree" && request.value.kind === "button") {
        pages.push(request.value.id);
        return load.promise;
      }
      return { kind: "done" };
    },
  });
  const { container } = render(<ChangeReview pluginId="test" view="changes" reviewInEditor />);
  const tree = await within(container).findByRole("tree");
  expect(within(container).queryByRole("button", { name: "More" })).toBeNull();
  fireEvent.scroll(tree);
  expect(pages).toEqual([]);
  Object.defineProperty(tree, "clientHeight", { value: 360 });
  fireEvent.scroll(tree);
  fireEvent.scroll(tree);
  await waitFor(() => expect(pages).toEqual(["openidea.loadMore"]));
  await act(async () => load.resolve({ kind: "done" }));
  fireEvent.scroll(tree);
  expect(pages).toHaveLength(1);
});

it("groups opt-in review actions and binds filters only to their own in-flight picker", async () => {
  const events: string[] = [];
  const answer = pending();
  const toolbar = [
    ["refresh", "Reload"],
    ["openidea.choice.on.opened", "Open 3"],
    ["openidea.choice.off.closed", "Closed 8"],
    ["openidea.filter.author", "Author"],
  ].map(([id, label]) => ({ id: id!, label: label!, enabled: true, icon: null }));
  setPluginsBackend({
    ...createMemoryPluginsBackend([]),
    async review(_, _view, _id, request): Promise<ReviewReply> {
      if (request.kind === "open") return { kind: "mounted", value: "one" };
      if (request.kind === "render")
        return { kind: "model", value: { directory: true, toolbar, status: null, rows: [] } };
      if (request.kind === "tree" && request.value.kind === "button") {
        events.push(request.value.id);
        if (request.value.id === "openidea.filter.author") return answer.promise;
      }
      return { kind: "done" };
    },
  });
  const { container } = render(<ChangeReview pluginId="test" view="changes" reviewInEditor />);
  const pane = within(container);
  const actions = await pane.findByRole("toolbar");
  expect(
    within(actions)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["Reload"]);
  const status = within(pane.getByRole("group", { name: "Status" }));
  expect(status.getByRole("button", { pressed: true }).textContent).toBe("Open 3");
  fireEvent.click(status.getByRole("button", { pressed: false }));
  await waitFor(() => expect(events).toEqual(["openidea.choice.off.closed"]));
  const author = within(pane.getByRole("group", { name: "Filters" })).getByRole("button", { name: "Author" });
  fireEvent.click(author);
  await waitFor(() => expect(reviewFilter("test", "Author")?.trigger).toBe(author));
  expect(reviewFilter("other", "Author")).toBeUndefined();
  expect(reviewFilter("test", "Reviewer")).toBeUndefined();
  await act(async () => answer.resolve({ kind: "done" }));
  expect(reviewFilter("test", "Author")).toBeUndefined();
});

function inboxView(slot: React.ContextType<typeof ReviewHeaderSlot>) {
  return (
    <ReviewHeaderSlot.Provider value={slot}>
      <ChangeReview pluginId="test" view="inbox" reviewInEditor />
    </ReviewHeaderSlot.Provider>
  );
}

it("can reopen a selected list entry without navigating away or opening it on right click", async () => {
  const opened: string[] = [];
  setPluginsBackend({
    ...createMemoryPluginsBackend([]),
    async review(_, _view, _id, request): Promise<ReviewReply> {
      if (request.kind === "open") return { kind: "mounted", value: "one" };
      if (request.kind === "render")
        return {
          kind: "model",
          value: {
            directory: true,
            status: null,
            toolbar: [{ id: "openidea.choice.on.opened", label: "Open", enabled: true, icon: null }],
            rows: [
              {
                item: {
                  key: "mr",
                  label: "Review",
                  icon: null,
                  detail: null,
                  parent: null,
                  expandable: false,
                  expanded: false,
                },
                file: null,
              },
            ],
          },
        };
      if (request.kind === "tree" && request.value.kind === "select") opened.push(request.value.key);
      return { kind: "done" };
    },
  });
  const pane = render(inboxView({ actions: document.createElement("div"), status: null, setMenu: vi.fn() }));
  const row = await pane.findByRole("treeitem");
  fireEvent.mouseDown(row, { button: 2 });
  await act(async () => {});
  expect(opened).toEqual([]);
  const clickRow = () => {
    fireEvent.mouseDown(row, { button: 0 });
    fireEvent.click(row);
  };
  clickRow();
  await waitFor(() => expect(opened).toEqual(["mr"]));
  clickRow();
  await waitFor(() => expect(opened).toEqual(["mr", "mr"]));
  fireEvent.keyDown(pane.getByRole("tree"), { key: "Enter" });
  await waitFor(() => expect(opened).toEqual(["mr", "mr", "mr"]));
});

it("moves only list actions into the active header without reopening the review", async () => {
  const busy = pending();
  const toolbar = [
    { id: "refresh", label: "Refresh", enabled: true, icon: "refresh" },
    { id: "reset", label: "Reset", enabled: true, icon: "undo" },
    { id: "openidea.choice.on.opened", label: "Open", enabled: true, icon: null },
    { id: "openidea.filter.author", label: "Author", enabled: true, icon: null },
  ];
  const events: string[] = [];
  setPluginsBackend({
    ...createMemoryPluginsBackend([]),
    async review(_, _view, _id, request): Promise<ReviewReply> {
      if (request.kind === "open") {
        events.push("open");
        return { kind: "mounted", value: "one" };
      }
      if (request.kind === "render")
        return { kind: "model", value: { directory: true, toolbar, status: null, rows: [] } };
      if (request.kind === "tree" && request.value.kind === "button") {
        events.push(request.value.id);
        if (request.value.id === "refresh") return busy.promise;
      }
      return { kind: "done" };
    },
  });
  const header = document.createElement("div");
  const status = document.createElement("div");
  let menu: MenuItem[] = [];
  const setMenu = (items: MenuItem[]) => {
    menu = items;
  };
  const pane = render(inboxView({ actions: header, status: null, setMenu }));
  await pane.findByRole("button", { name: "Author" });
  expect(pane.getByRole("button", { name: "Open" })).toBeInTheDocument();
  pane.rerender(inboxView({ actions: header, status, setMenu }));
  expect(within(status).getByRole("button", { name: "Open" })).toHaveAttribute("aria-pressed", "true");
  expect(pane.queryByRole("group", { name: "Status" })).toBeNull();
  expect(pane.queryByRole("toolbar")).toBeNull();
  expect(within(header).queryByRole("button", { name: "Reset" })).toBeNull();
  const refresh = within(header).getByRole("button", { name: "Refresh" });
  fireEvent.click(refresh);
  await waitFor(() => expect(events).toEqual(["open", "refresh"]));
  expect(refresh).toHaveAttribute("aria-busy", "true");
  expect(menu).toMatchObject([{ label: "Reset", disabled: true }]);
  fireEvent.click(refresh);
  await act(async () => busy.resolve({ kind: "done" }));
  expect(refresh).not.toHaveAttribute("aria-busy", "true");
  pane.rerender(inboxView({ actions: null, status: null, setMenu }));
  expect(pane.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  expect(pane.queryByRole("button", { name: "Reset" })).toBeNull();
  expect(menu).toMatchObject([{ label: "Reset", disabled: false }]);
  const reset = menu[0];
  if (!reset || !("run" in reset)) throw new Error("Missing reset action");
  await act(async () => reset.run?.());
  pane.rerender(inboxView(null));
  expect(menu).toEqual([]);
  expect(header).toBeEmptyDOMElement();
  expect(status).toBeEmptyDOMElement();
  expect(pane.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  expect(pane.getByRole("button", { name: "Reset" })).toBeInTheDocument();
  expect(events).toEqual(["open", "refresh", "reset"]);
});

it("keeps one filter open across member lookups, skips IME composition and rejects stale matches", async () => {
  const { getByRole, queryByText } = render(
    <>
      <button>Author</button>
      <OverlayHost />
    </>,
  );
  const anchor = getByRole("button", { name: "Author" });
  if (!(anchor instanceof HTMLButtonElement)) throw new Error("Missing Author button");
  const picker = new FilterSearch();
  const item = (key: string, label: string) => ({ key, label, description: null });
  const local = item("member:sam", "Sam");
  const marker = item("openidea.search", "Search organization");
  const pick = (...matches: ReturnType<typeof item>[]) =>
    picker.pick(anchor, "Author", [local, marker, ...matches], new AbortController().signal);
  vi.useFakeTimers();
  try {
    let first!: Promise<string[] | null>;
    act(() => {
      first = pick();
    });
    const field = getByRole("textbox", { name: "Author" });
    expect(queryByText(marker.label)).toBeNull();
    const change = (text: string) => fireEvent.change(field, { target: { value: text } });
    const wait = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    fireEvent.compositionStart(field);
    change("s");
    await wait(500);
    expect(picker.takeInput()).toBeUndefined();
    fireEvent.compositionEnd(field);
    change("sa");
    await wait(310);
    expect(await first).toEqual(["openidea.search"]);
    expect(picker.takeInput()).toBe("sa");
    change("sam");
    await wait(310);
    const stale = pick(item("old", "Old"));
    await wait(1);
    expect(await stale).toEqual(["openidea.search"]);
    expect(picker.takeInput()).toBe("sam");
    const final = pick(local, item("member:sam2", "Sam"));
    await wait(1);
    expect(getByRole("textbox", { name: "Author" })).toBe(field);
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(await final).toEqual(["member:sam2"]);
  } finally {
    picker.abort();
    vi.useRealTimers();
  }
});

it("leaves local matches selectable when a filter provider reports an error", async () => {
  const { getByRole } = render(
    <>
      <button>Reviewer</button>
      <OverlayHost />
    </>,
  );
  const anchor = getByRole("button", { name: "Reviewer" });
  if (!(anchor instanceof HTMLButtonElement)) throw new Error("Missing Reviewer button");
  const picker = new FilterSearch();
  const base = [
    { key: "member:lin", label: "Lin", description: null },
    { key: "openidea.search", label: "Search organization", description: null },
  ];
  vi.useFakeTimers();
  try {
    let first!: Promise<string[] | null>;
    act(() => {
      first = picker.pick(anchor, "Reviewer", base, new AbortController().signal);
    });
    const field = getByRole("textbox", { name: "Reviewer" });
    fireEvent.change(field, { target: { value: "lin" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(310);
    });
    expect(await first).toEqual(["openidea.search"]);
    expect(picker.takeInput()).toBe("lin");
    const last = picker.pick(
      anchor,
      "Reviewer",
      [...base, { key: "openidea.error", label: "Offline", description: null }],
      new AbortController().signal,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(getByRole("alert").textContent).toBe("Offline");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(await last).toEqual(["member:lin"]);
  } finally {
    picker.abort();
    vi.useRealTimers();
  }
});

it("preserves a checked member across organization search and confirms all visible people", async () => {
  const { getByRole, queryByText } = render(
    <>
      <button>Author</button>
      <OverlayHost />
    </>,
  );
  const anchor = getByRole("button", { name: "Author" });
  if (!(anchor instanceof HTMLButtonElement)) throw new Error("Missing Author button");
  const picker = new FilterSearch();
  const base = [
    { key: "openidea.checked.member:alex", label: "Alex", description: "hidden-account" },
    { key: "openidea.search", label: "Select author", description: "members" },
    { key: "openidea.error", label: "Organization unavailable", description: null },
  ];
  vi.useFakeTimers();
  try {
    let start!: Promise<string[] | null>;
    act(() => {
      start = picker.pick(anchor, "Author", base, new AbortController().signal, true);
    });
    const field = getByRole("textbox", { name: "Select author" });
    expect(queryByText("hidden-account")).toBeNull();
    expect(getByRole("alert").textContent).toBe("Organization unavailable");
    fireEvent.change(field, { target: { value: "Li" } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(310);
    });
    expect(await start).toEqual(["openidea.search", "openidea.checked.member:alex"]);
    expect(picker.takeInput()).toBe("Li");
    const end = picker.pick(
      anchor,
      "Author",
      [...base.filter((i) => i.key !== "openidea.error"), { key: "member:li", label: "Li", description: null }],
      new AbortController().signal,
      true,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(queryByText("Organization unavailable")).toBeNull();
    fireEvent.click(getByRole("button", { name: "Select All" }));
    fireEvent.click(getByRole("button", { name: "OK" }));
    expect(await end).toEqual(["openidea.checked.member:alex", "member:li"]);
  } finally {
    picker.abort();
    vi.useRealTimers();
  }
});

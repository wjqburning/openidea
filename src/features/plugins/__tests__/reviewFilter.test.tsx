import { beforeEach, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { OverlayHost } from "@/workbench/OverlayHost";
import { pickReviewFilter } from "../views/ReviewFilterPopup";

beforeEach(() => {
  render(<OverlayHost />);
});

it("anchors a searchable picker and confirms multiple selections without losing filtered checks", async () => {
  const { getByRole } = render(<button>Types</button>);
  const anchor = getByRole("button", { name: "Types" });
  if (!(anchor instanceof HTMLButtonElement)) throw new Error("Missing Types button");
  anchor.focus();
  let result!: Promise<string[] | null>;
  act(() => {
    result = pickReviewFilter({
      title: "Types",
      anchor,
      initialKeys: ["a"],
      items: [
        { key: "a", label: "Draft", description: null },
        { key: "b", label: "Review", description: null },
      ],
      multiple: true,
      signal: new AbortController().signal,
    });
  });
  const field = await screen.findByRole("textbox", { name: "Types" });
  fireEvent.change(field, { target: { value: "Review" } });
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  expect(await result).toEqual(["a", "b"]);
});

it("lets keyboard users toggle compact choices and apply them without clicking outside", async () => {
  const { getByRole } = render(<button>Type</button>);
  const anchor = getByRole("button", { name: "Type" });
  if (!(anchor instanceof HTMLButtonElement)) throw new Error("Missing Type button");
  let result!: Promise<string[] | null>;
  act(() => {
    result = pickReviewFilter({
      title: "Type",
      anchor,
      presentation: "options",
      initialKeys: ["draft", "review"],
      items: [
        { key: "draft", label: "Draft", description: null },
        { key: "review", label: "In review", description: null },
      ],
      multiple: true,
      signal: new AbortController().signal,
    });
  });
  const list = await screen.findByRole("listbox");
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.keyDown(list, { key: " ", code: "Space" });
  fireEvent.keyDown(list, { key: "Enter", code: "Enter" });
  expect(await result).toEqual(["review"]);
});

it("cancels the picker on anchor removal", async () => {
  const { getByRole, unmount } = render(<button>Filter</button>);
  const anchor = getByRole("button", { name: "Filter" });
  if (!(anchor instanceof HTMLButtonElement)) throw new Error("Missing Filter button");
  let result!: Promise<string[] | null>;
  act(() => {
    result = pickReviewFilter({
      title: "Filter",
      anchor,
      items: [],
      multiple: false,
      signal: new AbortController().signal,
    });
  });
  await screen.findByRole("textbox", { name: "Filter" });
  unmount();
  expect(await result).toBeNull();
});

it("cleans up after prompt cancellation and allows the next filter to open", async () => {
  const first = new AbortController();
  const second = new AbortController();
  const { getByRole } = render(<button>Filter</button>);
  const anchor = getByRole("button", { name: "Filter" });
  if (!(anchor instanceof HTMLButtonElement)) throw new Error("Missing Filter button");
  const options = { anchor, multiple: false, items: [] };
  let pending!: Promise<string[] | null>;
  act(() => {
    pending = pickReviewFilter({ ...options, title: "Author", signal: first.signal });
  });
  await screen.findByRole("textbox", { name: "Author" });
  act(() => first.abort());
  expect(await pending).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Author" })).toBeNull();
  await expect(pickReviewFilter({ ...options, title: "Author", signal: first.signal })).resolves.toBeNull();
  act(() => {
    pending = pickReviewFilter({ ...options, title: "Reviewer", signal: second.signal });
  });
  const field = await screen.findByRole("textbox", { name: "Reviewer" });
  fireEvent.keyDown(field, { key: "Escape" });
  expect(await pending).toBeNull();
});

import type { PickItem, ViewButton } from "@/bindings";
import { pickReviewFilter, type PickPage } from "./ReviewFilterPopup";

export function reviewToolbar(buttons: ViewButton[]) {
  const actions: ViewButton[] = [];
  const choices: (ViewButton & { selected: boolean; key: string })[] = [];
  const filters: ViewButton[] = [];
  for (const button of buttons) {
    const choice = /^openidea\.choice\.(on|off)\.(.+)$/.exec(button.id);
    if (choice) choices.push({ ...button, selected: choice[1] === "on", key: choice[2]! });
    else if (button.id.startsWith("openidea.filter.")) filters.push(button);
    else actions.push(button);
  }
  return { actions, choices, filters };
}

interface FilterRequest {
  pluginId: string;
  trigger: HTMLButtonElement;
  title: string;
  search?: FilterSearch;
}

// Only the plugin handling the clicked button can anchor its matching quick pick.
// A prompt does not carry a view handle, so ambiguous requests stay in a dialog.
const pending = new Set<FilterRequest>();

export async function withReviewFilter<T>(filter: FilterRequest, run: () => Promise<T>) {
  pending.add(filter);
  try {
    return await run();
  } finally {
    filter.search?.abort();
    pending.delete(filter);
  }
}

export function reviewFilter(pluginId: string, title: string) {
  const matches = [...pending].filter(
    (f) => f.pluginId === pluginId && f.title === title && (f.trigger.isConnected || f.search),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function pickFilter(filter: FilterRequest, items: PickItem[], multiple: boolean, signal: AbortSignal) {
  const { trigger, title } = filter;
  if (items.some((i) => i.key === "openidea.search")) {
    filter.search ??= new FilterSearch();
    return filter.search.pick(trigger, title, items, signal, multiple);
  }
  const compact = multiple && items.some((i) => /^(?:openidea\.checked\.)?openidea\.option\./.test(i.key));
  return pickReviewFilter({
    anchor: trigger,
    title,
    items,
    multiple,
    signal,
    presentation: compact ? "options" : undefined,
    initialKeys: multiple ? checkedKeys(items) : undefined,
  });
}

function checkedKeys(items: readonly PickItem[]) {
  return items.filter((i) => i.key.startsWith("openidea.checked.")).map((i) => i.key);
}

function filterPage(items: PickItem[]): PickPage {
  return {
    items: items.filter(
      (i) => !["openidea.search", "openidea.more", "openidea.error", "openidea.new", "openidea.manage"].includes(i.key),
    ),
    more: items.some((i) => i.key === "openidea.more"),
    error: items.find((i) => i.key === "openidea.error")?.label,
  };
}

// Each plugin invocation waits on one prompt at a time. Keep the popup mounted
// across pick → input → pick, serializing lookups and the final selection.
export class FilterSearch {
  private lifetime = new AbortController();
  private answer?: (keys: string[] | null) => void;
  private receive?: (result: PickPage) => void;
  private queue = Promise.resolve();
  private input?: string;

  takeInput() {
    const query = this.input;
    this.input = undefined;
    return query;
  }

  abort() {
    this.lifetime.abort();
    this.receive?.({ items: [] });
    this.answer?.(null);
  }

  pick(trigger: HTMLButtonElement, title: string, items: PickItem[], signal: AbortSignal, multiple = false) {
    // A provider may match an existing key by an alias absent from its local label.
    const marker = items.findIndex((i) => i.key === "openidea.search");
    const result = filterPage(this.receive ? items.slice(marker + 1) : items);
    const descriptor = items[marker];
    const layout = descriptor?.description;
    const presentation = layout === "members" || layout === "tags" || layout === "lookup" ? layout : undefined;
    return new Promise<string[] | null>((resolve) => {
      const abort = () => this.abort();
      signal.addEventListener("abort", abort, { once: true });
      this.answer = (keys) => {
        signal.removeEventListener("abort", abort);
        resolve(keys);
      };
      if (this.receive) {
        this.receive(result);
        this.receive = undefined;
        return;
      }
      void pickReviewFilter({
        anchor: trigger,
        title: presentation && descriptor ? descriptor.label : title,
        presentation,
        initialKeys: checkedKeys(result.items),
        actions: items.filter((i) => i.key === "openidea.new" || i.key === "openidea.manage"),
        signal: this.lifetime.signal,
        multiple,
        ...result,
        search: (query, more, cancel, selected) => {
          const lookup = this.queue.then(() => {
            if (cancel.aborted || this.lifetime.signal.aborted) return { items: [] };
            return new Promise<PickPage>((ready) => {
              this.receive = ready;
              this.input = more ? undefined : query;
              this.answer?.([more ? "openidea.more" : "openidea.search", ...selected]);
            });
          });
          this.queue = lookup.then(() => {});
          return lookup;
        },
      }).then((keys) => this.queue.then(() => this.answer?.(keys)));
    });
  }
}

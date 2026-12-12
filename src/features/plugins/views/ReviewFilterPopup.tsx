import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { PickItem } from "@/bindings";
import { t, tx, VerbatimTextContext } from "@/platform/i18n";
import { Button, Checkbox, Icon, IconButton, Input, List, Popup, T } from "@/ui";
import { useRowHeight } from "@/ui/density";
import { fuzzyMatch } from "@/ui/match";
import { listNavigate } from "@/ui/List";
import { registerOverlay } from "@/workbench/contributions";
import styles from "./ReviewFilterPopup.module.css";

const PICK_DELAY = 300;
let nextId = 0;

export interface PickPage {
  items: readonly PickItem[];
  more?: boolean;
  error?: string;
}

interface FilterOptions extends PickPage {
  /** Open next to the initiating control, with single-click selection. */
  anchor: HTMLButtonElement;
  initialKeys?: readonly string[];
  title: string;
  presentation?: "members" | "tags" | "options" | "lookup";
  actions?: readonly PickItem[];
  /** Search results supplement local matches. Keep selected keys valid across searches. */
  search?: (query: string, more: boolean, signal: AbortSignal, selected: readonly string[]) => Promise<PickPage>;
  multiple: boolean;
  signal: AbortSignal;
}

export function pickReviewFilter(options: FilterOptions): Promise<string[] | null> {
  return new Promise((resolve) => {
    const { signal, anchor } = options;
    if (signal.aborted || !anchor.isConnected) return resolve(null);
    const cancel = () => done(null);
    const done = (keys: string[] | null) => {
      signal.removeEventListener("abort", cancel);
      remove();
      resolve(keys);
    };
    const remove = registerOverlay({
      id: `plugins.reviewFilter.${++nextId}`,
      component: () => (
        <VerbatimTextContext.Provider value={true}>
          <ReviewFilterPopup options={options} done={done} />
        </VerbatimTextContext.Provider>
      ),
    });
    signal.addEventListener("abort", cancel, { once: true });
  });
}

function PickLabel({ item, member }: { item: PickItem; member: boolean }) {
  const text = item.label.trim();
  const initial = Array.from(text)[0]?.toUpperCase();
  const color = item.key.match(/^(?:openidea\.checked\.)?tag:(#[0-9a-f]{6}):/i)?.[1];
  return (
    <span className={styles.pickLabel} title={item.description ? item.label + " · " + item.description : item.label}>
      {member ? (
        <span aria-hidden className={styles.pickAvatar} data-tone={(text.codePointAt(0) ?? 0) % 4}>
          {initial}
        </span>
      ) : (
        <span aria-hidden className={styles.pickDot} style={{ backgroundColor: color }} />
      )}
      <span>{item.label}</span>
      {!member && item.description && <span className={styles.pickDescription}>{item.description}</span>}
    </span>
  );
}

function ReviewFilterPopup({ options, done }: { options: FilterOptions; done: (v: string[] | null) => void }) {
  const { anchor, presentation } = options;
  const members = presentation === "members";
  const tags = presentation === "tags";
  const compact = presentation === "options";
  useEffect(() => {
    if (!anchor.isConnected) return done(null);
    const observer = new MutationObserver(() => {
      if (!anchor.isConnected) done(null);
    });
    observer.observe(anchor.ownerDocument.body, { subtree: true, childList: true });
    return () => observer.disconnect();
  }, [anchor, done]);
  const [active, setActive] = useState(0);
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set(options.initialKeys));
  const [query, setQuery] = useState("");
  const selectedKeys = useRef(checked);
  useEffect(() => {
    selectedKeys.current = checked;
  }, [checked]);
  const [composing, setComposing] = useState(false);
  const [results, setResults] = useState<PickPage>();
  const [loading, setLoading] = useState(false);
  const [lookup, setLookup] = useState<{ text: string; more: boolean }>();
  const search = options.search;
  useEffect(() => {
    if (!search || !lookup || composing) return;
    const cancel = new AbortController();
    const timer = setTimeout(
      async () => {
        try {
          const page = await search(lookup.text, lookup.more, cancel.signal, [...selectedKeys.current]);
          if (!cancel.signal.aborted) setResults(page);
        } catch (e) {
          if (!cancel.signal.aborted) setResults({ items: [], error: String(e) });
        } finally {
          if (!cancel.signal.aborted) setLoading(false);
        }
      },
      lookup.more ? 0 : PICK_DELAY,
    );
    return () => {
      clearTimeout(timer);
      cancel.abort();
    };
  }, [search, lookup, composing]);
  const loadNext = () => {
    if (!search || loading || composing || !(results ?? options).more) return;
    setLoading(true);
    setLookup({ text: query.trim(), more: true });
  };
  const toggle = (key: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const lookupError = results ? results.error : !query.trim() ? options.error : undefined;
  const local = useMemo(() => {
    const q = query.trim();
    if (!q) return options.items;
    return options.items.filter((i) => fuzzyMatch(i.label, q) || (i.description && fuzzyMatch(i.description, q)));
  }, [options.items, query]);
  const items = useMemo(() => {
    if (!results) return local;
    const merged = new Map(local.map((i) => [i.key, i]));
    for (const item of results.items) if (!merged.has(item.key)) merged.set(item.key, item);
    return [...merged.values()];
  }, [local, results]);
  // The selection returns to the first match as the query narrows, so Enter acts on what is shown.
  // Reset from the change that causes it rather than from an effect, which would render twice.
  const narrow = (value: string) => {
    setQuery(value);
    setActive(0);
    if (search && value.trim() !== query.trim()) {
      setResults(undefined);
      const text = value.trim();
      const request = text || options.more ? { text, more: false } : undefined;
      setLoading(!!request);
      setLookup(request);
    }
  };
  const picked = options.multiple
    ? search
      ? [...checked]
      : options.items.filter((i) => checked.has(i.key)).map((i) => i.key)
    : [];
  const allVisible = items.length > 0 && items.every((i) => checked.has(i.key));
  const toggleVisible = () => {
    const next = new Set(checked);
    for (const i of items) {
      if (allVisible) next.delete(i.key);
      else next.add(i.key);
    }
    setChecked(next);
  };
  const activeKey = items[active]?.key;
  const confirm = () => {
    if (options.multiple) return done(picked);
    if (activeKey !== undefined) done([activeKey]);
  };
  // With a filter field the rows are not focusable, so the keys a list would handle arrive here.
  const onFilterKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      const next = listNavigate(e.key, { items, active, wrap: false });
      if (next !== null && next >= items.length - 2) loadNext();
      if (next !== null) setActive(next);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (options.multiple && activeKey !== undefined && !e.metaKey && !e.ctrlKey) toggle(activeKey);
      else confirm();
      return;
    }
    // Let the popup handle Escape.
    if (e.key !== "Escape") e.stopPropagation();
  };
  const listRowHeight = useRowHeight();
  const rowHeight = !presentation && (search || options.items.some((i) => i.description)) ? 36 : listRowHeight;
  const visibleRows = members ? 5 : tags ? 6 : Math.max(1, Math.min(8, search ? items.length : options.items.length));
  const form = (
    <div
      className={styles.pickPopup}
      data-layout={presentation}
      onKeyDown={
        compact
          ? (e) => {
              if (e.key === " " && activeKey !== undefined) {
                e.preventDefault();
                e.stopPropagation();
                toggle(activeKey);
              }
            }
          : undefined
      }
      onScrollCapture={
        search
          ? (e) => {
              const list = e.target;
              if (
                list instanceof HTMLElement &&
                list.role === "listbox" &&
                list.scrollHeight - list.clientHeight - list.scrollTop <= 2 * rowHeight
              )
                loadNext();
            }
          : undefined
      }
    >
      {members && (
        <div className={styles.pickHeader}>
          <strong>{options.title}</strong>
          <IconButton icon="close" size="small" title={tx("Close")} onClick={() => done(null)} />
        </div>
      )}
      {!compact && (
        <div className={styles.queryBox}>
          {tags && <Icon name="search" size={16} />}
          <Input
            data-autofocus
            className={styles.filterInput}
            aria-label={options.title}
            placeholder={members ? tx("Enter a keyword") : tags ? tx("Type to filter") : tx("Search")}
            value={query}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onChange={(e) => narrow(e.target.value)}
            onKeyDown={onFilterKeyDown}
          />
          {members && checked.size > 0 && <span className={styles.pickCount}>{tx`${picked.length} selected`}</span>}
        </div>
      )}
      {members && (
        <div className={styles.pickHeading}>
          {tx("Recommended members")} · {items.length}
        </div>
      )}
      <List
        items={items}
        getKey={(item) => item.key}
        activeIndex={active}
        onActiveChange={setActive}
        // With a filter field the focus belongs to it; the rows still respond to the mouse.
        focusable={compact}
        onActivate={(item, _index, e) => {
          if (!options.multiple) return done([item.key]);
          if (compact && e.type === "keydown") return confirm();
          if (e.type === "keydown" || (e.target instanceof Element && !e.target.closest("label"))) toggle(item.key);
        }}
        rowHeight={rowHeight}
        className={styles.popupList}
        hoverSelects
        aria-label={options.title}
        empty={
          <div className={styles.hint}>
            {loading || lookupError ? null : query.trim() ? (
              <T>Nothing matches the filter</T>
            ) : (
              <T>Nothing to choose from</T>
            )}
          </div>
        }
        renderItem={(item, state) => {
          const selected = checked.has(item.key);
          if (compact)
            return (
              <div className={styles.optionLine} data-selected={selected}>
                <Icon name="check" size={14} />
                {item.label}
              </div>
            );
          if (members || tags)
            return (
              <Checkbox
                checked={selected}
                tabIndex={-1}
                className={styles.pickerCheck}
                onChange={() => toggle(item.key)}
                label={<PickLabel item={item} member={members} />}
              />
            );
          return (
            <div className={state.active ? styles.activeRow : styles.row} title={item.label}>
              {options.multiple ? (
                <Checkbox checked={selected} onChange={() => toggle(item.key)} label={item.label} />
              ) : (
                item.label
              )}
              {item.description && <div className={styles.hint}>{item.description}</div>}
            </div>
          );
        }}
      />
      {loading && (
        <div role="status" className={styles.hint}>
          {tx("Loading…")}
        </div>
      )}
      {lookupError && (
        <div role="alert" className={styles.hint}>
          {lookupError}
        </div>
      )}
      {options.multiple && !compact && (
        <div className={styles.pickActions}>
          <div className={styles.pickTools}>
            {members ? (
              <Button size="small" variant="ghost" disabled={!items.length} onClick={toggleVisible}>
                {allVisible ? tx("Select None") : tx("Select All")}
              </Button>
            ) : tags ? (
              options.actions?.map((action) => (
                <Button key={action.key} size="small" variant="ghost" onClick={() => done([...picked, action.key])}>
                  {action.label}
                </Button>
              ))
            ) : (
              <Button size="small" variant="ghost" onClick={() => setChecked(new Set())}>
                {tx("Clear")}
              </Button>
            )}
          </div>
          {!members && (
            <Button size={presentation ? "normal" : "small"} onClick={() => done(null)}>
              {t("common.cancel")}
            </Button>
          )}
          <Button size={presentation ? "normal" : "small"} variant="primary" onClick={confirm}>
            {tx("OK")}
          </Button>
        </div>
      )}
    </div>
  );
  return (
    <Popup
      open
      role="dialog"
      aria-label={options.title}
      anchor={anchor}
      style={
        {
          "--pick-height": visibleRows * rowHeight + "px",
        } as React.CSSProperties
      }
      placement="bottom-start"
      trapFocus
      autoFocus
      restoreFocus
      onClose={(reason) => (compact && reason === "outside" ? confirm() : done(null))}
    >
      {form}
    </Popup>
  );
}

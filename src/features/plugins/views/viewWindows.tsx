import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FunctionComponent,
} from "react";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import { evaluateWhen, useContextKeys } from "@/platform/context";
import { VerbatimTextContext } from "@/platform/i18n";
import { Button, Icon, Menu, Tabs, type MenuItem } from "@/ui";
import {
  registerToolWindow,
  toolWindowService,
  ToolWindowShownProvider,
  usePaneShown,
  type ToolWindowAnchor,
} from "@/workbench/contributions";
import {
  aggregateViewBadges,
  currentViewLocation,
  pluginToolWindowId,
  useViewBadges,
  useViewLocation,
  viewKey,
} from "./viewStore";
import styles from "./PluginView.module.css";

export interface WindowView {
  id: string;
  title: string;
  tabTitle?: string;
  location: ToolWindowAnchor;
  secondary?: boolean;
  header?: "default" | "none" | null;
  group?: string | null;
  review?: boolean;
  reviewScopes?: boolean;
  when?: string | null;
}

interface Member {
  decl: WindowView;
  icon: string;
  order: number;
  component: FunctionComponent;
}

interface WindowState {
  reviewMenu: MenuItem[];
  actionSlot: HTMLDivElement | null;
  statusSlot: HTMLDivElement | null;
  reviewScopes: boolean;
  members: Member[];
  selected: { location: string | null; id: string } | null;
  fallback: { location: string | null; id: string | undefined } | null;
}

interface WindowGroup {
  pluginId: string;
  members: Map<string, Member>;
  state: UseBoundStore<StoreApi<WindowState>>;
  dispose: () => void;
  unsubscribe: () => void;
  signature: string;
  component: FunctionComponent;
  header: FunctionComponent;
  actions: FunctionComponent;
  useBadge: () => number | string | null;
}

const groups = new Map<string, WindowGroup>();
const windowsByView = new Map<string, { window: string; group: WindowGroup }>();

const GROUP_TAB_PREFIX = "openidea.plugins.groupTab.v1:";

function readSelectedView(groupId: string, location: string | null = currentViewLocation()): string | null {
  try {
    return localStorage.getItem(`${GROUP_TAB_PREFIX}${location ?? ""}:${groupId}`);
  } catch {
    return null;
  }
}

function selectView(group: WindowGroup, groupId: string, viewId: string, location = currentViewLocation()) {
  try {
    localStorage.setItem(`${GROUP_TAB_PREFIX}${location ?? ""}:${groupId}`, viewId);
  } catch {
    /* storage unavailable */
  }
  group.state.setState({ selected: { location, id: viewId } });
}

function useGroupBadge(group: WindowGroup): number | string | null {
  const members = group.state((s) => s.members);
  const badges = useViewBadges((s) => s.badges);
  return aggregateViewBadges(members.map((m) => badges[viewKey(group.pluginId, m.decl.id)]));
}

function useGroupSelection(group: WindowGroup, id: string) {
  const { members, selected, fallback, actionSlot, statusSlot, reviewScopes } = group.state();
  const location = useViewLocation();
  const saved = readSelectedView(id, location);
  const member = (id: string | null | undefined) => members.find((m) => m.decl.id === id);
  const active =
    member(selected?.location === location ? selected.id : null) ??
    member(saved) ??
    member(fallback?.location === location ? fallback.id : null) ??
    members[0];
  const activeId = active?.decl.id;
  useEffect(() => {
    group.state.setState((state) =>
      state.fallback?.location === location && state.fallback.id === activeId
        ? state
        : { fallback: { location, id: activeId } },
    );
  }, [group, activeId, location]);
  return { members, active, actionSlot, statusSlot, reviewScopes };
}

function GroupHeader({ group, id }: { group: WindowGroup; id: string }) {
  const { members, active, reviewScopes } = useGroupSelection(group, id);
  const badges = useViewBadges((s) => s.badges);
  const location = useViewLocation();
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const setStatusSlot = useCallback(
    (statusSlot: HTMLDivElement | null) => group.state.setState({ statusSlot }),
    [group],
  );
  if (!active) return null;
  const select = (viewId: string) => selectView(group, id, viewId, location);
  if (reviewScopes) {
    const label = active.decl.tabTitle ?? active.decl.title;
    return (
      <>
        <Button
          ref={anchor}
          className={styles.scope}
          variant="ghost"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={`${id}-panel-${active.decl.id}`}
          onClick={() => setOpen(!open)}
        >
          <span>{label}</span>
          <Icon name={open ? "chevron-up" : "chevron-down"} size={14} />
        </Button>
        <Menu
          anchor={anchor}
          open={open}
          onClose={() => setOpen(false)}
          aria-label={label}
          items={members.map(({ decl }) => ({
            label: decl.tabTitle ?? decl.title,
            verbatim: true,
            checked: decl.id === active.decl.id,
            current: decl.id === active.decl.id,
            shortcut: badges[viewKey(group.pluginId, decl.id)]?.toString(),
            run: () => select(decl.id),
          }))}
        />
        <div ref={setStatusSlot} className={styles.scopeStatus} />
      </>
    );
  }
  return (
    <VerbatimTextContext.Provider value={true}>
      <Tabs
        variant="compact"
        panelIdPrefix={id}
        items={members.map(({ decl }) => {
          const badge = badges[viewKey(group.pluginId, decl.id)];
          return {
            id: decl.id,
            label: decl.tabTitle ?? decl.title,
            trailing: badge ? <span className={styles.tabCount}>{badge}</span> : undefined,
          };
        })}
        activeId={active.decl.id}
        onSelect={select}
      />
    </VerbatimTextContext.Provider>
  );
}

export const ReviewHeaderSlot = createContext<{
  actions: HTMLDivElement | null;
  status: HTMLDivElement | null;
  setMenu: (items: MenuItem[]) => void;
} | null>(null);

function GroupView({ group, id }: { group: WindowGroup; id: string }) {
  const { members, active, actionSlot, statusSlot, reviewScopes } = useGroupSelection(group, id);
  const pane = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<"stacked" | "actions" | "inline">("stacked");
  useLayoutEffect(() => {
    const element = pane.current;
    if (!actionSlot || !element) return;
    // A single scope selector leaves more room for actions than a tab strip.
    const measure = () => {
      const width = element.clientWidth;
      if (reviewScopes && width >= 560) setLayout("inline");
      else setLayout(width >= (reviewScopes ? 300 : 400) ? "actions" : "stacked");
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [actionSlot, reviewScopes]);
  const setMenu = useCallback((reviewMenu: MenuItem[]) => group.state.setState({ reviewMenu }), [group]);
  const slots = useMemo(
    () =>
      actionSlot
        ? {
            actions: layout === "stacked" ? null : actionSlot,
            status: layout === "inline" ? statusSlot : null,
            setMenu,
          }
        : null,
    [actionSlot, statusSlot, layout, setMenu],
  );
  const location = useViewLocation();
  const activeId = active?.decl.id;
  const shown = usePaneShown();
  // Like separate tool windows, opened tabs retain their local state until withdrawn.
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    setVisited((previous) => {
      const next = new Set(
        members.filter((m) => previous.has(m.decl.id) || m.decl.id === activeId).map((m) => m.decl.id),
      );
      return next.size === previous.size && [...next].every((id) => previous.has(id)) ? previous : next;
    });
  }, [members, activeId, location]);
  if (!active) return null;
  return (
    <VerbatimTextContext.Provider value={true}>
      <div ref={pane} className={styles.view}>
        {members
          .filter((m) => visited.has(m.decl.id) || m.decl.id === activeId)
          .map((member) => {
            const Body = member.component;
            const selected = member.decl.id === activeId;
            return (
              <div
                key={member.decl.id}
                className={styles.body}
                role={reviewScopes ? "region" : "tabpanel"}
                id={`${id}-panel-${member.decl.id}`}
                aria-labelledby={reviewScopes ? undefined : `${id}-tab-${member.decl.id}`}
                aria-label={reviewScopes ? (member.decl.tabTitle ?? member.decl.title) : undefined}
                hidden={!selected}
              >
                <ToolWindowShownProvider value={shown && selected}>
                  <ReviewHeaderSlot.Provider value={selected ? slots : null}>
                    <Body />
                  </ReviewHeaderSlot.Provider>
                </ToolWindowShownProvider>
              </div>
            );
          })}
      </div>
    </VerbatimTextContext.Provider>
  );
}

function refresh(id: string, group: WindowGroup) {
  const ordered = [...group.members.values()].sort((a, b) => a.order - b.order);
  const first = ordered[0];
  const members = ordered.filter((m) => evaluateWhen(m.decl.when ?? undefined));
  const selected = group.state.getState().selected;
  group.state.setState({
    members,
    reviewScopes: first?.decl.reviewScopes === true,
    selected: selected && members.some((m) => m.decl.id === selected.id) ? selected : null,
  });
  const secondary = first?.decl.secondary === true;
  const hasReview = !!first?.decl.group && ordered.some((member) => member.decl.review);
  const signature =
    first && members.length
      ? JSON.stringify([first.decl.title, first.decl.location, secondary, first.icon, hasReview])
      : "";
  if (signature === group.signature) return;
  group.dispose();
  group.signature = signature;
  group.dispose =
    first && members.length
      ? registerToolWindow({
          id,
          title: first.decl.title,
          verbatim: true,
          anchor: first.decl.location,
          secondary,
          icon: first.icon,
          order: 900,
          useBadge: group.useBadge,
          component: first.decl.group ? group.component : first.component,
          headerContent: first.decl.group ? group.header : undefined,
          headerActions: hasReview ? group.actions : undefined,
          headerMenu: hasReview
            ? function useReviewMenu() {
                return group.state((s) => s.reviewMenu);
              }
            : undefined,
          tabsReplaceTitle: !!first.decl.group,
        })
      : () => {};
}

/** Group names are scoped to their plugin and cannot collide with an ungrouped view id. */
export function registerWindowView(
  pluginId: string,
  decl: WindowView,
  icon: string,
  component: FunctionComponent,
  order = 0,
) {
  const id = decl.group ? `plugin.${pluginId}.group:${decl.group}` : pluginToolWindowId(pluginId, decl.id);
  let group = groups.get(id);
  if (!group) {
    group = {
      pluginId,
      members: new Map(),
      state: create<WindowState>(() => ({
        members: [],
        selected: null,
        fallback: null,
        actionSlot: null,
        reviewMenu: [],
        statusSlot: null,
        reviewScopes: false,
      })),
      dispose: () => {},
      unsubscribe: () => {},
      signature: "",
      component: () => null,
      header: () => null,
      actions: () => null,
      useBadge: () => null,
    };
    const current = group;
    group.component = () => <GroupView group={current} id={id} />;
    group.header = () => <GroupHeader group={current} id={id} />;
    const setSlot = (actionSlot: HTMLDivElement | null) => current.state.setState({ actionSlot });
    group.actions = () => <div ref={setSlot} />;
    group.useBadge = () => useGroupBadge(current);
    group.unsubscribe = useContextKeys.subscribe(() => refresh(id, current));
    groups.set(id, group);
  }
  const current = group;
  const member = { decl, icon, component, order };
  current.members.set(decl.id, member);
  windowsByView.set(viewKey(pluginId, decl.id), { window: id, group: current });
  refresh(id, current);
  return {
    setIcon(next: string) {
      member.icon = next;
      refresh(id, current);
    },
    dispose() {
      current.members.delete(decl.id);
      windowsByView.delete(viewKey(pluginId, decl.id));
      if (current.members.size) refresh(id, current);
      else {
        current.dispose();
        current.unsubscribe();
        groups.delete(id);
      }
    },
  };
}

/** Opening a scope menu preserves its selection. An explicit view still selects that member. */
export function revealWindowView(pluginId: string, view: string) {
  if (view.startsWith("group:")) {
    const id = pluginToolWindowId(pluginId, view);
    const state = groups.get(id)?.state.getState();
    if (state?.reviewScopes && state.members.length) toolWindowService().show(id, true);
    return;
  }
  const entry = windowsByView.get(viewKey(pluginId, view));
  if (!entry?.group.state.getState().members.some((m) => m.decl.id === view)) return;
  selectView(entry.group, entry.window, view);
  toolWindowService().show(entry.window, true);
}

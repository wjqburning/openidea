import { useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { FileDiff, ReviewModel, ReviewReply, ReviewRequest, ReviewTarget } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { tx, VerbatimTextContext } from "@/platform/i18n";
import { editorService, maybeEditorService, useContributions } from "@/workbench/contributions";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Spinner,
  Tree,
  fileIconName,
  showContextMenu,
  type TreeHandle,
} from "@/ui";
import { pluginsBackend } from "../backend";
import { usePluginT } from "../pluginText";
import { bindReviewControls, runReviewAction } from "./reviewActions";
import { pluginDiffData } from "./contentTab";
import { reviewLineCommentContext, REVIEW_LINE_COMMENT } from "./reviewDiff";
import { reviewToolbar, withReviewFilter } from "./reviewToolbar";
import { PluginView, openItemMenu, viewItemProps, treeNodes, type PluginViewProps, type TreeNode } from "./PluginView";
import { currentViewLocation, useViewLocation, useViewRevision } from "./viewStore";
import { ReviewHeaderSlot } from "./viewWindows";
import styles from "./ChangeReview.module.css";
import viewStyles from "./PluginView.module.css";

type Request = (request: ReviewRequest) => Promise<ReviewReply>;
const REVIEW_LOAD_MORE = "openidea.loadMore";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

type ReviewProps = PluginViewProps & {
  reviewInEditor?: boolean;
  embeddedTab?: string;
  initialComparisonKey?: string;
};

export function ChangeReview(props: ReviewProps) {
  const location = useViewLocation();
  return (
    <VerbatimTextContext.Provider value={true}>
      <ReviewMount key={JSON.stringify([props.pluginId, props.view, location])} {...props} />
    </VerbatimTextContext.Provider>
  );
}

function ReviewMount(props: ReviewProps) {
  const { pluginId, view } = props;
  const [mount, setMount] = useState<string | null>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const backend = pluginsBackend();
    let closed = false;
    let id: string | undefined;
    function close() {
      if (id) void backend.review(pluginId, view, id, { kind: "close" }).catch(console.warn);
    }
    void backend.review(pluginId, view, "", { kind: "open" }).then(
      (reply) => {
        if (reply.kind === "mounted") id = reply.value;
        if (closed) close();
        else setMount(id ?? null);
      },
      (e: unknown) => {
        if (!closed) setError(message(e));
      },
    );
    return () => {
      closed = true;
      close();
    };
  }, [pluginId, view]);
  const request = useMemo(
    () => (mount ? (action: ReviewRequest) => pluginsBackend().review(pluginId, view, mount, action) : null),
    [pluginId, view, mount],
  );
  if (error) return <EmptyState title={tx("The plugin could not show this view")}>{error}</EmptyState>;
  if (mount === null)
    return props.embeddedTab ? (
      <EmptyState title={tx("The plugin could not show this view")} />
    ) : (
      <PluginView {...props} />
    );
  if (!mount || !request) return <EmptyState title={tx("Loading")} />;
  return <ReviewPane {...props} mount={mount} request={request} />;
}

function reviewPath(mount: string, comparison: string) {
  return `plugin-diff:/review/${mount}/${encodeURIComponent(comparison)}/`;
}

function snapshot(diff: FileDiff, name: string, mount: string, comparison: string) {
  const data = pluginDiffData(diff, name, name);
  return {
    ...data,
    path: data.path.replace("plugin-diff:/", reviewPath(mount, comparison)),
  };
}

function ReviewPane({
  pluginId,
  view,
  itemMenu,
  label,
  mount,
  request,
  reviewInEditor,
  embeddedTab,
  initialComparisonKey,
}: ReviewProps & {
  mount: string;
  request: Request;
}) {
  const t = usePluginT(pluginId);
  const [model, setModel] = useState<ReviewModel>();
  const headerSlot = useContext(ReviewHeaderSlot);
  const [selected, setSelected] = useState<string>();
  const [previewEnabled, setPreviewEnabled] = useState(!reviewInEditor);
  const [preview, setPreview] = useState<FileDiff | string>();
  const [error, setError] = useState<string>();
  const [reveal, setReveal] = useState<string>();
  const tree = useRef<TreeHandle>(null);
  const options = useRef<HTMLButtonElement>(null);
  const Diff = useContributions((state) => state.editorKinds.get("diff")?.component);
  const revision = useViewRevision(pluginId, embeddedTab ?? view);
  const location = useViewLocation();
  const live = useRef(false);
  const generation = useRef(0);
  // A collapse may also select its parent in the same event. Only another
  // refresh can supersede the pending render and its busy state.
  const refreshGeneration = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const queue = useRef(Promise.resolve());
  const files = useMemo(
    () => new Map(model?.rows.flatMap(({ item, file }) => (file ? [[item.key, file] as const] : []))),
    [model],
  );
  const roots = useMemo(() => treeNodes(model?.rows.map((row) => row.item) ?? []), [model]);
  const file = selected && files.get(selected);
  const target = useMemo(
    () => (selected && file ? { rowKey: selected, comparisonKey: file.comparisonKey } : null),
    [selected, file],
  );

  // Serialize stateful guest events. A slow preview never holds up the next UI selection.
  function enqueue(action: () => Promise<void>, owner = generation) {
    const mine = owner.current;
    queue.current = queue.current
      .then(() => {
        if (live.current && location === currentViewLocation()) return action();
      })
      .catch((e: unknown) => {
        if (live.current && mine === owner.current && location === currentViewLocation()) setError(message(e));
      });
  }

  function invalidate() {
    generation.current++;
    setPreview(undefined);
    setError(undefined);
  }

  function refresh(action?: ReviewRequest, filter?: { trigger: HTMLButtonElement; title: string }) {
    invalidate();
    const mine = ++refreshGeneration.current;
    setRefreshing(true);
    enqueue(async () => {
      try {
        if (action && filter) {
          await withReviewFilter({ pluginId, ...filter }, () => request(action));
        } else if (action) await request(action);
        if (!live.current || mine !== refreshGeneration.current) return;
        const result = await request({ kind: "render" });
        if (!live.current || mine !== refreshGeneration.current) return;
        if (result.kind !== "model") throw new Error(tx("The plugin returned an unexpected response."));
        const data = result.value;
        setModel(data);
        setSelected((key) =>
          data.rows.some((row) => row.item.key === key)
            ? key
            : embeddedTab
              ? data.rows.find((row) => row.file)?.item.key
              : undefined,
        );
        if (action?.kind === "locate") {
          const row = data.rows.find((r) => r.file?.comparisonKey === action.value);
          if (!row) {
            setSelected(undefined);
            setError(tx("File not found"));
            return;
          }
          setSelected(row.item.key);
          setReveal(row.item.key);
        }
      } finally {
        if (live.current && mine === refreshGeneration.current) setRefreshing(false);
      }
    }, refreshGeneration);
  }

  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      generation.current++;
    };
  }, []);
  const onRevision = useEffectEvent(() => {
    // Locate before the first render so collapsed ancestors open and only the requested Diff loads.
    refresh(!model && initialComparisonKey ? { kind: "locate", value: initialComparisonKey } : undefined);
  });
  useEffect(() => {
    onRevision();
  }, [revision]);

  useEffect(() => {
    if (!target || !previewEnabled || refreshing) return;
    let cancelled = false;
    const mine = generation.current;
    setPreview(undefined);
    const current = () =>
      !cancelled && live.current && mine === generation.current && location === currentViewLocation();
    void request({ kind: "preview", value: target }).then(
      (reply) => {
        if (current() && (reply.kind === "message" || reply.kind === "diff")) setPreview(reply.value);
      },
      (e: unknown) => {
        if (current()) setPreview(message(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [request, target, previewEnabled, location, refreshing]);

  useLayoutEffect(() => {
    if (reveal && tree.current?.reveal(reveal)) {
      tree.current.focus();
      setReveal(undefined);
    }
  }, [reveal, model]);

  function select(key: string) {
    if (refreshing || key === selected) return;
    invalidate();
    setSelected(key);
    enqueue(async () => {
      await request({ kind: "tree", value: { kind: "select", key } });
    });
  }

  const previewInEditor = reviewInEditor && !previewEnabled;
  const canComment = model?.toolbar.some((button) => button.id === REVIEW_LINE_COMMENT && button.enabled) === true;
  const commentContext = (target: ReviewTarget) =>
    canComment && location ? reviewLineCommentContext({ pluginId, view, mount, location, target }) : undefined;

  function activate(key: string, eventType: string) {
    const entry = files.get(key);
    if (refreshing || !entry) return;
    const value: ReviewTarget = { rowKey: key, comparisonKey: entry.comparisonKey };
    const mine = generation.current;
    setError(undefined);
    enqueue(async () => {
      if (mine !== generation.current) return;
      // The first click already requested the snapshot. Wait for it, then keep only that exact tab.
      if (previewInEditor && eventType === "dblclick") {
        const editor = maybeEditorService();
        const active = editor?.activeInput?.();
        if (editor && active?.kind === "diff" && active.path?.startsWith(reviewPath(mount, value.comparisonKey))) {
          await editor.openInput(active, { preview: false, focus: true });
        }
        return;
      }
      const reply = await request({ kind: "activate", value });
      if (
        live.current &&
        mine === generation.current &&
        reply.kind === "opened" &&
        location === currentViewLocation()
      ) {
        const data = {
          ...snapshot(reply.value.diff, reply.value.name ?? entry.name, mount, value.comparisonKey),
          context: commentContext(value),
        };
        await executeAction(
          "vcs.openDiff",
          previewInEditor && eventType === "click" ? { ...data, preview: true } : data,
        );
      }
    });
  }

  function locateOpened() {
    const active = editorService().activeInput?.();
    const prefix = `plugin-diff:/review/${mount}/`;
    if (active?.kind !== "diff") return;
    const path = active.path;
    if (typeof path !== "string" || !path.startsWith(prefix)) return;
    const key = path.slice(prefix.length).split("/")[0];
    if (key) refresh({ kind: "locate", value: decodeURIComponent(key) });
  }
  const page = model?.toolbar.find((button) => button.id === REVIEW_LOAD_MORE && button.enabled);
  const { actions, choices, filters } = reviewToolbar(
    model?.toolbar.filter(
      (button) => button.id !== REVIEW_LINE_COMMENT && (button.id !== REVIEW_LOAD_MORE || !!error),
    ) ?? [],
  );
  const slots = !files.size && (choices.length || filters.length) ? headerSlot : null;
  // List entries can open keyed editor tabs. A selected entry must remain
  // activatable after its tab is closed or another editor takes focus.
  const listEntry = (node: TreeNode) => !!slots && !!reviewInEditor && !node.item.expandable && !node.children.length;
  const setMenu = slots?.setMenu;
  const reset = setMenu && actions.find((button) => button.id === "reset");
  const onReset = useEffectEvent(() => {
    if (reset?.enabled && !refreshing) refresh({ kind: "tree", value: { kind: "button", id: reset.id } });
  });
  useLayoutEffect(() => {
    if (!setMenu || !reset) return;
    setMenu([
      {
        label: t(reset.label),
        verbatim: true,
        icon: reset.icon ?? undefined,
        disabled: !reset.enabled || refreshing,
        run: () => onReset(),
      },
    ]);
    return () => setMenu([]);
  }, [setMenu, reset, refreshing]);
  useLayoutEffect(() => {
    if (!model) return;
    return bindReviewControls(mount, {
      preview: previewEnabled,
      directory: model.directory,
      togglePreview() {
        setPreview(undefined);
        setPreviewEnabled((on) => !on);
      },
      locate: locateOpened,
      groupByDirectory: () => refresh({ kind: "groupByDirectory", value: !model.directory }),
      expandAll: () => refresh({ kind: "expandAll" }),
      collapseAll: () => refresh({ kind: "collapseAll" }),
    });
  });

  if (!model) {
    if (!error) return <EmptyState title={tx("Loading")} />;
    return <EmptyState title={error} actions={<Button onClick={() => refresh()}>{tx("Retry")}</Button>} />;
  }
  const expanded = new Set(model.rows.filter((r) => r.item.expanded).map((r) => r.item.key));
  const identity = JSON.stringify([pluginId, embeddedTab ?? view]);
  const togglePreview = () => runReviewAction("togglePreview", mount);

  const fileTree = (
    <Tree<TreeNode>
      handleRef={tree}
      onEndReached={
        page && !refreshing && !error
          ? () => refresh({ kind: "tree", value: { kind: "button", id: page.id } })
          : undefined
      }
      aria-label={tx("Changes")}
      roots={roots}
      getKey={(node) => node.item.key}
      getLabel={(node) => node.item.label}
      getChildren={(node) => (node.children.length ? node.children : node.item.expandable ? undefined : [])}
      isExpandable={(node) => !!node.children.length || node.item.expandable}
      getIcon={(node, isExpanded) => {
        const file = files.get(node.item.key);
        if (file) return fileIconName(node.item.label);
        if (node.item.icon === "folder") return isExpanded ? "folder-open" : "folder";
        return node.item.icon ?? undefined;
      }}
      getDetail={(node) => node.item.detail}
      getTooltip={(node) => files.get(node.item.key)?.name}
      getColor={(node) => {
        const status = files.get(node.item.key)?.status;
        if (!status) return undefined;
        if (status === "conflicted") return "var(--vcs-conflict)";
        if (status === "renamed" || status === "copied" || status === "typeChanged") return "var(--vcs-modified)";
        return `var(--vcs-${status})`;
      }}
      expanded={expanded}
      selected={new Set(selected ? [selected] : [])}
      onExpandedChange={(_, node, isExpanded) =>
        refresh({ kind: "tree", value: { kind: isExpanded ? "expand" : "collapse", key: node.item.key } })
      }
      onSelectionChange={(_, node) => {
        if (!node) return;
        if (listEntry(node)) setSelected(node.item.key);
        else select(node.item.key);
      }}
      activateOnSingleClick={(node) => listEntry(node) || (!!previewInEditor && files.has(node.item.key))}
      onActivate={(node, event) => {
        if (!listEntry(node)) return activate(node.item.key, event.type);
        if (refreshing || event.type === "dblclick") return;
        setError(undefined);
        enqueue(async () => {
          await request({ kind: "tree", value: { kind: "select", key: node.item.key } });
        });
      }}
      onContextMenu={itemMenu ? (node, _, e) => node && openItemMenu(e, itemMenu, node.item.key) : undefined}
      multiSelect={false}
      speedSearchField
      className={styles.tree}
    />
  );
  const refreshButton = actions.find((button) => button.id === "refresh" && button.icon);
  const toolbar = (
    <div
      className={slots?.actions ? styles.headerToolbar : styles.toolbar}
      data-persistent-actions={slots?.actions ? "" : undefined}
      role="toolbar"
      aria-label={tx("Changes")}
    >
      {actions
        .filter((button) => button !== reset)
        .map((button) =>
          button.icon ? (
            <IconButton
              key={button.id}
              icon={button.icon}
              title={t(button.label)}
              size="small"
              aria-busy={(button === refreshButton && refreshing) || undefined}
              aria-disabled={(button === refreshButton && refreshing) || undefined}
              disabled={!button.enabled}
              onClick={() => {
                if (button !== refreshButton || !refreshing)
                  refresh({ kind: "tree", value: { kind: "button", id: button.id } });
              }}
            />
          ) : (
            <Button
              key={button.id}
              variant="ghost"
              size="small"
              disabled={!button.enabled}
              onClick={() => refresh({ kind: "tree", value: { kind: "button", id: button.id } })}
            >
              {t(button.label)}
            </Button>
          ),
        )}
      {page && refreshing && !refreshButton && <Spinner size={14} />}
      {files.size > 0 && (
        <>
          <IconButton
            ref={options}
            icon="eye"
            title={tx("View Options")}
            size="small"
            aria-haspopup="menu"
            onClick={() => {
              const rect = options.current?.getBoundingClientRect();
              if (rect)
                showContextMenu({ x: rect.left, y: rect.bottom }, [
                  { kind: "header", label: tx("Group By") },
                  {
                    label: tx("Directory"),
                    checked: model.directory,
                    run: () => runReviewAction("groupByDirectory", mount),
                  },
                  { kind: "separator" },
                  {
                    label: tx("Show Diff Preview"),
                    checked: previewEnabled,
                    run: togglePreview,
                  },
                ]);
            }}
          />
          <IconButton
            icon="editor-preview"
            title={tx("Preview Diff")}
            size="small"
            pressed={previewEnabled}
            onClick={togglePreview}
          />
          <IconButton
            icon="locate"
            title={tx("Select Opened File")}
            size="small"
            onClick={() => runReviewAction("locate", mount)}
          />
          <IconButton
            icon="expand-all"
            title={tx("Expand All")}
            size="small"
            onClick={() => runReviewAction("expandAll", mount)}
          />
          <IconButton
            icon="collapse-all"
            title={tx("Collapse All")}
            size="small"
            onClick={() => runReviewAction("collapseAll", mount)}
          />
        </>
      )}
    </div>
  );
  const statuses = choices.length > 0 && (
    <div
      className={styles.choices}
      data-inline={slots?.status ? true : undefined}
      role="group"
      aria-label={tx("Status")}
    >
      {choices.map((button) => (
        <Button
          key={button.key}
          size="small"
          variant="ghost"
          aria-pressed={button.selected}
          disabled={!button.enabled}
          onClick={() => refresh({ kind: "tree", value: { kind: "button", id: button.id } })}
        >
          <span>{t(button.label)}</span>
        </Button>
      ))}
    </div>
  );
  return (
    <div
      {...viewItemProps(pluginId, itemMenu, selected)}
      aria-label={label}
      className={styles.root}
      data-focus-scope
      data-readonly-review={mount}
      aria-busy={refreshing}
    >
      {slots?.actions ? createPortal(toolbar, slots.actions) : toolbar}
      {slots?.status ? createPortal(statuses, slots.status) : statuses}
      {filters.length > 0 && (
        <div className={styles.filters} role="group" aria-label={tx("Filters")}>
          {filters.map((button) => (
            <Button
              key={button.id}
              size="small"
              variant="ghost"
              title={t(button.label)}
              aria-haspopup="dialog"
              disabled={!button.enabled}
              onClick={(event) => {
                const trigger = event.currentTarget;
                trigger.focus({ preventScroll: true });
                refresh(
                  { kind: "tree", value: { kind: "button", id: button.id } },
                  { trigger, title: t(button.label) },
                );
              }}
            >
              <span>{t(button.label)}</span>
              <Icon name="chevron-down" size={12} />
            </Button>
          ))}
        </div>
      )}
      {error && (
        <div className={viewStyles.error} role="alert">
          {error}
        </div>
      )}
      <div className={styles.content}>
        {previewEnabled ? (
          <SplitGroup
            orientation={embeddedTab ? "horizontal" : "vertical"}
            storageKey={`openidea.plugins.readonlyReview.${identity}`}
          >
            <SplitPanel id={`${identity}-tree`} defaultSize={embeddedTab ? "28%" : "50%"} minSize="100px">
              {fileTree}
            </SplitPanel>
            <SplitHandle />
            <SplitPanel id={`${identity}-preview`} minSize="100px">
              {preview && typeof preview !== "string" && file && target && Diff ? (
                <Diff
                  key={target.comparisonKey}
                  input={{
                    kind: "diff",
                    key: target.comparisonKey,
                    data: {
                      ...snapshot(preview, file.name, mount, target.comparisonKey),
                      context: commentContext(target),
                      embedded: true,
                    },
                  }}
                />
              ) : (
                <EmptyState
                  title={
                    typeof preview === "string"
                      ? preview
                      : target
                        ? tx("Loading")
                        : tx("Select a file to preview its diff")
                  }
                />
              )}
            </SplitPanel>
          </SplitGroup>
        ) : (
          fileTree
        )}
      </div>
      {model.status && <div className={viewStyles.status}>{t(model.status)}</div>}
    </div>
  );
}

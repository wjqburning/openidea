import type { ReviewTarget } from "@/bindings";
import {
  registerDiffViewerProvider,
  type DiffPaneSide,
  type DiffViewerContribution,
  type DiffViewerHost,
} from "@/features/vcs/diffViewerProviders";
import { EMPTY_REVIEW_GUTTER, reviewGutter, setReviewGutterState } from "@/features/vcs/reviewGutter";
import { tx } from "@/platform/i18n";
import { notifications } from "@/workbench/contributions";
import { pluginsBackend } from "../backend";
import { currentViewLocation } from "./viewStore";

export const REVIEW_LINE_COMMENT = "add-line-comment";
const KIND = "plugin.changeReviewLineComment";

interface ReviewOrigin {
  pluginId: string;
  view: string;
  mount: string;
  location: string;
  target: ReviewTarget;
}

export function reviewLineCommentContext(origin: ReviewOrigin) {
  return { kind: KIND, ...origin };
}

class ReviewLineComment implements DiffViewerContribution {
  private host: DiffViewerHost | null = null;
  private pending = false;

  constructor(private readonly origin: ReviewOrigin) {}

  extensions({ side }: { side: DiffPaneSide }) {
    return reviewGutter({
      singleLine: true,
      requestNewComment: ({ start }) => void this.add(side, start),
      cancelNewComment: () => undefined,
      toggleComments: () => undefined,
    });
  }

  attach(host: DiffViewerHost) {
    this.host = host;
    for (const pane of host.panes()) {
      pane.view.dispatch({
        effects: setReviewGutterState.of({
          ...EMPTY_REVIEW_GUTTER,
          commentable: [{ start: 0, end: this.lineCount(pane.side) }],
        }),
      });
    }
    return () => {
      if (this.host === host) this.host = null;
    };
  }

  private lineCount(side: DiffPaneSide) {
    const host = this.host;
    if (!host?.panes().some((pane) => pane.side === side)) return 0;
    const value = host.data[side];
    if (value.type !== "text" || value.absent || !value.text) return 0;
    return host.doc(side).lines - Number(value.text.endsWith("\n"));
  }

  contextMenuItems({ side, line }: { side: DiffPaneSide; line: number }) {
    if (line < 0 || line >= this.lineCount(side)) return [];
    return [{ label: tx("Add Review Comment"), run: () => void this.add(side, line) }];
  }

  private async add(side: DiffPaneSide, line: number) {
    if (this.pending || line < 0 || line >= this.lineCount(side)) return;
    const { pluginId, view, mount, location, target } = this.origin;
    if (location !== currentViewLocation()) return;
    this.pending = true;
    try {
      await pluginsBackend().review(pluginId, view, mount, {
        kind: "tree",
        value: { kind: "message", text: JSON.stringify({ ...target, side, line }) },
      });
    } catch (error) {
      notifications().notify({
        group: "plugins",
        level: "error",
        title: tx("Add Review Comment"),
        body: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.pending = false;
    }
  }
}

export function registerPluginReviewDiff() {
  return registerDiffViewerProvider({
    id: KIND,
    create(data) {
      if (data.context?.kind !== KIND || !data.path.startsWith("plugin-diff:/review/")) return null;
      const { pluginId, view, mount, location, target } = data.context;
      if (
        typeof pluginId !== "string" ||
        typeof view !== "string" ||
        typeof mount !== "string" ||
        typeof location !== "string" ||
        typeof target !== "object" ||
        !target ||
        !("rowKey" in target) ||
        typeof target.rowKey !== "string" ||
        !("comparisonKey" in target) ||
        typeof target.comparisonKey !== "string"
      )
        return null;
      return new ReviewLineComment({
        pluginId,
        view,
        mount,
        location,
        target: { rowKey: target.rowKey, comparisonKey: target.comparisonKey },
      });
    },
  });
}

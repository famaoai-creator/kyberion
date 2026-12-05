import type {
  ThoughtAttentionTarget,
  ThoughtSpaceAttentionMode,
  ThoughtSpaceState,
  ThoughtSpaceView,
} from '@agent/shared-interaction';

export declare const KB_THOUGHT_SPACE_MESSAGE_KEYS: Readonly<{
  viewBoard: string;
  viewGraph: string;
  viewMindmap: string;
  viewOutline: string;
  modeCalm: string;
  modeBalanced: string;
  modeActive: string;
  pin: string;
  unpin: string;
  pinnedBadge: string;
  pointingBadge: string;
  summaryHeading: string;
  summaryEmpty: string;
  canvasEmpty: string;
  shelfHeading: string;
  shelfEmpty: string;
  shelfOpen: string;
  shelfOpened: string;
  artifactClose: string;
  unclustered: string;
  statusIdle: string;
  viewSwitcherLabel: string;
  modeSwitcherLabel: string;
}>;

export interface MountThoughtSpaceCanvasOptions {
  initialState?: ThoughtSpaceState;
  document?: Document;
  bundle?: { locale?: string; messages?: Readonly<Record<string, string>> } | null;
  messages?: Readonly<Record<string, string>> | null;
  locale?: string;
  t?: (key: string, params?: Record<string, unknown>) => string;
  hoverDwellMs?: number;
  now?: () => number;
  timers?: {
    setTimeout: (cb: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
  };
  onHoverConfirm?: (target: ThoughtAttentionTarget) => void;
  onHoverEnd?: () => void;
  onTogglePin?: (nodeId: string) => void;
  onSwitchView?: (view: ThoughtSpaceView) => void;
  onSwitchAttentionMode?: (mode: ThoughtSpaceAttentionMode) => void;
  onOpenShelf?: (shelfId: string) => void;
  onCloseArtifact?: (artifactId: string) => void;
  onA2UIAction?: (action: unknown) => void;
}

export interface ThoughtSpaceCanvasController {
  update(nextState: ThoughtSpaceState, nowMs?: number): void;
  setBundle(
    nextBundle: { locale?: string; messages?: Readonly<Record<string, string>> } | null,
    nextLocale?: string
  ): void;
  setHighlight(nodeIds: readonly string[]): void;
  dispose(): void;
}

export declare function mountThoughtSpaceCanvas(
  container: Element,
  options?: MountThoughtSpaceCanvasOptions
): ThoughtSpaceCanvasController;

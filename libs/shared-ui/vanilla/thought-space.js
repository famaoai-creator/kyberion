/*
 * Kyberion UI — Shared Thought Space vanilla canvas component (Phase C-3).
 *
 * Dependency-free ES module built with createElement/createElementNS +
 * textContent only (zero innerHTML). Renders the 4 thought-space views
 * (board, graph, mindmap, outline), 400ms Deixis hover dwell + click-to-pin,
 * B16/B17 calm/balanced/active switcher, Quiet Shelf, opened A2UI artifacts
 * (via `renderA2UI`), and footer background task status bar.
 */
/* global document, globalThis */
import { createTranslator, disposeA2UI, renderA2UI } from './kyberion-ui.js';
import {
  KB_THOUGHT_SPACE_DEFAULT_DWELL_MS,
  KB_THOUGHT_SPACE_MODES,
  KB_THOUGHT_SPACE_VIEWS,
  groupNodesByCluster,
  isNodeHighlighted,
  layoutGraphView,
  layoutMindmapView,
} from './thought-space-layout.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export const KB_THOUGHT_SPACE_MESSAGE_KEYS = Object.freeze({
  viewBoard: 'ui:thought_space_view_board',
  viewGraph: 'ui:thought_space_view_graph',
  viewMindmap: 'ui:thought_space_view_mindmap',
  viewOutline: 'ui:thought_space_view_outline',
  modeCalm: 'ui:thought_space_mode_calm',
  modeBalanced: 'ui:thought_space_mode_balanced',
  modeActive: 'ui:thought_space_mode_active',
  pin: 'ui:thought_space_pin',
  unpin: 'ui:thought_space_unpin',
  pinnedBadge: 'ui:thought_space_pinned_badge',
  pointingBadge: 'ui:thought_space_pointing_badge',
  summaryHeading: 'ui:thought_space_summary_heading',
  summaryEmpty: 'ui:thought_space_summary_empty',
  canvasEmpty: 'ui:thought_space_canvas_empty',
  shelfHeading: 'ui:thought_space_shelf_heading',
  shelfEmpty: 'ui:thought_space_shelf_empty',
  shelfOpen: 'ui:thought_space_shelf_open',
  shelfOpened: 'ui:thought_space_shelf_opened',
  artifactClose: 'ui:thought_space_artifact_close',
  unclustered: 'ui:thought_space_unclustered',
  statusIdle: 'ui:thought_space_status_idle',
  viewSwitcherLabel: 'ui:thought_space_view_switcher_label',
  modeSwitcherLabel: 'ui:thought_space_mode_switcher_label',
});

const VIEW_LABEL_KEYS = Object.freeze({
  board: KB_THOUGHT_SPACE_MESSAGE_KEYS.viewBoard,
  graph: KB_THOUGHT_SPACE_MESSAGE_KEYS.viewGraph,
  mindmap: KB_THOUGHT_SPACE_MESSAGE_KEYS.viewMindmap,
  outline: KB_THOUGHT_SPACE_MESSAGE_KEYS.viewOutline,
});

const MODE_LABEL_KEYS = Object.freeze({
  calm: KB_THOUGHT_SPACE_MESSAGE_KEYS.modeCalm,
  balanced: KB_THOUGHT_SPACE_MESSAGE_KEYS.modeBalanced,
  active: KB_THOUGHT_SPACE_MESSAGE_KEYS.modeActive,
});

function el(doc, tag, attrs = {}, text = '') {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text) node.textContent = text;
  return node;
}

function svgEl(doc, tag, attrs = {}, text = '') {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text) node.textContent = text;
  return node;
}

function truncateLabel(text, maxUnits = 24) {
  const str = String(text ?? '');
  let used = 0;
  let out = '';
  for (const ch of str) {
    const step = (ch.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1;
    if (used + step > maxUnits) return `${out}…`;
    out += ch;
    used += step;
  }
  return str;
}

const SAFE_MEDIA_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_MEDIA_HTTP_URL = /^https?:\/\//i;

function safeMediaUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (SAFE_MEDIA_DATA_URL.test(trimmed)) return trimmed;
  if (trimmed.startsWith('blob:')) return trimmed;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (SAFE_MEDIA_HTTP_URL.test(trimmed)) return trimmed;
  return null;
}

/**
 * Mount the Shared Thought Space canvas into `container`.
 */
export function mountThoughtSpaceCanvas(container, options = {}) {
  const doc = options.document ?? container.ownerDocument ?? document;
  const nowFn = options.now ?? (() => Date.now());
  const setTimerFn = options.timers?.setTimeout ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
  const clearTimerFn = options.timers?.clearTimeout ?? ((id) => globalThis.clearTimeout(id));
  const hoverDwellMs = options.hoverDwellMs ?? KB_THOUGHT_SPACE_DEFAULT_DWELL_MS;

  let currentMessages = options.messages ?? options.bundle?.messages ?? null;
  let currentLocale = options.locale ?? options.bundle?.locale;
  let t = createTranslator({ messages: currentMessages, t: options.t });
  let currentState = options.initialState ?? null;
  let lastRenderNowMs = nowFn();
  let disposed = false;
  let dwellTimer = null;
  let pendingHoverKey = null;
  const artifactHosts = [];
  const nodeElementsById = new Map();
  const shelfElementsById = new Map();

  function cancelDwell() {
    if (dwellTimer !== null) {
      clearTimerFn(dwellTimer);
      dwellTimer = null;
    }
    pendingHoverKey = null;
  }

  function wireHoverTarget(element, kind, id) {
    const startHover = () => {
      if (disposed) return;
      const key = `${kind}:${id}`;
      if (pendingHoverKey === key && dwellTimer !== null) return;
      cancelDwell();
      pendingHoverKey = key;
      const sinceMs = nowFn();
      dwellTimer = setTimerFn(() => {
        dwellTimer = null;
        if (disposed || pendingHoverKey !== key) return;
        options.onHoverConfirm?.({ kind, id, since_ms: sinceMs });
      }, hoverDwellMs);
    };
    const endHover = () => {
      if (disposed) return;
      const key = `${kind}:${id}`;
      if (pendingHoverKey === key || currentState?.attention?.hover_target?.id === id) {
        cancelDwell();
        options.onHoverEnd?.();
      }
    };
    element.addEventListener('mouseenter', startHover);
    element.addEventListener('focus', startHover);
    element.addEventListener('mouseleave', endHover);
    element.addEventListener('blur', endHover);
  }

  function registerNodeElement(nodeId, element) {
    const existing = nodeElementsById.get(nodeId) ?? [];
    existing.push(element);
    nodeElementsById.set(nodeId, existing);
  }

  function registerShelfElement(shelfId, element) {
    const existing = shelfElementsById.get(shelfId) ?? [];
    existing.push(element);
    shelfElementsById.set(shelfId, existing);
  }

  function structuralKey(state, nowMs) {
    if (!state) return '';
    return JSON.stringify({
      active_view: state.attention?.active_view ?? 'board',
      attention_mode: state.attention?.attention_mode ?? 'balanced',
      pinned_ids: state.attention?.pinned_ids ?? [],
      running_summary: state.running_summary ?? null,
      nodes: state.nodes ?? [],
      highlights: (Array.isArray(state.nodes) ? state.nodes : []).map((n) =>
        isNodeHighlighted(n, nowMs)
      ),
      clusters: state.clusters ?? [],
      edges: state.edges ?? [],
      shelf: state.shelf ?? [],
      opened_artifacts: state.opened_artifacts ?? [],
      background_tasks: state.background_tasks ?? [],
    });
  }

  function syncHoverAttributes(state) {
    const hover = state?.attention?.hover_target;
    for (const [nodeId, elements] of nodeElementsById.entries()) {
      const value = hover?.kind === 'node' && hover.id === nodeId ? 'true' : 'false';
      for (const element of elements) element.setAttribute('data-hovered', value);
    }
    for (const [shelfId, elements] of shelfElementsById.entries()) {
      const value = hover?.kind === 'shelf' && hover.id === shelfId ? 'true' : 'false';
      for (const element of elements) element.setAttribute('data-hovered', value);
    }
  }

  function isHovered(kind, id) {
    const target = currentState?.attention?.hover_target;
    return Boolean(target && target.kind === kind && target.id === id);
  }

  function disposeMountedArtifacts() {
    while (artifactHosts.length > 0) {
      const host = artifactHosts.pop();
      disposeA2UI(host);
    }
  }

  function clearContainer() {
    disposeMountedArtifacts();
    nodeElementsById.clear();
    shelfElementsById.clear();
    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }
  }

  function renderToolbar(state) {
    const bar = el(doc, 'div', { class: 'kb-thought-space__toolbar' });
    const tabs = el(doc, 'div', {
      class: 'kb-thought-space__tabs',
      role: 'tablist',
      'aria-label': t(KB_THOUGHT_SPACE_MESSAGE_KEYS.viewSwitcherLabel),
    });
    const activeView = state.attention?.active_view ?? 'board';
    for (const view of KB_THOUGHT_SPACE_VIEWS) {
      const btn = el(
        doc,
        'button',
        {
          type: 'button',
          class: 'kb-thought-space__tab',
          role: 'tab',
          'data-view': view,
          'aria-selected': view === activeView ? 'true' : 'false',
        },
        t(VIEW_LABEL_KEYS[view])
      );
      btn.addEventListener('click', () => options.onSwitchView?.(view));
      tabs.appendChild(btn);
    }

    const modes = el(doc, 'div', {
      class: 'kb-thought-space__modes',
      role: 'group',
      'aria-label': t(KB_THOUGHT_SPACE_MESSAGE_KEYS.modeSwitcherLabel),
    });
    const activeMode = state.attention?.attention_mode ?? 'balanced';
    for (const mode of KB_THOUGHT_SPACE_MODES) {
      const btn = el(
        doc,
        'button',
        {
          type: 'button',
          class: 'kb-thought-space__mode-btn',
          'data-mode': mode,
          'aria-pressed': mode === activeMode ? 'true' : 'false',
        },
        t(MODE_LABEL_KEYS[mode])
      );
      btn.addEventListener('click', () => options.onSwitchAttentionMode?.(mode));
      modes.appendChild(btn);
    }

    bar.appendChild(tabs);
    bar.appendChild(modes);
    return bar;
  }

  function renderSummary(state) {
    const wrap = el(doc, 'section', { class: 'kb-thought-space__summary' });
    const summaryTitle =
      state.running_summary?.title || t(KB_THOUGHT_SPACE_MESSAGE_KEYS.summaryHeading);
    wrap.appendChild(el(doc, 'h3', { class: 'kb-thought-space__summary-title' }, summaryTitle));
    const bullets = Array.isArray(state.running_summary?.bullets)
      ? state.running_summary.bullets
      : [];
    if (bullets.length === 0) {
      wrap.appendChild(
        el(
          doc,
          'p',
          { class: 'kb-thought-space__empty' },
          t(KB_THOUGHT_SPACE_MESSAGE_KEYS.summaryEmpty)
        )
      );
      return wrap;
    }
    const ul = el(doc, 'ul', { class: 'kb-thought-space__summary-list' });
    for (const bullet of bullets) {
      ul.appendChild(el(doc, 'li', {}, bullet));
    }
    wrap.appendChild(ul);
    return wrap;
  }

  function buildNodeCard(node, nowMs) {
    const highlighted = isNodeHighlighted(node, nowMs);
    const hovered = isHovered('node', node.id);
    const card = el(doc, 'article', {
      class: 'kb-thought-space__card',
      tabindex: '0',
      'data-node-id': node.id,
      'data-node-kind': node.kind,
      'data-pinned': node.pinned ? 'true' : 'false',
      'data-highlighted': highlighted ? 'true' : 'false',
      'data-hovered': hovered ? 'true' : 'false',
    });
    wireHoverTarget(card, 'node', node.id);
    registerNodeElement(node.id, card);

    const head = el(doc, 'div', { class: 'kb-thought-space__card-head' });
    head.appendChild(el(doc, 'span', { class: 'kb-thought-space__card-title' }, node.label));
    const pinBtn = el(
      doc,
      'button',
      {
        type: 'button',
        class: 'kb-thought-space__pin-btn',
        'aria-pressed': node.pinned ? 'true' : 'false',
      },
      t(node.pinned ? KB_THOUGHT_SPACE_MESSAGE_KEYS.unpin : KB_THOUGHT_SPACE_MESSAGE_KEYS.pin)
    );
    pinBtn.addEventListener('click', () => options.onTogglePin?.(node.id));
    head.appendChild(pinBtn);
    card.appendChild(head);

    if (node.summary) {
      card.appendChild(el(doc, 'p', { class: 'kb-thought-space__card-summary' }, node.summary));
    }

    const meta = el(doc, 'div', { class: 'kb-thought-space__card-meta' });
    meta.appendChild(el(doc, 'span', { class: 'kb-thought-space__badge' }, node.kind));
    if (node.pinned) {
      meta.appendChild(
        el(
          doc,
          'span',
          { class: 'kb-thought-space__badge' },
          t(KB_THOUGHT_SPACE_MESSAGE_KEYS.pinnedBadge)
        )
      );
    }
    if (hovered) {
      meta.appendChild(
        el(
          doc,
          'span',
          { class: 'kb-thought-space__badge' },
          t(KB_THOUGHT_SPACE_MESSAGE_KEYS.pointingBadge)
        )
      );
    }
    card.appendChild(meta);
    return card;
  }

  function renderBoardView(state, nowMs) {
    const board = el(doc, 'div', { class: 'kb-thought-space__board' });
    const groups = groupNodesByCluster(state.nodes, state.clusters);
    for (const group of groups) {
      const box = el(doc, 'section', {
        class: 'kb-thought-space__cluster',
        'data-cluster-id': group.id ?? '__general__',
      });
      const title = group.title ?? t(KB_THOUGHT_SPACE_MESSAGE_KEYS.unclustered);
      box.appendChild(el(doc, 'h4', { class: 'kb-thought-space__cluster-title' }, title));
      const cards = el(doc, 'div', { class: 'kb-thought-space__cards' });
      for (const node of group.nodes) {
        cards.appendChild(buildNodeCard(node, nowMs));
      }
      box.appendChild(cards);
      board.appendChild(box);
    }
    return board;
  }

  function buildSvgNodeGroup(placed, nowMs) {
    const node = placed.node;
    const grp = svgEl(doc, 'g', {
      class: 'kb-thought-space__svg-node',
      tabindex: '0',
      'data-node-id': node.id,
      'data-pinned': node.pinned ? 'true' : 'false',
      'data-highlighted': isNodeHighlighted(node, nowMs) ? 'true' : 'false',
      'data-hovered': isHovered('node', node.id) ? 'true' : 'false',
    });
    wireHoverTarget(grp, 'node', node.id);
    registerNodeElement(node.id, grp);
    grp.addEventListener('click', () => options.onTogglePin?.(node.id));
    grp.appendChild(
      svgEl(doc, 'rect', {
        x: placed.x,
        y: placed.y,
        width: placed.width,
        height: placed.height,
        rx: '6',
      })
    );
    grp.appendChild(
      svgEl(
        doc,
        'text',
        {
          x: placed.x + placed.width / 2,
          y: placed.y + placed.height / 2 + 4,
          'text-anchor': 'middle',
        },
        truncateLabel(node.label)
      )
    );
    return grp;
  }

  function renderGraphView(state, nowMs) {
    const layout = layoutGraphView(state.nodes, state.edges);
    const svg = svgEl(doc, 'svg', {
      class: 'kb-thought-space__svg',
      viewBox: `0 0 ${layout.width} ${layout.height}`,
      role: 'img',
    });
    for (const edge of layout.edges) {
      svg.appendChild(
        svgEl(doc, 'line', {
          class: 'kb-thought-space__svg-edge',
          x1: edge.x1,
          y1: edge.y1,
          x2: edge.x2,
          y2: edge.y2,
        })
      );
    }
    for (const placed of layout.nodes) {
      svg.appendChild(buildSvgNodeGroup(placed, nowMs));
    }
    return svg;
  }

  function renderMindmapView(state, nowMs) {
    const rootTitle =
      state.running_summary?.title || t(KB_THOUGHT_SPACE_MESSAGE_KEYS.summaryHeading);
    const layout = layoutMindmapView(state.nodes, state.clusters, { rootTitle });
    const svg = svgEl(doc, 'svg', {
      class: 'kb-thought-space__svg',
      viewBox: `0 0 ${layout.width} ${layout.height}`,
      role: 'img',
    });
    for (const d of layout.paths) {
      svg.appendChild(svgEl(doc, 'path', { class: 'kb-thought-space__svg-edge', d }));
    }
    const rootGrp = svgEl(doc, 'g', { class: 'kb-thought-space__svg-node' });
    rootGrp.appendChild(
      svgEl(doc, 'rect', {
        x: layout.root.x,
        y: layout.root.y,
        width: layout.root.width,
        height: layout.root.height,
        rx: '8',
      })
    );
    rootGrp.appendChild(
      svgEl(
        doc,
        'text',
        {
          x: layout.root.x + layout.root.width / 2,
          y: layout.root.y + layout.root.height / 2 + 4,
          'text-anchor': 'middle',
        },
        truncateLabel(layout.root.title, 20)
      )
    );
    svg.appendChild(rootGrp);

    for (const branch of layout.branches) {
      const grp = svgEl(doc, 'g', { class: 'kb-thought-space__svg-node' });
      grp.appendChild(
        svgEl(doc, 'rect', {
          x: branch.x,
          y: branch.y,
          width: branch.width,
          height: branch.height,
          rx: '6',
        })
      );
      grp.appendChild(
        svgEl(
          doc,
          'text',
          {
            x: branch.x + branch.width / 2,
            y: branch.y + branch.height / 2 + 4,
            'text-anchor': 'middle',
          },
          truncateLabel(branch.title ?? t(KB_THOUGHT_SPACE_MESSAGE_KEYS.unclustered))
        )
      );
      svg.appendChild(grp);
    }

    for (const leaf of layout.leaves) {
      svg.appendChild(buildSvgNodeGroup(leaf, nowMs));
    }
    return svg;
  }

  function renderOutlineView(state, nowMs) {
    const list = el(doc, 'ul', { class: 'kb-thought-space__outline' });
    const groups = groupNodesByCluster(state.nodes, state.clusters);
    for (const group of groups) {
      const clusterLi = el(doc, 'li', {});
      clusterLi.appendChild(
        el(doc, 'strong', {}, group.title ?? t(KB_THOUGHT_SPACE_MESSAGE_KEYS.unclustered))
      );
      const subUl = el(doc, 'ul', { class: 'kb-thought-space__outline' });
      for (const node of group.nodes) {
        const li = el(doc, 'li', {
          class: 'kb-thought-space__outline-item',
          tabindex: '0',
          'data-node-id': node.id,
          'data-pinned': node.pinned ? 'true' : 'false',
          'data-highlighted': isNodeHighlighted(node, nowMs) ? 'true' : 'false',
          'data-hovered': isHovered('node', node.id) ? 'true' : 'false',
        });
        wireHoverTarget(li, 'node', node.id);
        registerNodeElement(node.id, li);
        li.appendChild(el(doc, 'span', {}, node.label));
        const pinBtn = el(
          doc,
          'button',
          { type: 'button', class: 'kb-thought-space__pin-btn' },
          t(node.pinned ? KB_THOUGHT_SPACE_MESSAGE_KEYS.unpin : KB_THOUGHT_SPACE_MESSAGE_KEYS.pin)
        );
        pinBtn.addEventListener('click', () => options.onTogglePin?.(node.id));
        li.appendChild(pinBtn);
        subUl.appendChild(li);
      }
      clusterLi.appendChild(subUl);
      list.appendChild(clusterLi);
    }
    return list;
  }

  function renderCanvas(state, nowMs) {
    const canvas = el(doc, 'div', {
      class: 'kb-thought-space__canvas',
      'data-view': state.attention?.active_view ?? 'board',
    });
    if (!Array.isArray(state.nodes) || state.nodes.length === 0) {
      canvas.appendChild(
        el(
          doc,
          'p',
          { class: 'kb-thought-space__empty' },
          t(KB_THOUGHT_SPACE_MESSAGE_KEYS.canvasEmpty)
        )
      );
      return canvas;
    }

    switch (state.attention?.active_view) {
      case 'graph':
        canvas.appendChild(renderGraphView(state, nowMs));
        break;
      case 'mindmap':
        canvas.appendChild(renderMindmapView(state, nowMs));
        break;
      case 'outline':
        canvas.appendChild(renderOutlineView(state, nowMs));
        break;
      case 'board':
      default:
        canvas.appendChild(renderBoardView(state, nowMs));
        break;
    }
    return canvas;
  }

  function renderArtifacts(state) {
    const tray = el(doc, 'div', { class: 'kb-thought-space__artifacts' });
    const items = Array.isArray(state.opened_artifacts) ? state.opened_artifacts : [];
    for (const artifact of items) {
      const panel = el(doc, 'section', {
        class: 'kb-thought-space__artifact',
        'data-artifact-id': artifact.id,
      });
      const head = el(doc, 'div', { class: 'kb-thought-space__artifact-head' });
      head.appendChild(
        el(doc, 'h4', { class: 'kb-thought-space__artifact-title' }, artifact.title)
      );
      const closeBtn = el(
        doc,
        'button',
        { type: 'button', class: 'kb-thought-space__close-btn' },
        t(KB_THOUGHT_SPACE_MESSAGE_KEYS.artifactClose)
      );
      closeBtn.addEventListener('click', () => options.onCloseArtifact?.(artifact.id));
      head.appendChild(closeBtn);
      panel.appendChild(head);

      const body = el(doc, 'div', { class: 'kb-thought-space__artifact-body' });
      const safeMedia = artifact.kind === 'media' ? safeMediaUrl(artifact.media_url) : null;
      if (artifact.kind === 'a2ui' && Array.isArray(artifact.a2ui_messages)) {
        renderA2UI(body, artifact.a2ui_messages, {
          document: doc,
          messages: currentMessages,
          locale: currentLocale,
          onAction: options.onA2UIAction,
        });
        artifactHosts.push(body);
      } else if (safeMedia) {
        const figure = el(doc, 'figure', { class: 'kb-thought-space__media' });
        figure.appendChild(
          el(doc, 'img', {
            class: 'kb-thought-space__media-img',
            src: safeMedia,
            alt: artifact.media_alt || artifact.title,
          })
        );
        if (artifact.caption) {
          figure.appendChild(
            el(doc, 'figcaption', { class: 'kb-thought-space__media-caption' }, artifact.caption)
          );
        }
        body.appendChild(figure);
      } else if (artifact.shelf_id) {
        const shelfItem = state.shelf?.find((s) => s.id === artifact.shelf_id);
        if (shelfItem?.snippet) {
          body.appendChild(
            el(doc, 'p', { class: 'kb-thought-space__shelf-snippet' }, shelfItem.snippet)
          );
        }
      }
      panel.appendChild(body);
      tray.appendChild(panel);
    }
    return tray;
  }

  function renderShelf(state) {
    const aside = el(doc, 'aside', { class: 'kb-thought-space__shelf' });
    aside.appendChild(
      el(
        doc,
        'h3',
        { class: 'kb-thought-space__shelf-title' },
        t(KB_THOUGHT_SPACE_MESSAGE_KEYS.shelfHeading)
      )
    );
    const items = Array.isArray(state.shelf) ? state.shelf : [];
    if (items.length === 0) {
      aside.appendChild(
        el(
          doc,
          'p',
          { class: 'kb-thought-space__empty' },
          t(KB_THOUGHT_SPACE_MESSAGE_KEYS.shelfEmpty)
        )
      );
      return aside;
    }
    for (const item of items) {
      const card = el(doc, 'article', {
        class: 'kb-thought-space__shelf-item',
        tabindex: '0',
        'data-shelf-id': item.id,
        'data-opened': item.opened ? 'true' : 'false',
        'data-hovered': isHovered('shelf', item.id) ? 'true' : 'false',
      });
      wireHoverTarget(card, 'shelf', item.id);
      registerShelfElement(item.id, card);
      card.appendChild(el(doc, 'div', { class: 'kb-thought-space__shelf-item-title' }, item.title));
      if (item.snippet) {
        card.appendChild(el(doc, 'p', { class: 'kb-thought-space__shelf-snippet' }, item.snippet));
      }
      const btn = el(
        doc,
        'button',
        { type: 'button', class: 'kb-thought-space__shelf-btn' },
        t(
          item.opened
            ? KB_THOUGHT_SPACE_MESSAGE_KEYS.shelfOpened
            : KB_THOUGHT_SPACE_MESSAGE_KEYS.shelfOpen
        )
      );
      btn.addEventListener('click', () => options.onOpenShelf?.(item.id));
      card.appendChild(btn);
      aside.appendChild(card);
    }
    return aside;
  }

  function renderFooter(state) {
    const footer = el(doc, 'footer', { class: 'kb-thought-space__footer' });
    const tasks = Array.isArray(state.background_tasks) ? state.background_tasks : [];
    if (tasks.length === 0) {
      footer.appendChild(el(doc, 'span', {}, t(KB_THOUGHT_SPACE_MESSAGE_KEYS.statusIdle)));
      return footer;
    }
    for (const task of tasks) {
      footer.appendChild(
        el(
          doc,
          'span',
          { class: 'kb-thought-space__badge', 'data-status': task.status },
          `${task.label} (${task.status})`
        )
      );
    }
    return footer;
  }

  function render(state, nowMs = nowFn()) {
    if (disposed) return;
    currentState = state;
    lastRenderNowMs = nowMs;
    clearContainer();
    if (!state) return;

    const root = el(doc, 'div', {
      class: 'kb-thought-space',
      'data-view': state.attention?.active_view ?? 'board',
      'data-mode': state.attention?.attention_mode ?? 'balanced',
    });
    root.appendChild(renderToolbar(state));
    root.appendChild(renderSummary(state));

    const hasShelf = Array.isArray(state.shelf) && state.shelf.length > 0;
    const body = el(doc, 'div', {
      class: 'kb-thought-space__body',
      'data-has-shelf': hasShelf ? 'true' : 'false',
    });
    const main = el(doc, 'div', { class: 'kb-thought-space__main' });
    main.appendChild(renderCanvas(state, nowMs));
    if (Array.isArray(state.opened_artifacts) && state.opened_artifacts.length > 0) {
      main.appendChild(renderArtifacts(state));
    }
    body.appendChild(main);
    body.appendChild(renderShelf(state));

    root.appendChild(body);
    root.appendChild(renderFooter(state));
    container.appendChild(root);
  }

  if (currentState) {
    render(currentState, lastRenderNowMs);
  }

  return {
    update(nextState, nowMs) {
      const targetNow = nowMs ?? nowFn();
      if (
        currentState &&
        nextState &&
        structuralKey(currentState, lastRenderNowMs) === structuralKey(nextState, targetNow)
      ) {
        currentState = nextState;
        lastRenderNowMs = targetNow;
        syncHoverAttributes(nextState);
        return;
      }
      render(nextState, targetNow);
    },
    setBundle(nextBundle, nextLocale) {
      currentMessages = nextBundle?.messages ?? null;
      currentLocale = nextLocale ?? nextBundle?.locale ?? currentLocale;
      t = createTranslator({ messages: currentMessages, t: options.t });
      if (currentState) render(currentState, lastRenderNowMs);
    },
    setHighlight(nodeIds) {
      if (disposed) return;
      const targetSet = new Set(Array.isArray(nodeIds) ? nodeIds : []);
      for (const [nodeId, elements] of nodeElementsById.entries()) {
        const value = targetSet.has(nodeId) ? 'true' : 'false';
        for (const element of elements) {
          element.setAttribute('data-highlighted', value);
        }
      }
    },
    dispose() {
      disposed = true;
      cancelDwell();
      clearContainer();
    },
  };
}

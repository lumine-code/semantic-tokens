const { Emitter, CompositeDisposable } = require("lumine");

// Emit only after viewport changes settle so a flick through a long file or
// a pane resize does not fire a request per frame.
const SCROLL_SETTLE_MS = 150;
// Rows fetched beyond the visible range, so small scrolls are already covered.
const MARGIN_ROWS = 50;

// Reports settled viewport changes for range requests and immediate changes
// for local marker rendering. The manager owns coverage for each answer.
module.exports = class ViewportTracker {
  constructor() {
    this.emitter = new Emitter();
    this.states = new Map();
    this.subscriptions = new CompositeDisposable(
      lumine.workspace.observeTextEditors((editor) => this.watchEditor(editor)),
    );
  }
  // fn({editor})
  onDidBecomeStale(fn) {
    return this.emitter.on("stale", fn);
  }
  onDidChangeViewport(fn) {
    return this.emitter.on("viewport", fn);
  }
  watchEditor(editor) {
    if (this.states.has(editor) || editor.isMini?.()) return;
    const element = editor.getElement();
    const state = {
      editor,
      presentation: null,
      bufferChanging: false,
      subscriptions: new CompositeDisposable(),
    };
    this.states.set(editor, state);
    state.subscriptions.add(
      // Folds and wrapping change the visible buffer rows without necessarily
      // changing scrollTop. Source edits also produce display changes, but the
      // manager already fetches them after the buffer stops changing.
      editor.onDidChange((changes) => {
        if (Array.isArray(changes) && changes.every((change) => change.origin === "highlight"))
          return;
        this.scheduleEmit(state);
      }),
      editor.getBuffer().onDidChange(() => {
        state.bufferChanging = true;
        if (state.presentation) this.clearTimer(state.presentation);
      }),
      editor.onDidStopChanging(() => {
        state.bufferChanging = false;
      }),
      editor.onDidDestroy(() => this.unwatchEditor(editor)),
      element.onDidAttach(() => this.bindEditorWindow(state)),
      element.onDidDetach(() => this.releaseEditorWindow(state)),
    );
    this.bindEditorWindow(state);
  }
  bindEditorWindow(state) {
    if (this.states.get(state.editor) !== state) return;
    const element = state.editor.getElement();
    const ownerWindow = element.ownerDocument.defaultView;
    if (!element.isConnected || !ownerWindow || state.presentation?.ownerWindow === ownerWindow)
      return;
    this.releaseEditorWindow(state);
    const presentation = {
      ownerWindow,
      timer: null,
      visible: false,
      subscriptions: new CompositeDisposable(),
    };
    state.presentation = presentation;
    const onViewportChange = () => {
      if (state.presentation === presentation) this.scheduleEmit(state);
    };
    const onVisibilityChange = (visible) => {
      if (state.presentation !== presentation || presentation.visible === visible) return;
      presentation.visible = visible;
      if (!visible) return;
      this.viewportChanged(state);
      if (state.presentation === presentation) this.emitStale(state);
    };
    presentation.subscriptions.add(
      element.onDidChangeScrollTop(onViewportChange),
      element.onDidChangeScrollLeft(onViewportChange),
      element.onDidChangeScrollGeometry(() => {
        // The visibility event follows the reveal render and its scroll flush.
        if (presentation.visible) onViewportChange();
      }),
      element.onDidChangeVisibility(onVisibilityChange),
    );
    // The renderer may finish revealing before did-attach. Defer the snapshot
    // to let consumers subscribe when the tracker is constructed.
    queueMicrotask(() => {
      if (state.presentation === presentation) onVisibilityChange(element.isVisible());
    });
  }
  releaseEditorWindow(state) {
    const presentation = state.presentation;
    if (!presentation) return;
    state.presentation = null;
    presentation.subscriptions.dispose();
    this.clearTimer(presentation);
  }
  clearTimer(presentation) {
    if (presentation.timer == null) return;
    presentation.ownerWindow.clearTimeout(presentation.timer);
    presentation.timer = null;
  }

  unwatchEditor(editor) {
    const state = this.states.get(editor);
    if (!state) return;
    this.releaseEditorWindow(state);
    state.subscriptions.dispose();
    this.states.delete(editor);
  }
  scheduleEmit(state) {
    if (state.editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    const presentation = state.presentation;
    if (!presentation) return;
    this.viewportChanged(state);
    if (state.presentation !== presentation || state.bufferChanging) return;
    this.clearTimer(presentation);
    const timer = presentation.ownerWindow.setTimeout(() => {
      if (state.presentation !== presentation || presentation.timer !== timer) return;
      presentation.timer = null;
      this.emitStale(state);
    }, SCROLL_SETTLE_MS);
    presentation.timer = timer;
  }
  viewportChanged(state) {
    if (state.editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    if (this.states.get(state.editor) === state && !state.editor.isDestroyed())
      this.emitter.emit("viewport", { editor: state.editor });
  }
  emitStale(state) {
    if (state.editor.getGrammar?.() === lumine.grammars.nullGrammar) return;
    if (this.states.get(state.editor) !== state || !state.presentation) return;
    if (state.bufferChanging || state.editor.isDestroyed()) return;
    this.emitter.emit("stale", { editor: state.editor });
  }
  visibleRangeForEditor(editor) {
    return this.measureRangeForEditor(editor, 0);
  }
  columnRangesForEditor(editor) {
    const ranges = editor.getRenderedBufferRanges?.();
    if (ranges?.length === 0) return [];
    // Ordinary rows keep the larger vertical prefetch margin. Long rows need
    // the actual rendered columns, even when soft wrapping hides horizontal
    // scrolling.
    if (
      !ranges?.some(
        ({ start, end }) =>
          editor.getBuffer().lineLengthForRow(start.row) > 8192 ||
          editor.getBuffer().lineLengthForRow(end.row) > 8192,
      )
    )
      return null;
    return ranges;
  }
  measureRangeForEditor(editor, margin = MARGIN_ROWS) {
    const lastBufferRow = editor.getBuffer().getLastRow();
    // An editor that has never been rendered — one opened in a background tab,
    // or observed before its element is attached — reports no visible rows at
    // all. Treat it as showing the top of the buffer rather than converting
    // NaN into a screen position.
    const firstScreenRow = editor.getFirstVisibleScreenRow();
    const lastScreenRow = editor.getLastVisibleScreenRow();
    if (!Number.isFinite(firstScreenRow) || !Number.isFinite(lastScreenRow))
      return [0, Math.min(lastBufferRow, margin)];
    const first = editor.bufferRowForScreenRow(firstScreenRow);
    const last = editor.bufferRowForScreenRow(lastScreenRow);
    return [Math.max(0, first - margin), Math.min(lastBufferRow, last + margin)];
  }
  dispose() {
    for (const editor of [...this.states.keys()]) this.unwatchEditor(editor);
    this.subscriptions.dispose();
    this.emitter.dispose();
  }
};

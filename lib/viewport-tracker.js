const { EditorViewport } = require("lumine");

module.exports = class ViewportTracker extends EditorViewport {
  constructor(shouldMeasureRange = () => true) {
    super({
      margin: 0,
      horizontal: true,
      layout: true,
      deferInitial: true,
      isEnabled: (editor) => editor.getGrammar?.() !== lumine.grammars.nullGrammar,
    });
    this.shouldMeasureRange = shouldMeasureRange;
  }

  observeEditor(state) {
    const { editor, subscriptions } = state;
    // The manager already refreshes provider data after the buffer settles.
    subscriptions.add(
      editor.getBuffer().onDidChange(() => {
        state.bufferChanging = true;
        this.clearTimer(state);
      }),
      editor.onDidStopChanging(() => {
        state.bufferChanging = false;
      }),
    );
  }

  emitStale(state, options) {
    if (this.shouldMeasureRange(state.editor)) super.emitStale(state, options);
  }

  columnRangesForEditor(editor) {
    const ranges = editor.getRenderedBufferRanges?.();
    if (!ranges?.length) return ranges ?? null;
    // A folded editor can paint adjacent screen rows thousands of buffer
    // rows apart. Never fill that gap with hidden semantic markers.
    if (ranges.length > 1) return ranges;
    // Ordinary rows keep the larger vertical prefetch margin. Long rows need
    // the actual rendered columns, even when soft wrapping hides horizontal
    // scrolling.
    const buffer = editor.getBuffer();
    return ranges.some(
      ({ start, end }) =>
        buffer.lineLengthForRow(start.row) > 8192 || buffer.lineLengthForRow(end.row) > 8192,
    )
      ? ranges
      : null;
  }
};

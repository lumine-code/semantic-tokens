const { describe, beforeEach, afterEach, it } = require("node:test");
let tick;
beforeEach((t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  tick = (ms) => t.mock.timers.tick(ms);
});
const assert = require("node:assert/strict");
describe("semantic token viewport tracking", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  const ViewportTracker = require("../../lib/viewport-tracker");
  let editor, element, tracker, requests;

  function resize(viewportHeight = 600) {
    element.emitter.emit("did-change-scroll-geometry", { viewportHeight });
  }

  function trackViewport() {
    tracker = new ViewportTracker();
    requests = [];
    tracker.onDidBecomeStale(({ range }) => {
      requests.push(range);
    });
    tracker.watchEditor(editor);
  }

  beforeEach(async (t) => {
    const workspaceElement = lumine.workspace.getElement();
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "400px";
    globalThis.attachToDOM(workspaceElement);
    editor = await lumine.workspace.open();
    editor.setText("x\n".repeat(2000));
    tick(editor.getBuffer().stoppedChangingDelay + 1);
    t.mock.method(editor, "getFirstVisibleScreenRow", () => 0);
    t.mock.method(editor, "getLastVisibleScreenRow", () => 20);

    // Keep the initial visibility and event delivery independent of the test
    // window's paint timing while exercising the editor event subscriptions.
    element = editor.getElement();
    t.mock.method(element, "isVisible", () => true);
    t.mock.method(element, "onDidChangeScrollGeometry");
    t.mock.method(element, "onDidChangeVisibility");
    trackViewport();
    await Promise.resolve();
    requests.length = 0;
  });

  afterEach(() => {
    tracker.dispose();
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  });

  it("requests rows newly revealed by folding without a scroll or source edit", () => {
    editor.foldBufferRowRange(0, 1000);
    tick(150);
    assert.equal(requests.length, 1);
    assert.ok(requests[0][1] > 1000);
  });

  it("requests rows newly revealed by a taller viewport", () => {
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 200);
    resize();
    tick(150);
    assert.deepEqual(requests, [[0, 200]]);
  });

  it("coalesces successive layout changes before reporting the settled viewport", () => {
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 200);
    resize();
    tick(100);
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 250);
    resize(750);
    tick(150);
    assert.deepEqual(requests, [[0, 250]]);
  });

  it("announces viewport changes immediately while deferring remote range requests", () => {
    const changed = [];
    tracker.onDidChangeViewport(({ editor: target }) => changed.push(target));
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 200);
    resize();
    assert.deepEqual(changed, [editor]);
    assert.deepEqual(requests, []);
    assert.deepEqual(tracker.rangeForEditor(editor), [0, 200]);
    tick(150);
    assert.deepEqual(requests, [[0, 200]]);
  });

  it("reports horizontal motion immediately even when the visible rows stay the same", (t) => {
    const changed = t.mock.fn();
    tracker.onDidChangeViewport(changed);
    element.emitter.emit("did-change-scroll-left", 20);
    tick(100);
    element.emitter.emit("did-change-scroll-left", 35);
    assert.equal(changed.mock.callCount(), 2);
    assert.deepEqual(requests, []);

    tick(150);
    assert.deepEqual(requests, [[0, 20]]);
  });

  it("requests the first measured viewport after an unrendered editor is revealed", (t) => {
    const changed = t.mock.fn();
    tracker.onDidChangeViewport(changed);
    element.emitter.emit("did-change-visibility", false);
    editor.getFirstVisibleScreenRow.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(NaN),
    );
    editor.getLastVisibleScreenRow.mock.mockImplementation(
      ((value) => () => {
        return value;
      })(NaN),
    );
    assert.deepEqual(tracker.rangeForEditor(editor), [0, 0]);
    assert.deepEqual(tracker.rangeForEditor(editor, 50), [0, 50]);

    resize();
    tick(150);
    assert.equal(changed.mock.callCount(), 0);
    assert.deepEqual(requests, []);

    editor.getFirstVisibleScreenRow.mock.mockImplementation(() => 300);
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 320);
    element.emitter.emit("did-change-visibility", true);
    element.emitter.emit("did-change-visibility", true);
    assert.equal(changed.mock.callCount(), 1);
    assert.deepEqual(requests, [[300, 320]]);

    element.emitter.emit("did-change-visibility", false);
    editor.getFirstVisibleScreenRow.mock.mockImplementation(() => 400);
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 420);
    element.emitter.emit("did-change-visibility", true);
    assert.deepEqual(requests, [
      [300, 320],
      [400, 420],
    ]);
  });

  it("retires queued and subsequent scroll notifications while the view is hidden", (t) => {
    const changed = t.mock.fn();
    tracker.onDidChangeViewport(changed);
    element.emitter.emit("did-change-scroll-top", 10);
    assert.equal(changed.mock.callCount(), 1);

    element.emitter.emit("did-change-visibility", false);
    editor.getFirstVisibleScreenRow.mock.mockImplementation(() => 300);
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 320);
    element.emitter.emit("did-change-scroll-top", 20);
    tick(150);
    assert.equal(changed.mock.callCount(), 1);
    assert.deepEqual(requests, []);

    element.emitter.emit("did-change-visibility", true);
    assert.equal(changed.mock.callCount(), 2);
    assert.deepEqual(requests, [[300, 320]]);
  });

  it("catches up once when the renderer is already visible at attachment", async () => {
    tracker.dispose();
    element.onDidChangeScrollGeometry.mock.resetCalls();
    editor.getFirstVisibleScreenRow.mock.mockImplementation(() => 300);
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 320);

    trackViewport();
    element.emitter.emit("did-attach");
    assert.deepEqual(requests, []);
    await Promise.resolve();

    assert.equal(element.onDidChangeScrollGeometry.mock.callCount(), 1);
    assert.deepEqual(requests, [[300, 320]]);
  });

  it("suppresses settled viewport events during edits and resumes afterwards", () => {
    editor.setText("x\n".repeat(2100));
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 200);
    resize();
    tick(150);
    assert.deepEqual(requests, []);

    tick(editor.getBuffer().stoppedChangingDelay + 1);
    resize();
    tick(150);
    assert.deepEqual(requests, [[0, 200]]);
  });

  it("disposes editor subscriptions and ignores retired callbacks", (t) => {
    const geometry = element.onDidChangeScrollGeometry.mock.calls.at(-1);
    const visibility = element.onDidChangeVisibility.mock.calls.at(-1);
    const disposeGeometry = t.mock.method(geometry.result, "dispose");
    const disposeVisibility = t.mock.method(visibility.result, "dispose");
    const changed = [];
    tracker.onDidChangeViewport(({ editor: target }) => changed.push(target));
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 200);
    resize();
    tracker.dispose();
    assert.ok(disposeGeometry.mock.callCount() > 0);
    assert.ok(disposeVisibility.mock.callCount() > 0);
    geometry.arguments[0]();
    visibility.arguments[0](true);
    tick(150);
    assert.deepEqual(requests, []);
    assert.deepEqual(changed, [editor]);
  });
});

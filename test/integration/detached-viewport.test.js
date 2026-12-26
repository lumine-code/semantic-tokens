const { describe, beforeEach, afterEach, it } = require("node:test");
let tick;
beforeEach((t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  tick = (ms) => t.mock.timers.tick(ms);
});
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("Viewport tracking across editor windows", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, element, tracker, extra;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open();
    editor.setText("x\n".repeat(300));
    tick(editor.getBuffer().stoppedChangingDelay + 1);
    t.mock.method(editor, "getFirstVisibleScreenRow", () => 0);
    t.mock.method(editor, "getLastVisibleScreenRow", () => 20);
    extra = await lumine.workspace.openEditorWindow({ show: false });
    element = editor.getElement();
    t.mock.method(element, "onDidChangeScrollGeometry");
    t.mock.method(element, "onDidChangeVisibility");
    const ViewportTracker = require("../../lib/viewport-tracker");
    tracker = new ViewportTracker();
    tracker.watchEditor(editor);
    await Promise.resolve();
    element.emitter.emit("did-change-visibility", true);
  });

  afterEach(async () => {
    tracker.dispose();
    await lumine.workspace.discardEditorWindows();
  });

  it("rebinds editor events and the settled timer to the destination window", async (t) => {
    const target = extra.getDOMWindow();
    const subscription = element.onDidChangeScrollGeometry.mock.calls.at(-1).result;
    const dispose = t.mock.method(subscription, "dispose");
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    assert.equal(element.ownerDocument.defaultView, target);
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(element.onDidChangeScrollGeometry.mock.callCount(), 2);
    assert.equal(element.onDidChangeVisibility.mock.callCount(), 2);

    const setTimer = t.mock.method(target, "setTimeout");
    element.emitter.emit("did-change-visibility", true);
    element.emitter.emit("did-change-scroll-top", 10);
    const timer = setTimer.mock.calls.find(({ arguments: args }) => args[1] === 150);
    assert.equal(typeof timer?.arguments[0], "function");
  });

  it("retires scroll callbacks queued in the source window before transfer", async (t) => {
    const setTimer = t.mock.method(window, "setTimeout");
    const clearTimer = t.mock.method(window, "clearTimeout");
    element.emitter.emit("did-change-scroll-top", 10);
    const timer = setTimer.mock.calls.find(({ arguments: args }) => args[1] === 150);
    assert.equal(typeof timer?.arguments[0], "function");
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        clearTimer.mock.calls,
        [timer.result],
      ),
    );
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 100);
    const stale = t.mock.fn();
    tracker.onDidBecomeStale(stale);
    timer.arguments[0]();
    assert.equal(stale.mock.callCount(), 0);
  });

  it("ignores callbacks from an earlier attachment to the same window", async (t) => {
    const originalPane = lumine.workspace.paneForItem(editor);
    element.emitter.emit("did-change-visibility", true);
    const geometry = element.onDidChangeScrollGeometry.mock.calls.at(-1).arguments[0];
    const visibility = element.onDidChangeVisibility.mock.calls.at(-1).arguments[0];
    // Keep the runner's clock in charge when the editor returns to this window.
    t.mock.method(window, "setTimeout");
    element.emitter.emit("did-change-scroll-top", 10);
    const retired = window.setTimeout.mock.calls.find(({ arguments: args }) => args[1] === 150);
    assert.equal(typeof retired?.arguments[0], "function");
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    await lumine.workspace.movePaneItem(editor, { targetPane: originalPane });
    element.emitter.emit("did-change-visibility", true);
    tick(200);
    editor.getLastVisibleScreenRow.mock.mockImplementation(() => 100);
    const stale = t.mock.fn();
    const changed = t.mock.fn();
    tracker.onDidBecomeStale(stale);
    tracker.onDidChangeViewport(changed);
    geometry();
    visibility(false);
    visibility(true);
    retired.arguments[0]();
    assert.equal(changed.mock.callCount(), 0);
    tick(200);
    assert.equal(stale.mock.callCount(), 0);

    element.emitter.emit("did-change-scroll-top", 20);
    assert.equal(changed.mock.callCount(), 1);
    assert.equal(changed.mock.calls.at(0).arguments[0].editor, editor);
    tick(149);
    assert.equal(stale.mock.callCount(), 0);
    tick(1);
    assert.equal(stale.mock.callCount(), 1);
    assert.equal(stale.mock.calls.at(0).arguments[0].editor, editor);
    assert.deepEqual(stale.mock.calls.at(0).arguments[0].range, [0, 100]);
  });
});

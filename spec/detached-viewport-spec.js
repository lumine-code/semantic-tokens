describe("Viewport tracking across editor windows", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor, element, tracker, extra;

  beforeEach(async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    editor = await lumine.workspace.open();
    editor.setText("x\n".repeat(300));
    advanceClock(editor.getBuffer().stoppedChangingDelay + 1);
    spyOn(editor, "getFirstVisibleScreenRow").and.returnValue(0);
    spyOn(editor, "getLastVisibleScreenRow").and.returnValue(20);
    extra = await lumine.workspace.openEditorWindow({ show: false });
    element = editor.getElement();
    spyOn(element, "onDidChangeScrollGeometry").and.callThrough();
    spyOn(element, "onDidChangeVisibility").and.callThrough();
    const ViewportTracker = require("../lib/viewport-tracker");
    tracker = new ViewportTracker();
    tracker.watchEditor(editor);
    await Promise.resolve();
    element.emitter.emit("did-change-visibility", true);
  });

  afterEach(async () => {
    tracker.dispose();
    await lumine.workspace.discardEditorWindows();
  });

  it("rebinds editor events and the settled timer to the destination window", async () => {
    const target = extra.getDOMWindow();
    const subscription = element.onDidChangeScrollGeometry.calls.mostRecent().returnValue;
    const dispose = spyOn(subscription, "dispose").and.callThrough();
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    expect(element.ownerDocument.defaultView).toBe(target);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(element.onDidChangeScrollGeometry).toHaveBeenCalledTimes(2);
    expect(element.onDidChangeVisibility).toHaveBeenCalledTimes(2);

    const setTimer = spyOn(target, "setTimeout").and.callThrough();
    element.emitter.emit("did-change-visibility", true);
    element.emitter.emit("did-change-scroll-top", 10);
    const timer = setTimer.calls.all().find(({ args }) => args[1] === 150);
    expect(typeof timer?.args[0]).toBe("function");
  });

  it("retires scroll callbacks queued in the source window before transfer", async () => {
    const setTimer = spyOn(window, "setTimeout").and.callThrough();
    const clearTimer = spyOn(window, "clearTimeout").and.callThrough();
    element.emitter.emit("did-change-scroll-top", 10);
    const timer = setTimer.calls.all().find(({ args }) => args[1] === 150);
    expect(typeof timer?.args[0]).toBe("function");
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    expect(clearTimer).toHaveBeenCalledWith(timer.returnValue);
    editor.getLastVisibleScreenRow.and.returnValue(100);
    const stale = jasmine.createSpy("stale viewport");
    tracker.onDidBecomeStale(stale);
    timer.args[0]();
    expect(stale).not.toHaveBeenCalled();
  });

  it("ignores callbacks from an earlier attachment to the same window", async () => {
    const originalPane = lumine.workspace.paneForItem(editor);
    element.emitter.emit("did-change-visibility", true);
    const geometry = element.onDidChangeScrollGeometry.calls.mostRecent().args[0];
    const visibility = element.onDidChangeVisibility.calls.mostRecent().args[0];
    // Keep the runner's clock in charge when the editor returns to this window.
    window.setTimeout.calls.reset();
    element.emitter.emit("did-change-scroll-top", 10);
    const retired = window.setTimeout.calls.all().find(({ args }) => args[1] === 150);
    expect(typeof retired?.args[0]).toBe("function");
    await lumine.workspace.movePaneItem(editor, {
      targetPane: extra.getEditorContainer().getActivePane(),
    });
    await lumine.workspace.movePaneItem(editor, { targetPane: originalPane });
    element.emitter.emit("did-change-visibility", true);
    advanceClock(200);
    editor.getLastVisibleScreenRow.and.returnValue(100);
    const stale = jasmine.createSpy("stale from retired event");
    const changed = jasmine.createSpy("viewport from retired event");
    tracker.onDidBecomeStale(stale);
    tracker.onDidChangeViewport(changed);
    geometry();
    visibility(false);
    visibility(true);
    retired.args[0]();
    expect(changed).not.toHaveBeenCalled();
    advanceClock(200);
    expect(stale).not.toHaveBeenCalled();

    element.emitter.emit("did-change-scroll-top", 20);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed.calls.first().args[0].editor).toBe(editor);
    advanceClock(149);
    expect(stale).not.toHaveBeenCalled();
    advanceClock(1);
    expect(stale).toHaveBeenCalledTimes(1);
    expect(stale.calls.first().args[0].editor).toBe(editor);
    expect(stale.calls.first().args[0].range).toEqual([0, 100]);
  });
});

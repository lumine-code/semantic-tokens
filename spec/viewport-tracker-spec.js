describe("semantic token viewport tracking", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  const ViewportTracker = require("../lib/viewport-tracker");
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

  beforeEach(async () => {
    const workspaceElement = lumine.workspace.getElement();
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "400px";
    jasmine.attachToDOM(workspaceElement);
    editor = await lumine.workspace.open();
    editor.setText("x\n".repeat(2000));
    advanceClock(editor.getBuffer().stoppedChangingDelay + 1);
    spyOn(editor, "getFirstVisibleScreenRow").and.returnValue(0);
    spyOn(editor, "getLastVisibleScreenRow").and.returnValue(20);

    // Keep the initial visibility and event delivery independent of the test
    // window's paint timing while exercising the editor event subscriptions.
    element = editor.getElement();
    spyOn(element, "isVisible").and.returnValue(true);
    spyOn(element, "onDidChangeScrollGeometry").and.callThrough();
    spyOn(element, "onDidChangeVisibility").and.callThrough();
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
    advanceClock(150);
    expect(requests.length).toBe(1);
    expect(requests[0][1]).toBeGreaterThan(1000);
  });

  it("requests rows newly revealed by a taller viewport", () => {
    editor.getLastVisibleScreenRow.and.returnValue(200);
    resize();
    advanceClock(150);
    expect(requests).toEqual([[0, 200]]);
  });

  it("coalesces successive layout changes before reporting the settled viewport", () => {
    editor.getLastVisibleScreenRow.and.returnValue(200);
    resize();
    advanceClock(100);
    editor.getLastVisibleScreenRow.and.returnValue(250);
    resize(750);
    advanceClock(150);
    expect(requests).toEqual([[0, 250]]);
  });

  it("announces viewport changes immediately while deferring remote range requests", () => {
    const changed = [];
    tracker.onDidChangeViewport(({ editor: target }) => changed.push(target));
    editor.getLastVisibleScreenRow.and.returnValue(200);
    resize();
    expect(changed).toEqual([editor]);
    expect(requests).toEqual([]);
    expect(tracker.rangeForEditor(editor)).toEqual([0, 200]);
    advanceClock(150);
    expect(requests).toEqual([[0, 200]]);
  });

  it("reports horizontal motion immediately even when the visible rows stay the same", () => {
    const changed = jasmine.createSpy("changed column viewport");
    tracker.onDidChangeViewport(changed);
    element.emitter.emit("did-change-scroll-left", 20);
    advanceClock(100);
    element.emitter.emit("did-change-scroll-left", 35);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(requests).toEqual([]);

    advanceClock(150);
    expect(requests).toEqual([[0, 20]]);
  });

  it("requests the first measured viewport after an unrendered editor is revealed", () => {
    const changed = jasmine.createSpy("viewport changed");
    tracker.onDidChangeViewport(changed);
    element.emitter.emit("did-change-visibility", false);
    editor.getFirstVisibleScreenRow.and.returnValue(NaN);
    editor.getLastVisibleScreenRow.and.returnValue(NaN);
    expect(tracker.rangeForEditor(editor)).toEqual([0, 0]);
    expect(tracker.rangeForEditor(editor, 50)).toEqual([0, 50]);

    resize();
    advanceClock(150);
    expect(changed).not.toHaveBeenCalled();
    expect(requests).toEqual([]);

    editor.getFirstVisibleScreenRow.and.returnValue(300);
    editor.getLastVisibleScreenRow.and.returnValue(320);
    element.emitter.emit("did-change-visibility", true);
    element.emitter.emit("did-change-visibility", true);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([[300, 320]]);

    element.emitter.emit("did-change-visibility", false);
    editor.getFirstVisibleScreenRow.and.returnValue(400);
    editor.getLastVisibleScreenRow.and.returnValue(420);
    element.emitter.emit("did-change-visibility", true);
    expect(requests).toEqual([
      [300, 320],
      [400, 420],
    ]);
  });

  it("retires queued and subsequent scroll notifications while the view is hidden", () => {
    const changed = jasmine.createSpy("changed viewport");
    tracker.onDidChangeViewport(changed);
    element.emitter.emit("did-change-scroll-top", 10);
    expect(changed).toHaveBeenCalledTimes(1);

    element.emitter.emit("did-change-visibility", false);
    editor.getFirstVisibleScreenRow.and.returnValue(300);
    editor.getLastVisibleScreenRow.and.returnValue(320);
    element.emitter.emit("did-change-scroll-top", 20);
    advanceClock(150);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([]);

    element.emitter.emit("did-change-visibility", true);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(requests).toEqual([[300, 320]]);
  });

  it("catches up once when the renderer is already visible at attachment", async () => {
    tracker.dispose();
    element.onDidChangeScrollGeometry.calls.reset();
    editor.getFirstVisibleScreenRow.and.returnValue(300);
    editor.getLastVisibleScreenRow.and.returnValue(320);

    trackViewport();
    element.emitter.emit("did-attach");
    expect(requests).toEqual([]);
    await Promise.resolve();

    expect(element.onDidChangeScrollGeometry).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([[300, 320]]);
  });

  it("suppresses settled viewport events during edits and resumes afterwards", () => {
    editor.setText("x\n".repeat(2100));
    editor.getLastVisibleScreenRow.and.returnValue(200);
    resize();
    advanceClock(150);
    expect(requests).toEqual([]);

    advanceClock(editor.getBuffer().stoppedChangingDelay + 1);
    resize();
    advanceClock(150);
    expect(requests).toEqual([[0, 200]]);
  });

  it("disposes editor subscriptions and ignores retired callbacks", () => {
    const geometry = element.onDidChangeScrollGeometry.calls.mostRecent();
    const visibility = element.onDidChangeVisibility.calls.mostRecent();
    const disposeGeometry = spyOn(geometry.returnValue, "dispose").and.callThrough();
    const disposeVisibility = spyOn(visibility.returnValue, "dispose").and.callThrough();
    const changed = [];
    tracker.onDidChangeViewport(({ editor: target }) => changed.push(target));
    editor.getLastVisibleScreenRow.and.returnValue(200);
    resize();
    tracker.dispose();
    expect(disposeGeometry).toHaveBeenCalled();
    expect(disposeVisibility).toHaveBeenCalled();
    geometry.args[0]();
    visibility.args[0](true);
    advanceClock(150);
    expect(requests).toEqual([]);
    expect(changed).toEqual([editor]);
  });
});

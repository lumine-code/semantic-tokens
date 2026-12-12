const os = require("os");
const path = require("path");
const { CompositeDisposable, Emitter } = require("lumine");

const packageRoot = path.join(__dirname, "..");
const token = (row, column = 0) => ({ row, column, length: 4, type: "enum" });

async function microtasks(count = 40) {
  for (let index = 0; index < count; index++) await Promise.resolve();
}

describe("semantic token manager performance boundaries", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule, manager, editor, disposables;

  beforeEach(async () => {
    const workspaceElement = lumine.workspace.getElement();
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "400px";
    jasmine.attachToDOM(workspaceElement);
    disposables = new CompositeDisposable();
    editor = await lumine.workspace.open(path.join(os.tmpdir(), "semantic-token-performance.txt"));
    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    manager = mainModule.manager;
    lumine.config.set("semantic-tokens.enabled", true);
    await microtasks();
  });

  afterEach(async () => {
    disposables.dispose();
    await lumine.packages.deactivatePackage("semantic-tokens");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  });

  async function classify(source, tokens) {
    editor.setText(source);
    advanceClock(editor.getBuffer().stoppedChangingDelay + 1);
    const emitter = new Emitter();
    const fullFetch = jasmine.createSpy("fullFetch").and.returnValue(tokens);
    disposables.add(
      mainModule.consumeSemanticTokens({
        grammarScopes: [editor.getGrammar().scopeName],
        semanticTokens: fullFetch,
        onDidInvalidate: (callback) => emitter.on("invalidate", callback),
      }),
      emitter,
    );
    await microtasks();
    const state = manager.states.get(editor);
    // The small-document fixture deliberately spans all ten marker batches.
    for (let batch = 0; batch < 20 && state.building; batch++) {
      advanceClock(0);
      await microtasks();
    }
    expect(state.building).toBeNull();
    expect(fullFetch).toHaveBeenCalledTimes(1);
    return { state, fullFetch };
  }

  function trackWork(state) {
    state.tokens.measure = true;
    const values = spyOn(state.tokens, "values").and.callThrough();
    const map = spyOn(state.tokens, "map").and.callThrough();
    const queries = spyOn(state.tokens, "tokensInRows").and.callThrough();
    const builds = spyOn(manager, "buildMarkers").and.callThrough();
    const policy = jasmine.createSpy("token policy").and.callFake(state.layer.getRangeTracker());
    state.layer.setRangeTracker(policy);
    return { values, map, queries, builds, policy };
  }

  it("only measures a settled viewport when a range can be fetched or replaced", async () => {
    const element = editor.getElement();
    await waitForFrames(() => element.isVisible());
    const state = manager.states.get(editor);
    const measure = spyOn(editor, "getVisibleBufferRowRange").and.callThrough();

    element.emitter.emit("did-change-scroll-top", 10);
    advanceClock(150);
    expect(measure).not.toHaveBeenCalled();

    element.emitter.emit("did-change-scroll-top", 20);
    // The provider can start a range request after the scroll but before it settles.
    state.pendingRange = [0, editor.getBuffer().getLastRow()];
    advanceClock(150);
    expect(measure).toHaveBeenCalledOnceWith({ margin: 0 });
  });

  it("bounds markers to rendered columns on a dense row and updates them on horizontal scroll", async () => {
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const { state, fullFetch } = await classify(
      "spri ".repeat(100000),
      Array.from({ length: 100000 }, (_, i) => token(0, i * 5)),
    );
    const component = editor.element.component;
    component.updateSync();
    await manager.renderCachedTokens(state);
    expect(state.markerTokens.size).toBeGreaterThan(0);
    expect(state.markerTokens.size).toBeLessThan(2000);
    const values = spyOn(state.tokens, "values").and.callThrough();
    state.tokens.measure = true;
    component.setScrollLeft(300000 * component.getBaseCharacterWidth());
    component.updateSync();
    await microtasks();
    await manager.renderCachedTokens(state);
    expect(state.markerTokens.size).toBeGreaterThan(0);
    expect(state.markerTokens.size).toBeLessThan(2000);
    expect([...state.markerTokens.values()].every((t) => t.column > 290000)).toBeTrue();
    expect(state.tokens.lastQueryMetrics.visited).toBeLessThan(2500);
    expect(values).not.toHaveBeenCalled();
    expect(fullFetch).toHaveBeenCalledTimes(1);
  });

  it("retains edit-translated classifications and markers on an equivalent refresh", async () => {
    const { state, fullFetch } = await classify("spri\nspri", [token(0), token(1)]);
    const store = state.tokens;
    const markers = [...state.markerTokens.keys()];
    editor.getBuffer().insert([0, 0], "\n");
    await microtasks();
    fullFetch.and.returnValue([token(1), token(2)]);
    const build = spyOn(manager, "buildMarkers").and.callThrough();
    await manager.fetch(state);
    expect(state.tokens).toBe(store);
    expect([...state.markerTokens.keys()]).toEqual(markers);
    expect(build).not.toHaveBeenCalled();
    fullFetch.and.returnValue([{ ...token(1), type: "variable" }, token(2)]);
    await manager.fetch(state);
    expect(state.tokens).not.toBe(store);
    expect(build).toHaveBeenCalled();
    expect(markers[0].isDestroyed()).toBeTrue();
    expect(markers[1].isDestroyed()).toBeFalse();
    expect([...state.markerTokens.keys()]).toContain(markers[1]);
  });

  it("recycles a cached viewport's marker slots and publishes one complete decoration update", async () => {
    const tokens = Array.from({ length: 10000 }, (_, row) => ({
      ...token(row),
      type: row % 2 ? "variable" : "function",
    }));
    const { state, fullFetch } = await classify("spri\n".repeat(tokens.length), tokens);
    let first = 200;
    spyOn(manager.tracker, "rangeForEditor").and.callFake((_editor, margin = 0) => [
      first,
      first + (margin ? 30 : 20),
    ]);
    await manager.renderCachedTokens(state);
    const oldMarkers = new Set(state.markerTokens.keys());
    const oldTokens = [...state.markerTokens.values()];
    const create = spyOn(state.layer, "markBufferRange").and.callThrough();
    const update = jasmine.createSpy("decoration update");
    disposables.add(editor.onDidUpdateDecorations(update));
    first = 7001;
    await manager.renderCachedTokens(state);
    expect(create).not.toHaveBeenCalled();
    expect(new Set(state.markerTokens.keys())).toEqual(oldMarkers);
    expect(oldTokens.every((record) => record.marker === null)).toBeTrue();
    expect(update).toHaveBeenCalledTimes(1);
    for (const [marker, record] of state.markerTokens) {
      expect(marker.getBufferRange()).toEqual([
        [record.row, 0],
        [record.row, 4],
      ]);
      const properties = state.layerDecoration.getPropertiesForMarker(marker);
      expect(properties.class).toContain(
        record.type === "function" ? "syntax--function" : "syntax--variable",
      );
    }
    expect(state.layerDecoration.overridePropertiesByMarker.size).toBe(state.markerTokens.size);
    editor.getBuffer().insert([first, 0], "\n");
    for (const [marker, record] of state.markerTokens)
      expect(marker.getBufferRange().start.row).toBe(record.row);
    expect(fullFetch).toHaveBeenCalledTimes(1);
  });

  it("cannot publish a classification comparison overtaken by an edit", async () => {
    const { state } = await classify("spri", [token(0)]);
    const store = state.tokens;
    let finish;
    spyOn(store, "matchesAsync").and.returnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = manager.fetch(state);
    await microtasks();
    editor.getBuffer().insert([0, 2], "x");
    finish(false);
    await pending;
    expect(state.tokens).toBe(store);
    expect(store.values()[0].length).toBe(5);
  });

  it("does not rescan a sparse viewport's whole old index to retain its few markers", async () => {
    const tokens = Array.from({ length: 50000 }, (_, row) => token(row));
    const { state, fullFetch } = await classify("spri\n".repeat(tokens.length), tokens);
    const oldStore = state.tokens;
    spyOn(oldStore, "orderedTokens").and.callThrough();
    fullFetch.and.returnValue([{ ...tokens[0], type: "class" }, ...tokens.slice(1)]);
    await manager.fetch(state);
    expect(oldStore.orderedTokens).not.toHaveBeenCalled();
    expect(state.tokens).not.toBe(oldStore);
    expect(state.markerTokens.size).toBeLessThan(250);
    expect(state.tokens.tokensInRows(0, 0)[0].type).toBe("class");
  });

  it("edits and scrolls a 100k-token document without enumerating the full cache", async () => {
    const count = 100000;
    const { state, fullFetch } = await classify(
      "spri\n".repeat(count),
      Array.from({ length: count }, (_, row) => token(row)),
    );
    expect(state.cachedTokens).toBe(state.tokens);
    expect(state.markerTokens.size).toBeLessThan(250);
    const work = trackWork(state);
    const firstMarker = state.markerTokens.keys().next().value;

    editor.getBuffer().insert([0, 2], "x");
    await microtasks();
    expect(work.values).not.toHaveBeenCalled();
    expect(work.map).not.toHaveBeenCalled();
    expect(work.queries).not.toHaveBeenCalled();
    expect(work.builds).not.toHaveBeenCalled();
    expect(state.tokens.lastEditMetrics.affected).toBe(1);
    expect(state.tokens.lastEditMetrics.visited).toBeLessThan(250);
    expect(work.policy).toHaveBeenCalledTimes(1);
    expect(work.policy.calls.mostRecent().args[0].length).toBe(1);
    expect(firstMarker.getBufferRange()).toEqual([
      [0, 0],
      [0, 5],
    ]);

    const element = editor.getElement();
    element.setScrollTop(50000 * element.component.getLineHeight());
    await microtasks();
    expect(work.queries).toHaveBeenCalled();
    expect(state.tokens.lastQueryMetrics.visited).toBeLessThan(250);
    expect(state.markerTokens.size).toBeGreaterThan(0);
    expect(state.markerTokens.size).toBeLessThan(250);
    expect(state.markerTokens.keys().next().value.getBufferRange().start.row).toBeGreaterThan(
      49000,
    );
    expect(work.values).not.toHaveBeenCalled();
    expect(work.map).not.toHaveBeenCalled();
    expect(fullFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a warm 20k-marker document out of marker reconstruction on each keystroke", async () => {
    const count = 20000;
    const { state, fullFetch } = await classify(
      Array(4000).fill("spri spri spri spri spri").join("\n"),
      Array.from({ length: count }, (_, index) => token(Math.floor(index / 5), (index % 5) * 5)),
    );
    expect(state.cachedTokens).toBeNull();
    expect(state.markerTokens.size).toBe(count);
    const firstMarker = state.markerTokens.keys().next().value;
    const work = trackWork(state);

    editor.getBuffer().insert([0, 2], "x");
    await microtasks();
    expect(state.markerTokens.size).toBe(count);
    expect(firstMarker.getBufferRange()).toEqual([
      [0, 0],
      [0, 5],
    ]);
    expect(work.values).not.toHaveBeenCalled();
    expect(work.map).not.toHaveBeenCalled();
    expect(work.queries).not.toHaveBeenCalled();
    expect(work.builds).not.toHaveBeenCalled();
    expect(state.tokens.lastEditMetrics.affected).toBe(1);
    expect(state.tokens.lastEditMetrics.visited).toBeLessThan(250);
    expect(work.policy).toHaveBeenCalledTimes(1);
    expect(work.policy.calls.mostRecent().args[0].length).toBe(1);
    expect(fullFetch).toHaveBeenCalledTimes(1);
  });
});

const { describe, beforeEach, afterEach, it } = require("node:test");
const { startEditClock, stopEditClock } = require("./editor-fixtures");
const assert = require("node:assert/strict");
const os = require("os");
const path = require("path");
const { CompositeDisposable, Emitter } = require("lumine");

const packageRoot = path.join(__dirname, "../..");
const token = (row, column = 0) => ({ row, column, length: 4, type: "enum" });

async function microtasks(count = 40) {
  for (let index = 0; index < count; index++) await Promise.resolve();
}

describe("semantic token manager performance boundaries", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule, manager, editor, disposables, tick;

  beforeEach(async (t) => {
    const workspaceElement = lumine.workspace.getElement();
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "400px";
    globalThis.attachToDOM(workspaceElement);
    disposables = new CompositeDisposable();
    editor = await lumine.workspace.open(path.join(os.tmpdir(), "semantic-token-performance.txt"));
    tick = startEditClock(t);
    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    manager = mainModule.manager;
    lumine.config.set("semantic-tokens.enabled", true);
    await microtasks();
  });

  afterEach(async (t) => {
    try {
      disposables.dispose();
      await lumine.packages.deactivatePackage("semantic-tokens");
    } finally {
      await stopEditClock(t, tick);
      tick = null;
    }
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
  });

  async function classify(testContext, source, tokens) {
    editor.setText(source);
    tick(editor.getBuffer().stoppedChangingDelay + 1);
    const emitter = new Emitter();
    const accept = testContext.mock.method(manager, "acceptTokens");
    const fullFetch = testContext.mock.fn(globalThis.mockResult.value(tokens));
    disposables.add(
      mainModule.consumeSemanticTokens({
        grammarScopes: [editor.getGrammar().scopeName],
        semanticTokens: fullFetch,
        onDidInvalidate: (callback) => emitter.on("invalidate", callback),
      }),
      emitter,
    );
    await microtasks();
    await accept.mock.calls.at(-1).result;
    await microtasks();
    const state = manager.states.get(editor);
    // The small-document fixture deliberately spans all ten marker batches.
    for (let batch = 0; batch < 20 && state.building; batch++) {
      tick(0);
      await microtasks();
    }
    assert.equal(state.building, null);
    assert.equal(fullFetch.mock.callCount(), 1);
    return { state, fullFetch };
  }

  function trackWork(testContext, state) {
    state.tokens.measure = true;
    const values = testContext.mock.method(state.tokens, "values");
    const map = testContext.mock.method(state.tokens, "map");
    const queries = testContext.mock.method(state.tokens, "tokensInRows");
    const builds = testContext.mock.method(manager, "buildMarkers");
    const policy = testContext.mock.fn(state.layer.getRangeTracker());
    state.layer.setRangeTracker(policy);
    return { values, map, queries, builds, policy };
  }

  it("only measures a settled viewport when a range can be fetched or replaced", async (testContext) => {
    const element = editor.getElement();
    await waitForFrames(() => element.isVisible());
    const state = manager.states.get(editor);
    const measure = testContext.mock.method(editor, "getVisibleBufferRowRange");

    element.emitter.emit("did-change-scroll-top", 10);
    tick(150);
    assert.equal(measure.mock.callCount(), 0);

    element.emitter.emit("did-change-scroll-top", 20);
    // The provider can start a range request after the scroll but before it settles.
    state.pendingRange = [0, editor.getBuffer().getLastRow()];
    tick(150);
    assert.deepEqual(globalThis.callArgs(measure), [[{ margin: 0 }]]);
  });

  it("leaves a large fold out of the marker budget and restores the revealed classifications", async (t) => {
    const count = 8000;
    const { state, fullFetch } = await classify(
      t,
      "spri\n".repeat(count),
      Array.from({ length: count }, (_, row) => token(row)),
    );
    const component = editor.element.component;
    const refresh = async () => {
      component.updateSync();
      const request = manager.renderCachedTokens(state);
      for (let i = 0; i < 10 && state.building; i++) {
        tick(0);
        await microtasks();
      }
      await request;
      return [...state.markerTokens.values()].map(({ row }) => row);
    };
    editor.foldBufferRange([
      [3, 4],
      [count - 28, 0],
    ]);
    const folded = await refresh();
    assert.ok(editor.getRenderedBufferRanges().length > 1);
    assert.ok(folded.includes(2) && folded.includes(count - 27));
    assert.equal(
      folded.some((row) => row > 3 && row < count - 28),
      false,
    );
    assert.ok(folded.length < 100);
    editor.unfoldBufferRow(3);
    const visible = await refresh();
    assert.ok(visible.includes(5));
    assert.equal(fullFetch.mock.callCount(), 1);
  });

  it("keeps a reserve ahead of a tall scrolling viewport and reuses the overlap on reversal", async (t) => {
    let first = 1250;
    t.mock.method(editor, "getVisibleBufferRowRange", ({ margin = 0 } = {}) => [
      first - margin,
      first + 61 + margin,
    ]);
    const { state, fullFetch } = await classify(
      t,
      "spri\n".repeat(9000),
      Array.from({ length: 9000 }, (_, row) => token(row)),
    );
    const retained = state.tokens.tokensInRows(1280, 1280)[0].marker;
    assert.ok(retained);
    const translated = t.mock.method(editor, "getRenderedBufferRanges");
    const rebuild = t.mock.method(manager, "buildMarkers");
    for (let i = 0; i < 22; i++) {
      first++;
      await manager.renderCachedTokens(state);
    }
    assert.equal(translated.mock.callCount(), 0);
    assert.equal(rebuild.mock.callCount(), 0);
    for (first of [1290, 1260, 1200, 1240]) {
      await manager.renderCachedTokens(state);
      assert.ok(state.renderedRange[0] <= first - 60);
      assert.ok(state.renderedRange[1] >= first + 61 + 60);
      assert.ok(state.markerTokens.size <= 62 + 192);
      assert.ok(state.tokens.tokensInRows(1280, 1280)[0].marker === retained);
    }
    assert.ok(rebuild.mock.callCount() > 0);
    assert.equal(fullFetch.mock.callCount(), 1);
  });

  it("bounds markers to rendered columns on a dense row and updates them on horizontal scroll", async (testContext) => {
    editor.update({ softWrapped: false, unwrappedLineLengthLimit: Infinity });
    const { state, fullFetch } = await classify(
      testContext,
      "spri ".repeat(100000),
      Array.from({ length: 100000 }, (_, i) => token(0, i * 5)),
    );
    const component = editor.element.component;
    component.updateSync();
    await manager.renderCachedTokens(state);
    assert.ok(state.markerTokens.size > 0);
    assert.ok(state.markerTokens.size < 2000);
    const values = testContext.mock.method(state.tokens, "values");
    state.tokens.measure = true;
    component.setScrollLeft(300000 * component.getBaseCharacterWidth());
    component.updateSync();
    await microtasks();
    await manager.renderCachedTokens(state);
    assert.ok(state.markerTokens.size > 0);
    assert.ok(state.markerTokens.size < 2000);
    assert.equal(
      [...state.markerTokens.values()].every((t) => t.column > 290000),
      true,
    );
    assert.ok(state.tokens.lastQueryMetrics.visited < 2500);
    assert.equal(values.mock.callCount(), 0);
    assert.equal(fullFetch.mock.callCount(), 1);
  });

  it("retains edit-translated classifications and markers on an equivalent refresh", async (testContext) => {
    const { state, fullFetch } = await classify(testContext, "spri\nspri", [token(0), token(1)]);
    const store = state.tokens;
    const markers = [...state.markerTokens.keys()];
    editor.getBuffer().insert([0, 0], "\n");
    await microtasks();
    fullFetch.mock.mockImplementation(globalThis.mockResult.value([token(1), token(2)]));
    const build = testContext.mock.method(manager, "buildMarkers");
    await manager.fetch(state);
    assert.equal(state.tokens, store);
    assert.deepEqual([...state.markerTokens.keys()], markers);
    assert.equal(build.mock.callCount(), 0);
    fullFetch.mock.mockImplementation(
      globalThis.mockResult.value([{ ...token(1), type: "variable" }, token(2)]),
    );
    await manager.fetch(state);
    assert.notEqual(state.tokens, store);
    assert.ok(build.mock.callCount() > 0);
    assert.equal(markers[0].isDestroyed(), true);
    assert.equal(markers[1].isDestroyed(), false);
    assert.ok([...state.markerTokens.keys()].includes(markers[1]));
  });

  it("recycles a cached viewport's marker slots and publishes one complete decoration update", async (testContext) => {
    const tokens = Array.from({ length: 10000 }, (_, row) => ({
      ...token(row),
      type: row % 2 ? "variable" : "function",
    }));
    const { state, fullFetch } = await classify(
      testContext,
      "spri\n".repeat(tokens.length),
      tokens,
    );
    let first = 200;
    testContext.mock.method(manager.tracker, "rangeForEditor", (_editor, margin = 0) => [
      first,
      first + (margin ? 30 : 20),
    ]);
    await manager.renderCachedTokens(state);
    const oldMarkers = new Set(state.markerTokens.keys());
    const oldTokens = [...state.markerTokens.values()];
    const create = testContext.mock.method(state.layer, "markBufferRange");
    const update = testContext.mock.fn();
    disposables.add(editor.onDidUpdateDecorations(update));
    first = 7001;
    await manager.renderCachedTokens(state);
    assert.equal(create.mock.callCount(), 0);
    assert.deepEqual(new Set(state.markerTokens.keys()), oldMarkers);
    assert.equal(
      oldTokens.every((record) => record.marker === null),
      true,
    );
    assert.equal(update.mock.callCount(), 1);
    for (const [marker, record] of state.markerTokens) {
      assert.deepEqual(marker.getBufferRange().serialize(), [
        [record.row, 0],
        [record.row, 4],
      ]);
      const properties = state.layerDecoration.getPropertiesForMarker(marker);
      assert.ok(
        properties.class.includes(
          record.type === "function" ? "syntax--function" : "syntax--variable",
        ),
      );
    }
    assert.equal(state.layer.getMarkerCount(), state.markerTokens.size);
    editor.getBuffer().insert([first, 0], "\n");
    for (const [marker, record] of state.markerTokens)
      assert.equal(marker.getBufferRange().start.row, record.row);
    assert.equal(fullFetch.mock.callCount(), 1);
  });

  it("cannot publish a classification comparison overtaken by an edit", async (testContext) => {
    const { state } = await classify(testContext, "spri", [token(0)]);
    const store = state.tokens;
    let finish;
    testContext.mock.method(
      store,
      "matchesAsync",
      globalThis.mockResult.value(
        new Promise((resolve) => {
          finish = resolve;
        }),
      ),
    );
    const pending = manager.fetch(state);
    await microtasks();
    editor.getBuffer().insert([0, 2], "x");
    finish(false);
    await pending;
    assert.equal(state.tokens, store);
    assert.equal(store.values()[0].length, 5);
  });

  it("keeps the previous index editable when a new classification is interrupted", async (t) => {
    const { state, fullFetch } = await classify(t, "spri", [token(0)]);
    const old = state.tokens;
    const marker = old.tokensInRows(0, 0)[0].marker;
    const before = Array.from({ length: 40000 }, (_, i) => token(i));
    fullFetch.mock.mockImplementation(globalThis.mockResult.value(before));
    const entered = Promise.withResolvers();
    const Store = old.constructor;
    const create = Store.create;
    t.mock.method(Store, "create", (...args) => {
      const result = create(...args);
      entered.resolve();
      return result;
    });
    const pending = manager.fetch(state);
    await entered.promise;
    assert.ok(state.tokens === old, "publishes only a complete index");
    editor.getBuffer().insert([0, 2], "x");
    await pending;
    assert.ok(state.tokens === old, "retains the translated index");
    assert.equal(state.tokens.length, 1);
    assert.equal(state.tokens.tokensInRows(0, 0)[0].length, 5);
    assert.ok(state.markerTokens.has(marker), "keeps the existing marker");
    assert.equal(marker.getBufferRange().end.column, 5);
  });

  it("retains unchanged visible colors across a sparse replacement after a translated edit", async (t) => {
    const incoming = Array.from({ length: 11000 }, (_, row) => token(row));
    const { state, fullFetch } = await classify(t, "spri\n".repeat(incoming.length), incoming);
    let at = 500;
    t.mock.method(manager.tracker, "rangeForEditor", () => [at, at + 30]);
    t.mock.method(manager.tracker, "columnRangesForEditor", () => null);
    await manager.renderCachedTokens(state);
    const old = state.tokens;
    const before = old.tokensInRows(at, at + 30);
    assert.ok(before.every((r) => r.marker));
    const kept = before.map((r) => r.marker);
    editor.getBuffer().insert([0, 0], "intro\n");
    await microtasks();
    await manager.renderCachedTokens(state);
    assert.deepEqual(kept[2].getBufferRange().serialize(), [
      [503, 0],
      [503, 4],
    ]);
    const previous = t.mock.method(old, "orderedTokens");
    const replacement = incoming.map((r) => ({ ...r, row: r.row + 1 }));
    replacement[at].type = "class";
    replacement[at + 1].modifiers = ["readonly"];
    const removed = t.mock.method(manager, "destroyMarker");
    fullFetch.mock.mockImplementation(globalThis.mockResult.value(replacement));
    await manager.fetch(state);
    assert.ok(state.tokens !== old);
    assert.equal(previous.mock.callCount(), 0, "scanned the entire previous document");
    assert.equal(
      removed.mock.callCount(),
      2,
      "only the two new classifications retire their markers",
    );
    for (const [i, record] of state.tokens.tokensInRows(at + 1, at + 31).entries()) {
      assert.equal(record.row, at + 1 + i);
      assert.equal(kept[i].isDestroyed(), i < 2, "wrong marker retired at index " + i);
      assert.ok(record.marker && !record.marker.isDestroyed());
      assert.ok(state.markerTokens.get(record.marker) === record);
      if (i < 2) assert.equal(state.layerDecoration.getPropertiesForMarker(kept[i]), undefined);
      else assert.ok(kept[i] === record.marker, "lost a stable marker");
    }
    assert.ok(!replacement.some((v) => v.marker));
    const now = state.tokens;
    removed.mock.resetCalls();
    replacement.at(-1).type = "class";
    await manager.fetch(state);
    assert.ok(state.tokens !== now);
    assert.equal(removed.mock.callCount(), 0);
    at = 10200;
    await manager.renderCachedTokens(state);
    at = 500;
    await manager.renderCachedTokens(state);
    const first = state.tokens.tokensInRows(501, 501)[0];
    assert.equal(first.type, "class");
    assert.ok(state.markerTokens.get(first.marker) === first);
    assert.deepEqual(first.marker.getBufferRange().serialize(), [
      [501, 0],
      [501, 4],
    ]);
  });

  it("does not walk the middle of a folded document while accepting changes outside the viewport", async (t) => {
    const incoming = Array.from({ length: 10000 }, (_, row) => token(row));
    const { state, fullFetch } = await classify(t, "spri\n".repeat(incoming.length), incoming);
    const old = state.tokens;
    const { Range } = require("lumine");
    const columns = [new Range([0, 0], [10, 4]), new Range([9970, 0], [9999, 4])];
    t.mock.method(manager.tracker, "rangeForEditor", () => [0, 9999]);
    t.mock.method(manager.tracker, "columnRangesForEditor", () => columns);
    state.renderedRange = null;
    await manager.renderCachedTokens(state);
    assert.ok(state.markerTokens.size > 20 && state.markerTokens.size < 50);
    const values = t.mock.method(old, "orderedTokens"),
      rows = t.mock.method(old, "tokensInRows");
    const modified = incoming.slice();
    modified[1000] = { ...token(1000), type: "class" };
    fullFetch.mock.mockImplementation(globalThis.mockResult.value(modified));
    await manager.fetch(state);
    assert.equal(values.mock.callCount(), 0);
    assert.equal(rows.mock.callCount(), 0);
    assert.ok(state.markerTokens.size > 20 && state.markerTokens.size < 50);
    assert.equal(state.tokens.tokensInRows(1000, 1000)[0].marker, null);
  });

  it("does not rescan a sparse viewport's whole old index to retain its few markers", async (testContext) => {
    const tokens = Array.from({ length: 50000 }, (_, row) => token(row));
    const { state, fullFetch } = await classify(
      testContext,
      "spri\n".repeat(tokens.length),
      tokens,
    );
    const oldStore = state.tokens;
    testContext.mock.method(oldStore, "orderedTokens");
    fullFetch.mock.mockImplementation(
      globalThis.mockResult.value([{ ...tokens[0], type: "class" }, ...tokens.slice(1)]),
    );
    await manager.fetch(state);
    assert.equal(oldStore.orderedTokens.mock.callCount(), 0);
    assert.notEqual(state.tokens, oldStore);
    assert.ok(state.markerTokens.size < 250);
    assert.equal(state.tokens.tokensInRows(0, 0)[0].type, "class");
  });

  it("keeps adjacent colors and marker owners in sync on the first layout and undo", async (t) => {
    const { state, fullFetch } = await classify(t, "spriNext", [
      token(0),
      { ...token(0, 4), type: "function" },
    ]);
    const element = editor.getElement();
    const records = state.tokens.values();
    const markers = records.map((record) => record.marker);
    const check = (word) => {
      element.component.updateSync();
      const spans = [...element.querySelectorAll(".line .semantic-tokens")];
      assert.deepEqual(
        spans.map((span) => span.textContent),
        [word, "Next"],
      );
      assert.notEqual(spans[0].className, spans[1].className);
      const current = state.tokens.values();
      for (const [index, record] of current.entries()) {
        assert.ok(records[index] === record, "retains classification");
        assert.ok(markers[index] === record.marker, "retains marker");
        assert.deepEqual(record.marker.getBufferRange().serialize(), [
          [0, record.column],
          [0, record.column + record.length],
        ]);
      }
      assert.equal(fullFetch.mock.callCount(), 1);
      return spans.map((span) => span.className);
    };
    const classes = check("spri");
    editor.getBuffer().clearUndoStack();
    editor.setCursorBufferPosition([0, 4]);
    editor.insertText("ż");
    assert.deepEqual(check("spriż"), classes);
    editor.undo();
    assert.deepEqual(check("spri"), classes);
    editor.redo();
    assert.deepEqual(check("spriż"), classes);
  });

  it("edits and scrolls a 100k-token document without enumerating the full cache", async (testContext) => {
    const count = 100000;
    const { state, fullFetch } = await classify(
      testContext,
      "spri\n".repeat(count),
      Array.from({ length: count }, (_, row) => token(row)),
    );
    assert.equal(state.cachedTokens, state.tokens);
    assert.ok(state.markerTokens.size < 250);
    const work = trackWork(testContext, state);
    const firstMarker = state.markerTokens.keys().next().value;

    editor.getBuffer().insert([0, 2], "x");
    await microtasks();
    assert.equal(work.values.mock.callCount(), 0);
    assert.equal(work.map.mock.callCount(), 0);
    assert.equal(work.queries.mock.callCount(), 0);
    assert.equal(work.builds.mock.callCount(), 0);
    assert.equal(state.tokens.lastEditMetrics.affected, 1);
    assert.ok(state.tokens.lastEditMetrics.visited < 250);
    assert.equal(work.policy.mock.callCount(), 1);
    assert.equal(work.policy.mock.calls.at(-1).arguments[0].length, 1);
    assert.deepEqual(firstMarker.getBufferRange().serialize(), [
      [0, 0],
      [0, 5],
    ]);

    const element = editor.getElement();
    element.setScrollTop(50000 * element.component.getLineHeight());
    await microtasks();
    assert.ok(work.queries.mock.callCount() > 0);
    assert.ok(state.tokens.lastQueryMetrics.visited < 250);
    assert.ok(state.markerTokens.size > 0);
    assert.ok(state.markerTokens.size < 250);
    assert.ok(state.markerTokens.keys().next().value.getBufferRange().start.row > 49000);
    assert.equal(work.values.mock.callCount(), 0);
    assert.equal(work.map.mock.callCount(), 0);
    assert.equal(fullFetch.mock.callCount(), 1);
  });

  it("keeps a warm 20k-marker document out of marker reconstruction on each keystroke", async (testContext) => {
    const count = 20000;
    const { state, fullFetch } = await classify(
      testContext,
      Array(4000).fill("spri spri spri spri spri").join("\n"),
      Array.from({ length: count }, (_, index) => token(Math.floor(index / 5), (index % 5) * 5)),
    );
    assert.equal(state.cachedTokens, null);
    assert.equal(state.markerTokens.size, count);
    const firstMarker = state.markerTokens.keys().next().value;
    const work = trackWork(testContext, state);

    editor.getBuffer().insert([0, 2], "x");
    await microtasks();
    assert.equal(state.markerTokens.size, count);
    assert.deepEqual(firstMarker.getBufferRange().serialize(), [
      [0, 0],
      [0, 5],
    ]);
    assert.equal(work.values.mock.callCount(), 0);
    assert.equal(work.map.mock.callCount(), 0);
    assert.equal(work.queries.mock.callCount(), 0);
    assert.equal(work.builds.mock.callCount(), 0);
    assert.equal(state.tokens.lastEditMetrics.affected, 1);
    assert.ok(state.tokens.lastEditMetrics.visited < 250);
    assert.equal(work.policy.mock.callCount(), 1);
    assert.equal(work.policy.mock.calls.at(-1).arguments[0].length, 1);
    assert.equal(fullFetch.mock.callCount(), 1);
  });
});

const { describe, beforeEach, afterEach, it } = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { startEditClock, stopEditClock } = require("./editor-fixtures");
const assert = require("node:assert/strict");
const os = require("os");
const path = require("path");
const { CompositeDisposable, Emitter } = require("lumine");
const { propertiesFor } = require("../../lib/semantic-scope-map");

const packageRoot = path.join(__dirname, "../..");
const realTimeout = window.setTimeout;

// Flushes pending microtasks so the fetch chains settle without advancing the
// fake clock. The marker batches yield through setTimeout(0), so a build that
// spans several chunks needs the clock too.
async function microtasks(count = 40) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

const token = (row, column, length, type, modifiers = []) => ({
  row,
  column,
  length,
  type,
  modifiers,
});

describe("semantic-tokens", () => {
  // Analysis fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let mainModule, manager, editor, disposables, tick;

  const stateFor = () => manager.states.get(editor);
  const spans = () => [...editor.getElement().querySelectorAll(".line .semantic-tokens")];
  const classes = () => spans().map((span) => span.className);

  beforeEach(async (t) => {
    const workspaceElement = lumine.workspace.getElement();
    workspaceElement.style.width = "800px";
    workspaceElement.style.height = "400px";
    globalThis.attachToDOM(workspaceElement);
    disposables = new CompositeDisposable();
    lumine.notifications.clear();

    editor = await lumine.workspace.open(path.join(os.tmpdir(), "semantic-tokens-example.js"));
    tick = startEditClock(t);
    editor.setText("const sum = add(first, second);\nlet x = 5;\n");
    tick(editor.getBuffer().stoppedChangingDelay + 1);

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

  // A provider following the semantic-tokens.provider contract: `grammarScopes`
  // is a getter, `semanticTokens` answers for the whole buffer, and
  // `semanticTokensInRange` only exists when the provider can serve ranges.
  function addProvider({ semanticTokens, semanticTokensInRange, priority } = {}) {
    const emitter = new Emitter();
    const provider = {
      get grammarScopes() {
        return [editor.getGrammar().scopeName];
      },
      priority,
      semanticTokens,
      onDidInvalidate: (fn) => emitter.on("invalidate", fn),
      invalidate: (event) => emitter.emit("invalidate", event),
    };
    if (semanticTokensInRange) provider.semanticTokensInRange = semanticTokensInRange;
    disposables.add(mainModule.consumeSemanticTokens(provider));
    return provider;
  }

  it("clears tokens and suspends providers for None until a grammar is selected", async (t) => {
    const grammar = editor.getGrammar();
    const semanticTokens = t.mock.fn(globalThis.mockResult.value([token(0, 0, 5, "keyword")]));
    addProvider({ semanticTokens });
    await microtasks();
    assert.equal(spans().length, 1);
    const calls = semanticTokens.mock.callCount();
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(
      lumine.commands.canDispatch(editor.getElement(), "semantic-tokens:refresh"),
      false,
    );
    await manager.fetch(stateFor());
    assert.deepEqual(spans(), []);
    assert.equal(semanticTokens.mock.callCount(), calls);
    editor.setGrammar(grammar);
    await microtasks();
    assert.ok(semanticTokens.mock.callCount() > calls);
    assert.equal(spans().length, 1);
  });

  it("asks nothing while the setting is off", async () => {
    lumine.config.set("semantic-tokens.enabled", false);
    const calls = [];
    addProvider({
      semanticTokens: () => {
        calls.push(true);
        return [token(0, 0, 5, "keyword")];
      },
    });
    await microtasks();
    assert.equal(calls.length, 0);
    assert.equal(spans().length, 0);
  });

  it("decorates each token with the scope classes a grammar would use", async () => {
    addProvider({
      semanticTokens: () => [
        token(0, 0, 5, "keyword"),
        token(0, 6, 3, "variable", ["deprecated"]),
        token(1, 4, 1, "parameter", ["defaultLibrary"]),
      ],
    });
    await microtasks();
    assert.deepEqual(classes(), [
      "semantic-tokens syntax--keyword",
      "semantic-tokens syntax--variable semantic-tokens-strike",
      "semantic-tokens syntax--variable syntax--parameter syntax--support",
    ]);
  });

  it("skips a zero-length token and leaves an unknown type unclassified", async () => {
    addProvider({
      semanticTokens: () => [token(0, 0, 0, "keyword"), token(0, 6, 3, "somethingElse")],
    });
    await microtasks();
    assert.deepEqual(classes(), ["semantic-tokens"]);
  });

  it("rebuilds the markers on every answer, dropping the ones it replaces", async () => {
    let tokens = [token(0, 0, 5, "keyword")];
    const provider = addProvider({ semanticTokens: () => tokens });
    await microtasks();
    const [before] = stateFor().markers;
    tokens = [token(0, 0, 5, "string")];
    provider.invalidate();
    await microtasks();
    assert.equal(before.isDestroyed(), true);
    assert.deepEqual(classes(), ["semantic-tokens syntax--string"]);
  });

  it("combines invalidations for a covered tab and keeps its latest colors ready", async (t) => {
    const element = editor.getElement();
    assert.ok(element.isConnected);
    const calls = [];
    let active = true;
    t.mock.method(element, "isVisible", () => active);
    const provider = addProvider({
      semanticTokens: (_editor, { signal }) => {
        calls.push(signal);
        return [token(0, 0, 5, "keyword")];
      },
    });
    await microtasks();
    const old = stateFor().tokens;
    const pending = Promise.withResolvers();
    provider.semanticTokens = (_editor, { signal }) => {
      calls.push(signal);
      return pending.promise;
    };
    provider.invalidate({ editor });
    const inflight = calls.at(-1);
    assert.equal(inflight.aborted, false);
    const previous = calls.length;
    active = false;
    element.emitter.emit("did-change-visibility", false);
    provider.semanticTokens = (_editor, { signal }) => {
      calls.push(signal);
      return [token(0, 0, 5, "number")];
    };
    provider.invalidate();
    assert.equal(inflight.aborted, true);
    provider.invalidate({ editor });
    provider.invalidate();
    assert.equal(calls.length, previous);
    assert.ok(stateFor().tokens === old, "keeps the previous complete answer");
    pending.resolve([token(0, 0, 5, "class")]);
    await nextTurn();
    await microtasks();
    assert.equal(calls.length, previous + 1);
    assert.equal(stateFor().tokens.values()[0].type, "number");
    active = true;
    element.emitter.emit("did-change-visibility", true);
    await microtasks();
    assert.equal(calls.length, previous + 1);
    assert.deepEqual(classes(), ["semantic-tokens syntax--constant syntax--numeric"]);
  });

  it("consumes a queued update on reveal and drops it on edit or detach", async (t) => {
    const element = editor.getElement();
    let active = true;
    t.mock.method(element, "isVisible", () => active);
    const request = t.mock.fn(() => [token(0, 0, 5, "variable")]);
    const provider = addProvider({ semanticTokens: request });
    await microtasks();
    const hide = () => {
      active = false;
      element.emitter.emit("did-change-visibility", false);
      provider.invalidate({ editor });
    };
    const calls = request.mock.callCount();
    hide();
    assert.equal(request.mock.callCount(), calls);
    active = true;
    element.emitter.emit("did-change-visibility", true);
    assert.equal(request.mock.callCount(), calls + 1);
    await nextTurn();
    assert.equal(request.mock.callCount(), calls + 1);
    hide();
    editor.getBuffer().insert([0, 1], "x");
    await nextTurn();
    assert.equal(request.mock.callCount(), calls + 1);
    tick(editor.getBuffer().stoppedChangingDelay + 1);
    await microtasks();
    assert.equal(request.mock.callCount(), calls + 2);
    hide();
    await lumine.commands.dispatch(element, "semantic-tokens:refresh");
    assert.equal(request.mock.callCount(), calls + 3);
    await nextTurn();
    assert.equal(request.mock.callCount(), calls + 3);
    hide();
    manager.detachEditor(editor);
    await nextTurn();
    assert.equal(request.mock.callCount(), calls + 3);
  });

  it("keeps the tokens on screen when a provider fails transiently", async () => {
    let fail = false;
    const provider = addProvider({
      semanticTokens: () => {
        if (fail) return Promise.reject(new Error("reindexing"));
        return [token(0, 0, 5, "keyword")];
      },
    });
    await microtasks();
    fail = true;
    provider.invalidate();
    await microtasks();
    assert.deepEqual(classes(), ["semantic-tokens syntax--keyword"]);
  });

  it("ignores an answer for text that changed while the request was pending", async () => {
    let resolve;
    addProvider({
      semanticTokens: () => new Promise((done) => (resolve = done)),
    });
    editor.setText("let value = 1;");
    resolve([token(0, 0, 5, "keyword")]);
    await microtasks();
    assert.equal(spans().length, 0);
  });

  describe("editing around a semantic token", () => {
    async function holdRefresh(source, tokens) {
      editor.setText(source);
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      const provider = addProvider({ semanticTokens: () => tokens });
      await microtasks();
      const requests = [];
      provider.semanticTokens = () => new Promise((resolve) => requests.push(resolve));
      return { provider, requests };
    }

    async function startRefresh() {
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      await microtasks();
    }

    function expectTokenText(text, range) {
      const [marker] = stateFor().markers;
      assert.equal(marker.isValid(), true);
      assert.deepEqual(marker.getBufferRange().serialize(), range);
      assert.equal(editor.getTextInBufferRange(marker.getBufferRange()), text);
      assert.deepEqual(
        spans().map((span) => span.textContent),
        [text],
      );
      assert.deepEqual(classes(), [propertiesFor("enum", []).class]);
    }

    for (const { name, position, text, range } of [
      {
        name: "a trailing space",
        position: [2, 19],
        text: " ",
        range: [
          [2, 15],
          [2, 19],
        ],
      },
      {
        name: "a trailing newline",
        position: [2, 19],
        text: "\n",
        range: [
          [2, 15],
          [2, 19],
        ],
      },
      {
        name: "a leading space",
        position: [2, 15],
        text: " ",
        range: [
          [2, 16],
          [2, 20],
        ],
      },
      {
        name: "a leading newline",
        position: [2, 15],
        text: "\n",
        range: [
          [3, 0],
          [3, 4],
        ],
      },
    ]) {
      it(`keeps the token visible after inserting ${name} while its refresh is pending`, async () => {
        editor.setText("+prog maxima\nhead trace\ntrac 2345,2346 spri\nend");
        tick(editor.getBuffer().stoppedChangingDelay + 1);
        let resolve;
        const fresh = [token(range[0][0], range[0][1], 4, "enum")];
        const provider = addProvider({ semanticTokens: () => [token(2, 15, 4, "enum")] });
        await microtasks();
        const [marker] = stateFor().markers;
        provider.semanticTokens = () => new Promise((done) => (resolve = done));
        editor.setCursorBufferPosition(position);
        editor.insertText(text);

        const expectUnchangedToken = () => {
          assert.equal(marker.isValid(), true);
          assert.deepEqual(marker.getBufferRange().serialize(), range);
          assert.equal(editor.getTextInBufferRange(marker.getBufferRange()), "spri");
          assert.deepEqual(
            spans().map((span) => span.textContent),
            ["spri"],
          );
          assert.deepEqual(classes(), [propertiesFor("enum", []).class]);
        };
        await microtasks();
        expectUnchangedToken();
        tick(editor.getBuffer().stoppedChangingDelay + 1);
        await microtasks();
        expectUnchangedToken();

        resolve(fresh);
        await microtasks();
        assert.equal(marker.isDestroyed(), false);
        assert.deepEqual(stateFor().markers, [marker]);
        expectUnchangedToken();
        assert.deepEqual(classes(), [propertiesFor("enum", []).class]);
        assert.deepEqual(
          spans().map((span) => span.textContent),
          ["spri"],
        );
      });
    }

    it("keeps an edited token's classification until the provider replaces it", async () => {
      editor.setText("+prog maxima\nhead trace\ntrac 2345,2346 spri\nend");
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      let resolve;
      const provider = addProvider({ semanticTokens: () => [token(2, 15, 4, "enum")] });
      await microtasks();
      const [marker] = stateFor().markers;
      provider.semanticTokens = () => new Promise((done) => (resolve = done));
      editor.setCursorBufferPosition([2, 17]);
      editor.insertText("x");
      await microtasks();
      assert.equal(marker.isValid(), true);
      expectTokenText("spxri", [
        [2, 15],
        [2, 20],
      ]);
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      await microtasks();
      expectTokenText("spxri", [
        [2, 15],
        [2, 20],
      ]);
      resolve([]);
      await microtasks();
      assert.equal(stateFor().markers.length, 0);
    });

    for (const fragment of ["_", "$", "ż", "𐐀", "Ab_ż9"]) {
      for (const leading of [true, false]) {
        it(`extends the classification after inserting ${fragment} at the ${leading ? "start" : "end"} while refreshing`, async () => {
          const { requests } = await holdRefresh("spri", [token(0, 0, 4, "enum")]);
          const [marker] = stateFor().markers;
          editor.setCursorBufferPosition([0, leading ? 0 : 4]);
          editor.insertText(fragment);
          await microtasks();
          const text = leading ? fragment + "spri" : "spri" + fragment;
          const range = [
            [0, 0],
            [0, text.length],
          ];
          expectTokenText(text, range);
          assert.equal(stateFor().markers[0], marker);
          await startRefresh();
          expectTokenText(text, range);
          requests[0]([token(0, 0, text.length, "variable")]);
          await microtasks();
          assert.deepEqual(classes(), [propertiesFor("variable", []).class]);
          assert.deepEqual(
            spans().map((span) => span.textContent),
            [text],
          );
        });
      }
    }

    it("retains the classification while deleting and replacing part of a name", async () => {
      const { requests } = await holdRefresh("spri", [token(0, 0, 4, "enum")]);
      editor.getBuffer().setTextInRange(
        [
          [0, 1],
          [0, 2],
        ],
        "",
      );
      await microtasks();
      expectTokenText("sri", [
        [0, 0],
        [0, 3],
      ]);
      editor.getBuffer().setTextInRange(
        [
          [0, 1],
          [0, 2],
        ],
        "xy",
      );
      await microtasks();
      expectTokenText("sxyi", [
        [0, 0],
        [0, 4],
      ]);
      await startRefresh();
      expectTokenText("sxyi", [
        [0, 0],
        [0, 4],
      ]);
      requests[0]([]);
      await microtasks();
      assert.equal(spans().length, 0);
    });

    it("keeps only the prefix when Enter splits a token while refreshing", async () => {
      const { requests } = await holdRefresh("spri", [token(0, 0, 4, "enum")]);
      editor.setCursorBufferPosition([0, 2]);
      editor.insertText("\n");
      await microtasks();
      assert.equal(editor.getText(), "sp\nri");
      expectTokenText("sp", [
        [0, 0],
        [0, 2],
      ]);
      await startRefresh();
      expectTokenText("sp", [
        [0, 0],
        [0, 2],
      ]);
      requests[0]([]);
      await microtasks();
      assert.equal(spans().length, 0);
    });

    for (const replacement of ["", "other"]) {
      it(`clears a token and its decoration override after ${replacement ? "replacing" : "deleting"} the whole name`, async () => {
        const { requests } = await holdRefresh("spri", [token(0, 0, 4, "enum")]);
        const [marker] = stateFor().markers;
        editor.getBuffer().setTextInRange(
          [
            [0, 0],
            [0, 4],
          ],
          replacement,
        );
        await microtasks();
        assert.equal(marker.isDestroyed(), true);
        assert.equal(spans().length, 0);
        assert.equal(stateFor().markers.length, 0);
        assert.equal(stateFor().layer.getMarkerCount(), 0);
        assert.equal(stateFor().layerDecoration.getPropertiesForMarker(marker), undefined);
        await startRefresh();
        assert.equal(spans().length, 0);
        requests[0](replacement ? [token(0, 0, replacement.length, "variable")] : []);
        await microtasks();
        assert.deepEqual(
          spans().map((span) => span.textContent),
          replacement ? [replacement] : [],
        );
      });
    }

    it("does not overlap adjacent classifications when typing at their shared boundary", async () => {
      const { requests } = await holdRefresh("sprifunc", [
        token(0, 0, 4, "enum"),
        token(0, 4, 4, "function"),
      ]);
      editor.setCursorBufferPosition([0, 4]);
      editor.insertText("_");
      await microtasks();
      const expectSeparateTokens = () => {
        assert.deepEqual(
          stateFor().markers.map((marker) => marker.getBufferRange().serialize()),
          [
            [
              [0, 0],
              [0, 5],
            ],
            [
              [0, 5],
              [0, 9],
            ],
          ],
        );
        assert.deepEqual(
          spans().map((span) => span.textContent),
          ["spri_", "func"],
        );
        assert.deepEqual(classes(), [
          propertiesFor("enum", []).class,
          propertiesFor("function", []).class,
        ]);
      };
      expectSeparateTokens();
      await startRefresh();
      expectSeparateTokens();
      requests[0]([]);
      await microtasks();
      assert.equal(spans().length, 0);
    });

    it("keeps rapid edits colored and ignores superseded answers until the latest refresh", async () => {
      const { provider, requests } = await holdRefresh("spri", [token(0, 0, 4, "enum")]);
      provider.invalidate();
      await microtasks();
      assert.equal(requests.length, 1);
      editor.setCursorBufferPosition([0, 2]);
      editor.insertText("x");
      await startRefresh();
      assert.equal(requests.length, 2);
      editor.setCursorBufferPosition([0, 5]);
      editor.insertText("_");
      editor.getBuffer().setTextInRange(
        [
          [0, 0],
          [0, 1],
        ],
        "",
      );
      await microtasks();
      const range = [
        [0, 0],
        [0, 5],
      ];
      expectTokenText("pxri_", range);
      requests[0]([token(0, 0, 4, "string")]);
      requests[1]([]);
      await microtasks();
      expectTokenText("pxri_", range);
      await startRefresh();
      assert.equal(requests.length, 3);
      expectTokenText("pxri_", range);
      requests[2]([token(0, 0, 5, "variable")]);
      await microtasks();
      assert.deepEqual(classes(), [propertiesFor("variable", []).class]);
      assert.deepEqual(
        spans().map((span) => span.textContent),
        ["pxri_"],
      );
    });

    it("tracks undo and redo of an interior edit before the server responds", async () => {
      const { requests } = await holdRefresh("spri", [token(0, 0, 4, "enum")]);
      editor.getBuffer().clearUndoStack();
      editor.setCursorBufferPosition([0, 2]);
      editor.insertText("x");
      await microtasks();
      expectTokenText("spxri", [
        [0, 0],
        [0, 5],
      ]);
      editor.undo();
      await microtasks();
      expectTokenText("spri", [
        [0, 0],
        [0, 4],
      ]);
      editor.redo();
      await microtasks();
      expectTokenText("spxri", [
        [0, 0],
        [0, 5],
      ]);
      await startRefresh();
      expectTokenText("spxri", [
        [0, 0],
        [0, 5],
      ]);
      requests[0]([]);
      await microtasks();
      assert.equal(spans().length, 0);
    });

    it("tracks separate edits in one transaction before the server responds", async () => {
      const { requests } = await holdRefresh("spri\nfunc", [
        token(0, 0, 4, "enum"),
        token(1, 0, 4, "function"),
      ]);
      const buffer = editor.getBuffer();
      buffer.transact(() => {
        buffer.insert([1, 4], "_");
        buffer.insert([0, 0], "\n");
      });
      await microtasks();
      const expectAdjustedTokens = () => {
        assert.deepEqual(
          stateFor().markers.map((marker) => marker.getBufferRange().serialize()),
          [
            [
              [1, 0],
              [1, 4],
            ],
            [
              [2, 0],
              [2, 5],
            ],
          ],
        );
        assert.deepEqual(
          spans().map((span) => span.textContent),
          ["spri", "func_"],
        );
        assert.deepEqual(classes(), [
          propertiesFor("enum", []).class,
          propertiesFor("function", []).class,
        ]);
      };
      expectAdjustedTokens();
      await startRefresh();
      expectAdjustedTokens();
      requests[0]([]);
      await microtasks();
      assert.equal(spans().length, 0);
    });
  });

  it("refetches after a path change even when the grammar stays the same", async () => {
    const paths = [];
    addProvider({
      semanticTokens: (target) => {
        paths.push(target.getPath());
        return [];
      },
    });
    await microtasks();
    const renamed = path.join(os.tmpdir(), "semantic-tokens-renamed.js");
    editor.getBuffer().setPath(renamed);
    await microtasks();
    assert.equal(paths[paths.length - 1], renamed);
  });

  it("clears when the only provider declines", async () => {
    let tokens = [token(0, 0, 5, "keyword")];
    const provider = addProvider({ semanticTokens: () => tokens });
    await microtasks();
    assert.equal(spans().length, 1);
    tokens = null;
    provider.invalidate();
    await microtasks();
    assert.equal(spans().length, 0);
  });

  describe("choosing one provider", () => {
    it("lets the highest-priority provider that answers classify the buffer", async () => {
      const asked = [];
      addProvider({
        priority: 1,
        semanticTokens: () => {
          asked.push("low");
          return [token(0, 0, 5, "string")];
        },
      });
      addProvider({
        priority: 2,
        semanticTokens: () => {
          asked.push("high");
          return [token(0, 0, 5, "keyword")];
        },
      });
      await microtasks();
      // Registering each one fetched with whoever was registered then; this is
      // about a fetch that sees both.
      asked.length = 0;
      manager.fetchAll();
      await microtasks();
      // Two token sets over one buffer would merge their classes, so the second
      // provider is never asked.
      assert.deepEqual(asked, ["high"]);
      assert.deepEqual(classes(), ["semantic-tokens syntax--keyword"]);
    });

    it("falls through to the next provider when the first declines", async () => {
      addProvider({ priority: 2, semanticTokens: () => null });
      addProvider({ priority: 1, semanticTokens: () => [token(0, 0, 5, "string")] });
      await microtasks();
      assert.deepEqual(classes(), ["semantic-tokens syntax--string"]);
    });

    it("does not ask a fallback provider after its pending range request was superseded", async (t) => {
      let resolveRange;
      const rangeAnswer = new Promise((resolve) => (resolveRange = resolve));
      const fallback = t.mock.fn(globalThis.mockResult.value([]));
      addProvider({
        priority: 2,
        semanticTokens: () => null,
        semanticTokensInRange: () => rangeAnswer,
      });
      addProvider({ priority: 1, semanticTokens: fallback });
      await microtasks();
      lumine.config.set("semantic-tokens.enabled", false);
      resolveRange(null);
      await microtasks();
      assert.equal(fallback.mock.callCount(), 0);
    });

    it("drops a removed provider's tokens even when its replacement fails", async () => {
      const subscription = mainModule.consumeSemanticTokens({
        priority: 2,
        semanticTokens: () => [token(0, 0, 5, "keyword")],
      });
      addProvider({
        priority: 1,
        semanticTokens: () => Promise.reject(new Error("unavailable")),
      });
      await microtasks();
      assert.equal(spans().length, 1);
      subscription.dispose();
      await microtasks();
      assert.equal(spans().length, 0);
    });
  });

  describe("the viewport budget", () => {
    function setUpRangeViewport(t) {
      editor.setText("x\n".repeat(6000));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      const firstRow = t.mock.method(editor, "getFirstVisibleScreenRow", () => 100);
      const lastRow = t.mock.method(editor, "getLastVisibleScreenRow", () => 120);
      const element = editor.getElement();
      return (first, last) => {
        firstRow.mock.mockImplementation(globalThis.mockResult.value(first));
        lastRow.mock.mockImplementation(globalThis.mockResult.value(last));
        element.emitter.emit("did-change-scroll-geometry", { viewportHeight: 400 });
      };
    }

    it("reuses prefetched rows on small scrolls and refreshes them on provider invalidation", async (t) => {
      const moveViewport = setUpRangeViewport(t);
      const rangeFetch = t.mock.fn(globalThis.mockResult.value([]));
      const provider = addProvider({
        semanticTokens: () => null,
        semanticTokensInRange: rangeFetch,
      });
      await microtasks();
      assert.deepEqual(rangeFetch.mock.calls.at(-1).arguments[1], [50, 170]);

      moveViewport(101, 121);
      tick(150);
      await microtasks();
      assert.equal(rangeFetch.mock.callCount(), 1);

      provider.invalidate({ editor });
      await microtasks();
      assert.equal(rangeFetch.mock.callCount(), 2);
      assert.deepEqual(rangeFetch.mock.calls.at(-1).arguments[1], [51, 171]);

      moveViewport(200, 220);
      tick(150);
      await microtasks();
      assert.equal(rangeFetch.mock.callCount(), 3);
      assert.deepEqual(rangeFetch.mock.calls.at(-1).arguments[1], [150, 270]);
    });

    it("keeps a covering request in flight and ignores its answer after a distant scroll", async (t) => {
      const moveViewport = setUpRangeViewport(t);
      const requests = [];
      addProvider({
        semanticTokens: () => null,
        semanticTokensInRange: (target, rows, { signal }) =>
          new Promise((resolve) => requests.push({ rows, signal, resolve })),
      });
      await microtasks();

      moveViewport(101, 121);
      tick(150);
      await microtasks();
      assert.equal(requests.length, 1);
      assert.equal(requests[0].signal.aborted, false);

      moveViewport(200, 220);
      tick(150);
      await microtasks();
      assert.equal(requests.length, 2);
      assert.equal(requests[0].signal.aborted, true);
      requests[1].resolve([token(200, 0, 1, "enumMember")]);
      await microtasks();
      requests[0].resolve([token(100, 0, 1, "string")]);
      await microtasks();
      assert.deepEqual(
        stateFor().tokens.map(({ row, type }) => [row, type]),
        [[200, "enumMember"]],
      );
    });

    it("discards a range that finished before a distant scroll settled", async (t) => {
      const moveViewport = setUpRangeViewport(t);
      const requests = [];
      addProvider({
        semanticTokens: () => null,
        semanticTokensInRange: () => new Promise((resolve) => requests.push(resolve)),
      });
      await microtasks();

      moveViewport(200, 220);
      requests[0]([token(100, 0, 1, "string")]);
      await microtasks();
      assert.equal(stateFor().tokens.length, 0);

      tick(150);
      await microtasks();
      assert.equal(requests.length, 2);
      requests[1]([token(200, 0, 1, "enumMember")]);
      await microtasks();
      assert.deepEqual(
        stateFor().tokens.map(({ row, type }) => [row, type]),
        [[200, "enumMember"]],
      );
    });

    it("retries a failed range on the next settled layout event at the same viewport", async (t) => {
      const moveViewport = setUpRangeViewport(t);
      const rangeFetch = t.mock.fn(globalThis.mockResult.value([token(100, 0, 1, "string")]));
      addProvider({ semanticTokens: () => null, semanticTokensInRange: rangeFetch });
      await microtasks();

      rangeFetch.mock.mockImplementation(() =>
        Promise.reject(new Error("temporarily unavailable")),
      );
      moveViewport(200, 220);
      tick(150);
      await microtasks();
      assert.equal(rangeFetch.mock.callCount(), 2);
      assert.deepEqual(
        stateFor().tokens.map(({ row }) => row),
        [100],
      );

      rangeFetch.mock.mockImplementation(
        globalThis.mockResult.value([token(200, 0, 1, "enumMember")]),
      );
      moveViewport(200, 220);
      tick(150);
      await microtasks();
      assert.equal(rangeFetch.mock.callCount(), 3);
      assert.deepEqual(
        stateFor().tokens.map(({ row, type }) => [row, type]),
        [[200, "enumMember"]],
      );
    });

    it("updates the viewport even while its first range answer is pending", async () => {
      editor.setText("x\n".repeat(6000));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      const requests = [];
      addProvider({
        semanticTokens: () => null,
        semanticTokensInRange: (target, range) =>
          new Promise((resolve) => requests.push({ range, resolve })),
      });
      await microtasks();
      const element = editor.getElement();
      element.setScrollTop(2000 * element.component.getLineHeight());
      tick(150);
      await microtasks();
      assert.ok(requests.length > 1);
      const lastRequest = requests[requests.length - 1];
      assert.ok(lastRequest.range[0] > 0);
      for (const request of requests) request.resolve([]);
      await microtasks();
    });

    it("does not enter range mode when a superseded range request rejects", async () => {
      let rejectRange;
      const provider = addProvider({
        semanticTokens: () => null,
        semanticTokensInRange: () => new Promise((resolve, reject) => (rejectRange = reject)),
      });
      await microtasks();
      provider.semanticTokens = () => [token(0, 0, 5, "keyword")];
      provider.invalidate();
      await microtasks();
      rejectRange(new Error("old request failed"));
      await microtasks();
      assert.equal(stateFor().rangeMode, false);
      assert.deepEqual(classes(), ["semantic-tokens syntax--keyword"]);
    });

    it("caches a large answer and decorates newly visible rows before the scroll handler returns", async (t) => {
      editor.setText("x\n".repeat(20001));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      const fetch = t.mock.method(manager, "fetch");
      let fullCalls = 0;
      const rangeFetch = t.mock.fn(globalThis.mockResult.value([]));
      // Providers may return tokens in any order. The rows are real buffer
      // positions, so bounded rendering cannot hide behind overlapping tokens.
      const huge = Array.from({ length: 20001 }, (_, row) => token(row, 0, 1, "variable"));
      const provider = addProvider({
        semanticTokens: () => {
          fullCalls++;
          return huge.slice().reverse();
        },
        semanticTokensInRange: rangeFetch,
      });
      await fetch.mock.calls.at(-1).result;
      assert.equal(fullCalls, 1);
      assert.equal(rangeFetch.mock.callCount(), 0);
      assert.ok(stateFor().markers.length > 0);
      assert.ok(stateFor().markers.length < 20000);

      const element = editor.getElement();
      const before = stateFor().markers.slice();
      element.setScrollTop(5 * element.component.getLineHeight());
      assert.deepEqual(stateFor().markers, before);
      element.setScrollTop(2000 * element.component.getLineHeight());
      // No clock advance or promise flush: cache decoration belongs to the
      // scroll update that reveals these rows.
      assert.equal(
        stateFor().markers.some((marker) => marker.getBufferRange().start.row === 2000),
        true,
      );
      assert.ok(stateFor().markers.length < 20000);
      assert.equal(fullCalls, 1);
      assert.equal(rangeFetch.mock.callCount(), 0);

      element.setScrollTop(0);
      assert.equal(
        stateFor().markers.some((marker) => marker.getBufferRange().start.row === 0),
        true,
      );
      tick(150);
      await microtasks();
      assert.equal(fullCalls, 1);
      assert.equal(rangeFetch.mock.callCount(), 0);

      // A provider invalidation refreshes the cached classification itself.
      provider.invalidate();
      await fetch.mock.calls.at(-1).result;
      assert.equal(fullCalls, 2);
      assert.equal(rangeFetch.mock.callCount(), 0);
    });

    it("keeps enum members ready across short scrolls and jumps with a dual-mode server", async (t) => {
      const row = "node 1 type pzz 1";
      editor.setText((row + "\n").repeat(6500));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      const classifications = Array.from({ length: 6500 }, (_, index) =>
        token(index, row.indexOf("pzz"), 3, "enumMember"),
      );
      // Like the IDE provider, decline a full answer when asked to prefer ranges.
      const full = t.mock.fn((_editor, { preferRange }) => (preferRange ? null : classifications));
      const range = t.mock.fn((_editor, [first, last]) => classifications.slice(first, last + 1));
      const fetch = t.mock.method(manager, "fetch");
      addProvider({ semanticTokens: full, semanticTokensInRange: range });
      await fetch.mock.calls.at(-1).result;

      const state = stateFor();
      assert.equal(state.cachedTokens?.length, classifications.length);
      const element = editor.getElement();
      const height = element.component.getLineHeight();
      for (const top of [5410, 5459, 5460, 5461, 5462, 400, 5411]) {
        element.setScrollTop(height * top);
        // No clock advance or promise flush between revealing the rows
        // and checking the classifications used for this frame.
        const [first, last] = editor.getVisibleBufferRowRange();
        const visible = new Set([...state.markerTokens.values()].map(({ row }) => row));
        for (let index = first; index <= last; index++)
          assert.ok(visible.has(index), `missing row ${index}`);
        assert.ok(state.markerTokens.size <= last - first + 101);
      }
      tick(150);
      await microtasks();
      assert.equal(full.mock.callCount(), 1);
      assert.equal(range.mock.callCount(), 0);
    });

    it("uses a full answer with bounded decoration in a file past the line budget", async (t) => {
      editor.setText("x\n".repeat(6000));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      let fullCalls = 0;
      const rangeFetch = t.mock.fn(globalThis.mockResult.value([]));
      addProvider({
        semanticTokens: () => {
          fullCalls++;
          return [token(0, 0, 1, "keyword"), token(2000, 0, 1, "variable")];
        },
        semanticTokensInRange: rangeFetch,
      });
      await microtasks();
      assert.equal(fullCalls, 1);
      assert.equal(rangeFetch.mock.callCount(), 0);
      assert.deepEqual(
        stateFor().markers.map((marker) => marker.getBufferRange().start.row),
        [0],
      );
      const element = editor.getElement();
      element.setScrollTop(2000 * element.component.getLineHeight());
      assert.deepEqual(
        stateFor().markers.map((marker) => marker.getBufferRange().start.row),
        [2000],
      );
      assert.equal(fullCalls, 1);
    });

    it("renders a large full-only provider without making a marker for every token", async (t) => {
      editor.setText("x\n".repeat(20001));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      const huge = Array.from({ length: 20001 }, (_, row) => token(row, 0, 1, "variable"));
      const fetch = t.mock.method(manager, "fetch");
      addProvider({ semanticTokens: () => huge });
      await fetch.mock.calls.at(-1).result;
      assert.ok(spans().length > 0);
      assert.ok(stateFor().markers.length < 20000);
      const element = editor.getElement();
      element.setScrollTop(2000 * element.component.getLineHeight());
      assert.equal(
        stateFor().markers.some((marker) => marker.getBufferRange().start.row === 2000),
        true,
      );
    });

    it("renders the latest viewport when a full answer arrives after scrolling", async (t) => {
      editor.setText("x\n".repeat(6000));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      let resolve;
      const fullFetch = t.mock.fn(() => new Promise((done) => (resolve = done)));
      addProvider({ semanticTokens: fullFetch });
      await microtasks();
      const element = editor.getElement();
      element.setScrollTop(2000 * element.component.getLineHeight());
      resolve([token(0, 0, 1, "keyword"), token(2000, 0, 1, "variable")]);
      await microtasks();
      assert.deepEqual(
        stateFor().markers.map((marker) => marker.getBufferRange().start.row),
        [2000],
      );
      assert.equal(fullFetch.mock.callCount(), 1);
    });

    it("tracks cached offscreen tokens through edits before a fresh classification arrives", async (t) => {
      editor.setText("x\n".repeat(6000));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      let resolve;
      const fullFetch = t.mock.fn(
        globalThis.mockResult.value([token(0, 0, 1, "keyword"), token(2000, 0, 1, "variable")]),
      );
      const provider = addProvider({ semanticTokens: fullFetch });
      await microtasks();
      provider.semanticTokens = () => new Promise((done) => (resolve = done));
      editor.setCursorBufferPosition([0, 0]);
      editor.insertText("\n");
      editor.getBuffer().setTextInRange(
        [
          [2001, 1],
          [2001, 1],
        ],
        "y",
      );
      const element = editor.getElement();
      element.setScrollTop(2001 * element.component.getLineHeight());
      // The cache follows both the inserted row and an offscreen identifier
      // edit; scrolling paints the adjusted classification without a request.
      const expectCachedToken = () => {
        assert.deepEqual(
          stateFor().markers.map((marker) => marker.getBufferRange().serialize()),
          [
            [
              [2001, 0],
              [2001, 2],
            ],
          ],
        );
        assert.deepEqual(
          spans().map((span) => span.textContent),
          ["xy"],
        );
        assert.deepEqual(classes(), [propertiesFor("variable", []).class]);
      };
      expectCachedToken();
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      await microtasks();
      expectCachedToken();
      assert.equal(fullFetch.mock.callCount(), 1);
      resolve([token(2001, 0, 2, "keyword")]);
      await microtasks();
      assert.deepEqual(
        stateFor().markers.map((marker) => marker.getBufferRange().start.row),
        [2001],
      );
      assert.deepEqual(classes(), [propertiesFor("keyword", []).class]);
      assert.deepEqual(
        spans().map((span) => span.textContent),
        ["xy"],
      );
    });

    it("keeps cached and visible tokens consistent when a transaction restores the original text", async () => {
      const source = "spri\n".repeat(6000);
      editor.setText(source);
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      let resolve;
      const provider = addProvider({
        semanticTokens: () => [token(0, 0, 4, "enum"), token(2000, 0, 4, "enum")],
      });
      await microtasks();
      provider.semanticTokens = () => new Promise((done) => (resolve = done));
      const buffer = editor.getBuffer();
      buffer.transact(() => {
        buffer.insert([0, 2], "\n");
        buffer.delete([
          [0, 2],
          [1, 0],
        ]);
        buffer.delete([
          [2000, 0],
          [2000, 4],
        ]);
        buffer.insert([2000, 0], "spri");
      });
      assert.equal(editor.getText(), source);
      await microtasks();
      const expectPrefix = () => {
        assert.deepEqual(
          stateFor().markers.map((marker) => marker.getBufferRange().serialize()),
          [
            [
              [0, 0],
              [0, 2],
            ],
          ],
        );
        assert.deepEqual(
          spans().map((span) => span.textContent),
          ["sp"],
        );
      };
      expectPrefix();
      const element = editor.getElement();
      element.setScrollTop(2000 * element.component.getLineHeight());
      assert.equal(stateFor().markers.length, 0);
      assert.equal(spans().length, 0);
      element.setScrollTop(0);
      expectPrefix();
      tick(buffer.stoppedChangingDelay + 1);
      await microtasks();
      expectPrefix();
      resolve([token(0, 0, 4, "enum"), token(2000, 0, 4, "variable")]);
      await microtasks();
      assert.deepEqual(
        spans().map((span) => span.textContent),
        ["spri"],
      );
      element.setScrollTop(2000 * element.component.getLineHeight());
      assert.deepEqual(
        spans().map((span) => span.textContent),
        ["spri"],
      );
      assert.deepEqual(classes(), [propertiesFor("variable", []).class]);
    });

    it("waits for the current applied batch before rebuilding cached tokens after a reentrant edit", async (t) => {
      const lines = Array(6000).fill("x");
      lines[0] = "spri";
      lines[2000] = "spri";
      editor.setText(lines.join("\n"));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      const buffer = editor.getBuffer();
      const element = editor.getElement();
      // Register the editing observer ahead of the manager so it can make the
      // buffer newer than the batch the manager is about to consume.
      manager.detachEditor(editor);
      let mutated = false;
      let markerCreations;
      disposables.add(
        buffer.onDidApplyChanges(() => {
          if (mutated) return;
          mutated = true;
          buffer.insert([0, 2], "\n");
          element.setScrollTop(2001 * element.component.getLineHeight());
          assert.equal(markerCreations.mock.callCount(), 0);
        }),
      );
      manager.watchEditor(editor);
      let resolve;
      const provider = addProvider({
        semanticTokens: () => [token(0, 0, 4, "enum"), token(2000, 0, 4, "function")],
      });
      await microtasks();
      markerCreations = t.mock.method(stateFor().layer, "markBufferRange");
      provider.semanticTokens = () => new Promise((done) => (resolve = done));
      assert.doesNotThrow(() => buffer.insert([0, 4], "_"));
      await microtasks();
      const expectCurrentTokens = () => {
        assert.deepEqual(
          stateFor().cachedTokens.map(({ row, column, length }) => [row, column, length]),
          [
            [0, 0, 2],
            [2001, 0, 4],
          ],
        );
        assert.deepEqual(
          stateFor().markers.map((marker) => marker.getBufferRange().serialize()),
          [
            [
              [2001, 0],
              [2001, 4],
            ],
          ],
        );
        assert.deepEqual(
          spans().map((span) => span.textContent),
          ["spri"],
        );
        assert.deepEqual(classes(), [propertiesFor("function", []).class]);
      };
      expectCurrentTokens();
      assert.equal(markerCreations.mock.callCount(), 1);
      assert.deepEqual(markerCreations.mock.calls.at(-1).arguments[0], [
        [2001, 0],
        [2001, 4],
      ]);
      tick(buffer.stoppedChangingDelay + 1);
      await microtasks();
      expectCurrentTokens();
      resolve([token(0, 0, 2, "enum"), token(2001, 0, 4, "variable")]);
      await microtasks();
      assert.deepEqual(
        spans().map((span) => span.textContent),
        ["spri"],
      );
      assert.deepEqual(classes(), [propertiesFor("variable", []).class]);
    });

    it("keeps cached scrolling available when a provider refresh fails", async (t) => {
      editor.setText("x\n".repeat(6000));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      let fail = false;
      const fullFetch = t.mock.fn(() => {
        if (fail) return Promise.reject(new Error("reindexing"));
        return [token(0, 0, 1, "keyword"), token(2000, 0, 1, "variable")];
      });
      const rangeFetch = t.mock.fn(globalThis.mockResult.value([]));
      const provider = addProvider({
        semanticTokens: fullFetch,
        semanticTokensInRange: rangeFetch,
      });
      await microtasks();
      fail = true;
      provider.invalidate();
      await microtasks();
      const element = editor.getElement();
      element.setScrollTop(2000 * element.component.getLineHeight());
      assert.deepEqual(
        stateFor().markers.map((marker) => marker.getBufferRange().start.row),
        [2000],
      );
      tick(150);
      await microtasks();
      assert.equal(fullFetch.mock.callCount(), 2);
      assert.equal(rangeFetch.mock.callCount(), 0);
    });

    it("finishes a cancelled cache slice after a failed refresh instead of treating it as rendered", async (t) => {
      editor.setText("x\n".repeat(6000));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      // Measure a tall viewport so the cache slice spans several batches,
      // while keeping the test DOM small enough for fast marker rendering.
      t.mock.method(
        editor,
        "getLastVisibleScreenRow",
        () => editor.getFirstVisibleScreenRow() + 3000,
      );
      const tokens = Array.from({ length: 3001 }, (_, row) => token(row, 0, 1, "variable"));
      let fail = false;
      const fullFetch = t.mock.fn(() => {
        if (fail) return Promise.reject(new Error("reindexing"));
        return tokens;
      });
      const provider = addProvider({ semanticTokens: fullFetch });
      await microtasks();
      assert.equal(stateFor().markers.length, 2000);
      fail = true;
      provider.invalidate();
      await microtasks();
      tick(0);
      await microtasks();
      assert.equal(stateFor().markers.length, 2000);
      const element = editor.getElement();
      element.setScrollTop(5 * element.component.getLineHeight());
      tick(0);
      await microtasks();
      assert.equal(stateFor().markers.length, tokens.length);
      assert.equal(
        stateFor().markers.some((marker) => marker.getBufferRange().start.row === 3000),
        true,
      );
      assert.equal(fullFetch.mock.callCount(), 2);
    });

    it("replaces the previous cache when a refresh returns an empty classification", async () => {
      editor.setText("x\n".repeat(6000));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      let tokens = [token(0, 0, 1, "keyword"), token(2000, 0, 1, "variable")];
      const provider = addProvider({ semanticTokens: () => tokens });
      await microtasks();
      tokens = [];
      provider.invalidate();
      await microtasks();
      assert.equal(stateFor().markers.length, 0);
      const element = editor.getElement();
      element.setScrollTop(2000 * element.component.getLineHeight());
      assert.equal(stateFor().markers.length, 0);
    });

    it("refetches the newly visible rows once scrolling settles", async () => {
      editor.setText("x\n".repeat(6000));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      const ranges = [];
      addProvider({
        semanticTokens: () => null,
        semanticTokensInRange: (target, range) => {
          ranges.push(range);
          return [];
        },
      });
      await microtasks();
      const before = ranges.length;
      const element = editor.getElement();
      element.setScrollTop(2000 * element.component.getLineHeight());
      tick(150);
      await microtasks();
      assert.ok(ranges.length > before);
      assert.ok(ranges[ranges.length - 1][0] > 0);
    });

    it("requests a range only once after the buffer stops changing", async (t) => {
      editor.setText("x\n".repeat(6000));
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      const rangeFetch = t.mock.fn(globalThis.mockResult.value([]));
      addProvider({ semanticTokens: () => null, semanticTokensInRange: rangeFetch });
      await microtasks();
      rangeFetch.mock.resetCalls();
      editor.insertText("y");
      tick(editor.getBuffer().stoppedChangingDelay + 1);
      await microtasks();
      assert.equal(rangeFetch.mock.callCount(), 1);
    });
  });

  describe("the commands", () => {
    it("toggles the global setting and refetches", async () => {
      addProvider({ semanticTokens: () => [token(0, 0, 5, "keyword")] });
      await microtasks();
      assert.equal(spans().length, 1);
      lumine.commands.dispatch(lumine.workspace.getElement(), "semantic-tokens:toggle");
      await microtasks();
      assert.equal(lumine.config.get("semantic-tokens.enabled"), false);
      assert.equal(spans().length, 0);
    });

    it("warns when the language keeps a setting of its own", async () => {
      const rootScope = editor.getRootScopeDescriptor().getScopesArray()[0];
      lumine.config.set("semantic-tokens.enabled", true, { scopeSelector: `.${rootScope}` });
      lumine.commands.dispatch(lumine.workspace.getElement(), "semantic-tokens:toggle");
      await microtasks();
      const [notification] = lumine.notifications.getNotifications();
      assert.equal(notification.getType(), "warning");
      assert.ok(notification.getMessage().includes("stay on for this language"));
    });

    it("refreshes the active editor", async () => {
      const calls = [];
      addProvider({
        semanticTokens: () => {
          calls.push(true);
          return [];
        },
      });
      await microtasks();
      const before = calls.length;
      lumine.commands.dispatch(editor.getElement(), "semantic-tokens:refresh");
      await microtasks();
      assert.equal(calls.length, before + 1);
    });

    it("refreshes the editor that dispatched the command when another pane is active", async (t) => {
      await stopEditClock(t, tick);
      tick = null;
      const calls = [];
      addProvider({
        semanticTokens: (target) => {
          calls.push(target);
          return [];
        },
      });
      const other = await lumine.workspace.open();
      await microtasks();
      assert.equal(lumine.workspace.getActiveTextEditor(), other);
      calls.length = 0;
      lumine.commands.dispatch(editor.getElement(), "semantic-tokens:refresh");
      await microtasks();
      assert.deepEqual(calls, [editor]);
    });
  });

  it("honors a per-language scoped disable without asking the provider", async () => {
    const rootScope = editor.getRootScopeDescriptor().getScopesArray()[0];
    lumine.config.set("semantic-tokens.enabled", false, { scopeSelector: `.${rootScope}` });
    const calls = [];
    addProvider({
      semanticTokens: () => {
        calls.push(true);
        return [token(0, 0, 5, "keyword")];
      },
    });
    await microtasks();
    assert.equal(calls.length, 0);
    assert.equal(spans().length, 0);
  });

  it("reacts immediately to a scoped-only setting change", async () => {
    addProvider({ semanticTokens: () => [token(0, 0, 5, "keyword")] });
    await microtasks();
    assert.equal(spans().length, 1);

    const rootScope = editor.getRootScopeDescriptor().getScopesArray()[0];
    lumine.config.set("semantic-tokens.enabled", false, { scopeSelector: `.${rootScope}` });
    await microtasks();
    assert.equal(spans().length, 0);
  });

  it("drops the tokens of a provider whose subscription is disposed", async () => {
    const subscription = mainModule.consumeSemanticTokens({
      get grammarScopes() {
        return [editor.getGrammar().scopeName];
      },
      semanticTokens: () => [token(0, 0, 5, "keyword")],
    });
    await microtasks();
    assert.equal(spans().length, 1);
    subscription.dispose();
    await microtasks();
    assert.equal(spans().length, 0);
  });

  it("stops a batched marker build when highlighting is switched off", async (t) => {
    editor.setText("x\n".repeat(4001));
    tick(editor.getBuffer().stoppedChangingDelay + 1);
    const builds = t.mock.method(manager, "buildMarkers");
    const tokens = Array.from({ length: 4001 }, (_, row) => token(row, 0, 1, "variable"));
    addProvider({ semanticTokens: () => tokens });
    await microtasks();
    const state = stateFor();
    assert.equal(state.markers.length, 2000);
    const retired = state.markers.slice();
    const pending = builds.mock.calls.at(-1).result;
    lumine.config.set("semantic-tokens.enabled", false);
    await stopEditClock(t, tick);
    tick = null;
    assert.equal(window.setTimeout, realTimeout);
    assert.equal(await Promise.race([pending, Promise.resolve("still pending")]), false);
    await microtasks();
    assert.equal(state.markers.length, 0);
    assert.equal(state.layer.getMarkerCount(), 0);
    for (const marker of retired) {
      assert.equal(marker.isDestroyed(), true);
      assert.equal(state.layerDecoration.getPropertiesForMarker(marker), undefined);
    }
  });

  it("releases the viewport and aborts its pending tokens when the editor is destroyed", async (t) => {
    await stopEditClock(t, tick);
    tick = null;
    const answer = Promise.withResolvers();
    let signal;
    addProvider({
      semanticTokens: (_editor, request) => {
        signal = request.signal;
        return answer.promise;
      },
    });
    await microtasks();
    assert.equal(signal?.aborted, false);

    editor.destroy();
    assert.equal(signal?.aborted, true);
    assert.equal(manager.tracker.states.has(editor), false);
    answer.resolve([token(0, 0, 5, "string")]);
    await microtasks();
    assert.equal(manager.states.has(editor), false);
  });

  it("disposes pending work and restores one working manager after reactivation", async () => {
    let resolve;
    addProvider({ semanticTokens: () => new Promise((done) => (resolve = done)) });
    const previousManager = manager;
    await lumine.packages.deactivatePackage("semantic-tokens");
    const pack = await lumine.packages.activatePackage(packageRoot);
    mainModule = pack.mainModule;
    manager = mainModule.manager;
    resolve([token(0, 0, 5, "string")]);
    addProvider({ semanticTokens: () => [token(0, 0, 5, "keyword")] });
    await microtasks();
    assert.equal(previousManager.states.size, 0);
    assert.equal(previousManager.tracker.states.size, 0);
    assert.equal(manager.tracker.states.has(editor), true);
    assert.deepEqual(classes(), ["semantic-tokens syntax--keyword"]);
    lumine.commands.dispatch(lumine.workspace.getElement(), "semantic-tokens:toggle");
    assert.equal(lumine.config.get("semantic-tokens.enabled"), false);
  });
});

describe("semantic scope map", () => {
  it("names the syntax classes a grammar would give the same construct", () => {
    assert.equal(propertiesFor("keyword", []).class, "semantic-tokens syntax--keyword");
    assert.equal(
      propertiesFor("parameter", []).class,
      "semantic-tokens syntax--variable syntax--parameter",
    );
    assert.equal(
      propertiesFor("method", ["deprecated"]).class,
      "semantic-tokens syntax--entity syntax--name syntax--function syntax--method semantic-tokens-strike",
    );
  });

  it("leaves a token it has no name for on the base class alone", () => {
    assert.equal(propertiesFor("somethingElse", []).class, "semantic-tokens");
    assert.equal(propertiesFor(null, ["static"]).class, "semantic-tokens");
  });

  // The properties are decoration overrides, and the renderer compares them by
  // identity before rebuilding a line.
  it("returns the same object for the same classification", () => {
    assert.equal(propertiesFor("keyword", []), propertiesFor("keyword", []));
    assert.equal(
      propertiesFor("variable", ["deprecated"]),
      propertiesFor("variable", ["deprecated"]),
    );
    assert.notEqual(propertiesFor("keyword", []), propertiesFor("string", []));
  });
});

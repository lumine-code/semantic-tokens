const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TokenStore = require("../../lib/token-store");
const { updateTokenRanges, updateTokenMarkerRanges } = require("../../lib/token-range-tracking");

const token = (row, column, length = 4, type = "enum") => ({ row, column, length, type });
const geometry = (tokens) => tokens.map(({ row, column, length }) => [row, column, length]);
const insertion = (at, newText) => ({ oldRange: [at, at], newText });

describe("indexed semantic token cache", () => {
  it("limits both margins by token count without splitting rows or clipping visible tokens", () => {
    const tokens = [];
    for (let row = 0; row < 100; row++) {
      const count = [20, 50, 80].includes(row) ? 2500 : 1;
      for (let i = 0; i < count; i++) tokens.push(token(row, i * 5));
    }
    const store = new TokenStore(tokens);
    assert.deepEqual(store.limitPadding([45, 54], [0, 99], 1000), [21, 79]);
    assert.deepEqual(store.limitPadding([45, 54], [0, 99], 3), [42, 57]);
    assert.deepEqual(store.limitPadding([45, 54], [44, 55], 3), [44, 55]);
    assert.deepEqual(store.limitPadding([20, 80], [0, 99], 1000), [0, 99]);
    store.applyChange(insertion([1, 0], "\n\n"));
    assert.deepEqual(store.limitPadding([47, 56], [0, 101], 1000), [23, 81]);
  });

  it("queries distant columns without scanning a dense row and retains overlapping tokens", () => {
    const tokens = Array.from({ length: 100000 }, (_, i) => token(0, i * 5));
    const store = new TokenStore(tokens, { measure: true });
    assert.deepEqual(geometry(store.tokensInRange([0, 400002], [0, 400017])), [
      [0, 400000, 4],
      [0, 400005, 4],
      [0, 400010, 4],
      [0, 400015, 4],
    ]);
    assert.ok(store.lastQueryMetrics.visited < 100);
    const overlapping = new TokenStore([token(0, 0, 100), token(0, 10, 5), token(0, 20, 5)]);
    assert.deepEqual(geometry(overlapping.tokensInRange([0, 50], [0, 60])), [[0, 0, 100]]);
    assert.deepEqual(overlapping.tokensInRange([0, 100], [1, 0]), []);
    assert.deepEqual(overlapping.tokensInRange([0, 50], [0, 50]), []);
  });

  it("yields before publishing a large index and discards interrupted work", async () => {
    const tokens = Array.from({ length: 24000 }, (_, row) => token(row, 3));
    const previous = new TokenStore(tokens);
    const first = previous.tokensInRows(0, 0)[0];
    let active = true;
    require("node:timers").setImmediate(() => {
      active = false;
    });
    const interrupted = await TokenStore.create(tokens, {
      reuse: previous,
      isCurrent: () => active,
    });
    assert.ok(interrupted === null, "an interrupted index must remain private");
    assert.equal(previous.matches(tokens), true);

    const reversed = Object.freeze(tokens.toReversed());
    const next = await TokenStore.create(reversed, { reuse: previous, isCurrent: () => true });
    assert.equal(next.matches(tokens), true);
    assert.ok(next.tokensInRows(0, 0)[0] === first, "retains an unchanged token");
    assert.equal(reversed[0].row, 23999);
  });

  it("preserves the provider order of tied tokens across sorted runs", async () => {
    const records = Array.from({ length: 9500 }, (_, index) =>
      token((7 * index) % 29, index % 5, index % 23 ? 1 : 0, String(index)),
    );
    const source = Object.freeze(records);
    const sorted = source
      .filter((record) => record.length)
      .sort((a, b) => a.row - b.row || a.column - b.column);
    const index = await TokenStore.create(source, { isCurrent: () => true });
    assert.ok(index.matches(sorted));
    assert.equal(index.length, sorted.length);
    assert.equal(source[0].length, 0);

    let active = true;
    const discarded = await TokenStore.create(source, {
      isCurrent() {
        const current = active;
        active = false;
        return current;
      },
    });
    assert.ok(discarded === null, "stops during ordering before allocating the index");
  });

  it("keeps interval bounds correct across lazy row and column shifts", () => {
    const store = new TokenStore(
      Array.from({ length: 1000 }, (_, i) => token(Math.floor(i / 50), (i % 50) * 5)),
    );
    for (const change of [
      insertion([0, 0], "abc"),
      insertion([5, 7], "\n\n"),
      {
        oldRange: [
          [3, 2],
          [8, 11],
        ],
        newText: "x",
      },
      insertion([0, 2], "\n"),
    ]) {
      store.applyChange(change);
      const all = store.values();
      for (let row = 0; row < 25; row++)
        for (let column = 0; column < 250; column += 13) {
          assert.deepEqual(
            geometry(store.tokensInRange([row, column], [row, column + 17])),
            geometry(
              all.filter(
                (t) => t.row === row && t.column < column + 17 && t.column + t.length > column,
              ),
            ),
          );
        }
    }
  });
  it("shifts source-backed bulk edits without reading their lazy string or retaining touched classifications", () => {
    const { TextBuffer } = require("lumine");
    const buffer = new TextBuffer("\r\n" + "x".repeat(65536));
    const source = buffer.getTextSnapshot();
    const store = new TokenStore([token(0, 0), token(2, 3)]);
    const change = {
      oldRange: [
        [0, 2],
        [0, 2],
      ],
      newTextSource: {
        length: source.length,
        positionAt: (offset) => source.positionAt(offset),
        toString: () => {
          throw new Error("must not flatten source");
        },
      },
      get newText() {
        throw new Error("must not materialize change text");
      },
    };
    try {
      const result = store.applyChange(change);
      assert.deepEqual(geometry(store.values()), [[3, 3, 4]]);
      assert.equal(result.removed.length, 1);
      assert.deepEqual(
        updateTokenMarkerRanges(
          [
            {
              id: 1,
              range: [
                [0, 0],
                [0, 4],
              ],
            },
          ],
          change,
        ),
        [{ id: 1, range: null }],
      );
    } finally {
      buffer.destroy();
    }
  });

  it("keeps exact Unicode identifier fragments and buffer extents for bounded source edits", () => {
    const { TextBuffer } = require("lumine");
    const buffer = new TextBuffer("_ż𐐀\rnot-a-new-buffer-row");
    const source = buffer.getTextSnapshot();
    const store = new TokenStore([token(0, 0), token(2, 3)]);
    try {
      store.applyChange({
        oldRange: [
          [0, 4],
          [0, 4],
        ],
        newTextSource: source,
        get newText() {
          throw new Error("must use bounded source");
        },
      });
      assert.deepEqual(geometry(store.values()), [
        [0, 0, 8],
        [2, 3, 4],
      ]);
    } finally {
      buffer.destroy();
    }
  });

  it("compares fresh classifications against translated records without flattening", async (testContext) => {
    const store = new TokenStore([token(1, 2), { ...token(3, 0), modifiers: ["readonly"] }]);
    store.applyChange(insertion([0, 0], "\n"));
    testContext.mock.method(store, "values");
    const current = [token(2, 2), { ...token(4, 0), modifiers: ["readonly"] }];
    assert.equal(await store.matchesAsync(current, () => true), true);
    assert.equal(store.matches(current.toReversed()), false);
    assert.equal(store.matches([...current, token(5, 0)]), false);
    assert.equal(store.matches(current.slice(0, 1)), false);
    assert.equal(
      store.matches([token(2, 2), { ...token(4, 0), modifiers: ["deprecated"] }]),
      false,
    );
    assert.equal(store.values.mock.callCount(), 0);
    assert.equal(await store.matchesAsync(current, () => false), null);
  });

  it("owns modifier lists so provider mutation cannot hide a classification change", () => {
    const input = { ...token(0, 0), modifiers: ["readonly"] };
    const store = new TokenStore([input]);
    input.modifiers[0] = "deprecated";
    assert.equal(store.matches([input]), false);
    assert.deepEqual(store.values()[0].modifiers, ["readonly"]);
  });
  it("owns sorted provider records without retaining provider markers", () => {
    const input = [token(2, 4), { ...token(0, 4), marker: {} }, token(1, 1, 0)];
    const store = new TokenStore(input);
    assert.deepEqual(geometry(store.values()), [
      [0, 4, 4],
      [2, 4, 4],
    ]);
    assert.notEqual(store.values()[0], input[1]);
    assert.equal(store.values()[0].marker, null);
    assert.notEqual(input[1].marker, null);
    assert.equal(store.length, 2);
  });

  it("keeps record identities and renderer metadata through lazy row shifts", () => {
    const modifiers = ["readonly"];
    const store = new TokenStore([{ ...token(20, 4), modifiers }]);
    const record = store.values()[0];
    const marker = (record.marker = {});
    store.applyChange(insertion([0, 0], "\n\n"));
    assert.equal(store.tokensInRows(22, 22)[0], record);
    assert.equal(record.marker, marker);
    assert.deepEqual(record.modifiers, modifiers);
    assert.notEqual(record.modifiers, modifiers);
    assert.equal(record.row, 22);
  });

  it("handles Unicode boundary fragments, internal splits and complete removal", () => {
    const store = new TokenStore([token(0, 4), token(1, 4)]);
    store.applyChange(insertion([0, 8], "_ż𐐀 other"));
    assert.deepEqual(geometry(store.values()), [
      [0, 4, 8],
      [1, 4, 4],
    ]);
    store.applyChange(insertion([0, 6], "a\nb"));
    assert.deepEqual(geometry(store.values()), [
      [0, 4, 2],
      [2, 4, 4],
    ]);
    const record = store.tokensInRows(2, 2)[0];
    const { removed } = store.applyChange({
      oldRange: [
        [2, 4],
        [2, 8],
      ],
      newText: "other",
    });
    assert.deepEqual(removed, [record]);
    assert.deepEqual(geometry(store.values()), [[0, 4, 2]]);
  });

  it("resolves adjacency after deleting a newline before inserting an identifier", () => {
    const store = new TokenStore([token(0, 2, 3), token(1, 0, 4, "variable")]);
    store.applyChange({
      oldRange: [
        [0, 5],
        [1, 0],
      ],
      newText: "_ż",
    });
    assert.deepEqual(geometry(store.values()), [
      [0, 2, 5],
      [0, 7, 4],
    ]);
  });

  it("applies multiple edits in their individual coordinate spaces", () => {
    const store = new TokenStore([token(1, 4), token(2, 4)]);
    store.applyChange(insertion([0, 0], "\n"));
    store.applyChange(insertion([2, 6], "\n"));
    store.applyChange({
      oldRange: [
        [2, 6],
        [3, 0],
      ],
      newText: "",
    });
    assert.deepEqual(geometry(store.values()), [
      [2, 4, 2],
      [3, 4, 4],
    ]);
  });

  it("matches the direct reference through replacements without materializing distant rows", () => {
    let seed = 0x781129;
    const random = (limit) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % limit;
    };
    let expected = Array.from({ length: 1000 }, (_, index) =>
      token(Math.floor(index / 5), (index % 5) * 7, 4, String(index)),
    );
    const store = new TokenStore(expected);
    const text = ["", "x", "_ż", "a b", "\n", "a\r\nb", "𐐀", "first\nlast"];
    for (let index = 0; index < 400; index++) {
      const firstRow = random(210);
      const firstColumn = random(35);
      const lastRow = firstRow + random(4);
      const lastColumn = lastRow === firstRow ? firstColumn + random(4) : random(35);
      const change = {
        oldRange: [
          [firstRow, firstColumn],
          [lastRow, lastColumn],
        ],
        newText: text[random(text.length)],
      };
      expected = updateTokenRanges(expected, change);
      store.applyChange(change);
      // Leave most of the tree's pending offsets lazy between edits.
      const row = random(210);
      assert.deepEqual(
        store.tokensInRows(row, row + 3).map(({ type }) => type),
        expected
          .filter((record) => record.row >= row && record.row <= row + 3)
          .map(({ type }) => type),
      );
      if (index % 31 === 0) assert.deepEqual(geometry(store.values()), geometry(expected));
    }
    assert.deepEqual(geometry(store.values()), geometry(expected));
  });

  it("bounds edit and viewport work by tree paths rather than whole-document size", () => {
    const count = 100000;
    const store = new TokenStore(
      Array.from({ length: count }, (_, row) => token(row, 4)),
      { measure: true },
    );
    for (const row of [0, count / 2, count - 1]) {
      store.applyChange(insertion([row, 6], "x"));
      assert.equal(store.lastEditMetrics.affected, 1);
      assert.ok(store.lastEditMetrics.visited < 250);
    }
    store.applyChange(insertion([0, 0], "\n"));
    assert.equal(store.lastEditMetrics.affected, 0);
    assert.ok(store.lastEditMetrics.visited < 250);
    assert.equal(store.tokensInRows(50000, 50039).length, 40);
    assert.ok(store.lastQueryMetrics.visited < 100);
  });
});

describe("semantic token marker policy", () => {
  it("does not resurrect empty or multiline marker ranges", () => {
    assert.deepEqual(
      updateTokenMarkerRanges(
        [
          {
            id: 1,
            range: [
              [0, 4],
              [0, 4],
            ],
          },
          {
            id: 2,
            range: [
              [0, 4],
              [1, 8],
            ],
          },
        ],
        insertion([0, 4], "x"),
      ),
      [
        { id: 1, range: null },
        { id: 2, range: null },
      ],
    );
  });

  it("returns explicit removals and preserves marker ids", () => {
    const entries = [
      {
        id: 1,
        range: [
          [0, 4],
          [0, 8],
        ],
      },
      {
        id: 2,
        range: [
          [0, 8],
          [0, 12],
        ],
      },
    ];
    assert.deepEqual(
      updateTokenMarkerRanges(entries, {
        oldRange: [
          [0, 4],
          [0, 8],
        ],
        newText: "",
      }),
      [
        { id: 1, range: null },
        {
          id: 2,
          range: [
            [0, 4],
            [0, 8],
          ],
        },
      ],
    );
  });

  it("supports core Range-shaped callback entries", () => {
    assert.deepEqual(
      updateTokenMarkerRanges(
        [{ id: "enum", range: { start: { row: 0, column: 4 }, end: { row: 0, column: 8 } } }],
        insertion([0, 6], "\n"),
      ),
      [
        {
          id: "enum",
          range: [
            [0, 4],
            [0, 6],
          ],
        },
      ],
    );
  });
});

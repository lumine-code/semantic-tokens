const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TokenStore = require("../../lib/token-store");
const { updateTokenRanges, updateTokenMarkerRanges } = require("../../lib/token-range-tracking");

const edit = (start, end, newText) => ({ oldRange: [start, end], newText });

function token(index) {
  return {
    row: Math.floor(index / 10),
    column: (index % 10) * 6,
    length: 4,
    type: "variable",
    modifiers: index % 2 ? [] : ["readonly"],
    id: index,
  };
}

describe("semantic token index construction", () => {
  it("bounds reuse by the number of records, including after a lazy row shift", (t) => {
    const source = Array.from({ length: 5000 }, (_, i) => token(i));
    const index = new TokenStore(source, { measure: true });
    const chosen = index.tokensInRows(148, 149);
    index.applyChange(edit([1, 0], [1, 0], "three\nlines\nadded\n"));
    const walk = t.mock.method(index, "tokensInRows");
    const full = t.mock.method(index, "orderedTokens");
    assert.equal(index.reuseWindow([151, 152], 19), null);
    assert.equal(index.reuseWindow([152, 151], 20), null);
    assert.equal(index.reuseWindow([0, 502], 20), null);
    assert.equal(walk.mock.callCount(), 0, "collected an oversized or empty range");
    const reuse = index.reuseWindow([151, 152], 20);
    assert.equal(walk.mock.callCount(), 1);
    assert.ok(index.lastQueryMetrics.visited < 100);
    const refreshed = source.map((t) => (t.row < 1 ? t : { ...t, row: t.row + 3 }));
    const next = new TokenStore(refreshed, { reuse });
    const retained = next.tokensInRows(151, 152);
    assert.equal(retained.length, 20);
    assert.ok(
      retained.every((v, i) => v === chosen[i]),
      "lost translated tokens",
    );
    assert.equal(full.mock.callCount(), 0);
    assert.ok(next.matches(refreshed));
    assert.equal(source[1480].row, 148);
  });

  it("skips a dense single row without enumerating it", (t) => {
    const dense = Array.from({ length: 4096 }, (_, i) => ({ ...token(i), row: 15, column: i * 5 }));
    const index = new TokenStore(dense);
    const query = t.mock.method(index, "tokensInRows");
    assert.equal(index.reuseWindow([15, 15], 2000), null);
    assert.equal(query.mock.callCount(), 0);
  });

  it("keeps the same owners and bounds while editing a dense row after a lazy row shift", () => {
    let expected = Array.from({ length: 12000 }, (_, i) => ({
      ...token(i),
      row: Math.floor(i / 4000),
      column: (i % 4000) * 4,
      marker: null,
    }));
    const store = new TokenStore(expected, { measure: true });
    const owners = store.values();
    const move = edit([0, 0], [0, 0], "\n");
    store.applyChange(move);
    expected = updateTokenRanges(expected, move);
    for (const [column, text] of [
      [4, "x"],
      [5, "λ .a"],
      [0, "𐐀"],
      [7999, "_"],
      [16000, " "],
      [9, "."],
    ]) {
      const change = edit([2, column], [2, column], text);
      const affected = expected.filter(
        (t) => t.row === 2 && t.column <= column && t.column + t.length >= column,
      );
      const { changed, removed } = store.applyChange(change);
      assert.equal(removed.length, 0);
      assert.equal(changed.length, affected.length);
      for (const [index, t] of affected.entries())
        assert.ok(changed[index] === owners[t.id], "retains marker owner in source order");
      assert.ok(store.lastEditMetrics.visited < 150);
      expected = updateTokenRanges(expected, change);
      assert.deepEqual(
        store.tokensInRange([2, column], [2, column + 5]),
        expected.filter(
          (t) => t.row === 2 && t.column < column + 5 && t.column + t.length > column,
        ),
      );
    }
    assert.deepEqual(store.values(), expected);
  });

  it("keeps marker geometry in sync at both endpoints and reads a source once", () => {
    for (const text of ["x", "ż", "_", "$", " ", ".", "𐐀", "\n"]) {
      for (const column of [1, 2, 4, 6, 7]) {
        let reads = 0;
        const change = {
          ...edit([3, column], [3, column], text),
          newTextSource: {
            length: text.length,
            toString() {
              reads++;
              return text;
            },
            positionAt() {
              return text === "\n" ? { row: 1, column: 0 } : { row: 0, column: text.length };
            },
          },
        };
        const marker = {
          id: 8,
          range: [
            [3, 2],
            [3, 6],
          ],
        };
        const [result] = updateTokenMarkerRanges([marker], change);
        assert.equal(reads, 1);
        const store = new TokenStore([{ row: 3, column: 2, length: 4 }]);
        store.applyChange(change);
        assert.equal(reads, 2);
        const [t] = store.values();
        assert.deepEqual(result.range, [
          [t.row, t.column],
          [t.row, t.column + t.length],
        ]);
      }
    }
  });

  for (const order of ["sorted", "unsorted"]) {
    it(`matches a direct scan before and after edits to ${order} input`, () => {
      const input = Array.from({ length: 1000 }, (_, i) => token(i));
      if (order === "unsorted") {
        for (let i = 0; i + 2 < input.length; i += 13)
          [input[i], input[i + 2]] = [input[i + 2], input[i]];
      }
      input.splice(4, 0, null, { length: 0 }, { length: -1 });
      const store = new TokenStore(Object.freeze(input));
      let expected = Array.from({ length: 1000 }, (_, i) => ({ ...token(i), marker: null }));
      const check = () => {
        assert.equal(store.length, expected.length);
        for (let row = 0; row <= 100; row++) {
          assert.deepEqual(
            store.tokensInRange([row, 13], [row, 46]),
            expected.filter((t) => t.row === row && t.column + t.length > 13 && t.column < 46),
          );
        }
        assert.deepEqual(store.values(), expected);
      };
      check();
      for (const change of [
        edit([3, 5], [3, 5], "prefix\n"),
        edit([7, 9], [36, 0], "x"),
        edit([41, 5], [41, 5], "   "),
      ]) {
        store.applyChange(change);
        expected = updateTokenRanges(expected, change);
        check();
      }
    });

    it(`retains only unchanged marker owners when rebuilding from ${order} input`, () => {
      const first = new TokenStore([token(0), token(1), token(2), token(3), token(4)]);
      const original = first.values();
      for (const record of original) record.marker = {};
      first.applyChange(edit([0, 0], [0, 0], "\n"));
      const incoming = [token(10), token(12), token(13), token(14), token(15)];
      incoming[1].type = "function";
      incoming[2].modifiers = ["deprecated"];
      incoming[2].marker = {};
      const replacement = new TokenStore(order === "sorted" ? incoming : incoming.toReversed(), {
        reuse: first,
      });
      const records = replacement.values();
      assert.equal(records[0], original[0]);
      assert.equal(records[3], original[4]);
      for (const i of [1, 2, 4]) {
        assert.equal(records[i].marker, null);
        assert.equal(records[i].id, incoming[i].id);
        assert.notEqual(records[i], incoming[i]);
        assert.notEqual(records[i].modifiers, incoming[i].modifiers);
      }
      assert.equal(replacement.matches(incoming), true);
      incoming[2].modifiers.length = 0;
      assert.equal(replacement.matches(incoming), false);
      assert.deepEqual(records[2].modifiers, ["deprecated"]);
    });
  }

  it("can abandon a comparison without changing the new index", async () => {
    const input = Array.from({ length: 512 }, (_, index) => token(index));
    const store = new TokenStore(input);
    let checks = 0;
    const matches = await store.matchesAsync(input, () => ++checks === 1);
    assert.equal(matches, null);
    assert.equal(store.matches(input), true);
  });
});

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const TokenStore = require("../../lib/token-store");
const { updateTokenRanges } = require("../../lib/token-range-tracking");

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

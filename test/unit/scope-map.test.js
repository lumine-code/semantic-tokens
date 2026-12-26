const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { propertiesFor } = require("../../lib/semantic-scope-map");

describe("semantic scope names outside the standard legend", () => {
  it("keeps Object prototype names unclassified when used as token types", () => {
    for (const type of ["constructor", "toString", "__proto__", "hasOwnProperty"])
      assert.equal(propertiesFor(type).class, "semantic-tokens");
  });

  it("ignores Object prototype names when used as unknown modifiers", () => {
    assert.equal(
      propertiesFor("variable", ["constructor", "toString", "__proto__"]).class,
      "semantic-tokens syntax--variable",
    );
  });
});

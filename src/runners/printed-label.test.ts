import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchesPrintedLabel } from "./printed-label.js";

function search(name: string, target: string | undefined, whenExhausted?: boolean): { result: boolean; probed: string[] } {
  const probed: string[] = [];
  const probe = (candidate: string): boolean => {
    probed.push(candidate);
    return candidate === target;
  };
  return { result: matchesPrintedLabel(name, probe, whenExhausted), probed };
}

const controls = [
  ["\\b", "\b"],
  ["\\f", "\f"],
  ["\\n", "\n"],
  ["\\r", "\r"],
  ["\\t", "\t"],
  ["\\v", "\v"],
] as const;

describe("matchesPrintedLabel", () => {
  for (const [printed, control] of controls) {
    it(`reads ${JSON.stringify(printed)} as literal text or a control character`, () => {
      const name = `a${printed}b`;
      assert.deepEqual(search(name, name), { result: true, probed: [name] });
      assert.deepEqual(search(name, `a${control}b`), { result: true, probed: [name, `a${control}b`] });
      assert.deepEqual(search(name, "other"), { result: false, probed: [name, `a${control}b`] });
    });
  }

  it("finds a literal backslash-n next to an actual tab", () => {
    assert.equal(search("mix-\\n-\\t.test.cjs", "mix-\\n-\t.test.cjs").result, true);
  });

  it("finds an actual newline next to a literal backslash-t", () => {
    assert.equal(search("mix-\\n-\\t.test.cjs", "mix-\n-\\t.test.cjs").result, true);
  });

  it("resolves each repeated letter independently", () => {
    assert.equal(search("\\n\\n\\t\\n", "\n\\n\t\\n").result, true);
    assert.equal(search("\\n\\n\\t\\n", "\\n\n\\t\n").result, true);
  });

  it("probes a label without ambiguous letters once and unchanged", () => {
    for (const name of ["", "plain label", "a\\a \\x41 \\u0041 \\0 \\' \\\" \\\\ \\N end\\", "real\nnewline"]) {
      assert.deepEqual(search(name, "other"), { result: false, probed: [name] });
      assert.deepEqual(search(name, name), { result: true, probed: [name] });
    }
  });

  it("leaves other escapes unchanged while decoding an ambiguous one", () => {
    assert.deepEqual(search("\\x41\\q\\n", "other").probed, ["\\x41\\q\\n", "\\x41\\q\n"]);
  });

  it("tries literal, then fully decoded, then all 256 spellings of eight positions once each", () => {
    const name = "\\n".repeat(8);
    const { result, probed } = search(name, "other");
    assert.equal(result, false);
    assert.equal(probed.length, 256);
    assert.equal(new Set(probed).size, 256);
    assert.deepEqual(probed.slice(0, 2), [name, "\n".repeat(8)]);
    for (const target of probed) assert.equal(search(name, target).probed.at(-1), target);
  });

  it("tries only literal and fully decoded beyond eight positions and returns the fallback", () => {
    for (const count of [9, 40, 5000]) {
      const name = "\\t".repeat(count);
      const probed = [name, "\t".repeat(count)];
      assert.deepEqual(search(name, "other"), { result: true, probed });
      assert.deepEqual(search(name, "other", true), { result: true, probed });
      assert.deepEqual(search(name, "other", false), { result: false, probed });
    }
  });

  it("proves literal and fully decoded hits beyond eight positions", () => {
    const name = "\\n".repeat(40);
    assert.deepEqual(search(name, name, false), { result: true, probed: [name] });
    assert.deepEqual(search(name, "\n".repeat(40), false), { result: true, probed: [name, "\n".repeat(40)] });
  });
});

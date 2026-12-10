import { describe, it, expect } from "vitest";
import { parseLine, serializeLine, stripFormatting, toEditorHtml, type Run } from "@/lib/rich-text";

const r = (text: string, s: Partial<Run> = {}): Run => ({ b: false, i: false, u: false, ...s, text });

describe("parseLine", () => {
  it("reads bold, italic, underline and bold italic", () => {
    expect(parseLine("a **b** *c* __d__ ***e***")).toEqual([
      r("a "),
      r("b", { b: true }),
      r(" "),
      r("c", { i: true }),
      r(" "),
      r("d", { u: true }),
      r(" "),
      r("e", { b: true, i: true }),
    ]);
  });

  it("nests underline around other styles", () => {
    expect(parseLine("__**x**__")).toEqual([r("x", { b: true, u: true })]);
    expect(parseLine("__***x***__")).toEqual([r("x", { b: true, i: true, u: true })]);
  });

  it("keeps escaped and lone markers as text", () => {
    expect(parseLine("2 \\* 3 = 6")).toEqual([r("2 * 3 = 6")]);
    expect(parseLine("a * b")).toEqual([r("a * b")]);
    expect(parseLine("mon_fichier.txt")).toEqual([r("mon_fichier.txt")]);
  });
});

describe("serializeLine", () => {
  const cases: Run[][] = [
    [r("plain")],
    [r("a "), r("bold", { b: true }), r(" b")],
    [r("x", { i: true }), r("y", { b: true })],
    [r("x", { b: true }), r("y", { i: true })],
    [r("all", { b: true, i: true, u: true })],
    [r("5 * 3 and a__b")],
    [r("under", { u: true }), r("_tail")],
    [r("mon_fichier", { u: true })],
  ];
  it.each(cases.map((c) => [serializeLine(c), c]))("round-trips %s", (_s, runs) => {
    expect(parseLine(serializeLine(runs as Run[]))).toEqual(runs);
  });

  it("merges neighbours of the same style", () => {
    expect(serializeLine([r("a", { b: true }), r("b", { b: true })])).toBe("**ab**");
  });
});

describe("toEditorHtml", () => {
  it("escapes the text and wraps styles", () => {
    expect(toEditorHtml("<script>**x**\n\n__y__")).toBe("<div>&lt;script&gt;<b>x</b></div><div><br></div><div><u>y</u></div>");
  });
  it("is empty for an empty text", () => {
    expect(toEditorHtml("")).toBe("");
  });
});

describe("stripFormatting", () => {
  it("drops the markers", () => {
    expect(stripFormatting("**a** *b*\n__c__")).toBe("a b\nc");
  });
});

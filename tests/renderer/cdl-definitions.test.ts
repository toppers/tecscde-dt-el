// 外部仕様5.3.z・内部仕様7G.6.3: 定義の索引に載せる定義と、その始まりの行。
import { describe, expect, it } from "vitest";
import { CdlDocumentBuilder } from "../../src/renderer/cdl/cst";

const definitions = (text: string) => CdlDocumentBuilder.build(text).definitions.map(({ kind, name, line }) => `${kind} ${name} ${line}`);

describe("CDL definitions", () => {
  it("lists signatures, celltypes, composites and cells with qualified names", () => {
    expect(definitions(`// comment
signature sA { void f(void); };
celltype tA { entry sA eA; };
composite tC {
  cell tA Inner { };
};
namespace nA { namespace nB {
  celltype tB { attr { int v = 1; }; };
}; };
region rA { region rB {
  cell tA C { };
}; };
cell tA Top { };
`)).toEqual(["signature sA 2", "celltype tA 3", "celltype tC 4", "celltype nA::nB::tB 8", "cell rA::rB::C 11", "cell Top 13"]);
  });

  it("starts at the specifier line, not at a preceding comment", () => {
    expect(definitions(`/* two
   lines */
[active]

celltype tA { attr { int v = 1; }; };
region rA {
  [allocator(eA.f.x = cA.g)]
  cell tA C { };
};
`)).toEqual(["celltype tA 3", "cell rA::C 7"]);
  });

  it("skips cell declarations without a body and prototype cells", () => {
    expect(definitions(`celltype tA { attr { int v = 1; }; };
cell tA Declared;
[prototype]
cell tA Proto { };
region rA { [prototype] cell tA InRegion { }; cell tA Real { }; };
cell tA prototype { };
`)).toEqual(["celltype tA 1", "cell rA::Real 5", "cell prototype 6"]);
  });

  it("keeps the definitions it can read next to a syntax error", () => {
    const parsed = CdlDocumentBuilder.build("signature sA { void f(void); };\ncell tA = ;\ncell tA After { };\n");
    expect(parsed.diagnostics.length).toBeGreaterThan(0);
    expect(parsed.definitions).toContainEqual({ kind: "signature", name: "sA", line: 1 });
  });

  it("keeps every definition of the same name", () => {
    expect(definitions("celltype tA { attr { int v = 1; }; };\ncell tA C { };\ncell tA C { };\n").filter((line) => line.startsWith("cell C"))).toHaveLength(2);
  });
});

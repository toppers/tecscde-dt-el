import { describe, expect, it } from "vitest";
import { CdlDocumentLoader } from "../../src/renderer/cdl/document-builder";
import { CdlSerializer } from "../../src/renderer/cdl/serializer";
import { TecscdeDocument } from "../../src/renderer/model/document";
import { CDE_FORMAT_VERSION } from "../../src/renderer/model/tool-info-types";

const codesFor = (version: unknown): string[] => CdlDocumentLoader.loadSingle(
  `celltype tA {};\ncell tA a {};\n__tool_info__("tecsgen") ${JSON.stringify({ cde_format_version: version })}`,
  "main.cde",
).diagnostics.map((diagnostic) => diagnostic.code);

// 外部仕様2.5.5: 版は `.` で区切った各部分を、数として左から比べる。
describe("CDE format version", () => {
  it("is 0.6.0.0 and is written to saved files", () => {
    expect(CDE_FORMAT_VERSION).toBe("0.6.0.0");
    expect(CdlSerializer.serialize(TecscdeDocument.empty())).toContain('"cde_format_version": "0.6.0.0"');
  });

  it.each(["0.1.0.0", "0.5.0.0", "0.6.0.0", "0.6"])("opens %s without a newer-format warning", (version) => {
    expect(codesFor(version)).not.toContain("W-NEWER-FORMAT");
  });

  it.each(["0.6.0.1", "0.7.0.0", "0.10.0.0", "1.0.0.0"])("warns about %s", (version) => {
    expect(codesFor(version)).toContain("W-NEWER-FORMAT");
  });

  it.each(["unknown", 5])("does not fail on the malformed value %s", (version) => {
    expect(() => codesFor(version)).not.toThrow();
  });
});

import { describe, expect, it } from "vitest";
import { CdlDocumentLoader } from "../../src/renderer/cdl/document-builder";
import { DiagnosticSourceRegistry } from "../../src/renderer/diagnostics/diagnostic-source-registry";
import { TecsgenResultParser } from "../../src/renderer/diagnostics/tecsgen-result-parser";

describe("stage 3 source snapshots", () => {
  it("distinguishes identical basenames and repeated imports", () => {
    const sources = ["a", "b"].map((dir) => ({
      text: "// " + dir + "\r\n}", fileName: "same.cdl", sourcePath: "C:/" + dir + "/same.cdl", editable: true,
    }));
    const refs = CdlDocumentLoader.loadSources(sources).diagnostics.filter(d => d.location).map(d => d.sourceRef!);
    expect(refs.map(r => DiagnosticSourceRegistry.contentOf(r))).toEqual(sources.map(s => s.text));
    const again = CdlDocumentLoader.loadSources(sources).diagnostics[0]!.sourceRef!;
    expect(again.snapshotId).not.toBe(refs[0]!.snapshotId);
  });

  it("retains original Windows positions and plugin text after cleanup", () => {
    const file = "C:\\temp\\generated.cdl";
    const [d] = TecsgenResultParser.parse({ stderr: file + ":2:3: error: G1016 invalid", stdout: "", executableFound: true, exitCode: 1,
      diagnosticCwd: "C:\\work", diagnosticSources: [{ file, displayName: "plugin:generated.cdl", content: "a\nb", origin: "generated" }] });
    expect(d?.location).toEqual({file, line: 2, column: 3});
    expect(d?.sourceRef?.displayName).toBe("plugin:generated.cdl");
    expect(d?.coordinateKind?.columnUnit).toBe("utf8-byte");
    expect(DiagnosticSourceRegistry.contentOf(d!.sourceRef!)).toBe("a\nb");
  });
});

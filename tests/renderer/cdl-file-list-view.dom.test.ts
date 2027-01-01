/** @vitest-environment happy-dom */
import { describe, expect, it, vi } from "vitest";
import { CdlFileListView } from "../../src/renderer/app/cdl-file-list-view";

// 三者相違一覧 1-6: 対象ディレクトリは getToolSettings・updateToolSettings で読み書きする（成否を受け取る）。
function makeSettings(failure?: string) {
  return {
    getToolSettings: vi.fn(async () => ({ cdlFilesRoot: "/root" })),
    updateToolSettings: vi.fn(async (patch: { cdlFilesRoot: string }) => failure
      ? { ok: false as const, error: failure }
      : { ok: true as const, settings: { cdlFilesRoot: patch.cdlFilesRoot } as never }),
    chooseCdlFilesRoot: vi.fn(async () => null),
  };
}

const index = {
  readPlannedCdl: vi.fn(async () => ({ kind: "ok" as const, text: "" })),
  setCdlDefinitions: vi.fn(async (planId: string) => ({ kind: "planned" as const, planId, items: [{ path: "/root/_CDL_FILES.txt", status: "differs" as const }], cdlFiles: [] })),
};
const settled = () => new Promise((done) => setTimeout(done, 20));

describe("CDL file list view", () => {
  it("sends the definitions of every readable CDL and lists the files it could not read fully", async () => {
    const sources: Record<string, { kind: "ok"; text: string } | { kind: "failed"; detail: string }> = {
      "1-1": { kind: "ok", text: '__tool_info__("tecscde") {\n"x": 1\n}\n[active]\ncelltype tA { attr { int v = 1; }; };\nregion r { cell tA C { }; };\n' },
      "1-2": { kind: "ok", text: "signature sA { void f(void); };\ncell = ;\n" }, "2-1": { kind: "failed", detail: "bad bytes" },
    };
    const cdlFiles = Object.keys(sources).map((ref) => ({ ref, path: `/root/${ref}.cdl` }));
    const items = [{ path: "/root/_TECS_DEF.tsv", status: "new" as const }];
    const file = { planCdlFileLists: vi.fn(async () => ({ kind: "planned" as const, planId: "p", items: [], cdlFiles })),
      readPlannedCdl: vi.fn(async (_planId: string, ref: string) => sources[ref]!),
      setCdlDefinitions: vi.fn(async () => ({ kind: "planned" as const, planId: "p", items, cdlFiles })),
      applyCdlFileLists: vi.fn(async () => ({ kind: "ok" as const, rootListPath: "/root/_ROOT_CDL_FILES.tsv", defListPath: "/root/_TECS_DEF.tsv",
        listCount: 2, definitionCount: 3, skippedSame: 0 })), confirmCdlFileLists: vi.fn(async () => true) };
    const view = new CdlFileListView(document, makeSettings(), file);
    document.body.append(view.element); await view.refresh();
    view.element.querySelector<HTMLButtonElement>("[data-list-action=generate]")!.click(); await settled();
    expect(file.setCdlDefinitions).toHaveBeenCalledExactlyOnceWith("p", [
      { kind: "celltype", name: "tA", line: 4, ref: "1-1" }, { kind: "cell", name: "r::C", line: 6, ref: "1-1" }, { kind: "signature", name: "sA", line: 1, ref: "1-2" }]);
    expect(file.confirmCdlFileLists).not.toHaveBeenCalled();
    const text = view.element.querySelector("[role=status]")!.textContent!;
    for (const part of ["/root/_TECS_DEF.tsv", "定義: 3件", "CDL: 2件", "/root/1-2.cdl（構文エラー）", "/root/2-1.cdl（読み込めません: bad bytes）"]) expect(text).toContain(part);
    expect(text).not.toContain("/root/1-1.cdl");
    view.dispose();
  });
  it("stops reading when the view is disposed", async () => {
    let finish!: () => void;
    const cdlFiles = [{ ref: "1-1", path: "/root/a.cdl" }, { ref: "1-2", path: "/root/b.cdl" }];
    const file = { planCdlFileLists: vi.fn(async () => ({ kind: "planned" as const, planId: "p", items: [], cdlFiles })),
      readPlannedCdl: vi.fn(() => new Promise<{ kind: "ok"; text: string }>((resolve) => { finish = () => resolve({ kind: "ok", text: "" }); })),
      setCdlDefinitions: vi.fn(), applyCdlFileLists: vi.fn(), confirmCdlFileLists: vi.fn() };
    const view = new CdlFileListView(document, makeSettings(), file as never);
    document.body.append(view.element); await view.refresh();
    view.element.querySelector<HTMLButtonElement>("[data-list-action=generate]")!.click(); await settled();
    view.dispose(); finish(); await settled();
    expect(file.readPlannedCdl).toHaveBeenCalledOnce(); expect(file.setCdlDefinitions).not.toHaveBeenCalled();
  });
  it("does not apply a delayed plan after the view is disposed", async () => {
    let finish!: (value: { kind: "planned"; planId: string; items: []; cdlFiles: [] }) => void;
    const settings = makeSettings();
    const file = { planCdlFileLists: vi.fn(() => new Promise<{ kind: "planned"; planId: string; items: []; cdlFiles: [] }>((resolve) => { finish = resolve; })),
      ...index, applyCdlFileLists: vi.fn(async () => ({ kind: "empty" as const })), confirmCdlFileLists: vi.fn(async () => true) };
    const view = new CdlFileListView(document, settings, file); document.body.append(view.element); await view.refresh();
    view.element.querySelector<HTMLButtonElement>("[data-list-action=generate]")!.click();
    await new Promise((done) => setTimeout(done, 0)); view.dispose(); finish({ kind: "planned", planId: "p", items: [], cdlFiles: [] });
    await new Promise((done) => setTimeout(done, 0)); expect(file.applyCdlFileLists).not.toHaveBeenCalled();
  });
  it("plans before writing and cancels changed lists without applying", async () => {
    const settings = makeSettings();
    const file = { planCdlFileLists: vi.fn(async () => ({ kind: "planned" as const, planId: "p", items: [{ path: "/root/_CDL_FILES.txt", status: "differs" as const }], cdlFiles: [] })),
      ...index, applyCdlFileLists: vi.fn(async () => ({ kind: "empty" as const })), confirmCdlFileLists: vi.fn(async () => false) };
    const view = new CdlFileListView(document, settings, file);
    document.body.append(view.element); await view.refresh();
    view.element.querySelector<HTMLButtonElement>("[data-list-action=generate]")!.click();
    await settled();
    expect(file.confirmCdlFileLists).toHaveBeenCalledOnce(); expect(file.applyCdlFileLists).not.toHaveBeenCalled();
    view.dispose();
  });
  it("shows the reason and does not plan when saving the root fails", async () => {
    const settings = makeSettings("disk full");
    const file = { planCdlFileLists: vi.fn(async () => ({ kind: "empty" as const })),
      ...index, applyCdlFileLists: vi.fn(async () => ({ kind: "empty" as const })), confirmCdlFileLists: vi.fn(async () => true) };
    const view = new CdlFileListView(document, settings, file);
    document.body.append(view.element); await view.refresh();
    view.element.querySelector<HTMLButtonElement>("[data-list-action=generate]")!.click();
    await new Promise((done) => setTimeout(done, 0));
    expect(settings.updateToolSettings).toHaveBeenCalledWith({ cdlFilesRoot: "/root" });
    expect(file.planCdlFileLists).not.toHaveBeenCalled();
    expect(view.element.querySelector("[role=status]")!.textContent).toContain("disk full");
    view.dispose();
  });
  it("saves a changed root through updateToolSettings and shows a failure", async () => {
    const settings = makeSettings("read only");
    const file = { planCdlFileLists: vi.fn(), applyCdlFileLists: vi.fn(), confirmCdlFileLists: vi.fn() };
    const view = new CdlFileListView(document, settings, file as never);
    document.body.append(view.element); await view.refresh();
    const input = view.element.querySelector<HTMLInputElement>("#cdl-list-root")!;
    input.value = "/elsewhere"; input.dispatchEvent(new Event("change"));
    await new Promise((done) => setTimeout(done, 0));
    expect(settings.updateToolSettings).toHaveBeenCalledWith({ cdlFilesRoot: "/elsewhere" });
    expect(view.element.querySelector("[role=status]")!.textContent).toContain("read only");
    view.dispose();
  });
});

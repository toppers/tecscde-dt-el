import { DiagnosticSourceRegistry } from "../diagnostics/diagnostic-source-registry";
import type { Diagnostic } from "../diagnostics/types";
import type { DefinitionFileView } from "./definition-file-view";
import type { DefinitionSource } from "./definition-source";
import type { AppStore } from "./store";

export class DiagnosticNavigator {
  constructor(private readonly store: AppStore, private readonly view: DefinitionFileView) {}

  sourceFor(diagnostic: Diagnostic): DefinitionSource | undefined {
    const ref = diagnostic.sourceRef;
    if (!ref) return undefined;
    const content = DiagnosticSourceRegistry.contentOf(ref);
    if (content !== undefined) return { kind: "virtual", path: ref.displayName, content };
    if (ref.origin === "file" && ref.absolutePath && /^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(ref.absolutePath)) {
      return { kind: "disk", path: ref.absolutePath };
    }
    return undefined;
  }

  async openSource(diagnostic: Diagnostic): Promise<void> {
    const source = this.sourceFor(diagnostic);
    if (!source) return;
    const targetDocument = this.store.getDocument();
    const targetPath = this.store.filePath;
    await this.view.open(source, "診断ソース", {
      location: diagnostic.location,
      coordinates: diagnostic.coordinateKind,
      capturedAt: diagnostic.sourceRef?.capturedAt,
      matchesAnalyzedInput: source.kind === "virtual" && diagnostic.sourceRef?.matchesAnalyzedInput === true,
      isCurrent: () => this.store.getDocument() === targetDocument && this.store.filePath === targetPath
        && this.store.getReport().items.includes(diagnostic),
    });
  }
}

import { resolveDiagnosticPosition } from "../diagnostics/diagnostic-position";
import type { DiagnosticCoordinateKind, SourceLocation } from "../diagnostics/types";
import type { DefinitionSource } from "./definition-source";

interface DiagnosticViewContext {
  readonly location?: SourceLocation;
  readonly coordinates?: DiagnosticCoordinateKind;
  readonly capturedAt?: string;
  readonly matchesAnalyzedInput: boolean;
  readonly isCurrent: () => boolean;
}

const POSITION_REASONS = {
  "line-base-unknown": "行番号の基数が不明です。",
  "invalid-line": "行番号が無効です。",
  "line-out-of-range": "行番号が本文の範囲外です。",
  "column-missing": "列番号がありません。",
  "column-unit-unknown": "列の単位が不明です。",
  "invalid-column": "列番号が無効です。",
  "column-not-boundary": "列番号が文字の途中を指しています。",
  "column-out-of-range": "列番号が行の範囲外です。",
} as const;

export interface DefinitionFileViewOptions {
  readonly readFile: (path: string) => Promise<{ readonly path: string; readonly content: string }>;
  readonly document?: Document;
}

/** A read-only file view, independent of parsing, session state, and edit history. */
export class DefinitionFileView {
  private readonly dialog: HTMLDialogElement;
  private readonly heading: HTMLHeadingElement;
  private readonly origin: HTMLParagraphElement;
  private readonly error: HTMLParagraphElement;
  private readonly position: HTMLParagraphElement;
  private readonly body: HTMLPreElement;
  private generation = 0;
  private disposed = false;

  constructor(private readonly options: DefinitionFileViewOptions) {
    const doc = options.document ?? document;
    this.dialog = doc.createElement("dialog");
    this.dialog.className = "definition-file-window";
    this.dialog.setAttribute("aria-modal", "false");
    this.heading = doc.createElement("h2");
    this.origin = doc.createElement("p");
    this.origin.className = "definition-file-origin";
    this.origin.style.overflowWrap = "anywhere";
    this.position = doc.createElement("p");
    this.position.className = "diagnostic-source-position";
    this.position.hidden = true;
    this.error = doc.createElement("p");
    this.error.className = "definition-file-error";
    this.error.setAttribute("role", "status");
    this.body = doc.createElement("pre");
    this.body.tabIndex = 0;
    this.body.setAttribute("aria-label", "定義ファイルの内容（読み取り専用）");
    this.body.style.whiteSpace = "pre-wrap";
    this.body.style.overflowWrap = "anywhere";
    this.body.style.userSelect = "text";
    this.body.style.overflowY = "auto";
    this.body.style.maxHeight = "60vh";
    const close = doc.createElement("button");
    close.type = "button";
    close.dataset["closeDefinition"] = "";
    close.textContent = "閉じる";
    close.addEventListener("click", () => this.close());
    this.dialog.addEventListener("close", () => { if (!this.dialog.open) this.generation++; });
    this.dialog.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape" && !event.isComposing) { event.preventDefault(); this.close(); }
    });
    this.dialog.append(this.heading, this.origin, this.position, this.error, this.body, close);
    doc.body.append(this.dialog);
  }

  get isOpen(): boolean { return !this.disposed && this.dialog.open; }

  async open(source: DefinitionSource, title: string, diagnostic?: DiagnosticViewContext): Promise<void> {
    if (this.disposed || (diagnostic && !diagnostic.isCurrent())) return;
    const generation = ++this.generation;
    const current = (): boolean => {
      if (!this.isOpen || generation !== this.generation) return false;
      if (!diagnostic || diagnostic.isCurrent()) return true;
      this.close();
      return false;
    };
    this.heading.textContent = title;
    const origin = source.kind === "disk" ? "ディスク上の内容" : diagnostic ? "取得時の本文" : "仮想ソース";
    const time = diagnostic?.capturedAt ? `（${diagnostic.capturedAt}）` : "";
    const uncertainty = diagnostic && !diagnostic.matchesAnalyzedInput ? " 診断対象と内容が異なる可能性があります。" : "";
    this.origin.textContent = `${source.path} — ${origin}${time}（読み取り専用）${uncertainty}`;
    this.position.hidden = !diagnostic;
    this.position.textContent = diagnostic?.location
      ? `原位置 ${diagnostic.location.line} 行 ${diagnostic.location.column ?? "不明"} 列`
      : "原位置なし";
    this.body.setAttribute("aria-label", diagnostic ? "診断ソースの内容（読み取り専用）" : "定義ファイルの内容（読み取り専用）");
    this.body.textContent = "";
    this.body.scrollTop = 0;
    this.error.textContent = "";
    if (!this.dialog.open) this.dialog.show();
    if (source.kind === "virtual") {
      this.showContent(source.content, diagnostic);
      return;
    }
    this.error.textContent = "読み込み中…";
    try {
      const file = await this.options.readFile(source.path);
      if (!current()) return;
      this.showContent(file.content, diagnostic);
      this.error.textContent = "";
    } catch (error) {
      if (current()) this.error.textContent = `表示できませんでした: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private showContent(content: string, diagnostic: DiagnosticViewContext | undefined): void {
    if (!diagnostic) {
      this.body.textContent = content;
      return;
    }
    const resolved = diagnostic.location && resolveDiagnosticPosition(content, diagnostic.location, diagnostic.coordinates);
    if (resolved && resolved.kind !== "exact") this.position.append(`。 ${POSITION_REASONS[resolved.reason]}`);
    const lines = content.split(/\r\n|\r|\n/);
    const numberWidth = String(lines.length).length;
    const numbered = lines.map((line, i) => `${String(i + 1).padStart(numberWidth)}  ${line}`);
    if (!resolved || resolved.kind === "unavailable") {
      this.body.textContent = numbered.join("\n");
      return;
    }
    const { lineIndex } = resolved;
    const doc = this.body.ownerDocument;
    const line = doc.createElement("mark");
    line.className = "diagnostic-source-line";
    const text = lines[lineIndex]!;
    if (resolved.kind === "exact") {
      const caret = doc.createElement("span");
      caret.className = "diagnostic-source-caret";
      caret.setAttribute("aria-label", "診断位置");
      line.append(String(lineIndex + 1).padStart(numberWidth) + "  ", text.slice(0, resolved.columnIndex),
        caret, text.slice(resolved.columnIndex));
    } else {
      line.textContent = numbered[lineIndex]!;
    }
    if (lineIndex > 0) this.body.append(numbered.slice(0, lineIndex).join("\n") + "\n");
    this.body.append(line);
    if (lineIndex + 1 < lines.length) this.body.append("\n" + numbered.slice(lineIndex + 1).join("\n"));
    const target = line.querySelector(".diagnostic-source-caret") ?? line;
    this.body.scrollTop += target.getBoundingClientRect().top - this.body.getBoundingClientRect().top - this.body.clientHeight / 2;
  }

  private close(): void {
    this.generation++;
    if (this.dialog.open) this.dialog.close();
  }

  dispose(): void {
    this.close();
    this.disposed = true;
    this.dialog.remove();
  }
}

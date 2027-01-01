// [[TECSCDE-DT-EL内部仕様]] 第7章7.3節: FileGateway（renderer）。
// preloadが公開する window.tecscde.file を薄くラップする。プロセス境界があるという
// 事実はこのクラスの内部に閉じ込め、呼び出し側（UIシェル）はPromiseを返す通常の
// メソッド呼び出しとしてしか扱わない（第2章2.4節）。

import type {
  DirEntry,
  ExportFormat,
  ImportRequest,
  ImportResolutionOptions,
  OpenResult,
  PdfPage,
  ResolvedImport,
  TecsgenOptionsFile,
  SessionSnapshot,
  SourceWriteReceipt,
  OpenFileEntry,
  CdlDefinition,
  CdlFileListPlan,
  CdlFileListResult,
  CdlRef,
  PlannedCdl,
} from "../../shared/ipc-types.js";

export class FileGateway {
  readDefinitionFile(path: string): Promise<OpenFileEntry> { return window.tecscde.file.readDefinitionFile(path); }
  planCdlFileLists(root: string): Promise<CdlFileListPlan> { return window.tecscde.file.planCdlFileLists(root); }
  readPlannedCdl(planId: string, ref: CdlRef): Promise<PlannedCdl> { return window.tecscde.file.readPlannedCdl(planId, ref); }
  setCdlDefinitions(planId: string, definitions: readonly CdlDefinition[]): Promise<CdlFileListPlan> {
    return window.tecscde.file.setCdlDefinitions(planId, definitions);
  }
  applyCdlFileLists(planId: string): Promise<CdlFileListResult> { return window.tecscde.file.applyCdlFileLists(planId); }
  confirmCdlFileLists(paths: readonly string[]): Promise<boolean> { return window.tecscde.file.confirmCdlFileLists(paths); }
  save(path: string, content: string): Promise<void | SourceWriteReceipt> {
    return window.tecscde.file.save(path, content);
  }

  chooseSavePath(suggestedName: string): Promise<string | null> {
    return window.tecscde.file.chooseSavePath!(suggestedName);
  }

  saveAs(content: string, suggestedName: string): Promise<string | null> {
    return window.tecscde.file.saveAs(content, suggestedName);
  }

  export(path: string, data: string | Uint8Array): Promise<void> {
    return window.tecscde.file.export(path, data);
  }

  exportPdf(path: string, svg: string, page: PdfPage): Promise<void> {
    return window.tecscde.file.exportPdf(path, svg, page);
  }

  chooseExportPath(format: ExportFormat, suggestedName: string): Promise<string | null> {
    return window.tecscde.file.chooseExportPath(format, suggestedName);
  }

  /** 7.6.1節: ファイルブラウザのルートフォルダ選択。 */
  chooseFolder(): Promise<string | null> {
    return window.tecscde.file.chooseFolder();
  }

  /** 7.6.1節: ディレクトリ直下のみを1階層返す。 */
  listDirectory(dirPath: string): Promise<readonly DirEntry[]> {
    return window.tecscde.file.listDirectory(dirPath);
  }

  /** 7.6.2節: ファイルブラウザのクリックから、ダイアログを介さず単一パスを開く。 */
  openPath(path: string): Promise<OpenResult> {
    return window.tecscde.file.openPath(path);
  }

  openPaths(paths: readonly string[]): Promise<OpenResult> {
    return window.tecscde.file.openPaths!(paths);
  }

  /** 7B章7.6.4節: 未保存の変更がある状態から別ファイルを開く前の破棄確認。 */
  confirmDiscardChanges(): Promise<boolean> {
    return window.tecscde.file.confirmDiscardChanges();
  }

  /** 7C章7.7.1節: 前回終了時に開いていたファイル集合の永続化。 */
  saveSession(
    editablePath: string | null | SessionSnapshot,
    referencePaths?: readonly string[],
    extraImportPaths?: readonly string[],
    optionsFilePath?: string,
  ): Promise<void> {
    if (typeof editablePath === "object" && editablePath !== null) return window.tecscde.file.saveSession(editablePath);
    if (optionsFilePath !== undefined) {
      return window.tecscde.file.saveSession(editablePath, referencePaths, extraImportPaths, optionsFilePath);
    }
    return extraImportPaths !== undefined
      ? window.tecscde.file.saveSession(editablePath, referencePaths, extraImportPaths)
      : window.tecscde.file.saveSession(editablePath, referencePaths);
  }

  /** 第7D章7.5.2節: import/import_C文の参照先をバッチで解決する。 */
  resolveImports(
    editablePath: string,
    requests: readonly ImportRequest[],
    options: ImportResolutionOptions,
  ): Promise<readonly ResolvedImport[]> {
    return window.tecscde.file.resolveImports(editablePath, requests, options);
  }

  /** 第7C章7.7.4節（#10）: `.tecsgen-opts`ファイルの解析。 */
  parseTecsgenOptionsFile(path: string): Promise<TecsgenOptionsFile> {
    return window.tecscde.file.parseTecsgenOptionsFile(path);
  }

  /** 7.6.6節: 起動時に一度だけ届く、記憶済みのファイルブラウザのルートフォルダ。 */
  onRestoreFileBrowserRoot(listener: (path: string) => void): void {
    window.tecscde.onRestoreFileBrowserRoot(listener);
  }
}

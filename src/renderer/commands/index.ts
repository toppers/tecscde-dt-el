// [[TECSCDE-DT-EL内部仕様]] 第4章 — 編集コマンドとUndo-Redo（モジュールD）の公開面。
// 第2章2.3節のとおり、このモジュールはすべて renderer プロセスで動作する。

export { Command } from "./command";
export { History } from "./history";
export {
  AddCellCommand,
  MoveCellCommand,
  MoveCellsCommand,
  DeleteCommand,
  deletableCellIds,
  RenameCellCommand,
  EditAttrCommand,
  EditCellsAttrCommand,
  ChangeRegionCommand,
  ChangeCellsRegionCommand,
  AlignTopCommand,
  AlignLeftCommand,
} from "./cell-commands";
export { CreateJoinCommand, DeleteJoinCommand, MoveJoinBarCommand } from "./join-commands";
export { ChangePaperCommand } from "./paper-commands";
export { AutoPlaceCellsCommand, planAutoPlacement, type AutoPlacementPlan } from "./layout-commands";
export {
  ChangePortEdgeCommand,
  DeleteArrayPortElementsCommand,
  DeletePortElementCommand,
  InsertArrayPortElementCommand,
  InsertPortElementCommand,
  MovePortCommand,
  MovePortsCommand,
  prepareArrayPortElementDeletion,
  prepareArrayPortInsertion,
  type ArrayPortElementDeletionPlan,
  type ArrayPortElementDeletionResult,
  type ArrayPortInsertionPlan,
  type ArrayPortInsertionResult,
  type PortKind,
} from "./port-commands";
export {
  buildClipboardSnapshot,
  CopyCommand,
  CutCommand,
  EMPTY_CLIPBOARD_SNAPSHOT,
  PasteCommand,
  pasteFromAppClipboard,
  pasteFromCdlFragment,
  type ClipboardSnapshot,
} from "./clipboard-commands";
export {
  canMoveActiveToTop,
  prepareMoveActiveToTop,
  MoveActiveCellsToTopCommand,
  type ActiveTopPlan,
} from "./move-active-to-top";

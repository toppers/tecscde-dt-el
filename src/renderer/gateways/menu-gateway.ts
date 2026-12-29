// [[TECSCDE-DT-EL内部仕様 - 02C メニューバー設計]]: メニューで選ばれた操作の受け取りと、入力欄の文字の編集の依頼。
import type { TextEditCommand } from "../../shared/ipc-types";

export class MenuGateway {
  onAction(listener: (action: string) => void): () => void {
    return window.tecscde.menu.onAction(listener);
  }

  editText(command: TextEditCommand): void {
    window.tecscde.menu.editText(command);
  }
}

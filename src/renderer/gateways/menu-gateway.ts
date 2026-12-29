// [[TECSCDE-DT-EL内部仕様 - 02C メニューバー設計]]: メニューで選ばれた操作の受け取り、入力欄の文字の編集の依頼、状態の通知。
import type { MenuState, TextEditCommand } from "../../shared/ipc-types";

export class MenuGateway {
  onAction(listener: (action: string) => void): () => void {
    return window.tecscde.menu.onAction(listener);
  }

  editText(command: TextEditCommand): void {
    window.tecscde.menu.editText(command);
  }

  setState(state: MenuState): void {
    window.tecscde.menu.setState(state);
  }
}

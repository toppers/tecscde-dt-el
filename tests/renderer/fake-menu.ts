import type { AppShellOptions } from "../../src/renderer/app/shell";
import type { MenuState } from "../../src/shared/ipc-types";

/** メニューバーの代わり。実物と同じく、無効の項目は選んでも何も起きない。 */
export class FakeMenu {
  private listener: ((action: string) => void) | undefined;
  private state: MenuState = { disabled: [], checked: [], namespaces: [], regions: [] };
  readonly gateway: NonNullable<AppShellOptions["menu"]> = {
    onAction: (listener) => { this.listener = listener; return () => { this.listener = undefined; }; },
    editText: () => undefined,
    setState: (state) => { this.state = state; },
  };
  isDisabled(action: string): boolean {
    return this.state.disabled.includes(action) || this.state.disabled.includes(action.split(":")[0]!);
  }
  isChecked(action: string): boolean { return this.state.checked.includes(action); }
  choose(action: string): void {
    if (!this.listener) throw new Error("メニューが結線されていない");
    if (!this.isDisabled(action)) this.listener(action);
  }
}

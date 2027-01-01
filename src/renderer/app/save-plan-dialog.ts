// 外部仕様3.9.4の3: 保存先の確認。開いた時点の内容を示すだけで、保存は行わない。

export function openSavePlanDialog(doc: Document, lines: readonly string[]): void {
  const dialog = doc.createElement("dialog");
  dialog.id = "save-plan-dialog";
  dialog.setAttribute("aria-labelledby", "save-plan-title");
  const title = doc.createElement("h2");
  title.id = "save-plan-title";
  title.textContent = "保存先の確認";
  const list = doc.createElement("p");
  list.textContent = lines.join("\n");
  const close = doc.createElement("button");
  close.type = "button";
  close.textContent = "閉じる";
  close.addEventListener("click", () => dialog.close());
  dialog.append(title, list, close);
  dialog.addEventListener("close", () => dialog.remove());
  doc.body.append(dialog);
  dialog.showModal();
}

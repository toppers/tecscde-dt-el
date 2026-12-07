import type { DiagnosticSourceRef } from "./types";

export class DiagnosticSourceRegistry {
  private readonly snapshots = new Map<string, Map<string, string>>();

  register(ref: DiagnosticSourceRef & { readonly snapshotId: string }, content: string): void {
    const snapshots = this.snapshots.get(ref.sourceId) ?? new Map<string, string>();
    if (snapshots.has(ref.snapshotId)) {
      throw new Error("Diagnostic source snapshot already registered");
    }
    snapshots.set(ref.snapshotId, content);
    this.snapshots.set(ref.sourceId, snapshots);
  }

  resolve(ref: DiagnosticSourceRef): string | undefined {
    if (ref.snapshotId === undefined) return undefined;
    return this.snapshots.get(ref.sourceId)?.get(ref.snapshotId);
  }
}

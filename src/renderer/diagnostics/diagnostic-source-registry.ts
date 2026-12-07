import type { DiagnosticSourceRef } from "./types";

export class DiagnosticSourceRegistry {
  private static nextGeneration = 0;
  private static readonly owners = new WeakMap<DiagnosticSourceRef, DiagnosticSourceRegistry>();
  private readonly generation = ++DiagnosticSourceRegistry.nextGeneration;
  private nextSnapshot = 0;

  capture(source: Omit<DiagnosticSourceRef, "snapshotId" | "capturedAt">, content: string, capturedAt = new Date().toISOString()): DiagnosticSourceRef {
    const ref = {
      ...source,
      snapshotId: `${this.generation}:${++this.nextSnapshot}`,
      capturedAt,
    };
    this.register(ref, content);
    DiagnosticSourceRegistry.owners.set(ref, this);
    return ref;
  }

  static contentOf(ref: DiagnosticSourceRef): string | undefined {
    return this.owners.get(ref)?.resolve(ref);
  }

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

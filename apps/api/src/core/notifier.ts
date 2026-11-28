/**
 * Signals "new audit events may exist". SSE handlers then read from the database by seq, so every
 * streamed event is one that was already persisted (docs/DATA_FLOW.md audit flow).
 */
export class RunNotifier {
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A broken subscriber must never break the control plane.
      }
    }
  }
}

/** One AbortController per active run. The kill switch aborts all of them at once. */
export class CancellationRegistry {
  private readonly controllers = new Map<string, AbortController>();

  register(runId: string): AbortController {
    const controller = new AbortController();
    this.controllers.set(runId, controller);
    return controller;
  }

  unregister(runId: string): void {
    this.controllers.delete(runId);
  }

  abort(runId: string, reason = "cancelled by operator"): boolean {
    const controller = this.controllers.get(runId);
    if (!controller) return false;
    controller.abort(new Error(reason));
    return true;
  }

  abortAll(reason = "global stop"): string[] {
    const ids = [...this.controllers.keys()];
    for (const id of ids) this.abort(id, reason);
    return ids;
  }

  activeRunIds(): string[] {
    return [...this.controllers.keys()];
  }
}

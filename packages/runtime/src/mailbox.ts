/**
 * Per-entity serialized FIFO mailbox.
 * Guarantees concurrent events for the same entity never interleave while
 * different entities proceed in parallel. Idle keys are evicted to avoid leaks.
 */
export class EntityMailbox {
  private readonly queues = new Map<string, Promise<void>>();

  enqueue<T>(entityKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(entityKey) ?? Promise.resolve();
    const result = previous.then(task, task);

    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(entityKey, tail);

    void tail.finally(() => {
      if (this.queues.get(entityKey) === tail) {
        this.queues.delete(entityKey);
      }
    });

    return result;
  }

  activeKeys(): number {
    return this.queues.size;
  }
}

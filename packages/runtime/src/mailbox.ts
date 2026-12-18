/**
 * Per-entity serialized FIFO mailbox.
 * Guarantees concurrent events for the same entity never interleave while
 * different entities proceed in parallel. Idle keys are evicted to avoid leaks.
 */
export class EntityMailbox {
  private readonly queues = new Map<string, Promise<void>>();
  private closing = false;

  get closed() {
    return this.closing;
  }

  has(entityKey: string) {
    return this.queues.has(entityKey);
  }

  activeKeys() {
    return this.queues.size;
  }

  async enqueue<T>(entityKey: string, task: () => Promise<T>): Promise<T> {
    if (this.closing) throw new Error("Activation mailbox is closed");
    const previous = this.queues.get(entityKey);
    // Publish the slot before starting work, including synchronous re-entry.
    let release!: () => void;
    const tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.queues.set(entityKey, tail);
    try {
      if (previous) await previous;
      return await task();
    } finally {
      if (this.queues.get(entityKey) === tail) this.queues.delete(entityKey);
      release();
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(this.queues.values());
  }
}

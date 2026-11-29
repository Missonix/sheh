/** Each instance owns its cognition/memory lock in Kernel. A slow instance must
 * not hold the timer for every other instance. Retain all in-flight work so
 * shutdown still waits before closing their SQLite connections. */
export interface RuntimeWork {
  tickAll(): Promise<void>;
  tickReminders(): Promise<void>;
  tickMemoryMaintenance(): Promise<void>;
  tickSemanticMaintenance(): Promise<void>;
}
type Lane = 'character' | 'reminders' | 'memory' | 'semantic';

export class RuntimePump {
  private stopped = false;
  private readonly active = new Map<Lane, Set<Promise<void>>>();
  private readonly work: RuntimeWork;
  private readonly onError: (lane: Lane, error: unknown) => void;
  constructor(work: RuntimeWork, onError: (lane: Lane, error: unknown) => void) { this.work = work; this.onError = onError; }

  private start(lane: Lane, action: () => Promise<void>, exclusive = false): void {
    if (this.stopped) return;
    let tasks = this.active.get(lane);
    if (!tasks) { tasks = new Set(); this.active.set(lane, tasks); }
    if (exclusive && tasks.size) return;
    const pending = tasks;
    const task = Promise.resolve().then(() => this.stopped ? undefined : action()).catch(error => this.onError(lane, error)).finally(() => pending.delete(task));
    pending.add(task);
  }
  tick(): void {
    this.start('reminders', () => this.work.tickReminders(), true);
    this.start('memory', () => this.work.tickMemoryMaintenance());
    // The semantic worker deliberately shares a bounded queue across instances.
    this.start('semantic', () => this.work.tickSemanticMaintenance(), true);
    this.start('character', () => this.work.tickAll());
  }
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.active.values()].flatMap(tasks => [...tasks]));
  }
}

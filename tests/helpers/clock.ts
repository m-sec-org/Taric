export type ScheduledTask = { at: number; callback: () => void; cancelled: boolean };

/** 用于合同测试的确定性单调时钟。 */
export class FakeClock {
  #now = 0;
  readonly #tasks: ScheduledTask[] = [];

  now(): number { return this.#now; }

  setTimeout(callback: () => void, delayMs: number): ScheduledTask {
    const task = { at: this.#now + Math.max(0, delayMs), callback, cancelled: false };
    this.#tasks.push(task);
    return task;
  }

  clearTimeout(task: ScheduledTask): void { task.cancelled = true; }

  advance(milliseconds: number): void {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) throw new Error("时钟推进量必须是非负有限数");
    const target = this.#now + milliseconds;
    while (true) {
      const next = this.#tasks.filter((task) => !task.cancelled && task.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      next.cancelled = true;
      this.#now = next.at;
      next.callback();
    }
    this.#now = target;
  }
}

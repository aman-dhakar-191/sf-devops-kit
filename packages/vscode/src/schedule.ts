// When a scheduled backup is due. No vscode import: the extension ticks it once a minute, and
// tests tick it with their own clock. It only runs while VS Code is open.

export type Schedule = {
  /** 0 is off. */
  everyMinutes: number;
  /** "18:30", local time. Empty is off. */
  dailyAt: string;
};

/** After a failed run, wait this long before trying again. */
export const RETRY_MS = 15 * 60000;

/** Today's time of day for "HH:MM", or undefined when it isn't one. */
export function todayAt(dailyAt: string, now: Date): Date | undefined {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(dailyAt.trim());
  if (!m) return undefined;
  const at = new Date(now);
  at.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return at;
}

export function isDue(schedule: Schedule, lastAt: number | undefined, now: Date): boolean {
  const every = schedule.everyMinutes > 0 ? schedule.everyMinutes * 60000 : 0;
  if (every && (lastAt === undefined || now.getTime() - lastAt >= every)) return true;
  // A time that passed while VS Code was closed is caught up later the same day.
  const slot = todayAt(schedule.dailyAt, now);
  return Boolean(slot && now >= slot && (lastAt === undefined || lastAt < slot.getTime()));
}

export function describeSchedule(schedule: Schedule): string {
  const parts: string[] = [];
  if (schedule.everyMinutes > 0) parts.push(`every ${schedule.everyMinutes} min`);
  if (todayAt(schedule.dailyAt, new Date())) parts.push(`daily at ${schedule.dailyAt.trim()}`);
  return parts.join(' and ');
}

export type SchedulerOptions = {
  schedule: () => Schedule;
  /** When the newest backup was taken, by anyone. */
  lastAt: () => number | undefined;
  /** 'busy' tries again at the next tick; 'failed' waits RETRY_MS. */
  run: () => Promise<'done' | 'busy' | 'failed'>;
  now?: () => Date;
};

export class BackupScheduler {
  private retryAfter = 0;
  private running = false;

  constructor(private readonly opts: SchedulerOptions) {}

  async tick(): Promise<void> {
    const now = this.opts.now ? this.opts.now() : new Date();
    if (this.running || now.getTime() < this.retryAfter || !isDue(this.opts.schedule(), this.opts.lastAt(), now)) return;
    this.running = true;
    try {
      if ((await this.opts.run()) === 'failed') this.retryAfter = now.getTime() + RETRY_MS;
    } finally {
      this.running = false;
    }
  }
}

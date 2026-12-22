/** In-memory registry of dispatches (pure; no pi imports). Fed by the foreground `smart_dispatch` execution. */
import type { ActivitySnapshot } from "./dispatch.ts";
import type { SmartDispatchDetails } from "./index.ts";
import { FullLog } from "./joblog.ts";

export type JobState = "running" | "done" | "failed" | "aborted";

export interface DispatchJob {
  id: string;
  toolCallId?: string;
  action: string;
  difficulty: string;
  model?: string;
  thinking?: string;
  task: string;
  cwd: string;
  state: JobState;
  startedAt: number;
  endedAt?: number;
  activity?: ActivitySnapshot;
  log: FullLog;
  /** Full final answer (not capped like the transcript). */
  finalText?: string;
  details?: SmartDispatchDetails;
  isError?: boolean;
  /** Aborts a running foreground dispatch (set by the executor). */
  cancel?: () => void;
}

export interface JobStartInfo {
  toolCallId?: string;
  action: string;
  difficulty: string;
  model?: string;
  thinking?: string;
  task: string;
  cwd: string;
}

export interface JobRegistryOptions {
  maxJobs?: number;
  maxFinishedLogBytes?: number;
  now?: () => number;
}

export interface JobFinish {
  state: Exclude<JobState, "running">;
  finalText?: string;
  details?: SmartDispatchDetails;
  isError?: boolean;
}

export type JobListener = (job?: DispatchJob) => void;

export class JobRegistry {
  private readonly jobs: DispatchJob[] = [];
  private readonly unsubLogs = new Map<string, () => void>();
  private readonly listeners = new Set<JobListener>();
  private readonly maxJobs: number;
  private readonly maxFinishedLogBytes: number;
  private readonly now: () => number;
  private seq = 0;

  constructor(opts: JobRegistryOptions = {}) {
    this.maxJobs = opts.maxJobs ?? 50;
    this.maxFinishedLogBytes = opts.maxFinishedLogBytes ?? 32 * 1024 * 1024;
    this.now = opts.now ?? Date.now;
  }

  start(info: JobStartInfo): DispatchJob {
    const job: DispatchJob = { ...info, id: `sd-${++this.seq}`, state: "running", startedAt: this.now(), log: new FullLog({ now: this.now }) };
    this.jobs.push(job);
    this.unsubLogs.set(job.id, job.log.subscribe(() => this.emit(job)));
    this.evict();
    this.emit(job);
    return job;
  }

  update(id: string, patch: Partial<Pick<DispatchJob, "activity" | "model" | "thinking" | "details" | "cancel">>): void {
    const job = this.get(id);
    if (!job) return;
    Object.assign(job, patch);
    this.emit(job);
  }

  finish(id: string, result: JobFinish): void {
    const job = this.get(id);
    if (!job) return;
    job.state = result.state;
    job.endedAt = this.now();
    if (result.finalText !== undefined) job.finalText = result.finalText;
    if (result.details !== undefined) job.details = result.details;
    job.isError = result.isError ?? result.state !== "done";
    this.evict();
    this.emit(job);
  }

  /** Invoke the job's cancel hook; only for running jobs. Returns whether a hook ran. */
  cancel(id: string): boolean {
    const job = this.get(id);
    if (!job || job.state !== "running" || !job.cancel) return false;
    try {
      job.cancel();
    } catch {
      // a failing hook must not break the caller
    }
    return true;
  }

  get(id: string): DispatchJob | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  /** The job started by the tool call with this id; the most recent one if several match. */
  getByToolCall(toolCallId: string): DispatchJob | undefined {
    for (let i = this.jobs.length - 1; i >= 0; i--) {
      if (this.jobs[i].toolCallId === toolCallId) return this.jobs[i];
    }
    return undefined;
  }

  /** Running jobs first (oldest start first), then finished newest first. */
  list(): DispatchJob[] {
    const running = this.jobs.filter((j) => j.state === "running");
    const finished = this.jobs.filter((j) => j.state !== "running").sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0) || this.order(b) - this.order(a));
    return [...running, ...finished];
  }

  subscribe(fn: JobListener): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  clear(): void {
    for (const unsub of this.unsubLogs.values()) unsub();
    this.unsubLogs.clear();
    this.jobs.length = 0;
    this.emit();
  }

  private order(job: DispatchJob): number {
    return this.jobs.indexOf(job);
  }

  private emit(job?: DispatchJob): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(job);
      } catch {
        // a broken listener must not affect the registry or other listeners
      }
    }
  }

  /** Drop the oldest finished jobs beyond `maxJobs` or beyond the finished-log byte budget. */
  private evict(): void {
    const finished = () => this.jobs.filter((j) => j.state !== "running");
    const drop = (job: DispatchJob) => {
      this.unsubLogs.get(job.id)?.();
      this.unsubLogs.delete(job.id);
      this.jobs.splice(this.jobs.indexOf(job), 1);
    };
    while (this.jobs.length > this.maxJobs) {
      const oldest = finished()[0];
      if (!oldest) break;
      drop(oldest);
    }
    for (;;) {
      const fin = finished();
      if (fin.length === 0 || fin.reduce((n, j) => n + j.log.bytes, 0) <= this.maxFinishedLogBytes) break;
      drop(fin[0]);
    }
  }
}

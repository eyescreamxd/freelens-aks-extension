import type { EventEntry } from "../common/ipc";

/** The host's log, where every line also goes. */
interface LogSink {
  info(message: string): void;
  warn(message: string): void;
}

const MAX_MESSAGE = 500;

/**
 * The recent events of the extension, newest first, for the diagnostics panel: what it did and what failed. Every
 * line is also written to the host's log. The lines come from this extension's own messages, which never hold a
 * token, certificate, key or nonce (THREAT-MODEL.md G1).
 */
export class EventLog {
  private readonly items: EventEntry[] = [];

  constructor(
    private readonly sink: LogSink,
    private readonly max = 200,
    private readonly now: () => Date = () => new Date(),
  ) {}

  info(message: string): void {
    this.sink.info(message);
    this.add("info", message);
  }

  warn(message: string): void {
    this.sink.warn(message);
    this.add("warn", message);
  }

  entries(): EventEntry[] {
    return [...this.items];
  }

  private add(level: EventEntry["level"], message: string): void {
    this.items.unshift({ time: this.now().toISOString(), level, message: message.slice(0, MAX_MESSAGE) });
    if (this.items.length > this.max) this.items.length = this.max;
  }
}

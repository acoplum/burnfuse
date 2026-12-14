export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Incremental Server-Sent Events parser.
 * Consumes arbitrary UTF-8 chunks without requiring full-stream buffering
 * and invokes the callback as soon as each event boundary is observed.
 */
export class SseParser {
  private lineBuffer = "";
  private currentEvent = "message";
  private dataLines: string[] = [];
  private readonly onEvent: (event: SseEvent) => void;

  constructor(onEvent: (event: SseEvent) => void) {
    this.onEvent = onEvent;
  }

  feed(chunk: string): void {
    this.lineBuffer += chunk;

    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      let line = this.lineBuffer.slice(0, newlineIndex);
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      this.processLine(line);
      newlineIndex = this.lineBuffer.indexOf("\n");
    }
  }

  finish(): void {
    if (this.lineBuffer.length > 0) {
      let line = this.lineBuffer;
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      this.lineBuffer = "";
      this.processLine(line);
    }
    this.dispatch();
  }

  private processLine(line: string): void {
    if (line === "") {
      this.dispatch();
      return;
    }

    if (line.startsWith(":")) {
      return;
    }

    const colonIndex = line.indexOf(":");
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? "" : line.slice(colonIndex + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    if (field === "event") {
      this.currentEvent = value || "message";
    } else if (field === "data") {
      this.dataLines.push(value);
    }
  }

  private dispatch(): void {
    if (this.dataLines.length === 0) {
      this.currentEvent = "message";
      return;
    }

    const event: SseEvent = {
      event: this.currentEvent,
      data: this.dataLines.join("\n"),
    };
    this.currentEvent = "message";
    this.dataLines = [];
    this.onEvent(event);
  }
}

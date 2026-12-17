/** Base error for all synctest failures. */
export class SynctestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SynctestError";
  }
}

/** Thrown when a bubble cannot settle or drain within its step budget. */
export class DeadlockError extends SynctestError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DeadlockError";
  }
}

/** Thrown when a bubble or its clock is used after run() has returned. */
export class BubbleClosedError extends SynctestError {
  constructor(message: string = "synctest bubble is closed") {
    super(message);
    this.name = "BubbleClosedError";
  }
}

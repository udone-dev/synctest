/** Base error for synctest failures. */
export class SynctestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SynctestError";
  }
}

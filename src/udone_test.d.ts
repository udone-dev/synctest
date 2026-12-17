// Temporary until udone test (#263) ships udone:test types in udonels.
declare module "udone:test" {
  export interface TestContext {
    readonly name: string;
    readonly origin: string;
    readonly parent?: TestContext;
    step(name: string, fn: (t: TestContext) => void | Promise<void>): Promise<boolean>;
  }

  export function test(name: string, fn: (t: TestContext) => void | Promise<void>): void;
}

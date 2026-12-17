export function assertStrictEquals<T>(actual: T, expected: T, message?: string): void {
  if (!Object.is(actual, expected)) {
    const prefix = message !== undefined ? `${message}: ` : "";
    throw new Error(`${prefix}expected ${String(expected)}, got ${String(actual)}`);
  }
}

export function assertDeepEquals(actual: unknown, expected: unknown, message?: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    const prefix = message !== undefined ? `${message}: ` : "";
    throw new Error(`${prefix}expected ${e}, got ${a}`);
  }
}

export function assertThrows<E extends Error>(
  fn: () => void,
  errorClass: new (...args: never[]) => E,
  messageIncludes?: string,
): E {
  try {
    fn();
  } catch (err) {
    if (!(err instanceof errorClass)) {
      throw new Error(`expected ${errorClass.name}, got ${String(err)}`);
    }
    if (messageIncludes !== undefined && !err.message.includes(messageIncludes)) {
      throw new Error(`expected message including ${JSON.stringify(messageIncludes)}, got ${JSON.stringify(err.message)}`);
    }
    return err;
  }
  throw new Error(`expected ${errorClass.name} to be thrown, but function succeeded`);
}

export async function assertRejects<E extends Error>(
  promise: Promise<unknown>,
  errorClass: new (...args: never[]) => E,
  messageIncludes?: string,
): Promise<E> {
  try {
    await promise;
  } catch (err) {
    if (!(err instanceof errorClass)) {
      throw new Error(`expected ${errorClass.name}, got ${String(err)}`);
    }
    if (messageIncludes !== undefined && !err.message.includes(messageIncludes)) {
      throw new Error(`expected message including ${JSON.stringify(messageIncludes)}, got ${JSON.stringify(err.message)}`);
    }
    return err;
  }
  throw new Error(`expected promise to reject with ${errorClass.name}, but it resolved`);
}

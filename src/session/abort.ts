/**
 * Race a host call that has no cancellation parameter against a tool's abort signal.
 * The cancellation message keeps the calling tool's existing wording.
 */
export async function untilAborted<Value>(
  operation: Promise<Value>,
  signal: AbortSignal,
  message: string,
): Promise<Value> {
  if (signal.aborted) throw new Error(message);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error(message));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const value = await Promise.race([operation, aborted]);
    if (signal.aborted) throw new Error(message);
    return value;
  } catch (error) {
    if (signal.aborted) throw new Error(message);
    throw error;
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

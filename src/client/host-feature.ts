type HostReply<T> = { ok: true; value: T } | { ok: false; error: { code?: string; message?: string } }

export async function readHostFeature<T>(
  endpoint: string, call: () => Promise<unknown>, signal: AbortSignal,
): Promise<HostReply<T> | 'host-outdated'> {
  try {
    const reply = await call() as HostReply<T>
    return !reply.ok && reply.error.code === 'gateway/lookup-not-found' ? 'host-outdated' : reply
  } catch (error) {
    // The connection rejects an unregistered endpoint before decoding any RPC reply.
    if (!signal.aborted && error instanceof Error && error.message === `transport failure for /api/${endpoint}: HTTP 404`) {
      return 'host-outdated'
    }
    throw error
  }
}

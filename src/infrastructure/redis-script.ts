import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';

/** A Lua script and the SHA-1 Redis caches it under. */
export interface RedisScript {
  readonly text: string;
  readonly sha: string;
}

/** Names a Lua script by the SHA-1 of its text, as `EVALSHA` expects. */
export function defineScript(text: string): RedisScript {
  return {
    text,
    // eslint-disable-next-line sonarjs/hashing -- SHA-1 is how EVALSHA names a script, not a security hash.
    sha: createHash('sha1').update(text).digest('hex'),
  };
}

/** Tells whether Redis refused `EVALSHA` because it does not hold the script. */
function isNoScript(error: unknown): boolean {
  return error instanceof Error
    && error.message.startsWith('NOSCRIPT');
}

/**
 * Runs `script` on one key, by its hash first and by its text when Redis does not hold it.
 *
 * @remarks
 * One round trip while the script is cached; after a restart, a failover or a `SCRIPT FLUSH`, one
 * more, with `EVAL`, which caches it again.
 *
 * @param redis - The client to run it on.
 * @param script - The Lua text and the SHA-1 it is cached under.
 * @param key - The only key the script touches, its `KEYS[1]`.
 * @param args - The script's `ARGV`.
 *
 * @returns Whatever the script returns.
 *
 * @throws Whatever `ioredis` throws when Redis fails or the script raises an error.
 */
export async function runScript(
  redis: Redis,
  script: RedisScript,
  key: string,
  args: readonly (number | string)[],
): Promise<unknown> {
  return redis.evalsha(
    script.sha,
    1,
    key,
    ...args,
  ).catch(async (error: unknown) => {
    if (!isNoScript(error)) {
      throw error;
    }

    return redis.eval(
      script.text,
      1,
      key,
      ...args,
    );
  });
}

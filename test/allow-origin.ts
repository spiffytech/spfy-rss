/**
 * Run a test body with exactly these fixture origins allowed for private
 * outbound fetches (`http://localhost:<port>` fixtures), restoring the previous
 * allowlist afterwards.
 */
export const withAllowedOrigins = async (
  origins: string,
  run: () => Promise<void>,
): Promise<void> => {
  const previous = process.env.READER_ALLOW_PRIVATE_ORIGINS
  if (origins === '') delete process.env.READER_ALLOW_PRIVATE_ORIGINS
  else process.env.READER_ALLOW_PRIVATE_ORIGINS = origins
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env.READER_ALLOW_PRIVATE_ORIGINS
    else process.env.READER_ALLOW_PRIVATE_ORIGINS = previous
  }
}

/** Replace the allowlist until the returned restore function is called. */
export const setAllowedOrigins = (origins: string): (() => void) => {
  const previous = process.env.READER_ALLOW_PRIVATE_ORIGINS
  if (origins === '') delete process.env.READER_ALLOW_PRIVATE_ORIGINS
  else process.env.READER_ALLOW_PRIVATE_ORIGINS = origins
  return () => {
    if (previous === undefined) delete process.env.READER_ALLOW_PRIVATE_ORIGINS
    else process.env.READER_ALLOW_PRIVATE_ORIGINS = previous
  }
}

/** Missing paths may be omitted from a batch; failed reads must still reject. */
export function isMissingFile(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotFoundError'
    || typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
    || error instanceof Error && /^ENOENT(?::|\b)/.test(error.message)
}

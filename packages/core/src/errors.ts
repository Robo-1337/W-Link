/** A readable message for any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error)
    return error.message || error.name
  if (typeof error === 'string')
    return error
  return 'Unknown error.'
}

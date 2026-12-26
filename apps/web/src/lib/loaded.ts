/**
 * What a query last answered, or `undefined` before its first answer. Read a query's data through
 * this: `query.data` itself throws after a first load that failed, and the throw takes the whole
 * screen, or every effect on the page, with it.
 *
 * Not `isSuccess`: a refetch that fails flips the status to `error` while keeping the data, so a
 * screen gated on success went blank, and dropped its banners and dialogs, on one failed poll.
 */
export function loadedData<T>(query: {
  readonly isPending: boolean
  readonly isLoadingError?: boolean
  readonly data: T | undefined
}): T | undefined {
  return query.isPending || query.isLoadingError ? undefined : query.data
}

import { QueryBoundary } from "../../components/QueryBoundary"
import { TableSkeleton } from "../../components/TableSkeleton"
import { formatTimestamp } from "../../lib/format"
import { useSession } from "../../lib/queries/session"
import styles from "./SessionSection.module.scss"

/** Who this tab is signed in as. Signed out is never a state here: the shell has left for /login. */
export function SessionSection() {
  const session = useSession()

  return (
    <section aria-labelledby="session-heading" class={styles.panel}>
      <h2 class={styles.heading} id="session-heading">
        Session
      </h2>
      <QueryBoundary
        errorTitle="The session could not be read"
        loading={<TableSkeleton label="Loading the session" rows={1} />}
        query={session}
      >
        {(view) => (
          <dl class={styles.facts}>
            <div class={styles.fact}>
              <dt class={styles.term}>Signed in as</dt>
              <dd class={styles.value}>{view().username}</dd>
            </div>
            <div class={styles.fact}>
              <dt class={styles.term}>Issued</dt>
              <dd class={styles.value}>{formatTimestamp(view().issuedAt)}</dd>
            </div>
            <div class={styles.fact}>
              <dt class={styles.term}>Expires</dt>
              <dd class={styles.value}>{formatTimestamp(view().expiresAt)}</dd>
            </div>
          </dl>
        )}
      </QueryBoundary>
      <p class={styles.note}>
        One admin, no user table. The session lives server-side; the CSRF token is held in memory by
        this tab only and never written to storage.
      </p>
    </section>
  )
}

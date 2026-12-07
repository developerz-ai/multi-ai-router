
import { PageHeader } from "../components/PageHeader"

export default function NotFoundRoute() {
  return (
    <>
      <PageHeader title="Not found" subtitle="No console surface is registered at this path." />
      <p>
        <a href="/">Back to the overview</a>
      </p>
    </>
  )
}

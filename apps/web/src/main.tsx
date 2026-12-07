import { QueryClientProvider } from "@tanstack/solid-query"
import { render } from "@solidjs/web"
import { appRouter as Router } from "./App"
import { ScreenErrorBoundary } from "./components/ScreenErrorBoundary"
import { queryClient } from "./lib/query"
import { installStaleBundleReload } from "./lib/stale-bundle"
import { installTheme } from "./lib/theme-dom"
import "./styles/global.scss"

const root = document.getElementById("root")

if (root === null) {
  throw new Error("#root is missing from index.html")
}

installStaleBundleReload()
installTheme(document.documentElement)

// The outer boundary catches what the shell's own cannot: the login screen and the shell chunk.
render(
  () => (
    <ScreenErrorBoundary>
      <Router>
        {(props) => (
          <QueryClientProvider client={queryClient}>{props.children}</QueryClientProvider>
        )}
      </Router>
    </ScreenErrorBoundary>
  ),
  root,
)

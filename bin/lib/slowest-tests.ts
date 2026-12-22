import { appendFileSync } from "node:fs"

/**
 * Prints the slowest test files of a `bin/test` run, from the timings bun recorded.
 *
 *   bun bin/lib/slowest-tests.ts <timings.json>
 *
 * The suite's floor is its slowest file: workers can share everything else out, never that. In CI
 * the same table goes to the job summary, so a file that starts dragging the gate is seen there and
 * not by someone timing the log a month later.
 */

const SHOWN = 10

export function slowest(
  files: Readonly<Record<string, number>>,
  count: number,
): [string, number][] {
  return Object.entries(files)
    .sort(([, a], [, b]) => b - a)
    .slice(0, count)
}

const seconds = (milliseconds: number): string => `${(milliseconds / 1000).toFixed(1)}s`

function filesOf(text: string): Record<string, number> {
  const value: unknown = JSON.parse(text)
  const files = (value as { files?: unknown } | null)?.files
  if (typeof files !== "object" || files === null) throw new Error("not a bun test timings file")
  return files as Record<string, number>
}

if (import.meta.main) {
  const path = process.argv[2]
  if (path === undefined || process.argv.length !== 3) {
    process.stderr.write("usage: slowest-tests.ts <timings.json>\n")
    process.exit(64)
  }
  const files = filesOf(await Bun.file(path).text())
  const total = Object.values(files).reduce((sum, milliseconds) => sum + milliseconds, 0)
  const top = slowest(files, SHOWN)

  process.stdout.write(
    `\nSlowest of ${Object.keys(files).length} test files (${seconds(total)} in all):\n`,
  )
  for (const [file, milliseconds] of top) {
    process.stdout.write(`  ${seconds(milliseconds).padStart(7)}  ${file}\n`)
  }
  const summary = process.env.GITHUB_STEP_SUMMARY
  if (summary !== undefined && summary !== "") {
    const rows = top.map(([file, milliseconds]) => `| ${seconds(milliseconds)} | \`${file}\` |`)
    appendFileSync(summary, `### Slowest test files\n\n| | |\n|--:|---|\n${rows.join("\n")}\n`)
  }
}

// The layout faults bin/shots can name without a person looking: the page scrolling sideways, text
// cut off with nothing to say so, and controls too small to press.
import type { Page } from "playwright"

/** WCAG 2.2 target size (minimum), CSS px. */
const MIN_TARGET = 24

export function findFaults(page: Page): Promise<string[]> {
  return page.evaluate((minTarget) => {
    const faults = new Set<string>()
    const name = (element: Element) => {
      const text = (element.getAttribute("aria-label") ?? element.textContent ?? "")
        .trim()
        .replace(/\s+/g, " ")
        .slice(0, 50)
      return `<${element.tagName.toLowerCase()}> "${text}"`
    }
    const root = document.documentElement
    if (root.scrollWidth > root.clientWidth)
      faults.add(`page scrolls sideways (${root.scrollWidth}px in ${root.clientWidth}px)`)

    for (const element of document.querySelectorAll<HTMLElement>("body *")) {
      if (element.closest("[inert], [aria-hidden='true'], svg") !== null) continue
      if (!element.checkVisibility({ visibilityProperty: true })) continue
      const box = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      // Screen-reader-only text is a deliberate 1px box.
      if (box.width <= 1 || box.height <= 1) continue

      const ownText = [...element.childNodes].some(
        (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
      )
      const clips = style.overflowX === "hidden" || style.overflowX === "clip"
      if (ownText && clips && element.scrollWidth > element.clientWidth + 1) {
        if (style.textOverflow !== "ellipsis") faults.add(`text is cut off: ${name(element)}`)
        else if (element.closest("[title]") === null)
          faults.add(`text is shortened with no title to read it in full: ${name(element)}`)
      }
      // A heat grid is one tab stop walked by arrow keys, its cells sized by the calendar.
      if (element.matches("[data-cell]")) continue
      if (element.matches("button, [role='button'], select, input, summary")) {
        // A checkbox or radio is pressed through its label.
        const target = element.closest("label")?.getBoundingClientRect() ?? box
        if (target.width < minTarget || target.height < minTarget)
          faults.add(
            `target is ${Math.round(target.width)}×${Math.round(target.height)}px: ${name(element)}`,
          )
      }
    }
    return [...faults]
  }, MIN_TARGET)
}

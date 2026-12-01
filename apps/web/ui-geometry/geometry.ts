// Geometry extraction (runs inside the page) and the assertion engine (runs in
// the gate process). Split at the process boundary on purpose: the page side is
// pure DOM measurement returning JSON, the Node side owns every rule, so a
// failing rule reads as a sentence about layout, not about selectors.
//
// Both measured surfaces are card grids. Per card the gate measures: the card's
// box, its name (h3) ink, the header pills, the whole cost block's ink (caption,
// sparkline, request count, figures) and, on accounts, the spend span's ink.
// Each card, cost block and card name is
// found by a `data-geometry` hook or a plain element (`article`, `header`, `h3`)
// rather than a compiled class; the two class selectors left — the cost *text*
// (`[class*="_spend_"]`, TrafficCell's local) and the Badge pill
// (`[class*="_badge_"]`) — rely on Vite keeping the SCSS-module local name
// verbatim inside the generated class. If any hook drifts, the zero-match rules
// turn it into a failed run instead of a silently green one — the reason #94
// cannot happen to *this* gate.
import type { Page } from "playwright"

/** Sub-pixel tolerance: getBoundingClientRect rounds, CSS lays out in fractions. */
export const EPS = 0.5

export interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface BadgeMeas {
  readonly text: string
  readonly box: Box
  readonly background: string
  /** Computed opacity of the badge itself — a faded pill would pass the alpha rule yet bleed. */
  readonly opacity: string
}

/**
 * One card. Every Box but `box` and the badge boxes is INK: the union of what
 * the element's contents paint, via a Range, so text overflowing a too-narrow
 * flex item still counts. An element box says where layout put the item; only
 * the ink says where the pixels landed, and #62 was pixels painting through the
 * credential pill while every box stayed put.
 */
export interface CardMeas {
  readonly box: Box
  /** The card's name (its `h3`), or null when the card has none. */
  readonly name: Box | null
  readonly costBlock: Box | null
  readonly costText: Box | null
  /** What the cost block actually printed — proves the stress figures rendered, not $0.00. */
  readonly costBlockText: string | null
  /** The pills in the card's own header: the plan / credential badge, the key's state. */
  readonly badges: readonly BadgeMeas[]
}

/** The account detail sheet, measured once it is open. */
export interface DetailMeas {
  readonly sheet: Box | null
  readonly close: Box | null
  readonly spend: Box | null
  readonly notional: Box | null
  readonly badge: Box | null
}

export interface PageMeas {
  readonly cards: readonly CardMeas[]
  readonly detail?: DetailMeas | null
  /** The page's scroll width against its viewport: wider means a horizontal page scroll. */
  readonly scrollWidth: number
  readonly viewportWidth: number
  readonly viewportHeight: number
}

export interface MeasureArgs {
  readonly cardSelector: string
  /** The cost block this surface owns, searched inside each card. */
  readonly blockSelector: string
  /** The cost text, searched inside the block; null when the block is the text. */
  readonly textSelector: string | null
}

/** Serialized into the page by Playwright — no closures over gate-process state. */
function measureCards(args: MeasureArgs): PageMeas {
  const box = (el: Element): Box => {
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  }
  // Painted extent of an element's contents (text overflow included). An element
  // that paints nothing has a 0x0 range; fall back to its box so a collapsed
  // match still reads as a measurement rather than a phantom corner at 0,0.
  const ink = (el: Element): Box => {
    const range = document.createRange()
    range.selectNodeContents(el)
    const r = range.getBoundingClientRect()
    return r.width === 0 && r.height === 0
      ? box(el)
      : { x: r.x, y: r.y, width: r.width, height: r.height }
  }
  const badge = (el: Element): BadgeMeas => ({
    text: (el.textContent ?? "").trim(),
    box: box(el),
    background: getComputedStyle(el).backgroundColor,
    opacity: getComputedStyle(el).opacity,
  })

  const sheetEl = document.querySelector('[data-account-detail] [role="dialog"]')
  const detail: DetailMeas | null =
    sheetEl === null
      ? null
      : {
          sheet: box(sheetEl),
          close:
            sheetEl.querySelector('[aria-label="Close account details"]') === null
              ? null
              : box(sheetEl.querySelector('[aria-label="Close account details"]') as Element),
          spend:
            sheetEl.querySelector('[data-geometry="detail-metered"]') === null
              ? null
              : ink(sheetEl.querySelector('[data-geometry="detail-metered"]') as Element),
          notional:
            sheetEl.querySelector('[data-geometry="detail-notional"]') === null
              ? null
              : ink(sheetEl.querySelector('[data-geometry="detail-notional"]') as Element),
          badge:
            sheetEl.querySelector('[data-geometry="detail-plan-badge"]') === null
              ? null
              : box(sheetEl.querySelector('[data-geometry="detail-plan-badge"]') as Element),
        }

  return {
    detail,
    cards: [...document.querySelectorAll(args.cardSelector)].map((card) => {
      const name = card.querySelector("h3")
      const block = card.querySelector(args.blockSelector)
      const text =
        block === null || args.textSelector === null ? null : block.querySelector(args.textSelector)
      return {
        box: box(card),
        name: name === null ? null : ink(name),
        costBlock: block === null ? null : ink(block),
        costText: text === null ? null : ink(text),
        costBlockText: block === null ? null : (block.textContent ?? "").trim(),
        badges: [...card.querySelectorAll('header [class*="_badge_"]')].map(badge),
      }
    }),
    scrollWidth: document.documentElement.scrollWidth,
    viewportWidth: document.documentElement.clientWidth,
    viewportHeight: document.documentElement.clientHeight,
  }
}

/** Measure one rendered page of cards. */
export async function measure(page: Page, args: MeasureArgs): Promise<PageMeas> {
  return (await page.evaluate(measureCards, args)) as PageMeas
}

/**
 * Prove the pinned DejaVu families are really installed. `document.fonts.check`
 * answers true for a family that does not exist, so it proves nothing; instead a
 * probe string is set in the family with two different generic fallbacks. If the
 * family resolved, both render in it and the widths match; if it did not, they
 * fall to different faces (serif vs sans-serif / monospace) and the widths split.
 */
export async function pinnedFontsInstalled(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const width = (family: string, generic: string): number => {
      const span = document.createElement("span")
      span.textContent = "mmmmmmmmmmlliWWW0123456789 $1,234.56"
      span.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font-size:32px;font-family:"${family}",${generic}`
      document.body.appendChild(span)
      const w = span.getBoundingClientRect().width
      span.remove()
      return w
    }
    return (
      width("DejaVu Sans", "serif") === width("DejaVu Sans", "monospace") &&
      width("DejaVu Sans Mono", "serif") === width("DejaVu Sans Mono", "sans-serif")
    )
  })
}

// ------------------------------------------------------------------ assertions

export interface Finding {
  readonly ok: boolean
  readonly detail: string
}

/** Collects findings; a run fails if any is not ok. */
export class Checker {
  private readonly items: Finding[] = []

  check(ok: boolean, detail: string): void {
    this.items.push({ ok, detail })
  }

  get failures(): readonly string[] {
    return this.items.filter((f) => !f.ok).map((f) => f.detail)
  }

  get passed(): number {
    return this.items.filter((f) => f.ok).length
  }
}

const right = (b: Box): number => b.x + b.width
const bottom = (b: Box): number => b.y + b.height

/** b inside outer on all four sides, within EPS. */
export function contained(inner: Box, outer: Box): boolean {
  return (
    inner.x >= outer.x - EPS &&
    inner.y >= outer.y - EPS &&
    right(inner) <= right(outer) + EPS &&
    bottom(inner) <= bottom(outer) + EPS
  )
}

/** Overlap beyond EPS on both axes. */
export function intersects(a: Box, b: Box): boolean {
  const overlapX = Math.min(right(a), right(b)) - Math.max(a.x, b.x)
  const overlapY = Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y)
  return overlapX > EPS && overlapY > EPS
}

/** How far inside `inner` sits within `outer` — the number the report prints. */
export function clearance(inner: Box, outer: Box): number {
  return Math.min(
    inner.x - outer.x,
    inner.y - outer.y,
    right(outer) - right(inner),
    bottom(outer) - bottom(inner),
  )
}

/** Gap between two boxes; negative when they already overlap. */
export function gap(a: Box, b: Box): number {
  const dx = Math.max(a.x - right(b), b.x - right(a))
  const dy = Math.max(a.y - bottom(b), b.y - bottom(a))
  return Math.max(dx, dy)
}

/** `rgb(r, g, b)` or `rgba(r, g, b, a)` → alpha, defaulting to fully opaque. */
export function backgroundAlpha(color: string): number {
  const m = /rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*(?:,\s*([\d.]+)\s*)?\)/.exec(color)
  if (m === null) return Number.NaN
  return m[1] === undefined ? 1 : Number.parseFloat(m[1])
}

/** Read actual primary and muted text contrast in both themes, without changing the pinned theme. */
export function measureDetailContrast(page: Page) {
  return page.evaluate(() => {
    const root = document.documentElement
    const original = root.getAttribute("data-theme")
    const luminance = (color: string): number => {
      const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color)
      if (rgb === null) return Number.NaN
      const linear = (i: number) => {
        const value = Number(rgb[i]) / 255
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * linear(1) + 0.7152 * linear(2) + 0.0722 * linear(3)
    }
    try {
      const sheet = document.querySelector('[data-account-detail] [role="dialog"]')
      return ["dark", "light"].flatMap((theme) => {
        root.setAttribute("data-theme", theme)
        return [
          "h2",
          "[data-status-sentence]",
          '[data-geometry="detail-metered"]',
          '[data-geometry="detail-notional"]',
        ].map((selector) => {
          const text = sheet?.querySelector(selector)
          const fg = text ? luminance(getComputedStyle(text).color) : Number.NaN
          let bg = Number.NaN
          for (let node = text; node != null; node = node.parentElement) {
            const color = getComputedStyle(node).backgroundColor
            if (color !== "rgba(0, 0, 0, 0)") {
              bg = luminance(color)
              break
            }
            if (node === sheet) break
          }
          return { theme, selector, ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) }
        })
      })
    } finally {
      if (original === null) root.removeAttribute("data-theme")
      else root.setAttribute("data-theme", original)
    }
  })
}

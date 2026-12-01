import { beforeEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * The palette's own claim, computed: text clears 4.5:1 on every surface *and* on the tints the
 * console composes at runtime (a danger banner, a selected segment), and a control's edge clears
 * the 3:1 WCAG asks of anything you have to find to use. Read from the stylesheet, so a token
 * changed by eye fails here.
 */

type Rgb = readonly [number, number, number]

const SOURCE = readFileSync(join(import.meta.dir, "../../src/styles/_tokens.scss"), "utf8")

function scheme(name: "dark" | "light") {
  const body = SOURCE.split(`@mixin ${name}-tokens {`)[1]?.split("\n}")[0] ?? ""
  const tokens = new Map([...body.matchAll(/--([\w-]+): ([^;]+);/g)].map((m) => [m[1], m[2]]))
  const hex = (token: string): Rgb => {
    const value = tokens.get(token) ?? ""
    if (!/^#[0-9a-f]{6}$/.test(value)) throw new Error(`--${token} is not a hex colour: ${value}`)
    return [1, 3, 5].map((at) => Number.parseInt(value.slice(at, at + 2), 16)) as unknown as Rgb
  }
  /** A tint token: one colour at an alpha, composed over whatever surface it lands on. */
  const tint = (token: string): { readonly color: Rgb; readonly alpha: number } => {
    const match = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/.exec(tokens.get(token) ?? "")
    if (match === null) throw new Error(`--${token} is not an rgb() with alpha`)
    const [r, g, b, alpha] = match.slice(1).map(Number) as [number, number, number, number]
    return { color: [r, g, b] as Rgb, alpha }
  }
  return { hex, tint, soft: tint("accent-soft") }
}

const mix = (top: Rgb, under: Rgb, alpha: number): Rgb =>
  top.map((channel, at) => channel * alpha + (under[at] ?? 0) * (1 - alpha)) as unknown as Rgb

function luminance(color: Rgb): number {
  const [r, g, b] = color.map((channel) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }) as unknown as Rgb
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function ratio(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (light + 0.05) / (dark + 0.05)
}

test("a button's resting edge is the one that clears 3:1", () => {
  const button = readFileSync(
    join(import.meta.dir, "../../src/components/Button.module.scss"),
    "utf8",
  )
  const neutral = /\n\.neutral \{([^}]*)\}/.exec(button)?.[1] ?? ""
  expect(neutral).toContain("background: var(--surface-raised)")
  expect(neutral).toContain("border-color: var(--border-strong)")
})

const SURFACES = ["surface", "surface-raised", "surface-overlay", "surface-sunken"] as const
const TEXT = ["text", "text-muted", "text-subtle", "accent", "ok", "warn", "danger"] as const

for (const name of ["dark", "light"] as const) {
  const { hex, tint, soft } = scheme(name)
  // One list per scheme, emptied as each test starts, so a test reports only its own misses.
  const failures: string[] = []
  const check = (what: string, value: number, floor: number) => {
    if (value < floor) failures.push(`${what} ${value.toFixed(2)} < ${floor}`)
  }
  beforeEach(() => {
    failures.length = 0
  })

  test(`${name}: every text token clears 4.5:1 on every surface and tint it sits on`, () => {
    for (const surface of SURFACES) {
      for (const token of TEXT)
        check(`${token} on ${surface}`, ratio(hex(token), hex(surface)), 4.5)
      check(
        `accent on accent-soft over ${surface}`,
        ratio(hex("accent"), mix(soft.color, hex(surface), soft.alpha)),
        4.5,
      )
    }
    // Banners and refusals: the tone at 10 % over the surface, carrying its own title, body text
    // and a link.
    for (const tone of ["danger", "warn"] as const) {
      for (const surface of ["surface-raised", "surface-overlay"] as const) {
        const tint = mix(hex(tone), hex(surface), 0.1)
        for (const token of ["text", "text-muted", "accent", tone] as const) {
          check(`${token} on ${tone} tint over ${surface}`, ratio(hex(token), tint), 4.5)
        }
      }
    }
    for (const fill of ["accent", "danger"] as const) {
      check(`accent-contrast on ${fill}`, ratio(hex("accent-contrast"), hex(fill)), 4.5)
    }
    expect(failures).toEqual([])
  })

  test(`${name}: a status wash keeps its tone and the body text readable on a card`, () => {
    // The redesign's card hero: the status tone at a low alpha over the card or the page, carrying
    // the status pill, the big countdown in the tone itself, and body text.
    for (const tone of ["ok", "warn", "danger"] as const) {
      const wash = tint(`${tone}-soft`)
      expect(wash.color).toEqual(hex(tone))
      for (const surface of ["surface", "surface-raised", "surface-overlay"] as const) {
        const under = mix(wash.color, hex(surface), wash.alpha)
        for (const token of ["text", "text-muted", tone] as const) {
          check(`${token} on ${tone}-soft over ${surface}`, ratio(hex(token), under), 4.5)
        }
      }
    }
    expect(failures).toEqual([])
  })

  test(`${name}: a selected line keeps its text readable`, () => {
    const selected = tint("surface-selected")
    expect(selected.color).toEqual(hex("accent"))
    for (const surface of ["surface", "surface-raised", "surface-overlay"] as const) {
      const under = mix(selected.color, hex(surface), selected.alpha)
      for (const token of ["text", "text-muted", "warn", "danger"] as const) {
        check(`${token} on surface-selected over ${surface}`, ratio(hex(token), under), 4.5)
      }
    }
    expect(failures).toEqual([])
  })

  test(`${name}: a timeline bar's label reads on the track, the fresh stretch and the focus strip`, () => {
    // Bar labels ("5h 71%", "back 10:47") sit on the empty lane, on the faint green after a
    // reset, and inside the zoomed next-12-hours strip; each keeps the text tokens at AA.
    const track = hex("lane-track")
    const fresh = tint("fresh")
    const focus = tint("focus-strip")
    expect(fresh.color).toEqual(hex("ok"))
    expect(focus.color).toEqual(hex("accent"))
    const grounds = {
      "lane-track": track,
      "fresh over lane-track": mix(fresh.color, track, fresh.alpha),
      "focus-strip over lane-track": mix(focus.color, track, focus.alpha),
    }
    for (const [ground, under] of Object.entries(grounds)) {
      for (const token of TEXT) check(`${token} on ${ground}`, ratio(hex(token), under), 4.5)
    }
    expect(failures).toEqual([])
  })

  test(`${name}: a heatmap's first busy day is findable on its card and every step reads apart`, () => {
    // No text sits on a cell (its label is the tooltip and the accessible name), so the bar is
    // WCAG 1.4.11's 3:1 for a graphic: a day with any traffic against the card it sits on. Step 0
    // is the quiet day, deliberately near the card. Each step then reads apart from the one below,
    // darker-to-lighter in dark and the reverse in light, so the scale reads without hue.
    const card = hex("surface-raised")
    for (const ramp of [
      ["heat-0", "heat-1", "heat-2", "heat-3", "heat-4"],
      ["heat-0", "eheat-1", "eheat-2", "eheat-3", "eheat-4"],
    ] as const) {
      check(`${ramp[1]} on surface-raised`, ratio(hex(ramp[1]), card), 3)
      for (let step = 1; step < ramp.length; step++) {
        const [below, above] = [ramp[step - 1] ?? "", ramp[step] ?? ""]
        check(`${above} against ${below}`, ratio(hex(above), hex(below)), 1.2)
        check(
          `${above} further from surface-raised than ${below}`,
          ratio(hex(above), card) - ratio(hex(below), card),
          Number.EPSILON,
        )
      }
    }
    expect(failures).toEqual([])
  })

  test(`${name}: text on a solid status fill clears 4.5:1`, () => {
    for (const fill of ["ok", "warn", "danger"] as const) {
      check(`on-solid on ${fill}`, ratio(hex("on-solid"), hex(fill)), 4.5)
    }
    expect(failures).toEqual([])
  })

  test(`${name}: the hairline is a colour, quieter than the border`, () => {
    expect(luminance(hex("hairline"))).not.toBe(luminance(hex("border")))
    expect(ratio(hex("hairline"), hex("surface"))).toBeLessThan(
      ratio(hex("border"), hex("surface")),
    )
  })

  test(`${name}: a control's edge and the focus ring clear 3:1`, () => {
    const edges: string[] = []
    for (const surface of SURFACES) {
      for (const token of ["border-strong", "accent"]) {
        const value = ratio(hex(token), hex(surface))
        if (value < 3) edges.push(`${token} on ${surface} ${value.toFixed(2)}`)
      }
    }
    expect(edges).toEqual([])
  })

  test(`${name}: the help popover keeps its muted explanation and edge readable`, () => {
    // The page-header HelpTip floats over the page and over cards; its body uses text-muted on
    // surface-overlay and its edge uses border-strong, the same composition as an overflow menu.
    const popover = readFileSync(
      join(import.meta.dir, "../../src/components/HelpTip.module.scss"),
      "utf8",
    )
    expect(popover).toContain("background: var(--surface-overlay)")
    expect(popover).toContain("color: var(--text-muted)")
    expect(popover).toContain("border: 1px solid var(--border-strong)")
    check("text-muted on surface-overlay", ratio(hex("text-muted"), hex("surface-overlay")), 4.5)
    check(
      "border-strong on surface-overlay",
      ratio(hex("border-strong"), hex("surface-overlay")),
      3,
    )
    expect(failures).toEqual([])
  })

  test(`${name}: the soft accent is the accent`, () => {
    expect(soft.color).toEqual(hex("accent"))
  })
}

import { createEffect, createSignal } from "solid-js"
import { nextTheme, type ThemePreference, themeLabel } from "../lib/theme"
import { applyTheme, loadTheme, storeTheme } from "../lib/theme-dom"
import { Icon, type IconName } from "./Icon"
import styles from "./ThemeToggle.module.scss"

/**
 * Cycles system → dark → light. The preference is the only state; the document
 * attribute is derived from it.
 */
export function ThemeToggle() {
  const [preference, setPreference] = createSignal<ThemePreference>(loadTheme())

  // The sanctioned use of `createEffect`: syncing reactive state to something
  // outside the reactive graph — here, the attribute on <html> that the token
  // cascade in `tokens.scss` reads. It is not for deriving state; anything
  // derived is a `createMemo`.
  createEffect(
    () => preference(),
    (theme) => applyTheme(theme, document.documentElement),
  )

  // Read inside an event handler rather than a tracking scope: the current
  // value is exactly what is wanted here.
  const cycle = () => {
    const next = nextTheme(preference())
    setPreference(next)
    storeTheme(next)
  }

  // An icon for the current preference; the name says what it is and what a press does.
  return (
    <button
      aria-label={`${themeLabel(preference())}. Switch to ${themeLabel(nextTheme(preference())).toLowerCase()}`}
      class={styles.button}
      onClick={cycle}
      title={themeLabel(preference())}
      type="button"
    >
      <Icon name={THEME_ICON[preference()]} />
    </button>
  )
}

const THEME_ICON: Readonly<Record<ThemePreference, IconName>> = {
  system: "themeSystem",
  dark: "themeDark",
  light: "themeLight",
}

import { useNavigate } from "@solidjs/router"
import { createSignal, untrack } from "solid-js"
import { Button } from "../../components/Button"
import { TextField } from "../../components/Field"
import { readConnectCode } from "../../lib/connect-code"
import { CONNECT_PATH } from "../../lib/routes"
import styles from "./ConnectCodeForm.module.scss"

export interface ConnectCodeFormProps {
  /** What a link carried that is no code: shown to be corrected, with the reason. */
  readonly misread?: string
  /** The code the router has just refused. Entering it again gets an answer, not silence. */
  readonly refused?: string
}

const NOT_A_CODE =
  "This is not a code from the router. A code is 8 letters, with no vowels and no digits."
const REFUSED = "This is the code that does not work any more. Start again to get a new one."

/** One field for the code. It opens `/connect?code=…`, the same page a terminal's link opens. */
export function ConnectCodeForm(props: ConnectCodeFormProps) {
  const navigate = useNavigate()
  const misread = untrack(() => props.misread ?? "")
  const [typed, setTyped] = createSignal(misread)
  const [error, setError] = createSignal<string | null>(misread === "" ? null : NOT_A_CODE)

  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    const code = readConnectCode(typed())
    if (code === null) setError(NOT_A_CODE)
    else if (code === props.refused) setError(REFUSED)
    else navigate(`${CONNECT_PATH}?code=${code}`)
  }

  return (
    <form class={styles.form} onSubmit={submit}>
      <TextField
        autocapitalize="characters"
        autocomplete="off"
        class={styles.code}
        error={error()}
        hint="8 letters, like WDJB-MJHT. Small letters work too, and so does leaving out the dash."
        label="Code"
        name="code"
        onInput={(event) => {
          setTyped(event.currentTarget.value)
          setError(null)
        }}
        required
        spellcheck={false}
        value={typed()}
      />
      <Button tone="primary" type="submit">
        Continue
      </Button>
    </form>
  )
}

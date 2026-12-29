/**
 * The MiniMax models that run only with thinking on: every one but those known to take it off.
 *
 * MiniMax-M4, M3.1-Flash and their suffixed ids answer `thinking: {type: "disabled"}` with `400`
 * (2013), `model "<id>" requires adaptive thinking; thinking.type="disabled" (including
 * reasoning.effort=none) is not allowed`. The exceptions are named, not the rule, because a new
 * model is what this list has missed: M3.1-Flash (prod 2026-11-05, 61 `400`s) and then M4, which
 * was not in a pattern that named M3.1-Flash alone (prod 2026-12-29, 1,572 refused calls in nine
 * hours, a forced tool on every one). MiniMax-M3 takes `disabled` (measured 2026-10-15); M1 and
 * M2.x came before it and keep the treatment they had.
 *
 * Any case, with or without a suffix: with no alias the client's spelling is what goes upstream
 * (`routing/model.ts`). Blast radius: a model matched here keeps thinking on beside a forced tool,
 * at the lowest effort where the client stated it off, and an answer in prose is still turned into
 * the call (`dataplane/forced-tool-coercion.ts`). One missed is refused on every forced tool.
 */
export const MINIMAX_THINKING_REQUIRED = /^MiniMax-M(?!(?:1|2(?:\.\d+)?|3)(?:-|$))\d/i

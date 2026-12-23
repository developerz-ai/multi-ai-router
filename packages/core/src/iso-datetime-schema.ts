import { z } from "zod"

/** The API's half of `iso-datetime.ts`: the usage read's window schema gates `from`/`to` on it. */
export const isoDatetimeSchema = z.iso.datetime()

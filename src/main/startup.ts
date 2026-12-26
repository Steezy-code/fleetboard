// Imported first by index.ts, and imported for this alone: what must be so before any other module of the
// app has run, since a module may start a program as it loads.
import { guardLookup } from './platform'

guardLookup()

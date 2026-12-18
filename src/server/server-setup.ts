/**
 * Runs before the rest of the Solid server graph loads on every server surface
 * (dev, build, preview), so error reporting is configured before any handler
 * can fail.
 */
import { configureErrorReporting, installServerErrorReporting } from './observability'

configureErrorReporting()
installServerErrorReporting()

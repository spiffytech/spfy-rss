/**
 * Browser error reporting, installed before the app hydrates.
 *
 * The server puts the project's public ingestion key in the document only when
 * it is configured, so local runs and keyless builds stay silent. Development
 * builds keep the library's default behavior of not reporting from dev/test.
 */
import Honeybadger from '@honeybadger-io/js'
import { configureClientErrors } from 'solid-js'

import { REVISION } from './shared/build'
import { configureClientDiagnostics, getDiagnosticContext } from './lib/diagnostics'
import { shouldReportClientError } from './lib/read-failure'

const apiKey = document.querySelector<HTMLMetaElement>('meta[name="honeybadger-api-key"]')?.content

if (apiKey) {
  Honeybadger.configure({
    apiKey,
    environment: import.meta.env.PROD ? 'production' : 'development',
    revision: REVISION,
    insights: { enabled: true },
    events: { dispatchIntervalSeconds: 2 },
  })
  configureClientDiagnostics()
  configureClientErrors({
    onError(error, context) {
      if (!shouldReportClientError(error)) return
      const err = error instanceof Error ? error : new Error(String(error))
      Honeybadger.notify(err, {
        context: {
          ...getDiagnosticContext(),
          ...(context.ownerPath ? { ownerPath: context.ownerPath } : {}),
        },
      })
    },
  })
}

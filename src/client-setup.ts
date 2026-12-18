/**
 * Browser error reporting, installed before the app hydrates.
 *
 * The server puts the project's public ingestion key in the document only when
 * it is configured, so local runs and keyless builds stay silent. Development
 * builds keep the library's default behavior of not reporting from dev/test.
 */
import Honeybadger from '@honeybadger-io/js'

import { BUILD_ID } from './shared/build'

const apiKey = document.querySelector<HTMLMetaElement>('meta[name="honeybadger-api-key"]')
  ?.content

if (apiKey) {
  Honeybadger.configure({
    apiKey,
    environment: import.meta.env.PROD ? 'production' : 'development',
    revision: BUILD_ID,
  })
}

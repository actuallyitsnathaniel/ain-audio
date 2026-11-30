import {createClient} from '@sanity/client'
import {apiVersion, assertSanityEnv, dataset, projectId} from './env'

assertSanityEnv()

const isDev = import.meta.env.DEV

export const client = createClient({
  projectId,
  dataset,
  apiVersion,
  // Skip the API CDN in local/dev so schema/content renames show up immediately.
  useCdn: !isDev,
})

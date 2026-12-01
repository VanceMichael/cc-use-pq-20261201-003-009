import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import type { AddressInfo } from 'node:net'
import { BusinessError, quantity, requireCondition } from './domain.js'
import { Agenda, type Site } from './planning/agenda.js'
import { Ledger } from './storage/ledger.js'
import { VenueState } from './service-state.js'
import { CommandRouter } from './transport/commands.js'
import { OperatorDirectory, serviceHttp } from './transport/http.js'
import { type Credential, siteConfig, operatorConfig } from './transport/input.js'

export interface StartOptions {
  site: Site
  credentials: Credential[]
  database: string
  host: string
  port: number
  currentMinute?: () => number
  onError?: (error: unknown) => void
}

export async function startService(options: StartOptions) {
  const agenda = new Agenda(options.site)
  const directory = new OperatorDirectory(options.credentials)
  const ledger = new Ledger(options.database, agenda.site)
  const server = serviceHttp(new CommandRouter(new VenueState(agenda, ledger)), directory,
    options.currentMinute, options.onError)
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.port, options.host, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
  } catch (error) {
    ledger.close()
    throw error
  }
  const address = server.address() as AddressInfo
  let stopping: Promise<void> | undefined
  function stop() {
    stopping ??= new Promise<void>((resolve, reject) => {
      server.close(err => {
        try {
          ledger.close()
          if (err) reject(err)
          else resolve()
        } catch (error) {
          reject(error)
        }
      })
    })
    return stopping
  }
  return { port: address.port, stop }
}

async function readJson(path: string, description: string) {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch {
    throw new BusinessError('INVALID_CONFIG', 'Cannot read ' + description + ' as JSON')
  }
}

async function main(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  const [siteFile, database] = args
  requireCondition(args.length === 2 && siteFile && database, 'USAGE', 'Usage: npm start -- SITE_JSON DATABASE_FILE')
  const operatorFile = env.VENUE_OPERATORS_FILE
  requireCondition(operatorFile, 'INVALID_CONFIG', 'VENUE_OPERATORS_FILE must point to the private operator configuration')
  const port = quantity(Number(env.PORT ?? 8080), 'port', 1, 65535)
  const loaded = await startService({
    site: siteConfig(await readJson(siteFile, 'site')),
    credentials: operatorConfig(await readJson(operatorFile, 'operators')),
    database, host: env.HOST ?? '127.0.0.1', port,
  })
  console.log('Venue service listening on port ' + loaded.port)
  const shutdown = () => {
    loaded.stop().catch(error => {
      console.error(error instanceof Error ? error.message : 'shutdown failed')
      process.exitCode = 1
    })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).catch(error => {
    console.error(error instanceof Error ? error.message : 'Startup failed')
    process.exitCode = 1
  })
}


import { shutDown, type ShutdownSteps } from '../../server/shutdown.js'

export async function shutdownOutcome(
  steps: Partial<ShutdownSteps> & Pick<ShutdownSteps, 'flush'>,
  restart = false,
): Promise<number> {
  const exited = Promise.withResolvers<number>()
  const alive = setInterval(() => undefined, 1_000)
  try {
    shutDown({ close: done => done(), exit: code => exited.resolve(code), ...steps }, restart)
    return await exited.promise
  } finally {
    clearInterval(alive)
  }
}

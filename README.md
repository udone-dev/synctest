# synctest

Deterministic virtual time and bubble coordination for browser code, modeled on Go's `testing/synctest`.

## Exports

- `synctest` (`./src/bubble.ts`): `run`, `Bubble`, `SynctestError`, `DeadlockError`, `BubbleClosedError`
- `synctest/clock` (`./src/clock.ts`): `VirtualClock`, `installGlobalClock`
- `synctest/worker` (`./src/worker.ts`): `trackEndpoint`, `trackChannel`, `createTrackedWorker`, `exposeWorker`, `WorkerRpcError`
- `synctest/audio` (`./src/audio.ts`): `AudioStepper`, `createAudioStepper`

## Usage with udone

This package is published by git tag (Go-style, no `version` field in `package.json`).

```json
{
  "dependencies": {
    "synctest": "github:udone-dev/synctest#semver:^0.1.0"
  }
}
```

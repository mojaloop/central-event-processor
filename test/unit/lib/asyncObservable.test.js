'use strict'

const test = require('tapes')(require('tape'))
const Sinon = require('sinon')
const Rx = require('rxjs')
const { mergeMap, catchError } = require('rxjs/operators')
const Logger = require('@mojaloop/central-services-logger')
const { asyncObservable } = require('#src/lib/asyncObservable')

const settle = () => new Promise(resolve => setTimeout(resolve, 10))

// Records the unhandled rejections and uncaught exceptions raised while a test runs; under
// startingProcess each one stops the service
const watchProcessErrors = () => {
  const errors = []
  const listener = err => errors.push(err)
  process.on('unhandledRejection', listener)
  process.on('uncaughtException', listener)
  return {
    errors,
    stop: () => {
      process.removeListener('unhandledRejection', listener)
      process.removeListener('uncaughtException', listener)
    }
  }
}

test('asyncObservable', asyncObservableTest => {
  let sandbox
  let watcher

  asyncObservableTest.beforeEach(t => {
    sandbox = Sinon.createSandbox()
    watcher = watchProcessErrors()
    t.end()
  })

  asyncObservableTest.afterEach(t => {
    watcher.stop()
    sandbox.restore()
    t.end()
  })

  asyncObservableTest.test('emits and completes after async work without an unsubscription error', async test => {
    const values = []
    let completed = false

    asyncObservable('test', async observer => {
      await Promise.resolve()
      observer.next(1)
      observer.complete()
    }).subscribe({ next: value => values.push(value), complete: () => { completed = true } })
    await settle()

    test.deepEqual(values, [1], 'emits the value')
    test.ok(completed, 'completes')
    test.deepEqual(watcher.errors, [], 'raises no process error')
    test.end()
  })

  asyncObservableTest.test('completes synchronously inside a pipeline without throwing', async test => {
    let completed = false

    Rx.of(1).pipe(mergeMap(() => asyncObservable('test', async observer => observer.complete())))
      .subscribe({ complete: () => { completed = true } })
    await settle()

    test.ok(completed, 'completes')
    test.deepEqual(watcher.errors, [], 'raises no process error')
    test.end()
  })

  asyncObservableTest.test('sends an error the producer reports to the pipeline', async test => {
    const error = new Error('ledger down')
    let caught

    Rx.of(1).pipe(
      mergeMap(() => asyncObservable('test', async observer => {
        await Promise.resolve()
        observer.error(error)
      })),
      catchError(err => {
        caught = err
        return Rx.EMPTY
      })
    ).subscribe()
    await settle()

    test.equal(caught, error, 'catchError receives the error')
    test.deepEqual(watcher.errors, [], 'raises no process error')
    test.end()
  })

  asyncObservableTest.test('logs a producer that rejects and sends the error to the subscriber', async test => {
    const logError = sandbox.stub(Logger, 'error')
    const error = new Error('Cannot read properties of null')
    let received

    asyncObservable('ndcBreachObservable', async () => {
      throw error
    }).subscribe({ error: err => { received = err } })
    await settle()

    test.equal(received, error, 'the subscriber receives the error')
    Sinon.assert.calledOnceWithExactly(logError, 'ndcBreachObservable failed', error)
    test.pass('logs it with the observable name')
    test.deepEqual(watcher.errors, [], 'raises no process error')
    test.end()
  })

  asyncObservableTest.test('can be unsubscribed while its producer is still running', async test => {
    const subscription = asyncObservable('test', async observer => {
      await Promise.resolve()
      observer.next(1)
    }).subscribe(() => {})
    await settle()

    test.doesNotThrow(() => subscription.unsubscribe(), 'unsubscribe does not throw')
    await settle()
    test.deepEqual(watcher.errors, [], 'raises no process error')
    test.end()
  })

  asyncObservableTest.end()
})

'use strict'

const Test = require('tapes')(require('tape'))
const Sinon = require('sinon')
const Proxyquire = require('proxyquire')
const EventEmitter = require('node:events')
const Rx = require('rxjs')

const message = (action, payload = {}) => ({ value: { metadata: { event: { action } }, content: { payload } } })
const commitMessage = message('commit')
const flushPromises = () => new Promise(resolve => setImmediate(resolve))
const Logger = require('@mojaloop/central-services-logger')

// Records the unhandled rejections raised while a test runs; under startingProcess each one stops the service
const watchUnhandledRejections = () => {
  const reasons = []
  const listener = reason => reasons.push(reason)
  process.on('unhandledRejection', listener)
  return { reasons, stop: () => process.removeListener('unhandledRejection', listener) }
}

Test('setup', setupTest => {
  let sandbox
  let Database
  let Consumer
  let Producer
  let Health
  let Observables
  let Utility
  let server
  let kafkaConsumer
  let Setup

  setupTest.beforeEach(t => {
    sandbox = Sinon.createSandbox()
    kafkaConsumer = new EventEmitter()
    kafkaConsumer.commitMessageSync = sandbox.stub()
    server = { stop: sandbox.stub().resolves() }
    Database = { db: sandbox.stub().resolves(), disconnect: sandbox.stub().resolves() }
    Consumer = {
      registerNotificationHandler: sandbox.stub().resolves(true),
      getConsumer: sandbox.stub().returns(kafkaConsumer),
      isConsumerAutoCommitEnabled: sandbox.stub().returns(true),
      disconnectAll: sandbox.stub().resolves()
    }
    Producer = { disconnectAll: sandbox.stub().resolves() }
    Health = {
      createHealthCheckServer: sandbox.stub().resolves(server),
      defaultHealthHandler: sandbox.stub().returns(() => {})
    }
    Observables = {
      CentralLedgerAPI: {
        getDfspNotificationEndpointsObservable: sandbox.stub().returns(Rx.EMPTY),
        getDfspNotificationEndpointsForLimitObservable: sandbox.stub().returns(Rx.EMPTY),
        getParticipantEndpointsFromResponseObservable: sandbox.stub().returns(Rx.EMPTY),
        getPositionsObservable: sandbox.stub().returns(Rx.EMPTY)
      },
      Rules: { ndcBreachObservable: sandbox.stub(), ndcAdjustmentObservable: sandbox.stub() },
      Store: { getLimitsPerNameObservable: sandbox.stub() },
      actionObservable: sandbox.stub(),
      '@noCallThru': true
    }
    Utility = { produceGeneralMessage: sandbox.stub().resolves(true) }
    Setup = Proxyquire('#src/setup', {
      './lib/utility': Utility,
      './lib/database': Database,
      './lib/kafka/consumer': Consumer,
      './lib/kafka/producer': Producer,
      './observables': Observables,
      '@mojaloop/central-services-health': Health
    })
    t.end()
  })

  setupTest.afterEach(t => {
    sandbox.restore()
    t.end()
  })

  setupTest.test('setup opens Mongo, the notification consumer and the health-check server, in that order', async test => {
    await Setup.setup()

    Sinon.assert.callOrder(Database.db, Consumer.registerNotificationHandler, Health.createHealthCheckServer)
    test.ok(Consumer.getConsumer.calledOnce, 'gets the notification consumer')
    test.equal(kafkaConsumer.listenerCount('message'), 3, 'subscribes three observables to the consumer')
    test.end()
  })

  setupTest.test('setup commits each message itself when auto commit is disabled', async test => {
    Consumer.isConsumerAutoCommitEnabled.returns(false)
    await Setup.setup()

    kafkaConsumer.emit('message', commitMessage)

    test.equal(kafkaConsumer.commitMessageSync.callCount, 3, 'each subscribed observable commits the message')
    test.ok(Observables.CentralLedgerAPI.getDfspNotificationEndpointsObservable.calledOnce, 'the commit pipeline handles the message')
    test.end()
  })

  setupTest.test('setup republishes a message whose action failed, in each pipeline', async test => {
    const passThrough = data => Rx.of(data)
    Object.keys(Observables.CentralLedgerAPI).forEach(name => Observables.CentralLedgerAPI[name].callsFake(passThrough))
    Observables.Rules.ndcBreachObservable.callsFake(passThrough)
    Observables.Rules.ndcAdjustmentObservable.callsFake(passThrough)
    Observables.Store.getLimitsPerNameObservable.callsFake(passThrough)
    Observables.actionObservable.callsFake(data => Rx.of({ actionResult: data.value.metadata.event.action === 'commit', message: data }))
    await Setup.setup()

    kafkaConsumer.emit('message', commitMessage)
    kafkaConsumer.emit('message', message('limit-adjustment', { limit: {} }))
    kafkaConsumer.emit('message', message('settlement-transfer-position-change'))
    await flushPromises()

    test.equal(Utility.produceGeneralMessage.callCount, 2, 'republishes the two messages whose action failed')
    test.end()
  })

  setupTest.test('setup logs a failed commit and keeps consuming', async test => {
    Consumer.isConsumerAutoCommitEnabled.returns(false)
    const commitError = new Error('Local: Erroneous state')
    kafkaConsumer.commitMessageSync.throws(commitError)
    const logError = sandbox.stub(Logger, 'error')
    const unhandled = watchUnhandledRejections()
    await Setup.setup()

    kafkaConsumer.emit('message', commitMessage)
    kafkaConsumer.emit('message', commitMessage)
    await flushPromises()
    await flushPromises()
    unhandled.stop()

    test.deepEqual(unhandled.reasons, [], 'no unhandled rejection escapes the listener')
    test.equal(kafkaConsumer.commitMessageSync.callCount, 6, 'tries to commit every message in every listener')
    test.ok(logError.calledWith('Central Event Processor: commit failed on topic-notification-event', commitError), 'logs the failed commit')
    test.equal(Observables.CentralLedgerAPI.getDfspNotificationEndpointsObservable.callCount, 2, 'keeps handling messages')
    test.end()
  })

  setupTest.test('setup logs a failed republish in each pipeline', async test => {
    const passThrough = data => Rx.of(data)
    Object.keys(Observables.CentralLedgerAPI).forEach(name => Observables.CentralLedgerAPI[name].callsFake(passThrough))
    Observables.Rules.ndcBreachObservable.callsFake(passThrough)
    Observables.Rules.ndcAdjustmentObservable.callsFake(passThrough)
    Observables.Store.getLimitsPerNameObservable.callsFake(passThrough)
    Observables.actionObservable.callsFake(data => Rx.of({ actionResult: false, message: data }))
    const producerError = new Error('Producer error has occurred')
    Utility.produceGeneralMessage.rejects(producerError)
    const logError = sandbox.stub(Logger, 'error')
    const unhandled = watchUnhandledRejections()
    await Setup.setup()

    kafkaConsumer.emit('message', commitMessage)
    kafkaConsumer.emit('message', message('limit-adjustment', { limit: {} }))
    kafkaConsumer.emit('message', message('settlement-transfer-position-change'))
    await flushPromises()
    await flushPromises()
    unhandled.stop()

    test.deepEqual(unhandled.reasons, [], 'no unhandled rejection escapes the next handlers')
    test.equal(Utility.produceGeneralMessage.callCount, 3, 'tries to republish in each pipeline')
    ;['commit', 'limit-adjustment', 'settlement-transfer-position-change'].forEach(pipeline => {
      test.ok(logError.calledWith(`Central Event Processor: republishing a ${pipeline} message to topic-notification-event failed`, producerError), `logs the ${pipeline} failure`)
    })
    test.end()
  })

  setupTest.test('setup resubscribes a pipeline after it errors', async test => {
    Observables.CentralLedgerAPI.getDfspNotificationEndpointsObservable.returns(Rx.throwError(() => new Error('ledger down')))
    Observables.CentralLedgerAPI.getDfspNotificationEndpointsForLimitObservable.returns(Rx.throwError(() => new Error('ledger down')))
    Observables.CentralLedgerAPI.getParticipantEndpointsFromResponseObservable.returns(Rx.throwError(() => new Error('ledger down')))
    sandbox.stub(console, 'error')
    await Setup.setup()

    kafkaConsumer.emit('message', commitMessage)
    kafkaConsumer.emit('message', message('limit-adjustment', { limit: {} }))
    kafkaConsumer.emit('message', message('settlement-transfer-position-change'))

    test.equal(kafkaConsumer.listenerCount('message'), 3, 'each failed pipeline replaces its listener instead of adding one')
    kafkaConsumer.emit('message', commitMessage)
    test.equal(Observables.CentralLedgerAPI.getDfspNotificationEndpointsObservable.callCount, 2, 'the resubscribed pipeline handles the next message')
    test.end()
  })

  setupTest.test('setup does not accumulate listeners when a pipeline keeps failing', async test => {
    Observables.CentralLedgerAPI.getDfspNotificationEndpointsObservable.returns(Rx.throwError(() => new Error('ledger down')))
    await Setup.setup()

    for (let i = 0; i < 15; i++) kafkaConsumer.emit('message', commitMessage)

    test.equal(kafkaConsumer.listenerCount('message'), 3, 'one listener per pipeline after 15 failures')
    test.equal(Observables.CentralLedgerAPI.getDfspNotificationEndpointsObservable.callCount, 15, 'each message is handled once')
    test.end()
  })

  setupTest.test('stop closes the server first, then the consumers, the producers and the database', async test => {
    await Setup.setup()
    await Setup.stop()

    test.ok(server.stop.calledOnceWith({ timeout: 2000 }), 'stops the health-check server')
    Sinon.assert.callOrder(server.stop, Consumer.disconnectAll, Producer.disconnectAll, Database.disconnect)
    test.end()
  })

  setupTest.test('stop unsubscribes the observables', async test => {
    await Setup.setup()
    await Setup.stop()

    kafkaConsumer.emit('message', commitMessage)

    test.ok(Observables.CentralLedgerAPI.getDfspNotificationEndpointsObservable.notCalled, 'no pipeline handles a message after stop')
    test.end()
  })

  setupTest.test('stop removes the message listeners, so a late message is neither processed nor committed', async test => {
    Consumer.isConsumerAutoCommitEnabled.returns(false)
    await Setup.setup()
    await Setup.stop()

    kafkaConsumer.emit('message', commitMessage)

    test.equal(kafkaConsumer.listenerCount('message'), 0, 'no message listener is left on the consumer')
    test.ok(Observables.CentralLedgerAPI.getDfspNotificationEndpointsObservable.notCalled, 'the message is not processed')
    test.ok(kafkaConsumer.commitMessageSync.notCalled, 'the message is not committed')
    test.end()
  })

  setupTest.test('stop is idempotent', async test => {
    await Setup.setup()
    await Setup.stop()
    await Setup.stop()

    test.ok(server.stop.calledOnce, 'stops the health-check server once')
    test.equal(Consumer.disconnectAll.callCount, 2, 'disconnectAll is safe to call again')
    test.end()
  })

  setupTest.test('stop after a failed setup closes the clients that setup may have opened', async test => {
    Consumer.registerNotificationHandler.rejects(new Error('broker down'))

    try {
      await Setup.setup()
      test.fail('setup should reject')
    } catch (err) {
      test.equal(err.message, 'broker down', 'setup fails')
    }
    await Setup.stop()

    test.ok(Health.createHealthCheckServer.notCalled, 'the health-check server never started')
    test.ok(server.stop.notCalled, 'there is no health-check server to stop')
    test.ok(Consumer.disconnectAll.calledOnce, 'disconnects the consumers')
    test.ok(Producer.disconnectAll.calledOnce, 'disconnects the producers')
    test.ok(Database.disconnect.calledOnce, 'closes the Mongo connection')
    test.end()
  })

  setupTest.test('stop runs every step when some fail and reports the failures together', async test => {
    await Setup.setup()
    const serverError = new Error('server stop failed')
    const consumerError = new Error('consumer disconnect failed')
    server.stop.rejects(serverError)
    Consumer.disconnectAll.rejects(consumerError)

    try {
      await Setup.stop()
      test.fail('stop should reject')
    } catch (err) {
      test.ok(err instanceof AggregateError, 'throws an AggregateError')
      test.equal(err.message, 'stop failed', 'with a stop failed message')
      test.deepEqual(err.errors, [serverError, consumerError], 'carrying each failure in order')
    }
    test.ok(Producer.disconnectAll.calledOnce, 'still disconnects the producers')
    test.ok(Database.disconnect.calledOnce, 'still closes the Mongo connection')

    kafkaConsumer.emit('message', commitMessage)
    test.ok(Observables.CentralLedgerAPI.getDfspNotificationEndpointsObservable.notCalled, 'still unsubscribes the observables')
    test.end()
  })

  setupTest.end()
})

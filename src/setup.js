/*****
 License
 --------------
 Copyright © 2020-2025 Mojaloop Foundation
 The Mojaloop files are made available by the Mojaloop Foundation under the Apache License, Version 2.0 (the "License") and you may not use these files except in compliance with the License. You may obtain a copy of the License at

 http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, the Mojaloop files are distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.

 Contributors
 --------------
 This is the official list of the Mojaloop project contributors for this file.
 Names of the original copyright holders (individuals or organizations)
 should be listed with a '*' in the first column. People who have
 contributed from an organization can be listed under the organization
 that actually holds the copyright for their contributions (see the
 Mojaloop Foundation for an example). Those individuals should have
 their names indented and be marked with a '-'. Email address can be added
 optionally within square brackets <email>.

 * Mojaloop Foundation
 - Name Surname <name.surname@mojaloop.io>

 * ModusBox
 - Valentin Genev <valentin.genev@modusbox.com>
 - Deon Botha <deon.botha@modusbox.com>

 --------------
 ******/
'use strict'

/**
 * @module src/setup
 */

const Logger = require('@mojaloop/central-services-logger')
const HealthCheck = require('@mojaloop/central-services-shared').HealthCheck.HealthCheck

const Database = require('./lib/database')
const Consumer = require('./lib/kafka/consumer')
const Producer = require('./lib/kafka/producer')
const Utility = require('./lib/utility')
const Rx = require('rxjs')
const { filter, flatMap, catchError } = require('rxjs/operators')
const Enum = require('./lib/enum')
const TransferEventType = Enum.transferEventType
const TransferEventAction = Enum.transferEventAction
const Observables = require('./observables')
const Config = require('./lib/config')
const { createHealthCheckServer, defaultHealthHandler } = require('@mojaloop/central-services-health')
const { getSubServiceHealthBroker, getSubServiceHealthDatastore } = require('./lib/healthCheck/subServiceHealth')
const packageJson = require('../package.json')

// How long stop() lets in-flight health-check requests finish before the server closes them
const HEALTH_CHECK_SERVER_STOP_TIMEOUT_MS = 2000

let healthCheckServer = null
let subscriptions = []

const setup = async () => {
  await Database.db()
  await Consumer.registerNotificationHandler()

  const topicName = Utility.transformGeneralTopicName(Utility.ENUMS.NOTIFICATION, Utility.ENUMS.EVENT)
  const consumer = Consumer.getConsumer(topicName)

  const healthCheck = new HealthCheck(packageJson, [
    getSubServiceHealthBroker,
    getSubServiceHealthDatastore
  ])
  healthCheckServer = await createHealthCheckServer(Config.get('PORT'), defaultHealthHandler(healthCheck))

  const topicObservable = Rx.Observable.create((observer) => {
    const listener = async (data) => {
      observer.next(data)
      // commitMessageSync throws when the commit fails (e.g. during a rebalance). Log it rather than
      // let it reject this listener, which nobody awaits: an unhandled rejection stops the service
      try {
        if (!Consumer.isConsumerAutoCommitEnabled(topicName)) {
          consumer.commitMessageSync(data)
        }
      } catch (err) {
        Logger.error(`Central Event Processor: commit failed on ${topicName}`, err)
      }
    }
    consumer.on('message', listener)
    // Remove the listener when the pipeline unsubscribes: when it errors (catchError subscribes again,
    // which adds a new listener) and on stop(), so no message is committed that nothing processes
    return () => consumer.removeListener('message', listener)
  })

  const generalObservable = topicObservable
    .pipe(filter(data => data.value.metadata.event.action === 'commit'),
      flatMap(Observables.CentralLedgerAPI.getDfspNotificationEndpointsObservable),
      flatMap(Observables.CentralLedgerAPI.getPositionsObservable),
      flatMap(Observables.Rules.ndcBreachObservable),
      flatMap(Observables.actionObservable),
      catchError(() => {
        return Rx.onErrorResumeNext(generalObservable)
      })
    )

  subscriptions.push(generalObservable.subscribe({
    next: async ({ actionResult, message }) => {
      // nobody awaits this handler, so a producer error would be an unhandled rejection
      try {
        if (!actionResult) {
          Logger.info(`action unsuccessful. Publishing the message to topic ${topicName}`)
          // TODO consider should we change the state and produce error message instead of republish?
          await Utility.produceGeneralMessage(TransferEventType.NOTIFICATION, TransferEventAction.EVENT, message, Utility.ENUMS.STATE.SUCCESS)
        }
        Logger.info(actionResult)
      } catch (err) {
        Logger.error(`Central Event Processor: republishing a commit message to ${topicName} failed`, err)
      }
    },
    error: err => Logger.info('Error occured: ', err),
    completed: (value) => Logger.info('completed with value', value)
  }))

  const limitAdjustmentObservable = topicObservable
    .pipe(filter(data => data.value.metadata.event.action === 'limit-adjustment' && 'limit' in data.value.content.payload),
      flatMap(Observables.CentralLedgerAPI.getDfspNotificationEndpointsForLimitObservable),
      flatMap(Observables.Store.getLimitsPerNameObservable),
      flatMap(Observables.Rules.ndcAdjustmentObservable),
      flatMap(Observables.actionObservable),
      catchError(() => {
        return Rx.onErrorResumeNext(limitAdjustmentObservable)
      })
    )

  subscriptions.push(limitAdjustmentObservable.subscribe({
    next: async ({ actionResult, message }) => {
      // nobody awaits this handler, so a producer error would be an unhandled rejection
      try {
        if (!actionResult) {
          Logger.info(`action unsuccessful. Publishing the message to topic ${topicName}`)
          await Utility.produceGeneralMessage(TransferEventType.NOTIFICATION, TransferEventAction.EVENT, message, Utility.ENUMS.STATE.SUCCESS)
        }
        Logger.info(actionResult)
      } catch (err) {
        Logger.error(`Central Event Processor: republishing a limit-adjustment message to ${topicName} failed`, err)
      }
    },
    error: err => Logger.info('Error occured: ', err),
    completed: (value) => Logger.info('completed with value', value)
  }))

  const settlementTransferPositionChangeObservable = topicObservable
    .pipe(filter(data => data.value.metadata.event.action === 'settlement-transfer-position-change'),
      flatMap(Observables.CentralLedgerAPI.getParticipantEndpointsFromResponseObservable),
      flatMap(Observables.actionObservable),
      // retry()
      catchError(e => {
        console.error(e)
        return Rx.onErrorResumeNext(settlementTransferPositionChangeObservable)
      })
    )

  subscriptions.push(settlementTransferPositionChangeObservable.subscribe({
    next: async ({ actionResult, message }) => {
      Logger.info('WE ARE IN')
      // nobody awaits this handler, so a producer error would be an unhandled rejection
      try {
        if (!actionResult) {
          Logger.info(`action unsuccessful. Publishing the message to topic ${topicName}`)
          // TODO we should change the state and produce error message instead of republish?
          await Utility.produceGeneralMessage(TransferEventType.NOTIFICATION, TransferEventAction.EVENT, message, Utility.ENUMS.STATE.SUCCESS)
        }
        Logger.info(actionResult)
      } catch (err) {
        Logger.error(`Central Event Processor: republishing a settlement-transfer-position-change message to ${topicName} failed`, err)
      }
    },
    error: err => Logger.info('Error occured: ', err),
    completed: (value) => Logger.info('completed with value', value)
  }))
}

/**
 * @function stop
 *
 * @description Closes what setup() opened: the health-check server first, then the observable
 * subscriptions and the Kafka consumers, the Kafka producers and finally the Mongo connection. Every
 * step runs even when an earlier one fails; the failures are thrown together at the end as an
 * AggregateError. Safe to call more than once and after a setup() that failed part way.
 */
const stop = async () => {
  const steps = [
    async () => {
      if (!healthCheckServer) return
      const server = healthCheckServer
      healthCheckServer = null
      await server.stop({ timeout: HEALTH_CHECK_SERVER_STOP_TIMEOUT_MS })
    },
    async () => {
      const active = subscriptions
      subscriptions = []
      active.forEach(subscription => subscription.unsubscribe())
    },
    () => Consumer.disconnectAll(),
    () => Producer.disconnectAll(),
    () => Database.disconnect()
  ]
  const failures = []
  for (const step of steps) {
    try {
      await step()
    } catch (err) {
      failures.push(err)
    }
  }
  if (failures.length) throw new AggregateError(failures, 'stop failed')
}

module.exports = {
  setup,
  stop
}

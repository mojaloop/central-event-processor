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
 * @module src/lib/database
 */
const Mongoose = require('mongoose')
const Logger = require('@mojaloop/central-services-logger')

const config = require('../lib/config')

const defaultConnectionString = config.mongo.user
  ? `mongodb://${config.mongo.user}:${config.mongo.password}@${config.mongo.uri}/${config.mongo.database}`
  : `mongodb://${config.mongo.uri}/${config.mongo.database}`

const setupDb = async (connectionString = defaultConnectionString) => {
  try {
    await Mongoose.connect(connectionString)
  } catch (err) {
    Logger.error('Connection with database failed with error', err)
    throw err
  }
  Logger.info('Connection with database succeeded.')
  return Mongoose.connection
}

/**
 * @function disconnect
 *
 * @description Closes the Mongo connection opened by db(). Does nothing when it is already closed.
 */
const disconnect = async () => {
  await Mongoose.disconnect()
  Logger.info('Connection with database closed.')
}

exports.db = setupDb
exports.disconnect = disconnect

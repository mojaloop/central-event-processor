'use strict'

const Test = require('tapes')(require('tape'))
const Sinon = require('sinon')
const Mongoose = require('mongoose')
const Database = require('#src/lib/database')

Test('database', databaseTest => {
  let sandbox

  databaseTest.beforeEach(t => {
    sandbox = Sinon.createSandbox()
    t.end()
  })

  databaseTest.afterEach(t => {
    sandbox.restore()
    t.end()
  })

  databaseTest.test('db resolves with the connection once Mongo is connected', async test => {
    const connect = sandbox.stub(Mongoose, 'connect').resolves()

    const result = await Database.db('mongodb://localhost:27017/test')

    test.ok(connect.calledOnceWith('mongodb://localhost:27017/test'), 'connects with the given connection string')
    test.equal(result, Mongoose.connection, 'returns the mongoose connection')
    test.end()
  })

  databaseTest.test('db rejects when Mongo cannot be reached', async test => {
    sandbox.stub(Mongoose, 'connect').rejects(new Error('server selection timed out'))

    try {
      await Database.db('mongodb://localhost:1/test')
      test.fail('db should reject')
    } catch (err) {
      test.equal(err.message, 'server selection timed out', 'rejects with the connection error')
    }
    test.end()
  })

  databaseTest.test('disconnect closes the mongoose connections', async test => {
    const disconnect = sandbox.stub(Mongoose, 'disconnect').resolves()

    await Database.disconnect()

    test.ok(disconnect.calledOnce, 'disconnects mongoose')
    test.end()
  })

  databaseTest.end()
})

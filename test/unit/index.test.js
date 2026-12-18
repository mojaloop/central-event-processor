'use strict'

const Test = require('tapes')(require('tape'))
const Sinon = require('sinon')
const Proxyquire = require('proxyquire')

Test('index', indexTest => {
  indexTest.test('hands setup and stop to Util.startingProcess', test => {
    const startingProcess = Sinon.stub()
    const Setup = { setup: Sinon.stub(), stop: Sinon.stub(), '@noCallThru': true }

    Proxyquire('#src/index', {
      '@mojaloop/central-services-shared': { Util: { startingProcess }, '@noCallThru': true },
      './setup': Setup
    })

    test.ok(startingProcess.calledOnceWith(Setup.setup, Setup.stop), 'starts with setup and stops with stop')
    test.end()
  })

  indexTest.end()
})

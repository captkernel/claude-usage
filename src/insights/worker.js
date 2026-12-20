'use strict'
// Worker-thread entry: runs one analysis and posts progress + result back.
const { parentPort, workerData } = require('node:worker_threads')
const { analyze } = require('./engine')

analyze({ ...workerData, onProgress: (done, total) => parentPort.postMessage({ type: 'progress', done, total }) })
  .then((result) => parentPort.postMessage({ type: 'done', result }))
  .catch((e) => parentPort.postMessage({ type: 'error', message: String((e && e.stack) || e) }))

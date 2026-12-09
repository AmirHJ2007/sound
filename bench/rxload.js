// Loads the receiver core straight out of index.html (the code between the MODEM markers),
// so the benchmark always tests exactly what the page ships.
'use strict';
const fs = require('fs'), path = require('path');
function loadModem(file) {
  file = file || path.join(__dirname, '..', 'index.html');
  const src = fs.readFileSync(file, 'utf8');
  const m = src.match(/\/\/ ==MODEM-BEGIN==([\s\S]*?)\/\/ ==MODEM-END==/);
  if (!m) throw new Error('modem markers not found in ' + file);
  return new Function(m[1] + '\nreturn createReceiver;')();
}
module.exports = { loadModem };

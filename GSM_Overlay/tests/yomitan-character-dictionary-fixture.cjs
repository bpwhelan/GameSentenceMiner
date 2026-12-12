const http = require('node:http');
const archiver = require('archiver');
const {buffer} = require('node:stream/consumers');

// Exercise dictionary replacement and portrait decoding without using GSM's
// live character database or allowing other HTTP requests from the extension.
async function characterDictionaryFixture() {
  const index = {title: 'GSM Character Dictionary', revision: '1', format: 3};
  const portrait = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/j2kAAAAASUVORK5CYII=', 'base64');
  const server = http.createServer(async (request, response) => {
    if (request.url === '/api/yomitan-index') {
      response.end(JSON.stringify(index));
      return;
    }
    if (request.url !== '/api/yomitan-dict') { response.writeHead(404).end(); return; }
    const zip = archiver('zip', {store: true});
    const bytes = buffer(zip);
    zip.append(JSON.stringify(index), {name: 'index.json'});
    zip.append(portrait, {name: 'portrait.png'});
    zip.append(JSON.stringify(index.revision === 'empty' ? [[index.title, '', '', '', 0, ['Link a game on GSM Home to look up its characters.'], 0, '']] : [['試験名', 'しけんめい', '', '', 0, [
      {type: 'structured-content', content: {tag: 'img', path: 'portrait.png'}},
    ], 1, '']]), {name: 'term_bank_1.json'});
    await zip.finalize();
    response.end(await bytes);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const urls = {downloadUrl: origin + '/api/yomitan-dict', indexUrl: origin + '/api/yomitan-index'};
  Object.assign(index, urls);
  return {server, origin, index, urls};
}

module.exports = {characterDictionaryFixture};

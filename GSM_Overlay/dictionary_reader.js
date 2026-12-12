const DICTIONARY_READER_YOMITAN = 'yomitan';
const DICTIONARY_READER_OWOTAN = 'owotan';
const DICTIONARY_READER_HACHIDORI = 'hachidori';

function resolveDictionaryReader(overlaySettings) {
  const reader = overlaySettings?.dictionaryReaderSelection;
  return [DICTIONARY_READER_HACHIDORI, DICTIONARY_READER_OWOTAN].includes(reader) ? reader : DICTIONARY_READER_YOMITAN;
}

module.exports = {
  DICTIONARY_READER_OWOTAN,
  DICTIONARY_READER_HACHIDORI,
  DICTIONARY_READER_YOMITAN,
  resolveDictionaryReader,
};

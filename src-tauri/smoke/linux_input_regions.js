(async () => {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const original = ipcRenderer.send;
  let regions = [];
  ipcRenderer.send = function(channel, ...args) {
    if (channel === 'linux-overlay-input-regions') regions = args[0];
    return original.call(this, channel, ...args);
  };
  const box = document.createElement('span');
  box.className = 'text-box';
  box.textContent = '読む';
  box.style.cssText = 'position:fixed;left:73px;top:113px;width:141px;height:36px;pointer-events:auto';
  const matchesBox = () => {
    const r = box.getBoundingClientRect();
    return regions.some(([x, y, right, bottom]) => Math.abs(x * innerWidth - r.left) < 1
      && Math.abs(y * innerHeight - r.top) < 1 && Math.abs(right * innerWidth - r.right) < 1
      && Math.abs(bottom * innerHeight - r.bottom) < 1);
  };
  async function until(predicate, message) {
    for (let i = 0; i < 100; ++i) {
      if (predicate()) return;
      await wait(30);
    }
    throw Error(message);
  }
  try {
    await until(() => manualMode === false && window.GSMLinuxInputRegions, 'Linux automatic mode unavailable');
    document.body.append(box);
    await until(matchesBox, 'Rendered OCR box missing from the GTK input regions');
    box.style.left = '237px';
    await until(matchesBox, 'Moving OCR left a stale input region');
    box.style.visibility = 'hidden';
    await until(() => !matchesBox(), 'Hidden OCR still captures input');
    box.style.visibility = 'visible';
    await until(matchesBox, 'Revealed OCR failed to restore its input region');
  } finally {
    box.remove();
    ipcRenderer.send = original;
  }
  return true;
})()

/* Ink Studio — Web Bluetooth image transfer.
 *
 * The top-right dropdown owns device selection. Merely selecting (or reloading with a remembered
 * device) never opens GATT: `session()` connects to the selected device just before a transfer,
 * then releases it in `finally`. Idle pages have no active BLE link.
 */
(function () {
  'use strict';

  const lab = window.__BWR_LAB__;
  const $ = (id) => document.getElementById(id);
  const SERVICE = '0000a000-0000-1000-8000-00805f9b34fb';
  const CMD = '0000a001-0000-1000-8000-00805f9b34fb';
  const RSP = '0000a002-0000-1000-8000-00805f9b34fb';
  const WIRE_MODES = [null, 'bw', 'bwr', 'bwy', 'gray4', 'seven'];
  const waiters = new Set();
  const linkListeners = new Set();
  const notifyListeners = new Set();
  class NotificationTimeout extends Error {}
  let device = null;          // GATT link, non-null only inside a transfer session
  let selected = null;        // device chosen in the top-right dropdown (no GATT connection yet)
  let devices = [];           // remembered/granted devices, never opened on page load
  let commandChar = null;
  let responseChar = null;
  let connected = false;
  let busy = false;
  let externalBusy = false;
  let transferPlane = 0;
  let panel = null;
  let token = 0;
  let refreshInProgress = false;
  let refreshAccepted = false;
  let refreshDisconnected = false;
  let refreshCompletionWaiter = null;

  function setStatus(message, kind) {
    const node = $('bleStatus');
    node.hidden = false;
    node.textContent = message;
    node.classList.toggle('bad', kind === 'bad');
    node.classList.toggle('good', kind === 'good');
    node.classList.toggle('warn', kind === 'warn');
  }

  function setProgress(value) {
    const progress = $('bleProgress');
    progress.hidden = false;
    progress.value = value;
  }

  function canUseBluetooth() {
    return !!(window.isSecureContext && navigator.bluetooth);
  }

  // 公共层（app.js / ota.js）不该知道传输方式，只问这一句「现在能不能连上价签」。
  // 能连就返回 null，不能就连同原因一起返回，界面直接显示。
  function unavailableReason() {
    if (!window.isSecureContext) return '需要用 HTTPS 或 localhost 打开才能连价签。';
    if (!navigator.bluetooth) return '这个浏览器没有 Web Bluetooth，请用桌面 Chrome / Edge 或 Android Chrome。';
    return null;
  }

  // ------------------------------------------------------- top-right device picker
  const SELECT_KEY = 'ink-studio-tag-id';
  const tagId = (d) => d?.id || d?.name || '';
  const deviceLabel = (d) => d?.name || 'ESL 价签';

  /* 设备规格只有连着才读得到，但按钮必须在第一次连接之前就能按：点“发送”才连接、连接里才读
   * 规格、而“发送”原来又要求已知规格 —— 那就是死锁（只有“中止”能按，因为它不看规格）。
   * 所以规格只当提示用：按设备记住上次读到的规格和有没有未完成的平面。 */
  const PANEL_KEY = 'ink-studio-panel-specs';
  const panelSpecs = new Map();
  const cachedPanel = () => (selected ? panelSpecs.get(tagId(selected)) || null : null);
  function loadPanelSpecs() {
    try {
      for (const [id, spec] of Object.entries(JSON.parse(localStorage.getItem(PANEL_KEY) || '{}'))) {
        if (spec && spec.w >= 8 && spec.h >= 8 && spec.mode) panelSpecs.set(id, spec);
      }
    } catch (e) { /* 存储被禁用时只是少一条提示 */ }
  }
  function rememberPanel(spec, active) {
    if (!selected || !spec) return;
    panelSpecs.set(tagId(selected), { w: spec.w, h: spec.h, mode: spec.mode, active: active ? 1 : 0 });
    try { localStorage.setItem(PANEL_KEY, JSON.stringify(Object.fromEntries(panelSpecs))); } catch (e) { /* optional */ }
  }

  function renderDevices() {
    const box = $('tagSelect');
    if (!box) return;
    box.innerHTML = '';
    const head = document.createElement('option');
    head.value = '';
    head.textContent = devices.length ? '选择价签…'
      : canUseBluetooth() ? '未发现价签 · 点扫描' : '此浏览器不支持 BLE';
    box.appendChild(head);
    for (const d of devices) {
      const option = document.createElement('option');
      option.value = tagId(d);
      option.textContent = deviceLabel(d) + (d.id ? ' · ' + d.id.slice(-6) : '');
      box.appendChild(option);
    }
    box.value = selected ? tagId(selected) : '';
    updateControls();
  }

  function rememberSelection() {
    try { localStorage.setItem(SELECT_KEY, selected ? tagId(selected) : ''); } catch (e) { /* optional */ }
  }

  // getDevices() only returns devices this origin already has permission for. It opens no GATT
  // link, so the remembered choice can be restored on load without connecting.
  async function initDevices() {
    loadPanelSpecs();
    if (!navigator.bluetooth?.getDevices) { renderDevices(); return; }
    try {
      devices = Array.from(await navigator.bluetooth.getDevices());
      const saved = localStorage.getItem(SELECT_KEY);
      selected = devices.find((d) => tagId(d) === saved) || null;
    } catch (e) {
      devices = [];
      selected = null;
    }
    renderDevices();
  }

  async function scanDevices() {
    if (busy || externalBusy) {
      setStatus('正在传输，结束后再扫描。', 'warn');
      return;
    }
    if (!canUseBluetooth()) {
      throw new Error('蓝牙直连需要 HTTPS / localhost 和支持 Web Bluetooth 的 Chrome、Edge');
    }
    // requestDevice only grants/returns the device; the GATT link stays closed until a transfer.
    const fresh = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'ESL-' }, { services: [SERVICE] }],
      optionalServices: [SERVICE],
    });
    if (!devices.some((d) => tagId(d) === tagId(fresh))) devices.push(fresh);
    selected = fresh;
    rememberSelection();
    renderDevices();
    setStatus('已选择 ' + deviceLabel(fresh) + '。传输时才连接，结束后自动断开。', 'good');
  }

  function chooseDevice(value) {
    const next = devices.find((d) => tagId(d) === value) || null;
    if (connected || busy || externalBusy) {
      renderDevices();
      setStatus('正在传输，传输结束后才能切换价签。', 'warn');
      return;
    }
    selected = next;
    rememberSelection();
    updateControls();
    setStatus(next ? '已选择 ' + deviceLabel(next) + '，传输时才连接。' : '未选择价签，请在右上角点“扫描”。', '');
  }

  function panelMatches(spec, { w, h, colorMode }) {
    return spec && spec.w === w && spec.h === h && spec.mode === colorMode;
  }

  function panelDescription(spec) {
    // 缓存里的 mode 可能是旧版本写下的名字，别让查不到标签把提示整块打断。
    const label = window.INK_PANELS.modes[spec.mode]?.label || spec.mode;
    return spec.w + ' × ' + spec.h + ' ' + label;
  }

  function readPanel(packet) {
    /* 前 13 字节是协议冻结的前缀（0x97 + plane/loaded/got u32/version/w/h/mode），后面的字段可以长：
     * 0.6.33 起价签追加 caps/session/free/qbytes/qerr/qend，现在整帧 23 B；C3 网关那侧
     * （tg_ble.cpp::status_frame_ok）一直只要求 ">= 13"。这里原来写的是等号，于是价签一长帧，
     * 页面在 connect()→queryStatus() 里就报“应为 13 字节”，连卡片都发不出去。 */
    if (packet.length < 13) {
      throw new Error('设备返回的传图状态帧长度有误：' + packet.length + ' 字节，至少应为 13 字节');
    }
    if (packet[7] !== 1) throw new Error('设备报告了不支持的传图协议版本');
    const w = packet[8] | (packet[9] << 8);
    const h = packet[10] | (packet[11] << 8);
    const mode = WIRE_MODES[packet[12]];
    if (w < 8 || w > 1024 || h < 8 || h > 1024 || !mode) {
      throw new Error('设备报告了不支持的画布规格');
    }
    return { w, h, mode };
  }

  function updateControls() {
    const canConnect = canUseBluetooth();
    const blocked = busy || externalBusy;
    const hasDevice = !!selected;
    const label = connected ? deviceLabel(device) : (hasDevice ? deviceLabel(selected) : '');
    // 规格只在提示里用；能不能按只看“选了价签、画布有像素”。规格不符由会话里的 queryStatus 报。
    const spec = connected ? panel : cachedPanel();
    const pendingPlane = connected ? !!transferPlane : !!(spec && spec.active);
    const out = lab.outDims();   // 竖版编辑时成品是横版，比对和发送都用成品尺寸
    $('bleSend').disabled = blocked || !hasDevice || !!transferPlane ||
      lab.state.codes?.length !== lab.state.w * lab.state.h;
    $('bleAbort').hidden = !hasDevice || busy || !pendingPlane;
    $('bleAbort').disabled = blocked || !hasDevice;
    // 扫描会弹出选择框并可能打断会话，传输中直接禁用（chooseDevice 早已有同样的保护）。
    $('tagScan').disabled = blocked;
    const stateNode = $('tagState');
    if (stateNode) {
      stateNode.textContent = !hasDevice ? '未选择' : label + (connected ? ' · 传输中' : ' · 未连接');
      stateNode.classList.toggle('ble-connected', connected);
    }
    $('bleLinkBadge').textContent = !hasDevice ? '未连接' : label + (connected ? ' · 传输中' : ' · 未连接');
    $('bleLinkBadge').classList.toggle('ble-connected', connected);

    let hint = '无需配对；右上角选价签，传输时才连接、结束自动断开。';
    if (!window.isSecureContext) {
      hint = '蓝牙直连需要通过 HTTPS 或 localhost 打开。';
    } else if (!canConnect) {
      hint = '蓝牙直连可用桌面 Chrome / Edge 或 Android Chrome。';
    } else if (!hasDevice) {
      hint = '先在右上角点“扫描”选择价签；页面加载和空闲时不会连接蓝牙。';
    } else if (!(lab.state.codes?.length === lab.state.w * lab.state.h)) {
      hint = '先在左侧“添加图片”（或点“测试卡”等示例），画布有内容后才能发送。';
    } else if (spec) {
      hint = panelMatches(spec, { w: out.w, h: out.h, colorMode: lab.state.colorMode })
        ? '设备规格：' + panelDescription(spec)
        : '请将画布切换为设备规格：' + panelDescription(spec);
    }
    $('bleSupport').textContent = hint;
    $('bleSupport').hidden = !hint;
    const state = { canConnect, connected, busy: blocked, transferPlane, panel: spec,
      name: label, hasDevice, tagKey: selected ? tagId(selected) : '' };
    for (const listener of Array.from(linkListeners)) {
      try { listener(state); } catch (error) { console.error(error); }
    }
  }

  function u32le(bytes, offset) {
    return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
  }

  function putU32le(bytes, offset, value) {
    bytes[offset] = value & 255;
    bytes[offset + 1] = (value >>> 8) & 255;
    bytes[offset + 2] = (value >>> 16) & 255;
    bytes[offset + 3] = (value >>> 24) & 255;
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i];
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function packetBytes(value) {
    const copy = new Uint8Array(value.byteLength);
    copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    return copy;
  }

  function makeWaiter(predicate, timeoutMs, label) {
    let resolvePromise, rejectPromise;
    const waiter = {
      predicate: predicate,
      timer: 0,
      promise: new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; }),
      finish: (value, error) => {
        if (!waiters.has(waiter)) return;
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        if (error) rejectPromise(error);
        else resolvePromise(value);
      },
      cancel: (error) => {
        if (waiters.has(waiter)) waiter.finish(null, error || new Error('操作已取消'));
      },
    };
    // 写入完成前也可能收到断连或超时，先注册拒绝处理，再由调用方读取结果。
    void waiter.promise.catch(() => {});
    waiter.timer = setTimeout(() => waiter.finish(null, new NotificationTimeout('等待' + label + '超时')), timeoutMs);
    waiters.add(waiter);
    return waiter;
  }

  function receive(event) {
    const packet = packetBytes(event.target.value);
    if (!packet.length) return;
    for (const waiter of Array.from(waiters)) {
      try {
        if (waiter.predicate(packet)) waiter.finish(packet, null);
      } catch (error) {
        waiter.finish(null, error);
      }
    }
    for (const listener of Array.from(notifyListeners)) {
      try { listener(packet); } catch (error) { console.error(error); }
    }
  }

  function failWaiters(error) {
    for (const waiter of Array.from(waiters)) waiter.finish(null, error);
  }

  async function writeWithResponse(bytes) {
    if (!connected || !commandChar) throw new Error('BLE 已断开');
    if (!commandChar.writeValueWithResponse) throw new Error('请使用支持 BLE 写入确认的新版 Chrome 或 Edge');
    return commandChar.writeValueWithResponse(bytes);
  }

  function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

  /* ---------------------------------------------------------------- the two-speed link (cmd 0x34)
   *
   * An 8250 tag asks for a 500 ms interval as soon as a link comes up: measured 97 % of wall time asleep
   * and ~190 uA, and every command still answers - just up to half a second late. That is the price of a
   * *held* link; this page does not hold one (session opens it per transfer), but the request lands within
   * the first second of the new link, so even a fresh link starts at 500 ms.
   *
   * It is *not* fine for a card push: the object transport moves one 244-byte block per ATT round trip, so a parked
   * link turns a 20 s transfer into hours. The tag switches itself on the bulk opcodes (0x20/0x21/0x22/0x32 and the
   * panel commands); what is left for this page is to make that switch happen *before* the first block and to wait
   * until the link layer says it landed. The request is the tag's, the grant is the central's (Chrome's), and only
   * the negotiated interval is the truth - hence the polling.
   *
   * A tag that does not know 0x34 (the 8359 line, or an older 8250 image) answers 0x8F or not at all; the transfer
   * then simply runs on whatever interval the link already has.
   */
  let linkBurst = false;
  const BURST_IV = 60;              // 60 x 1.25 ms = 75 ms; at or below this the link is a burst link

  async function connSpeed(mode, timeoutMs = 2500) {
    /* The whole 8-byte answer is required: the interval is at bytes 3..4, so a short frame cannot be taken as
     * "granted", which would skip the wait for a burst that never came. */
    const p = await command([0x34, mode], (q) => q[0] === 0xb4 && q.length >= 5, timeoutMs, '链路速率 0x34');
    /* [B4][00][want][iv:2][lat:2][asks] */
    return { want: p[2], iv: p.length >= 5 ? (p[3] | (p[4] << 8)) : 0 };
  }

  async function burstLink() {
    if (linkBurst) return true;
    try {
      let r = await connSpeed(1);
      for (let i = 0; i < 20 && r.iv > BURST_IV; i++) {
        await sleep(120);
        r = await connSpeed(2);
      }
      linkBurst = r.iv <= BURST_IV;
      if (!linkBurst) setStatus('价签没有接受快速链路（当前 ' + (r.iv * 1.25).toFixed(0) + ' ms），按现有速率传输…', 'warn');
    } catch (error) {
      linkBurst = false;
      setStatus('这台价签不支持链路提速（' + ((error && error.message) || error) + '），按现有速率传输…', '');
    }
    return linkBurst;
  }

  /* Not used by this page any more (the link is released, not parked) but kept on the API: cards.js and the
   * bench scripts drive a link they hold themselves, and the tag would otherwise sit in burst for its 3 s hold. */
  async function parkLink() {
    if (!linkBurst) return;
    linkBurst = false;
    try { await connSpeed(0, 4000); } catch (error) { /* older image: nothing to park */ }
  }

  /* There is no user-facing 连接 button: `session()` opens the link right before the operation and
   * `releaseConnection()` closes it in `finally`. A tag that parks itself at 500 ms is only cheap while
   * nobody is pushing to it, and an open page that holds a link is exactly the state this page avoids. */
  async function requestCardRefresh() {
    if (!connected || !commandChar?.writeValueWithoutResponse) throw new Error('刷新请求需要可用的 BLE 连接');
    const waiter = makeWaiter((p) => p[0] === 0xc5 || p[0] === 0x8f, 2500, '卡片刷新回执');
    try {
      // 0x45 renders inside the tag's write callback, which can outlast the connection.
      await commandChar.writeValueWithoutResponse(Uint8Array.of(0x45));
    } catch (error) {
      waiter.cancel(error);
      throw error;
    }
    return waiter.promise.catch(() => null);
  }

  async function command(bytes, predicate, timeoutMs, label) {
    const waiter = makeWaiter((packet) => packet[0] === 0x8f || predicate(packet), timeoutMs, label);
    try {
      await writeWithResponse(Uint8Array.from(bytes));
      const packet = await waiter.promise;
      if (packet[0] === 0x8f) throw new Error('价签拒绝命令，错误码 ' + packet[1]);
      return packet;
    } catch (error) {
      waiter.cancel(error);
      throw error;
    }
  }

  function requireOk(packet, commandId) {
    if (packet[0] !== commandId || packet[1] !== 0) {
      throw new Error('价签返回失败：命令 0x' + commandId.toString(16) + '，状态 ' + packet[1]);
    }
    return packet;
  }

  async function queryStatus() {
    panel = null;
    updateControls();
    const requestStatus = (timeout) => command([0x17], (p) => p[0] === 0x97, timeout, '传图状态');
    let packet;
    try {
      packet = await requestStatus(2000);
    } catch (error) {
      // 刚订阅通知时设备可能漏发第一帧。0x17 只读，可以安全重试一次。
      if (!(error instanceof NotificationTimeout) || !connected) throw error;
      packet = await requestStatus(5000);
    }
    panel = readPanel(packet);
    const status = { active: packet[1], loaded: packet[2], got: u32le(packet, 3) };
    const planeCount = panel.mode === 'bwr' || panel.mode === 'bwy' ? 2 : 1;
    if (status.active > planeCount || status.loaded > planeCount) {
      panel = null;
      throw new Error('设备报告了无效的平面编号');
    }
    transferPlane = status.active;
    rememberPanel(panel, status.active);
    updateControls();
    if (status.active) {
      setStatus('价签有未完成的平面 ' + status.active + '（已收 ' + status.got.toLocaleString() + ' B）。请先点“中止未完成传输”，再发送新图。', 'bad');
    } else if (status.loaded) {
      setStatus('价签上有已提交的平面 ' + status.loaded + '；开始新传输会覆盖它。', '');
    } else {
      setStatus('价签已连接，当前没有未完成传输。', 'good');
    }
    return status;
  }

  async function queryMtu() {
    token = (token + 1) & 255;
    const expectedToken = token;
    const packet = await command([0x18, expectedToken], (p) => p[0] === 0x98 && p.length >= 4 && p[1] === expectedToken, 7000, 'MTU 查询');
    const mtu = packet[2];
    if (mtu < 23) throw new Error('价签报告的 ATT MTU 无效：' + mtu);
    return mtu;
  }

  async function sendPlane(planeBytes, planeNumber, mtu, progressBase) {
    const total = planeBytes.length;
    const wantedCrc = crc32(planeBytes);
    const begin = [0x10, planeNumber, 0, 0, 0, 0, 0, 0, 0, 0];
    putU32le(begin, 2, total);
    putU32le(begin, 6, wantedCrc);
    const maxPayload = Math.min(243, mtu - 4);
    const planeLabel = '平面 ' + planeNumber;
    let sent = 0;
    let stage = '擦除 Flash';
    transferPlane = planeNumber;

    try {
      setStatus(planeLabel + '：正在擦除 Flash…', '');
      requireOk(await command(begin, (p) => p[0] === 0x90 && p.length >= 2, 20000, '平面擦除'), 0x90);

      stage = '写入图像数据';
      setStatus(planeLabel + '：正在写入 ' + total.toLocaleString() + ' B 图像数据…', '');
      // The tag programs Flash in the receive callback. Let ATT acknowledge each write
      // before sending the next one. The 0x91 progress notification may be lost.
      while (sent < total) {
        const count = Math.min(maxPayload, total - sent);
        const chunk = new Uint8Array(count + 1);
        chunk[0] = 0x11;
        chunk.set(planeBytes.subarray(sent, sent + count), 1);
        await writeWithResponse(chunk);
        sent += count;
        setProgress(progressBase + sent);
      }

      stage = 'Flash 回读校验';
      setStatus(planeLabel + '：正在读回 Flash 并校验 CRC32…', '');
      const commit = await command([0x12], (p) => p[0] === 0x92 && p.length >= 10, 30000, stage);
      requireOk(commit, 0x92);
      const got = u32le(commit, 2);
      const actualCrc = u32le(commit, 6);
      if (got !== total || actualCrc !== wantedCrc) {
        throw new Error('回读不匹配：长度 ' + got + '，CRC32 0x' + actualCrc.toString(16).padStart(8, '0') + '（期望 0x' + wantedCrc.toString(16).padStart(8, '0') + '）');
      }

      stage = '写入面板 RAM';
      setStatus(planeLabel + '：正在写入面板 RAM…', '');
      const pushed = await command([0x13, planeNumber], (p) => p[0] === 0x93 && p.length >= 4, 20000, stage);
      requireOk(pushed, 0x93);
      transferPlane = 0;
      updateControls();
    } catch (error) {
      // 中断后价签那边很可能留着一个半成品平面：先按“有”记下，会话结束就能看到“中止”，
      // 不用先白按一次发送等它 0x17 报出来（真没有的话点一次中止也会自己纠正回来）。
      rememberPanel(panel, planeNumber);
      const detail = device?.gatt.connected ? error.message : 'BLE 连接已断开，请重新连接';
      const count = sent.toLocaleString() + ' / ' + total.toLocaleString() + ' B 已获写入确认';
      throw new Error(planeLabel + ' · ' + stage + '（' + count + '）：' + detail, { cause: error });
    }
  }

  async function refreshPanel() {
    const finished = makeWaiter((packet) => packet.disconnected || (packet[0] === 0x94 && packet.length >= 6 && packet[1] !== 0), 40000, '面板全刷完成通知');
    refreshInProgress = true;
    refreshAccepted = false;
    refreshDisconnected = false;
    refreshCompletionWaiter = finished;
    try {
      await command([0x14], (p) => p[0] === 0x94 && p.length >= 2 && p[1] === 0, 8000, '全刷接受通知');
      refreshAccepted = true;
      setStatus('价签已接受全刷，等待刷新完成通知…', '');
      const done = await finished.promise;
      if (done.disconnected) return { accepted: true, disconnected: true };
      if (done[1] !== 1) throw new Error('价签报告面板刷新失败，状态 ' + done[1]);
      const totalMs = (done[4] << 8) | done[5];
      if (!totalMs) throw new Error('价签报告面板刷新耗时为 0');
      return { accepted: true, disconnected: false, packet: done };
    } catch (error) {
      finished.cancel(error);
      if (refreshDisconnected) return { accepted: refreshAccepted, disconnected: true };
      throw error;
    } finally {
      refreshInProgress = false;
      refreshAccepted = false;
      refreshDisconnected = false;
      refreshCompletionWaiter = null;
    }
  }

  async function beforeTransfer(stage, request) {
    try {
      return await request();
    } catch (error) {
      throw new Error(stage + '（0 B 已获写入确认）：' + error.message, { cause: error });
    }
  }

  /* The link is opened for this transfer only, so there is nothing to park afterwards: `session()`
   * drops it in `finally`. Bursting first is still needed - the tag asks for 500 ms as soon as a link
   * comes up, and the bulk opcodes alone would leave the first blocks on that interval. */
  async function sendImage() {
    await burstLink();
    await sendImageOnBurst();
  }

  async function sendImageOnBurst() {
    const status = await beforeTransfer('读取价签传图状态', queryStatus);
    if (status.active) return;
    lab.finishPendingRender();
    const { colorMode } = lab.state;
    // 竖版编辑时 codes 要先顺时针旋转成横版，尺寸也用成品尺寸与价签比对
    const codes = lab.outputCodes();
    const { w, h } = lab.outDims();
    if (codes?.length !== w * h) throw new Error('请先添加图层');
    if (!panelMatches(panel, { w, h, colorMode })) {
      throw new Error('画布与设备规格不符：' + panelDescription(panel));
    }

    /* 1 = ink is the IMAGE/1 convention (and the 8359 panel's black plane): `driver` packs
     * 1 = white, which inverted every image except its red plane. */
    const packed = lab.B.pack(codes, w, h, { colorMode, encoding: 'ink' });
    const planes = packed.plane1 ? [packed.plane0, packed.plane1] : [packed.plane0];
    const mtu = await beforeTransfer('查询 ATT MTU', queryMtu);
    $('bleProgress').max = packed.bytes;
    setProgress(0);
    for (const [index, bytes] of planes.entries()) {
      await sendPlane(bytes, index + 1, mtu, index * packed.planeBytes);
    }
    const refresh = await refreshPanel();
    if (refresh.disconnected) {
      const message = refresh.accepted
        ? '图像已传完并通过 Flash CRC32 回读。价签已接受全刷，但刷新完成通知到达前 BLE 断开；屏幕结果未知，请查看屏幕确认。'
        : '图像已传完并通过 Flash CRC32 回读。发送全刷请求期间 BLE 断开，页面无法确认价签是否接受或完成刷新；请查看屏幕确认。';
      setStatus(message, 'warn');
      return;
    }
    const refreshMs = (refresh.packet[4] << 8) | refresh.packet[5];
    setStatus('传图、Flash CRC32 回读校验和屏幕刷新均已完成（' + (refreshMs / 1000).toFixed(1) + ' 秒）。蓝牙链路已释放。', 'good');
  }

  async function connect() {
    if (connected) return;
    if (!selected) throw new Error('请先在页面右上角选择价签（点“扫描”添加）');
    if (!canUseBluetooth()) throw new Error('请在 HTTPS 页面和支持 Web Bluetooth 的 Chrome / Edge 中打开');
    const link = selected;
    device = link;
    link.addEventListener('gattserverdisconnected', onDisconnected);
    try {
      const server = await link.gatt.connect();
      const service = await server.getPrimaryService(SERVICE);
      commandChar = await service.getCharacteristic(CMD);
      responseChar = await service.getCharacteristic(RSP);
      responseChar.addEventListener('characteristicvaluechanged', receive);
      await responseChar.startNotifications();
      if (!link.gatt.connected) throw new Error('BLE 连接已断开');
      connected = true;
      $('bleProgress').hidden = true;
      updateControls();
      await queryStatus();
    } catch (error) {
      onDisconnected();
      if (link.gatt.connected) link.gatt.disconnect();
      throw error;
    }
  }

  function onDisconnected() {
    const transferInterrupted = transferPlane || refreshInProgress;
    device?.removeEventListener('gattserverdisconnected', onDisconnected);
    responseChar?.removeEventListener('characteristicvaluechanged', receive);
    device = null;
    connected = false;
    commandChar = null;
    responseChar = null;
    transferPlane = 0;
    panel = null;
    if (refreshInProgress) {
      refreshDisconnected = true;
      if (refreshCompletionWaiter) refreshCompletionWaiter.finish({ disconnected: true }, null);
    }
    failWaiters(new Error('BLE 连接已断开'));
    if (!busy) {
      setStatus(transferInterrupted
        ? '传输中断。请重新连接价签并检查传输状态。'
        : '价签已断开。', transferInterrupted ? 'warn' : '');
    }
    updateControls();
  }

  function releaseConnection() {
    if (device?.gatt.connected) device.gatt.disconnect();
    if (device) onDisconnected();
  }

  function disconnect() {
    releaseConnection();
    setStatus('价签已断开。', '');
  }

  async function abortTransfer() {
    if (!connected || !transferPlane) {
      // 缓存里记着“有未完成平面”、实际已经收尾时，别让按钮点了毫无反应。
      setStatus('价签上没有未完成的平面，不用中止。', '');
      return;
    }
    const plane = transferPlane;
    const packet = await command([0x15], (p) => p[0] === 0x95 && p.length >= 2, 10000, '中止回执');
    requireOk(packet, 0x95);
    transferPlane = 0;
    const status = await queryStatus();
    if (!status.active) setStatus('未完成的平面 ' + plane + ' 已中止，可以安全开始新传图。', 'good');
  }

  async function runBusy(action, onError = (message) => setStatus(message, 'bad')) {
    if (busy || externalBusy) return;
    busy = true;
    updateControls();
    try {
      await action();
    } catch (error) {
      // A rejected GATT operation can arrive before the disconnect event.
      if (device && !device.gatt.connected) onDisconnected();
      const message = String((error && error.message) || error || '未知错误');
      onError(message);
    } finally {
      busy = false;
      updateControls();
    }
  }

  // One data operation = one BLE link. `connect()` is otherwise never called by the UI.
  async function session(action, onError = (message) => setStatus(message, 'bad')) {
    if (busy || externalBusy) return;
    busy = true;
    updateControls();
    try {
      await connect();
      await action();
    } catch (error) {
      if (device && !device.gatt.connected) onDisconnected();
      onError(String((error && error.message) || error || '未知错误'));
    } finally {
      releaseConnection();
      busy = false;
      updateControls();
    }
  }

  $('tagSelect').addEventListener('change', (event) => chooseDevice(event.target.value));
  $('tagScan').addEventListener('click', () => {
    scanDevices().catch((error) => {
      if (error?.name !== 'NotFoundError') setStatus('扫描失败：' + error.message, 'bad');
    });
  });
  $('bleSend').addEventListener('click', () => session(sendImage));
  $('bleAbort').addEventListener('click', () => session(abortTransfer));
  window.addEventListener('bwr:render', updateControls);
  window.INK_BLE = {
    // `connect`/`disconnect` are the low-level primitives used by session; callers should use
    // `session` so no link is left open while the page is idle.
    connect, disconnect, session,
    subscribe(listener) {
      linkListeners.add(listener);
      updateControls();
      return () => linkListeners.delete(listener);
    },
    onNotify(listener) {
      notifyListeners.add(listener);
      return () => notifyListeners.delete(listener);
    },
    isConnected: () => connected,
    unavailableReason,
    deviceName: () => (connected ? device?.name : selected?.name) || '',
    selectedDevice: () => selected && { id: tagId(selected), name: deviceLabel(selected) },
    scan: scanDevices,
    setBusy(value) {
      externalBusy = !!value;
      updateControls();
    },
    runBusy, command, writeWithResponse, queryMtu, requestCardRefresh, crc32,
    // The two-speed link, for hosts that want to pre-burst before their own first block (cards.js does not
    // need it: the tag speeds up on 0x32/0x21 by itself and parks ~3 s later). sendImage() still calls
    // burstLink() because the tag asks for 500 ms within the first second of every new link.
    burstLink, parkLink,
  };
  initDevices();
  updateControls();
})();
